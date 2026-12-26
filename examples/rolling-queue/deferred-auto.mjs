import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { lookupBaseActivity, withLandingRows, proofReason, queueStep } from "./queue-state.mjs";
import { prepareBrief } from "./brief-tools.mjs";
import { gitSucceeded, probeRecords, requireProof, requireQuietIndex, validId } from "./deferred-admission.mjs";
import { advanceDeferredProbe, inspectDeferredProbe, pollDeferredProbe } from "./deferred-reprobe.mjs";
import { proveGraph, requiresGraph } from "./queue-cross.mjs";
import { read } from "./queue-wake.mjs";
import { dependencyIds, queueConflict, verifiedChecks } from "../../src/app/studio-wave.js";
import { integrationControl } from "./queue-integration.js";

const native = path=>typeof path==="string" && sep==="\\" ? path.replaceAll("/","\\") : path;
const workerId = task=>task.worker_id ?? task.result?.workerId;
const sha = value=>typeof value==="string" && /^[a-f0-9]{40}$/.test(value);
const unresolved = record=>record.state==="claimed" || record.state==="probing";
const temporary = /^(?:admission_stale_head|admission_git_unavailable|integration_in_progress|integration_state_unknown|preflight_unavailable|result_unavailable|dependency_not_ancestor|refresh_tree_changed|refresh_untracked)$/;

export function documentary(task) {
  return task.manual_check===true || /^(?:Удержание текущего пина Vendor \(без смены кода\)|Сверка updates · без выдачи кода)/iu.test(task.phase?.trim?.());
}

function canonical(cwd) {
  const path=native(cwd);
  return typeof path==="string" && isAbsolute(path) && resolve(path)===path &&
    realpathSync.native(path)===path && lstatSync(path).isDirectory();
}

function headAt(options,cwd) {
  requireProof(canonical(cwd),"unsafe_project");
  const git=options.admissionGit(cwd,["rev-parse","HEAD"]);
  const head=git?.stdout?.trim();
  requireProof(gitSucceeded(git) && sha(head),"admission_stale_head");
  return head;
}

// Only for the lead counter and recovery. Dependencies go through admission.
function landing(task,options,lookup) {
  const id=workerId(task);
  if (!id || documentary(task) || (task.result?.workerId!==undefined && task.result.workerId!==id)) return;
  try {
    const row=lookup?.(id);
    if (lookup && (row?.id!==id || !row.landed_at || !sha(row.landed_head) ||
        (row.status!==undefined && row.status!=="completed") ||
        (row.check_run!=null && row.run_count!=null && row.check_run!==row.run_count) ||
        (row.check_status!=null && row.check_status!=="passed"))) return;
    const reply=options.readAdmissionWorker({task_id:id,include:["status","result"]});
    const {status,result}=reply;
    const head=result?.landed?.head;
    const commands=result?.acceptance?.commands;
    if (reply.error || reply.task_id!==id || status?.id!==id || result?.task_id!==id ||
        status.status!=="completed" || native(status.project_root)!==native(task.cwd) ||
        result.exit_code!==0 || result.attention_reason || !result.landed?.at || !sha(head) ||
        (row && (row.landed_head!==head || (row.run_count!=null && row.run_count!==status.run_count) ||
          (row.check_run!=null && row.check_run!==status.run_count) ||
          (row.check_status!=null && row.check_status!=="passed"))) ||
        (task.landed_head!==undefined && task.landed_head!==head) ||
        (result.run_count!==undefined && result.run_count!==status.run_count) ||
        !Array.isArray(commands) || (task.acceptance && !equal(task.acceptance.commands,commands)) ||
        (task.result?.acceptance?.commands && !equal(task.result.acceptance.commands,commands)) ||
        !verifiedChecks({...result,run_count:status.run_count},{acceptance:{commands}})) return;
    const base=headAt(options,task.cwd);
    if (options.admissionGit(task.cwd,["merge-base","--is-ancestor",head,base])?.status===0 &&
        headAt(options,task.cwd)===base) return head;
  } catch { return; } // Unavailable proof retains the lead slot and ownership.
}

export function baseHead(options,cwd) {
  const head=headAt(options,cwd);
  const git=args=>options.admissionGit(cwd,args);
  const root=git(["rev-parse","--show-toplevel"]);
  const dir=git(["rev-parse","--absolute-git-dir"]);
  const path=native(dir?.stdout?.trim());
  requireProof(gitSucceeded(root) && native(root.stdout.trim())===native(cwd) &&
    gitSucceeded(dir) && canonical(path),"base_unverified");
  requireQuietIndex(git,path,head,"base_not_quiet");
  requireProof(headAt(options,cwd)===head,"base_not_quiet");
  return head;
}

function busyRow(row) {
  if (!row?.id || row.claimed || row.owner_pid!=null || row.claim_owner_pid!=null) return true;
  const terminal=["passed","failed","interrupted","cancelled"].includes(row.check_status);
  if (["failed","cancelled","lost","timed_out"].includes(row.status))
    return row.check_status!=null && !terminal && (row.check_run==null || row.check_run===row.run_count);
  if (row.status!=="completed" || row.exit_code!==0 || !Number.isInteger(row.run_count) ||
      row.run_count<1 || /rework|starting|queued|running|coding|retry/i.test(row.phase)) return true;
  if ([0,false].includes(row.acceptance_configured) && row.check_status==null && row.check_run==null)
    return /acceptance/i.test(row.phase);
  return !terminal || row.check_run!==row.run_count;
}

function footprint(key,{id,cwd,lane,owned_paths,read_paths}) {
  const data={key,id,cwd,...(lane===undefined ? {} : {lane}),owned_paths,read_paths};
  return {...data,checksum:createHash("sha256").update(JSON.stringify(data)).digest("hex")};
}

export function deferredAuto(file,queue,owner,options,settings,save) {
  const reservations=new Map();
  const submissions=new Map();
  const settled=new Set();
  const bases=new Map();
  const declined=new Set();
  const lookupActivity=settings.lookupBaseActivity ?? lookupBaseActivity;
  const wake=settings.wake;
  if (settings.snapshot) options.snapshot=settings.snapshot;
  const independent=settings.independentFlow===true;
  const paused=cwd=>bases.has(native(cwd)) || wake?.held(cwd);
  const stopped=()=>settings.signal?.aborted===true;
  let waiting=false;
  let delay=250;

  function check() {
    owner.check();
    requireProof(!stopped(),"auto_stopped");
  }

  const integration=independent && wake?.integrationView
    ? integrationControl({file,queue,owner,check,wake,lookupActivity,paused,baseHead}) : null;
  const integrationBoundary=task=>requireProof(!integration?.blocks(task),"integration_reserved");
  if (integration) owner.integration=integration;

  function reconcile(tasks,initial=false) {
    if (wake) return [];
    const holds=[];
    let changed=false;
    let lookup=settings.lookupLanding;
    if (!lookup && !settings.readAdmissionWorker && tasks.some(workerId)) {
      const rows=new Map();
      try {
        withLandingRows(get=>{
          for (const task of tasks) {
            const id=workerId(task);
            if (id && !documentary(task) && task.status!=="landed") rows.set(id,get(id));
          }
        });
      } catch { rows.clear(); } // No reliable snapshot: none of the lead slots can be released.
      lookup=id=>rows.get(id);
    }
    for (const task of tasks) {
      if (documentary(task) || !(initial ? ["running","done","manual","blocked","failed"] : ["done"]).includes(task.status)) continue;
      const head=landing(task,options,lookup);
      if (head) {
        Object.assign(task,{status:"landed",phase:"landed",landed_head:head});
        changed=true;
      } else if (task.status==="running") {
        holds.push({id:task.id,worker_id:workerId(task),action:"recover_by_id"});
      }
    }
    if (changed) save();
    return holds;
  }

  function dependencies(task,inspecting=false) {
    if (wake?.graph(task)) return true;
    if (!wake && task.depends_on?.length) {
      try {
        if (!validId(task.id)) return false;
        const doc=read(join(file+".approvals",task.id+".json"));
        if (doc.id!==task.id || doc.approved!==true || native(doc.queue)!==file) return false;
        if (requiresGraph(queue,task,doc)) {
          if (task.brief!==undefined && native(task.brief)!==native(doc.brief)) return false;
          const plan=read(doc.brief);
          const cross=proveGraph(file,queue,task,plan,doc,headAt(options,plan.cwd),{
            snapshot:settings.snapshot,git:options.admissionGit,cli:(tool,args)=>options.readAdmissionWorker(args)
          });
          return !task.admission || task.admission.graph_sha256===cross.key;
        }
      } catch { return false; }
    }
    const visiting=new Set(), visited=new Set();
    const visit=row=>{
      if (visiting.has(row)) return false;
      if (visited.has(row)) return true;
      visiting.add(row);
      const ids=dependencyIds(row);
      if ((row.depends_on!=null && !Array.isArray(row.depends_on) && typeof row.depends_on!=="string") ||
          new Set(ids).size!==ids.length) return false;
      for (const id of ids) {
        const parent=queue.tasks.find(t=>t.id===id);
        // A documentary pin needs a CROSS proof, never a status shortcut.
        if (!parent || documentary(parent) || parent.status!=="landed" ||
            (wake && !(inspecting ? wake.indexed(parent) : wake.proven(parent))) || !visit(parent)) return false;
      }
      visiting.delete(row);
      visited.add(row);
      return true;
    };
    return visit(task);
  }

  function guardRequest(request) {
    check();
    for (const {id} of request.entries) {
      const task=queue.tasks.find(row=>row.id===id);
      requireProof(task && !documentary(task) && dependencies(task),"dependency_unverified");
      integrationBoundary(task);
    }
  }

  function restore(slots) {
    for (const base of queue.auto_bases ?? []) {
      const cwd=native(base.cwd);
      requireProof(canonical(cwd) && queue.tasks.some(t=>native(t.cwd)===cwd) && !bases.has(cwd),"base_unknown_project");
      bases.set(cwd,{cwd,lease:randomUUID(),phase:"draining"});
    }
    for (const record of probeRecords(queue).filter(unresolved)) {
      const task=queue.tasks.find(t=>t.id===record.id);
      const saved=queue.auto_reservations?.find(item=>item.key===record.key);
      const valid=saved && saved.id===task?.id && equal(saved,footprint(record.key,saved)) &&
        saved.cwd && saved.lane===task.lane && Array.isArray(saved.owned_paths) && saved.owned_paths.length &&
        Array.isArray(saved.read_paths) && (!task.cwd || native(task.cwd)===native(saved.cwd)) &&
        (!task.owned_paths || equal(task.owned_paths,saved.owned_paths)) &&
        (!task.read_paths || task.read_paths.every(path=>saved.read_paths.includes(path)));
      const paths=valid ? [saved] : [task,saved].filter(Boolean).map(row=>({cwd:row.cwd || saved?.cwd,lane:row.lane}));
      reservations.set(record.key,{task,paths,lease:slots.start(Symbol(record.key))});
      if (independent && record.state==="claimed")
        throw owner.faults.fail(null,"probe_submission_unknown",null,
          {phase:"restore",id:task?.id,commit:"possible"});
    }
  }

  function conflicts(candidate) {
    return [...reservations.values()].some(({paths})=>!paths.length ||
      paths.some(row=>!row.cwd || queueConflict(row,candidate)));
  }

  function saveFootprint(entry) {
    const records=probeRecords(queue);
    const retained=(queue.auto_reservations ?? []).filter(item=>records.some(row=>row.key===item.key && unresolved(row)));
    if (entry) retained.push(entry);
    queue.auto_reservations=retained;
    save();
  }

  async function poll() {
    // Progress skips the dispatcher's wait/race. Let already resolved receipts
    // publish their results without waiting for any outstanding submission.
    if (submissions.size) await Promise.resolve();
    for (const result of settled) submitted(result);
    for (const [key,item] of reservations) {
      if (stopped()) return;
      if (submissions.has(key)) continue;
      const record=probeRecords(queue).find(row=>row.key===key);
      if (record?.state!=="probing" || !item.task || documentary(item.task) ||
          // A previous, bound submission still owns a slot even when its
          // eligibility changes. Polling validates the original receipt,
          // not permission to launch code. candidates() gates that below.
          (wake && !wake.bound(item.task))) continue;
      let step;
      try { step=pollDeferredProbe(file,queue,item.task,options,owner,record); }
      catch (error) {
        owner.check();
        if (!proofReason(error)) throw error;
        continue;
      }
      owner.check();
      if (step.state!=="passed" && step.state!=="failed") continue;
      reservations.delete(key);
      item.lease.finish();
    }
  }

  function startProbe(task,action,slots,beforeLaunch) {
    check();
    const current=inspectDeferredProbe(file,queue,task,options,owner);
    if (current.state!=="needs_probe" || current.key!==action.key || !equal(current.candidate,action.candidate)) {
      declined.add(task.id);
      if (current.candidate || temporary.test(current.reason)) waiting=true;
      return false;
    }
    check();
    const {key,candidate}=current;
    if (beforeLaunch?.(candidate,false)===false) return false;
    const lease=slots.start(Symbol(key));
    const entry=footprint(key,candidate);
    saveFootprint(entry);
    reservations.set(key,{task,paths:[entry],lease});
    const beforeProbe=payload=>{
      check();
      if (wake?.beforeProbe(task,payload)===false) return false;
      requireProof(probeRecords(queue).some(row=>row.key===key && row.state==="claimed") &&
        native(payload.cwd)===native(entry.cwd) && equal(payload.owned_paths,entry.owned_paths),"probe_version_changed");
      beforeLaunch?.(candidate,true);
    };
    const promise=advanceDeferredProbe(file,queue,task,{...options,beforeProbe},owner)
      .then(step=>{
        const result={submission:key,step};
        settled.add(result);
        return result;
      });
    submissions.set(key,promise);
    return true;
  }

  function submitted(result) {
    owner.check();
    if (!settled.delete(result)) return;
    const {submission,step}=result;
    submissions.delete(submission);
    const {task,lease}=reservations.get(submission);
    const records=probeRecords(queue);
    if (step.reason==="admission_io_failed_check_queue" ||
        records.some(row=>row.id===task.id && unresolved(row) && row.key!==submission))
      throw owner.faults.fail(null,"probe_persistence_failed_check_queue",null,
        {phase:"probe_submit",id:task.id,commit:"unknown"});
    // Admission can decline before a claim is written. A missing row during
    // later polling is never evidence that a submitted probe has stopped.
    if (!records.some(row=>row.key===submission) &&
        (step.state==="ready" || (step.state==="held" && step.reason!=="probe_submission_unknown"))) {
      if (step.reason==="probe_reservation_changed") {
        waiting=true;
      } else queueStep(owner,{id:task.id,phase:"probe_release",commit:"before_send"},()=>saveFootprint());
      reservations.delete(submission);
      lease.finish();
    }
  }

  // A legacy pending row is not a receipt. Present its registration to the
  // same verifier without publishing a transition for an unapproved row.
  function inspectLegacy(task,inspection,unavailable) {
    const registration={...task,status:"deferred",phase:task.phase ?? "pending",auto_legacy:true};
    if (!registration.model || !registration.runner || !registration.cwd || !registration.owned_paths?.length) {
      try {
        const plan=prepareBrief(registration,JSON.parse(readFileSync(task.brief,"utf8")));
        if (!queue.tasks.some(row=>native(row.cwd)===native(plan.cwd))) return {state:"held"};
      } catch { return {state:"held"}; }
      if (unavailable(registration)) return {state:"held"};
    }
    const view={...queue,tasks:queue.tasks.map(row=>row===task ? registration : row)};
    const action=inspectDeferredProbe(file,view,registration,inspection,owner);
    return {...action,registration};
  }

  function admit(task,action,slots,promote,beforeLaunch) {
    if (action.state==="restored") return true;
    const index=queue.tasks.indexOf(task);
    if (action.registration) queue.tasks[index]=action.registration;
    let accepted=false;
    try {
      if (action.state==="needs_probe") {
        accepted=startProbe(queue.tasks[index],action,slots,beforeLaunch);
      } else {
        promote(action.request);
        accepted=true;
      }
      return accepted;
    } finally {
      if (!accepted && action.registration) queue.tasks[index]=task;
    }
  }

  function candidates(awaiting,actions,room,active,decide,stream=false) {
    if (!declined.size) waiting=false;
    const busy=[...active,...awaiting];
    const replies=new Map();
    const inspection={...options,...(independent ? {authorize:wake.inspectApproval} : {}),readAdmissionWorker(args) {
      const key=JSON.stringify([args.task_id,args.include]);
      if (!replies.has(key)) {
        try { replies.set(key,{reply:options.readAdmissionWorker(args)}); }
        catch (error) { replies.set(key,{error}); }
      }
      const entry=replies.get(key);
      if (entry.error) throw entry.error;
      return entry.reply;
    }};
    const unavailable=task=>paused(task.cwd) || conflicts(task) || integration?.blocks(task) ||
      busy.some(row=>queueConflict(row,task));
    let changed=false;
    let inspecting=!!decide && !room;
    const inspect=task=>queueStep(owner,{phase:"candidate",id:task.id,commit:"before_send"},()=>{
      if (!["deferred","pending"].includes(task.status)) return task;
      const skip=()=>task.status==="pending" ? {...task,status:"held"} : task;
      if ((!room && !inspecting) || stopped() || declined.has(task.id) || documentary(task) || paused(task.cwd) ||
          (decide && (task.followup_of!==undefined || task.execution_checkpoint!==undefined)) ||
          (wake && !wake.allowed(task)) ||
          (task.lane && busy.some(row=>row.lane===task.lane)) ||
          (task.cwd && task.owned_paths?.length && unavailable(task)) || !dependencies(task,independent)) return skip();
      let candidate=task;
      if (task.status==="deferred" || !Object.hasOwn(task,"admission")) {
        const action=task.status==="pending" ? inspectLegacy(task,inspection,unavailable)
          : inspectDeferredProbe(file,queue,task,inspection,owner);
        owner.check();
        if (!action.candidate) {
          if ((task.status==="pending" || task.auto_legacy) &&
              ["brief_changed","context_changed","refresh_tree_changed","refresh_untracked","approval_unavailable",
                "dependency_unverified","dependency_not_ancestor","registration_mismatch"].includes(action.reason) &&
              task.admission_error!==action.reason) {
            task.admission_error=action.reason;
            changed=true;
          }
          if (temporary.test(action.reason) || (action.reason==="preflight_not_passed" &&
              [...replies.values()].some(entry=>entry.reply?.preflight?.terminal===false))) waiting=true;
          return skip();
        }
        actions.set(task.id,action);
        candidate={...action.candidate,status:"pending"};
      }
      if (unavailable(candidate)) return skip();
      if (decide) {
        wake.selectPortfolio(candidate,inspection.readAdmissionWorker);
        const decision=decide(candidate);
        if (!decision.canProbe) return skip();
        if (!room || !decision.canStart) {
          waiting=true;
          inspecting=false;
          return skip();
        }
      }
      busy.push(candidate);
      room--;
      const unresolved=dependencyIds(candidate).filter(id=>queue.tasks.find(t=>t.id===id)?.status!=="landed");
      if (unresolved.length) {
        // selectReadyQueueTasks only sees this view. admit restores the
        // registered object before promotion, recheck, or any effect.
        if (!actions.has(task.id)) actions.set(task.id,{state:"restored"});
        return {...candidate,depends_on:candidate.depends_on.filter(id=>!unresolved.includes(id))};
      }
      return candidate;
    });
    // Rolling dispatch consumes one projection at a time. Hide every other
    // pending row from the selector; it has not been checked in this turn.
    // The busy set above spans the whole pass, including held probe paths.
    if (stream) return (function* () {
      const view=queue.tasks.map(row=>row.status==="pending" ? {...row,status:"held"} : row);
      for (let index=0;index<view.length && room>0 && !stopped();index++) {
        const candidate=inspect(queue.tasks[index]);
        if (changed) { save(); changed=false; }
        if (candidate.status!=="pending") continue;
        const prior=view[index];
        view[index]=candidate;
        yield view;
        view[index]=prior;
      }
    })();
    const candidates=queue.tasks.map(inspect);
    if (changed) save();
    return candidates;
  }

  function refreshBase(base) {
    const {cwd,lease}=base;
    const local=queue.tasks.filter(t=>native(t.cwd)===cwd && !documentary(t));
    const running=local.filter(t=>["running","issuing"].includes(t.status) || t.result?.issuance_unknown===true);
    const awaiting=local.filter(t=>t.status==="done").map(workerId).filter(Boolean);
    const active=new Set(running.map(workerId).filter(Boolean));
    const probes=[...reservations.entries()].filter(([,item])=>!item.paths.length ||
      item.paths.some(row=>!row.cwd || native(row.cwd)===cwd));
    for (const [key] of probes) {
      const id=probeRecords(queue).find(row=>row.key===key)?.probe_id;
      if (id) active.add(id);
    }
    let phase="draining",head=null;
    try {
      head=baseHead(options,cwd);
      const rows=lookupActivity(cwd);
      requireProof(Array.isArray(rows),"base_unverified");
      const busy=rows.filter(busyRow);
      for (const row of busy) if (row?.id) active.add(row.id);
      if (!running.length && !probes.length && !busy.length && headAt(options,cwd)===head) phase="held";
    } catch { phase="draining"; }
    return {cwd,lease,head,phase,active:[...active],awaiting};
  }

  function publishBases() {
    const current=[...bases.values()];
    if (!equal(current,queue.auto_bases)) {
      queue.auto_bases=current;
      save();
    }
  }

  function refreshControls() {
    for (const [cwd,base] of bases) bases.set(cwd,refreshBase(base));
    if (bases.size) publishBases();
    integration?.refresh();
  }
  function handleRequest(request) {
    check();
    if (typeof request.kind==="string" && request.kind.includes("integration"))
      return integration ? integration.control(request) : {error:"base_not_enabled"};
    const cwd=native(request.cwd);
    if (!queue.tasks.some(t=>native(t.cwd)===cwd && !documentary(t) && (!wake || wake.bound(t))) || !canonical(cwd))
      return {error:"base_unknown_project"};
    const base=bases.get(cwd);
    if (request.kind==="hold") {
      if (integration?.mutating(cwd)) return {error:"base_not_quiet"};
      const current=refreshBase(base ?? {cwd,lease:randomUUID()});
      bases.set(cwd,current);
      publishBases();
      return current;
    }
    if (request.kind!=="release" || !base || base.lease!==request.lease) return {error:"base_invalid_lease"};
    if (base.phase!=="held") return {error:"base_not_quiet"};
    if (!independent) reconcile(queue.tasks.filter(t=>native(t.cwd)===cwd));
    const current=refreshBase(base);
    if (current.phase!=="held") {
      bases.set(cwd,current);
      publishBases();
      return {error:"base_not_quiet"};
    }
    bases.delete(cwd);
    publishBases();
    return {...current,phase:"released"};
  }
  function boundaryControls(requests) {
    refreshControls();
    for (const respond of requests) respond(handleRequest);
    owner.check();
  }
  async function controls(requests) {
    refreshControls();
    for (const respond of requests) await respond(handleRequest);
    owner.check();
    return integration?.takeChange();
  }

  return {
    check,stopped,reconcile,restore,poll,guardRequest,controls,boundaryControls,submissions,submitted,candidates,
    defer(id) {
      declined.add(id);
      waiting=true;
    },
    admit(task,action,...args) {
      return queueStep(owner,{phase:action.state==="needs_probe" ? "probe_claim" : "promote",
        id:task.id,commit:"before_send"},()=>{
        try { return admit(task,action,...args); }
        catch (error) {
          owner.check();
          const reason=proofReason(error);
          if (!reason || ["session_unavailable","wake_changed","wake_disabled","binding_unavailable"].includes(reason))
            throw error;
          declined.add(task.id);
          if (temporary.test(reason)) waiting=true;
          return false;
        }
      });
    },
    get count() { return reservations.size; },
    get receiptReady() { return settled.size>0; },
    probeClaims() {
      return [...reservations].flatMap(([key,item])=>{
        const record=probeRecords(queue).find(row=>row.key===key);
        const paths=item.paths.length ? item.paths : [{}];
        return paths.map(path=>({...path,id:record.id,worker_id:record.probe_id,kind:"probe"}));
      });
    },
    paused,integrationBoundary,
    allow(task) { return Object.hasOwn(task,"admission") && !paused(task.cwd) && !documentary(task) && dependencies(task); },
    keepWaiting(awaiting) { return waiting || awaiting.length || bases.size || reservations.size || integration?.pending() || wake?.waiting(); },
    backoff(event) {
      declined.clear();
      delay=event ? 250 : Math.min(5000,delay*2);
      return delay;
    }
  };
}
