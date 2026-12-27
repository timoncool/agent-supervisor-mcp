import {exactReview} from "./queue-wake.mjs";
import {rollingRunner} from "./queue-capacity.mjs";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, unlinkSync, watch, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual as equal } from "node:util";
import { admissionError, executionEvidence, excluded, probeRecords, validId } from "./deferred-admission.mjs";
import { queueOwner, renewalHistory } from "./queue-owner.mjs";
import { deliveryQueueReader } from "./queue-wake.mjs";
import { reviewGraph } from "./queue-cross.mjs";
import { queueGate } from "./queue-state.mjs";
import {
  absent, activeQueue, binding, canonical, digest, facts, identity, native, parse, permission, present, sha
} from "./queue-wake.mjs";

const script=fileURLToPath(import.meta.url);
const client=digest(readFileSync(script));
const hash=value=>digest(JSON.stringify(value));
const hex=value=>typeof value==="string" && /^[a-f0-9]{64}$/.test(value);
const positive=value=>Number.isSafeInteger(value) && value>0;
const text=value=>typeof value==="string" && !!value.trim();
const strings=value=>Array.isArray(value) && value.every(text);
const exact=(value,keys)=>value && typeof value==="object" && !Array.isArray(value) &&
  equal(Object.keys(value).sort(),keys.split(" ").sort());

class DeliveryError extends Error {}
function check(condition,reason) {
  if (!condition) throw new DeliveryError(reason);
}

function decode(bytes) {
  check(Buffer.from(bytes.toString("utf8")).equals(bytes),"invalid_utf8");
  return parse(bytes);
}

const read=path=>decode(readFileSync(canonical(path)));

function replace(path,value) {
  if (present(path)) canonical(path);
  const tmp=path+"."+randomUUID()+".tmp";
  writeFileSync(tmp,JSON.stringify(value),{flag:"wx",mode:0o600,flush:true});
  renameSync(tmp,path);
}

function source(file,readQueue=activeQueue) {
  const auth=permission(file);
  check(file===auth.file,"noncanonical_queue");
  readQueue(auth);
  const dir=canonical(file+".approval-delivery",true);
  const bytes=readFileSync(canonical(join(dir,"manifest.json")));
  const doc=decode(bytes);
  check(exact(doc,"version enabled queue epoch versionHash generation entries") &&
    doc.version===1 && doc.enabled===true && doc.queue===file && doc.epoch===auth.epoch &&
    doc.versionHash===auth.versionHash && positive(doc.generation) && Array.isArray(doc.entries),
    "invalid_manifest");
  const ids=new Set();
  for (const entry of doc.entries) {
    check(exact(entry,"id stage stage_sha256 qa_key versionHash") && validId(entry.id) &&
      !ids.has(entry.id.toLowerCase()) && entry.versionHash===auth.versionHash &&
      hex(entry.qa_key) && hex(entry.stage_sha256) &&
      entry.stage==="QA"+entry.qa_key.slice(0,8).toUpperCase(),"invalid_entry");
    ids.add(entry.id.toLowerCase());
  }
  return {auth,dir,entries:doc.entries,generation:doc.generation,manifest:digest(bytes)};
}

function progress(batch) {
  const path=join(batch.dir,"progress.json");
  if (!present(path)) return {records:{}};
  const state=read(path);
  check(exact(state,"generation manifest records") && positive(state.generation) && hex(state.manifest) &&
    state.records && typeof state.records==="object" && !Array.isArray(state.records) &&
    Object.entries(state.records).every(([key,row])=>hex(key) && Number.isSafeInteger(row?.attempts) &&
      row.attempts>=0 && text(row.phase) && /^[a-z_]+$/.test(row.reason)),"invalid_progress");
  check(batch.generation>state.generation ||
    batch.generation===state.generation && batch.manifest===state.manifest,"manifest_rollback");
  return state;
}

function pairKey({file,epoch,versionHash},{id,qa_key,stage_sha256}) {
  return hash([file,epoch,versionHash,id,qa_key,stage_sha256]);
}

export function renewalEntry(auth,task,sha256,key) {
  const batch=source(auth.file);
  const entry=batch.entries.find(row=>row.id===task.id);
  check(entry && entry.stage_sha256===sha256 && entry.qa_key===key &&
    batch.auth.versionHash===auth.versionHash,"renewal_manifest_changed");
  const state=progress(batch);
  const row=state.records[pairKey(auth,entry)];
  check(!row?.worker_id && !row?.rejected && !row?.denied &&
    !Object.values(state.records).some(item=>item.denied_key===key),"renewal_rejected");
  const dir=canonical(auth.file+".approvals",true);
  const final=join(dir,task.id+".json");
  const tmp=join(dir,task.id+"-"+entry.stage+".tmp");
  check(present(final)!==present(tmp),"ambiguous_files");
  document(auth,activeQueue(auth),task,entry,present(final) ? final : tmp);
  return entry;
}

function document(auth,queue,task,entry,path) {
  const bytes=readFileSync(canonical(path));
  check(digest(bytes)===entry.stage_sha256,"digest_conflict");
  let doc;
  try { doc=decode(bytes); }
  catch { throw new DeliveryError("invalid_decision"); }
  if (task.admission_history!==undefined && doc?.approved===false && doc.id===task.id &&
      doc.qa_key===entry.qa_key && native(doc.queue)===auth.file) throw new DeliveryError("qa_denied");
  const scoped=exactReview(auth,task);
  if(scoped)check(scoped.decision===entry.stage_sha256 && scoped.stage===entry.stage &&
    scoped.preflight_id===doc.preflight_id && scoped.brief===doc.brief_sha256 &&
    scoped.graph===digest(readFileSync(canonical(join(auth.file+".approvals",task.id+".graph.json")))),
    "invalid_decision");
  // Initial admissions may already have a verified preflight. The wire
  // format is a strict choice, not a requirement to submit a second probe.
  const exactProbe=doc?.refresh===undefined;
  const fields=["dependency_projects","decision_dependencies"].filter(key=>Object.hasOwn(doc,key));
  check(exact(doc,["approved id queue cwd brief brief_sha256 base_ref runner model owned_paths depends_on",
    "acceptance context_sha256 writable_roots qa_key",exactProbe ? "preflight_id" : "refresh",...fields].join(" ")) &&
    doc.approved===true && doc.id===entry.id && native(doc.queue)===auth.file &&
    doc.qa_key===entry.qa_key && rollingRunner(doc.runner) && task.runner===doc.runner &&
    text(doc.model) && doc.model===task.model && native(doc.cwd)===native(task.cwd) &&
    text(doc.brief) && native(doc.brief)===native(task.brief) && hex(doc.brief_sha256) && sha(doc.base_ref) &&
    strings(doc.owned_paths) && doc.owned_paths.length &&
    (task.owned_paths===undefined || equal(task.owned_paths,doc.owned_paths)) &&
    Array.isArray(doc.depends_on) && doc.depends_on.every(validId) && equal(task.depends_on,doc.depends_on) &&
    strings(doc.acceptance?.commands) && doc.acceptance.commands.length && strings(doc.writable_roots) &&
    Array.isArray(doc.context_sha256) && doc.context_sha256.every(hex),"invalid_decision");
  if (exactProbe) {
    check(validId(doc.preflight_id),"invalid_decision");
    if (!scoped && task.admission_history===undefined) {
      const source=readFileSync(canonical(task.brief));
      check(digest(source)===doc.brief_sha256,"digest_conflict");
      const plan=decode(source);
      check(plan?.preflight_id===doc.preflight_id &&
        plan.workspace?.base_ref===doc.base_ref,"invalid_decision");
      reviewGraph(auth.file,task,doc,new Map(),queue);
    }
    return doc;
  }
  const refresh=doc.refresh;
  check(exact(refresh,"allow_descendant probe_commands inputs") && refresh.allow_descendant===true &&
    strings(refresh.probe_commands) && refresh.probe_commands.length &&
    refresh.probe_commands.every(command=>command===command.trim() && !/[*?]/.test(command)) &&
    new Set(refresh.probe_commands).size===refresh.probe_commands.length &&
    Array.isArray(refresh.inputs) && refresh.inputs.every(input=>text(input?.path) && hex(input.sha256)),
    "invalid_refresh");
  reviewGraph(auth.file,task,doc,new Map(),queue);
  return doc;
}

// signal() can acknowledge spawn before the handoff has read the event.
// Only the owner may retire a stale claim or acquire the dispatcher lock.
function receiverGone(auth,io,eventKey) {
  const lock=auth.file+".dispatcher.lock",starting=auth.file+".starting";
  const snapshot=path=>present(path) ? read(path) : undefined;
  const dispatcher=snapshot(lock);
  const claim=snapshot(starting);
  const uuid=value=>typeof value==="string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
  if (dispatcher!==undefined) check(exact(dispatcher,"pid token") && positive(dispatcher.pid) &&
    uuid(dispatcher.token),"dispatcher_unverified");
  if (claim!==undefined) {
    const recovery=claim.recovery;
    check((recovery===undefined ? exact(claim,"pid ticket key versionHash") :
      exact(claim,"pid ticket key versionHash recovery") && exact(recovery,"id proof lock") &&
      validId(recovery.id) && hex(recovery.proof) && hex(recovery.lock)) && positive(claim.pid) &&
      uuid(claim.ticket) && hex(claim.key) && claim.versionHash===auth.versionHash,"handoff_unverified");
  }
  for (const owner of [dispatcher,claim]) {
    if (!owner) continue;
    const gone=(io.absent ?? absent)(owner.pid);
    check(typeof gone==="boolean","receiver_unknown");
    if (!gone) return false;
  }
  check(equal(dispatcher,snapshot(lock)) && equal(claim,snapshot(starting)),"receiver_changed");
  if (eventKey && claim) check(claim.key===eventKey,"handoff_unverified");
  return {dispatcher,claim};
}

function approvalPair(auth,entry,row,queue) {
  const {file}=auth;
  const {id,stage,stage_sha256,qa_key}=entry;
  const task=queue.tasks.find(item=>item.id===id);
  check(task && !task.auto_legacy && task.followup_of===undefined && task.execution_checkpoint===undefined &&
    task.preflight_id===undefined && !task.pre_registration,"not_registered");
  const admitted=Object.hasOwn(task,"admission");
  if (!admitted) {
    check(task.status==="deferred" && text(task.phase) && !executionEvidence(task) && !excluded(task) &&
      ![task.phase,task.reason,task.kind,task.type].some(value=>typeof value==="string" &&
        /^(?:pre[-_ ]?registration|hold|on_hold|blocked)(?:\b|_)/i.test(value.trim())) &&
      ![task.reason,task.kind,task.type].some(value=>typeof value==="string" &&
        /^pending(?:\b|_)/i.test(value.trim())),"not_deferred");
  }
  const dir=canonical(file+".approvals",true);
  const tmp=join(dir,id+"-"+stage+".tmp");
  const final=join(dir,id+".json");
  const published=present(final);
  check(!published || !present(tmp),"ambiguous_files");
  check(published || !(admitted || row.published || row.worker_id),"final_missing");
  check(published || present(tmp),"stage_missing");
  const doc=document(auth,queue,task,entry,published ? final : tmp);
  const decision=join(file+".qa",stage_sha256+".decision");
  if (published || present(decision)) check(equal(read(decision),{key:qa_key}),"decision_conflict");
  let probes=probeRecords(queue).filter(probe=>probe.id.toLowerCase()===id.toLowerCase());
  if (task.worker_id===undefined && task.admission_history!==undefined) {
    try {
      const history=renewalHistory(auth,queue,task);
      check(history.every(old=>old.event.key!==qa_key && old.receipt.approval_sha256!==stage_sha256 &&
        old.receipt.preflight_id!==doc.preflight_id),"renewal_replay");
      probes=probes.filter(probe=>!history.some(old=>old.receipt.probe_key===probe.key));
    } catch { throw new DeliveryError("renewal_history_unverified"); }
  }
  check(!probes.length || published && probes.every(probe=>probe.id===id),"probe_conflict");
  return {task,doc,admitted,published,probes};
}

function probeDebt(auth,entry,queue,probes,row,renewal=false) {
  const {file,versionHash}=auth;
  const {id,stage_sha256,qa_key}=entry;
  const active=probes.filter(row=>["claimed","probing"].includes(row.state));
  check(active.length===1 || renewal && !active.length && probes.every(item=>item.state==="passed"),"probe_conflict");
  const [probe]=active;
  check(!auth.independentFlow,probe?.state==="claimed" ? "probe_submission_unknown" : "independent_recovery_held");
  const receipt=probe && hash([probe.key,probe.probe_id]);
  check(!probe || row.receipt===undefined || row.receipt===receipt,"probe_changed");
  const decision=canonical(join(file+".qa",stage_sha256+".decision"));
  check(readFileSync(decision).equals(Buffer.from(JSON.stringify({key:qa_key}))),"decision_conflict");
  const event={kind:"approval",id,sha256:stage_sha256,key:qa_key,versionHash};
  const prefix=join(canonical(file+".wake",true),hash(event));
  const consumed=present(prefix+".consumed");
  check(consumed!==present(prefix+".pending"),"wake_conflict");
  const path=canonical(prefix+(consumed ? ".consumed" : ".pending"));
  check(readFileSync(path).equals(Buffer.from(JSON.stringify(event))),"wake_conflict");
  if (!probe) {
    check(consumed || probes.length || queue.tasks.find(task=>task.id===id).admission,"wake_conflict");
    return {event,version:hash([queue,consumed])};
  }
  check(Array.isArray(queue.auto_reservations),"reservation_conflict");
  const reservations=queue.auto_reservations.filter(item=>item.key===probe.key || item.id.toLowerCase()===id.toLowerCase());
  check(reservations.length===1 && reservations[0].key===probe.key && reservations[0].id===id,"reservation_conflict");
  return {event,probe,receipt,reservation:reservations[0],version:hash([queue,consumed])};
}

// A ticket binds a live delivery lease and manifest, never a cached status.
export function recoverySource(auth,id,launch) {
  const batch=source(auth.file);
  const entry=batch.entries.find(item=>item.id===id);
  check(entry && batch.auth.versionHash===auth.versionHash,"manifest_changed");
  const state=progress(batch);
  const row=state.records[pairKey(auth,entry)];
  check(state.manifest===batch.manifest && row && !row.worker_id &&
    row.rejected!==batch.generation,"delivery_changed");
  const files=paths(auth.file);
  const lease=owner(files,auth);
  check(lease && absent(lease.pid)===false && digest(readFileSync(script))===client,"lease_changed");
  const queue=activeQueue(auth);
  const {task,doc,admitted,probes}=approvalPair(auth,entry,row,queue);
  const renewal=task.admission_history!==undefined;
  check(!admitted && !row.admitted || renewal && admitted && task.status==="pending" &&
    !task.worker_id && !task.result && task.admission.approval_sha256===entry.stage_sha256,"admission_conflict");
  const debt=probeDebt(auth,entry,queue,probes,row,renewal);
  if (launch) {
    const receivers=receiverGone(auth,launch.io,hash(debt.event));
    check(receivers && launch.manifest===batch.manifest && launch.lease===hash(lease) &&
      lease.pid===process.pid && !launch.io.signal?.aborted &&
      launch.evidence===hash([debt.version,receivers]),"receiver_changed");
  }
  return {...debt,queue,task,doc,manifest:batch.manifest,lease:hash(lease)};
}

// Delivery is a receipt for the original worker, never permission to
// resubmit. A later run can only retain an already observed first issue.
export function sameDeliveryAttempt(task,prior,actual,receipt) {
  if(actual.run_count!==task.run || actual.base_commit!==receipt.base_ref)return false;
  if(task.run===1)return true;
  const id=task.worker_id,run=actual.current_run;
  return Number.isSafeInteger(task.run) && task.run>1 && prior.worker_id===id &&
    actual.id===id && run?.task_id===id && run.id==="run-"+id+"-"+task.run &&
    run.attempt===task.run && run.base_sha===receipt.base_ref &&
    Array.isArray(task.history) && task.history.length===task.run-1 &&
    task.history.every((h,index)=>h.id===task.id && h.worker_id===id && h.run===index+1 &&
      h.base_commit===receipt.base_ref && h.result?.workerId===id && h.result.run===h.run &&
      ["blocked","done","failed"].includes(h.status));
}

function inspect(auth,entry,row,io,readQueue) {
  const {file,versionHash}=auth;
  const {id,stage_sha256,qa_key}=entry;
  const queue=readQueue(auth);
  const {task,doc,admitted,published,probes}=approvalPair(auth,entry,row,queue);
  if (published && task.admission_history!==undefined && !task.worker_id &&
      (!admitted || task.status==="pending") && probes.every(item=>item.state==="passed")) {
    const event={kind:"approval",id,sha256:stage_sha256,key:qa_key,versionHash};
    if (admitted || probes.length || present(join(file+".wake",hash(event)+".consumed"))) {
      const {version}=probeDebt(auth,entry,queue,probes,row,true);
      const receivers=receiverGone(auth,io,hash(event));
      if (receivers) return {phase:"recover",reason:"renewal_interrupted",evidence:hash([version,receivers])};
    }
  }
  if (admitted) {
    const receipt=task.admission;
    check(receipt?.approval_sha256===stage_sha256 && receipt.previous?.status==="deferred" &&
      receipt.brief_sha256===doc.brief_sha256 && sha(receipt.base_ref) && validId(receipt.preflight_id) &&
      !task.result?.issuance_unknown,"admission_conflict");
    if (task.worker_id!==undefined) {
      check(validId(task.worker_id) && task.worker_id!==receipt.preflight_id &&
        (!row.worker_id || task.worker_id===row.worker_id) &&
        task.base_commit===receipt.base_ref && ["running","done","blocked","failed","landed"].includes(task.status),
        "worker_conflict");
      const data=facts(auth,[task.worker_id],io);
      const actual=identity(auth,queue,task,data);
      check(sameDeliveryAttempt(task,row,actual,receipt),"run_conflict");
      return {phase:"issued",reason:"worker_confirmed",worker_id:task.worker_id};
    }
    check(!row.worker_id && !task.result && ["pending","issuing"].includes(task.status),"issuance_unknown");
    return {phase:"admitted",reason:"awaiting_worker"};
  }
  check(!row.worker_id && !row.admitted,"admission_lost");
  if (published) {
    if (probes.some(probe=>["claimed","probing"].includes(probe.state))) {
      if (task.admission_history!==undefined && probes.some(probe=>probe.state==="claimed"))
        return {phase:"hold",reason:"probe_submission_unknown"};
      const {event,probe,receipt,version}=probeDebt(auth,entry,queue,probes,row);
      check(binding(auth,task,facts(auth,[],io).sessions),"binding_unavailable");
      const receivers=receiverGone(auth,io,hash(event));
      const unknown=probe.state==="claimed";
      if (!receivers) return unknown ? {phase:"hold",reason:"probe_submission_unknown"} :
        {phase:"waiting",reason:"awaiting_probe"};
      return {phase:"recover",receipt,reason:unknown ? "probe_submission_unknown" : "probe_interrupted",
        evidence:hash([version,receivers])};
    }
    if (probes.length) return {phase:"hold",reason:probes.every(probe=>probe.state==="failed") ?
      "probe_failed" : "probe_closed"};
    check(row.receipt===undefined,"probe_lost");
    const event={kind:"approval",id,sha256:stage_sha256,key:qa_key,versionHash};
    const prefix=join(file+".wake",hash(event));
    if (present(prefix+".consumed")) {
      check(equal(read(prefix+".consumed"),event),"wake_conflict");
      return {phase:"accepted",reason:"owner_consumed"};
    }
    if (row.signalled || present(prefix+".pending")) {
      check(equal(read(prefix+".pending"),event),"signal_unknown");
      if (!receiverGone(auth,io)) return {phase:"signalled",reason:"awaiting_owner"};
    }
  }
  const {sessions}=facts(auth,[],io);
  check(binding(auth,task,sessions),"binding_unavailable");
  return published ? {phase:"published",reason:"signal_pending"} : {phase:"ready",reason:"verified_stage"};
}

function observation(auth,entry,row,io,readQueue) {
  try { return inspect(auth,entry,row,io,readQueue); }
  catch (error) {
    const reason=error instanceof DeliveryError ? error.message : "evidence_unavailable";
    return {phase:"hold",reason};
  }
}

function record(row,view,generation) {
  const {evidence,...status}=view;
  Object.assign(row,status);
  if (["invalid_decision","invalid_refresh","digest_conflict","ambiguous_files","decision_conflict",
    "final_missing","publication_unknown","stage_context_mismatch"].includes(view.reason)) row.rejected=generation;
  if (["published","signalled","accepted","admitted","issued","recover","waiting"].includes(view.phase)) row.published=true;
  if (view.phase==="signalled") row.signalled=true;
  if (["admitted","issued"].includes(view.phase)) row.admitted=true;
}

function paths(file) {
  const dir=canonical(file+".approval-delivery",true);
  return {dir,lease:join(dir,"lease.json"),request:join(dir,"request.json"),
    status:join(dir,"status.json"),state:join(dir,"progress.json")};
}

function leaseFor(auth,pid,token) {
  const data={client,queueHash:digest(auth.file),versionHash:auth.versionHash,pid,token};
  return {...data,checksum:hash(data)};
}

function owner(paths,auth) {
  if (!present(paths.lease)) return;
  const lease=read(paths.lease);
  check(positive(lease.pid) && typeof lease.token==="string" && /^[a-f0-9-]{36}$/.test(lease.token) &&
    equal(lease,leaseFor(auth,lease.pid,lease.token)),"lease_unverified");
  return lease;
}

function claim(auth,paths,pid) {
  const old=owner(paths,auth);
  if (old) check(absent(old.pid) && equal(old,owner(paths,auth)) && absent(old.pid),"client_exists");
  const lease=leaseFor(auth,pid,randomUUID());
  replace(paths.lease,lease);
  return lease;
}


// A client that was actually requested and acknowledged owns a durable
// intention, not a second lock. Explicit --stop and revocations win. The
// successor must re-read the real manifest, progress and lease under the
// delivery gate; neither a marker nor a missing PID is a grant to publish.
function remembered(files,auth,lease) {
  const {checksum,...fields}=lease;
  check(exact(fields,"client queueHash versionHash pid token") &&
    lease.versionHash===auth.versionHash && lease.queueHash===digest(auth.file) &&
    positive(lease.pid) && hex(lease.client) && /^[a-f0-9-]{36}$/.test(lease.token) &&
    hash(fields)===checksum,"lease_unverified");
  const req=read(files.request),status=read(files.status);
  check(req.stop===false && req.token===lease.token && positive(req.sequence) &&
    status.token===req.token && status.sequence===req.sequence && !status.stopped,
    "client_not_acknowledged");
}

export function rememberDelivery(file,expected) {
  const files=paths(file);
  return queueGate(files.lease,()=>{
    const {auth}=source(file),lease=read(files.lease);
    check(equal(lease,expected) && absent(lease.pid)===false,"lease_changed");
    remembered(files,auth,lease);
    replace(join(files.dir,"intent.json"),lease);
  });
}

export function restoreDelivery(file,verify) {
  if(!present(file+".approval-delivery/intent.json"))return;
  const files=paths(file);
  return queueGate(files.lease,()=>{
    if(present(files.lease) && absent(read(files.lease).pid)!==true)return;
    const batch=source(file),{auth}=batch;
    const lease=read(join(files.dir,"intent.json"));
    if(absent(lease.pid)!==true || read(files.request).stop)return;
    remembered(files,auth,lease);
    const exit=join(files.dir,"exit.json");
    if(present(exit)){
      const previous=read(exit);
      if(previous.token===lease.token && previous.reason!=="wake_disabled")return;
    }
    if(present(files.lease))check(equal(owner(files,auth),lease),"lease_changed");
    progress(batch);
    verify();
    check(absent(lease.pid)===true,"client_exists");
    const next=launch(file,auth,files);
    replace(files.request,{token:next.token,sequence:1,stop:false});
    return {from:lease.pid,pid:next.pid,generation:batch.generation};
  });
}

async function service(file,lease,io) {
  const files=paths(file);
  const readQueue=deliveryQueueReader();
  let watcher,timer,notify,reason="stopped";
  const wake=()=>notify?.();
  function owns() {
    return lease.pid===process.pid && canonical(files.dir,true) && present(files.lease) &&
      equal(lease,read(files.lease));
  }
  function request() {
    check(owns() && digest(readFileSync(script))===lease.client,"lease_changed");
    if (present(files.request)) {
      const req=read(files.request);
      if (req.token===lease.token) {
        check(positive(req.sequence) && typeof req.stop==="boolean","invalid_control");
        return req;
      }
    }
    return {sequence:0,stop:false};
  }
  function current() {
    const batch=source(file,readQueue);
    check(batch.auth.versionHash===lease.versionHash,"wake_changed");
    return batch;
  }
  try {
    check(owns(),"lease_changed");
    watcher=watch(files.dir,(_,name)=>{
      if (name==="manifest.json" || name==="request.json") wake();
    });
    let watchError;
    watcher.on("error",error=>{ watchError=error; wake(); });
    io.signal?.addEventListener("abort",wake);
    let delay=250,next=0,previous;
    while (!io.signal?.aborted) {
      check(!watchError,"watch_failed");
      const batch=current();
      const {auth,generation,manifest}=batch;
      const state=progress(batch);
      const pairs=batch.entries.map(entry=>{
        const key=pairKey(auth,entry);
        if (!Object.hasOwn(state.records,key)) state.records[key]={attempts:0,phase:"ready",reason:"not_checked"};
        return {entry,row:state.records[key]};
      });
      let saved=JSON.stringify(state);
      Object.assign(state,{generation,manifest});
      function save() {
        const bytes=JSON.stringify(state);
        if (bytes===saved) return;
        check(owns(),"lease_changed");
        replace(files.state,state);
        saved=bytes;
      }
      function report(sequence,stopped=false) {
        const entries=pairs.map(({entry:{id,stage},row})=>({
          id,stage,phase:row.phase,reason:row.reason,attempts:row.attempts,
          ...(row.phase==="issued" ? {worker_id:row.worker_id} : {})
        }));
        const status={token:lease.token,sequence,generation,manifest,entries};
        if (stopped) status.stopped=true;
        if (!equal(status,previous)) {
          check(owns(),"lease_changed");
          replace(files.status,status);
          previous=status;
        }
      }
      save();
      const changed=previous?.manifest!==manifest;
      if (changed || Date.now()>=next) {
        if (changed) delay=250;
        for (const {entry,row} of pairs.toSorted((a,b)=>a.row.attempts-b.row.attempts)) {
          if (io.signal?.aborted || request().stop) break;
          if (current().manifest!==manifest) break;
          if (row.denied || row.rejected===generation) continue;
          const view=observation(auth,entry,row,io,readQueue);
          record(row,view,generation);
          if (view.reason==="qa_denied") {
            row.denied_key=entry.qa_key;
            row.denied=true;
          }
          if (!["ready","published","recover"].includes(view.phase)) continue;
          row.phase="checking";
          row.reason="outcome_unknown";
          save();
          report(request().sequence);
          const verified=observation(auth,entry,row,io,readQueue);
          if (!equal(view,verified)) {
            record(row,verified,generation);
            continue;
          }
          row.attempts++;
          save();
          if (io.signal?.aborted || request().stop) {
            row.attempts--;
            record(row,view,generation);
            break;
          }
          if (current().manifest!==manifest) break;
          const reply=await queueOwner(["--queue",file,...(view.phase==="recover" ?
            ["--recover-approval",entry.id,manifest,view.evidence,hash(lease)] :
            ["--publish-approval",entry.id,entry.stage,entry.stage_sha256])],io);
          check(owns(),"lease_changed");
          if (current().manifest!==manifest) break;
          const after=observation(auth,entry,row,io,readQueue);
          record(row,after,generation);
          if (view.phase==="recover" && after.phase==="recover") {
            record(row,reply.ok ? {phase:"retry",reason:reply.delivered ? "receiver_unconfirmed" : "recovery_start_failed"} :
              {phase:"hold",reason:"recovery_unverified"},generation);
          } else if (after.phase==="published" && reply.ok && reply.published && reply.delivered) {
            row.signalled=true;
            record(row,observation(auth,entry,row,io,readQueue),generation);
          } else if (after.phase==="ready") {
            if (reply.ok) record(row,{phase:"hold",reason:"publication_unknown"},generation);
            else if (activeQueue(auth).tasks.find(task=>task.id===entry.id)?.admission_history) {
              row.denied=true;
              row.denied_key=entry.qa_key;
              record(row,{phase:"hold",reason:"renewal_unverified"},generation);
            }
            else if (reply.proof==="stage_context_mismatch")
              record(row,{phase:"hold",reason:reply.proof},generation);
            else record(row,{phase:"retry",reason:reply.error==="owner_unverified" ?
              reply.proof ?? "owner_unverified" : "publication_failed"},generation);
          }
          save();
        }
        save();
        if (current().manifest!==manifest) continue;
        next=Date.now()+delay;
        delay=Math.min(5000,delay*2);
      }
      const control=request();
      report(control.sequence,control.stop);
      if (control.stop || io.signal?.aborted) return;
      await new Promise(done=>{
        notify=done;
        timer=setTimeout(done,Math.max(20,next-Date.now()));
      });
      clearTimeout(timer);
      notify=undefined;
    }
  } catch(error) {
    reason=error instanceof DeliveryError ? error.message : admissionError(error);
    throw error;
  } finally {
    clearTimeout(timer);
    watcher?.close();
    io.signal?.removeEventListener("abort",wake);
    queueGate(files.lease,()=>{
      if (!owns())return;
      try {
        replace(join(files.dir,"exit.json"),{pid:lease.pid,token:lease.token,client:lease.client,
          at:new Date().toISOString(),reason});
      } finally { unlinkSync(files.lease); }
    });
  }
}

export async function runDelivery(file,io={}) {
  const batch=source(file);
  const files=paths(file);
  const lease=queueGate(files.lease,()=>{
    progress(batch);
    return claim(batch.auth,files,process.pid);
  });
  return service(file,lease,io);
}

function launch(file,auth,files) {
  const child=spawn(process.execPath,[script,"--queue",file,"--serve"],{
    detached:true,windowsHide:true,shell:false,stdio:["ignore","ignore","ignore","ipc"]
  });
  child.once("error",()=>{ process.exitCode=1; });
  child.unref();
  try {
    check(positive(child.pid),"spawn_failed");
    const lease=claim(auth,files,child.pid);
    replace(join(files.dir,"intent.json"),lease);
    child.send(lease.token);
    return lease;
  } finally {
    if (child.connected) child.disconnect();
  }
}

async function control(file,mode) {
  const batch=source(file);
  const files=paths(file);
  const {auth}=batch;
  let sequence;
  const lease=queueGate(files.lease,()=>{
    progress(batch);
    let current=owner(files,auth);
    if (!current || absent(current.pid)) {
      if (mode!=="--start") {
        check(!current,"dead_client");
        return;
      }
      current=launch(file,auth,files);
    }
    const last=present(files.request) && read(files.request);
    const same=last.token===current.token;
    check(!same || positive(last.sequence) && !last.stop,"client_stopping");
    sequence=same ? last.sequence+1 : 1;
    check(positive(sequence),"invalid_control");
    replace(files.request,{token:current.token,sequence,stop:mode==="--stop"});
    return current;
  });
  const stopped={ok:true,active:false};
  if (!lease) return stopped;
  // A live PID and an old status file cannot answer a new control request.
  // A publication may run three synchronous approval events before draining.
  const deadline=Date.now()+(mode==="--stop" ? 120000 : 30000);
  while (Date.now()<deadline) {
    const current=owner(files,auth);
    if (!current && mode==="--stop") {
      const status=read(files.status);
      check(status.token===lease.token && status.sequence===sequence && status.stopped===true,"outcome_unknown");
      return stopped;
    }
    check(equal(current,lease) && !absent(lease.pid),"client_unverified");
    if (mode!=="--stop" && present(files.status)) {
      const status=read(files.status);
      if (!status.stopped && status.token===lease.token && status.sequence>=sequence) {
        const latest=source(file);
        check(latest.auth.versionHash===lease.versionHash && equal(owner(files,auth),lease),"client_changed");
        if (latest.manifest===status.manifest && latest.generation===status.generation) {
          return {ok:true,active:true,pid:lease.pid,client,versionHash:lease.versionHash,
            generation:latest.generation,manifest:latest.manifest,entries:status.entries};
        }
      }
    }
    await sleep(40);
  }
  throw new DeliveryError("outcome_unknown");
}

async function main(argv) {
  const [flag,file,mode]=argv;
  check(argv.length===3 && flag==="--queue","invalid_arguments");
  if (mode==="--serve") {
    check(process.connected,"missing_launcher");
    const token=await new Promise((resolve,reject)=>{
      process.once("message",resolve);
      process.once("disconnect",()=>reject(new DeliveryError("missing_launcher")));
    });
    const lease=read(paths(file).lease);
    check(lease.token===token && lease.client===client && lease.pid===process.pid &&
      lease.queueHash===digest(file),"invalid_launcher");
    const controller=new AbortController();
    const stop=()=>controller.abort();
    process.once("SIGINT",stop);
    process.once("SIGTERM",stop);
    return service(file,lease,{signal:controller.signal});
  }
  check(["--start","--status","--stop"].includes(mode),"invalid_arguments");
  return control(file,mode);
}

if (process.argv[1] && resolve(process.argv[1])===script) {
  try {
    const result=await main(process.argv.slice(2));
    if (result) console.log(JSON.stringify(result));
  } catch (error) {
    console.log(JSON.stringify({ok:false,error:error instanceof DeliveryError ? error.message : "delivery_unverified"}));
    process.exitCode=1;
  }
}
