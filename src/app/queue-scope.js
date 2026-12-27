import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { canonical, digest, native, parse, present } from "../../_as/queue-wake.mjs";
import { requireProof, validId } from "../../_as/deferred-admission.mjs";
import { hex, exact, sorted, list, fold, overlaps, inside, localPath, physical, bytesAt } from "./queue-input.js";
import { git, rawFile, inputTree } from "./queue-git.js";

function scope(cwd,reads,writes,resources,lanes) {
  requireProof(list(reads) && list(writes) && list(resources),"scope_unknown");
  const paths=values=>values.map(p=>physical(localPath(cwd,p)));
  const result={reads:paths(reads),writes:paths(writes),lanes};
  for (const item of resources) {
    const name=item.replace(/^(read|write):/,"");
    requireProof(name && !/[\0\r\n]/.test(name),"resource_unknown");
    const path=isAbsolute(name) ? physical(native(name)) : "resource:"+fold(name);
    (item.startsWith("read:") ? result.reads : result.writes).push(path);
  }
  return result;
}

export function intersects(left,right) {
  const hits=(a,b)=>a.some(path=>b.some(other=>overlaps(path,other)));
  return left.lanes.some(lane=>lane && right.lanes.includes(lane)) ||
    hits(left.writes,right.writes) || hits(left.writes,right.reads) || hits(left.reads,right.writes);
}

export function targetScope(doc) {
  return scope(doc.cwd,doc.reads,doc.writes,doc.resources,doc.members.map(m=>m.lane));
}

export function rowScope(task) {
  const {cwd,read_paths=[],owned_paths,resources=[],lane}=task;
  requireProof(Array.isArray(read_paths),"scope_unknown");
  return scope(native(cwd),sorted(read_paths.map(path=>localPath(cwd,path))),owned_paths,resources,[lane]);
}

export function linkSource(cwd,link) {
  requireProof(exact(link,"path source") && !isAbsolute(link.path) && typeof link.source==="string",
    "link_changed");
  const source=localPath(cwd,link.source);
  physical(source);
  return canonical(source,true);
}

export function commandScope(commands,paths,roots,cwd,future) {
  function input(path,test=false) {
    const name=relative(cwd,localPath(cwd,path)).split(sep).join("/");
    requireProof(!path.startsWith("-") && (paths.has(name) || test && future?.(name)),"unknown_read");
  }
  for (const command of commands) {
    requireProof(typeof command==="string" && !/[\r\n\0$&|;<>\x60*?%"']/.test(command),"unknown_read");
    if (/^(?:(?:node|npm|rustc|cargo) --version|git (?:diff --check|rev-parse HEAD))$/.test(command)) continue;
    const diff=/^git diff --exit-code -- (.+)$/.exec(command);
    if (diff) {
      const files=diff[1].split(" ");
      requireProof(list(files) && files.includes("Cargo.toml") && files.includes("Cargo.lock"),"unknown_read");
      for (const path of files) {
        requireProof(/^(?:[\w-]+\/)*Cargo\.(?:toml|lock)$/.test(path),"unknown_read");
        input(path);
      }
      continue;
    }
    if (command==="cargo tree --locked --offline -p sample-server --depth 0") {
      input("Cargo.toml");
      input("Cargo.lock");
      continue;
    }
    const ui=/^npm\.cmd --prefix frontend test -- --pool=threads (.+)$/.exec(command);
    if (ui) {
      input("frontend/package.json");
      for (const path of ui[1].split(" ")) {
        requireProof(/^tests\/(?:[\w-]+\/)*[\w.-]+\.test\.tsx?$/.test(path),"unknown_read");
        input("frontend/"+path,true);
      }
      continue;
    }
    const cargoTest=/^cargo test --locked --offline --target-dir (\S+) -p [\w-]+ --lib -- (.+)$/.exec(command);
    if (cargoTest) {
      input("Cargo.toml");
      input("Cargo.lock");
      requireProof(isAbsolute(cargoTest[1]) && roots.map(native).includes(native(cargoTest[1])),"unknown_target");
      requireProof(cargoTest[2].split(" ").every(filter=>/^(?:[a-z_]\w*::)*[a-z_]\w*(?:::)?$/i.test(filter)),
        "unknown_filter");
      continue;
    }
    const content=/^Get-Content -Raw(?: -Encoding utf8)? -LiteralPath (\S+)$/i.exec(command);
    if (content) {
      input(content[1]);
      continue;
    }
    requireProof(/^(?:node --test |cat |cargo (?:test|check|build) )/.test(command),"unknown_read");
    const args=command.split(/\s+/);
    const cargo=args[0]==="cargo";
    if (cargo) requireProof(paths.has("Cargo.toml") && paths.has("Cargo.lock"),"unknown_read");
    for (let i=cargo ? 2 : 1;i<args.length;i++) {
      const arg=args[i];
      if (arg==="--target-dir" && cargo) {
        requireProof(roots.map(native).includes(native(args[++i])),"unknown_target");
        continue;
      }
      if (args[0]==="node" && i===1 || cargo && /^(?:--offline|--locked|--lib|-q)$/.test(arg)) continue;
      if (cargo && arg==="-p" && /^[\w-]+$/.test(args[i+1])) { i++; continue; }
      input(arg,args[0]==="node");
    }
  }
}

function packageEvidence(view,task,row,sql,member) {
  const file=view.auth.file;
  const cwd=canonical(task.cwd,true);
  requireProof(validId(task.id) && sql.base_commit===row.base_commit && sql.run_count===row.run_count &&
    task.base_commit===row.base_commit && task.run===row.run_count && !task.result?.issuance_unknown,
    "attempt_changed");
  const bytes=bytesAt(join(canonical(file+".approvals",true),task.id+".json"));
  const approval=parse(bytes);
  requireProof(approval.approved===true && approval.id===task.id && native(approval.queue)===file &&
    native(approval.cwd)===cwd && native(approval.brief)===native(task.brief) && approval.runner===(task.runner??"codex") &&
    (approval.session_id===undefined || approval.session_id===row.session_id) &&
    (approval.policy_revision===undefined || approval.policy_revision===row.session_policy_revision) &&
    approval.model===task.model && equal(approval.depends_on,task.depends_on) &&
    (task.result?.run===undefined || task.result.run===row.run_count) &&
    (task.run_count===undefined || task.run_count===row.run_count) &&
    (task.base_ref===undefined || task.base_ref===row.base_commit) &&
    (task.worktree_path===undefined || native(task.worktree_path)===native(sql.worktree_path)) &&
    equal(approval.owned_paths,task.owned_paths) && equal(approval.acceptance.commands,parse(row.acceptance)) &&
    (task.admission ? task.admission.approval_sha256===digest(bytes) &&
      task.admission.base_ref===row.base_commit && task.admission.brief_sha256===approval.brief_sha256 :
      approval.base_ref===row.base_commit) &&
    (member ? member.approval_sha256===digest(bytes) && member.guard_sha256===digest(sql.guard_policy) :
      task.admission || task.package_hash===approval.brief_sha256),"approval_changed");
  const brief=bytesAt(approval.brief);
  const plan=parse(brief);
  const guard=parse(sql.guard_policy);
  const owned=parse(sql.owned_paths);
  const input=parse(sql.input_context);
  const context=Array.isArray(input.context) ? input.context : input.context?.files;
  const contracts=Array.isArray(input.context) ? input.contracts : input.context?.contracts;
  const tree=native(sql.worktree_path);
  const {writable_roots:roots=[],allowed_commands}=plan.sandbox;
  const {links=[],commands=[],submodules=false}=plan.workspace.setup ?? {};
  const {resources=[],integration_depends_on:edges=[]}=task;
  requireProof(digest(brief)===approval.brief_sha256 && native(plan.cwd)===cwd &&
    (plan.id===undefined || plan.id===task.id) && (plan.task_id===undefined || plan.task_id===task.id) &&
    approval.preflight_id===plan.preflight_id &&
    (approval.workspace_setup===undefined || equal(approval.workspace_setup,plan.workspace.setup)) &&
    (approval.refresh===undefined || approval.refresh.allow_descendant===true &&
      list(approval.refresh.probe_commands) && approval.refresh.probe_commands.length &&
      approval.refresh.probe_commands.every(c=>allowed_commands.includes(c))) &&
    plan.session.id===row.session_id && (plan.session.policy_revision===undefined ||
      plan.session.policy_revision===row.session_policy_revision) && plan.runner===(task.runner??"codex") &&
    ["codex","qwen","devin"].includes(plan.runner) && plan.model===task.model &&
    plan.workspace.kind==="git_worktree" && plan.workspace.base_ref===approval.base_ref &&
    plan.sandbox.mode==="workspace-write" && plan.sandbox.network_access===false &&
    equal(plan.owned_paths,task.owned_paths) && equal(plan.acceptance.commands,approval.acceptance.commands) &&
    list(owned) && owned.every(p=>isAbsolute(p) && native(p)===localPath(cwd,p)) &&
    equal(owned.map(native).sort(),task.owned_paths.map(p=>localPath(cwd,p)).sort()) &&
    guard.networkAccess===false && guard.workspaceKind==="git_worktree" &&
    guard.workspace.kind===guard.workspaceKind && native(guard.workspace.source_root)===cwd &&
    isAbsolute(tree) && resolve(tree)===tree && native(guard.workspace.execution_root)===tree &&
    tree!==cwd && !inside(cwd,tree) && !inside(tree,cwd) &&
    (guard.workspace.base_commit===undefined || guard.workspace.base_commit===row.base_commit) &&
    (guard.workspace.branch===undefined || guard.workspace.branch==="worker/"+row.id) &&
    (guard.workspace.setup===undefined || equal(guard.workspace.setup,plan.workspace.setup)) &&
    list(guard.allowedCommands) && list(allowed_commands) &&
    equal(sorted(guard.allowedCommands),sorted(allowed_commands)) &&
    list(guard.writableRoots) && list(roots) &&
    equal(guard.writableRoots.map(native).sort(),roots.map(native).sort()) &&
    equal((approval.writable_roots ?? []).map(native).sort(),roots.map(native).sort()) &&
    equal(commands,[]) && submodules===false && Array.isArray(links) && list(links.map(link=>link.path)) &&
    Object.keys(plan.workspace.setup ?? {}).every(key=>["commands","submodules","links"].includes(key)) && list(edges) &&
    [plan,approval,guard].every(value=>["resources","lane","integration_depends_on"].every(key=>
      value[key]===undefined || equal(task[key],value[key]))),"contract_changed");
  const inputs=plan.context.files;
  requireProof(Array.isArray(inputs) && Array.isArray(approval.context_sha256) &&
    inputs.length===approval.context_sha256.length && Array.isArray(context) &&
    context.length===inputs.length && equal(contracts ?? [],plan.context.contracts ?? []) &&
    inputs.every(({path,sha256},i)=>localPath(cwd,path)===localPath(cwd,context[i].path) &&
      hex(context[i].sha256) && context[i].sha256===approval.context_sha256[i] &&
      (sha256===undefined || sha256===context[i].sha256)),
    "context_changed");
  return {cwd,bytes,approval,inputs,tree,resources,edges,plan,guard,roots,allowed_commands,links};
}

export function packageScope(view,task,row,sql,state,member,installed,cleaned=false) {
  const {cwd,bytes,approval,inputs,tree,resources,edges,plan,guard,roots,allowed_commands,links}=packageEvidence(view,task,row,sql,member);
  const reads=new Set();
  const local=path=>relative(cwd,localPath(cwd,path)).split(sep).join("/");
  const writes=task.owned_paths.map(local);
  const names=new Set();
  const base=inputTree(state,cwd,row.base_commit);
  const seed=inputTree(state,cwd,approval.base_ref);
  if (approval.base_ref!==row.base_commit) {
    requireProof(approval.refresh?.allow_descendant===true && task.admission &&
      writes.every(path=>equal(seed.get(path),base.get(path))),"seed_changed");
    view.verifyRefresh(task,approval);
    if (!state.guarded) {
      git(cwd,["merge-base","--is-ancestor",approval.base_ref,row.base_commit]);
      git(cwd,["diff","--quiet","--no-ext-diff",approval.base_ref,row.base_commit,"--",...writes]);
    }
  }
  const extra=[...(approval.refresh?.inputs ?? []),...(approval.inputs ?? [])];
  for (const {path,sha256} of [...inputs.map(({path},i)=>({path,sha256:approval.context_sha256[i]})),...extra]) {
    const name=local(path);
    const absolute=join(cwd,name);
    const entry=base.get(name);
    requireProof(hex(sha256) && entry && ["100644","100755"].includes(entry.mode) &&
      equal(entry,seed.get(name)),"input_base_changed");
    physical(absolute);
    const changed=installed?.get(name);
    if (changed) {
      requireProof(entry.id===changed.oldId && entry.mode===changed.oldMode,"input_base_changed");
      rawFile(absolute,changed.newMode,changed.newId);
    } else {
      rawFile(absolute,entry.mode,entry.id);
      requireProof(digest(readFileSync(canonical(absolute)))===sha256,"input_changed");
    }
    names.add(name);
    reads.add(name);
  }
  for (const value of [task,approval,plan,guard]) {
    if (value.read_paths!==undefined) for (const path of value.read_paths) {
      const name=local(path);
      requireProof(names.has(name),"unsigned_read");
      reads.add(name);
    }
  }
  function future(name) {
    if (!writes.includes(name) || base.has(name) || seed.has(name)) return false;
    const absolute=join(cwd,name);
    physical(absolute);
    const change=state.changes.get(name);
    if (member && (change?.oldMode!=="000000" || change.newMode!=="100644")) return false;
    if (member && installed) rawFile(absolute,change.newMode,change.newId);
    else if (present(absolute)) return false;
    return true;
  }
  commandScope([...allowed_commands,...approval.acceptance.commands,...(approval.refresh?.probe_commands ?? [])],
    names,roots,cwd,future);
  if (member) requireProof(equal(sorted(reads),member.read_paths) && equal(sorted(writes),member.owned_paths) &&
    equal(resources,member.resources) && (task.lane ?? null)===member.lane &&
    equal(edges,member.integration_depends_on),"scope_changed");
  const result=scope(cwd,[...reads],writes,resources,[task.lane]);
  result.contract=digest(JSON.stringify([row.id,row.run_count,row.base_commit,tree,sql.guard_policy,
    sql.owned_paths,sql.input_context,digest(bytes)]));
  for (const root of roots) result.writes.push(physical(canonical(root,true)));
  for (const link of links) {
    const source=linkSource(cwd,link);
    const dest=localPath(tree,link.path);
    if (!cleaned) {
      physical(dirname(dest));
      requireProof(lstatSync(dest).isSymbolicLink() && realpathSync.native(dest)===source,"link_changed");
    }
    result.writes.push(physical(source));
  }
  return result;
}
