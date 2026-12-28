import { createHash } from "node:crypto";
import { rollingLimits, rollingRunner } from "./queue-capacity.mjs";
import { npmWorkspace } from "./queue-isolation.mjs";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { prepareBrief } from "./brief-tools.mjs";
import { briefBlocker } from "./acceptance-routing.mjs";
import { saveQueue } from "./queue-state.mjs";
import { proveGraph, requiresGraph, reservationParents, reviewGraph } from "./queue-cross.mjs";
import { parse } from "./queue-wake.mjs";
import { verifiedChecks } from "../src/app/studio-wave.js";
import { buildRuntimeContract, runtimeContractHash } from "../src/domain/worker-preflight.js";

const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const text = value => typeof value === "string" && !!value.trim();
const strings = value => Array.isArray(value) && value.every(text);
const sha = value => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
const hash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const unique = values => new Set(values).size === values.length;
const inside = path => !isAbsolute(path) && !/^\.\.(?:[\\/]|$)/.test(path);
// Only separators are interchangeable. Resolving before comparison would admit traversal.
const nativePath = path => sep==="\\" && text(path) ? path.replaceAll("/","\\") : path;
const samePath = (left,right) => text(left) && nativePath(left)===nativePath(right);
const probeId = id => text(id) && !/^(?:replace|placeholder|todo|tbd|dummy)/i.test(id.trim());

// Only in-process inspection can bind a refresh to a promotion. JSON from the inbox cannot.
const refreshKeys = new WeakMap();

class AdmissionError extends Error {}
export function requireProof(ok, reason) {
  if (!ok) throw new AdmissionError(reason);
}

export function admissionError(error) {
  if (error instanceof AdmissionError ||
      ["dispatcher_token_changed_check_queue","queue_changed_check_queue"].includes(error.message)) return error.message;
  return "admission_io_failed_check_queue";
}

export function validId(id) {
  return text(id) && /^[a-z0-9_-][a-z0-9_.-]*$/i.test(id) && !id.endsWith(".") &&
    !id.includes("..") && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(id);
}

function approvalBytes(file, id) {
  requireProof(validId(id), "invalid_approval_id");
  const dir = file + ".approvals", path = join(dir,id+".json");
  try {
    const stat = lstatSync(path);
    requireProof(lstatSync(dir).isDirectory() && stat.isFile() && stat.nlink===1 &&
      realpathSync(dir)===dir && realpathSync(path)===path, "unsafe_approval_path");
    return readFileSync(path);
  } catch (error) {
    if (error instanceof AdmissionError) throw error;
    throw new AdmissionError("approval_unavailable");
  }
}

export function promoteRequest(file, paths) {
  requireProof(strings(paths) && paths.length, "empty_promote");
  const entries = paths.map(path => {
    const id = basename(path,".json");
    requireProof(validId(id) && samePath(path,join(file+".approvals",id+".json")), "unsafe_approval_path");
    return {id,sha256:digest(approvalBytes(file,id))};
  });
  return {kind:"promote",entries};
}

export function batchHash(request) {
  requireProof(request?.kind==="promote" && Object.keys(request).length===2 &&
    Array.isArray(request.entries) && request.entries.length && request.entries.every(entry =>
      validId(entry?.id) && hash(entry.sha256) && Object.keys(entry).length===2), "invalid_promote_request");
  const pairs = request.entries.map(({id,sha256})=>[id,sha256]);
  requireProof(unique(pairs.map(([id])=>id.toLowerCase())), "duplicate_promote_id");
  return digest(JSON.stringify(pairs.sort(([a],[b])=>a<b ? -1 : 1)));
}

export function confirmed(queue, entries, batch) {
  return entries.every(({id,sha256}) => {
    const matches = queue.tasks.filter(task=>task.id===id);
    const receipt = matches[0]?.admission;
    return matches.length===1 && receipt?.batch_sha256===batch && receipt.approval_sha256===sha256;
  });
}

function approval(file, entry, source=approvalBytes) {
  const bytes = source(file,entry.id);
  requireProof(digest(bytes)===entry.sha256, "approval_changed");
  let approved;
  try { approved = parse(bytes); }
  catch { throw new AdmissionError("invalid_approval_json"); }
  requireProof(approved?.approved===true && approved.id===entry.id && samePath(approved.queue,file) &&
    text(approved.brief) && isAbsolute(approved.brief) && hash(approved.brief_sha256) &&
    text(approved.cwd) && isAbsolute(approved.cwd) && rollingRunner(approved.runner) && text(approved.model) &&
    sha(approved.base_ref) && strings(approved.depends_on) && strings(approved.owned_paths) &&
    approved.owned_paths.length && strings(approved.acceptance?.commands) && approved.acceptance.commands.length &&
    (probeId(approved.preflight_id) || (approved.refresh!==undefined && approved.preflight_id===undefined)) &&
    Array.isArray(approved.context_sha256) && approved.context_sha256.every(hash), "invalid_approval");
  if (approved.refresh!==undefined) {
    const refresh = approved.refresh;
    requireProof(refresh?.allow_descendant===true && strings(refresh.probe_commands) &&
      refresh.probe_commands.length && unique(refresh.probe_commands) &&
      (approved.preflight_id===undefined || validReceiptId(approved.preflight_id)) &&
      refresh.probe_commands.every(command=>command===command.trim() && !/[*?]/.test(command)) &&
      Array.isArray(refresh.inputs) && refresh.inputs.every(input=>text(input?.path) &&
        isAbsolute(input.path) && hash(input.sha256)), "invalid_refresh");
  }
  return approved;
}

export function requireRolling(queue, options) {
  requireProof(queue.active===true && options.land===false && !queue.strict_wave &&
    Number.isInteger(queue.maxAwaitingLead) && queue.maxAwaitingLead>0 &&
    rollingLimits(queue), "promote_requires_active_codex_rolling");
}

export function executionEvidence(value) {
  if (!value || typeof value!=="object") return false;
  return Object.entries(value).some(([key,item]) =>
    /^(?:worker(?:_?id)?|workers|result|attempts?(?:_?id|_?count)?|history|run_?(?:id|count)|started_at|finished_at|issued(?:_at)?|landed_(?:at|head))$/i.test(key) ||
    executionEvidence(item));
}

export function excluded(value) {
  if (!value || typeof value!=="object") return false;
  return Object.entries(value).some(([key,item]) =>
    (/^(?:cancelled|canceled|blocked|manual|hold|on_hold|excluded|no_dispatch|no_worker|no_code|non_code|do_not_issue|do_not_dispatch|dispatch_forbidden|dispatch_blocked|no_issue|u320)$/i.test(key) && !!item) ||
    (/^(?:dispatch|dispatchable|issuable|issue|allow_issue|allow_dispatch|dispatch_allowed|code|code_dispatch|promotable|allow_worker|issue_worker|worker_allowed|eligible)$/i.test(key) && item===false) ||
    (/^(?:kind|type|mode|policy|dispatch|dispatch_policy|status)$/i.test(key) && /^(?:u320|non[-_]code|no_code|reconcile|reconciliation|audit|manual|hold|excluded|blocked|cancelled|never|forbidden|disabled|none)$/i.test(item)) ||
    excluded(item));
}

function registration(queue, task, approved) {
  const {id,phase,runner,model,depends_on,cwd,brief,owned_paths,read_paths} = task;
  requireProof(!executionEvidence(task) && !excluded(task) && !task.manual_check && !/^u320(?:\b|_)/i.test(id) &&
    text(phase) && !/^(?:U320:|Сверка updates · без выдачи кода)/iu.test(phase.trim()), "deferred_excluded");
  requireProof(runner===approved.runner && model===approved.model && equal(depends_on,approved.depends_on) &&
    (brief===undefined || samePath(brief,approved.brief)) && (cwd===undefined || samePath(cwd,approved.cwd)) &&
    (owned_paths===undefined || equal(owned_paths,approved.owned_paths)) &&
    (read_paths===undefined || strings(read_paths)) &&
    queue.tasks.some(row=>samePath(row.cwd,approved.cwd)), "registration_mismatch");
}

function canonicalPath(path, reason, directory=true) {
  const absolute = nativePath(path);
  try {
    if (isAbsolute(absolute) && resolve(absolute)===absolute && realpathSync.native(absolute)===absolute) {
      const stat = lstatSync(absolute);
      if (stat.isDirectory() || (!directory && stat.isFile())) return absolute;
    }
  } catch {
    throw new AdmissionError(reason);
  }
  throw new AdmissionError(reason);
}

function ownedPath(root, path) {
  requireProof(text(path), "invalid_owned_path");
  const absolute = resolve(root,path.trim());
  const local = relative(root,absolute);
  requireProof(local && inside(local) && !local.includes(":"), "external_write");
  let parent = absolute;
  while (relative(root,parent)) {
    const stat = lstatSync(parent,{throwIfNoEntry:false});
    if (stat) requireProof(!stat.isSymbolicLink(), "external_write");
    parent = dirname(parent);
  }
  return absolute;
}

function workspaceSetup(root, setup) {
  if (setup==null) return null;
  const {links=[],commands=[],submodules=false} = setup;
  requireProof(Array.isArray(links) && Array.isArray(commands) && commands.every(c=>typeof c==="string") &&
    typeof submodules==="boolean", "invalid_workspace_setup");
  const normalized = {
    links:links.map(link=>{
      requireProof(text(link?.source) && text(link.path) && !isAbsolute(link.path.trim()), "invalid_workspace_link");
      ownedPath(root,link.path);
      const source = canonicalPath(resolve(root,link.source.trim()),"unsafe_setup_source",false);
      return {path:link.path.trim(),source};
    }),
    submodules, commands:commands.map(c=>c.trim()).filter(Boolean)
  };
  return links.length || submodules || normalized.commands.length ? normalized : null;
}

function expectedContract(plan, head, approved) {
  const {cwd,sandbox,context,workspace} = plan;
  const {allowed_commands=[],writable_roots=[]} = sandbox;
  requireProof(strings(allowed_commands) && strings(writable_roots) &&
    (context.contracts===undefined || strings(context.contracts)), "invalid_runtime_contract");
  const ownedPaths = plan.owned_paths.map(path=>ownedPath(cwd,path));
  requireProof(unique(ownedPaths.map(p=>p.toLowerCase())), "duplicate_owned_path");
  const writableRoots = writable_roots.map(path=>canonicalPath(path,"unsafe_writable_root"));
  requireProof(unique(writableRoots), "duplicate_writable_root");
  if (approved.writable_roots!==undefined) {
    requireProof(strings(approved.writable_roots) &&
      equal(approved.writable_roots.map(nativePath).sort(),[...writableRoots].sort()), "writable_roots_mismatch");
  } else {
    requireProof(writableRoots.every(path=>inside(relative(cwd,path))), "external_write");
  }
  return buildRuntimeContract({
    projectRoot:cwd, baseCommit:head, sandbox:sandbox.mode, ownedPaths,
    allowedCommands:allowed_commands, networkAccess:sandbox.network_access, writableRoots,
    context:context.files, contracts:context.contracts, workspaceKind:workspace.kind,
    workspaceSetup:workspaceSetup(cwd,workspace.setup), workspaceManifestSha256:null, runner:plan.runner
  });
}

function readWorker(options, task_id, part) {
  let reply;
  try { reply = options.readAdmissionWorker({task_id,include:["status",part]}); }
  catch { throw new AdmissionError(part+"_unavailable"); }
  requireProof(reply?.task_id===task_id && !reply.error && reply.status?.id===task_id, part+"_identity_mismatch");
  return reply;
}

function passedProbe(preflight) {
  return preflight.terminal===true && preflight.status==="passed" && !preflight.error &&
    Array.isArray(preflight.probes) && preflight.probes.length &&
    preflight.probes.every(p=>text(p?.command) && p.executed===true && p.passed===true && !p.error &&
      p.status!=="failed" && (p.exit_code==null || p.exit_code===0)) &&
    equal(preflight.failed_commands,[]);
}

function verifyProbe(options, plan, contract) {
  const {status,preflight} = readWorker(options,plan.preflight_id,"preflight");
  requireProof(status.worker===plan.runner && samePath(status.project_root,contract.project_root) &&
    status.base_commit===contract.base_commit && status.model===plan.model &&
    status.reasoning_effort===plan.reasoning_effort && preflight?.task_id===plan.preflight_id,
    "preflight_mismatch");
  requireProof(passedProbe(preflight), "preflight_not_passed");
  requireProof(preflight.contract && runtimeContractHash(preflight.contract)===preflight.contract_hash &&
    runtimeContractHash(contract)===preflight.contract_hash, "preflight_contract_mismatch");
}

export function validReceiptId(id) {
  return probeId(id) && validId(id) && !Object.hasOwn(Object.prototype,id);
}

export function probeRecords(queue) {
  if (queue.deferred_probes===undefined) return [];
  const records = queue.deferred_probes;
  requireProof(Array.isArray(records) && records.every(row=>
    validId(row?.id) && hash(row.key) && hash(row.identity) && hash(row.contract_hash) &&
    hash(row.commands) && hash(row.profile) &&
    (row.state==="claimed" ? row.probe_id===undefined :
      ["probing","passed","failed"].includes(row.state) && validReceiptId(row.probe_id))) &&
    unique(records.map(row=>row.key)) && unique(records.filter(row=>row.probe_id).map(row=>row.probe_id)),
    "invalid_probe_history");
  return records;
}

function probeIdentity(root, worker, model, effort, head, contractHash) {
  return digest(JSON.stringify([nativePath(root),worker,model,effort,head,contractHash]));
}

function probeKeyFor(file, entry, approved, head, contractHash, graphKey) {
  return digest(JSON.stringify([file,entry.id,entry.sha256,approved.brief_sha256,head,
    approved.refresh.probe_commands,contractHash,...(graphKey ? [graphKey] : [])]));
}

// The old approval may no longer be current when an outstanding probe terminates.
export function pollProbe(options, record) {
  const {status,preflight} = readWorker(options,record.probe_id,"preflight");
  requireProof(preflight?.task_id===record.probe_id && !preflight.error &&
    (status.worker_profile===undefined || digest(JSON.stringify(status.worker_profile))===record.profile) &&
    probeIdentity(status.project_root,status.worker,status.model,status.reasoning_effort,
      status.base_commit,record.contract_hash)===record.identity &&
    (status.run_count===1 || (status.status==="queued" && status.run_count===0)) &&
    (preflight.run_count===undefined || preflight.run_count===status.run_count) &&
    (preflight.run===undefined || preflight.run===status.run_count), "preflight_mismatch");
  if (["queued","starting","running"].includes(status.status)) {
    requireProof(preflight.terminal===false && preflight.status==="running" &&
      (preflight.contract_hash===undefined || preflight.contract_hash===record.contract_hash) &&
      (preflight.contract===undefined || runtimeContractHash(preflight.contract)===record.contract_hash),
      "preflight_ambiguous");
    return "probing";
  }
  requireProof(["completed","failed","cancelled"].includes(status.status) && preflight.terminal===true,
    "preflight_ambiguous");
  requireProof(preflight.contract && preflight.contract_hash===record.contract_hash &&
    runtimeContractHash(preflight.contract)===record.contract_hash, "preflight_contract_mismatch");
  if (status.status!=="completed" || !passedProbe(preflight) ||
    (status.exit_code!=null && status.exit_code!==0) ||
    (preflight.worker_outcome && preflight.worker_outcome.status!==status.status) ||
    digest(JSON.stringify(preflight.probes.map(p=>p.command).sort()))!==record.commands ||
    preflight.probes.some(p=>["cancelled","running","pending","lost"].includes(p.status) ||
      p.cancelled || p.timed_out)) return "failed";
  return "passed";
}

function gitResult(options, cwd, args) {
  try { return options.admissionGit(cwd,args); }
  catch { throw new AdmissionError("admission_git_unavailable"); }
}

export function gitSucceeded(result) {
  return result?.status===0 && result.error==null && result.signal==null;
}

function currentHead(options, cwd) {
  canonicalPath(cwd,"unsafe_project");
  const git = gitResult(options,cwd,["rev-parse","HEAD"]);
  const head = git?.stdout?.trim();
  requireProof(gitSucceeded(git) && sha(head), "admission_stale_head");
  return head;
}

export function requireQuietIndex(git, gitDir, head, reason) {
  const clean = result=>gitSucceeded(result) && result.stdout==="" &&
    (result.stderr===undefined || result.stderr==="");
  try {
    for (const marker of ["MERGE_HEAD","CHERRY_PICK_HEAD","REVERT_HEAD","rebase-merge","rebase-apply",
      "sequencer","BISECT_LOG","index.lock"]) {
      requireProof(lstatSync(join(gitDir,marker),{throwIfNoEntry:false})===undefined, reason);
    }
    requireProof(clean(git(["ls-files","--unmerged","-z"])), reason);
    // REBASE_HEAD can outlive the operation. Only a regular pseudoref and a
    // clean whole index allow this exception, not merely a clean pathspec.
    const path = join(gitDir,"REBASE_HEAD");
    const stat = lstatSync(path,{throwIfNoEntry:false});
    if (stat===undefined) return;
    requireProof(stat.isFile() && stat.nlink===1 && (stat.size===40 || stat.size===41), reason);
    const ref = readFileSync(path,"utf8");
    requireProof(/^(?!0{40})[a-f0-9]{40}\n?$/.test(ref), reason);
    requireProof(clean(git(["diff","--cached","--quiet","--no-ext-diff","--ignore-submodules=none",head,"--"])), reason);
  } catch (error) {
    if (error instanceof AdmissionError) throw error;
    throw new AdmissionError("integration_state_unknown");
  }
}

function verifyTree(options, cwd, base, head, {paths,future}, currentInputs=false) {
  const git = args=>gitResult(options,cwd,args);
  const root = git(["rev-parse","--show-toplevel"]);
  requireProof(gitSucceeded(root) && samePath(root.stdout?.trim(),cwd),"refresh_project_mismatch");
  const dir = git(["rev-parse","--absolute-git-dir"]);
  requireProof(gitSucceeded(dir) && text(dir.stdout), "integration_state_unknown");
  const gitDir = canonicalPath(dir.stdout.trim(),"integration_state_unknown");
  requireQuietIndex(git,gitDir,head,"integration_in_progress");
  requireProof(gitSucceeded(git(["merge-base","--is-ancestor",base,head])), "refresh_not_descendant");
  const scoped = args=>git(["--literal-pathspecs",...args,"--",...paths]);
  // For an owner-derived snapshot its inputs were read on the current
  // descendant. Still prove ancestry, clean checkout/index, exact bytes and
  // a fresh probe bound to this HEAD. Never reinterpret a legacy grant.
  for (const refs of [...(currentInputs ? [] : [[base,head]]),["--cached",head],[]]) {
    const diff = scoped(["diff","--quiet","--no-ext-diff","--no-renames","--ignore-submodules=none",...refs]);
    requireProof(gitSucceeded(diff) && diff.stdout==="", "refresh_tree_changed");
  }
  const others = scoped(["ls-files","--others","-z"]);
  requireProof(gitSucceeded(others) && others.stdout==="", "refresh_untracked");
  const tracked = scoped(["ls-files","-v","-z"]);
  requireProof(gitSucceeded(tracked) && typeof tracked.stdout==="string" &&
    tracked.stdout.split("\0").every(line=>!line || line.startsWith("H ")), "refresh_index_unverified");
  if (future.length) {
    const tree = git(["--literal-pathspecs","ls-tree","-z","--name-only",head,"--",...future]);
    requireProof(gitSucceeded(tree) && tree.stdout==="", "future_test_tracked");
    for (const path of future) {
      requireProof(!lstatSync(safeInputPath(cwd,path),{throwIfNoEntry:false}), "future_test_exists");
    }
  }
}

function safeInputPath(cwd, path) {
  requireProof(text(path) && path===path.trim() && !/[\0\r\n]/.test(path) &&
    !path.split(/[\\/]/).includes(".."), "unsafe_refresh_path");
  const absolute = resolve(cwd,path);
  requireProof(!isAbsolute(path) || samePath(path,absolute), "unsafe_refresh_path");
  const local = relative(cwd,absolute);
  requireProof(local && (!inside(local) || !local.includes(":")), "unsafe_refresh_path");
  for (let part=absolute; part!==dirname(part); part=dirname(part)) {
    const stat = lstatSync(part,{throwIfNoEntry:false});
    if (stat) requireProof(!stat.isSymbolicLink() && (stat.isDirectory() ||
      (part===absolute && stat.isFile() && stat.nlink===1)), "unsafe_refresh_path");
  }
  return absolute;
}

// Accept literal argv only. In particular, do not expand a shell expression to discover files.
// The generator can emit a standalone checkout stamp on the first line.
// Only update that stamp, only in the ephemeral, re-probed launch payload.
// Any reference in actual instructions or contracts is a hard constraint.
export function launchSnapshot(plan,head,moving=false) {
  const {workspace,sandbox,context}=plan;
  const base=workspace.base_ref;
  if(base===head)return plan;
  const prefix="База "+base+".";
  const stamped=moving && typeof plan.task==="string" && plan.task.startsWith(prefix) &&
    /^\r?\n/.test(plan.task.slice(prefix.length));
  const body=stamped ? plan.task.slice(prefix.length) : plan.task;
  const binding=JSON.stringify([body,plan.title,plan.goal,plan.acceptance,sandbox.allowed_commands,
    workspace.setup,context.contracts]).toLowerCase();
  requireProof(sha(base) && sha(head) && !binding.includes(base.toLowerCase()),"brief_pinned_base");
  return {...plan,...(stamped?{task:"База "+head+"."+body}:{}),workspace:{...workspace,base_ref:head}};
}

// Recognise literal, already registered invocations. This parser never
// runs a command. In particular a script cannot become a checkout probe.
function registeredTool(command,plan,approved) {
  if(command==='pwsh -NoProfile -Command "$PSVersionTable.PSVersion.ToString()"')
    return {paths:[],allowFutureTests:false};
  const script=/^pwsh(?:\.exe)? -NoProfile -File ((?:[\w-]+\/)+[\w.-]+\.ps1)$/.exec(command);
  const tsc=/^((?:[\w-]+\/)*)node_modules\/\.bin\/tsc(?:\.cmd)? -p ((?:[\w-]+\/)*tsconfig(?:\.[\w-]+)*\.json) --incremental false$/.exec(command);
  if(!script && !tsc)return;
  requireProof(plan.sandbox?.allowed_commands?.includes(command),"unresolved_command_input");
  requireProof(!approved.refresh.probe_commands.includes(command),"probe_commands_not_allowed");
  if(script){
    const path=safeInputPath(plan.cwd,script[1]);
    const owned=plan.owned_paths.some(p=>resolve(plan.cwd,p)===path);
    const test=owned && /\/test-[\w.-]+\.ps1$/.test(script[1]) && plan.acceptance?.commands?.includes(command);
    requireProof(test || !owned && lstatSync(path,{throwIfNoEntry:false})?.isFile(),"unsafe_script_input");
    return {paths:[path],allowFutureTests:!!test};
  }
  // The tool comes from the isolated npm mount, not an executable in
  // the checkout. Bind both manifests as well as the exact project.
  const [,dir,project]=tsc,mount=dir+"node_modules";
  requireProof(project.slice(0,project.lastIndexOf("/")+1)===dir &&
    plan.workspace?.setup?.links?.some(link=>link.path===mount && link.source===mount),
    "unresolved_command_input");
  return {paths:[project,dir+"package.json",dir+"package-lock.json"].map(p=>safeInputPath(plan.cwd,p)),
    allowFutureTests:false};
}

export function commandInputs(command, plan, approved) {
  const registered=registeredTool(command,plan,approved);
  if(registered)return registered;
  requireProof(!/[\r\n\0$&|;<>\x60*?%]/.test(command), "unresolved_command_input");
  const words = [];
  const token = /\s*(?:"([^"]+)"|'([^']+)'|([^\s'",]+))(,|(?=\s|$))/y;
  const end = command.trimEnd().length;
  let continued = false;
  while (token.lastIndex<end) {
    const match = token.exec(command);
    requireProof(match, "unresolved_command_input");
    const word = match[1] ?? match[2] ?? match[3];
    const comma = match[4]===",";
    if (comma || continued) {
      requireProof(/^Get-Content$/i.test(words[0]) && !word.startsWith("-") &&
        !/^-encoding$/i.test(words.at(-1)) && (!comma || token.lastIndex<end), "unresolved_command_input");
    }
    continued = comma;
    words.push(word);
  }
  const [tool,...args] = words;
  requireProof(/^[\w.-]+$/.test(tool) && !/^(?:pwsh|powershell|cmd|bash|sh|zsh)(?:\.exe)?$/i.test(tool),
    "unresolved_command_input");
  const paths = [];
  const content = /^(?:Get-Content|cat|gc|type)$/i.test(tool);
  const npm = /^npm(?:\.cmd)?$/i.test(tool);
  const cargo = /^cargo(?:\.exe)?$/i.test(tool);
  if (cargo && (args[0]==="update" || args[0]==="tree")) {
    const update = args[0]==="update";
    const version = /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/;
    const packages = new Set(), flags = new Set();
    let manifest;
    let pinned = false;
    for (let i=1;i<args.length;i++) {
      const flag = args[i];
      const invert = !update && (flag==="-i" || flag==="--invert");
      if (flag==="-p" || flag==="--package" || invert) {
        const spec = args[++i];
        requireProof(text(spec), "unresolved_command_input");
        const parts = spec.split("@");
        const name = parts[0];
        requireProof(/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(name) &&
          (parts.length===1 || (parts.length===2 && version.test(parts[1]))) &&
          !packages.has(name) && !flags.has("--precise") && !flags.has("--invert") && (!invert || !packages.size),
          "unresolved_command_input");
        if (invert) flags.add("--invert");
        if (parts.length===2) pinned = true;
        packages.add(name);
        continue;
      }
      requireProof(!flags.has(flag), "unresolved_command_input");
      flags.add(flag);
      if (flag==="--offline" || flag===(update ? "--dry-run" : "--locked")) continue;
      if (!update && flag==="--duplicates") continue;
      const value = args[++i];
      requireProof(text(value), "unresolved_command_input");
      if (flag==="--manifest-path") {
        requireProof(/^(?:\w[\w-]*[\\/])*Cargo\.toml$/.test(value) && basename(value)==="Cargo.toml",
          "unresolved_command_input");
        manifest = safeInputPath(plan.cwd,value);
      } else if (update && flag==="--precise") {
        requireProof(packages.size===1 && version.test(value), "unresolved_command_input");
      } else if (!update && flag==="--depth") {
        requireProof(/^\d+$/.test(value), "unresolved_command_input");
      } else if (!update && flag==="--features") {
        requireProof(value==="test-support", "unresolved_command_input");
      } else if (!update && flag==="-e") {
        requireProof(value==="features", "unresolved_command_input");
      } else if (!update && flag==="--target") {
        requireProof(value==="all" || value==="x86_64-pc-windows-msvc", "unresolved_command_input");
      } else throw new AdmissionError("unresolved_command_input");
    }
    // Without --locked even a tree read can rewrite Cargo.lock. Only allow
    // an explicitly registered worker to do that in its own output, never
    // the probe. A locked depth-zero query resolves the same dependency
    // graph as depth one; depth controls the rendering of that graph.
    const twin=command.replace(" tree "," tree --locked ");
    const unlocked=!update && !flags.has("--locked") && !pinned &&
      (packages.size===1 || !!manifest && !packages.size) &&
      flags.size===(manifest?3:2) && flags.has("--depth") &&
      / --depth [01]$/.test(command) && [twin,twin.replace(/ --depth 1$/," --depth 0")]
        .some(cmd=>approved.refresh.probe_commands.includes(cmd));
    requireProof(flags.has("--offline") && (update ? packages.size : flags.has("--locked") || unlocked),
      "unresolved_command_input");
    if (flags.has("--duplicates")) {
      requireProof(!packages.size && !flags.has("-e") && !flags.has("--features") &&
        !flags.has("--depth") && !flags.has("--target"), "unresolved_command_input");
    } else if (flags.has("-e")) {
      requireProof(!pinned && flags.has("--invert") && !flags.has("--features") && !flags.has("--target"),
        "unresolved_command_input");
    } else if (!update && (!manifest || flags.has("--features"))) {
      // Only an unversioned single-package depth query can omit the manifest.
      requireProof(!pinned && packages.size===1 && !flags.has("--invert") && flags.has("--depth") &&
        !flags.has("--target"), "unresolved_command_input");
      if (!manifest && !unlocked) return {paths,allowFutureTests:false};
      if (!manifest) manifest=safeInputPath(plan.cwd,"Cargo.toml");
    }
    requireProof(manifest, "unresolved_command_input");
    const lock = join(dirname(manifest),"Cargo.lock");
    requireProof(!(update || unlocked) || plan.owned_paths.some(path=>resolve(plan.cwd,path)===lock), "unowned_cargo_lock");
    requireProof(!(update || unlocked) || !approved.refresh.probe_commands.includes(command), "probe_commands_not_allowed");
    return {paths:[manifest,lock],allowFutureTests:false};
  }
  if (/^Get-FileHash$/i.test(tool)) {
    const [algorithm,digestName,literal,path] = args;
    requireProof(args.length===4 && /^-Algorithm$/i.test(algorithm) && /^SHA256$/i.test(digestName) &&
      /^-LiteralPath$/i.test(literal) && isAbsolute(path) && !/[[\],{}()=]/.test(path),
      "unresolved_command_input");
    return {paths:[path],allowFutureTests:false};
  }
  if (tool==="node" && args[0]==="--test") {
    const tests = args.slice(1);
    requireProof(tests.length && tests.every(path=>!/^[-@~]|[[\],{}()=]/.test(path) &&
      /\.[cm]?[jt]s$/.test(path)), "unresolved_command_input");
    return {paths:tests,allowFutureTests:true};
  }
  if (npm && args[0]==="--prefix") {
    if (["ci","ls","run","update"].includes(args[2])) {
      const [,path,op,...tail]=args;
      const name=/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
      const argv=tail.join(" ");
      requireProof(/^[\w][\w/-]*$/.test(path) && inside(relative(plan.cwd,resolve(plan.cwd,path))) &&
        ((op==="ci" && equal(tail,["--offline","--no-audit","--no-fund"])) ||
        (op==="ls" && tail.length===1 && name.test(tail[0])) ||
        (op==="run" && name.test(tail[0]??"") && (tail.length===1 || equal(tail.slice(1),["--","--version"]))) ||
        (op==="update" && tail.length===6 && name.test(tail[5]) &&
          argv==="--offline --package-lock-only --ignore-scripts --no-audit --no-fund "+tail[5])),
        "unresolved_command_input");
      const dir=canonicalPath(safeInputPath(plan.cwd,path),"unsafe_npm_prefix"),lock=join(dir,"package-lock.json");
      requireProof(!approved.refresh.probe_commands.includes(command),"probe_commands_not_allowed");
      requireProof(op!=="update" || plan.owned_paths.some(file=>resolve(plan.cwd,file)===lock),"unowned_npm_lock");
      return {paths:[join(dir,"package.json"),lock],allowFutureTests:false};
    }
    requireProof(args[2]==="test" && (args.length===3 || args[3]==="--") &&
      inside(relative(plan.cwd,resolve(plan.cwd,args[1]))), "unresolved_command_input");
    const prefix = canonicalPath(safeInputPath(plan.cwd,args[1]),"unsafe_npm_prefix");
    for (const arg of args.slice(4)) {
      if (/^--pool=(?:threads|forks|vmThreads|vmForks)$/.test(arg) || arg==="--run") continue;
      requireProof(!/^[-@~]|[[\],{}()=]/.test(arg) &&
        inside(relative(prefix,resolve(prefix,arg))), "unsafe_npm_input");
      paths.push(safeInputPath(prefix,arg));
    }
    return {paths,allowFutureTests:true};
  }
  if (!npm && /\.(?:ps1|m?js|py|sh|cmd|bat)$/i.test(tool)) paths.push(tool);
  let target = false;
  for (let i=0;i<args.length;i++) {
    const arg = args[i];
    if (npm && /^--prefix(?:=|$)/.test(arg)) throw new AdmissionError("unresolved_command_input");
    if (cargo && args[0]==="test" && arg==="--") {
      const name=/^(?:[a-z_]\w*::)*[a-z_]\w*(?:::)?$/i;
      const filters=args.slice(i+1);
      // Preserve explicitly registered libtest exclusions verbatim.
      // A dangling flag or a value that is a path cannot be a test name.
      requireProof(filters.every((filter,index)=>name.test(filter) ||
        filter==="--skip" && index+1<filters.length && name.test(filters[index+1]) &&
          plan.acceptance?.commands?.includes(command) && !approved.refresh.probe_commands.includes(command) ||
        /^(?:--nocapture|--exact|--ignored|--test-threads=\d+)$/.test(filter)), "unresolved_command_input");
      break;
    }
    if (cargo && /^--target-dir(?:=|$)/.test(arg)) {
      const path = arg==="--target-dir" ? args[++i] : arg.slice("--target-dir=".length);
      requireProof(!target && text(path) && isAbsolute(path) &&
        approved.writable_roots?.some(root=>samePath(root,path)) &&
        plan.sandbox.writable_roots?.some(root=>samePath(root,path)), "unapproved_target_dir");
      target = true;
      continue;
    }
    if (cargo) requireProof(!arg.includes("@") && !/^--precise(?:=|$)|^\d+\.\d+\.\d+$/.test(arg),
      "unresolved_command_input");
    if (content && /^-(?:raw|literalpath|path)$/i.test(arg)) continue;
    if (content && /^-encoding$/i.test(arg)) {
      requireProof(/^(?:utf8|utf8bom|utf8nobom|unicode|ascii)$/i.test(args[++i]), "unresolved_command_input");
      continue;
    }
    requireProof(!/^(?:-e|--eval|-c|--command|--require|-r)$/i.test(arg), "unresolved_command_input");
    const value = arg.replace(/^--?[\w-]+=/,"");
    if (content || /[\\/]|\.[a-z0-9_]+$/i.test(value)) {
      requireProof(!/^[-@~]|[[\],{}()=]/.test(value), "unresolved_command_input");
      paths.push(value);
    } else {
      requireProof(/^--?[\w-]+$/.test(arg) || (cargo || npm || /^(?:git|pnpm|go)$/i.test(tool)) &&
        !args.slice(0,i).includes("--") && /^[\w-]+$/.test(arg), "unresolved_command_input");
    }
  }
  requireProof(!content || paths.length, "unresolved_command_input");
  return {paths,allowFutureTests:false};
}

export function refreshScope(task, plan, approved, inputs, reads) {
  const {cwd,sandbox,context} = plan;
  const {probe_commands,inputs:extra} = approved.refresh;
  requireProof(strings(sandbox.allowed_commands) &&
    probe_commands.every(command=>sandbox.allowed_commands.includes(command)), "probe_commands_not_allowed");
  const signed = new Set(context.files.map(item=>safeInputPath(cwd,item.path)));
  for (const item of extra) {
    const path = safeInputPath(cwd,item.path);
    requireProof(!signed.has(path),"duplicate_refresh_input");
    signed.add(path);
    inputs.push({path,expected:item.sha256});
  }
  for (const list of [task.read_paths,plan.read_paths,approved.read_paths]) {
    if (list===undefined) continue;
    requireProof(strings(list) && list.every(path=>signed.has(resolve(cwd,path)) &&
      safeInputPath(cwd,path)), "unsigned_read_path");
  }
  const future = new Set();
  for (const command of sandbox.allowed_commands) {
    const {paths,allowFutureTests} = commandInputs(command,plan,approved);
    for (const input of paths) {
      const path = resolve(cwd,input);
      if (!signed.has(path)) {
        requireProof(allowFutureTests && plan.owned_paths.some(owned=>resolve(cwd,owned)===path) &&
          !lstatSync(path,{throwIfNoEntry:false}), "unsigned_command_input");
        future.add(relative(cwd,path).split(sep).join("/"));
      }
      safeInputPath(cwd,input);
    }
  }
  for (const path of signed) {
    const local = relative(cwd,path);
    reads.add(inside(local) ? local : path);
  }
  const scope = new Set();
  for (const path of [...plan.owned_paths,...signed]) {
    const local = relative(cwd,safeInputPath(cwd,path));
    if (inside(local)) scope.add(local.split(sep).join("/"));
  }
  return {paths:[...scope],future:[...future]};
}

// The first attempt of an exact grant has no refresh probe key. A later
// controlled landing must still prove the original preflight, the immutable
// admission and the exact return chain on one base, not just a green label.
function exactContinuation(file,row,status,parent,entry,options,land){
  const receipt=row.admission,id=row.worker_id,run=status.run_count;
  requireProof(parent.refresh===undefined && receipt.probe_key===undefined &&
    receipt.previous?.status==="deferred" && parent.preflight_id===receipt.preflight_id &&
    status.preflight_source_id===receipt.preflight_id && parent.base_ref===receipt.base_ref &&
    status.base_commit===receipt.base_ref && row.base_commit===receipt.base_ref &&
    status.id===id && row.run===run && row.result?.run===run && row.result?.workerId===id &&
    row.history?.length===run-1 && Array.isArray(options.events) &&
    receipt.batch_sha256===batchHash({kind:"promote",entries:[entry]}) &&
    receipt.brief_sha256===parent.brief_sha256 && samePath(row.brief,parent.brief) &&
    samePath(row.cwd,parent.cwd) && equal(row.owned_paths,parent.owned_paths),"dependency_approval_mismatch");
  let last=0;
  for(let attempt=1;attempt<run;attempt++){
    const prior=row.history[attempt-1];
    const events=options.events.filter(e=>e.task_id===id && e.run_id==="run-"+id+"-"+attempt);
    const checks=events.filter(e=>e.actor==="supervisor" && e.event_type==="supervisor.acceptance");
    const returns=events.filter(e=>e.actor==="lead" && e.event_type==="lead.rework");
    requireProof(prior?.id===row.id && prior.status==="blocked" && prior.worker_id===id &&
      prior.run===attempt && prior.base_commit===receipt.base_ref && prior.result?.workerId===id &&
      prior.result?.run===attempt && prior.result?.acceptance?.passed===false &&
      checks.length===1 && returns.length===1 && last<checks[0].id && checks[0].id<returns[0].id &&
      returns[0].id<land.id && !events.some(e=>e.event_type==="supervisor.landed"),"dependency_approval_mismatch");
    const old=JSON.parse(checks[0].payload);
    requireProof(old.run===attempt && old.status==="failed" && old.passed===false &&
      equal(old.checks,prior.result.acceptance.checks),"dependency_approval_mismatch");
    last=returns[0].id;
  }
  const raw=JSON.parse(checkedBytes(row.brief,receipt.brief_sha256,"brief_changed"));
  const plan=prepareBrief({...row},raw);
  requireProof(plan.preflight_id===receipt.preflight_id && plan.workspace?.base_ref===receipt.base_ref &&
    equal(plan.acceptance.commands,parent.acceptance.commands),"dependency_approval_mismatch");
  verifyProbe(options,plan,expectedContract(plan,receipt.base_ref,parent));
}

export function verifyParentReceipt(file,queue,row,status,commands,options,controlEvent) {
  const {id}=row, worker=row.worker_id ?? row.result?.workerId;
  const deps=row.depends_on===undefined ? [] : row.depends_on;
  const entry = {id,sha256:row.admission.approval_sha256};
  const parent = approval(file,entry);
  requireProof(equal(parent.depends_on,deps) && equal(parent.acceptance.commands,commands), "dependency_approval_mismatch");
  const blockedContinuation=controlEvent && status.run_count>1;
  requireProof(!controlEvent || blockedContinuation || status.base_commit===row.admission.base_ref,
    "dependency_approval_mismatch");
  if (blockedContinuation) {
    requireProof(controlEvent.actor==="supervisor" &&
      controlEvent.event_type==="supervisor.landed" && controlEvent.task_id===worker &&
      controlEvent.run_id==="run-"+worker+"-"+status.run_count && Number.isSafeInteger(controlEvent.id) &&
      controlEvent.id>0 && (row.event_id===undefined || row.event_id===controlEvent.id),
      "dependency_approval_mismatch");
  }
  if (blockedContinuation && row.admission.probe_key===undefined)
    return exactContinuation(file,row,status,parent,entry,options,controlEvent);
  if (row.admission.probe_key!==undefined) {
    requireProof(hash(row.admission.probe_key),"dependency_approval_mismatch");
    const receipt = row.admission;
    const record = probeRecords(queue).find(item=>item.key===receipt.probe_key);
    // A supervisor continuation keeps the original preflight and worker.
    // A blocked continuation has no installed landing; its event was bound
    // to the current run by both the SQL and control proofs.
    const changedBase=status.base_commit!==receipt.base_ref;
    const continued=(blockedContinuation || changedBase && options.authorize && row.event_id) &&
      row.run===status.run_count && row.result?.run===row.run &&
      row.base_commit===status.base_commit && sha(row.base_commit) && sha(receipt.base_ref) &&
      row.history?.some(attempt=>attempt.id===row.id && attempt.worker_id===worker &&
        attempt.base_commit===receipt.base_ref && Number.isInteger(attempt.run) &&
        attempt.run>0 && attempt.run<row.run) &&
      gitSucceeded(gitResult(options,row.cwd,["merge-base","--is-ancestor",receipt.base_ref,row.base_commit]));
    requireProof(parent.refresh && parent.brief_sha256===receipt.brief_sha256 &&
      ((!changedBase && !blockedContinuation) || continued) && sha(receipt.base_ref) &&
      record?.id===id && record.graph_sha256===receipt.graph_sha256 && record.state==="passed" && record.probe_id===receipt.preflight_id &&
      probeKeyFor(file,entry,parent,receipt.base_ref,record.contract_hash,receipt.graph_sha256)===record.key &&
      admissionBatch({kind:"promote",entries:[entry]},record.key)===receipt.batch_sha256,
      "dependency_approval_mismatch");
  }
}

function verifyDependencies(file, queue, task, plan, head, options) {
  const visiting = new Set(), checked = new Map();
  function visit(id) {
    requireProof(!visiting.has(id), "dependency_cycle");
    if (checked.has(id)) return checked.get(id);
    const matches = queue.tasks.filter(row=>row.id===id);
    requireProof(matches.length===1, "dependency_unknown");
    const row = matches[0];
    visiting.add(id);
    const deps = row.depends_on===undefined ? [] : row.depends_on;
    requireProof(strings(deps) && unique(deps), "invalid_dependencies");
    const workers = deps.map(visit);
    requireProof(unique(workers), "duplicate_dependency_worker");
    visiting.delete(id);
    if (row===task) return workers;
    const worker = row.worker_id ?? row.result?.workerId;
    requireProof(row.status==="landed" && sha(row.landed_head) && text(worker) &&
      (row.result?.workerId===undefined || row.result.workerId===worker) &&
      (row.cwd===undefined || samePath(row.cwd,plan.cwd)), "dependency_not_landed");
    const {status,result} = readWorker(options,worker,"result");
    const commands = result?.acceptance?.commands;
    requireProof(samePath(status.project_root,plan.cwd) && result?.task_id===worker &&
      result.status==="completed" && result.exit_code===0 && !result.attention_reason &&
      result.landed?.at && result.landed.head===row.landed_head &&
      (result.run_count===undefined || result.run_count===status.run_count) &&
      strings(commands) && (row.acceptance===undefined || equal(row.acceptance.commands,commands)) &&
      verifiedChecks({...result,run_count:status.run_count},{acceptance:{commands}}), "dependency_unverified");
    if (row.admission) verifyParentReceipt(file,queue,row,status,commands,options);
    requireProof(gitResult(options,plan.cwd,["merge-base","--is-ancestor",row.landed_head,head])?.status===0,
      "dependency_not_ancestor");
    checked.set(id,worker);
    return worker;
  }
  const workers = visit(task.id);
  requireProof(plan.depends_on===undefined || equal(plan.depends_on,workers), "brief_dependencies_mismatch");
}

function checkedBytes(path, expected, reason) {
  try {
    const bytes = readFileSync(path);
    requireProof(digest(bytes)===expected, reason);
    return bytes;
  } catch { throw new AdmissionError(reason); }
}

function verify(file, queue, task, entry, options, derive=false) {
  if (task.admission_history!==undefined && lstatSync(file+".wake.json",{throwIfNoEntry:false}))
    requireProof(typeof options.authorize==="function","renewal_owner_required");
  const approved = approval(file,entry,options.stageBytes);
  const authorization=options.authorize?.(task,approved);
  registration(queue,task,approved);
  const project = canonicalPath(approved.cwd,"unsafe_project");
  const bytes = checkedBytes(approved.brief,approved.brief_sha256,"brief_changed");
  const staged = {...task,brief:task.brief ?? approved.brief,owned_paths:approved.owned_paths};
  let plan;
  try {
    const raw = JSON.parse(bytes.toString("utf8"));
    requireProof(samePath(raw.cwd,project),"invalid_admission_brief");
    staged.cwd = raw.cwd;
    plan = prepareBrief(staged,raw);
  }
  catch { throw new AdmissionError("invalid_admission_brief"); }
  staged.cwd = task.cwd ?? approved.cwd;
  if (authorization?.context) {
    requireProof(authorization.moving && approved.refresh?.pins?.length &&
      approved.refresh.current_inputs===true,"context_mismatch");
    plan={...plan,context:authorization.context};
  }
  // Parse commands against the exact registered setup, not against the
  // derived absolute source of a separately verified npm replica.
  const registeredPlan=plan;
  if(authorization?.moving && approved.refresh)
    plan=npmWorkspace(file,task,plan,approved.brief_sha256);
  const {cwd,workspace,context,sandbox} = plan;
  requireProof(text(plan.task) && text(plan.title) && text(plan.goal?.objective) &&
    plan.followup_of===undefined && (plan.id===undefined || plan.id===task.id) &&
    (plan.task_id===undefined || plan.task_id===task.id) && plan.runner===approved.runner &&
    plan.model===approved.model && text(plan.reasoning_effort) && equal(plan.owned_paths,approved.owned_paths) &&
    plan.preflight_id===approved.preflight_id && workspace?.kind==="git_worktree" &&
    workspace.base_ref===approved.base_ref && sandbox?.mode==="workspace-write" && sandbox.network_access===false,
    "brief_scope_mismatch");
  requireProof(equal(plan.acceptance.commands,approved.acceptance.commands) &&
    plan.acceptance.commands.every(command=>plan.task.includes(command)), "brief_commands_mismatch");
  requireProof(Array.isArray(context?.files) && context.files.length===approved.context_sha256.length,
    "context_mismatch");
  const reads = new Set(task.read_paths);
  const inputs = context.files.map((item,index)=>{
    const expected = approved.context_sha256[index];
    requireProof(text(item?.path) && (item.sha256===undefined || item.sha256===expected), "context_mismatch");
    const path = resolve(cwd,item.path);
    const local = relative(cwd,path);
    if (inside(local)) reads.add(local);
    if (!approved.refresh) checkedBytes(path,expected,"context_changed");
    return {path,expected};
  });
  let scope;
  if (approved.refresh) scope=refreshScope(task,registeredPlan,approved,inputs,reads);
  else if (authorization?.renewal) {
    const signed = new Set(inputs.map(item=>safeInputPath(cwd,item.path)));
    for (const list of [task.read_paths,plan.read_paths]) {
      if (list!==undefined) requireProof(strings(list) && list.every(path=>signed.has(safeInputPath(cwd,path))),
        "unsigned_read_path");
    }
    const paths=[...plan.owned_paths,...signed].map(path=>relative(cwd,safeInputPath(cwd,path)));
    requireProof(paths.every(inside),"external_write");
    scope={paths:paths.map(path=>path.split(sep).join("/")),future:[]};
  }
  staged.read_paths = [...reads];
  const head = derive && approved.refresh ? currentHead(options,cwd) : approved.base_ref;
  const fresh = head!==approved.base_ref || !plan.preflight_id;
  requireProof(!fresh || (derive && approved.refresh), "seed_preflight_required");
  if (head!==approved.base_ref) {
    plan = launchSnapshot(plan,head,authorization?.moving && approved.refresh.current_inputs===true);
  }
  function checkHead() {
    requireProof(currentHead(options,cwd)===head, "admission_stale_head");
  }
  checkHead();
  const blocker = briefBlocker(plan,head);
  requireProof(!blocker, blocker);
  const contract = expectedContract(plan,head,approved);
  if (authorization?.renewal?.contract)
    requireProof(equal(authorization.renewal.contract,contract),"renewal_probe_changed");
  function graphKey(access) {
    if (access?.cross) {
      requireProof(access.cross.targets.some(t=>samePath(t.cwd,cwd) && t.head===head),"cross_base");
      return access.cross.key;
    }
    if (!requiresGraph(queue,task,approved) && !reservationParents(queue,task,plan,approved,access?.moving).length) return;
    requireProof(!options.authorize,"cross_authorization");
    reviewGraph(file,task,approved);
    return proveGraph(file,queue,task,plan,approved,head,{
      snapshot:options.snapshot,git:options.admissionGit,cli:(tool,args)=>options.readAdmissionWorker(args)
    }).key;
  }
  const graph_sha256=graphKey(authorization);
  requireProof(!task.admission || task.admission.graph_sha256===graph_sha256,"cross_changed");
  let claim, record;
  const history = probeRecords(queue).filter(row=>row.id.toLowerCase()===task.id.toLowerCase());
  requireProof(!history.some(row=>["claimed","probing"].includes(row.state)), "probe_unresolved");
  if (approved.refresh) {
    const commands = approved.refresh.probe_commands;
    const contractHash = runtimeContractHash(contract);
    const key = probeKeyFor(file,entry,approved,head,contractHash,graph_sha256);
    claim = {id:task.id,key,state:"claimed",contract_hash:contractHash,
      ...(graph_sha256 ? {graph_sha256} : {}),
      identity:probeIdentity(cwd,plan.runner,plan.model,plan.reasoning_effort,head,contractHash),
      profile:digest(JSON.stringify(plan.worker_profile ?? "standard")),
      commands:digest(JSON.stringify([...commands].sort()))};
    if (fresh) {
      record = history.find(row=>row.key===key);
      if (record) {
        requireProof(record.state==="passed" && record.graph_sha256===graph_sha256 && record.contract_hash===claim.contract_hash &&
          record.identity===claim.identity && record.profile===claim.profile &&
          record.commands===claim.commands && record.probe_id!==approved.preflight_id, "probe_not_passed");
        plan = {...plan,preflight_id:record.probe_id};
      }
    } else {
      record = {...claim,probe_id:plan.preflight_id};
    }
    if (record) requireProof(pollProbe(options,record)==="passed","preflight_not_passed");
  } else {
    verifyProbe(options,plan,contract);
  }
  if (!graph_sha256) verifyDependencies(file,queue,task,plan,head,options);
  function checkFiles() {
    requireProof(graphKey(options.authorize?.(task,approved))===graph_sha256,"cross_changed");
    if (scope) verifyTree(options,cwd,approved.base_ref,head,scope,
      authorization?.moving && approved.refresh?.current_inputs===true && !!approved.qa_key);
    requireProof(digest((options.stageBytes ?? approvalBytes)(file,task.id))===entry.sha256,"approval_changed");
    checkedBytes(approved.brief,approved.brief_sha256,"brief_changed");
    if (scope) {
      for (const path of [...plan.owned_paths,...inputs.map(input=>input.path)]) safeInputPath(cwd,path);
      requireProof(equal(expectedContract(plan,head,approved),contract), "refresh_contract_changed");
    }
    for (const {path,expected} of inputs) checkedBytes(path,expected,"context_changed");
    for (const path of contract.writable_roots) canonicalPath(path,"unsafe_writable_root");
    if (contract.workspace_setup) {
      for (const link of contract.workspace_setup.links) canonicalPath(link.source,"unsafe_setup_source",false);
    }
  }
  return {staged,plan,approved,checkFiles,checkHead,claim,contract,authorization,graph_sha256,needsProbe:fresh && !record,
    probeKey:fresh ? claim.key : undefined};
}

export function verifyPublication(file,queue,task,sha256,options) {
  requireRolling(queue,options);
  const checked=verify(file,queue,task,{id:task.id,sha256},options,true);
  checked.checkFiles();
  checked.checkHead();
}

function deferredRow(queue,id) {
  const matches = queue.tasks.filter(row=>String(row.id).toLowerCase()===id.toLowerCase());
  const task = matches[0];
  requireProof(matches.length===1 && task.id===id && task.status==="deferred" &&
    !Object.hasOwn(task,"admission"), "not_deferred_or_partial_replay");
  return task;
}

export function checkDeferredRow(queue,task,options,owner) {
  owner.check();
  requireRolling(queue,options);
  requireProof(validId(task?.id) && deferredRow(queue,task.id)===task, "unregistered_candidate");
}

export function inspectAdmission(file,queue,task,options,owner) {
  checkDeferredRow(queue,task,options,owner);
  const entry = Object.freeze({id:task.id,sha256:digest(approvalBytes(file,task.id))});
  const checked = verify(file,queue,task,entry,options,true);
  checked.checkFiles();
  checked.checkHead();
  owner.check();
  const {staged,claim,plan,approved,needsProbe,probeKey} = checked;
  const candidate = structuredClone(staged);
  if (needsProbe) return {state:"needs_probe",candidate,key:claim.key,claim,plan,approved,
    confirm:()=>{ checked.checkFiles(); checked.checkHead(); }};
  const request = Object.freeze({kind:"promote",entries:Object.freeze([entry])});
  if (probeKey) refreshKeys.set(request,probeKey);
  return {state:"ready",candidate,key:claim?.key,probeId:plan.preflight_id,request};
}

function admissionBatch(request, key) {
  const batch = batchHash(request);
  return key===undefined ? batch : digest(JSON.stringify([batch,key]));
}

// Reconstruct only the footprint, never a runnable task. Missing or altered
// evidence leaves the existing whole-project recovery hold in place.
export function unknownCreatePlan(file,queue,task,options) {
  const receipt=task.admission;
  requireProof(task.status==="blocked" && task.result?.issuance_unknown===true &&
    !task.worker_id && !task.result.workerId && !task.followup_of && !task.execution_checkpoint &&
    receipt?.previous?.status==="deferred","unknown_create_unverified");
  const entry={id:task.id,sha256:receipt.approval_sha256};
  requireProof(receipt.batch_sha256===admissionBatch({kind:"promote",entries:[entry]},receipt.probe_key),
    "invalid_admission_receipt");
  const approved=approval(file,entry);
  const originalReads=receipt.previous.registered_reads;
  requireProof(receipt.brief_sha256===approved.brief_sha256 && samePath(task.brief,approved.brief) &&
    samePath(task.cwd,approved.cwd) && equal(task.owned_paths,approved.owned_paths) &&
    (originalReads===null || (strings(originalReads) && originalReads.every(path=>task.read_paths?.includes(path)))) &&
    currentHead(options,task.cwd)===receipt.base_ref,"unknown_create_unverified");
  const raw=JSON.parse(checkedBytes(task.brief,receipt.brief_sha256,"brief_changed"));
  const plan=prepareBrief({...task},raw);
  requireProof(plan.workspace?.kind==="git_worktree" && plan.sandbox.mode==="workspace-write" &&
    plan.sandbox.network_access===false && !plan.followup_of && samePath(plan.cwd,approved.cwd) &&
    plan.runner===approved.runner && plan.model===approved.model && equal(plan.owned_paths,approved.owned_paths) &&
    equal(plan.acceptance.commands,approved.acceptance.commands),"brief_scope_mismatch");
  if (receipt.probe_key!==undefined) {
    const rows=probeRecords(queue).filter(row=>row.key===receipt.probe_key);
    requireProof(rows.length===1 && rows[0].id===task.id && rows[0].state==="passed" &&
      rows[0].probe_id===receipt.preflight_id &&
      rows[0].key===probeKeyFor(file,entry,approved,receipt.base_ref,rows[0].contract_hash),
      "probe_version_changed");
  } else requireProof(receipt.preflight_id===approved.preflight_id && receipt.base_ref===approved.base_ref,
    "probe_version_changed");
  const contract=expectedContract(plan,receipt.base_ref,approved);
  verifyProbe(options,{...plan,preflight_id:receipt.preflight_id},contract);
  return {plan,approved};
}

export function promoteBatch(file, queue, snapshots, request, options, owner) {
  requireRolling(queue,options);
  const key = refreshKeys.get(request);
  const batch = admissionBatch(request,key);
  const {entries} = request;
  owner.check();
  if (confirmed(queue,entries,batch)) {
    for (const entry of entries) approval(file,entry);
    owner.check();
    return;
  }
  const replacements = new Map();
  for (const entry of entries) {
    const task = deferredRow(queue,entry.id);
    const checked = verify(file,queue,task,entry,options,key!==undefined);
    requireProof(!checked.needsProbe && checked.probeKey===key, "probe_version_changed");
    const {approved,staged} = checked;
    // The live receipt must compare exactly with the owner's JSON witness before a restart.
    staged.admission = {
      previous:{status:task.status,phase:task.phase,
        ...(task.reason===undefined ? {} : {reason:task.reason}),
        ...(task.error===undefined ? {} : {error:task.error}),
        ...(options.authorize ? {registered_reads:task.read_paths ?? null} : {})},
      batch_sha256:batch,approval_sha256:entry.sha256,brief_sha256:approved.brief_sha256,
      ...(checked.graph_sha256 ? {graph_sha256:checked.graph_sha256} : {}),
      base_ref:checked.plan.workspace.base_ref,preflight_id:checked.plan.preflight_id,
      ...(key===undefined ? {} : {probe_key:key}),admitted_at:new Date().toISOString()
    };
    staged.status = "pending";
    delete staged.admission_error;
    replacements.set(task,checked);
  }
  const tasks = queue.tasks.map(task=>replacements.get(task)?.staged ?? task);
  saveQueue(file,{...queue,tasks},owner,()=>{
    for (const checked of replacements.values()) checked.checkFiles();
    for (const checked of replacements.values()) checked.checkHead();
  },{recheckOnBusy:true});
  queue.tasks = tasks;
  for (const checked of replacements.values()) {
    snapshots.set(checked.staged.id,checked.plan);
    owner.admitted?.(checked);
  }
}

// Recheck before scheduling after a restart, and again at the slot boundary.
export function recheckAdmission(file, queue, task, snapshots, options, owner, starting) {
  owner.check();
  const receipt = task.admission;
  let checked, running;
  try {
    requireRolling(queue,options);
    requireProof(hash(receipt?.batch_sha256) && hash(receipt.approval_sha256) &&
      receipt.previous?.status==="deferred", "invalid_admission_receipt");
    const entry = {id:task.id,sha256:receipt.approval_sha256};
    const key = receipt.probe_key;
    if (key!==undefined) requireProof(hash(key) &&
      admissionBatch({kind:"promote",entries:[entry]},key)===receipt.batch_sha256, "invalid_admission_receipt");
    if (owner.witnessed?.(task) && sha(receipt.base_ref))
      requireProof(currentHead(options,task.cwd)===receipt.base_ref,"admission_stale_head");
    checked = verify(file,queue,task,entry,options,key!==undefined);
    const {approved,staged,plan} = checked;
    requireProof(!checked.needsProbe && checked.probeKey===key &&
      approved.brief_sha256===receipt.brief_sha256 && plan.workspace.base_ref===receipt.base_ref &&
      plan.preflight_id===receipt.preflight_id && task.phase===receipt.previous.phase &&
      task.cwd===staged.cwd && task.brief===staged.brief && equal(task.owned_paths,staged.owned_paths) &&
      equal(task.read_paths,staged.read_paths), "admission_receipt_mismatch");
    const confirm = () => {
      checked.checkFiles();
      checked.checkHead();
    };
    if (starting) {
      const now = new Date().toISOString();
      running = {...task,status:"running",phase:"coding",started_at:now,updated_at:now};
      saveQueue(file,{...queue,tasks:queue.tasks.map(row=>row===task ? running : row)},owner,confirm,{recheckOnBusy:true});
    } else {
      confirm();
    }
  } catch (error) {
    if (running && !(error instanceof AdmissionError)) throw error;
    const reason = admissionError(error);
    const revoked = {...task,status:options.authorize && task.auto_legacy ? "pending" : "deferred",admission_error:reason};
    const history = task.admission_history===undefined ? [] : task.admission_history;
    revoked.admission_history = [...history,{...receipt,revoked_at:new Date().toISOString(),reason}];
    delete revoked.admission;
    saveQueue(file,{...queue,tasks:queue.tasks.map(row=>row===task ? revoked : row)},owner);
    queue.tasks[queue.tasks.indexOf(task)] = revoked;
    snapshots.delete(task.id);
    if (reason==="admission_stale_head") owner.revoked?.(task,revoked);
    return false;
  }
  if (running) Object.assign(task,running);
  snapshots.set(task.id,checked.plan);
  return true;
}
