import { preflightFromBrief } from "./brief-tools.mjs";
import { proofReason, queueStep, saveQueue } from "./queue-state.mjs";
import {
  admissionError, checkDeferredRow, inspectAdmission, pollProbe, probeRecords,
  requireProof, validReceiptId
} from "./deferred-admission.mjs";

export function probeStarter(cli) {
  return async payload => {
    const receipt = await cli("preflight_worker",payload);
    requireProof(!receipt?.error && receipt?.ok!==false && validReceiptId(receipt?.id),
      "probe_submission_unknown");
    return receipt.id;
  };
}

function outstanding(queue,task,options,owner) {
  checkDeferredRow(queue,task,options,owner);
  const active = probeRecords(queue).filter(row=>row.id.toLowerCase()===task.id.toLowerCase() &&
    (row.state==="claimed" || row.state==="probing"));
  requireProof(active.length<=1 && active[0]?.state!=="claimed", "probe_submission_unknown");
  return active[0];
}

function probing(record) {
  return {state:"probing",key:record.key,probeId:record.probe_id};
}

function inspect(file,queue,task,options,owner) {
  const checked = inspectAdmission(file,queue,task,options,owner);
  if (checked.state==="ready") return checked;
  return {state:"needs_probe",candidate:checked.candidate,key:checked.key};
}

export function inspectDeferredProbe(file,queue,task,options,owner) {
  try {
    const active = outstanding(queue,task,options,owner);
    return active ? probing(active) : inspect(file,queue,task,options,owner);
  } catch (error) {
    const reason=proofReason(error);
    if (owner.faults && (!reason || ["session_unavailable","wake_changed","wake_disabled"].includes(reason)))
      throw owner.faults.fail(error);
    return {state:"held",reason:admissionError(error)};
  }
}

// Rebuild from the live queue even after an asynchronous receipt. Never restore
// a pre-await copy of another task or of its probe history.
function persist(file,queue,owner,previous,next,confirm) {
  owner.check();
  const records = probeRecords(queue);
  if (previous) {
    requireProof(records.includes(previous), "probe_history_changed");
  } else {
    requireProof(!records.some(row=>row.key===next.key ||
      (row.id===next.id && ["claimed","probing"].includes(row.state))), "probe_already_claimed");
  }
  const updated = previous ? records.map(row=>row===previous ? next : row) : [...records,next];
  probeRecords({deferred_probes:updated});
  const changes = {deferred_probes:updated};
  if (previous?.state==="probing" && queue.auto_reservations!==undefined)
    changes.auto_reservations = queue.auto_reservations.filter(item=>item.key!==previous.key);
  // Only the initial claim carries inspectAdmission's read-only file/HEAD
  // fence. A probe launch never runs as part of the retry.
  saveQueue(file,{...queue,...changes},owner,confirm,{recheckOnBusy:!previous});
  Object.assign(queue,changes);
}

// A terminal receipt retires its footprint in the same commit. It grants no
// permission to issue work, even when the probe passed.
export function pollDeferredProbe(file,queue,task,options,owner,expected) {
  const active = outstanding(queue,task,options,owner);
  if (expected) requireProof(active===expected && active.id===task.id,"probe_history_changed");
  if (!active) return;
  const scope={phase:"probe_poll",id:task.id,worker_id:active.probe_id,commit:"confirmed"};
  return queueStep(owner,scope,()=>{
    let state;
    try { state=pollProbe(options,active); }
    catch (error) {
      if (!proofReason(error)) throw error;
      return {state:"held",reason:admissionError(error)};
    }
    owner.check();
    if (state==="probing") return probing(active);
    scope.run=1; // pollProbe proves the terminal first attempt.
    persist(file,queue,owner,active,{...active,state});
    return {state,key:active.key,probeId:active.probe_id};
  });
}

export async function advanceDeferredProbe(file,queue,task,options,owner) {
  const scope={phase:"probe_claim",id:task.id,commit:"before_send"};
  try {
    const polled = pollDeferredProbe(file,queue,task,options,owner);
    if (polled) return polled.state==="passed" || polled.state==="failed"
      ? inspectDeferredProbe(file,queue,task,options,owner) : polled;

    const checked = inspectAdmission(file,queue,task,options,owner);
    if (checked.state==="ready") return checked;
    const {claim,plan,approved} = checked;
    const payload = preflightFromBrief(plan,approved.refresh.probe_commands);
    requireProof(typeof options.startAdmissionProbe==="function", "probe_starter_required");
    persist(file,queue,owner,null,claim,checked.confirm);
    owner.check();
    if (options.beforeProbe?.(payload)===false) {
      // This synchronous refusal is strictly before startAdmissionProbe.
      // Drop only this invocation's still-unsent claim and its footprint,
      // atomically. After a crash or any ambiguous send, never infer refusal.
      owner.check();
      const records=probeRecords(queue);
      requireProof(records.includes(claim) && claim.state==="claimed" && !claim.probe_id,"probe_history_changed");
      const changes={deferred_probes:records.filter(row=>row!==claim)};
      if (queue.auto_reservations!==undefined)
        changes.auto_reservations=queue.auto_reservations.filter(item=>item.key!==claim.key);
      saveQueue(file,{...queue,...changes},owner);
      Object.assign(queue,changes);
      return {state:"held",reason:"probe_reservation_changed",key:claim.key};
    }
    Object.assign(scope,{phase:"probe_submit",commit:"possible"});
    let id;
    try {
      id = await options.startAdmissionProbe(payload);
      requireProof(validReceiptId(id) && id!==approved.preflight_id &&
        !task.admission_history?.some(item=>item.preflight_id===id) &&
        !probeRecords(queue).some(row=>row.probe_id===id) &&
        !queue.tasks.some(row=>row.worker_id===id || row.result?.workerId===id),"probe_submission_unknown");
    } catch (error) {
      if (owner.registeredOnly) owner.faults.fail(error,"probe_submission_unknown",null,scope);
      return {state:"held",reason:"probe_submission_unknown",key:claim.key};
    }
    Object.assign(scope,{phase:"probe_receipt",commit:"id_received",worker_id:id});
    const started = {...claim,state:"probing",probe_id:id};
    queueStep(owner,scope,()=>persist(file,queue,owner,claim,started));
    owner.probeReceived?.(task,started);
    return probing(started);
  } catch (error) {
    if (owner.faults && (!proofReason(error) || probeRecords(queue).some(row=>row.id===task.id && row.state==="claimed")))
      owner.faults.fail(error,undefined,null,scope);
    return {state:"held",reason:admissionError(error)};
  }
}
