import { dbPath, supervisorRoot } from "../../src/infra/paths.js";
import { execFile, spawnSync } from "node:child_process";
import { createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";
import { closeSync, linkSync, lstatSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, watch, writeFileSync } from "node:fs";
import { Session } from "node:inspector/promises";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual as equal, promisify } from "node:util";
import { registerOnAcquire } from "./queue-registration.mjs";
import { runQueue } from "./supervisor-autoreview.mjs";
import { baseHead } from "./deferred-auto.mjs";
import { admissionError, batchHash, pollProbe, inspectAdmission, validReceiptId, executionEvidence, excluded, probeRecords, requireProof, unknownCreatePlan, validId, verifyPublication } from "./deferred-admission.mjs";
import { probeStarter } from "./deferred-reprobe.mjs";
import { proveGraph, publicationReads, requiresGraph, reservationParents, reviewGraph, specialParent } from "./queue-cross.mjs";
import { prepareBrief, workerPayload } from "./brief-tools.mjs";
import { lookupBaseActivity, queueGate, withQueueCommitCheck, proofReason, QueueFaults, queueStep } from "./queue-state.mjs";
import { recoverySource, renewalEntry } from "./queue-approval-delivery.mjs";
import { inDetachedAcceptance } from "./queue-slots.mjs";
import { policy } from "./routing.mjs";
import { buildRuntimeContract, runtimeContractHash } from "../../src/domain/worker-preflight.js";
import { dependencyIds, queueConflict } from "../../src/app/studio-wave.js";
import { externalAttempt, runtimeAttempt } from "./queue-rework-flow.js";
import {
  absent, activeQueue, binding, canonical, clearStart, deadLock, digest, facts, git, identity, landing, landingBatch,
  consumeLanding, landEvent, native, parse, pendingEvents, permission, present, privateDir, projectTip, read, renewalSnapshot, resumeApproval, sha, signal, snapshot, verdict, workerId
} from "./queue-wake.mjs";

const hash=value=>digest(JSON.stringify(value));
const hex=value=>typeof value==="string" && /^[a-f0-9]{64}$/.test(value);
const local=(root,path)=>{
  const name=relative(root,path);
  return !!name && !isAbsolute(name) && !/^\.\.(?:[\\/]|$)/.test(name);
};
const approvalPath=(auth,id)=>join(auth.file+".approvals",id+".json");
const journalPath=auth=>join(auth.file+".qa",auth.versionHash+".events");

const execFileAsync=promisify(execFile);

function cliRequest(tool,args,io) {
  const payload=JSON.stringify(tool==="create_worker" ? workerPayload(args) : args);
  const argv=[fileURLToPath(new URL("../../src/interface/bin/cli.js",import.meta.url)),tool];
  let dir,tmp;
  function cleanup() {
    try { if (tmp) unlinkSync(tmp); }
    finally { if (dir) rmdirSync(dir); }
  }
  try {
    if (payload.length>12000) {
      const root=canonical(realpathSync.native(tmpdir()),true);
      for (let path=root;path!==dirname(path);path=dirname(path))
        requireProof(!present(join(path,".git")),"unsafe_temp");
      dir=mkdtempSync(join(root,"queue-args-"));
      const path=join(dir,"request.json");
      const fd=openSync(path,"wx",0o600);
      tmp=path;
      try {
        if (io.writeArgs) io.writeArgs(fd,payload,path);
        else writeFileSync(fd,payload,"utf8");
      }
      finally { closeSync(fd); }
      argv.push("--args-file",path);
    } else argv.push("--args",payload);
    return {argv,cleanup};
  } catch (error) {
    cleanup();
    throw error;
  }
}

function cliReply(stdout) {
  const reply=JSON.parse(stdout);
  requireProof(!reply.error && reply.ok!==false,"cli_failed");
  return reply;
}

async function sendProbe(request,options,io) {
  try {
    const result=await (io.execFile ?? execFileAsync)(process.execPath,request.argv,options);
    return cliReply(result.stdout);
  } catch {
    // The receiver may already have created the probe; never retry on this result.
    requireProof(false,"cli_failed");
  } finally {
    request.cleanup();
  }
}

function cli(tool,args,io) {
  requireProof(["get_worker","create_worker","preflight_worker"].includes(tool),"invalid_tool");
  const request=cliRequest(tool,args,io);
  const options={windowsHide:true,encoding:"utf8",maxBuffer:64<<20};
  if (tool==="preflight_worker") return sendProbe(request,options,io);
  try {
    const result=(io.spawnSync ?? spawnSync)(process.execPath,request.argv,options);
    requireProof(result.status===0 && !result.error && !result.signal,"cli_failed");
    return cliReply(result.stdout);
  } finally {
    request.cleanup();
  }
}

function checkPermission(auth) {
  requireProof(permission(auth.file).versionHash===auth.versionHash,"wake_changed");
}

function live(auth,task,io) {
  const data=facts(auth,[],io);
  const pair=binding(auth,task,data.sessions);
  checkPermission(auth);
  requireProof(pair,"binding_unavailable");
  return pair;
}

function registered(auth,task,pair,correction=false) {
  requireProof(pair && task.brief && Array.isArray(task.depends_on) &&
    task.depends_on.every(validId) && new Set(task.depends_on).size===task.depends_on.length &&
    (correction || !executionEvidence(task) && !excluded(task) && task.followup_of===undefined),"not_registered");
  const root=canonical(pair.cwd,true);
  const path=native(task.brief);
  const queues=dirname(auth.file);
  const sibling=queues===join(supervisorRoot,"queues") &&
    path===join(dirname(queues),"briefs",task.id+".json") && canonical(dirname(path),true);
  requireProof(path.endsWith(".json") && (local(root,path) || local(queues,path) || sibling) &&
    !path.includes(".approvals") && !path.endsWith(".wake.json") && path!==auth.file,"unsafe_seed");
  const bytes=readFileSync(canonical(path));
  const raw=parse(bytes);
  const plan=prepareBrief({...task,cwd:raw.cwd},raw);
  requireProof(native(raw.cwd)===root && raw.session?.id===pair.session_id &&
    (raw.session.policy_revision===undefined || raw.session.policy_revision===pair.policy_revision) &&
    raw.runner==="codex" && plan.model===task.model && raw.model===task.model &&
    (raw.id===undefined || raw.id===task.id) && (raw.task_id===undefined || raw.task_id===task.id) &&
    !excluded(raw) && (raw.followup_of===undefined || correction && raw.followup_of===task.followup_of) &&
    raw.workspace?.kind==="git_worktree" &&
    sha(raw.workspace.base_ref) && raw.sandbox?.mode==="workspace-write" && raw.sandbox.network_access===false &&
    raw.goal?.objective?.trim() && raw.task?.trim() && raw.owned_paths.length &&
    raw.owned_paths.every(p=>typeof p==="string" && local(root,resolve(root,p))) &&
    Array.isArray(raw.context?.files) && Array.isArray(raw.acceptance?.commands) &&
    raw.acceptance.commands.length && raw.acceptance.commands.every(c=>typeof c==="string" && c.trim() && raw.task.includes(c)) &&
    (!task.acceptance || equal(task.acceptance.commands,plan.acceptance.commands)),"invalid_seed");
  const inputs=raw.context.files.map(({path})=>{
    const input=resolve(root,path);
    requireProof(local(root,input),"outside_registered_project");
    return digest(readFileSync(canonical(input)));
  });
  return {plan,inputs,brief_sha256:digest(bytes)};
}

function response(row,io) {
  return validateResponse(row,io.cli("get_worker",{task_id:row.id,include:["status","result"]}));
}

function validateResponse(row,reply) {
  const id=row.id;
  const {status,result}=reply;
  if (row.current_run || row.pid!=null) for (const source of [status,result]) {
    requireProof(source && ["pid","run_host_pid","run_id","worktree_path"].every(key=>{
      if (source[key]===undefined) return true;
      if (key==="worktree_path") return native(source[key])===native(row.worktree_path);
      return source[key]===(key==="run_id" ? row.current_run?.id : row[key]);
    }),"result_mismatch");
  }
  requireProof(!reply.error && reply.ok!==false && reply.task_id===id && status?.id===id && status.run_count===row.run_count &&
    status.status===row.status && native(status.project_root)===native(row.project_root) &&
    status.base_commit===row.base_commit && (status.worker===undefined || status.worker===row.worker) &&
    (status.session_id===undefined || status.session_id===row.session_id) &&
    (status.phase===undefined || status.phase===row.phase) &&
    (status.session_policy_revision===undefined || status.session_policy_revision===row.session_policy_revision) &&
    result?.task_id===id && result.status===row.status &&
    (result.run_count===undefined || result.run_count===row.run_count) &&
    (result.base_commit===undefined || result.base_commit===row.base_commit) && !result.attention_reason &&
    !status.attention_reason,"result_mismatch");
  requireProof(!status.worktree_path || !result.worktree_path ||
    native(status.worktree_path)===native(result.worktree_path),"worktree_mismatch");
  return {...result,worktree_path:status.worktree_path ?? result.worktree_path,
    statusPid:status.pid,statusHost:status.run_host_pid};
}

function confirmResult(task,row,proof,result) {
  requireProof(result.exit_code===0 && result.landed?.at===proof.landed_at &&
    result.landed.head===proof.landed_head &&
    (!result.landed.branch || result.landed.branch===proof.landed_branch) &&
    !proof.acceptance.error && !result.acceptance?.error &&
    equal(result.acceptance?.commands,proof.acceptance.commands) &&
    equal(result.acceptance.checks,proof.acceptance.checks),"result_mismatch");
  // Validate the CLI verdict independently; keep the SQL proof canonical.
  // Storage timestamps and CLI guidance are not part of the execution evidence.
  verdict(task,row,result.acceptance);
}

// A runner can report many commands while another task is admitted. Its
// display phase is not a change of ownership. Compare *every* other field,
// including checkout, host, claims, attempt and all acceptance evidence.
const progressPhases=new Set(["thinking","editing","command","reporting"]);
export function sameReservation(before,after) {
  if (equal(before,after)) return true;
  if (before.length!==1 || after.length!==1) return false;
  const a=before[0],b=after[0],run=a.current_run;
  if (a.status!=="running" || a.exit_code!==null || a.landed_at!=null || a.attention_reason ||
      a.acceptance_results!=null || !progressPhases.has(a.phase) || !progressPhases.has(b.phase) ||
      !a.runtime || !run || run.run_status!=="running" || run.finished_at!==null ||
      run.task_id!==a.id || run.attempt!==a.run_count || run.base_sha!==a.base_commit ||
      run.id!=="run-"+a.id+"-"+a.run_count) return false;
  return equal({...a,phase:b.phase},{...b});
}

function terminalStamp(auth,task,row,events) {
  return hash([auth.versionHash,task,row,events.filter(e=>e.task_id===row.id)]);
}

function confirmed(auth,queue,task,data,io,project,link,batch) {
  const proof=landing(auth,queue,task,data,io,project,link);
  const row=data.workers.find(r=>r.id===proof.worker_id);
  if (!batch) {
    confirmResult(task,row,proof,response(row,io));
    return proof;
  }
  const key=terminalStamp(auth,task,row,data.events);
  const previous=batch.checked.get(row.id);
  requireProof(!previous || previous===key,"landing_changed");
  if (!previous || batch.final) {
    confirmResult(task,row,proof,response(row,io));
  }
  batch.parents.set(row.id,{task,row,proof,key});
  return proof;
}

function parents(auth,queue,task,proofs) {
  const visited=new Map(),visiting=new Set();
  function visit(row) {
    requireProof(!visiting.has(row.id),"dependency_cycle");
    visiting.add(row.id);
    const deps=row.depends_on===undefined ? [] : row.depends_on;
    requireProof(Array.isArray(deps) && new Set(deps).size===deps.length,"invalid_dependencies");
    for (const id of deps) {
      if (visited.has(id)) continue;
      const parent=queue.tasks.find(t=>t.id===id);
      const proof=proofs.get(id);
      requireProof(proof && parent?.status==="landed" && native(parent.cwd)===native(task.cwd) &&
        parent.landed_head===proof.landed_head && workerId(parent)===proof.worker_id,"dependency_unverified");
      if (parent.admission) {
        const bytes=readFileSync(canonical(approvalPath(auth,id)));
        const doc=parse(bytes);
        requireProof(digest(bytes)===parent.admission.approval_sha256 && doc.id===id && doc.approved===true &&
          native(doc.queue)===auth.file && native(doc.cwd)===native(task.cwd) &&
          equal(doc.acceptance.commands,proof.acceptance.commands) && equal(doc.depends_on,parent.depends_on),
          "dependency_approval_mismatch");
      }
      visit(parent);
      visited.set(id,{id,worker_id:proof.worker_id,run:proof.run,landed_head:proof.landed_head});
    }
    visiting.delete(row.id);
  }
  visit(task);
  return [...visited.values()];
}

function revision(auth,queue,task,seed,proofs,cross) {
  const ancestors=cross ? cross.parents : parents(auth,queue,task,proofs);
  const {plan,brief_sha256,inputs}=seed;
  if (!cross && plan.depends_on!==undefined) requireProof(equal(plan.depends_on,task.depends_on.map(id=>proofs.get(id).worker_id)),
    "brief_dependencies_mismatch");
  const previous=task.admission?.previous;
  const reads=previous && Object.hasOwn(previous,"registered_reads") ? previous.registered_reads : task.read_paths;
  const version=hash([task.brief,task.cwd,task.depends_on,task.package_version,task.project_version,
    task.revision,reads,plan.workspace.base_ref,inputs]);
  const key=hash([auth.versionHash,task.id,brief_sha256,version,ancestors,...(cross ? [cross.key] : [])]);
  return {type:"QA_READY",id:task.id,key,brief_sha256,version,parents:ancestors};
}

function ancestors(queue,roots) {
  const byId=new Map(queue.tasks.map(t=>[t.id,t]));
  const required=new Set();
  function collect(row) {
    if (!Array.isArray(row?.depends_on)) return;
    for (const id of row.depends_on) {
      if (required.has(id)) continue;
      required.add(id);
      collect(byId.get(id));
    }
  }
  for (const root of roots) collect(root);
  return required;
}

function proveParents(auth,queue,task,io,batch,checkFacts) {
  const required=ancestors(queue,[task]);
  const tasks=queue.tasks.filter(t=>required.has(t.id));
  const ids=tasks.map(workerId);
  if (batch && !tasks.length) return new Map();
  const data=facts(auth,ids,io);
  checkFacts?.(data);
  if (!batch) return new Map(tasks.map(t=>[t.id,confirmed(auth,queue,t,data,io)]));
  requireProof(tasks.every(t=>native(t.cwd)===native(task.cwd)),"dependency_unverified");
  const project=landingBatch(task.cwd,io,batch.deltas,ids);
  batch.head=project.head;
  const proofs=new Map(tasks.map(t=>[t.id,confirmed(auth,queue,t,data,io,project,undefined,batch)]));
  batch.finish=()=>{
    project.finish();
    requireProof(equal(data,facts(auth,ids,io)),"landing_changed");
    for (const [id,{key}] of batch.parents) batch.checked.set(id,key);
  };
  return proofs;
}

const queuedGraph=Symbol("journal_work");
function graphFor(auth,queue,task,seed,approved,io,special,enqueue) {
  const plan=seed.plan;
  const reservations=reservationParents(queue,task,plan,approved);
  const files=new Map();
  const doc=reviewGraph(auth.file,task,approved,files);
  if (!task.depends_on.length && doc?.dependency_projects===undefined && doc?.decision_dependencies===undefined &&
      !reservations.length && !task.admission?.graph_sha256) return;
  if (!special) {
    special=new Set();
    const required=ancestors(queue,[task]);
    const parents=queue.tasks.filter(t=>required.has(t.id));
    const data=facts(auth,parents.map(workerId).filter(Boolean),io);
    for (const parent of parents) {
      const row=data.workers.find(w=>w.id===workerId(parent));
      if (specialParent(parent,row,data.events)) special.add(parent.id);
    }
  }
  if (!reservations.length && !requiresGraph(queue,task,doc,special)) return;
  if (enqueue) { enqueue(task,approved); return queuedGraph; }
  const head=baseHead({admissionGit:io.git ?? git},plan.cwd);
  const cross=proveGraph(auth.file,queue,task,plan,doc ?? {cwd:plan.cwd,depends_on:task.depends_on},head,io,auth,files);
  requireProof(!task.admission || task.admission.graph_sha256===cross.key,"cross_changed");
  return cross;
}

function journal(auth) {
  const path=journalPath(auth);
  if (!present(path)) return {events:[],states:{}};
  return read(path);
}

const witness=(auth,id,index)=>join(auth.file+".qa",hash([auth.file,id.toLowerCase()])+"."+index);
const writeOnce=(path,value)=>writeFileSync(path,JSON.stringify(value),{flag:"wx",mode:0o600,flush:true});

function registrationHash(task) {
  const {status,updated_at,admission,admission_history,admission_error,revision,package_version,project_version,...fields}=task;
  return hash(fields);
}

// Preflights are sessionless. The authority for a probe belongs to the
// verified registration and QA revision, not to the preflight task.
function approvalAuthority(auth,pair,plan) {
  return {epoch:auth.epoch,session_id:pair.session_id,policy_revision:pair.policy_revision,
    runner:plan.runner,model:plan.model,effort:plan.reasoning_effort,profile:plan.worker_profile ?? "standard"};
}

// Both witnesses are written by the lock holder *after* the corresponding
// queue rename. A crash between files cannot be repaired from queue JSON.
function admissionWitness(auth,owner,queue,checked) {
  const {staged,authorization,plan,approved,contract}=checked;
  const {id,admission:receipt}=staged;
  if (staged.auto_legacy || !approved.qa_key || approved.qa_key!==authorization?.event.key) return;
  const decision=join(auth.file+".qa",receipt.approval_sha256+".decision");
  if (!present(decision) || !equal(read(decision),{key:approved.qa_key})) return;
  const index=staged.admission_history?.length ?? 0;
  const path=witness(auth,id,index);
  const probe=probeRecords(queue).find(row=>row.key===receipt.probe_key);
  owner.check();
  writeOnce(path+".admitted",{versionHash:auth.versionHash,id,receipt,event:authorization.event,
    registration:registrationHash(staged),title:plan.title,authority:authorization.authority,contract,probe});
}

function revokeWitness(auth,owner,task,revoked,io) {
  const {id,admission}=task;
  const path=witness(auth,id,revoked.admission_history.length-1);
  if (!present(path+".admitted") || present(path+".sent")) return;
  const proof=read(path+".admitted");
  if (proof.versionHash!==auth.versionHash || proof.id!==id || !equal(proof.receipt,admission) ||
      registrationHash(task)!==proof.registration || !["pending","issuing"].includes(task.status) ||
      executionEvidence(task) || excluded(task)) return;
  const final=approvalPath(auth,id);
  const head=baseHead({admissionGit:io.git ?? git},task.cwd);
  if (head===admission.base_ref || !sha(head)) return;
  const event={kind:"approval",id,sha256:admission.approval_sha256,key:proof.event.key,versionHash:auth.versionHash};
  const prefix=join(auth.file+".wake",hash(event));
  queueGate(auth.file,()=>{
    owner.check();
    if (present(path+".sent") || digest(readFileSync(canonical(final)))!==event.sha256 ||
        !equal(read(path+".admitted"),proof) || !equal(read(join(auth.file+".qa",event.sha256+".decision")),{key:event.key}))
      return;
    if (present(prefix+".pending")) {
      if (present(prefix+".consumed") || !equal(read(prefix+".pending"),event)) return;
      renameSync(prefix+".pending",prefix+".consumed");
    }
    if (!present(prefix+".consumed") || !equal(read(prefix+".consumed"),event)) return;
    linkSync(final,path+".approved");
    unlinkSync(final);
    writeOnce(path+".revoked",{admitted:hash(proof),history:hash(revoked.admission_history),head});
  });
}

export function renewalHistory(auth,queue,task) {
  const {id,admission_history:history}=task;
  const journalEvents=journal(auth).events;
  requireProof(Array.isArray(history) && history.length && !task.auto_legacy &&
    !present(witness(auth,id,history.length)+".revoked"),"renewal_history_unverified");
  const seen=new Set();
  let last;
  return history.map((item,index)=>{
    const path=witness(auth,id,index);
    const proof=read(path+".admitted");
    const revoked=read(path+".revoked");
    const {receipt,event,contract,probe,authority}=proof;
    const bytes=readFileSync(canonical(path+".approved"));
    const doc=parse(bytes);
    const entry={id,sha256:digest(bytes)};
    const wake={kind:"approval",id,sha256:entry.sha256,key:event.key,versionHash:auth.versionHash};
    const prefix=join(auth.file+".wake",hash(wake));
    const batch=batchHash({kind:"promote",entries:[entry]});
    requireProof(proof.id===id && proof.versionHash===auth.versionHash && !present(path+".sent") &&
      authority?.epoch===auth.epoch && authority.runner===task.runner && authority.model===task.model &&
      authority.effort===task.reasoning_effort && auth.bindings.some(pair=>native(pair.cwd)===native(task.cwd) &&
        pair.session_id===authority.session_id && pair.policy_revision===authority.policy_revision) &&
      receipt.previous.status==="deferred" && receipt.previous.phase===task.phase &&
      proof.registration===registrationHash(task) && receipt.approval_sha256===entry.sha256 &&
      receipt.batch_sha256===(probe ? hash([batch,probe.key]) : batch) &&
      receipt.brief_sha256===doc.brief_sha256 && receipt.brief_sha256===event.brief_sha256 &&
      sha(receipt.base_ref) && receipt.base_ref===contract.base_commit && validReceiptId(receipt.preflight_id) &&
      equal(item,{...receipt,reason:"admission_stale_head",revoked_at:item.revoked_at}) &&
      equal(revoked,{admitted:hash(proof),history:hash(history.slice(0,index+1)),head:revoked.head}) &&
      sha(revoked.head) && revoked.head!==receipt.base_ref &&
      new Date(item.revoked_at).toISOString()===item.revoked_at &&
      new Date(item.admitted_at).toISOString()===item.admitted_at && item.admitted_at<=item.revoked_at &&
      (!last || last<=item.admitted_at) && doc.id===id && doc.approved===true &&
      native(doc.queue)===auth.file && native(doc.cwd)===native(task.cwd) && native(doc.brief)===native(task.brief) &&
      doc.runner===task.runner && doc.model===task.model && equal(doc.owned_paths,task.owned_paths) &&
      equal(doc.depends_on,task.depends_on) && hex(event.key) && doc.qa_key===event.key &&
      event.id===id && event.type==="QA_READY" && equal(journalEvents.filter(e=>e.key===event.key),[event]) &&
      event.key===hash([auth.versionHash,id,receipt.brief_sha256,event.version,event.parents]) &&
      equal(read(join(auth.file+".qa",entry.sha256+".decision")),{key:event.key}) &&
      !present(prefix+".pending") && equal(read(prefix+".consumed"),wake) &&
      (probe ? probe.state==="passed" && probe.id===id && probe.key===receipt.probe_key &&
        probe.probe_id===receipt.preflight_id && probe.contract_hash===runtimeContractHash(contract) &&
        equal(probeRecords(queue).find(row=>row.key===probe.key),probe) :
        receipt.probe_key===undefined && doc.preflight_id===receipt.preflight_id && doc.base_ref===receipt.base_ref),
      "renewal_history_unverified");
    last=item.revoked_at;
    for (const value of [receipt.preflight_id,receipt.approval_sha256,receipt.brief_sha256,receipt.base_ref,event.key]) {
      requireProof(!seen.has(value),"renewal_replay");
      seen.add(value);
    }
    return {...proof,head:revoked.head,doc};
  });
}

function verifyDocument(auth,task,seed,event,approved,bytes) {
  const {plan,inputs,brief_sha256}=seed;
  requireProof(approved.approved===true && approved.id===task.id && native(approved.queue)===auth.file &&
    approved.brief_sha256===brief_sha256 && native(approved.brief)===native(task.brief) &&
    native(approved.cwd)===native(task.cwd) && approved.runner==="codex" && approved.model===plan.model &&
    equal(approved.owned_paths,plan.owned_paths) && approved.base_ref===plan.workspace.base_ref &&
    equal(approved.acceptance?.commands,plan.acceptance.commands) && equal(approved.depends_on,task.depends_on) &&
    approved.preflight_id===plan.preflight_id && (approved.refresh || validId(approved.preflight_id)) &&
    equal(approved.context_sha256,inputs) && equal(approved.writable_roots ?? [],plan.sandbox.writable_roots ?? []) &&
    (approved.qa_key===undefined || approved.qa_key===event.key),"approval_mismatch");
  const receipt=join(auth.file+".qa",digest(bytes)+".decision");
  if (present(receipt)) requireProof(equal(read(receipt),{key:event.key}),"decision_outdated");
  for (const input of approved.refresh?.inputs ?? []) {
    requireProof(local(plan.cwd,input.path) && digest(readFileSync(canonical(input.path)))===input.sha256,"input_changed");
  }
}

function renewalProof(auth,queue,task,seed,event,doc,bytes,io,publishing,head) {
  const {id,admission,admission_history:history}=task;
  const {plan}=seed;
  const sha256=digest(bytes);
  const path=witness(auth,id,history.length);
  const old=renewalHistory(auth,queue,task);
  const sessions=facts(auth,[],io).sessions;
  const pair=binding(auth,task,sessions);
  requireProof(pair && sessions.filter(row=>row.id===pair.session_id).length===1,"binding_unavailable");
  const authority=approvalAuthority(auth,pair,plan);
  requireProof(plan.session.id===pair.session_id && Object.hasOwn(policy.roles,authority.profile) &&
    (task.worker_profile===undefined || task.worker_profile===authority.profile) &&
    old.every(item=>equal(item.authority,authority)),"renewal_authority_changed");
  const entry=renewalEntry(auth,task,sha256,event.key);
  const exact=doc.refresh===undefined;
  const {admission_history,admission:current,...registration}=task;
  const key=event.key;
  const probes=probeRecords(queue).filter(row=>row.id.toLowerCase()===id.toLowerCase() &&
    !old.some(item=>item.receipt.probe_key===row.key));
  const probe=probes[0];
  const {auto_reservations=[],claims=[],recovery_holds=[]}=queue;
  const reserved=auto_reservations.filter(row=>row.id.toLowerCase()===id.toLowerCase());
  const claimed=probe && ["claimed","probing"].includes(probe.state);
  const probeId=exact ? plan.preflight_id : probe?.probe_id;
  const decision=join(auth.file+".qa",sha256+".decision");
  const grant={entry,history:hash(history),head:doc.base_ref,authority};
  const admitted=admission && read(path+".admitted");
  const sentProbe=path+".probe";
  const receivedProbe=path+".receipt";
  if (probe) {
    const {probe_id,state,...fields}=probe;
    if (state!=="claimed" || present(sentProbe))
      requireProof(equal(read(sentProbe),{...fields,state:"claimed"}),"renewal_probe_changed");
    if (state!=="claimed")
      requireProof(equal(read(receivedProbe),{...probe,state:"probing"}),"renewal_probe_changed");
  } else requireProof(!present(sentProbe) && !present(receivedProbe),"renewal_probe_lost");
  requireProof(queue.provider_limits.codex<=policy.maxWorkers && queue.maxAwaitingLead<=policy.maxWorkers &&
    !executionEvidence(task) && !excluded(task) && !consumed(registration) && !task.manual_check &&
    !task.pre_registration && !task.auto_legacy && task.preflight_id===undefined &&
    (admission ? ["pending","issuing"].includes(task.status) && task.admission_error===undefined &&
      admitted.id===id && admitted.versionHash===auth.versionHash && equal(admitted.authority,authority) &&
      equal(admitted.event,event) && equal(admitted.receipt,admission) && admission.approval_sha256===sha256 &&
      admission.base_ref===doc.base_ref && admission.preflight_id===probeId :
      task.status==="deferred" && task.admission_error==="admission_stale_head" && !present(path+".admitted")) &&
    !present(path+".sent") && doc.qa_key===key && equal(journal(auth).events.filter(e=>e.key===key),[event]) &&
    old.every(item=>item.event.key!==key && item.receipt.brief_sha256!==seed.brief_sha256 &&
      item.receipt.approval_sha256!==sha256 && item.receipt.base_ref!==doc.base_ref &&
      item.receipt.preflight_id!==probeId) &&
    (exact ? validReceiptId(plan.preflight_id) && !probes.length :
      doc.refresh.allow_descendant===true && plan.preflight_id===undefined && probes.length<=1 &&
      (!probe || probe.id===id && probe.state!=="failed")) &&
    (!publishing || !probes.length && !reserved.length) &&
    reserved.length<=1 && (!reserved.length || !exact && (!probe || reserved[0].key===probe.key)) &&
    (!claimed || reserved.length===1) &&
    !claims.some(row=>row.id.toLowerCase()===id.toLowerCase()) &&
    !recovery_holds.some(row=>!row.id || row.id.toLowerCase()===id.toLowerCase()),
    "renewal_conflict");
  if (!publishing || present(path+".renewal")) requireProof(equal(read(path+".renewal"),grant),"renewal_conflict");
  if (!publishing || present(decision)) requireProof(equal(read(decision),{key}),"decision_outdated");
  if (!publishing) {
    const wake={kind:"approval",id,sha256,key,versionHash:auth.versionHash};
    const prefix=join(auth.file+".wake",hash(wake));
    const pending=present(prefix+".pending");
    requireProof(pending!==present(prefix+".consumed") &&
      equal(read(prefix+(pending ? ".pending" : ".consumed")),wake),"renewal_wake_unverified");
  }
  requireProof(head===doc.base_ref,"admission_stale_head");
  const call=args=>(io.git ?? git)(task.cwd,args);
  for (const [index,item] of old.entries()) {
    const next=old[index+1]?.receipt.base_ref ?? head;
    for (const [from,to] of [[item.receipt.base_ref,item.head],[item.head,next]]) {
      if (from===to) continue;
      const result=call(["merge-base","--is-ancestor",from,to]);
      requireProof(result.status===0 && !result.error && !result.signal && !result.stderr && result.stdout==="",
        "renewal_git_unverified");
    }
  }
  const checks=old.map(item=>({id:item.receipt.preflight_id,base:item.receipt.base_ref,contract:item.contract,
    title:item.title,commands:item.doc.refresh?.probe_commands}));
  if (probeId && !claimed) checks.push({id:probeId,base:head,title:plan.title,commands:doc.refresh?.probe_commands});
  const ids=checks.map(item=>item.id);
  const involved=row=>[row.id,row.task_id,row.registration_id].some(value=>typeof value==="string" &&
    value.toLowerCase()===id.toLowerCase()) ||
    ids.includes(workerId(row)) || ids.includes(row.preflight_id);
  const faultPath=join(auth.file+".wake","owner.fault");
  const fault=present(faultPath) && read(faultPath);
  const {history:queueHistory=[],events=[]}=queue;
  requireProof(!queueHistory.some(involved) && !events.some(involved) && !claims.some(involved) &&
    !auto_reservations.some(row=>row.id!==id && involved(row)) &&
    (!fault || fault.checksum===hash([auth.versionHash,fault.fault,fault.history]) &&
      ![fault.fault,...fault.history].some(involved)),"renewal_trace");
  requireProof(!queue.tasks.some(row=>row.id!==id &&
    (ids.includes(workerId(row)) || ids.includes(row.admission?.preflight_id) ||
      row.history?.some(item=>item.id===id || ids.includes(workerId(item))) ||
      row.admission_history?.some(item=>ids.includes(item.preflight_id) || item.approval_sha256===sha256))) &&
    !probeRecords(queue).some(row=>row.id!==id && ids.includes(row.probe_id)),"renewal_attempt_conflict");
  const data=renewalSnapshot(task,ids,[...checks.map(item=>item.title),plan.title],
    io.snapshot===publicationSnapshot ? {...io,snapshot:undefined} : io,claimed && probeId);
  let contract;
  for (const check of checks) {
    const row=data.workers.find(row=>row.id===check.id);
    const run=data.runs.find(run=>run.task_id===check.id);
    const reply=io.cli("get_worker",{task_id:check.id,include:["status","preflight"]});
    const {status,preflight}=reply;
    const meta=parse(row.guard_policy).preflight;
    requireProof(row.worker==="codex" && row.title==="Preflight: "+check.title && row.model===authority.model &&
      row.reasoning_effort===authority.effort && row.session_id===null &&
      row.session_policy_revision===null && native(row.project_root)===native(task.cwd) &&
      row.base_commit===check.base && row.status==="completed" && row.run_count===1 && row.exit_code===0 &&
      !row.attention_reason && run?.id==="run-"+check.id+"-1" && run.attempt===1 && run.base_sha===check.base &&
      run.run_status==="completed" && run.started_at && run.finished_at && run.started_at<=run.finished_at &&
      !reply.error && reply.ok!==false && reply.task_id===check.id && status.id===check.id &&
      status.worker===row.worker && status.status===row.status && status.model===row.model &&
      status.reasoning_effort===row.reasoning_effort && status.base_commit===row.base_commit &&
      status.run_count===1 && native(status.project_root)===native(task.cwd) &&
      status.title===row.title && status.session_id===null &&
      (status.worker_profile===undefined || status.worker_profile===authority.profile) &&
      (status.session_policy_revision===undefined || status.session_policy_revision===pair.policy_revision) &&
      !status.attention_reason && status.exit_code===0 &&
      preflight.task_id===check.id && preflight.terminal===true && preflight.status==="passed" &&
      [preflight.run,preflight.run_count].every(value=>value===undefined || value===1) &&
      preflight.worker_outcome?.status==="completed" && preflight.worker_outcome.exit_code===0 &&
      preflight.worker_outcome.exit_confirmed===true && !preflight.worker_outcome.report_ignored &&
      !preflight.worker_outcome.missing_exit_tolerated &&
      !preflight.error && equal(preflight.failed_commands,[]) && meta.version===1 &&
      equal(meta.contract,preflight.contract) && (!check.contract || equal(meta.contract,check.contract)) &&
      meta.contract_hash===runtimeContractHash(meta.contract) && meta.contract_hash===preflight.contract_hash &&
      equal(meta.contract.owned_paths,parse(row.owned_paths)) && meta.contract.base_commit===check.base &&
      Array.isArray(preflight.probes) && preflight.probes.length &&
      equal(meta.probe_commands,preflight.probes.map(p=>p.command)) &&
      new Set(meta.probe_commands).size===meta.probe_commands.length &&
      (!check.commands || equal(meta.probe_commands,[...check.commands].sort())) &&
      preflight.probes.every(p=>p.status==="completed" && p.executed===true && p.exit_code===0 &&
        p.passed===true && !p.error && !p.timed_out && !p.cancelled && meta.contract.allowed_commands.includes(p.command)),
      "renewal_probe_unverified");
    if (check.id===probeId) contract=meta.contract;
  }
  if (admission) requireProof(equal(contract,admitted.contract),"renewal_probe_changed");
  const confirm=()=>{
    data.confirm();
    requireProof(equal(entry,renewalEntry(auth,task,sha256,key)) && equal(old,renewalHistory(auth,queue,task)) &&
      (!admission || equal(admitted,read(path+".admitted"))) &&
      equal(fault,present(faultPath) && read(faultPath)) && !present(path+".sent") &&
      (publishing || equal(read(path+".renewal"),grant)),"renewal_changed");
    const tip=call(["rev-parse","HEAD"]);
    requireProof(tip.status===0 && !tip.signal && !tip.error && !tip.stderr &&
      tip.stdout.trim()===head,"admission_stale_head");
  };
  confirm();
  return {path,grant,confirm,contract};
}

function authorize(auth,queue,task,approved,io,source,evidence,special,checkFacts,batch,publishing=false) {
  if (auth.independentFlow) requireProof(approved.followup_of===undefined &&
    approved.execution_checkpoint===undefined && task.execution_checkpoint===undefined,"spec_only");
  const seed=registered(auth,task,live(auth,task,io));
  const bytes=source ? source() : readFileSync(canonical(approvalPath(auth,task.id)));
  requireProof(equal(approved,parse(bytes)),"approval_changed");
  const indexed=batch?.projection;
  if(indexed) indexed.inspect(task,seed.plan,approved,queue);
  const cross=indexed??graphFor(auth,queue,task,seed,approved,io,special);
  const proofs=cross ? null : evidence ?? proveParents(auth,queue,task,io,batch,checkFacts);
  if (checkFacts && !cross) for (const [id,proof] of proofs) {
    const parent=queue.tasks.find(row=>row.id===id);
    requireProof((parent.event_id===undefined || parent.event_id===proof.event_id) &&
      (parent.landed_at===undefined || parent.landed_at===proof.landed_at),"dependency_unverified");
  }
  const event=revision(auth,queue,task,seed,proofs,cross);
  verifyDocument(auth,task,seed,event,approved,bytes);
  if (cross && !source && approved.qa_key!==undefined)
    requireProof(present(join(auth.file+".qa",digest(bytes)+".decision")),"decision_outdated");
  const head=baseHead({admissionGit:io.git ?? git},seed.plan.cwd);
  requireProof(head && (!batch?.head || batch.head===head) &&
    (!task.admission || task.admission.approval_sha256===digest(bytes)),"approval_changed");
  let renewal;
  if (task.admission_history!==undefined) {
    try { renewal=renewalProof(auth,queue,task,seed,event,approved,bytes,io,publishing,head); }
    catch { requireProof(false,"renewal_unverified"); }
  } else {
    const path=witness(auth,task.id,0);
    requireProof(!present(path+".revoked") && !present(path+".sent") &&
      (task.admission || !present(path+".admitted")),"renewal_history_missing");
  }
  const pair=live(auth,task,io);
  if (batch && !batch.final) batch.finish?.();
  return {seed,event,cross,renewal,authority:approvalAuthority(auth,pair,seed.plan)};
}

function consumed(value) {
  return value && typeof value==="object" && Object.entries(value).some(([key,item])=>
    /^(?:run|admission|admission_history|approval_sha256|claims?|claimed|claim_owner_pid|owner_pid|issuance_unknown|deferred_probes|execution_checkpoint|followup_of|worktree_path|event_id)$/i.test(key) ||
    consumed(item));
}

function publicationTask(queue,id) {
  const task=queue.tasks.find(t=>t.id===id);
  requireProof(queue.tasks.every(row=>validId(row.id)),"invalid_queue");
  const {admission_history,...registration}=task ?? {};
  requireProof(task && ["pending","deferred"].includes(task.status) && !executionEvidence(task) &&
    !consumed(registration) && !excluded(task) && (admission_history===undefined ||
      task.status==="deferred" && Array.isArray(admission_history) && admission_history.length &&
      task.admission_error==="admission_stale_head"),"already_consumed");
  return task;
}

// Reservations are a separate read set, never a grant of a seat. Compare
// absolute footprints so nested checkouts and projected followups intersect.
function publicationView(queue,id,sha256,scope,plan,approved) {
  const task=publicationTask(queue,id);
  const {tasks,deferred_probes,auto_reservations=[],claims=[],auto_bases=[],recovery_holds=[],
    independent_flow,updated_at,history,stats,statistics,progress,counts,counters,...policy}=queue;
  const probes=probeRecords(queue);
  if (task.admission_history!==undefined) policy.history=history;
  const sameId=row=>row.id?.toLowerCase()===id.toLowerCase();
  requireProof(![...probes.filter(row=>row.state!=="passed" ||
    !task.admission_history?.some(item=>item.probe_key===row.key && item.preflight_id===row.probe_id)),
    ...auto_reservations,...claims].some(sameId) &&
    !tasks.some(row=>row.admission?.approval_sha256===sha256 ||
      row.admission_history?.some(entry=>entry.approval_sha256===sha256)),"already_consumed");
  const byId=new Map(tasks.map(row=>[row.id,row]));
  const edges=reservationParents(queue,task,plan,approved);
  const required=ancestors(queue,[task,...edges]);
  for (const edge of edges) required.add(edge.id);
  const parents=new Map();
  const consumers=new Map();
  const workers=new Map();
  for (const row of tasks) {
    const worker=workerId(row);
    if (worker) workers.set(worker,row);
    if (!required.has(row.id)) continue;
    if (row.manual_check===true) {
      requireProof(!worker,"dependency_unverified");
      consumers.set(row.id,tasks.filter(t=>Array.isArray(t.depends_on) && t.depends_on.includes(row.id)).map(t=>t.id));
    } else requireProof(validId(worker) &&
      tasks.filter(t=>t.worker_id===worker || t.result?.workerId===worker).length===1,"dependency_unverified");
    parents.set(row.id,row);
  }
  requireProof(parents.size===required.size,"dependency_unverified");
  const reservations=new Map();
  function intersects(row,target=row.cwd) {
    if (row.resources?.some(name=>scope.resources?.includes(name))) return true;
    if (!target || !row.cwd) return true;
    const project=path=>resolve(target,relative(row.cwd,resolve(row.cwd,path)));
    const writes=row.owned_paths?.length ? row.owned_paths.map(project) : [target];
    return queueConflict(scope,{cwd:scope.cwd,lane:row.lane,owned_paths:writes,read_paths:row.read_paths?.map(project)});
  }
  const activeProbes=new Set(probes.filter(p=>["claimed","probing"].includes(p.state)).map(p=>p.id));
  for (const row of tasks) {
    if (row===task || required.has(row.id)) continue;
    const parent=workers.get(row.followup_of);
    if (["pending","deferred"].includes(row.status) && !row.followup_of && !activeProbes.has(row.id) &&
        !executionEvidence(row) && !consumed(row)) continue;
    if (intersects(row) || parent && (required.has(parent.id) || intersects(row,parent.cwd)))
      reservations.set(row.id,{row,projection:parent?.cwd});
  }
  const related=row=>required.has(row.id) || reservations.has(row.id);
  const conflicts=row=>related(row) || intersects({...byId.get(row.id),...row});
  return {policy,task,parents,consumers,reservations,
    probes:probes.filter(related),claims:claims.filter(conflicts),reserved:auto_reservations.filter(conflicts),
    bases:auto_bases.filter(row=>native(row.cwd)===native(task.cwd)).map(({cwd,lease,phase,head})=>({cwd,lease,phase,head})),
    holds:recovery_holds.filter(row=>!row.id || sameId(row) || related(row))};
}

// Publication never widens the query to active projects or waits on a writer.
export function publicationSnapshot(ids,sessionIds,roots,database=dbPath) {
  requireProof(roots.length===0,"invalid_publication_scope");
  return snapshot(ids,sessionIds,roots,database,0);
}

function packagePaths(task,plan,approved) {
  const reads=new Set(task.read_paths);
  for (const list of [plan.read_paths,approved.read_paths]) if (list!==undefined)
    for (const path of list) reads.add(path);
  for (const {path} of plan.context.files) reads.add(path);
  if (approved.refresh) for (const {path} of approved.refresh.inputs) reads.add(path);
  if (plan.workspace.setup?.links) for (const {path,source} of plan.workspace.setup.links) {
    reads.add(path.trim());
    reads.add(source.trim());
  }
  const writes=new Set(plan.owned_paths.map(path=>path.trim()));
  if (plan.sandbox.writable_roots) for (const path of plan.sandbox.writable_roots) writes.add(path);
  return {...task,owned_paths:[...writes],read_paths:[...reads]};
}

function recoveryPaths(task,plan,approved) {
  const scope=packagePaths(task,plan,approved);
  const absolute=path=>resolve(task.cwd,path);
  const linkTargets=plan.workspace.setup?.links?.map(link=>absolute(link.source)) ?? [];
  return {...scope,owned_paths:[...scope.owned_paths.map(absolute),...linkTargets],
    read_paths:scope.read_paths.map(absolute)};
}

function approvalEvent(auth,id,sha256,io,source,previous) {
  requireProof(validId(id) && hex(sha256),"invalid_publication");
  if (!io.snapshot) io={...io,snapshot:publicationSnapshot};
  checkPermission(auth);
  const queue=activeQueue(auth);
  const task=publicationTask(queue,id);
  const bytes=source ? source() : readFileSync(canonical(approvalPath(auth,id)));
  requireProof(digest(bytes)===sha256,"approval_changed");
  const approved=parse(bytes);
  requireProof(approved.followup_of===undefined && approved.execution_checkpoint===undefined,"spec_only");
  const receipt=join(auth.file+".qa",sha256+".decision");
  const decision=present(receipt) ? readFileSync(canonical(receipt)) : null;
  if (approved.dependency_projects!==undefined || approved.decision_dependencies!==undefined)
    requireProof(hex(approved.qa_key) && present(approvalPath(auth,id+".graph")),"cross_review");
  const pair=live(auth,task,io);
  const seed=registered(auth,task,pair);
  // A digest embedded in the exact signed brief and a different digest
  // in its decision cannot be repaired by polling Git or waiting for a
  // worker. Distinguish that immutable contradiction from live file drift.
  if (source && approved.brief_sha256===seed.brief_sha256) {
    requireProof(Array.isArray(approved.context_sha256) &&
      seed.plan.context.files.length===approved.context_sha256.length &&
      seed.plan.context.files.every((item,i)=>item.sha256===undefined ||
        item.sha256===approved.context_sha256[i]),"stage_context_mismatch");
  }
  const scope=packagePaths(task,seed.plan,approved);
  const {plan}=seed;
  const view=publicationView(queue,id,sha256,scope,plan,approved);
  const ids=[...view.parents.values()].map(workerId).filter(Boolean);
  const data=facts(auth,ids,io);
  const head=baseHead({admissionGit:io.git ?? git},task.cwd);
  const snapshot={view,head,data:structuredClone(data)};
  const tips=new Map([[native(task.cwd),head]]);
  function checkFacts(current=facts(auth,ids,io)) {
    checkPermission(auth);
    requireProof(equal(current,data) && equal(structuredClone(current),snapshot.data) &&
      binding(auth,task,current.sessions)===pair,"publication_changed");
  }
  const replies=new Map();
  const inspection={...io,
    git(cwd,args,binary,input) {
      const result=(io.git ?? git)(cwd,args,binary,input);
      if (args[0]==="rev-parse" && args[1]==="HEAD") {
        const root=native(cwd);
        const current=result.stdout?.trim();
        if (!tips.has(root)) tips.set(root,current);
        requireProof(current===tips.get(root),"admission_stale_head");
      }
      return result;
    },
    cli(tool,args) {
      if (tool!=="get_worker" || !ids.includes(args.task_id) ||
          !equal(args,{task_id:args.task_id,include:["status","result"]})) return io.cli(tool,args);
      checkFacts();
      if (!replies.has(args.task_id)) replies.set(args.task_id,structuredClone(io.cli(tool,args)));
      return replies.get(args.task_id);
    }
  };
  function verify(row,doc) {
    return authorize(auth,queue,row,doc,inspection,source,undefined,undefined,checkFacts,undefined,true);
  }
  const {event,cross,renewal}=verify(task,approved);
  if (cross) snapshot.cross={key:cross.key,data:cross.data,targets:cross.targets};
  if (previous) requireProof(equal(snapshot,previous),"revision_changed");
  const registration={...task,phase:task.phase ?? "pending"};
  verifyPublication(auth.file,{...queue,tasks:queue.tasks.map(row=>row===task ? registration : row)},registration,sha256,{
    land:false,stageBytes:source,admissionGit:inspection.git,
    readAdmissionWorker:args=>inspection.cli("get_worker",args),
    authorize:(row,doc)=>{
      const access=verify(row,doc);
      requireProof(equal(access.event,event) && equal(access.cross?.data,cross?.data),"revision_changed");
      return access;
    }
  });
  const record={kind:"approval",id,sha256,key:event.key};
  const wakeKey=hash({...record,versionHash:auth.versionHash});
  function confirm() {
    checkPermission(auth);
    requireProof(equal(view,publicationView(activeQueue(auth),id,sha256,scope,plan,approved)),"publication_changed");
    requireProof(!present(join(auth.file+".wake",wakeKey+".consumed")),"already_consumed");
    const current=source ? source() : readFileSync(canonical(approvalPath(auth,id)));
    requireProof(bytes.equals(current),"approval_changed");
    requireProof(decision ? decision.equals(readFileSync(canonical(receipt))) : !present(receipt),"decision_outdated");
    requireProof(digest(readFileSync(canonical(task.brief)))===seed.brief_sha256,"brief_changed");
    for (const [index,{path}] of plan.context.files.entries())
      requireProof(digest(readFileSync(canonical(resolve(plan.cwd,path))))===seed.inputs[index],"context_changed");
    for (const parent of view.parents.values()) if (parent.admission)
      requireProof(digest(readFileSync(canonical(approvalPath(auth,parent.id))))===parent.admission.approval_sha256,
        "dependency_approval_mismatch");
    verifyDocument(auth,task,seed,event,approved,current);
    checkFacts();
    cross?.confirm();
    renewal?.confirm();
  }
  confirm();
  return {record,snapshot,confirm,renewal};
}

function publish(auth,id,stage,sha256,io) {
  io=publicationReads(io);
  requireProof(validId(id) && validId(stage) && /^[A-Za-z0-9_-]{1,100}$/.test(stage) && hex(sha256),"invalid_stage");
  const dir=canonical(auth.file+".approvals",true);
  const path=join(dir,id+"-"+stage+".tmp");
  const target=approvalPath(auth,id);
  const source=()=>readFileSync(canonical(path));
  const retry=present(target);
  let snapshot;
  const receipt=join(auth.file+".qa",sha256+".decision");
  let receiptBytes;
  if (retry) {
    requireProof(!present(path) && digest(readFileSync(canonical(target)))===sha256,"approval_exists");
  } else {
    const first=approvalEvent(auth,id,sha256,io,source);
    privateDir(auth.file+".qa");
    const decision={key:first.record.key};
    queueGate(auth.file,()=>{
      first.confirm();
      requireProof(!present(target),"approval_exists");
      if (first.renewal) {
        const {path,grant}=first.renewal;
        requireProof(stage===grant.entry.stage,"invalid_stage");
        if (!present(path+".renewal")) writeOnce(path+".renewal",grant);
        requireProof(equal(read(path+".renewal"),grant),"renewal_changed");
      }
      if (!present(receipt)) writeFileSync(receipt,JSON.stringify(decision),{flag:"wx",mode:0o600});
      receiptBytes=readFileSync(canonical(receipt));
      requireProof(equal(parse(receiptBytes),decision),"decision_outdated");
    });
    snapshot=first.snapshot;
    const next=approvalEvent(auth,id,sha256,io,source,snapshot);
    requireProof(equal(first.record,next.record),"decision_outdated");
    queueGate(auth.file,()=>{
      next.confirm();
      if (next.renewal) requireProof(equal(read(next.renewal.path+".renewal"),next.renewal.grant),"renewal_changed");
      requireProof(receiptBytes.equals(readFileSync(canonical(receipt))),"decision_outdated");
      const stageFile=lstatSync(path,{bigint:true});
      // link is no-clobber, unlike rename on an existing approval.
      linkSync(path,target);
      for (const name of [target,path]) {
        const stat=lstatSync(name,{bigint:true});
        requireProof(stat.isFile() && stat.dev===stageFile.dev && stat.ino===stageFile.ino &&
          stat.nlink===2n,"publication_unverified");
      }
      requireProof(digest(readFileSync(target))===sha256,"publication_unverified");
      unlinkSync(path);
      requireProof(digest(readFileSync(canonical(target)))===sha256,"publication_unverified");
    });
  }
  let delivered;
  try {
    const {record,confirm}=approvalEvent(auth,id,sha256,io,undefined,snapshot);
    delivered=withQueueCommitCheck(auth.file,()=>{
      confirm();
      requireProof((!receiptBytes || receiptBytes.equals(readFileSync(canonical(receipt)))) &&
        equal(read(receipt),{key:record.key}) && !present(path),"decision_outdated");
    },()=>signal(auth,record,io));
  } catch { delivered=false; }
  return {ok:true,published:true,retry,delivered};
}

function recoveryProof(auth,id,io,launch) {
  const {file}=auth;
  const current=()=>recoverySource(auth,id,launch);
  const {queue,task,doc,event,probe,reservation,manifest,lease,version}=current();
  const {claims=[]}=queue;
  const idle=!probe && task.admission_history!==undefined;
  requireProof(!auth.independentFlow && (idle && task.admission ? task.status==="pending" : publicationTask(queue,id)===task) &&
    queue.provider_limits.codex<=policy.maxWorkers && queue.maxAwaitingLead<=policy.maxWorkers &&
    probeRecords(queue).filter(row=>["claimed","probing"].includes(row.state)).length<=queue.provider_limits.codex &&
    Array.isArray(claims) && !claims.length &&
    !queue.tasks.some(row=>row!==task && row.admission?.approval_sha256===event.sha256 ||
      row.admission_history?.some(item=>item.approval_sha256===event.sha256) ||
      probe?.probe_id && (row.worker_id===probe.probe_id || row.result?.workerId===probe.probe_id ||
        row.admission?.preflight_id===probe.probe_id)),"recovery_unverified");
  const inspection=io.snapshot ? io : {...io,snapshot:publicationSnapshot};
  const required=ancestors(queue,[task]);
  const parents=queue.tasks.filter(row=>required.has(row.id));
  const ids=parents.map(workerId);
  const data=structuredClone(facts(auth,ids,inspection));
  const pair=binding(auth,task,data.sessions);
  requireProof(pair && data.sessions.filter(row=>row.id===pair.session_id).length===1,"binding_unavailable");
  const checkFacts=(fresh=facts(auth,ids,inspection))=>{
    checkPermission(auth);
    requireProof(equal(data,structuredClone(fresh)),"recovery_unverified");
  };
  const proofs=proveParents(auth,queue,task,inspection,checkFacts);
  for (const parent of parents) {
    const proof=proofs.get(parent.id);
    requireProof((parent.event_id===undefined || parent.event_id===proof.event_id) &&
      (parent.landed_at===undefined || parent.landed_at===proof.landed_at),"dependency_unverified");
  }
  const authorization=authorize(auth,queue,task,doc,inspection,undefined,proofs);
  const {seed,event:revisionEvent,renewal}=authorization;
  requireProof(revisionEvent.key===event.key,"decision_outdated");
  function confirm() {
    checkFacts();
    const fresh=current();
    requireProof(fresh.version===version && fresh.manifest===manifest && fresh.lease===lease,"recovery_unverified");
    requireProof(digest(readFileSync(canonical(task.brief)))===seed.brief_sha256,"brief_changed");
    for (const [index,{path}] of seed.plan.context.files.entries())
      requireProof(digest(readFileSync(canonical(resolve(seed.plan.cwd,path))))===seed.inputs[index],"context_changed");
    for (const parent of parents) if (parent.admission)
      requireProof(digest(readFileSync(canonical(approvalPath(auth,parent.id))))===parent.admission.approval_sha256,
        "dependency_approval_mismatch");
    verifyDocument(auth,task,seed,revisionEvent,doc,readFileSync(canonical(approvalPath(auth,id))));
    renewal?.confirm();
  }
  if (idle) {
    verifyPublication(file,queue,task,event.sha256,{
      land:false,admissionGit:io.git ?? git,readAdmissionWorker:args=>io.cli("get_worker",args),
      authorize:(row,approved)=>{
        requireProof(row===task && equal(doc,approved),"approval_changed");
        return authorization;
      }
    });
    confirm();
    return {event,proof:hash([manifest,lease,version,data]),confirm};
  }
  // Reconstruct only the pre-claim candidate. The full queue (including this
  // reservation) stays in the commit fence and is the only input to runQueue.
  const before={...queue,deferred_probes:probeRecords(queue).filter(row=>row!==probe)};
  const action=inspectAdmission(file,before,task,{
    land:false,admissionGit:io.git ?? git,readAdmissionWorker:args=>io.cli("get_worker",args),
    authorize:(row,approved)=>requireProof(row===task && equal(doc,approved),"approval_changed")
  },{check:confirm});
  requireProof(action.state==="needs_probe","probe_changed");
  const expected=probe.state==="claimed" ? action.claim : {...action.claim,state:"probing",probe_id:probe.probe_id};
  const {cwd,lane,owned_paths,read_paths}=action.candidate;
  const footprint={key:action.key,id,cwd,...(lane===undefined ? {} : {lane}),owned_paths,read_paths};
  requireProof(equal(expected,probe) && equal(reservation,{...footprint,checksum:hash(footprint)}),"probe_changed");
  return {event,proof:hash([manifest,lease,version,data]),confirm};
}

function recoverApproval(auth,args,io) {
  const [id,manifest,evidence,lease]=args;
  requireProof(args.length===4 && validId(id) && hex(manifest) && hex(evidence) && hex(lease),"invalid_arguments");
  const launch={io,manifest,evidence,lease};
  const lock=auth.file+".dispatcher.lock";
  const previous=present(lock) ? deadLock(lock,io) : null;
  const first=recoveryProof(auth,id,io,launch);
  const next=recoveryProof(auth,id,io,launch);
  requireProof(first.proof===next.proof,"recovery_unverified");
  const recovery={id,proof:next.proof,lock:hash(previous)};
  const delivered=resumeApproval(auth,next.event,io,recovery,next.confirm);
  return {ok:true,delivered};
}

function journalScheduler(auth,io) {
  let timer,error,sequence=0;
  const last=new Map(),ready=new Set();
  function cancel(){
    if (timer) clearImmediate(timer);
    timer=null;
  }
  function update(queue,proofs,sessions,owner,special,graphs) {
    cancel();
    if(error)throw error;
    const dir=privateDir(auth.file+".qa");
    const log=journal(auth);
    let previous=hash(log);
    function commit(){
      const next=hash(log);
      if(previous===next)return;
      const tmp=join(dir,randomUUID()+".tmp");
      owner.check();
      writeFileSync(tmp,JSON.stringify(log),{flag:"wx",mode:0o600});
      owner.check();
      renameSync(tmp,journalPath(auth));
      previous=next;
    }
    const jobs=[];
    const scan=(rows,enqueue)=>scanJournal(auth,queue,proofs,sessions,io,special,graphs,log,rows,enqueue);
    const passed=new Set((queue.deferred_probes??[]).filter(r=>r.state==="passed").map(r=>r.id));
    // Mirror rolling's non-negotiable reservations *before* running expensive
    // CROSS. A historical passed probe on a busy path must not monopolize the
    // foreground on every tick. This is a scheduling hint, never an approval.
    // FLOW has its own live reservation evaluator and must not use this hint.
    const reserved=auth.independentFlow ? [] : queue.tasks.filter(row=>
      row.status==="running" || row.status==="issuing" || (row.status==="done" && workerId(row)));
    function priority(task,doc) {
      if(reserved.some(row=>queueConflict(row,task)))return 4;
      if(!doc?.approved)return 3;
      const state=log.states[task.id];
      // A passed probe is history for an ID, not evidence for a replacement
      // approval. A stale graph can consume the entire slice on every tick.
      // Prefer current exact preflights as well as current refreshed ones.
      const current=!state || (state.state==="approved" || state.state==="qa") &&
        (doc.qa_key===undefined || doc.qa_key===state.key);
      if(current && (doc.preflight_id || task.admission?.preflight_id || passed.has(task.id)))return -1;
      if(current && (ready.has(task.id) || state?.state==="approved"))return 0;
      return task.status==="pending"?1:2;
    }
    // A held base cannot start new work. Do not spend a whole foreground
    // slice proving a graph that will change on release. Never delay an
    // existing probe receipt or an active worker; other roots run normally.
    const paused=task=>!auth.independentFlow && queue.auto_bases?.some(b=>
      (b.phase==="draining" || b.phase==="held") && native(b.cwd)===native(task.cwd)) &&
      !queue.deferred_probes?.some(p=>p.id===task.id && ["claimed","probing"].includes(p.state));
    const allowed=scan(queue.tasks,(task,doc)=>!paused(task) && jobs.push({
      id:task.id,priority:priority(task,doc),age:last.get(task.id)??0
    }));
    const queuedIds=new Set(jobs.map(j=>j.id));
    for(const id of ready)if(!queuedIds.has(id))ready.delete(id);
    jobs.sort((a,b)=>a.priority-b.priority||a.age-b.age);
    function next(foreground) {
      const {id}=jobs.shift();
      const row=queue.tasks.find(t=>t.id===id);
      last.set(id,++sequence);
      ready.delete(id);
      if(!row || !["pending","deferred"].includes(row.status) || paused(row))return;
      const checked=scan([row]);
      if(!checked.has(id))return;
      if(foreground)allowed.add(id);
      else if(log.states[id]?.state==="approved")ready.add(id);
    }
    // Match the refill loop's shortest retry interval. Heavy CROSS graphs
    // may finish one proof, not monopolize the entire backlog. Cheap rows
    // are ready first. An asynchronous result is only a priority hint;
    // only a fresh synchronous proof can make a row eligible.
    const deadline=performance.now()+250;
    while(jobs.length && performance.now()<deadline && !io.signal?.aborted){
      if(jobs[0].priority===4 || jobs[0].priority===3 && allowed.size)break;
      next(true);
    }
    commit();
    function drain(){
      timer=null;
      if(io.signal?.aborted)return;
      try {
        owner.check();
        next(false);
        commit();
        if(jobs.length)timer=setImmediate(drain);
      } catch(e){error=e;}
    }
    if(jobs.length)timer=setImmediate(drain);
    return allowed;
  }
  return {cancel,update,waiting:()=>!!timer || !!ready.size || !!error};
}

// Dry scanning has no publication or issuance authority. Only the owner
// commits the result, and admission rechecks the full graph.
export function scanJournal(auth,queue,proofs,sessions,io,special,graphs,log,rows=queue.tasks,enqueue) {
  const allowed=new Set();
  // Neither the normal parent proof nor CROSS can admit an unfinished
  // non-documentary parent. Only reject early; ready rows still prove every
  // edge, SQL receipt, Git tree and reservation below.
  const unfinished=new Set(queue.tasks.filter(row=>!row.manual_check &&
    !["landed","blocked"].includes(row.status)).map(row=>row.id));
  for (const task of rows) {
    const pair=binding(auth,task,sessions);
    if (!pair) continue;
    let state={state:"inactive"};
    if (workerId(task)) state={state:"issued",worker_id:workerId(task)};
    else if (["pending","deferred"].includes(task.status)) {
      // Do not open, canonicalize and hash a whole subtree of packages on
      // every tick. This can only withhold an ID. As soon as the last edge
      // clears, run the full seed + graph verification on fresh bytes.
      if (Array.isArray(task.depends_on) && task.depends_on.some(id=>unfinished.has(id))) {
        state={state:"dependencies",reason:"parent_unfinished"};
      } else try {
        const seed=registered(auth,task,pair);
        state={state:"dependencies"};
        const path=approvalPath(auth,task.id);
        const doc=present(path) ? read(path) : undefined;
        const cross=graphFor(auth,queue,task,seed,doc,io,special,enqueue);
        if(cross===queuedGraph)continue;
        const event=revision(auth,queue,task,seed,proofs,cross);
        if (task.admission_history!==undefined) {
          state={state:"renewal_held"};
          const history=renewalHistory(auth,queue,task);
          requireProof(!history.some(item=>item.event.key===event.key ||
            item.receipt.brief_sha256===seed.brief_sha256),"renewal_replay");
        }
        state={state:"qa",key:event.key};
        if (present(path)) {
          const bytes=readFileSync(canonical(path));
          try {
            requireProof(equal(doc,parse(bytes)),"approval_changed");
            verifyDocument(auth,task,seed,event,doc,bytes);
            if (cross) graphs.set(task.id,{cross,sha256:digest(bytes)});
            state={state:"approved",key:event.key,sha256:digest(bytes)};
            allowed.add(task.id);
          } catch { state.state="rejected"; }
        } else allowed.add(task.id);
        if (state.state!=="approved" && !log.events.some(e=>e.key===event.key)) log.events.push(event);
      } catch (error) {
        if (!["dependencies","renewal_held"].includes(state.state)) state={state:"unverified"};
        // Store machine codes only, never file names or CLI output.
        const reason=admissionError(error);
        state.reason=/^[a-z][a-z0-9_]{0,79}$/.test(reason) ? reason : "unverified";
      }
    }
    Object.defineProperty(log.states,task.id,{value:state,enumerable:true,configurable:true});
  }
  return allowed;
}

// A legacy cursor acknowledges a prefix. Only a page with gaps needs a
// bookmark: it commits to that prefix and the outstanding keys, not the
// evidence, permissions or event bodies. A given --after is immutable.
function qaIndex(log) {
  requireProof(Array.isArray(log.events) && log.states && typeof log.states==="object" &&
    !Array.isArray(log.states),"invalid_journal");
  const index=new Map();
  for(const e of log.events){
    requireProof(e.type==="QA_READY" && validId(e.id) && hex(e.key) && !index.has(e.key) &&
      hex(e.version) && hex(e.brief_sha256) && Array.isArray(e.parents),"invalid_journal");
    index.set(e.key,e);
  }
  return index;
}

function qaResume(auth,dir,cursor,current,events,index) {
  if(current===cursor(null))return events;
  const start=events.findIndex(e=>cursor(e.key)===current)+1;
  if(start)return events.slice(start);
  const page=read(join(dir,current+".cursor"));
  const {v,file,epoch,versionHash,previous,boundary,prefix,holes}=page;
  requireProof(hash(page)===current && equal(page,{v,file,epoch,versionHash,previous,boundary,prefix,holes}) &&
    v===1 && file===auth.file && epoch===auth.epoch && versionHash===auth.versionHash && hex(previous) &&
    Number.isSafeInteger(boundary) && boundary>0 && boundary<=events.length &&
    prefix===hash(events.slice(0,boundary).map(e=>e.key)) &&
    Array.isArray(holes) && holes.length>0 && holes.length<boundary,"invalid_cursor");
  const missing=new Set(holes);
  requireProof(equal(holes,events.slice(0,boundary).map(e=>e.key).filter(k=>missing.has(k))),"invalid_cursor");
  return [...holes.map(k=>index.get(k)),...events.slice(boundary)];
}

function qaBookmark(auth,dir,previous,events,holes,check) {
  const page={v:1,file:auth.file,epoch:auth.epoch,versionHash:auth.versionHash,previous,
    boundary:events.length,prefix:hash(events.map(e=>e.key)),holes};
  const cursor=hash(page);
  const path=join(dir,cursor+".cursor");
  if(!present(path)) {
    const tmp=join(dir,randomUUID()+".tmp");
    writeOnce(tmp,page);
    try {
      check();
      linkSync(tmp,path);
    } finally {unlinkSync(tmp);}
  }
  requireProof(equal(read(path),page),"invalid_cursor");
  return cursor;
}

// Both ends of the read use these same bytes. Never rely on the mtime of a
// brief, attachment, decision or graph, or grant authority through a QA event.
function qaInputs(auth,task,pair) {
  const seed=registered(auth,task,pair);
  const path=approvalPath(auth,task.id);
  const bytes=present(path) ? readFileSync(canonical(path)) : undefined;
  const doc=bytes && parse(bytes);
  const receipt=bytes && join(auth.file+".qa",digest(bytes)+".decision");
  const graph=new Map();
  reviewGraph(auth.file,task,undefined,graph);
  const inputs=new Set(task.read_paths);
  for(const item of doc?.refresh?.inputs ?? [])inputs.add(item.path);
  const extra=[...inputs].map(name=>{
    const file=resolve(seed.plan.cwd,name);
    requireProof(local(seed.plan.cwd,file),"outside_registered_project");
    return digest(readFileSync(canonical(file)));
  });
  const signature=hash([seed.brief_sha256,seed.inputs,extra,[...graph],bytes && digest(bytes),
    receipt && present(receipt) ? read(receipt) : null]);
  return {seed,signature,doc,bytes};
}

function qaSource(auth,queue,log,events,io) {
  const tasks=new Map(queue.tasks.map(t=>[t.id,t]));
  const entries=new Map();
  const required=new Set();
  for(const e of events){
    const task=tasks.get(e.id), state=log.states[e.id];
    if(!task || !["pending","deferred"].includes(task.status) || state?.key!==e.key ||
        !["qa","rejected","approved"].includes(state.state))continue;
    try {
      const pair=auth.bindings.find(b=>native(b.cwd)===native(task.cwd));
      const inputs=qaInputs(auth,task,pair);
      const parents=ancestors(queue,[task]);
      for(const id of parents)required.add(id);
      entries.set(e.key,{task,state,parents,...inputs});
    } catch { /* A temporary gap is not an acknowledgement. */ }
  }
  const ids=[...required].map(id=>tasks.get(id)).filter(Boolean).map(workerId).filter(Boolean);
  const data=facts(auth,ids,io);
  const special=new Set(),invalid=new Set();
  for(const id of required){
    const parent=tasks.get(id);
    try {
      if(parent && specialParent(parent,data.workers.find(w=>w.id===workerId(parent)),data.events))special.add(id);
    } catch {invalid.add(id);}
  }
  const proofs=new Map();
  for(const e of events){
    const item=entries.get(e.key);
    if(!item)continue;
    const {task,seed,parents}=item;
    try {
      requireProof(binding(auth,task,data.sessions) && ![...parents].some(id=>invalid.has(id)),"binding_unavailable");
      item.cross=graphFor(auth,queue,task,seed,undefined,io,special);
      if(!item.cross)for(const id of parents) {
        if(!proofs.has(id))proofs.set(id,confirmed(auth,queue,tasks.get(id),data,io));
      }
      requireProof(equal(revision(auth,queue,task,seed,proofs,item.cross),e),"qa_changed");
      item.verified=true;
    } catch { /* Recheck this key on the next page. */ }
  }
  return {data,ids,tasks,entries,proofs};
}

function qaPage(auth,queue,log,events,io,check) {
  const initial=qaSource(auth,queue,log,events,io);
  // CROSS snapshots have their own store and targets. Confirm them before
  // the last SQL read, not against cached scheduler votes.
  const checked=activeQueue(auth);
  for(const item of initial.entries.values()){
    if(!item.verified || !item.cross)continue;
    try {
      const {task,seed}=item;
      const decision=reviewGraph(auth.file,task) ?? {cwd:seed.plan.cwd,depends_on:task.depends_on};
      item.cross.inspect(task,seed.plan,decision,checked);
      item.edges=reservationParents(checked,task,seed.plan,decision).map(t=>t.id);
    } catch { item.verified=false; }
  }
  const data=facts(auth,initial.ids,io);
  for(const b of auth.bindings){
    const allowed=s=>s.id===b.session_id && s.approval_state==="approved" && s.policy_revision===b.policy_revision;
    requireProof(data.sessions.filter(allowed).length===1 && initial.data.sessions.filter(allowed).length===1,
      "session_unavailable");
  }
  const current=activeQueue(auth), latest=journal(auth), index=qaIndex(latest);
  const tasks=new Map(current.tasks.map(t=>[t.id,t]));
  const proofRows=(facts,id)=>[facts.workers.filter(w=>w.id===id),facts.events.filter(e=>e.task_id===id)];
  const batch=[],holes=[];
  for(const e of events){
    const task=tasks.get(e.id), state=latest.states[e.id], item=initial.entries.get(e.key);
    try{
      requireProof(equal(index.get(e.key),e) && task && state,"qa_changed");
      if(workerId(task) && state.state==="issued" && state.worker_id===workerId(task))continue;
      if(state.key!==e.key && index.get(state.key)?.id===e.id)continue;
      requireProof(item?.verified && equal(item.task,task) && equal(item.state,state),"qa_changed");
      const {seed,signature,doc,bytes}=qaInputs(auth,task,binding(auth,task,data.sessions));
      requireProof(signature===item.signature,"qa_changed");
      if(item.cross){
        const decision=reviewGraph(auth.file,task) ?? {cwd:seed.plan.cwd,depends_on:task.depends_on};
        requireProof(equal(item.edges,reservationParents(current,task,seed.plan,decision).map(t=>t.id)) &&
          item.cross.tasks.every(t=>equal(t,tasks.get(t.id))),"cross_changed");
      }else{
        requireProof(!reservationParents(current,task,seed.plan).length,"qa_changed");
        for(const id of item.parents){
          const parent=tasks.get(id);
          requireProof(parent && equal(parent,initial.tasks.get(id)) &&
            equal(proofRows(initial.data,workerId(parent)),proofRows(data,workerId(parent))),"dependency_unverified");
        }
      }
      requireProof(equal(revision(auth,current,task,seed,initial.proofs,item.cross),e),"qa_changed");
      if(task.admission_history!==undefined && renewalHistory(auth,current,task)
          .some(row=>row.event.key===e.key || row.receipt.brief_sha256===seed.brief_sha256))continue;
      if(bytes){
        try { verifyDocument(auth,task,seed,e,doc,bytes); continue; }
        catch { /* A stable rejected decision is not permission. */ }
      }
      requireProof(state.state!=="approved","qa_changed");
      batch.push(e);
    }catch{holes.push(e.key);}
  }
  check();
  return {batch,holes,finished:!holes.length && !current.tasks.some(t=>
    binding(auth,t,data.sessions) && ["pending","deferred"].includes(t.status))};
}

async function waitQA(auth,after,io) {
  const file=auth.file;
  const dir=privateDir(file+".qa");
  const lease=join(dir,auth.versionHash+".reader");
  const token=randomUUID();
  const cursor=key=>hash([auth.versionHash,key]);
  let current=after ?? cursor(null);
  queueGate(lease,()=>{
    if (present(lease)) {
      const old=deadLock(lease,io);
      renameSync(lease,join(dir,old.token+".retired"));
    }
    writeFileSync(lease,JSON.stringify({token,pid:process.pid}),{flag:"wx",mode:0o600});
  });
  let watcher,timer,changed,notify;
  const wake=()=>{ changed=true; notify?.(); };
  try {
    io.signal?.addEventListener("abort",wake);
    for (;;) {
      if (io.signal?.aborted || !present(lease) || read(lease).token!==token)
        return {ok:false,error:"qa_stopped",cursor:current};
      changed=false;
      checkPermission(auth);
      const queue=activeQueue(auth);
      const log=journal(auth);
      const index=qaIndex(log);
      let events;
      try { events=qaResume(auth,dir,cursor,current,log.events,index); }
      catch {return {ok:false,error:"invalid_cursor",cursor:current,replay:"from_start"};}
      const check=()=>{
        checkPermission(auth);
        requireProof(!io.signal?.aborted && equal(read(lease),{token,pid:process.pid}),"qa_stopped");
      };
      const {batch,holes,finished}=qaPage(auth,queue,log,events,io,check);
      if(batch.length){
        const next=holes.length ? qaBookmark(auth,dir,current,log.events,holes,check) : cursor(log.events.at(-1).key);
        check();
        return {ok:true,events:batch,cursor:next};
      }
      if(finished)return {ok:true,events:[],cursor:current,finished:true};
      if (!watcher) {
        watcher=watch(dir,wake);
        watcher.on("error",wake);
        continue;
      }
      if (!changed && !io.signal?.aborted) await new Promise(done=>{
        notify=done;
        timer=setTimeout(done,1500);
      });
      clearTimeout(timer);
    }
  } catch { return {ok:false,error:"qa_unavailable",cursor:current}; }
  finally {
    clearTimeout(timer);
    watcher?.close();
    io.signal?.removeEventListener("abort",wake);
    queueGate(lease,()=>{ if (present(lease) && read(lease).token===token) unlinkSync(lease); });
  }
}

function remember(task) {
  const {id,status,phase,worker_id,run,base_commit,result,error,worktree_path}=task;
  if (task.history===undefined) task.history=[];
  task.history.push({id,status,phase,worker_id,run:run ?? result?.run ?? task.run_count,base_commit,result,error,worktree_path});
}

function install(task,proof) {
  const {worker_id,run,acceptance,landed_head,landed_branch,landed_at,base_commit,event_id}=proof;
  const sameEvent=task.status==="landed" && task.result?.run===run && task.event_id===event_id &&
    task.landed_head===landed_head;
  if (sameEvent && equal(task.result.acceptance,acceptance) && task.landed_at===landed_at &&
      task.landed_branch===landed_branch && task.base_commit===base_commit) return false;
  if (!sameEvent) remember(task);
  Object.assign(task,{status:"landed",phase:"landed",worker_id,run,base_commit,landed_head,landed_branch,landed_at,event_id,
    result:{ok:true,workerId:worker_id,run,acceptance}});
  delete task.error;
  return true;
}

// A correction is never a publication or an AUTO registration. Its closed
// receipt supplies the execution scope, including edges absent from the queue.
function correction(auth,queue,task,data,io) {
  const pair=binding(auth,task,data.sessions);
  const parent=queue.tasks.find(t=>workerId(t)===task.followup_of);
  requireProof(pair?.task_ids?.includes(task.id) && parent && native(parent.cwd)!==native(task.cwd),
    "correction_unbound");
  const row=identity(auth,queue,parent,data);
  const seed=registered(auth,task,pair,true);
  const {plan}=seed;
  const bytes=readFileSync(canonical(approvalPath(auth,task.id)));
  const doc=parse(bytes);
  verifyDocument(auth,task,seed,{},doc,bytes);
  requireProof(doc.followup_of===row.id && doc.parent_run===row.run_count &&
    Number.isSafeInteger(doc.rework_seq) && doc.rework_seq>0 &&
    doc.execution_checkpoint===doc.base_ref && Array.isArray(doc.integration_depends_on) &&
    doc.session_id===pair.session_id && doc.policy_revision===pair.policy_revision &&
    equal(task.owned_paths,doc.owned_paths) && validId(doc.preflight_id) &&
    (!task.admission || task.admission.approval_sha256===digest(bytes)) &&
    !doc.refresh,"correction_mismatch");
  let workspaceSetup=null;
  const setup=plan.workspace.setup;
  requireProof(doc.workspace_setup===undefined || equal(doc.workspace_setup,setup),"correction_setup");
  if (setup!=null) {
    const path="frontend/node_modules";
    const source=join(canonical(parent.cwd,true),path);
    const link=setup.links?.[0];
    requireProof(Array.isArray(setup.links) && setup.links.length===1 &&
      Object.keys(setup).every(key=>["links","commands","submodules"].includes(key)) &&
      (setup.commands===undefined || equal(setup.commands,[])) &&
      (setup.submodules===undefined || setup.submodules===false) &&
      equal(link,{path,source:link?.source}) && native(link.source)===source &&
      !queueConflict({cwd:task.cwd,owned_paths:task.owned_paths},{cwd:task.cwd,owned_paths:[path]}) &&
      canonical(source,true)===source,"correction_setup");
    workspaceSetup={links:[{path,source}],commands:[],submodules:false};
  }
  const events=data.events.filter(e=>e.task_id===row.id && e.seq===doc.rework_seq);
  const event=events[0];
  requireProof(events.length===1 && event.actor==="lead" && event.event_type==="lead.rework" &&
    event.run_id==="run-"+row.id+"-"+row.run_count && parse(event.payload).run===row.run_count &&
    !data.events.some(e=>e.task_id===row.id && e.seq>event.seq &&
      ["lead.rework","lead.review_ok","lead.hold","lead.escalated"].includes(e.event_type)),"correction_event");
  const inputs=doc.inputs===undefined ? [] : doc.inputs;
  requireProof(Array.isArray(inputs) && inputs.every(input=>local(plan.cwd,input.path) &&
    digest(readFileSync(canonical(input.path)))===input.sha256),"correction_inputs");
  const ownedPaths=plan.owned_paths.map(path=>resolve(plan.cwd,path));
  // The context hashes cover every file, including files the worker will
  // write. Only the read-only remainder belongs in the signed read set.
  const reads=new Set();
  for (const {path} of [...plan.context.files,...inputs]) {
    const absolute=resolve(plan.cwd,path);
    requireProof(local(plan.cwd,absolute),"correction_inputs");
    if (!ownedPaths.some(owned=>relative(owned,absolute)==="" || local(owned,absolute)))
      reads.add(absolute);
  }
  const read_paths=doc.read_paths===undefined ? [...reads].map(path=>relative(plan.cwd,path)) : doc.read_paths;
  requireProof(Array.isArray(read_paths) && read_paths.length===reads.size &&
    read_paths.every(path=>typeof path==="string" && !path.split(/[\\/]/).includes("..")) &&
    equal(new Set(read_paths.map(path=>resolve(plan.cwd,path))),reads) &&
    [task.read_paths,plan.read_paths].every(value=>value===undefined || equal(value,read_paths)) &&
    ["lane","resources"].every(key=>equal(doc[key],task[key])),"correction_scope");
  const contract=buildRuntimeContract({projectRoot:plan.cwd,baseCommit:doc.base_ref,sandbox:plan.sandbox.mode,
    ownedPaths,allowedCommands:plan.sandbox.allowed_commands,
    networkAccess:false,writableRoots:plan.sandbox.writable_roots,context:plan.context.files,
    contracts:plan.context.contracts,workspaceKind:plan.workspace.kind,workspaceSetup,
    workspaceManifestSha256:null,runner:plan.runner});
  const reply=io.cli("get_worker",{task_id:doc.preflight_id,include:["status","preflight"]});
  const {status,preflight}=reply;
  requireProof(!reply.error && reply.task_id===doc.preflight_id && status?.id===doc.preflight_id &&
    status.worker===plan.runner && status.model===plan.model && status.reasoning_effort===plan.reasoning_effort &&
    native(status.project_root)===native(plan.cwd) && status.base_commit===doc.base_ref &&
    status.status==="completed" && status.run_count===1 && preflight?.task_id===doc.preflight_id &&
    preflight.terminal===true && preflight.status==="passed" && !preflight.error &&
    equal(preflight.failed_commands,[]) && preflight.probes?.length &&
    preflight.probes.every(p=>p.executed===true && p.passed===true && p.exit_code===0 && !p.error &&
      p.status==="completed" && plan.sandbox.allowed_commands.includes(p.command)) &&
    runtimeContractHash(preflight.contract)===preflight.contract_hash &&
    runtimeContractHash(contract)===preflight.contract_hash,"correction_preflight");
  const extra={read_paths,inputs,base_ref:doc.base_ref,execution_checkpoint:doc.execution_checkpoint,
    package_hash:seed.brief_sha256,preflight_id:doc.preflight_id,integration_depends_on:doc.integration_depends_on};
  for (const [key,value] of Object.entries(extra))
    requireProof([task,plan].every(source=>!Object.hasOwn(source,key) || equal(source[key],value)),"correction_inline");
  if (workspaceSetup) extra.read_paths=[...new Set([...read_paths,workspaceSetup.links[0].path])];
  return {verified:true,fresh:true,worker_id:row.id,run:row.run_count,event_id:event.id,seq:event.seq,
    approval_sha256:digest(bytes),child:{...task,...extra}};
}

// OWNER/1. The operator provisions Q.wake/owner-v1/authority.json
// {key: Ed25519 SPKI DER base64} before starting the owner. The directory
// is private to the operator/dispatchers (inherited private ACL on Windows).
// The issuer authenticates the launched process, NOT a key read from an
// inbox. --handoff-owner OLD_PID Q.wake/owner-v1/request.json first reports
// {pid,recipient} on its private launch channel. Pin that fresh public key
// and the independently audited release map below. Atomically publish:
// {body:{version:1,queue,epoch,versionHash,owner,lease,sender,pid,recipient,
//        release,nonce,expires},signature}. lease = SHA256(raw lock), sender
// from owner.v1 in its refill inbox; nonce = 32 random bytes, lowercase hex;
// expires = Unix ms within 120s. Sign UTF8 JSON.stringify(["owner/1",
// "request",body]) in field order as written, signature = standard base64.
// All subsequent signatures chain to those exact bytes. Only .ack, not
// .ready or the reservation, confirms acquisition of the next generation.
const modules=[
  "queue-owner.mjs","queue-state.mjs","queue-wake.mjs","queue-refill.mjs","supervisor-autoreview.mjs",
  "queue-registration.mjs","queue-approval-delivery.mjs","queue-cross.mjs","queue-slots.mjs","deferred-auto.mjs","deferred-admission.mjs","deferred-reprobe.mjs","brief-tools.mjs",
  "routing.mjs","standalone-codex-env.mjs","structured-review.mjs","acceptance-routing.mjs","landing-rebase.mjs",
  "model-policy.json","queue-integration.js","queue-rework-flow.js"
].map(name=>"examples/rolling-queue/"+name).concat([
  "infra/paths.js","app/studio-wave.js","app/rework-base.js","app/review-output.js",
  "app/model-policy.js","domain/worker-preflight.js","domain/status.js","domain/command-outcome.js",
  "runners/codex/standalone-env.js"
].map(name=>"src/"+name));
const sourceURL=name=>name==="examples/rolling-queue/model-policy.json"
  ? pathToFileURL(join(supervisorRoot,"model-policy.json")) : new URL("../../"+name,import.meta.url);
export function ownerRelease() {
  return Object.fromEntries(modules.map(name=>[name,digest(readFileSync(canonical(fileURLToPath(sourceURL(name)))))]));
}

// Reading disk at request time alone would attest an upgrade to an already
// cached module. Inspect only this isolate's fixed entry graph, never open
// a debugger port or evaluate code supplied by a request.
async function loadedRelease() {
  const session=new Session();
  const scripts=new Map();
  const release=ownerRelease();
  session.connect();
  try {
    session.on("Debugger.scriptParsed",({params:{url,scriptId}})=>{
      if (url.startsWith("file:")) scripts.set(url,scripts.has(url) ? null : scriptId);
    });
    await session.post("Debugger.enable");
    for (const name of modules) {
      const url=sourceURL(name);
      if (name.endsWith(".json")) {
        requireProof(equal(policy,read(fileURLToPath(url))),"release_unverified");
      } else {
        const scriptId=scripts.get(url.href);
        requireProof(scriptId,"release_unverified");
        const {scriptSource}=await session.post("Debugger.getScriptSource",{scriptId});
        requireProof(digest(scriptSource)===release[name],"release_unverified");
      }
    }
    return release;
  } finally { session.disconnect(); }
}

const transferDir=file=>join(file+".wake","owner-v1");
const reservation=file=>file+".dispatcher.transfer";
const exactFields=(data,keys)=>data && equal(Object.keys(data).sort(),keys.split(" ").sort());
const publicKey=key=>key.export({type:"spki",format:"der"}).toString("base64");
const message=(kind,body)=>Buffer.from(JSON.stringify(["owner/1",kind,body]));
const envelope=(kind,body,key)=>({body,signature:sign(null,message(kind,body),key).toString("base64")});

function authenticated(kind,doc,key,fields) {
  requireProof(exactFields(doc,"body signature") && exactFields(doc.body,fields) &&
    typeof key==="string" && typeof doc.signature==="string","invalid_handoff");
  const signer=createPublicKey({key:Buffer.from(key,"base64"),type:"spki",format:"der"});
  const signature=Buffer.from(doc.signature,"base64");
  requireProof(signer.asymmetricKeyType==="ed25519" && publicKey(signer)===key &&
    signature.toString("base64")===doc.signature && verify(null,message(kind,doc.body),signer,signature),
    "invalid_handoff");
  return doc.body;
}

function protectedFile(path,directory=false) {
  const stat=lstatSync(canonical(path,directory));
  requireProof((directory || stat.size<=16384) && (process.platform==="win32" ||
    stat.uid===process.getuid() && !(stat.mode & 0o077)),"invalid_handoff");
  return path;
}

function authority(file) {
  const dir=protectedFile(transferDir(file),true);
  const doc=read(protectedFile(join(dir,"authority.json")));
  requireProof(exactFields(doc,"key") && typeof doc.key==="string","invalid_handoff");
  return doc.key;
}

function grant(auth,key,recovering=false) {
  const path=protectedFile(join(transferDir(auth.file),"request.json"));
  const bytes=readFileSync(path);
  const body=authenticated("request",parse(bytes),key,
    "version queue epoch versionHash owner lease sender pid recipient release nonce expires");
  const {queue,epoch,versionHash,owner,lease,pid,nonce,expires}=body;
  requireProof(body.version===1 && queue===auth.file && epoch===auth.epoch && versionHash===auth.versionHash &&
    Number.isSafeInteger(owner) && owner>0 && Number.isSafeInteger(pid) && pid>0 && owner!==pid &&
    hex(lease) && hex(nonce) && Number.isSafeInteger(expires) &&
    (recovering || expires>Date.now() && expires<=Date.now()+120000),"invalid_handoff");
  return {...body,request:digest(bytes)};
}

function privateWrite(path,value) {
  writeFileSync(path,JSON.stringify(value),{flag:"wx",mode:0o600,flush:true});
}

function liveSessions(auth,io,queue=activeQueue(auth)) {
  const ids=queue.tasks.map(workerId).filter(Boolean);
  const data=facts(auth,ids,io,true);
  for (const pair of auth.bindings) {
    const rows=data.sessions.filter(row=>row.id===pair.session_id);
    requireProof(rows.length===1 && rows[0].approval_state==="approved" &&
      rows[0].policy_revision===pair.policy_revision,"session_unavailable");
  }
  requireProof(queue.tasks.some(task=>binding(auth,task,data.sessions)),"session_unavailable");
  checkPermission(auth);
  return data;
}

function checkBoundary(auth,io) {
  const queue=activeQueue(auth);
  requireProof(!queue.auto_bases?.length && !probeRecords(queue).some(row=>row.state==="claimed") &&
    !queue.tasks.some(t=>t.status==="issuing" || t.issuance_unknown || t.result?.issuance_unknown ||
      t.status==="pending" && executionEvidence(t)),"issuance_held");
  checkAttempts(auth,io,queue,liveSessions(auth,io,queue));
}

// A completed historical host verdict is evidence of termination only.
// Do not clear the CLI stale bit, accept the work or release its paths.
export function staleTerminal(task,row,result) {
  const a=result.acceptance,b=result.base_behind;
  if (a?.stale!==true || row.status!=="completed" || row.claimed ||
      row.claim_count!==0 || row.acceptance_event_count!==1 || row.landed_at || row.landed_head ||
      task.status!=="running" || task.run!==row.run_count || task.base_commit!==row.base_commit ||
      result.base_commit!==row.base_commit || result.exit_code!==0 ||
      !Number.isSafeInteger(b?.behind) || b.behind<=0 || b.contains_base!==true ||
      runtimeAttempt(task,row)!=="passed") return;
  const sql=verdict(task,row);
  requireProof(a.configured===true && a.status==="passed" && a.passed===true &&
    a.run===row.run_count && equal(a.commands,sql.commands) && equal(a.checks,sql.checks),
    "attempt_unverified");
  return {ok:false,workerId:row.id,run:row.run_count,acceptance:a,blocked:true,
    error:"acceptance_stale_base"};
}

function verifyRuntime(task,row,result) {
  const attempt=runtimeAttempt(task,row);
  const {acceptance}=result;
  const run=row.run_count;
  const parked=inDetachedAcceptance({...row,acceptance},run);
  requireProof(attempt && attempt===(row.status==="running" ? "coding" : parked ? "testing" : acceptance?.status) &&
    (acceptance?.run==null || acceptance.run===run) && !acceptance?.stale &&
    equal(acceptance?.commands,task.acceptance?.commands ?? task.result?.acceptance?.commands) &&
    (result.base_commit===undefined || result.base_commit===row.base_commit) &&
    (result.exit_code===undefined || result.exit_code===row.exit_code) &&
    (attempt!=="testing" || acceptance.configured===true &&
      (acceptance.supervisor_pid===undefined || acceptance.supervisor_pid===row.run_host_pid)) &&
    (attempt!=="failed" || acceptance.passed===false),"attempt_unverified");
  if (attempt==="passed") verdict(task,row,acceptance);
}

function checkAttempts(auth,io,queue,data,recovering=false) {
  const excluded=queue.tasks.filter(t=>!binding(auth,t,data.sessions)).map(t=>t.id);
  for (const task of queue.tasks) {
    const id=workerId(task);
    const sql=data.workers.find(row=>row.id===id);
    if (task.status!=="running" && !sql?.claimed && !["running","queued","starting"].includes(sql?.status) &&
        !(sql?.run_count>(task.run ?? task.result?.run ?? task.run_count))) continue;
    if (auth.independentFlow && !auth.restricted.has(task.id.toLowerCase()) &&
        externalAttempt(queue,task,{...data,excluded,session_id:auth.primary_session_id,
          linked_session_id:auth.linked_session_id,sessions:data.sessions.concat(data.observedSessions ?? [])})) continue;
    const row=identity(auth,queue,task,data);
    // A lost worker remains a recovery hold, not an active runtime.
    if (recovering && row.status==="lost" && !row.claimed) continue;
    const result=response(row,io);
    const previous=task.run ?? task.result?.run ?? task.run_count;
    requireProof((previous===row.run_count || previous+1===row.run_count) &&
      [0,1,true,false].includes(row.claimed) && (row.claimed || row.claim_owner_pid==null) &&
      (!task.worktree_path || native(result.worktree_path)===native(task.worktree_path)),"attempt_unverified");
    if (recovering && !auth.independentFlow && staleTerminal(task,row,result)) continue;
    if (!row.claimed && row.status!=="queued") verifyRuntime(task,row,result);
  }
}

async function waitTransition(until,signal,inspect) {
  while (!signal?.aborted && Date.now()<until) {
    const result=inspect();
    if (result) return result;
    await delay(40);
  }
  requireProof(false,"handoff_unconfirmed");
}

function exchange(auth,request) {
  const {file}=auth;
  const prefix=join(transferDir(file),request.nonce);
  const offer=prefix+".offer",challenge=prefix+".challenge",ready=prefix+".ready";
  const commit=reservation(file),ack=prefix+".ack";
  function proof(phase,recovering=false) {
    const offered=read(protectedFile(offer));
    const {next,request:address}=authenticated("offer",offered,request.recipient,"request next");
    requireProof(address===request.request && hex(next) && !present(ack),"invalid_handoff");
    if (phase==="offer") return hash(offered);
    const issued=read(protectedFile(challenge));
    const {offer:ref,snapshot,random,until}=authenticated("challenge",issued,request.sender,"offer snapshot random until");
    requireProof(ref===hash(offered) && hex(snapshot) && hex(random) && Number.isSafeInteger(until) &&
      until<=request.expires && (recovering || until>Date.now() && until<=Date.now()+30000) &&
      snapshot===digest(readFileSync(canonical(file))),"invalid_handoff");
    if (phase==="challenge") return {challenge:hash(issued),until};
    const prepared=read(protectedFile(ready));
    requireProof(authenticated("ready",prepared,request.recipient,"challenge").challenge===hash(issued),
      "invalid_handoff");
    if (phase==="ready") return hash(prepared);
    const reserved=read(protectedFile(commit));
    requireProof(authenticated("commit",reserved,request.sender,"ready").ready===hash(prepared),"invalid_handoff");
    return {commit:hash(reserved),next};
  }
  return {offer,challenge,ready,commit,ack,proof};
}

const baseUUID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function original(auth,request,cap,io) {
  const {file}=auth;
  const lock=file+".dispatcher.lock";
  const bytes=readFileSync(canonical(lock));
  const old=parse(bytes);
  requireProof(exactFields(old,"pid token") && old.pid===request.owner && digest(bytes)===request.lease &&
    typeof old.token==="string" && /^[a-f0-9-]{36}$/.test(old.token) &&
    (io.absent ?? absent)(old.pid)===false && (io.absent ?? absent)(request.pid)===false,
    "dispatcher_changed");
  const inbox=canonical(file+".refill-"+old.token,true);
  requireProof(!present(file+".starting") && !present(reservation(file)) &&
    equal(read(protectedFile(join(inbox,"owner.v1"))),cap) && cap.lease===request.lease &&
    cap.sender===request.sender,"invalid_handoff");
  // A timed-out caller can leave several snapshots of the same lease.
  // Only a terminal release closes the earlier holds; age alone proves nothing.
  const leases=new Map();
  for (const name of readdirSync(inbox)) {
    if (!/\.base\.(ready|tmp|waiting|reply)$/i.test(name)) continue;
    requireProof(name.endsWith(".base.reply") && baseUUID.test(name.slice(0,-".base.reply".length)),"invalid_handoff");
    const path=canonical(join(inbox,name));
    const stat=lstatSync(path,{bigint:true});
    requireProof(stat.size<=16384n,"invalid_handoff");
    const reply=read(path);
    requireProof(exactFields(reply,"cwd lease head phase active awaiting"),"invalid_handoff");
    const {cwd,lease,head,phase,active,awaiting}=reply;
    requireProof(typeof lease==="string" && baseUUID.test(lease) &&
      auth.bindings.some(pair=>native(pair.cwd)===cwd) &&
      ["draining","held","released"].includes(phase) &&
      (sha(head) || phase==="draining" && head===null) &&
      [active,awaiting].every(ids=>Array.isArray(ids) && ids.every(validId) && new Set(ids).size===ids.length) &&
      (phase==="draining" || active.length===0),"invalid_handoff");
    const group=leases.get(lease) ?? {cwd,latest:stat.mtimeNs};
    requireProof(group.cwd===cwd,"invalid_handoff");
    if (stat.mtimeNs>group.latest) group.latest=stat.mtimeNs;
    if (phase==="released") {
      requireProof(group.released===undefined,"invalid_handoff");
      group.released=stat.mtimeNs;
    }
    leases.set(lease,group);
  }
  if (leases.size) {
    const {auto_bases,tasks}=activeQueue(auth);
    requireProof(auto_bases===undefined || equal(auto_bases,[]),"invalid_handoff");
    for (const {cwd,latest,released} of leases.values())
      requireProof(released===latest && tasks.some(task=>native(task.cwd)===cwd),"invalid_handoff");
  }
  return join(inbox,"owner.request");
}

function confirmGrant(auth,key,request,io) {
  checkPermission(auth);
  requireProof(!io.signal?.aborted && authority(auth.file)===key && equal(grant(auth,key),request) &&
    !present(auth.file+".starting"),"invalid_handoff");
}

function advertise(auth,io,owner) {
  const {file}=auth;
  const lock=file+".dispatcher.lock";
  const inbox=canonical(file+".refill-"+read(lock).token,true);
  const capability=join(inbox,"owner.v1");
  const marker=join(inbox,"owner.request");
  const key=present(transferDir(file)) ? authority(file) : null;
  const pair=generateKeyPairSync("ed25519");
  const cap={version:1,lease:digest(readFileSync(canonical(lock))),sender:publicKey(pair.publicKey),authority:hash(key)};
  queueGate(file,()=>{
    owner.check();
    privateWrite(capability,cap);
  });
  let committed;
  function requested() { return present(marker); }
  async function transfer(drain) {
    let nonce;
    try {
      owner.check();
      nonce=queueGate(file,()=>read(protectedFile(marker)));
      const request=grant(auth,key);
      requireProof(hex(nonce) && nonce===request.nonce && request.owner===process.pid &&
        equal(ownerRelease(),request.release),"invalid_handoff");
      const channel=exchange(auth,request);
      function confirm() {
        owner.check();
        confirmGrant(auth,key,request,io);
        requireProof(original(auth,request,cap,io)===marker && read(protectedFile(marker))===nonce,
          "invalid_handoff");
        return channel.proof("offer");
      }
      const offer=confirm();
      await drain();
      checkBoundary(auth,io);
      const until=Math.min(request.expires,Date.now()+30000);
      const challenge=envelope("challenge",{offer,snapshot:digest(owner.contents),random:hash(randomUUID()),until},pair.privateKey);
      queueGate(file,()=>{
        requireProof(confirm()===offer,"invalid_handoff");
        privateWrite(channel.challenge,challenge);
      });
      await waitTransition(until,io.signal,()=>{
        requireProof(requested() && read(protectedFile(marker))===nonce &&
          (io.absent ?? absent)(request.pid)===false,"handoff_unconfirmed");
        return present(channel.ready);
      });
      checkBoundary(auth,io);
      requireProof(equal(ownerRelease(),request.release),"release_unverified");
      queueGate(file,()=>{
        requireProof(confirm()===offer && equal(read(channel.challenge),challenge),"invalid_handoff");
        const commit=envelope("commit",{ready:channel.proof("ready")},pair.privateKey);
        privateWrite(channel.commit,commit);
        committed={channel,request,commit};
      });
      return true;
    } catch (error) {
      if (committed || owner.faults.primary) throw error;
      owner.check();
      queueGate(file,()=>{
        owner.check();
        if (requested() && (nonce===undefined || equal(read(marker),nonce))) unlinkSync(marker);
      });
      return false;
    }
  }
  return {
    requested,transfer,
    get committed() { return !!committed; },
    close() {
      queueGate(file,()=>{
        if (present(capability) && equal(read(capability),cap)) unlinkSync(capability);
        if (requested()) unlinkSync(marker);
      });
    },
    beforeRelease(verify) {
      if (!committed) return;
      verify("release");
      requireProof(equal(read(committed.channel.commit),committed.commit),"invalid_handoff");
    },
    async receipt() {
      const {channel,request,commit}=committed;
      const ack=await waitTransition(request.expires,io.signal,()=>present(channel.ack) && queueGate(file,()=>
        read(protectedFile(channel.ack))));
      requireProof(authenticated("ack",ack,request.recipient,"commit").commit===hash(commit),"handoff_unconfirmed");
      return {ok:true,handoff:"accepted",pid:request.pid};
    }
  };
}

async function prepareSuccessor(auth,pid,path,io) {
  const {file}=auth;
  const lock=file+".dispatcher.lock";
  requireProof(/^[1-9]\d*$/.test(pid) && Number.isSafeInteger(Number(pid)),"invalid_arguments");
  const old=read(lock);
  requireProof(exactFields(old,"pid token") && old.pid===Number(pid) &&
    typeof old.token==="string" && /^[a-f0-9-]{36}$/.test(old.token),"dispatcher_changed");
  const capability=join(file+".refill-"+old.token,"owner.v1");
  requireProof(present(capability),"unsupported");
  const cap=read(protectedFile(capability));
  requireProof(cap.version===1,"unsupported");
  requireProof(exactFields(cap,"version lease sender authority") && process.pid!==old.pid &&
    path===join(transferDir(file),"request.json") && cap.lease===digest(readFileSync(lock)) &&
    (io.absent ?? absent)(old.pid)===false,"invalid_handoff");
  const key=authority(file);
  requireProof(cap.authority===hash(key),"invalid_handoff");
  const release=await loadedRelease();
  const pair=generateKeyPairSync("ed25519");
  const recipient=publicKey(pair.publicKey);
  io.announce?.({pid:process.pid,recipient});
  await waitTransition(Date.now()+120000,io.signal,()=>present(path));
  const request=grant(auth,key);
  requireProof(request.pid===process.pid && request.recipient===recipient && request.owner===old.pid &&
    equal(release,request.release),"invalid_handoff");
  const channel=exchange(auth,request);
  const nextToken=randomUUID();
  const next=hash({pid:process.pid,token:nextToken});
  const offer=envelope("offer",{request:request.request,next},pair.privateKey);
  const confirm=()=>confirmGrant(auth,key,request,io);
  liveSessions(auth,io);
  const marker=queueGate(file,()=>{
    confirm();
    const marker=original(auth,request,cap,io);
    requireProof(!present(marker) && !present(channel.offer),"invalid_handoff");
    privateWrite(channel.offer,offer);
    privateWrite(marker,request.nonce);
    return marker;
  });
  let accepted=false;
  function cancel() {
    queueGate(file,()=>{
      if (!present(channel.commit) && present(marker) && read(protectedFile(marker))===request.nonce)
        unlinkSync(marker);
    });
  }
  try {
    await waitTransition(request.expires,io.signal,()=>{
      requireProof(present(marker) && (io.absent ?? absent)(old.pid)===false,"handoff_unconfirmed");
      return present(channel.challenge);
    });
    const {challenge,until}=queueGate(file,()=>channel.proof("challenge"));
    checkBoundary(auth,io);
    requireProof(equal(ownerRelease(),release),"release_unverified");
    queueGate(file,()=>{
      confirm();
      requireProof(original(auth,request,cap,io)===marker && read(protectedFile(marker))===request.nonce &&
        channel.proof("challenge").challenge===challenge,"invalid_handoff");
      privateWrite(channel.ready,envelope("ready",{challenge},pair.privateKey));
    });
    await waitTransition(until,io.signal,()=>{
      if (present(channel.commit)) return !present(lock);
      requireProof(present(marker) && (io.absent ?? absent)(old.pid)===false,"handoff_unconfirmed");
      return false;
    });
    function committed() {
      confirm();
      const proof=channel.proof("commit");
      requireProof(proof.next===next && equal(read(channel.offer),offer) &&
        channel.proof("challenge").challenge===challenge,"invalid_handoff");
      return proof.commit;
    }
    function inspect() {
      checkBoundary(auth,io);
      requireProof(equal(ownerRelease(),release),"release_unverified");
    }
    return {
      nextToken,
      get accepted() { return accepted; },
      acquire() {
        inspect();
        return ()=>{
          committed();
          requireProof(!present(lock),"dispatcher_lock_exists");
        };
      },
      acquired(owner) {
        inspect();
        queueGate(file,()=>{
          owner.check();
          const commit=committed();
          requireProof(digest(readFileSync(canonical(lock)))===next,"dispatcher_changed");
          privateWrite(channel.ack,envelope("ack",{commit},pair.privateKey));
          accepted=true;
          unlinkSync(channel.commit);
        });
        io.announce?.({handoff:"accepted",pid:process.pid});
      }
    };
  } catch (error) {
    cancel();
    throw error;
  }
}

export function transport(auth,ticket,io,successor) {
  const {file}=auth;
  const independent=auth.independentFlow===true;
  const claim=file+".starting";
  let owner,queue,events=[],allowed=new Set(),sessions=[],seats=0,endpoint;
  const held=new Set(),occupied=new Set(),proofs=new Map(),observing=new Map();
  const unknownScopes=[];
  let coders=new Map();
  const inherited=new Set();
  let confirmedParents=new Map();
  const checked=new Map(),deltas=new Map();
  let admission,checkReservations;
  const call=io.cli;
  const check=()=>checkPermission(auth);
  const bound=task=>binding(auth,task,sessions);
  const admissionGit=io.git ?? git;
  const activity=io.lookupBaseActivity ?? lookupBaseActivity;
  const livePid=pid=>Number.isSafeInteger(pid) && pid>0 && (io.absent ?? absent)(pid)===false;
  const runningHost=(sql,result)=>sql.pid===result.statusPid && livePid(sql.pid) &&
    livePid(sql.run_host_pid) && (result.statusHost===undefined || result.statusHost===sql.run_host_pid) &&
    (result.pid===undefined || result.pid===sql.pid);
  let selectPortfolio,verifyPortfolio,integrationView;
  let waitingOutside=false;
  const journalRows=new Map();
  const scheduler=journalScheduler(auth,io);
  const special=new Set(),graphs=new Map();
  function validate(record) {
    const proof=record.kind==="land" ? {record:landEvent(auth,record.worker_id,io)} :
      approvalEvent(auth,record.id,record.sha256,io);
    requireProof(equal(record,{...proof.record,versionHash:auth.versionHash}),"invalid_handoff");
    return proof.confirm;
  }
  let destination;
  function faultDestination() {
    const dir=canonical(file+".wake",true);
    const path=join(dir,"owner.fault");
    const {dev,ino}=lstatSync(dir,{bigint:true});
    if (!present(path)) return {dir,path,dev,ino};
    const stat=lstatSync(canonical(path),{bigint:true});
    requireProof(stat.size<=16384n,"unsafe_fault");
    const prior=read(path);
    requireProof(Array.isArray(prior.history) && prior.history.length<=7 &&
      prior.checksum===hash([auth.versionHash,prior.fault,prior.history]),"unsafe_fault");
    return {dir,path,dev,ino,previous:stat.ino,prior};
  }
  function recordFault(fault,verify) {
    if (!destination) return;
    let tmp;
    try {
      verify();
      if (!equal(destination,faultDestination())) return;
      const {dir,path,prior}=destination;
      if (equal(prior?.fault,fault)) return;
      const history=prior ? [prior.fault,...prior.history].slice(0,7) : [];
      const bytes=JSON.stringify({fault,history,checksum:hash([auth.versionHash,fault,history])});
      const staging=join(dir,randomUUID()+".tmp");
      writeFileSync(staging,bytes,{flag:"wx",mode:0o600});
      tmp=staging;
      verify();
      if (!equal(destination,faultDestination()) || readFileSync(canonical(tmp),"utf8")!==bytes) return;
      if (prior) {
        renameSync(tmp,path);
        tmp=undefined;
      } else linkSync(tmp,path);
    } catch { return false; }
    finally {
      if (tmp) {
        try {
          const stat=lstatSync(canonical(destination.dir,true),{bigint:true});
          if (stat.dev===destination.dev && stat.ino===destination.ino) unlinkSync(tmp);
        } catch { /* Best effort only; never retry or signal a wakeup. */ }
      }
    }
  }
  let recovering;
  function handoff() {
    check();
    if (ticket) {
      const current=read(claim);
      if (recovering || current.recovery!==undefined) {
        const {recovery,key}=current;
        requireProof(validId(recovery?.id) && hex(recovery.proof) && hex(recovery.lock) &&
          equal(current,{ticket,key,versionHash:auth.versionHash,pid:process.pid,recovery}) &&
          (!recovering || equal(current,recovering)),"invalid_handoff");
        const lock=file+".dispatcher.lock";
        if (!owner) requireProof(recovery.lock===hash(present(lock) ? deadLock(lock,io) : null),"dispatcher_changed");
        const verified=recoveryProof(auth,recovery.id,io);
        requireProof(hash(verified.event)===key &&
          equal(recovery,{id:verified.event.id,proof:verified.proof,lock:recovery.lock}),"invalid_handoff");
        recovering=current;
        return ()=>{
          verified.confirm();
          requireProof(equal(current,read(claim)),"invalid_handoff");
          if (!owner) requireProof(recovery.lock===hash(present(lock) ? deadLock(lock,io) : null),"dispatcher_changed");
        };
      }
      const event=pendingEvents(auth).find(e=>e.key===current.key);
      requireProof(current.ticket===ticket && current.versionHash===auth.versionHash && event,"invalid_handoff");
      const confirm=validate(event.record);
      return ()=>{
        check();
        requireProof(equal(current,read(claim)) && equal(event.record,read(event.path)),"invalid_handoff");
        confirm?.();
      };
    } else requireProof(!present(claim),"dispatcher_starting");
    return ()=>{
      check();
      requireProof(!present(claim),"dispatcher_starting");
    };
  }
  function acquire(lock) {
    if (successor) return successor.acquire();
    const confirm=handoff();
    const initial=activeQueue(auth);
    const data=facts(auth,[],io);
    requireProof(initial.tasks.some(t=>binding(auth,t,data.sessions)),"session_unavailable");
    const pending=reservation(file);
    if (!present(lock) && !present(pending)) return confirm;
    const old=present(lock) ? deadLock(lock,io) : null;
    function abandoned() {
      requireProof(!ticket && !present(claim),"dispatcher_starting");
      const request=grant(auth,authority(file),true);
      const proof=exchange(auth,request).proof("commit",true);
      requireProof((io.absent ?? absent)(request.pid)===true &&
        (!old || digest(readFileSync(canonical(lock)))===(old.pid===request.owner ? request.lease : proof.next)),
        "recovery_unverified");
      return {request,proof};
    }
    const orphan=present(pending) ? abandoned() : null;
    if (orphan) checkBoundary(auth,io);
    const ids=initial.tasks.map(workerId).filter(Boolean);
    if (recovering) for (const probe of probeRecords(initial)) {
      if (probe.state==="probing") ids.push(probe.probe_id);
    }
    const inspection=recovering && !io.snapshot ? {...io,snapshot:publicationSnapshot} : io;
    const rows=facts(auth,ids,inspection,true);
    const copy=recovering && structuredClone(rows);
    checkAttempts(auth,io,initial,rows,true);
    const retired=new Set([old?.pid,orphan?.request.pid,orphan?.request.owner].filter(Boolean));
    requireProof(rows.workers.every(row=>!retired.has(row.owner_pid) && !retired.has(row.claim_owner_pid) &&
      [0,1,true,false].includes(row.claimed)) && equal(initial,activeQueue(auth)) &&
      initial.tasks.every(task=>{
        if (task.status!=="running") return true;
        const matches=rows.workers.filter(row=>row.id===workerId(task));
        const previous=task.run ?? task.result?.run ?? task.run_count;
        return matches.length===1 && Number.isSafeInteger(previous) && previous>0 &&
          [previous,previous+1].includes(matches[0].run_count);
      }),"recovery_unverified");
    return ()=>{
      confirm();
      if (recovering) requireProof(equal(copy,structuredClone(facts(auth,ids,inspection,true))),"recovery_unverified");
      requireProof(equal(initial,activeQueue(auth)) && (orphan ? equal(abandoned(),orphan) : !present(pending)) &&
        (old ? equal(old,deadLock(lock,io)) && equal(old,read(lock)) : !present(lock)),"dispatcher_changed");
      const dir=privateDir(file+".wake");
      if (old) renameSync(lock,join(dir,randomUUID()+".retired"));
      if (orphan) renameSync(pending,join(dir,randomUUID()+".retired"));
    };
  }
  function acquired(handle) {
    owner=handle;
    coders.clear();
    deltas.clear();
    confirmedParents.clear();
    owner.registeredOnly=true;
    owner.witnessed=task=>present(witness(auth,task.id,task.admission_history?.length ?? 0)+".admitted");
    owner.admitted=checked=>admissionWitness(auth,owner,queue,checked);
    owner.revoked=(task,revoked)=>revokeWitness(auth,owner,task,revoked,io);
    owner.probeReceived=(task,record)=>{
      if (task.admission_history===undefined) return;
      owner.check();
      writeOnce(witness(auth,task.id,task.admission_history.length)+".receipt",record);
    };
    owner.check();
    for (const task of parse(owner.contents).tasks)
      if (task.status==="running" && workerId(task)) inherited.add(workerId(task));
    handoff()();
    if (ticket) clearStart(file,ticket);
    registerOnAcquire(auth,owner,io);
    owner.check();
    successor?.acquired(owner);
    try {
      privateDir(file+".wake");
      destination=faultDestination();
    } catch { destination=undefined; }
  }
  function released() {
    for (const {record} of pendingEvents(auth)) {
      try {
        const confirm=validate(record);
        const send=()=>signal(auth,record,io);
        if (confirm ? withQueueCommitCheck(file,confirm,send) : send()) break;
      } catch { continue; }
    }
  }
  function processed() {
    owner.check();
    for (const proof of proofs.values()) {
      if (!independent || confirmedParents.has(proof.id)) consumeLanding(auth,proof,owner);
    }
    for (const {path,record} of events) {
      if (record.kind!=="approval") continue;
      const matched=allowed.has(record.id) || queue.tasks.some(t=>t.id===record.id && t.admission?.approval_sha256===record.sha256);
      if (matched) queueGate(file,()=>{
        owner.check();
        if (present(path) && equal(read(path),record)) renameSync(path,path.replace(/\.pending$/,".consumed"));
      });
    }
    events=[];
  }

  function codingStamp(task,row,active,events,project) {
    if (task.status!=="running" || task.phase!=="coding" || task.worker_id!==row.id ||
        task.run!==row.run_count || task.base_commit!==row.base_commit || task.result || task.error ||
        row.status!=="running" || row.exit_code!==null || row.acceptance_results!==null ||
        row.acceptance_event_count!==0 || row.attention_reason || row.owner_pid!=null ||
        row.landed_head!=null || row.landed_at!=null || row.landed_branch!=null ||
        (row.followup_of ?? undefined)!==task.followup_of || task.followup_of!==undefined ||
        sessions.filter(s=>s.id===row.session_id).length!==1 ||
        !Object.hasOwn(row,"claim_stamp") || !row.runtime || !row.current_run) return;
    if (row.claimed) {
      const run=row.current_run;
      if (row.claimed!==1 || row.claim_count!==1 || !hex(row.claim_stamp) ||
          !Number.isSafeInteger(row.claim_owner_pid) || row.claim_owner_pid<=0 ||
          !row.started_at || !run.started_at || run.branch!=="worker/"+row.id ||
          row.runtime.branch!==run.branch || !row.phase || !task.owned_paths?.length ||
          !equal(parse(row.acceptance),task.acceptance?.commands) ||
          (io.absent ?? absent)(row.claim_owner_pid)!==false) return;
    } else if (row.claim_count!==0 || row.claim_stamp!==null || runtimeAttempt(task,row)!=="coding") return;
    return hash([auth.file,auth.versionHash,task,row,events,!!active,project?.head,project?.branch]);
  }

  function inspect(task,row,active,result) {
    const run=row.run_count,id=row.id;
    const previous=task.run ?? task.result?.run ?? task.run_count;
    requireProof(!task.worktree_path || native(result.worktree_path)===native(task.worktree_path),"worktree_mismatch");
    requireProof(previous && (run===previous || run===previous+1) &&
      (!active || run===previous) && !row.landed_at && !row.landed_head,"attempt_unverified");
    const acceptance=result.acceptance;
    const parked=inDetachedAcceptance({...row,acceptance},run);
    const coding=["running","queued","starting"].includes(row.status);
    requireProof(coding || !row.claimed,"worker_claimed");
    const stale=!independent && staleTerminal(task,row,result);
    if (stale) {
      if (active) active.resolve(stale);
      else Object.assign(task,{status:"blocked",phase:"blocked",result:stale});
      return;
    }
    if (inherited.has(id) && !row.claimed && row.status!=="queued") verifyRuntime(task,row,result);
    if (!independent && run!==previous && !coding)
      requireProof(Object.hasOwn(row,"current_run") && row.acceptance_event_count!==undefined,"attempt_unverified");
    if (independent || row.acceptance_event_count!==undefined) {
      requireProof(!(row.acceptance_event_count>1) && !(row.claim_count>1) &&
        (row.claim_count===undefined || row.claim_count===Number(row.claimed)),"attempt_unverified");
      const commands=parse(row.acceptance);
      let unclaimed=false;
      if (row.status==="running" && !row.claimed) {
        const matches=activity(native(task.cwd),true).filter(r=>r.id===id);
        const sql=matches[0];
        unclaimed=matches.length===1 && sql.status===row.status && sql.run_count===run &&
          sql.session_id===row.session_id && sql.session_policy_revision===row.session_policy_revision &&
          native(sql.project_root)===native(task.cwd) && sql.base_commit===row.base_commit &&
          sql.worktree_path && native(sql.worktree_path)===native(result.worktree_path) &&
          sql.claim_count===0 && runningHost(sql,result);
      }
      const expected=task.acceptance?.commands ?? task.result?.acceptance?.commands;
      if (!inherited.has(id) && !row.claimed && row.status!=="queued" && (coding || Object.hasOwn(row,"current_run"))) {
        const attempt=runtimeAttempt(task,row);
        requireProof(attempt && attempt===(coding ? "coding" : parked ? "testing" : acceptance?.status) &&
          (acceptance?.run==null || acceptance.run===run) && !acceptance?.stale &&
          (result.exit_code===undefined || result.exit_code===row.exit_code) &&
          (attempt!=="failed" || acceptance.passed===false),"attempt_unverified");
      }
      requireProof(Array.isArray(commands) && commands.length && equal(expected,commands) &&
        equal(acceptance?.commands,commands) && !row.attention_reason &&
        (result.base_commit===undefined || result.base_commit===row.base_commit) &&
        (run!==previous || task.base_commit===row.base_commit) &&
        (!coding || [1,true].includes(row.claimed) || row.status==="queued" || unclaimed),"attempt_unverified");
      if (coding) requireProof(!acceptance.stale && (acceptance.run==null || acceptance.run===run) &&
        (result.exit_code===undefined || result.exit_code===row.exit_code),"attempt_unverified");
      if (parked) {
        const check=parse(row.acceptance_results);
        requireProof(check.run===run && check.status===acceptance.status && !check.stale && !acceptance.stale &&
          acceptance.configured===true && [null,0].includes(row.exit_code) &&
          (check.status==="pending" || Number.isSafeInteger(check.supervisor_pid) && check.supervisor_pid>0 &&
            (io.absent ?? absent)(check.supervisor_pid)===false),"acceptance_host_unverified");
      }
    }
    if (coding || parked) {
      if (run!==previous) {
        remember(task);
        delete task.result;
        delete task.error;
      }
      const phase=parked ? "acceptance" : "coding";
      if (active) {
        if (parked) active.slot.park({...row,acceptance},run);
        active.onPhase(phase);
      } else {
        if (!parked) seats++;
        Object.assign(task,{status:"running",phase,run,base_commit:row.base_commit});
        if (independent) Object.assign(task,{worker_id:id,acceptance:{commands:acceptance.commands}});
        if (independent && task.run_count!==undefined) task.run_count=run;
      }
      return;
    }
    requireProof(row.status==="completed" && result.exit_code===row.exit_code && acceptance?.run===run &&
      equal(acceptance.commands,task.acceptance?.commands ?? task.result?.acceptance?.commands) &&
      ["passed","failed","interrupted","cancelled"].includes(acceptance.status),"attempt_unverified");
    const ok=row.status==="completed" && result.exit_code===0 && acceptance.status==="passed";
    if (ok) verdict(task,row,acceptance);
    const outcome={ok,workerId:id,run,acceptance,blocked:!ok,error:ok ? undefined : "acceptance_failed"};
    if (active) active.resolve(outcome);
    else {
      if (run!==previous) remember(task);
      const status=ok ? "done" : "blocked";
      Object.assign(task,{status,phase:status,result:outcome,run,base_commit:row.base_commit});
      if (run!==previous) {
        task.worker_id=id;
        if (task.run_count!==undefined) task.run_count=run;
        delete task.error;
      }
    }
  }

  function clearOfUnknown(task,plan,doc) {
    if (!unknownScopes.length) return true;
    try {
      doc ??=read(approvalPath(auth,task.id));
      plan ??=prepareBrief({...task},parse(readFileSync(canonical(task.brief))));
      if (doc.approved!==true || doc.id!==task.id || native(doc.cwd)!==native(task.cwd) ||
          !equal(doc.owned_paths,plan.owned_paths) || digest(readFileSync(canonical(task.brief)))!==doc.brief_sha256)
        return false;
      const scope=recoveryPaths(task,plan,doc);
      // Paths are absolute. Even two different projects may share a build
      // directory; do not let queueConflict dismiss that pair by cwd.
      return !unknownScopes.some(other=>queueConflict(scope,{...other,cwd:scope.cwd}) ||
        scope.resources?.some(name=>other.resources?.includes(name)));
    } catch { return false; }
  }

  function refresh(liveQueue,runs,save,evaluate) {
    owner.check();
    checked.clear();
    if (deltas.size>liveQueue.tasks.length) deltas.clear();
    admission=undefined;
    queue=liveQueue;
    events=pendingEvents(auth);
    const signalled=new Set(events.filter(e=>e.record.kind==="land").map(e=>e.record.worker_id));
    const required=independent ? new Set() :
      ancestors(queue,queue.tasks.filter(t=>["pending","deferred"].includes(t.status)));
    const watched=queue.tasks.filter(t=>independent || t.status!=="landed" || required.has(t.id) || signalled.has(workerId(t)));
    // For unpublished descendants an ordinary landed row is only a QA
    // hint. Never put an index entry into proofs/checked or consume a signal
    // on its behalf. Publication and actual dispatch prove the full ancestry.
    const addressedParents=independent ? required : ancestors(queue,queue.tasks.filter(t=>
      t.status==="pending" || t.status==="deferred" && validId(t.id) && (present(approvalPath(auth,t.id)) || present(approvalPath(auth,t.id+".graph")))));
    const indexedTips=new Map();

    const ids=watched.map(workerId).filter(Boolean);
    const data=facts(auth,ids,io,independent || inherited.size>0);
    sessions=data.sessions;
    requireProof(queue.tasks.some(bound),"session_unavailable");
    seats=0;
    waitingOutside=false;
    held.clear();
    unknownScopes.length=0;
    occupied.clear();
    proofs.clear();
    const projects=new Map(),current=new Map();
    const byWorker=new Map(data.workers.map(row=>[row.id,row]));
    const receipts=Map.groupBy(data.events,event=>event.task_id);
    const verified=new Map(),pending=[];
    graphs.clear();
    special.clear();
    for (const task of watched) {
      const row=byWorker.get(workerId(task));
      try {
        if (specialParent(task,row,data.events)) special.add(task.id);
      } catch { special.add(task.id); }
      if (task.status==="landed" && row?.followup_of && task.followup_of===undefined) {
        const parent=queue.tasks.find(t=>workerId(t)===row.followup_of);
        if (parent) special.add(parent.id);
      }
    }
    const holds=[];
    const links=new Map(),children=new Map(),invalid=new Set();
    const bases=[],resources=[];
    const historical=new Map();
    const external=new Set();
    let input;
    journalRows.clear();
    if (independent) {
      const excludedIds=[],linked=[];
      for (const task of watched) {
        const pair=bound(task);
        if (!pair) excludedIds.push(task.id);
        else if (pair.session_id===auth.linked_session_id) linked.push(task.id);
      }
      const observed=data.observedSessions===undefined ? sessions : sessions.concat(data.observedSessions);
      input={session_id:auth.primary_session_id,linked_session_id:auth.linked_session_id,
        sessions:observed.map(s=>s.id===auth.linked_session_id ? {...s,task_ids:linked} : s),
        workers:data.workers,events:data.events,excluded:excludedIds,bases,resources,crossFor};
      for (const pair of auth.bindings) {
        const cwd=native(pair.cwd);
        try {
          const tip=projectTip(cwd,io);
          requireProof(baseHead({admissionGit},cwd)===tip.head,"base_changed");
          projects.set(cwd,tip);
          bases.push({cwd,branch:tip.branch,head:tip.head,stable:true,clean:true,held:false});
        } catch {
          held.add(cwd);
          holds.push({reason:"base_unavailable"});
        }
      }
      for (const task of watched) {
        if (validId(task.worker_id) && validId(task.id) && !runs.has(task.id) &&
            !auth.restricted.has(task.id.toLowerCase()) && externalAttempt(queue,task,input)) {
          external.add(task.id);
          continue;
        }
        if (task.followup_of===undefined) continue;
        try {
          const link=correction(auth,queue,task,data,io);
          links.set(task.id,link);
          children.set(link.worker_id,link);
          for (const id of link.child.integration_depends_on) required.add(id);
        } catch {
          invalid.add(task.id);
          holds.push({id:task.id,reason:"unverified_followup"});
          resources.push(task);
        }
      }
      const addressed=watched.filter(task=>required.has(task.id) || signalled.has(workerId(task)) ||
        links.has(task.id) || children.has(workerId(task)) ||
        (task.status!=="landed" && byWorker.get(workerId(task))?.landed_at));
      for (const id of ancestors(queue,addressed)) required.add(id);
    }
    let changed=false;
    const transitions=[];
    function hold(task,active,error) {
      const id=workerId(task);
      const row=byWorker.get(id);
      if (independent) invalid.add(task.id);
      if (!active) seats++;
      // A fully identified coder still consumes its one seat and footprint,
      // even if a new CLI reply cannot attest a transition.
      const unverifiedHost=owner.integration?.pending() && row?.status==="running" && !row.claimed;
      if (unverifiedHost || !coders.has(task.id) || !row || task.run!==row.run_count ||
          runtimeAttempt(task,row)!=="coding" || !bound(task) ||
          proofReason(error)==="worker_identity_mismatch") {
        let scope;
        if (!independent && !id && bound(task) && !auth.restricted.has(task.id.toLowerCase())) {
          try {
            const {plan,approved}=unknownCreatePlan(file,queue,task,{admissionGit,
              readAdmissionWorker:args=>io.cli("get_worker",args)});
            scope=recoveryPaths(task,plan,approved);
          } catch { /* Unproven footprint: keep the entire project on hold. */ }
        }
        if (scope) unknownScopes.push(scope);
        else held.add(native(task.cwd));
        occupied.add(task);
      }
      const reason=!id ? "issuance_unknown" : row?.status==="lost" ? "worker_lost" :
        unverifiedHost && proofReason(error)==="result_mismatch" ? "attempt_unverified" :
        ["worker_identity_mismatch","attempt_unverified","worker_claimed","worktree_mismatch"].includes(proofReason(error))
          ? proofReason(error) : "worker_unverified";
      holds.push({id:task.id,reason});
    }
    for (const task of watched) {
      // FLOW charges a known outside attempt by worker/run. It is not an
      // ambiguous local create, and must never enter recovery or the journal.
      if (external.has(task.id)) continue;
      const active=observing.get(task.id);
      const running=["running","issuing"].includes(task.status) || task.result?.issuance_unknown ||
        (task.status==="pending" && executionEvidence(task));
      const id=workerId(task);
      const sql=byWorker.get(id);
      if (sql?.status==="lost" || sql?.claimed || task.status!=="running") inherited.delete(id);
      const candidate=sql?.landed_at && sql?.landed_head;
      if (candidate && ["landed","blocked"].includes(task.status) && special.has(task.id) &&
          !children.has(id) && !links.has(task.id)) continue;
      const previous=task.run ?? task.result?.run ?? task.run_count;
      const resumed=["blocked","failed","done"].includes(task.status) && !candidate &&
        (sql?.claimed || ["running","queued","starting"].includes(sql?.status) ||
          (independent || sql?.status==="completed") && sql?.run_count>previous);
      if (independent && id) {
        try {
          const row=identity(auth,queue,task,data);
          requireProof([0,1,true,false].includes(row.claimed) && (row.claimed || row.claim_owner_pid==null) &&
            (row.followup_of ?? undefined)===task.followup_of &&
            (task.run===undefined || task.result?.run===undefined || task.run===task.result.run) &&
            Array.isArray(task.owned_paths) && task.owned_paths.length,"worker_identity_mismatch");
        } catch {
          invalid.add(task.id);
          if (!running && !resumed) continue;
        }
      }
      if (!running && !candidate && !resumed) continue;
      // A rejected create can settle after this refresh but before finish.
      // Only a confirmed onPhase receipt bounds the risk to a single seat.
      if (runs.has(task.id) && !active && (!independent || (id && !invalid.has(task.id)))) continue;
      try {
        requireProof(!invalid.has(task.id),"worker_identity_mismatch");
        if (candidate) {
          identity(auth,queue,task,data);
          const cwd=native(task.cwd);
          const link=children.get(id);
          if (independent) {
            requireProof(projects.has(cwd),"base_unavailable");
            if (Object.hasOwn(sql,"current_run") && (running || previous<sql.run_count && task.status!=="landed"))
              requireProof(runtimeAttempt(task,sql)==="passed","attempt_unverified");
            if (task.status==="landed" && !required.has(task.id) && !signalled.has(id) &&
                !link && !task.followup_of && (previous===undefined || previous===sql.run_count)) {
              // Index the QA revision only. No integration proof or release
              // until a prepared candidate actually touches this receipt.
              requireProof(!sql.claimed && !sql.claim_owner_pid && !sql.owner_pid &&
                task.landed_head===sql.landed_head && sql.landed_branch===projects.get(cwd).branch,
                "landing_unverified");
              journalRows.set(task.id,{worker_id:id,run:sql.run_count,landed_head:sql.landed_head,
                acceptance:verdict(task,sql)});
              historical.set(task.id,task);
              continue;
            }
          }
          if (!independent && task.status==="landed" && !addressedParents.has(task.id) &&
              !signalled.has(id) && !task.followup_of && !sql.followup_of &&
              (previous===undefined || previous===sql.run_count)) {
            if (!indexedTips.has(cwd)) indexedTips.set(cwd,projectTip(cwd,io));
            requireProof(!sql.claimed && !sql.claim_owner_pid && !sql.owner_pid &&
              task.landed_head===sql.landed_head && sql.landed_branch===indexedTips.get(cwd).branch,
              "landing_unverified");
            journalRows.set(task.id,{worker_id:id,run:sql.run_count,landed_head:sql.landed_head,
              acceptance:verdict(task,sql)});
            continue;
          }
          if (!projects.has(cwd)) {
            const landed=watched.filter(t=>native(t.cwd)===cwd && byWorker.get(workerId(t))?.landed_at &&
              (t.status!=="landed" || addressedParents.has(t.id) || signalled.has(workerId(t)) ||
                t.followup_of || byWorker.get(workerId(t))?.followup_of));
            projects.set(cwd,landingBatch(cwd,io,deltas,landed.map(workerId)));
          }
          const project=projects.get(cwd);
          const signature=hash([sql,receipts.get(id),project.head,project.branch,link?.approval_sha256]);
          const cached=confirmedParents.get(task.id);
          // Only reuse a previously installed parent for scheduling. Admission,
          // publication, delivery and execution call proveParents afresh.
          const proof=task.status==="landed" && cached?.signature===signature && !signalled.has(id)
            ? cached.proof : confirmed(auth,queue,task,data,io,project,link);
          if (proof===cached?.proof) {
            proofs.set(task.id,proof);
            current.set(task.id,cached);
          } else pending.push({task,row:sql,active,proof,signature,running,project});
          continue;
        }
        if (!running && !resumed) continue;
        const row=identity(auth,queue,task,data);
        if (independent) {
          const project=projects.get(native(task.cwd));
          requireProof(project && (project.head===row.base_commit ||
            project.call(["merge-base","--is-ancestor",row.base_commit,project.head])===""),"attempt_unverified");
        }
        const stamp=signalled.has(id) ? undefined :
          codingStamp(task,row,active,receipts.get(id),independent ? projects.get(native(task.cwd)) : undefined);
        // Pending integrations must recheck live, claimless hosts against CLI
        // before the lease decision, not just when their SQL identity changes.
        if (stamp && coders.get(task.id)===stamp && (row.claimed || !owner.integration?.pending())) {
          if (!active) seats++;
          verified.set(task.id,stamp);
          continue;
        }
        pending.push({task,row,active,stamp,result:response(row,io)});
      } catch (error) {
        if (independent) invalid.add(task.id);
        if (!running && !resumed) continue;
        hold(task,active,error);
      }
    }
    if (pending.length) {
      const failed=new Set();
      for (const project of projects.values()) {
        if (!project.finish) continue;
        try { project.finish(); }
        catch { failed.add(project); }
      }
      // A CLI call can straddle a handoff, park or retry. Fence all replies
      // together, before any of them can release a slot or change the queue.
      const after=facts(auth,pending.map(item=>item.row.id),io,independent);
      owner.check();
      const latest=Map.groupBy(after.events,event=>event.task_id);
      for (const {task,row,active,stamp,result,proof,signature,running,project} of pending) {
        try {
          requireProof(!failed.has(project) && equal(identity(auth,queue,task,after),row) &&
            equal(receipts.get(row.id),latest.get(row.id)),"attempt_unverified");
          if (proof) {
            if (!independent && install(task,proof)) {
              changed=true;
              transitions.push(proof);
            }
            if (!independent && equal(proof.acceptance,verdict(task,row)))
              checked.set(row.id,terminalStamp(auth,task,row,data.events));
            if (active) active.resolve({detached:true});
            proofs.set(task.id,proof);
            current.set(task.id,{signature,proof});
            continue;
          }
          const before=hash(task);
          inspect(task,row,active,result);
          if (!active && hash(task)!==before) {
            changed=true;
            transitions.push({id:task.id,worker_id:row.id,run:row.run_count});
          }
          if (stamp && result.acceptance?.configured===true && !result.landed &&
              result.acceptance.passed==null && !result.acceptance.checks?.length &&
              (!result.acceptance.status || result.acceptance.status==="pending"))
            verified.set(task.id,stamp);
        } catch (error) {
          if (independent) invalid.add(task.id);
          if (!proof || running) hold(task,active,error);
        }
      }
    }
    coders=verified;
    confirmedParents=current;
    if (!independent) {
      const reserved=watched.filter(task=>workerId(task) && task.status!=="landed");
      const reservedIds=reserved.map(workerId);
      checkReservations=()=>{
        if (!reservedIds.length) return;
        const fresh=facts(auth,reservedIds,io);
        const events=Map.groupBy(fresh.events,event=>event.task_id);
        for (const id of reservedIds) {
          requireProof(sameReservation(data.workers.filter(row=>row.id===id),fresh.workers.filter(row=>row.id===id)) &&
            equal(receipts.get(id),events.get(id)),"reservation_changed");
        }
      };
    }
    if (independent) {
      const integrations=[];
      for (const [id,proof] of proofs) {
        const task=queue.tasks.find(t=>t.id===id);
        const link=links.get(id);
        const target=link ? queue.tasks.find(t=>workerId(t)===link.worker_id) : task;
        const cwd=native(target.cwd);
        const tip=projects.get(cwd);
        const head=proof.landed_head;
        try {
          const integration={worker_id:proof.worker_id,run:proof.run,source:"land_worker",
            head,cwd,branch:tip.branch,target_head:tip.head,verified:true,reachable:true};
          if (link) {
            const checkout=projects.get(native(task.cwd));
            requireProof(checkout.head===head && link.child.execution_checkpoint===proof.base_commit,
              "correction_checkout");
            checkout.call(["merge-base","--is-ancestor",proof.base_commit,head]);
            tip.call(["merge-base","--is-ancestor",head,tip.head]);
            integration.checkpoint_ancestor=proof.base_commit;
          }
          integrations.push(integration);
        } catch {
          holds.push({id,reason:"integration_unverified"});
        }
      }
      input.invalid=[...invalid];
      input.excluded.push(...invalid);
      input.integrations=integrations;
      input.followups=[...links.values()];
      const tasks=watched.map(task=>links.get(task.id)?.child ?? task);
      const {flow,report,facts:portfolio}=evaluate(tasks,input,occupied.size>0);
      const snapshot=structuredClone(data);
      const receiptsForIntegration=new Map();
      for (const [id,proof] of proofs) {
        if (flow.reservations.some(row=>row.id===id)) {
          proofs.delete(id);
          continue;
        }
        if (owner.integration?.reserved(id)) {
          receiptsForIntegration.set(id,proof);
          proofs.delete(id);
          confirmedParents.delete(id);
          continue;
        }
        if (install(queue.tasks.find(t=>t.id===id),proof)) {
          changed=true;
          transitions.push(proof);
        }
        journalRows.set(id,proof);
      }
      if (!equal(queue.independent_flow,report)) {
        queue.independent_flow=report;
        changed=true;
      }
      const byId=new Map(tasks.map(t=>[t.id,t]));
      const byWorkerId=new Map(tasks.filter(workerId).map(t=>[workerId(t),t]));
      integrationView=()=>({
        auth,tasks,flow,portfolio,livePid,runningHost,
        check() {
          owner.check();
          requireProof(equal(snapshot,structuredClone(facts(auth,ids,io,true))),"portfolio_changed");
          owner.check();
        },
        inspect(task) {
          const row=identity(auth,queue,task,data);
          return {row,result:response(row,io)};
        },
        verifyRefresh(task,approval) {
          const receipt=task.admission;
          const {approval_sha256,brief_sha256,base_ref,preflight_id,probe_key}=receipt;
          const probe=probeRecords(queue).find(record=>record.key===probe_key);
          const batch=batchHash({kind:"promote",entries:[{id:task.id,sha256:approval_sha256}]});
          requireProof(probe?.state==="passed" && probe.id===task.id && probe.probe_id===preflight_id &&
            preflight_id!==approval.preflight_id && probe_key===hash([file,task.id,approval_sha256,
              brief_sha256,base_ref,approval.refresh.probe_commands,probe.contract_hash]) &&
            receipt.batch_sha256===hash([batch,probe_key]) &&
            pollProbe({readAdmissionWorker:args=>io.cli("get_worker",args)},probe)==="passed",
            "refresh_unverified");
        },
        receipt(task) {
          const link=links.get(task.id);
          if (link) requireProof(correction(auth,queue,queue.tasks.find(t=>t.id===task.id),data,io)
            .approval_sha256===link.approval_sha256,"correction_changed");
          const proof=confirmed(auth,queue,task,data,io,undefined,children.get(workerId(task)));
          if (owner.integration?.reserved(task.id))
            requireProof(equal(proof,receiptsForIntegration.get(task.id)),"landing_changed");
          return proof;
        }
      });
      function affected(candidate) {
        const ids=new Set();
        // queueConflict compares a single checkout. Use absolute paths in
        // that namespace for nested roots and projected correction paths.
        function footprint(task,target=task.cwd) {
          const locate=path=>resolve(target,relative(task.cwd,resolve(task.cwd,path)));
          return {cwd:candidate.cwd,lane:task.lane,owned_paths:task.owned_paths.map(locate),
            read_paths:task.read_paths?.map(locate)};
        }
        const scope=footprint(candidate);
        function include(task) {
          if (!task || ids.has(task.id)) return;
          ids.add(task.id);
          for (const id of dependencyIds(task)) include(byId.get(id));
          if (Array.isArray(task.integration_depends_on))
            for (const id of task.integration_depends_on) include(byId.get(id));
          if (task.followup_of) include(byWorkerId.get(task.followup_of));
          include(children.get(workerId(task))?.child);
        }
        for (const id of dependencyIds(candidate)) include(byId.get(id));
        const graph=graphs.get(candidate.id);
        if (graph) for (const parent of graph.cross.parents) include(byId.get(parent.id));
        for (const task of tasks) {
          if (!historical.has(task.id) && !proofs.has(task.id)) continue;
          const parent=byWorkerId.get(task.followup_of);
          if (queueConflict(scope,footprint(task)) || task.resources?.some(name=>candidate.resources?.includes(name)) ||
              (parent && queueConflict(scope,footprint(task,parent.cwd)))) include(task);
        }
        return ids;
      }
      const inspected=new Set();
      selectPortfolio=(candidate,readWorker)=>{
        // Only an inspected candidate needs polling for an outside reservation.
        if (flow.reservations.some(row=>external.has(row.id))) waitingOutside=true;
        requireProof(!owner.integration?.blocks(candidate),"integration_reserved");
        const inspection={...io,cli:(tool,args)=>readWorker(args)};
        const graph=graphs.get(candidate.id);
        if (graph) graph.candidate=structuredClone(candidate);
        for (const id of affected(candidate)) {
          if (graph?.cross.parents.some(p=>p.id===id)) continue;
          const task=historical.get(id);
          if (!task || inspected.has(id)) continue;
          inspected.add(id);
          const cwd=native(task.cwd);
          const tip=projects.get(cwd);
          try {
            const proof=confirmed(auth,queue,task,data,inspection,tip);
            proofs.set(id,proof);
            integrations.push({worker_id:proof.worker_id,run:proof.run,source:"land_worker",
              head:proof.landed_head,cwd,branch:tip.branch,target_head:tip.head,verified:true,reachable:true});
          } catch {
            // Without an integration FLOW retains both footprint and dependency.
            proofs.delete(id);
          }
        }
        owner.check();
      };
      verifyPortfolio=candidate=>{
        owner.check();
        requireProof(!owner.integration?.blocks(candidate),"integration_reserved");
        const graph=graphs.get(candidate.id);
        if (graph) {
          // FLOW checks the expanded footprint. Until admission saves registered_reads,
          // only the live registration contains the read set signed by QA.
          const registration=queue.tasks.find(row=>row.id===candidate.id);
          requireProof(registration && equal(registration.admission,candidate.admission) &&
            equal(candidateScope(candidate),candidateScope(graph.candidate)),"cross_changed");
          authorizeTask(registration,read(approvalPath(auth,candidate.id)));
        }
        for (const id of affected(candidate)) {
          if (graph?.cross.parents.some(p=>p.id===id)) continue;
          const task=byId.get(id);
          const link=links.get(id);
          if (link) {
            const original=queue.tasks.find(t=>t.id===id);
            const current=correction(auth,queue,original,data,io);
            requireProof(current.approval_sha256===link.approval_sha256,"correction_changed");
          }
          const proof=proofs.get(id);
          requireProof(proof,"landing_unverified");
          const project=projects.get(native(task.cwd));
          const fresh=confirmed(auth,queue,task,data,io,project,children.get(proof.worker_id));
          requireProof(equal(fresh,proof),"landing_changed");
        }
        const base=projects.get(native(candidate.cwd));
        requireProof(base && baseHead({admissionGit},candidate.cwd)===base.head &&
          base.call(["branch","--show-current"])===base.branch &&
          equal(data,facts(auth,ids,io,true)),"portfolio_changed");
        owner.check();
      };
    }
    if (holds.length || queue.recovery_holds?.length) {
      if (!equal(holds,queue.recovery_holds)) {
        queue.recovery_holds=holds;
        changed=true;
      }
    }
    if (changed && transitions.length===1) {
      const {id,worker_id,run}=transitions[0];
      queueStep(owner,{phase:"refresh",id,worker_id,run,commit:"confirmed"},save);
    } else if (changed) save();
    allowed=scheduler.update(queue,independent ? journalRows : new Map([...journalRows,...proofs]),sessions,owner,special,graphs);
  }

  function candidateScope({id,cwd,brief,runner,model,owned_paths,read_paths,depends_on,lane,resources}) {
    return {id,cwd,brief,runner,model,owned_paths,read_paths,depends_on,lane,resources};
  }
  function crossFor(candidate,view,input) {
    const graph=graphs.get(candidate.id);
    if (!graph?.candidate) return;
    const {cross}=graph;
    if (!equal(candidateScope(candidate),candidateScope(graph.candidate)) ||
        candidate.admission && candidate.admission.graph_sha256!==cross.key) return;
    for (const parent of cross.tasks) {
      if (!equal(parent,view.tasks.find(t=>t.id===parent.id))) return;
      const id=workerId(parent);
      if (input.claims.some(c=>c.id===parent.id || id && c.worker_id===id)) return;
      if (!id) continue;
      if (!equal(structuredClone(input.workers.filter(w=>w.id===id)),cross.data.workers.filter(w=>w.id===id)) ||
          !equal(structuredClone(input.events.filter(e=>e.task_id===id)),cross.data.events.filter(e=>e.task_id===id))) return;
    }
    for (const target of cross.targets) {
      const base=input.bases.find(b=>native(b.cwd)===target.cwd);
      if (base && (base.head!==target.head || base.branch!==target.branch || base.held || !base.stable || !base.clean))
        return;
    }
    return new Set(cross.parents.map(p=>p.id));
  }
  function authorizeTask(task,doc,final=false,inspection=false) {
    admission=independent ? undefined : {checked,deltas,final,parents:new Map(),
      // Reinspect a projection only inside the same refresh. Never reuse
      // journal replies for a subsequent create or a different registration.
      projection:final || task.auto_legacy ? undefined : graphs.get(task.id)?.cross};
    const result=authorize(auth,queue,task,doc,io,undefined,
      independent ? inspection ? journalRows : proofs : undefined,special,undefined,admission);
    const graph=graphs.get(task.id);
    requireProof(graph?.cross.key===result.cross?.key && (!graph ||
      graph.sha256===digest(readFileSync(canonical(approvalPath(auth,task.id))))),"cross_changed");
    return result;
  }
  function readAdmissionWorker(args) {
    const reply=call("get_worker",args);
    const parent=admission?.parents.get(args.task_id);
    if (parent && args.include[1]==="result") {
      const {task,row,proof}=parent;
      confirmResult(task,row,proof,validateResponse(row,reply));
    }
    return reply;
  }
  function atBoundary(task) {
    owner.check();
    requireProof(!owner.integration?.blocks(task),"integration_reserved");
    requireProof(!io.signal?.aborted && !held.has(native(task.cwd)) && allowed.has(task.id),"issuance_held");
    const doc=read(approvalPath(auth,task.id));
    const {seed,event,cross}=authorizeTask(task,doc,true);
    requireProof(clearOfUnknown(task,seed.plan,doc),"issuance_held");
    const batch=admission;
    owner.check();
    function finish() {
      if (!independent) checkReservations();
      const pair=live(auth,task,io);
      batch?.finish?.();
      cross?.confirm();
      const current=registered(auth,task,pair);
      const bytes=readFileSync(canonical(approvalPath(auth,task.id)));
      requireProof(!io.signal?.aborted && equal(seed,current) && equal(doc,parse(bytes)) &&
        (!task.admission || task.admission.approval_sha256===digest(bytes)) &&
        equal(event,revision(auth,queue,task,current,proofs,cross)),"snapshot_changed");
      verifyDocument(auth,task,current,event,doc,bytes);
      owner.check();
    }
    return {plan:seed.plan,finish};
  }
  async function executeTask(path,{task,snapshotBrief:brief,onPhase,slot,beforeCreate}) {
    let checkingPortfolio=false;
    try {
      const {plan:original,finish}=atBoundary(task);
      requireProof(slot && path===task.brief && task.status==="issuing" &&
        equal(brief,{...original,workspace:{...original.workspace,base_ref:task.admission.base_ref},
          preflight_id:task.admission.preflight_id}) &&
        baseHead({admissionGit},brief.cwd)===brief.workspace.base_ref,"snapshot_changed");
      live(auth,task,io);
      owner.check();
      if (beforeCreate) {
        checkingPortfolio=true;
        if (!beforeCreate(finish)) return {detached:true};
      } else finish();
    } catch (error) {
      owner.check();
      const reason=proofReason(error);
      const cross=graphs.get(task.id)?.cross;
      const changed=["control_changed","cross_input_changed"].includes(reason) &&
        task.status==="issuing" && cross && cross.key===task.admission?.graph_sha256 && cross.changedInput();
      if (!changed && !(checkingPortfolio && ["reported_checks_unverified","checks_unverified","result_mismatch",
        "landing_unverified","landing_changed"].includes(reason))) throw error;
      owner.check();
      return {ok:false,blocked:true,notStarted:true,error:"portfolio_changed"};
    }
    if (task.admission_history!==undefined || owner.witnessed(task)) {
      const {renewal}=authorizeTask(task,read(approvalPath(auth,task.id)));
      const path=witness(auth,task.id,task.admission_history?.length ?? 0);
      requireProof(equal(read(path+".admitted").receipt,task.admission) &&
        baseHead({admissionGit},brief.cwd)===brief.workspace.base_ref,"snapshot_changed");
      renewal?.confirm();
      owner.check();
      writeOnce(path+".sent",{id:task.id,approval:task.admission.approval_sha256});
    }
    const created=await call("create_worker",brief);
    requireProof(!created?.error && created?.ok!==false && validId(created?.id) &&
      created.base_commit===brief.workspace.base_ref && Number.isInteger(created.run_count) &&
      [0,1].includes(created.run_count),"issuance_unknown");
    onPhase("coding",{worker_id:created.id,base_commit:created.base_commit,run:created.run_count});
    const gate=Promise.withResolvers();
    observing.set(task.id,{resolve:gate.resolve,onPhase,slot});
    try { return await gate.promise; }
    finally { observing.delete(task.id); }
  }
  return {
    acquire,acquired,check,released,recordFault,processed,refresh,executeTask,bound,authorize:authorizeTask,readAdmissionWorker,
    inspectApproval:(task,doc)=>authorizeTask(task,doc,false,true),
    graph:task=>graphs.get(task.id)?.cross,
    nextToken:successor?.nextToken,
    advertise() { endpoint=advertise(auth,io,owner); },
    requested:()=>endpoint?.requested(),
    transfer:drain=>endpoint.transfer(drain),
    closeTransfer:()=>{scheduler.cancel();return endpoint?.close();},
    get committed() { return endpoint?.committed; },
    beforeRelease:verify=>endpoint?.beforeRelease(verify),
    receipt:()=>endpoint.receipt(),
    indexed:task=>journalRows.has(task.id),
    selectPortfolio:(task,readWorker)=>selectPortfolio(task,readWorker),
    independent,file,verifyPortfolio:task=>verifyPortfolio(task),
    integrationView:()=>integrationView(),
    get seats() { return seats; },
    allowed:task=>allowed.has(task.id) && !!bound(task) && clearOfUnknown(task),
    held:cwd=>held.has(native(cwd)),
    occupied:task=>occupied.has(task),
    proven:task=>proofs.has(task.id),
    waiting:()=>waitingOutside || held.size || scheduler.waiting() ||
      queue.tasks.some(t=>bound(t) && ["running","issuing","failed","blocked"].includes(t.status)),
    beforeProbe(task,payload) {
      let plan;
      try {
        const boundary=atBoundary(task);
        plan=boundary.plan;
        requireProof(native(plan.cwd)===native(payload.cwd) && plan.model===payload.model &&
          equal(plan.owned_paths,payload.owned_paths) && baseHead({admissionGit},payload.cwd)===payload.workspace.base_ref,
          "probe_changed");
        boundary.finish();
      } catch(error) {
        // A neighbour resumed or landed. No witness written and no probe sent.
        // Never classify a transport failure or a lost write as a safe retry.
        if (independent || !["reservation_changed","landing_changed"].includes(proofReason(error))) throw error;
        owner.check();
        return false;
      }
      owner.check();
      if (task.admission_history!==undefined) {
        const claim=probeRecords(queue).find(row=>row.id===task.id && row.state==="claimed");
        requireProof(claim && !Object.hasOwn(payload,"session") && payload.title===plan.title &&
          payload.runner===plan.runner && payload.reasoning_effort===plan.reasoning_effort &&
          payload.worker_profile===plan.worker_profile,"probe_changed");
        writeOnce(witness(auth,task.id,task.admission_history.length)+".probe",claim);
      }
    },
    stopObserving() {
      for (const observer of observing.values()) observer.resolve({detached:true});
    }
  };
}

export async function queueOwner(argv,io={}) {
  if (!io.cli) io={...io,cli:(tool,args)=>cli(tool,args,io)};
  const [option,path,mode,...args]=argv;
  let ticket,file,result;
  try {
    requireProof(option==="--queue","invalid_arguments");
    const auth=permission(path);
    file=auth.file;
    activeQueue(auth);
    if (mode==="--wait-qa") {
      requireProof(!args.length || args.length===2 && args[0]==="--after" && hex(args[1]),"invalid_cursor");
      return await waitQA(auth,args[1],io);
    }
    if (mode==="--publish-approval") {
      requireProof(args.length===3,"invalid_arguments");
      return publish(auth,...args,io);
    }
    if (mode==="--recover-approval") return recoverApproval(auth,args,io);
    let successor;
    if (mode==="--handoff-owner") {
      requireProof(args.length===2 && path===file,"invalid_arguments");
      successor=await prepareSuccessor(auth,...args,io);
    } else if (mode==="--handoff") {
      requireProof(args.length===1 && /^[a-f0-9-]{36}$/.test(args[0]),"invalid_handoff");
      const current=read(file+".starting");
      if (current.recovery!==undefined)
        requireProof(current.pid===process.pid && current.ticket===args[0],"invalid_handoff");
      ticket=args[0];
    } else requireProof(mode===undefined,"invalid_arguments");
    const wake=transport(auth,ticket,io,successor);
    const call=io.cli;
    result=await runQueue(file,{land:false,autoPromote:true,wake,executeTask:wake.executeTask,
      independentFlow:auth.independentFlow===true,
      readAdmissionWorker:wake.readAdmissionWorker,admissionGit:io.git ?? git,
      lookupBaseActivity:io.lookupBaseActivity,signal:io.signal,startAdmissionProbe:probeStarter(call)});
    if (wake.committed && result.ok) return await wake.receipt();
    if (successor?.accepted) result.handoff="accepted";
  } catch (error) {
    const known=["wake_disabled","invalid_arguments","dispatcher_lock_exists","dispatcher_starting","invalid_stage",
      "approval_exists","session_unavailable","invalid_handoff","invalid_cursor","already_consumed","approval_changed",
      "unsupported","release_unverified","handoff_unconfirmed","dispatcher_changed"];
    const reason=proofReason(error);
    result={ok:false,error:known.includes(reason) ? reason : "owner_unverified"};
    if (mode==="--publish-approval" && ["stage_context_mismatch","approval_mismatch",
      "manual_object_unavailable","cross_drift","cross_identity","context_changed"].includes(reason))
      result.proof=reason;
    if (mode===undefined || mode==="--handoff") result.fault=new QueueFaults().capture(error);
  } finally {
    if (ticket && file) {
      try { clearStart(file,ticket); }
      catch (error) {
        if (!result?.fault) result={ok:false,error:"owner_unverified",
          fault:new QueueFaults().capture(error,"release_failed","handoff",{phase:"release"})};
      }
    }
  }
  return {ok:result.ok,error:result.error,...(result.fault ? {fault:result.fault} : {}),
    ...(result.proof ? {proof:result.proof} : {}),
    ...(result.handoff ? {handoff:result.handoff} : {}),
    ...(result.summary?.flow ? {flow:result.summary.flow} : {})};
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const controller=new AbortController();
  const stop=()=>controller.abort();
  process.once("SIGINT",stop);
  process.once("SIGTERM",stop);
  const result=await queueOwner(process.argv.slice(2),{signal:controller.signal,
    announce:message=>console.log(JSON.stringify(message))});
  console.log(JSON.stringify(result));
  process.exitCode=result.ok ? 0 : 1;
}
