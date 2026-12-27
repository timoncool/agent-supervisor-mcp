import { idleCandidates, recoverIdleClaim } from "../src/infra/store/idle-claim.js";
import { readFileSync, writeFileSync, renameSync, unlinkSync, realpathSync, mkdirSync, rmdirSync, lstatSync } from "node:fs";
import { resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { policy, unfinished } from "./routing.mjs";
import { admissionError, validId } from "./deferred-admission.mjs";

const generic = "admission_io_failed_check_queue";
const changedLock = "dispatcher_token_changed_check_queue";
const changedQueue = "queue_changed_check_queue";
const ioCodes = new Set(["EPERM","EACCES","ENOSPC","ENOENT","EIO","EBUSY","EROFS","EEXIST",
  "ENOTDIR","EISDIR","EMFILE","ENFILE","EXDEV","ENAMETOOLONG","ELOOP","EDQUOT","EINTR"]);
const publicReasons = new Set(["wake_disabled","wake_changed","session_unavailable","invalid_handoff",
  "dispatcher_lock_exists","dispatcher_starting","portfolio_changed","snapshot_unavailable","auto_stopped",
  "base_unknown_project","invalid_probe_history","probe_history_changed","probe_already_claimed",
  "probe_version_changed","probe_submission_unknown","issuance_unknown","issuance_held","snapshot_changed",
  "probe_changed","binding_unavailable","approval_changed","recovery_unverified","dispatcher_changed"]);

// admissionError also recognizes two plain messages. Only the lock/byte
// comparisons below can attest those failures.
export function proofReason(error) {
  const reason=admissionError(error ?? {});
  if (![generic,changedLock,changedQueue].includes(reason)) return reason;
}

export class QueueFaults {
  scope={phase:"acquire",commit:"before_send"};
  registrations=new Set();
  primary=null;
  // The owner must still check ownership and publish issuance_unknown.
  // An error during that publication must not replace the lost reply.
  lostReply=null;

  capture(error,reason,stage,scope=this.scope) {
    const {phase,commit,id,worker_id,run}=scope;
    const registered=this.registrations.has(id) && validId(id) && id.length<=255;
    const worker=registered && validId(worker_id) && worker_id.length<=255 ? worker_id : null;
    const proof=proofReason(error);
    return Object.freeze({phase,stage:stage ?? null,
      reason:reason ?? (publicReasons.has(proof) ? proof : "unverified_failure"),
      commit:commit ?? "unknown",id:registered ? id : null,worker_id:worker,
      run:worker && Number.isSafeInteger(run) && run>0 ? run : null,
      code:ioCodes.has(error?.code) ? error.code : null,
      errno:Number.isSafeInteger(error?.errno) ? error.errno : null,
      action:"check_queue"});
  }

  fail(error,reason,stage,scope) {
    this.primary ??= this.lostReply ?? this.capture(error,reason,stage,scope);
    return Error(generic);
  }

  result(error) {
    const fault=this.primary ?? this.capture(error);
    const exposed=[changedLock,changedQueue,"wake_disabled","wake_changed","session_unavailable",
      "dispatcher_lock_exists","dispatcher_starting","invalid_handoff","auto_stopped"];
    return {ok:false,error:exposed.includes(fault.reason) ? fault.reason : generic,fault};
  }
}

// Only synchronous sections borrow the owner scope. Async receipts enter a
// new section with their own identity, never the last selected task.
export function queueStep(owner,scope,action) {
  const faults=owner?.faults;
  if (!faults) return action();
  const previous=faults.scope;
  faults.scope=scope;
  try { return action(); }
  catch (error) {
    throw faults.fail(error);
  } finally { faults.scope=previous; }
}

// Windows readers may briefly deny FILE_SHARE_DELETE. Retry only the
// uncommitted atomic swap, under the original gate. A read-only admission
// fence must be explicitly repeatable. Never replay a launch or receipt.
const swapDelays=[10,25,60,120];
const swapWait=new Int32Array(new SharedArrayBuffer(4));
function commitQueueFile(tmp,path,bytes,owner,beforeRename,recheckOnBusy) {
  for(let attempt=0;;attempt++){
    try { return renameSync(tmp,path); }
    catch(error) {
      if(!owner || (beforeRename && !recheckOnBusy) || attempt>=swapDelays.length ||
          !["EPERM","EBUSY"].includes(error?.code) || error.syscall!=="rename" ||
          error.path!==tmp || error.dest!==path)throw error;
      Atomics.wait(swapWait,0,0,swapDelays[attempt]);
      // A lost source means rename may already have succeeded. Keep the
      // original storage error unless the owner itself reports a change.
      try {
        const info=lstatSync(tmp);
        if(!info.isFile() || info.nlink!==1 || !readFileSync(tmp).equals(Buffer.from(bytes)))throw error;
      } catch {throw error;}
      owner.check("before_rename");
      if(beforeRename) {
        // No durable admission yet. Reprove all inputs and HEAD and make
        // sure ownership survived those reads before retrying this swap.
        beforeRename();
        owner.check("before_rename");
      }
    }
  }
}

export function saveQueue(path, queue, owner, beforeRename, {recheckOnBusy=false}={}) {
  const tmp = path + "." + randomUUID() + ".tmp";
  const faults=owner?.faults;
  let bytes,created=false,stage="write_temp";
  try {
    bytes=JSON.stringify(queue,null,2)+"\n";
    writeFileSync(tmp,bytes,{flag:"wx"});
    created=true;
    stage="before_rename";
    beforeRename?.();
    queueGate(path,()=>{
      owner?.check(stage);
      stage="rename";
      commitQueueFile(tmp,path,bytes,owner,beforeRename,recheckOnBusy);
      created=false;
    });
    stage="confirm";
    owner?.saved(bytes);
  } catch (error) {
    const failure=faults ? faults.fail(error,"queue_write_failed_check_queue",stage) : error;
    if (created) {
      try { unlinkSync(tmp); }
      catch { /* Cleanup cannot replace the failed publication. */ }
    }
    throw failure;
  }
}

// Read-only observers never repair claims. The sole verified owner runs
// this before taking the joint worker/lease snapshot for all consumers.
export function reconcileIdleClaims(roots,owner,database=fileURLToPath(new URL("./data/supervisor.sqlite",import.meta.url))) {
  const read=new DatabaseSync(database,{readOnly:true,timeout:5000});
  let rows;
  try { rows=idleCandidates(read,roots); }
  finally { read.close(); }
  if (!rows.length) return [];
  const db=new DatabaseSync(database,{timeout:5000});
  const recovered=[];
  try {
    for (const row of rows) {
      owner.check();
      if (recoverIdleClaim(db,row)) recovered.push(row.id);
    }
  } finally { db.close(); }
  return recovered;
}

export function lookupBaseActivity(cwd,portfolio=false,database=fileURLToPath(new URL("./data/supervisor.sqlite",import.meta.url))) {
  const db = new DatabaseSync(database,{readOnly:true,timeout:5000});
  try {
    db.exec("BEGIN");
    // Match the original Windows/case semantics, including mixed separators
    // and historical aliases. Normalize *distinct* roots, not every task on
    // every tick. Both reads share the same transaction; no stale root cache.
    const key=resolve(cwd).toLowerCase();
    const roots=db.prepare("SELECT DISTINCT project_root FROM tasks WHERE project_root IS NOT NULL")
      .all().map(r=>r.project_root).filter(p=>typeof p==="string" && resolve(p).toLowerCase()===key);
    if(!roots.length)return [];
    if (portfolio) db.function("claim_key",token=>createHash("sha256").update(token).digest("hex"));
    const details=portfolio ? `t.project_root,t.session_id,t.session_policy_revision,t.base_commit,t.worktree_path,
      ${portfolio==="landing"?"t.workspace_kind,":""}
      t.guard_policy,t.owned_paths,t.input_context,t.acceptance,t.acceptance_results,
      t.pid,t.run_host_pid,
      (SELECT count(*) FROM run_claims c WHERE c.task_id=t.id) claim_count,
      (SELECT claim_key(token) FROM run_claims c WHERE c.task_id=t.id LIMIT 1) claim_key,
      (SELECT owner_pid FROM run_claims c WHERE c.task_id=t.id LIMIT 1) claim_owner_pid,` : "";
    return db.prepare(`SELECT ${details} t.id,t.status,t.phase,t.run_count,t.started_at,t.exit_code,
      (t.acceptance IS NOT NULL AND t.acceptance!='null') acceptance_configured,
      json_extract(t.acceptance_results,'$.run') check_run,
      json_extract(t.acceptance_results,'$.status') check_status,
      EXISTS(SELECT 1 FROM run_claims c WHERE c.task_id=t.id AND c.owner_pid IS NOT NULL) claimed
      FROM tasks t WHERE t.project_root IN (SELECT value FROM json_each(?))`).all(JSON.stringify(roots));
  } finally { db.close(); }
}

// signal owns its own gate and can synchronously start a dispatcher afterwards.
// Bind the check to its first commit only, never to start or ticket cleanup.
const commitChecks=new Map();
export function withQueueCommitCheck(file,check,run) {
  if (commitChecks.has(file)) throw Error("queue_commit_already_guarded");
  commitChecks.set(file,check);
  try { return run(); }
  finally { commitChecks.delete(file); }
}

// Serialize compare-and-retire with normal acquisition and release. Never
// break a critical section on a timeout.
export function queueGate(file, action) {
  const gate=file+".dispatcher.gate";
  const check=commitChecks.get(file);
  if (check) commitChecks.delete(file);
  for (let n=0;;n++) {
    try { mkdirSync(gate); break; }
    catch (error) {
      if (error.code!=="EEXIST" || n>=500) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);
    }
  }
  let failed=false;
  try {
    check?.();
    return action();
  }
  catch (error) { failed=true; throw error; }
  finally { releaseGate(gate,failed); }
}

function releaseGate(gate,failed) {
  try { rmdirSync(gate); }
  catch (error) { if (!failed) throw error; }
}

export async function exclusiveQueue(path, run, wake, faults) {
  const file = realpathSync(path);
  const lock = file + ".dispatcher.lock";
  const owner = JSON.stringify({pid:process.pid,token:wake?.nextToken ?? randomUUID()});
  let acquired=false,ready=false,saved,failed=false;
  const ownsLock = () => {
    try {
      const stat=lstatSync(lock);
      return stat.isFile() && stat.nlink===1 && readFileSync(lock,"utf8")===owner;
    }
    catch (error) { if (error.code==="ENOENT") return false; throw error; }
  };
  function verify(stage) {
    try {
      if (!ownsLock()) throw faults ? faults.fail(null,changedLock,stage) : Error(changedLock);
      if (readFileSync(file,"utf8")!==saved)
        throw faults ? faults.fail(null,changedQueue,stage) : Error(changedQueue);
    } catch (error) {
      throw faults ? faults.fail(error,"ownership_unverified",stage) : error;
    }
    try { wake?.check(); }
    catch (error) {
      const proof=proofReason(error);
      const reason=["wake_disabled","wake_changed"].includes(proof) ? proof : "permission_unverified";
      throw faults ? faults.fail(error,reason,stage) : error;
    }
  }
  try {
    // Handoff evidence can require Git and worker lookups. Only the final
    // compare-and-retire belongs under the same gate as queue commits.
    const confirm = wake?.acquire(lock);
    queueGate(file,()=>{
      if (wake) confirm();
      else if (lstatSync(file+".starting",{throwIfNoEntry:false})) throw Error("dispatcher_starting");
      if (!wake?.nextToken && lstatSync(file+".dispatcher.transfer",{throwIfNoEntry:false}))
        throw Error("dispatcher_starting");
      try { writeFileSync(lock,owner,{flag:"wx"}); }
      catch (error) {
        if (faults && error.code==="EEXIST") throw faults.fail(error,"dispatcher_lock_exists","lock");
        throw error;
      }
      acquired=true;
    });
    saved=readFileSync(file,"utf8");
    const handle = {
      faults,
      identity:createHash("sha256").update(owner).digest("hex"),
      get contents() { return saved; },
      check(stage="check") {
        if (faults?.primary) throw Error(generic);
        verify(stage);
      },
      saved(bytes) {
        saved=bytes;
        if (faults) verify("confirm");
      }
    };
    wake?.acquired(handle);
    ready=true;
    if (faults) faults.scope={phase:"dispatch"};
    const result=await run(file,handle);
    if (faults) handle.check();
    return result;
  } catch (error) {
    failed=true;
    if (!acquired && !wake && (error.code==="EEXIST" || error.message==="dispatcher_starting"))
      return {ok:false,error:"dispatcher_lock_exists",lock};
    if (faults) throw faults.fail(error);
    throw error;
  } finally {
    if(acquired)release();
  }
  function release() {
    if (faults) faults.scope={phase:"release"};
    try {
      const released=queueGate(file,()=>{
        if (!ownsLock()) {
          if (faults) throw faults.fail(null,changedLock,"release");
          return false;
        }
        if (ready && faults?.primary) wake?.recordFault?.(faults.primary,verify);
        wake?.beforeRelease?.(verify);
        unlinkSync(lock);
        return true;
      });
      if (released && ready && !failed && !wake?.committed) wake?.released();
    } catch (error) {
      if (!failed) throw faults ? faults.fail(error,"release_failed","release") : error;
    }
  }
}

const recoverable = new Set(["running","done","manual","blocked","failed"]);
function livePhase(row) {
  if (["running","queued","starting"].includes(row.status)) return "rework";
  if (row.status==="completed" && (row.check_run ?? row.acceptance?.run)===row.run_count &&
      ["running","pending"].includes(row.check_status ?? row.acceptance?.status)) return "acceptance";
}

// Read just the receipt fields in one snapshot, even after many manual recoveries.
export function withLandingRows(run) {
  const db = new DatabaseSync(fileURLToPath(new URL("./data/supervisor.sqlite",import.meta.url)),{readOnly:true,timeout:5000});
  try {
    db.exec("BEGIN");
    const get=db.prepare(`SELECT id,status,run_count,landed_at,landed_head,
      json_extract(acceptance_results,'$.run') check_run,
      json_extract(acceptance_results,'$.status') check_status FROM tasks WHERE id=?`);
    return run(id=>get.get(id));
  } finally { db.close(); }
}

// Do not issue a second worker or infer successful review from a test run.
export function reconcile(queue, lookup) {
  if (!lookup && queue.tasks.some(t=>recoverable.has(t.status) && (t.worker_id ?? t.result?.workerId)))
    return withLandingRows(get=>reconcile(queue,get));
  const holds=[];
  for(const task of queue.tasks) {
    if(!recoverable.has(task.status)) continue;
    const id=task.worker_id ?? task.result?.workerId;
    if(!id && task.status==="done" && !task.owned_paths?.length) continue;
    const row=id ? lookup(id) : null;
    if(row?.id===id && row?.landed_at && row.landed_head && !livePhase(row)) {
      Object.assign(task,{status:"landed",phase:"landed",landed_head:row.landed_head});
    } else if(task.status==="running") {
      holds.push({id:task.id,worker_id:id,status:row?.status ?? "unknown",action:"recover_by_id"});
    }
  }
  return holds;
}

export function queueSummary(queue) {
  const tasks=queue.tasks;
  const counts=Object.fromEntries(["pending","running","landed","done","failed","blocked"].map(
    s => [s,tasks.filter(t=>t.status===s).length]));
  const outstanding=unfinished(tasks);
  return {total:tasks.length,...counts,integrated:tasks.length>0 && counts.landed===tasks.length,
    needs_lead:outstanding.some(t=>["failed","blocked","done"].includes(t.status)),
    awaiting_lead:counts.done, max_awaiting_lead:queue.maxAwaitingLead ?? policy.maxAwaitingLead, outstanding,
    tasks:tasks.map(({id,status,error,worker_id})=>({id,status,error,worker_id}))};
}

// Signal an edge, not an empty level: reopening an unchanged queue must not
// wake the lead again. Never infer that another brief is safe to launch.
export function reserveDrop(previous,current) {
  const counts = new Map(previous.map(q=>[q.path,q.pending]));
  return current.filter(q=>q.running>0 && q.pending<=1 && q.pending<counts.get(q.path))
    .map(({path,pending})=>({path,pending}));
}

// One read-only handoff for the lead. Never advance a status from checks alone.
export function leadSnapshot(queue, lookup, dispatcher, now = Date.now()) {
  const rows = new Map();
  const missing = [];
  const tasks = queue.tasks.map(task => {
    const id = task.worker_id ?? task.result?.workerId;
    if (!id) return task;
    const row = lookup(id);
    if (!row || row.id !== id) { missing.push(task.id); return task; }
    rows.set(task.id, row);
    const phase=livePhase(row);
    if (task.status!=="landed" && phase)
      return task.status==="running" ? task : {...task,status:"running",phase};
    // A lead may finish an escalated worker outside the dispatcher. Only a
    // matching ID with both landing fields supersedes its old exception.
    return recoverable.has(task.status) && row.landed_at && row.landed_head
      ? {...task,status:"landed"} : task;
  });
  const counts = {};
  const active = [], lead = [], recheck = [], pending = [], exceptions = [];
  for (const t of tasks) {
    counts[t.status] = (counts[t.status] ?? 0) + 1;
    const r = rows.get(t.id);
    const details = {id:t.id,worker:r?.id,run:r?.run_count,db:r?.status,
      check:r?.check_run===r?.run_count ? r?.check_status : undefined};
    if (t.status==="running") active.push({...details,phase:t.phase});
    // A stale pass needs integration work, not another coder or a 'done' slot.
    // Do not promote old receipts or partially recorded landings.
    const stale = t.status==="blocked" && (t.error ?? t.result?.error)==="acceptance_stale_base" &&
      r?.status==="completed" && Number.isInteger(r.run_count) && details.check==="passed" &&
      !r.landed_at && !r.landed_head;
    if (stale || (t.status==="done" && (t.worker_id || t.result?.workerId))) {
      const handoff=Date.parse(t.finished_at ?? t.updated_at);
      const check=r?.status==="completed" && r.check_run===r.run_count && r.check_status==="passed"
        ? Date.parse(r.check_finished) : NaN;
      const time=Number.isFinite(check) && (!Number.isFinite(handoff) || check>handoff) ? check : handoff;
      const item={...details,minutes:Number.isFinite(time) ? Math.max(0, Math.floor((now-time)/60000)) : null};
      if (stale) recheck.push({...item,base:r.base_commit});
      else lead.push(item);
    }
    if (t.status==="pending") pending.push(t.id);
    if (["manual","blocked","failed"].includes(t.status)) exceptions.push(t.id);
  }
  for (const list of [lead,recheck]) list.sort((a,b)=>(b.minutes ?? -1)-(a.minutes ?? -1));
  const next=[];
  if (missing.length || (!dispatcher && active.length)) next.push("verify_existing_worker_ids");
  if (lead.length) next.push("inspect_oldest_and_integrate_or_return");
  if (recheck.length) next.push("recheck_on_current_base_and_review");
  const paused = queue.maxAwaitingLead != null && lead.length >= queue.maxAwaitingLead;
  if (pending.length<=1 && (active.length || lead.length)) next.push("prepare_independent_briefs_if_work_remains");
  if (pending.length && !paused && dispatcher===false && !active.length && !missing.length)
    next.push("check_base_preflight_and_restart_queue");
  if (exceptions.length) next.push("match_exceptions_to_TODO");
  return {dispatcher,counts,lead_limit:queue.maxAwaitingLead,paused_for_lead:paused,
    next,missing,lead,recheck,active,pending,exceptions};
}
