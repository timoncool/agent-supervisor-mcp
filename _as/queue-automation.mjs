// One switch per registered queue, not one external decision per task.
// Explicit --no-land and unconfigured legacy queues retain their old semantics.
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { commandInputs, launchSnapshot, refreshScope, requireProof, validId } from "./deferred-admission.mjs";
import { canonical, digest, git, native, parse, present, sha } from "./queue-wake.mjs";

const positive=n=>Number.isSafeInteger(n) && n>0;
const oid=s=>typeof s==="string" && /^[0-9a-f]{64}$/.test(s);
export function branchAt(root,run=git) {
  const ref=run(root,["symbolic-ref","--short","-q","HEAD"]);
  const name=ref.stdout?.trim();
  requireProof(ref.status===0 && !ref.error && !ref.signal && !!name && !/[\0\r\n]/.test(name),"target_branch_unavailable");
  return name;
}

export function configureAutomation(auth,mode,settings={},run=git) {
  const filename=auth.file+".automation";
  if(present(filename))canonical(filename);
  requireProof(["auto","prepare","off"].includes(mode),"invalid_automation_mode");
  const roots=mode==="off" ? [] : auth.bindings.filter(b=>!b.task_ids).map(({cwd,session_id,policy_revision})=>
    ({cwd:native(cwd),session_id,policy_revision,branch:branchAt(cwd,run)}));
  const {retries=3,reviewers=null}=settings;
  requireProof(positive(retries) && (reviewers===null || positive(reviewers)),"invalid_automation_options");
  const policy={version:1,queue:auth.file,versionHash:auth.versionHash,mode,retries,reviewers,roots};
  const temp=filename+"."+randomUUID()+".tmp";
  writeFileSync(temp,JSON.stringify(policy)+"\n",{flag:"wx",mode:0o600,flush:true});
  renameSync(temp,filename);
  return policy;
}

export function automationFor(auth) {
  const filename=auth.file+".automation";
  if(!present(filename))return null;
  const bytes=readFileSync(canonical(filename));
  const policy=parse(bytes);
  requireProof(policy.version===1 && policy.queue===auth.file && policy.versionHash===auth.versionHash &&
    ["auto","prepare","off"].includes(policy.mode) && positive(policy.retries) &&
    (policy.reviewers===null || positive(policy.reviewers)) && Array.isArray(policy.roots),"automation_changed");
  if(policy.mode==="off")return null;
  const roots=new Map();
  for(const project of policy.roots){
    const pair=auth.bindings.find(b=>!b.task_ids && native(b.cwd)===project.cwd);
    requireProof(pair && pair.session_id===project.session_id && pair.policy_revision===project.policy_revision &&
      !roots.has(project.cwd) && typeof project.branch==="string" && !!project.branch,"automation_changed");
    roots.set(project.cwd,project);
  }
  return {
    ...policy,digest:digest(bytes),
    root(task) {
      if(!validId(task.id) || task.manual_check || auth.restricted.has(task.id.toLowerCase()))return;
      return roots.get(native(task.cwd));
    },
    check(){
      requireProof(readFileSync(canonical(filename)).equals(bytes),"automation_changed");
    }
  };
}

// Prefer actual environment probes, never copy a mutating acceptance command
// or execute something invented by the scheduler. The later acceptance is
// mandatory and cannot be replaced by a version check.
export function selectProbes(plan) {
  const commands=plan.sandbox?.allowed_commands;
  requireProof(Array.isArray(commands),"missing_probe_commands");
  const versions=[],checks=[],reads=[];
  for(const cmd of new Set(commands)){
    if(typeof cmd!=="string" || cmd!==cmd.trim() || /[\0\r\n$&|;<>\x60*?%]/.test(cmd))continue;
    if(/^(?:node|rustc|rustfmt|cargo|python[3]?|npm(?:\.cmd)?|git|pnpm|go|dotnet|cmake|bun|deno) --version$/i.test(cmd))versions.push(cmd);
    else if(/^cargo tree (?:[\w@./=-]+ )*[\w@./=-]+$/.test(cmd) && cmd.includes("--locked") && cmd.includes("--offline"))checks.push(cmd);
    else if(/^Get-Content (?:-Raw )?(?:-Encoding \w+ )?-LiteralPath [\w./\\-]+$/i.test(cmd))reads.push(cmd);
  }
  const selected=[...versions,...checks.filter(c=>!c.includes(" -i ") &&
    (/--depth 0$/.test(c) || /--depth 1$/.test(c) && commands.includes(c.replace(" tree --locked "," tree "))))];
  if(!selected.length && reads.length)selected.push(reads[0]);
  if(!selected.length && commands.includes("git diff --check"))selected.push("git diff --check");
  requireProof(selected.length,"missing_probe_commands");
  return selected;
}

function localFile(cwd,path) {
  requireProof(typeof path==="string" && !path.split(/[\\/]/).includes(".."),"unsafe_refresh_path");
  const file=resolve(cwd,path),rel=relative(cwd,file);
  requireProof(rel && !isAbsolute(rel) && !/^\.\.(?:[\\/]|$)/.test(rel),"outside_registered_project");
  return file;
}

// Use exactly the same literal command parser and final scope verifier as
// deferred admission. Never authorize an extra external read just because a
// path was mentioned in a shell command.
function refreshInputs(task,plan,doc) {
  const {cwd}=plan;
  const signed=new Set(plan.context.files.map(item=>localFile(cwd,item.path)));
  const owned=new Set(plan.owned_paths.map(path=>localFile(cwd,path)));
  function include(path,future=false) {
    const file=localFile(cwd,path);
    if(signed.has(file) || (future && owned.has(file) && !present(file)))return;
    const sha256=digest(readFileSync(canonical(file)));
    signed.add(file);
    doc.refresh.inputs.push({path:file,sha256});
  }
  for (const list of [task.read_paths,plan.read_paths]) for(const path of list??[])include(path);
  for (const command of plan.sandbox.allowed_commands) {
    const {paths,allowFutureTests}=commandInputs(command,plan,doc);
    for (const path of paths)include(path,allowFutureTests);
  }
  refreshScope(task,plan,doc,[],new Set());
}

// Only refresh a *checkout snapshot*, never an arbitrary pin. Both hashes
// must be recoverable from Git on this branch. Textual constraints, model,
// commands, dependencies, setup and original brief bytes stay unchanged.
export function checkoutContext(seed,run=git) {
  const {plan,inputs}=seed;
  const {base_ref:base}=plan.workspace;
  let head;
  const pins=[];
  const constraints=JSON.stringify([plan.title,plan.task,plan.goal,plan.acceptance,plan.context.contracts,
    plan.sandbox.allowed_commands,plan.workspace.setup]);
  const files=plan.context.files.map((item,i)=>{
    const old=item.sha256,current=inputs[i];
    if(old===undefined || old===current)return item;
    requireProof(oid(old) && oid(current) && !constraints.includes(old) &&
      !item.immutable,"context_changed");
    const file=localFile(plan.cwd,item.path);
    const path=relative(plan.cwd,file).replaceAll("\\","/");
    const read=ref=>{
      const result=run(plan.cwd,["cat-file","blob",ref+":"+path],true);
      requireProof(result.status===0 && !result.error && !result.signal &&
        Buffer.isBuffer(result.stdout),"context_changed");
      return digest(result.stdout);
    };
    if(!head) {
      const tip=run(plan.cwd,["rev-parse","HEAD"]);
      head=tip.stdout?.trim();
      requireProof(tip.status===0 && sha(head) && head!==base &&
        run(plan.cwd,["merge-base","--is-ancestor",base,head]).status===0,"context_changed");
      launchSnapshot(plan,head,true);
    }
    const origin=read(base);
    requireProof(read(head)===current,"context_changed");
    if(origin!==old){
      // An earlier same-author resume may have refreshed this SQL pin
      // without moving the draft base. Prove all three snapshots instead
      // of trusting a hash merely because it appears in the last receipt.
      const first=seed.resumed?.[i];
      requireProof(first?.path===item.path && first.sha256===origin &&
        !first.immutable && !constraints.includes(origin),"context_changed");
      const chain=run(plan.cwd,["--literal-pathspecs","log","--first-parent","--format=%H",base+".."+head,"--",path]);
      requireProof(chain.status===0 && !chain.error && !chain.signal && typeof chain.stdout==="string","context_changed");
      const commits=chain.stdout.trim().split(/\r?\n/);
      requireProof(commits.every(sha) && commits.some(ref=>ref!==head &&
        run(plan.cwd,["merge-base","--is-ancestor",base,ref]).status===0 &&
        read(ref)===old),"context_changed");
    }
    pins.push({index:i,from:old,to:current});
    return {...item,sha256:current};
  });
  if(pins.length)return {context:{...plan.context,files},pins,head};
}

// Never inherit a verdict across brief revisions. A registered but unsent
// task can be re-probed on a newer snapshot of the same branch. Require
// identical authority, dependencies, test commands and resource roots. A
// previously unspecified timeout may be made explicit by the new brief.
export function sameAcceptance(previous,next) {
  if(same(previous,next))return true;
  const {timeout_ms,...contract}=next??{};
  return Number.isSafeInteger(timeout_ms) && timeout_ms>=1000 && timeout_ms<=1800000 &&
    previous?.timeout_ms===undefined && same(previous,contract);
}

function renewedSnapshot(task,plan,old,doc,recheck,run) {
  if(!oid(task.registration_digest) || !oid(old.brief_sha256) || old.brief_sha256===doc.brief_sha256 ||
    !sha(old.base_ref) || old.base_ref===doc.base_ref || !Array.isArray(old.context_sha256) ||
    !old.context_sha256.every(oid) || !sameAcceptance(old.acceptance,doc.acceptance) ||
    old.preflight_id!==undefined || doc.preflight_id!==undefined && (!validId(doc.preflight_id) || !recheck))return false;
  const updated={...old,brief_sha256:doc.brief_sha256,base_ref:doc.base_ref,
    context_sha256:doc.context_sha256,acceptance:doc.acceptance};
  if(doc.preflight_id)updated.preflight_id=doc.preflight_id;
  if(!same(updated,doc))return false;
  const tip=run(plan.cwd,["rev-parse","HEAD"]),head=tip.stdout?.trim();
  const ancestor=(from,to)=>{
    const result=run(plan.cwd,["merge-base","--is-ancestor",from,to]);
    return result.status===0 && !result.error && !result.signal;
  };
  if(tip.status!==0 || !sha(head) || !ancestor(old.base_ref,doc.base_ref) || !ancestor(doc.base_ref,head))return false;
  launchSnapshot(plan,head,true);
  return true;
}

export function deriveContract(auth,task,seed,event,graph,previous,recheck=false,run=git) {
  const {plan,inputs,brief_sha256}=seed;
  requireProof(event?.type==="QA_READY" && event.id===task.id && oid(event.key) &&
    event.brief_sha256===brief_sha256 && !task.admission && !task.admission_history &&
    !task.worker_id && !task.result && !task.manual_check && !task.followup_of &&
    ["pending","deferred"].includes(task.status) && !auth.restricted.has(task.id.toLowerCase()),"not_registered");
  requireProof(sha(plan.workspace.base_ref) && plan.owned_paths.length && plan.context.files.length===inputs.length &&
    inputs.every(oid),"context_changed");
  const rebound=checkoutContext(seed,run);
  const doc={approved:true,id:task.id,queue:auth.file,brief:task.brief,brief_sha256,cwd:task.cwd,
    base_ref:plan.workspace.base_ref,runner:plan.runner,model:plan.model,owned_paths:plan.owned_paths,
    depends_on:task.depends_on,acceptance:plan.acceptance,context_sha256:inputs,
    writable_roots:plan.sandbox.writable_roots??[]};
  for(const key of ["dependency_projects","decision_dependencies"])if(graph?.[key]!==undefined)doc[key]=graph[key];
  if(plan.preflight_id) doc.preflight_id=plan.preflight_id;
  if(previous) {
    // Reuse the registered contract, not an old preflight. Restricted
    // per-ID grants, a denial, or a different brief never enter this path.
    const expired=previous.refresh===undefined && recheck && validId(plan.preflight_id) &&
      previous.preflight_id===plan.preflight_id && previous.qa_key!==event.key;
    requireProof(previous.approved===true && (previous.refresh?.allow_descendant===true || expired) &&
      !previous.delivery_hold && oid(previous.qa_key),"decision_protected");
    const {refresh,qa_key:oldKey,...old}=previous;
    if(native(old.queue)===auth.file)doc.queue=old.queue;
    const unchanged=Array.isArray(old.context_sha256) && old.context_sha256.length===inputs.length &&
      same(doc,{...old,context_sha256:inputs});
    if(!unchanged){
      requireProof(!expired && refresh?.allow_descendant===true && oldKey!==event.key &&
        renewedSnapshot(task,plan,old,doc,recheck,run),"contract_changed");
      // Rebuild every input from the current registered plan, including
      // the additional reads. A previous probe ID cannot stand in for it.
      doc.refresh={allow_descendant:true,probe_commands:refresh.probe_commands,inputs:[],current_inputs:true};
      refreshInputs(task,plan,doc);
    }else if(expired) {
      const tip=run(plan.cwd,["rev-parse","HEAD"]),head=tip.stdout?.trim();
      requireProof(tip.status===0 && sha(head) && head!==doc.base_ref &&
        run(plan.cwd,["merge-base","--is-ancestor",doc.base_ref,head]).status===0,"decision_protected");
      launchSnapshot(plan,head,true);
    } else {
      const {pins,...previousRefresh}=refresh;
      const current=refresh.inputs.map(input=>{
        const path=canonical(localFile(plan.cwd,input.path));
        return {...input,sha256:digest(readFileSync(path))};
      });
      if(oldKey===event.key) {
        // Extra reads are outside the QA key. Never accept arbitrary local
        // edits as a new snapshot: prove both ends of the checkout change.
        requireProof(refresh.current_inputs===true && !same(current,refresh.inputs),"decision_protected");
        checkoutContext({plan:{...plan,context:{...plan.context,files:refresh.inputs}},
          inputs:current.map(item=>item.sha256)},run);
      }
      doc.refresh={...previousRefresh,current_inputs:true,inputs:current};
      refreshScope(task,plan,doc,[],new Set());
    }
  }
  if(!doc.refresh && (!plan.preflight_id || recheck || rebound)){
    doc.refresh={allow_descendant:true,probe_commands:selectProbes(plan),inputs:[],current_inputs:true};
    refreshInputs(task,plan,doc);
  }
  if(rebound)doc.refresh.pins=rebound.pins;
  doc.qa_key=event.key;
  return doc;
}

export function assertOwner(auth,automation,identity,isolatedChild=false) {
  automation.check();
  const bytes=readFileSync(canonical(auth.file+".dispatcher.lock"));
  // Only the current, still-connected IPC parent may authorize an isolated
  // child. Never take a PID from the job or treat a lock alone as authority.
  const pid=isolatedChild ? process.connected===true && typeof process.send==="function" && process.ppid : process.pid;
  requireProof(Number.isSafeInteger(pid) && pid>0 && digest(bytes)===identity && parse(bytes).pid===pid &&
    !present(auth.file+".dispatcher.transfer"),"dispatcher_changed");
}
