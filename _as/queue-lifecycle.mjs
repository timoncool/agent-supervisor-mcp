// The dispatcher owns all transitions. Helpers only do one slow operation,
// return a receipt, and exit. Provider work and integration tests never hold
// the branch lease. Refresh of the real worker always precedes a new attempt.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { renameSync, unlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { managedAttempt, openCycleJob, inputReceipt, inputEdge, inputPath, inputFiles, inputLinks } from "./queue-cycle-task.mjs";
import { digest, native, present, privateDir, read, workerId } from "./queue-wake.mjs";
import { unlockPressure } from "../src/domain/unlock-order.js";
import { routePool } from "./queue-capacity.mjs";

const terminal=new Set(["landed","escalated","held","observing"]);
const retryable=/^(?:preparation_stale|worker_active|cycle_attempt_changed|cycle_identity_changed|target_changed|dispatcher_changed|automation_changed|dirty_target|session_unavailable|delivery_already_recorded|diagnosis_unavailable|transport_unconfirmed|review_timeout|review_provider_failed|resume_unconfirmed|cycle_helper_closed)/;
const journalVersion=1;

export function startAttempt(task,prior,policy) {
  const worker=workerId(task),run=task.run;
  const related=prior?.version===journalVersion && prior.id===task.id && prior.worker===worker &&
    prior.contract===task.admission.brief_sha256 && prior.policy===policy.digest;
  if(related && prior.run===run){
    // Revalidate the whole chain once. The old refusal happened before
    // resume_worker, so the original issue and the run must stay pinned.
    if(prior.phase==="escalated" && prior.failed_stage==="repair" && prior.reason==="context_changed" &&
       prior.issue && prior.errors>=policy.retries && !prior.rechecked_input_chain)
      return {...prior,phase:"repair",after:0,errors:policy.retries-1,rechecked_input_chain:true};
    // Old dispatchers charged changed input errors to the author's repair
    // budget and overwrote the findings. No new run was started. Recover
    // the exact attempt from SQL/review once, retaining the old failure.
    if(!prior.recovered_context && (prior.phase==="repair" ||
      prior.phase==="escalated" && prior.failed_stage==="repair") &&
      /^error\ncontext source changed: /.test(prior.reason??"") && prior.errors>0)
      return {version:journalVersion,policy:policy.digest,id:task.id,worker,run,contract:prior.contract,
        phase:"review",returns:prior.returns,errors:0,after:0,
        recovered_context:{reason:prior.reason,errors:prior.errors,at:prior.updated_at,reviewed:prior.reviewed}};
    // A refused replay never consumed a new author attempt. Recover only
    // those exact historical failures, once, with the original findings.
    if(prior.phase==="escalated" && prior.failed_stage==="repair" && !prior.return_conflict &&
       prior.errors>=policy.retries && prior.issue && /^rebase_conflict\n/.test(prior.reason??""))
      return {...prior,phase:"repair",after:0,errors:0,return_conflict:true};
    // The first draft implementation only supported clean tracked changes.
    // Allow one more host operation when either the prerequisite or the
    // actual reviewed integration conflict can still be identified.
    const input=prior.supplied_input;
    const refused=/^rebase_conflict\nreplaying the worker's commits onto ([a-f0-9]{12}) hit a conflict; the worktree is back as it was\n[^\n]+$/.exec(prior.reason??"");
    const reviewed=prior.reviewed;
    const knownSource=input ? prior.blocker && /^[a-f0-9]{40}$/.test(input.head??"") &&
      input.head.slice(0,12)===refused?.[1] :
      prior.conflict===true && /^integration_conflict\n[a-f0-9]{40}\n/.test(prior.issue??"") &&
      reviewed?.run===run && reviewed.base===task.base_commit &&
      [reviewed.base,reviewed.head,reviewed.tree].every(value=>/^[a-f0-9]{40}$/.test(value)) &&
      /^[a-f0-9]{64}$/.test(reviewed.report_sha256);
    if(prior.phase==="escalated" && prior.failed_stage==="repair" && prior.return_conflict===true &&
       !prior.recovered_draft && prior.errors>=policy.retries && prior.issue && refused && knownSource)
      return {...prior,phase:"repair",after:0,errors:policy.retries-1,
        recovered_draft:{reason:prior.reason,errors:prior.errors,at:prior.updated_at}};
    if(prior.phase==="escalated" && prior.returns>=policy.retries && !prior.errors &&
       prior.reason && prior.reason!=="explicit_hold" && !prior.diagnoses)
      return {...prior,phase:"diagnose",issue:prior.issue??prior.reason,after:0};
    return prior;
  }
  if(related && prior.run>run)throw Error("cycle_run_regressed");
  const returns=related ? prior.returns+Number(prior.phase==="observing" || prior.phase==="repair") : 0;
  return {version:journalVersion,policy:policy.digest,id:task.id,worker,run,contract:task.admission.brief_sha256,
    ...(related && (prior.supplied_input || prior.seen_input) ?
      {seen_input:prior.supplied_input??prior.seen_input} : {}),
    ...(related && prior.empty_streak ? {empty_streak:prior.empty_streak} : {}),
    ...(related && prior.empty_output ? {empty_output:prior.empty_output} : {}),
    ...(related && prior.fault ? {fault:prior.fault,fault_streak:prior.fault_streak} : {}),
    phase:"review",returns,errors:0,after:0,...(related && prior.diagnoses ?
      {diagnoses:prior.diagnoses,diagnosed_at:prior.diagnosed_at} : {})};
}

export function advanceCycle(previous,result,policy,now=Date.now()) {
  const {token,started_at,step,step_at,...old}=previous;
  const {retry,...change}=result;
  const state={...old,...change,updated_at:new Date(now).toISOString(),after:0,errors:0};
  if(state.phase!=="review")delete state.review_queued_at;
  if(change.phase==="prepare" && !change.branch_review)delete state.branch_review;
  const reason=String(change.reason??"").slice(0,8000);
  if(reason)state.reason=reason;
  else if(change.phase!=="repair")delete state.reason;
  if(state.phase==="repair") {
    if(!retry)state.issue=reason;
    else state.issue=old.issue??old.reason;
  } else if(state.phase!=="diagnose")delete state.issue;
  if(retry){
    if(reason==="explicit_hold")return {...state,phase:"held"};
    const transient=retryable.test(reason);
    const n=old.errors+1;
    state.errors=n;
    if(!transient && n>=policy.retries)return {...state,phase:"escalated",failed_stage:old.phase};
    state.after=now+Math.min(60000,500*2**Math.min(7,n-1));
    return state;
  }
  // A concrete failed test is not a new review. Keep the same failure
  // across resume receipts. A different cause, or a successful check, must
  // immediately drop the delay. A transport retry never spends this budget.
  if(state.phase==="repair" && (old.phase==="review" || old.phase==="prepare") &&
      /^(?:Acceptance: |integration_failed\n|outside_owned_paths\b)/m.test(reason)) {
    // Only normalize Vitest's own paired footer below the result totals.
    // Keep assertion text, command, counts and original evidence intact.
    const signature=reason.replace(/\r\n/g,"\n").replace(
      /^([ \t]*Test Files[ \t]+[^\n]+\n[ \t]*Tests[ \t]+[^\n]+)\n[ \t]*Start at[ \t]+\d{2}:\d{2}:\d{2}\n[ \t]*Duration[ \t]+\d+(?:\.\d+)?s \((?:[a-z]+ \d+(?:\.\d+)?%(?:, )?)+\)[ \t]*$/gm,
      "$1");
    state.fault=digest(signature.replace(/\b\d+(?:\.\d+)?\s*(ms|seconds?)\b/g,"<$1>"));
    state.fault_streak=old.fault===state.fault ? (old.fault_streak??0)+1 : 1;
  }else if(old.phase==="review" && state.phase==="repair" && (change.reviewed?.tree || change.rejected_tree)){
    // Changing words in a review is not progress when the submitted Git
    // tree is byte-identical. Use the existing diagnosis/backoff policy.
    state.fault=digest("review:"+(change.reviewed?.base??change.rejected_base)+":"+(change.reviewed?.tree??change.rejected_tree));
    state.fault_streak=old.fault===state.fault ? (old.fault_streak??0)+1 : 1;
  }else if(old.phase==="review" || ["prepare","publish","landed"].includes(state.phase)){
    delete state.fault;
    delete state.fault_streak;
  }
  const rejectedRepeat=old.phase==="review" && old.run>1 && old.returns>0 &&
    change.unchanged_from===old.run-1 && !!change.negative_sha256;
  const emptyReview=state.phase==="repair" && old.phase==="review";
  const stalled=emptyReview && !!change.empty_output;
  const sameOutput=stalled && change.empty_output===old.empty_output;
  if(emptyReview || ["prepare","publish","landed"].includes(state.phase)){
    if(!stalled)delete state.empty_output;
    if(stalled)state.empty_streak=sameOutput ? (old.empty_streak??0)+1 : 1;
    else if(emptyReview && /^no_delivery(?:$|[:\n])/.test(reason))state.empty_streak=old.empty_output ? 1 : (old.empty_streak??0)+1;
    else delete state.empty_streak;
  }
  const needsDiagnosis=stalled && state.returns>0 && (!sameOutput || !state.diagnoses);
  if(state.phase==="repair" && (needsDiagnosis || rejectedRepeat || state.returns-(state.diagnosed_at??0)>=policy.retries)) {
    state.failed_stage=old.phase;
    state.phase="diagnose";
    if(state.diagnoses && !needsDiagnosis)state.after=now+Math.min(60000,1000*2**Math.min(6,state.diagnoses));
  }
  if(state.phase==="repair" && state.diagnoses && state.fault_streak>=policy.retries) {
    // Give the first specialist's proposed fix an immediate try. Subsequent
    // identical failures cannot continuously displace independent work.
    if(old.phase!=="diagnose" || state.diagnoses>1)
      state.after=now+Math.min(1800000,60000*2**Math.min(5,state.fault_streak-policy.retries));
  }
  // An experiment can legitimately retain the pin. Never create an empty
  // merge or spend every free turn asking the author for the identical diff.
  // A specialist still gets the first escalation without delay. Back off
  // subsequent empty attempts only, without holding any resource or seat.
  // Charge the delay once, even on a turn routed to diagnosis. Its reply
  // may then go straight to the author. Never delay a new fingerprint.
  if(emptyReview && state.empty_streak && state.diagnoses && (!stalled || sameOutput))
    state.after=now+Math.min(1800000,60000*2**Math.min(state.empty_streak-1,5));
  return state;
}

// Private, single-use rendezvous with a detached host. The SQL attempt
// remains running (never passed) until that host records the real outcome.
// No database write, provider override or ownership grant travels by file.
export function beforeBuildChannel(policy,owner,root=fileURLToPath(new URL("./data",import.meta.url))) {
  if(!policy.roots?.length || !/^[a-f0-9]{64}$/.test(owner.identity))return;
  const dir=privateDir(join(root,"review-before-build"));
  const markers=new Map(),answered=new Map();
  function put(file,body) {
    const tmp=file+"."+randomUUID()+".tmp";
    writeFileSync(tmp,JSON.stringify(body)+"\n",{flag:"wx",mode:0o600,flush:true});
    owner.check();
    renameSync(tmp,file);
  }
  for(const {session_id:session,policy_revision:revision} of policy.roots){
    const path=join(dir,digest(session)+".json");
    const marker={version:1,session,revision,pid:process.pid,identity:owner.identity};
    put(path,marker);
    markers.set(path,marker);
  }
  return {
    pending(task,req) {
      return req?.owner===owner.identity && req.worker===workerId(task) && req.run===task.run &&
        req.base===task.base_commit && /^[a-f0-9]{40}$/.test(req.tree) && Number.isSafeInteger(req.pid) && req.pid>0 &&
        /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(req.nonce) &&
        answered.get(task.id)!==req.nonce;
    },
    complete(task,req,result) {
      if(!this.pending(task,req))return;
      const reply=result?.screen;
      const decision=["clean","advisory","issues"].includes(reply?.verdict) ? reply : {verdict:"fallback"};
      put(join(dir,req.nonce+".json"),{...decision,request:req});
      answered.set(task.id,req.nonce);
    },
    close() {
      for(const [path,marker] of markers)try{
        if(read(path).identity===marker.identity)unlinkSync(path);
      }catch{ /* a replacement owns its own marker */ }
    }
  };
}

// Match a verified external prerequisite to exactly one independent producer.
// A witness is a scheduling hint, not an extra ownership grant or a merge.
// Never introduce a cycle or wait for an excluded/manual project.
export function inputProducer(task,state,queue,waiting=()=>undefined,links=[]) {
  const input=inputPath(state.required_input);
  const provider=inputEdge(task,state,queue,links);
  // A current structured refusal may name the missing fix rather than its
  // path. This hint must also match an actual read-only edge in the plan.
  const names=new Set(typeof state.blocker==="string" ? state.blocker.match(/[a-zA-Z0-9_-]+/g) : []);
  const inputs=inputFiles(task);
  if(state.required_input ? !inputs.has(input) : !provider && (!names.size || !inputs.size))return;
  const same=queue.tasks.filter(t=>t!==task && !t.manual_check && t.cwd && native(t.cwd)===native(task.cwd) &&
    ["deferred","pending","running","issuing","done","blocked","failed"].includes(t.status) &&
    (provider ? t===provider : (input || names.has(t.id)) &&
      t.owned_paths?.some(p=>input?inputPath(p)===input:inputs.has(inputPath(p)))));
  if(same.length!==1)return;
  const byId=new Map(queue.tasks.map(t=>[t.id,t]));
  const seen=new Set(),stack=[same[0]];
  while(stack.length){
    const row=stack.pop();
    if(!row || row===task)return;
    if(seen.has(row))continue;
    seen.add(row);
    for(const links of [row.depends_on,row.integration_depends_on]){
      if(links!=null && !Array.isArray(links))return;
      for(const id of links??[])stack.push(byId.get(id));
    }
    const edge=waiting(row);
    if(edge)stack.push(byId.get(edge));
  }
  return same[0];
}

// The first free reviewer rotates between fresh, verification and
// diagnosis work even when all three lists stay non-empty. Within a
// list keep critical-path pressure with the existing oldest-row debt.
export function reviewerOrder(jobs,previous) {
  const lanes=["screen","review","diagnose"];
  const start=(lanes.indexOf(previous)+1)%lanes.length;
  const lists=lanes.map((_,i)=>jobs.filter(j=>j.state.phase===lanes[(i+start)%lanes.length]));
  const out=[];
  for(let i=0;i<Math.max(...lists.map(l=>l.length));i++)for(const lane of lists)if(lane[i])out.push(lane[i]);
  return out;
}

// A worker waiting for its pre-build verdict is not a writer. A long
// diagnosis is not a reviewer either. Never reserve empty seats: each lane
// is demand driven. A configured aggregate maximum remains a hard ceiling.
export function reviewSeats(budget,policy,active) {
  const used={screen:0,review:0,diagnose:0};
  let total=0;
  function take(phase){used[phase]++;total++;}
  for(const job of active)if(!job.probe && Object.hasOwn(used,job.state.phase))take(job.state.phase);
  return phase=>{
    if(!Object.hasOwn(used,phase) || policy.reviewers!=null && total>=policy.reviewers ||
      used[phase]>=(budget.review?.[phase]??policy.reviewers??budget.workers))return false;
    take(phase);
    return true;
  };
}

// Give in-flight readers a bounded head start on an owner change. Keep
// wake, first issues, author returns, local probes and publication live.
// Crash expiry is mandatory: stale rollout files cannot strand the next PID.
export function drainingReaders(file,policy,now) {
  const path=file+".review-drain";
  try {
    if(!present(path))return false;
    const entry=read(path);
    return entry.version===1 && entry.pid===process.pid && entry.policy===policy.digest &&
      Number.isSafeInteger(entry.start) && Number.isSafeInteger(entry.until) &&
      entry.start<=now && now<entry.until && entry.until-entry.start<=15*60_000;
  }catch{return false;}
}

export function createLifecycle({file,policy,owner,slots,wake,notify,control,open=openCycleJob,now=Date.now,mailbox}) {
  if(!policy || policy.mode!=="auto")return;
  if(!slots || !control || !wake || wake.independent)throw Error("autonomous_owner_required");
  const directory=privateDir(file+".cycle");
  let screening;
  function unavailable(error){
    owner.check();
    screening?.close();
    screening=undefined;
    wake.reportCycle?.({phase:"screen_unavailable",reason:String(error.code??error.message).slice(0,160)});
  }
  if(wake.buildReview)try {screening=beforeBuildChannel(policy,owner,mailbox);}catch(error){unavailable(error);}
  const active=new Map(),cache=new Map(),completed=[],steps=new Map();
  let pending=false,closed=false;
  const path=id=>join(directory,id+".json");
  const emit=(task,state)=>{
    const line={event:"cycle",id:task.id,worker_id:workerId(task),run:state.run,phase:state.phase,
      attempt:state.returns+1,errors:state.errors,at:new Date(now()).toISOString()};
    if(state.reason && !state.token)line.reason=state.reason.slice(0,160);
    if(state.token)line.step=state.step??state.phase;
    wake.reportCycle?.(line);
  };
  function save(task,state) {
    owner.check();
    const dst=path(task.id),temp=dst+"."+randomUUID()+".tmp";
    writeFileSync(temp,JSON.stringify(state)+"\n",{flag:"wx",flush:true,mode:0o600});
    owner.check();
    renameSync(temp,dst);
    cache.set(task.id,state);
    emit(task,state);
  }
  function load(task) {
    const prior=cache.get(task.id)??(present(path(task.id)) ? read(path(task.id)) : null);
    let state=startAttempt(task,prior,policy);
    // Never count a previous generation's *intent* as a live review.
    if(state.token && !active.has(task.id)) {
      const {token,started_at,step,step_at,...pending}=state;
      state={...pending,interrupted_at:started_at};
    }
    if(state.phase==="review" && !state.review_queued_at){
      const ready=wake.reviewTime?.(task)??task.finished_at??(task.run===1?task.updated_at:undefined);
      state={...state,review_queued_at:ready??state.updated_at??new Date(now()).toISOString()};
    }
    if(state!==prior)save(task,state);
    else cache.set(task.id,state);
    return state;
  }
  function complete(job,result) {
    if(active.get(job.id)!==job)return;
    active.delete(job.id);
    job.slot?.finish();
    if(job.state.phase==="screen"){
      if(closed || !screening)return;
      if(result?.needs_provider && job.probe){
        probed.set(job.id,job.state.request.nonce);
        return;
      }
      probed.delete(job.id);
      try{screening.complete(job.task,job.state.request,result);}catch(error){unavailable(error);return;}
      emit(job.task,{...job.state,phase:"screened",reason:result?.screen?.verdict??"fallback",token:null});
      return;
    }
    const state=advanceCycle(job.state,result,policy,now());
    save(job.task,state);
    if(result.phase==="observing" || result.phase==="landed")notify();
  }
  function launch(task,state,slot,probe=false) {
    const token=randomUUID();
    const intent={...state,token,started_at:new Date(now()).toISOString(),
      ...(state.phase==="review" ? {step:"checkpoint"} : {})};
    if(state.phase==="screen")emit(task,intent);
    else save(task,intent);
    const job={id:task.id,task,state:intent,slot,probe,root:native(task.cwd)};
    active.set(task.id,job);
    const payload={...intent,file,owner:owner.identity,...(probe?{probe_only:true}:{})};
    const progress=step=>{
      if(intent.phase==="screen" || active.get(job.id)!==job || !["checkpoint","review"].includes(step) || step===job.state.step)return;
      steps.set(job,step);
      notify();
    };
    job.promise=Promise.resolve().then(()=>open(payload,progress)).catch(error=>({retry:true,reason:String(error.message||error)}))
      .then(result=>{
        if(intent.phase!=="screen" && (!result || !result.retry && !["repair","prepare","publish","observing","landed"].includes(result.phase) &&
            !(probe && result.phase==="review" && result.needs_provider===true)))
          result={retry:true,reason:"cycle_invalid_reply"};
        if(intent.phase==="publish")return result;
        completed.push([job,result]);
        notify();
      });
    return job;
  }
  // Complete returns before the SQL refresh so that the same seat can never
  // be counted twice, or disappear between a CLI reply and a launch.
  function collect() {
    for(const [job,result] of completed.splice(0))complete(job,result);
    for(const [job,step] of steps)if(active.get(job.id)===job) {
      job.state={...job.state,step,step_at:new Date(now()).toISOString()};
      save(job.task,job.state);
    }
    steps.clear();
  }
  // The owner has verified and persisted this exact SQL transition. The
  // resumed worker is now counted by wake.seats (or already testing). Do not
  // reserve a second seat or hold publication while the CLI pipe drains.
  function adopt({id,worker_id,run}) {
    const job=active.get(id);
    if(job?.state.phase!=="repair" || job.state.worker!==worker_id ||
       job.state.run+1!==run || job.task.run!==run || workerId(job.task)!==worker_id)return;
    complete(job,{phase:"observing",next_run:run});
  }
  function ownsReturn(task){
    const job=active.get(task.id);
    return job?.state.phase==="repair" && job.task===task && job.slot?.charged===true &&
      job.state.worker===workerId(task) && job.state.run===task.run &&
      job.state.contract===task.admission?.brief_sha256 && job.state.policy===policy.digest;
  }
  function operation(id,run){
    const item=active.get(id);
    return item?.state.run===run ? item.state.phase : null;
  }
  function busyRoot(root,publishing=false) {
    // A resume works in a separate worker checkout. It cannot invalidate
    // rehearsal in a throwaway tree. Only the final target update must
    // fence a not-yet-acknowledged resume against the SQL/checkout proof.
    return [...active.values()].some(job=>job.root===root &&
      (["prepare","publish"].includes(job.state.phase) || publishing && job.state.phase==="repair"));
  }
  // Alternate first choice at a vacancy, not fixed quotas. Only a real
  // creation receipt (not a probe or a failed admission) yields to repairs.
  // If a critical prerequisite jumps the FIFO, its displaced peer is
  // preferred on the next turn. Only a real launch creates or pays debt.
  const owed=new Map();
  let freshFirst=true,lastReviewer;
  const probed=new Map();
  function issued(){freshFirst=false;}
  // The repair FIFO is distinct from admissions. Alternate on an actual
  // allocation, not on a poll or a whole wave. Failed/conflicting offers
  // spend no seat; the other lane borrows immediately.
  const returning=()=>[...active.values()].filter(j=>j.state.phase==="repair").map(j=>j.task);
  function interleave(offers){
    if(freshFirst || !slots.free || !offers?.length)return false;
    for(const offer of offers)if(offer())return true;
    return false;
  }
  async function tick(queue,budget,afterAdmissions) {
    if(closed || budget.error)return false;
    // Providers may be admitted after owner startup. Use a single snapshot
    // per scheduling pass, not one per process or per blocked consumer.
    let links;
    pending=false;
    const jobs=[];
    for(const task of queue.tasks){
      if(screening && task.status==="running" && task.phase==="acceptance" && !active.has(task.id) &&
          policy.root(task) && task.admission?.brief_sha256 && wake.bound(task) &&
          !control.paused(task.cwd) && !wake.explicitHold?.(task)){
        const request=wake.buildReview(task);
        if(screening.pending(task,request)){
          const prior=cache.get(task.id)??(present(path(task.id))?read(path(task.id)):null);
          const attempt=startAttempt(task,prior,policy);
          const state={phase:"screen",request,worker:workerId(task),run:task.run,id:task.id,
            contract:task.admission.brief_sha256,policy:policy.digest,returns:attempt.returns,errors:0,
            updated_at:wake.reviewTime?.(task)??task.updated_at??task.started_at};
          jobs.push({task,state,root:native(task.cwd)});
          pending=true;
        }
      }
      if(!managedAttempt(task,policy) || active.has(task.id) || !wake.bound(task))continue;
      const state=load(task);
      if(terminal.has(state.phase))continue;
      if(wake.explicitHold?.(task)){
        save(task,advanceCycle(state,{retry:true,reason:"explicit_hold"},policy,now()));
        continue;
      }
      pending=true;
      if((state.phase==="repair" || state.phase==="diagnose") &&
          (state.required_input || state.blocker || state.waiting_for)){
        links??=inputLinks(file,policy.digest);
        const receipt=inputReceipt(task,state,queue,links);
        const producer=!receipt && !state.supplied_input && inputProducer(task,state,queue,other=>cache.get(other.id)?.waiting_for,links);
        if(producer && !wake.explicitHold?.(producer)){
          if(state.waiting_for!==producer.id)save(task,{...state,waiting_for:producer.id});
          continue;
        }
        if(state.waiting_for && !receipt && queue.tasks.some(t=>t.id===state.waiting_for && t.status==="landed"))
          continue; // incomplete landing, never send the old checkout back
        if(state.waiting_for || receipt && !state.supplied_input){
          delete state.waiting_for;
          if(receipt){
            state.supplied_input=receipt;
            if(state.phase==="diagnose" && state.issue)state.phase="repair";
          }
          state.after=0;
          save(task,state);
        }
      }
      if(state.after>now() || control.paused(task.cwd))continue;
      jobs.push({task,state,root:native(task.cwd)});
    }
    const order={publish:0,repair:1,prepare:2,diagnose:3,review:3,screen:3};
    const queuedAt=({task,state})=>state.review_queued_at??state.updated_at??task.finished_at??task.updated_at??"";
    jobs.sort((a,b)=>order[a.state.phase]-order[b.state.phase] || queuedAt(a).localeCompare(queuedAt(b)));
    const oldest=new Map(), pressure=jobs.length>1 ? unlockPressure(queue.tasks) : new Map();
    for(const job of jobs)if(!oldest.has(job.state.phase))oldest.set(job.state.phase,job.task.id);
    const priority=job=>owed.get(job.state.phase)===job.task.id ? Infinity : pressure.get(job.task.id)??0;
    jobs.sort((a,b)=>order[a.state.phase]-order[b.state.phase] || priority(b)-priority(a));
    const start=(task,state,slot,probe=false)=>{
      // A cheap check for a reusable receipt isn't a provider turn. In
      // particular it cannot repay the skipped oldest review's debt.
      if(probe)return launch(task,state,slot,true);
      const first=oldest.get(state.phase);
      if(first===task.id || owed.get(state.phase)===task.id)owed.delete(state.phase);
      else if(first && !active.has(first))owed.set(state.phase,first);
      return launch(task,state,slot,probe);
    };
    const reserved=new Set();
    const takeReviewer=drainingReaders(file,policy,now()) ? ()=>false : reviewSeats(budget,policy,active.values());
    let probes=[...active.values()].filter(j=>j.probe).length;
    const ordered=jobs.filter(j=>order[j.state.phase]!==3).concat(reviewerOrder(jobs,lastReviewer));
    for(const {task,state,root} of ordered){
      if(closed || control.stopped())break;
      if(state.phase==="publish"){
        reserved.add(root);
        if(busyRoot(root,true) || !control.canPublish(task,state))continue;
        const job=start(task,state);
        // The owner's only launch loop is suspended just for this verified
        // fast-forward, not for acceptance or model review. No second owner.
        const result=await job.promise;
        complete(job,result);
        return true;
      }
      if(state.phase==="prepare"){
        if(reserved.has(root) || busyRoot(root))continue;
        reserved.add(root);
        start(task,state);
      }else if(state.phase==="review" || state.phase==="diagnose" || state.phase==="screen"){
        if(!takeReviewer(state.phase)){
          // Reading a host rejection or reusing the approved screen needs
          // no provider seat. A probe cannot start a model by construction.
          const quick=state.phase==="review" && !state.needs_provider ||
            state.phase==="screen" && state.returns>0 && probed.get(task.id)!==state.request.nonce;
          if(quick && probes<budget.workers){start(task,state,undefined,true);probes++;}
          continue;
        }
        start(task,state);
        lastReviewer=state.phase;
      }else if(state.phase==="repair"){
        const offer=()=>{
          if(closed || control.stopped() || active.has(task.id) || control.paused(task.cwd))return;
          const pool=routePool(task,budget.limits);
          const uncharged=Math.max(0,(wake.seats??0)-(slots.inherited??0));
          if(slots.free<=uncharged || slots.room(pool)<=0)return;
          if(!control.canReturn(task,returning()))return;
          start(task,state,slots.start("return:"+task.id,pool));
          freshFirst=true;
          return true;
        };
        if(afterAdmissions && freshFirst)afterAdmissions.push(offer);
        else offer();
      }
    }
    return false;
  }
  async function drain() {
    closed=true;
    screening?.close();
    await Promise.allSettled([...active.values()].map(job=>job.promise));
    collect();
  }
  return {tick,issued,interleave,returning,collect,drain,adopt,operation,ownsReturn,waiting:()=>active.size>0 || pending,working:()=>active.size>0};
}
