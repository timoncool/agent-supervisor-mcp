import { isDeepStrictEqual as equal } from "node:util";
import { runtimeAttempt } from "../src/app/queue-rework-flow.js";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { readFileSync, realpathSync } from "node:fs";
import { canonical, digest, native, parse, present, sha, workerId } from "./queue-wake.mjs";
import { reservationIndex, queueConflict } from "../src/app/studio-wave.js";

// Negative evidence only: one final host receipt bound to this failed run.
// Matching a successful host check must never override the worker exit code.
export function failedHostReceipt(row,check) {
  const event=row.acceptance_event, run=row.current_run;
  if(row.status!=="failed" || row.attention_reason || !Number.isInteger(row.exit_code) || row.exit_code===0 ||
    !run?.finished_at || run.run_status!=="failed" || row.acceptance_event_count!==1 ||
    event?.actor!=="supervisor" || event.event_type!=="supervisor.acceptance" ||
    event.task_id!==row.id || event.run_id!==run.id || !row.acceptance_results ||
    !check?.configured || check.run!==row.run_count || !Array.isArray(check.commands) || !check.commands.length)return false;
  const stored=parse(row.acceptance_results);
  if(!Array.isArray(stored?.checks) || !equal(check.checks,stored.checks))return false;
  // A fail-fast host records only the commands it actually ran. Never
  // require a tail that cannot exist or count that prefix as a pass.
  const ran=stored.checks.length;
  const success=stored.status==="passed" && stored.passed===true && ran===check.commands.length;
  const last=stored.checks.at(-1);
  const finished=c=>!c.signal && !c.timed_out && !c.cancelled;
  const failure=stored.status==="failed" && stored.passed===false && ran>0 && ran<=check.commands.length &&
    last?.passed===false && (ran===check.commands.length ||
      Number.isInteger(last.exit_code) && last.exit_code!==0 && finished(last) &&
      stored.checks.slice(0,-1).every(c=>c?.passed===true && c.exit_code===0 && finished(c)));
  return (success || failure) && stored.run===row.run_count &&
    check.status===stored.status && check.passed===stored.passed &&
    equal(stored.checks.map(c=>c?.command),check.commands.slice(0,ran)) && equal(parse(row.acceptance),check.commands) &&
    event.stamp===digest(JSON.stringify({type:"supervisor.acceptance",...stored}));
}

// A detached check from a previous tip is neither a publisher nor a landed
// ancestor. Keep its footprint in the placement index until the cycle lands
// or returns it. This predicate alone cannot authorize a concurrent writer.
export function detachedStale(task) {
  const result=task?.result,check=result?.acceptance;
  return task?.status==="blocked" && task.phase==="blocked" && task.admission?.brief_sha256 &&
    !task.landed_head && !task.control_landing && !task.manual_check && !task.followup_of &&
    !task.issuance_unknown && !result?.issuance_unknown && !!task.worker_id &&
    task.worker_id===result?.workerId && Number.isSafeInteger(task.run) && task.run>0 &&
    task.run===result.run && check?.run===task.run && result.blocked===true && result.ok===false &&
    result.error==="acceptance_stale_base" && check.stale===true && check.passed===true && check.status==="passed";
}

// An unrelated failed checkout has no landed SHA to prove. Keep it in
// the same busy index as a detached stale host instead of asking CROSS
// to prove a nonexistent commit. This predicate never grants overlap:
// describe() must still bind the exact SQL row or use ordinary exclusion.
export function detachedReservation(task) {
  if(detachedStale(task))return true;
  const result=task?.result,check=result?.acceptance;
  if(task?.status!=="blocked" || task.phase!=="blocked" || !task.admission?.brief_sha256 ||
    task.landed_head || task.control_landing || task.manual_check || task.followup_of ||
    task.execution_checkpoint || task.issuance_unknown || result?.issuance_unknown ||
    !task.worker_id || task.worker_id!==result?.workerId || !Number.isSafeInteger(task.run) ||
    task.run<1 || task.run!==result.run || result.blocked!==true || result.ok!==false ||
    (task.error && task.error!==result.error))return false;
  // A no-work report can pass its commands without delivering a commit.
  // Keep the checkout reservation (including the SQL and resource guards)
  // instead of requiring a nonexistent landing from an unrelated consumer.
  // A changed base cannot turn an empty delivery into a publisher either.
  // Stale results remain ineligible for acceptance or explicit dependencies.
  // A retained failing regression can itself require the new producer.
  // This is not a successful delivery; still require the matching SQL receipt below.
  if(result.error==="no_work" || result.error==="two_stall")return check?.run===task.run &&
    (check.status==="passed" && check.passed===true || check.status==="failed" && check.passed===false) &&
    (check.stale===undefined || typeof check.stale==="boolean");
  if(result.error==="acceptance_failed")return check?.run===task.run &&
    ["failed","interrupted","cancelled"].includes(check.status) && check.passed!==true;
  if(result.error==="failed_turn_checked")return check?.run===task.run &&
    ["passed","failed"].includes(check.status) && check.passed===(check.status==="passed");
  if(result.error==="worker_timed_out" || result.error==="worker_failed")
    return check?.run==null && check?.status==null && check?.passed!==true;
  return false;
}

// This only permits placement in a separate, verified worktree. It grants
// no acceptance credit. The child still verifies the task, commands, run,
// session, holds and claim again immediately before a same-worker resume.
export function closedRepair(task,row) {
  const run=row?.current_run;
  if(!task || !["blocked","failed"].includes(task.status) || task.manual_check || task.followup_of ||
      task.control_landing || task.issuance_unknown || task.result?.issuance_unknown || task.landed_head ||
      !task.worker_id || task.worker_id!==task.result?.workerId || task.result.ok!==false ||
      !task.admission?.brief_sha256 || !Number.isSafeInteger(task.run) || task.run<1 ||
      task.run!==task.result.run || row?.id!==task.worker_id || task.run!==row.run_count ||
      row.worker!==(task.runner??"codex") || row.cancel_requested_at || row.claim_count!==0 ||
      row.claimed || row.landed_at || row.landed_head || row.phase || row.base_commit!==task.base_commit ||
      run?.id!=="run-"+row.id+"-"+task.run || run.task_id!==row.id || run.attempt!==task.run ||
      run.base_sha!==row.base_commit || !run.finished_at || run.run_status!==row.status)return false;
  const error=task.result.error;
  if(error==="failed_turn_checked")return task.result.blocked===true && !row.landed_branch &&
    !task.execution_checkpoint && failedHostReceipt(row,task.result.acceptance);
  if(row.status==="completed"){
    if(!["no_delivery","acceptance_failed","no_work","two_stall","invalid_report"].includes(error) ||
       row.acceptance_event_count!==1 || !row.acceptance_results)return false;
    const checks=parse(row.acceptance_results);
    if(error==="no_work" || error==="two_stall"){
      const receipt=task.result.acceptance;
      return row.exit_code===0 && checks?.run===task.run && receipt?.run===task.run &&
        checks.status===receipt.status && checks.passed===receipt.passed &&
        (checks.status==="passed" && checks.passed===true || checks.status==="failed" && checks.passed===false);
    }
    return checks.run===task.run && (error==="acceptance_failed" ?
      ["failed","interrupted","cancelled"].includes(checks.status) && checks.passed!==true :
      row.exit_code===0 && checks.status==="passed" && checks.passed===true);
  }
  return (row.status==="timed_out" && error==="worker_timed_out" && row.attention_reason==="run_time_limit" ||
          row.status==="failed" && error==="worker_failed" && !row.attention_reason) &&
    row.acceptance_event_count===0 && !row.acceptance_results && !row.acceptance_event;
}

// Opt-in, offline replicas. Links are still exclusive, but different npm
// installations no longer serialize unrelated worktrees. Bind the exact
// brief and dependency generation. Never take a path from the allocation.
export function npmWorkspace(file,task,plan,briefHash) {
  const setup=plan.workspace?.setup,link=setup?.links?.[0];
  if(!file || !task?.id || !briefHash || plan.preflight_id || task.admission_history ||
     setup?.links?.length!==1 || setup.commands?.length || setup.submodules ||
     link.path!=="frontend/node_modules" || link.source!==link.path)return plan;
  const queue=resolve(file),cwd=resolve(plan.cwd);
  const base=join(dirname(dirname(dirname(queue))),"_rtest",basename(queue)+".npm-pool");
  const pin=queue+".npm-pool.sha256";
  if(!present(pin))return plan;
  const allocation=readFileSync(canonical(join(base,"allocation.json")));
  if(digest(allocation)!==readFileSync(canonical(pin),"utf8").trim())throw Error("npm_pool_changed");
  const doc=parse(allocation);
  if(!Object.hasOwn(doc.tasks,task.id))return plan;
  const record=doc.tasks[task.id],slot=record.slot;
  if(doc.version!==1 || doc.queue!==queue || doc.cwd!==cwd || record.brief!==briefHash ||
     !Number.isSafeInteger(slot) || !Number.isSafeInteger(doc.width) || slot<0 || slot>=doc.width ||
     !/^[a-f0-9]{64}$/.test(doc.tree))throw Error("npm_pool_binding_changed");
  const source=canonical(join(base,String(slot),"node_modules"),true);
  const pins=["package.json","package-lock.json","node_modules/.package-lock.json"]
    .map(p=>digest(readFileSync(canonical(join(cwd,"frontend",p)))));
  if(!equal(doc.pins,pins) || digest(readFileSync(canonical(join(source,".package-lock.json"))))!==pins[2])
    throw Error("npm_pool_install_changed");
  return {...plan,workspace:{...plan.workspace,setup:{...setup,links:[{...link,source}]}}};
}

// Only enable concurrent copies when the SAME dispatcher home already
// permits overlaps. No broad exception for a direct writer, unlinked PID,
// lost reply, unchecked brief, explicit resource, shared cache or lane.
export function placementPolicy(auth,automation) {
  if(!automation || auth.independentFlow)return;
  const marker=join(dirname(dirname(auth.file)),"allow-overlap");
  if(!present(marker))return;
  canonical(marker);
  const fold=value=>process.platform==="win32"?value.toLowerCase():value;
  let entries,workers,duplicates;
  const memo=new Map();
  function update(queue,byWorker) {
    memo.clear();
    entries=new Map(queue.tasks.map(row=>[row.id,row]));
    workers=byWorker;
    const seen=new Set();
    duplicates=new Set();
    for(const row of workers.values()) {
      if(!row.worktree_path)continue;
      const dir=fold(resolve(row.worktree_path));
      if(seen.has(dir))duplicates.add(dir);
      seen.add(dir);
    }
  }
  function describe(task){
    const retry=automation.mode==="auto" && closedRepair(task,workers.get(workerId(task)));
    if(!task || !automation.root(task) || task.issuance_unknown || task.result?.issuance_unknown ||
      task.manual_check || task.execution_checkpoint || task.followup_of || !task.brief ||
      !["deferred","pending","issuing","running","done"].includes(task.status) &&
        !retry && !(automation.mode==="auto" && detachedStale(task)))return;
    const id=workerId(task),cwd=resolve(task.cwd);
    if(id) {
      const row=workers.get(id);
      if(task.status==="blocked" && !retry){
        const checks=parse(row?.acceptance_results);
        if(row.status!=="completed" || row.exit_code!==0 || row.claim_count!==0 || row.landed_head ||
          row.run_count!==task.run || row.current_run?.attempt!==task.run || row.current_run?.run_status!=="completed" ||
          !task.base_commit || row.base_commit!==task.base_commit || row.current_run.base_sha!==task.base_commit ||
          row.acceptance_event_count!==1 || checks.run!==task.run || checks.status!=="passed" || checks.passed!==true)return;
      }
      if(!row || row.workspace_kind!=="git_worktree" || !row.worktree_path || !task.admission ||
        row.session_id!==automation.root(task).session_id || resolve(row.project_root)!==cwd ||
        row.landed_at || row.claimed || row.current_run?.branch!=="worker/"+id ||
        resolve(row.current_run.worktree_path)!==resolve(row.worktree_path) ||
        duplicates.has(fold(resolve(row.worktree_path))) || resolve(row.worktree_path)===cwd)return;
    } else if(["running","issuing","done"].includes(task.status))return;
    const bytes=readFileSync(canonical(task.brief));
    if(task.admission && task.admission.brief_sha256!==digest(bytes))return;
    const plan=parse(bytes);
    if(plan.workspace?.kind!=="git_worktree" || plan.sandbox?.mode!=="workspace-write" ||
      plan.sandbox.network_access!==false || native(plan.cwd)!==native(task.cwd) ||
      task.id!==(plan.id??task.id) || !plan.owned_paths?.length || plan.workspace.setup?.submodules ||
      plan.session?.id!==automation.root(task).session_id)return;
    for(const name of plan.owned_paths) {
      const rel=relative(cwd,resolve(cwd,name));
      if(!rel || isAbsolute(rel) || /^\.\.(?:[\\/]|$)/.test(rel))return;
    }
    const shared=[];
    const placed=npmWorkspace(auth.file,task,plan,digest(bytes));
    for(const link of placed.workspace.setup?.links??[]){
      // An earlier generation can still be running with the original link.
      // Charge its actual junction, never a newly published assignment.
      const source=resolve(cwd,link.source);
      if(id && link.path==="frontend/node_modules" && placed!==plan){
        const destination=resolve(workers.get(id).worktree_path,link.path);
        const actual=realpathSync.native(destination);
        if(actual!==source && actual!==resolve(cwd,link.path))throw Error("npm_pool_target_changed");
        shared.push(actual);
      }else shared.push(source);
    }
    for(const path of plan.sandbox.writable_roots??[]) {
      // Cargo serializes a shared target directory with its own package
      // and build locks. Do not exempt a tool using it for other writes.
      const root=fold(resolve(path).replaceAll("\\","/"));
      const mentions=(plan.sandbox.allowed_commands??[]).map(s=>fold(s.replaceAll("\\","/"))).filter(s=>s.includes(root));
      if(mentions.length && mentions.every(s=>/^cargo(?:\.exe)? (test|check|build|clippy) /.test(s) &&
        (" "+s+" ").includes(" --target-dir "+root+" ") && s.split(root).length===2 &&
        !/[;&|<>$]/.test(s)))continue;
      shared.push(resolve(path));
    }
    return {cwd,shared,resources:new Set(task.resources??[]),lane:task.lane};
  }
  function placement(row){
    const key=row?.id;
    if(!entries || !key || native(entries.get(key)?.cwd)!==native(row.cwd))return;
    if(!memo.has(key)){
      let item;
      try{if(present(marker))item=describe(entries.get(key));}catch{ /* conservative path guard */ }
      memo.set(key,item);
    }
    return memo.get(key);
  }
  function conflicts(a,b) {
    if(a.id===b.id || (a.lane && a.lane===b.lane) ||
      a.resources?.some(r=>b.resources?.includes(r)))return true;
    const x=placement(a),y=placement(b);
    if(!x || !y || x.cwd!==y.cwd)return queueConflict(a,b);
    if(x.lane && x.lane===y.lane || [...x.resources].some(r=>y.resources.has(r)))return true;
    if(!x.shared.length || !y.shared.length)return false;
    return queueConflict({cwd:x.cwd,owned_paths:x.shared},{cwd:x.cwd,owned_paths:y.shared});
  }
  function index(initial=[]){
    const all=reservationIndex(initial),rows=[...initial];
    return {
      hasLane:all.hasLane,
      add(row){rows.push(row);all.add(row);},
      conflicts(row) {
        if(!placement(row) && !row.resources?.length)return all.conflicts(row);
        return rows.some(other=>conflicts(row,other));
      }
    };
  }
  function separate(a,b){
    const x=placement(a),y=placement(b);
    return !!(x && y && x.cwd===y.cwd && !conflicts(a,b));
  }
  return {index,conflicts,update,separate};
}

// A repair submitted by THIS lifecycle already owns a seat in its provider
// pool. Its next run can appear in SQL during another task's final proof.
// Only preserve that *other* launch; never adopt, free, merge or reassign
// the returning worker here. The next full refresh does that from SQL+CLI.
export function reservedReturn(owner,before,after,cycle,currentHead) {
  if(before.length!==1 || after.length!==1 || !cycle?.ownsReturn?.(owner))return false;
  const [a]=before,[b]=after;
  if(!["done","blocked"].includes(owner.status) || a.run_count!==owner.run ||
      a.id!==owner.worker_id || a.workspace_kind!=="git_worktree" || a.claim_count!==0 ||
      a.acceptance_event_count!==1 || a.cancel_requested_at || a.landed_head || a.landed_at ||
      !["passed","failed"].includes(runtimeAttempt(owner,a)) ||
      b.run_count!==a.run_count+1 || b.claim_count!==0 || b.acceptance_event_count!==0 ||
      b.cancel_requested_at || !b.runtime?.checkout || b.runtime.branch!==a.current_run.branch ||
      runtimeAttempt(owner,b)!=="coding")return false;
  const stable=({run_count,pid,run_host_pid,started_at,status,phase,exit_code,base_commit,
    acceptance_results,runtime,attempt_stamp,acceptance_event,acceptance_event_count,
    current_run:{id,attempt,started_at:start,run_status,finished_at,base_sha,...run},...row})=>[row,run];
  return equal(stable(a),stable(b)) &&
    (b.base_commit===a.base_commit || b.base_commit===currentHead());
}

// A rehearsal emits a receipt, not a new reservation. It may not
// authorize landing here, replace a prior event, or mask any row change.
function rehearsalNotice(event,row) {
  if(event.actor!=="supervisor" || event.event_type!=="supervisor.integration_tested" ||
      !(event.id>row.acceptance_event?.id && event.seq>row.acceptance_event?.seq))return false;
  try {
    const test=parse(event.payload);
    return test.type===event.event_type && test.run===row.run_count && test.base===row.base_commit &&
      [test.worker_head,test.worker_tree,test.candidate,test.parent,test.tree].every(sha) &&
      /^[0-9a-f]{64}$/.test(test.commands_sha256) && /^[0-9a-f]{64}$/.test(test.report_sha256) &&
      test.checks>0 && test.checks===parse(row.acceptance_results).checks.length;
  } catch {return false;}
}

// A neighbour finishing work cannot consume another seat. Do not throw
// away an unrelated probe when the SAME isolated process hands off to its
// acceptance host. A resume, claim, landing, change of scope, missing proof,
// changed dependency or hold still forces a new snapshot before dispatch.
export function independentProgress(owner,before,after,oldEvents=[],newEvents=[]) {
  if(!owner || before.length!==1 || after.length!==1)return false;
  const [a]=before,[b]=after;
  if(!a.current_run || !b.current_run || a.run_count!==b.run_count ||
      a.claimed || b.claimed || a.claim_count!==0 || b.claim_count!==0 ||
      a.landed_at || b.landed_at || a.attention_reason || b.attention_reason ||
      !equal(oldEvents,newEvents.slice(0,oldEvents.length)))return false;
  const phase=runtimeAttempt(owner,a),next=runtimeAttempt(owner,b);
  if(!phase || !next || next==="coding" || phase!=="coding" && phase!=="testing" && phase!==next)return false;
  const extra=newEvents.slice(oldEvents.length);
  const acceptable=extra.every(row=>row.task_id===b.id && row.run_id===b.current_run.id &&
    (row.actor==="supervisor" && row.event_type==="supervisor.acceptance" && row.id===b.acceptance_event?.id ||
     row.actor==="lead" && ["lead.review_ok","lead.note"].includes(row.event_type) ||
     phase==="passed" && next==="passed" && rehearsalNotice(row,b)));
  if(!acceptable)return false;
  if(next==="testing"){
    if(phase!=="coding" || a.runtime?.checkout!==b.runtime?.checkout || !b.runtime?.checkout ||
        extra.length || b.acceptance_event_count!==0)return false;
  }else if(phase==="coding" || phase==="testing"){
    if(b.acceptance_event_count!==1 || extra.filter(e=>e.event_type==="supervisor.acceptance").length!==1)return false;
  }else return extra.length>0 && equal(a,b);
  const stable=({status,phase,exit_code,acceptance_results,runtime,attempt_stamp,acceptance_event,
    acceptance_event_count,current_run:{run_status,finished_at,...run},...row})=>[row,run];
  return equal(stable(a),stable(b));
}
