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
    if (task.status!=="landed" && task.status!=="running") {
      if (row.status==="completed" && row.check_run===row.run_count && ["running","pending"].includes(row.check_status))
        return {...task,status:"running",phase:"acceptance"};
      if (["running","queued","starting"].includes(row.status))
        return {...task,status:"running",phase:"rework"};
    }
    // A lead may finish an escalated worker outside the dispatcher. Only a
    // matching ID with both landing fields supersedes its old exception.
    return ["running","done","manual","blocked","failed"].includes(task.status) && row.landed_at && row.landed_head
      ? {...task,status:"landed"} : task;
  });
  const counts = {};
  const active = [], lead = [], pending = [], exceptions = [];
  for (const t of tasks) {
    counts[t.status] = (counts[t.status] ?? 0) + 1;
    const r = rows.get(t.id);
    const details = {id:t.id,worker:r?.id,run:r?.run_count,db:r?.status,
      check:r?.check_run===r?.run_count ? r?.check_status : undefined};
    if (t.status==="running") active.push({...details,phase:t.phase});
    if (t.status==="done" && (t.worker_id || t.result?.workerId)) {
      const handoff=Date.parse(t.finished_at ?? t.updated_at);
      const check=r?.status==="completed" && r.check_run===r.run_count && r.check_status==="passed"
        ? Date.parse(r.check_finished) : NaN;
      const time=Number.isFinite(check) && (!Number.isFinite(handoff) || check>handoff) ? check : handoff;
      lead.push({...details,minutes:Number.isFinite(time) ? Math.max(0, Math.floor((now-time)/60000)) : null});
    }
    if (t.status==="pending") pending.push(t.id);
    if (["manual","blocked","failed"].includes(t.status)) exceptions.push(t.id);
  }
  lead.sort((a,b)=>(b.minutes ?? -1)-(a.minutes ?? -1));
  const next=[];
  if (missing.length || (!dispatcher && active.length)) next.push("verify_existing_worker_ids");
  if (lead.length) next.push("inspect_oldest_and_integrate_or_return");
  const paused = queue.maxAwaitingLead != null && lead.length >= queue.maxAwaitingLead;
  if (pending.length<=1 && (active.length || lead.length)) next.push("prepare_independent_briefs_if_work_remains");
  if (pending.length && !paused && dispatcher===false && !active.length && !missing.length)
    next.push("check_base_preflight_and_restart_queue");
  if (exceptions.length) next.push("match_exceptions_to_TODO");
  return {dispatcher,counts,lead_limit:queue.maxAwaitingLead,paused_for_lead:paused,
    next,missing,lead,active,pending,exceptions};
}
