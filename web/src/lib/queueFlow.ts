import type { QueueActivity, QueueOverview, QueueRun, QueueTask, SessionDetail } from "../api";

export function waitingReason(task: QueueTask) {
  const phase = task.phase?.trim();
  const text = phase && phase !== "deferred" ? phase : task.error?.trim();
  if (/^(?:HOLD\b|НЕ ВЫДАВАТЬ)/i.test(text ?? "")) return "onHold";
  if (task.waiting_on?.length || phase === "awaiting_amendment") return "dependencies";
  if (task.non_coding) return "verification";
  if (/^(?:gate-retry|triage-llm|requeued-gap|Ошибка приёмки|acceptance failed)/i.test(text ?? "")) return "retryWait";
  if (!text) return (task.waiting_on ?? task.depends_on)?.length ? "dependencies" : "other";
  const primary = text.split(/[;；]/, 1)[0];
  if (/тз|технич\S* задан|\b(?:brief|spec(?:ification)?s?|requirements?)\b|任务书|需求/i.test(primary)) return "brief";
  if (/проб[ауыое]|баз[ауыое]|\b(?:probe|baseline|base|sample)\b|探测|基线|试跑/i.test(primary)) return "probe";
  if (/общие файлы|пересеч|overlap|shared files|文件冲突/i.test(primary)) return "other";
  if (/жд[её]т|ожидание|зависим|\b(?:wait(?:ing)? for|depends? on|dependenc\w*)\b|依赖/i.test(primary)) return "dependencies";
  return "other";
}

// Resolve only in this queue, never against a similarly named task in another session.
// Keep the original phase as evidence, not as proof a predecessor is still pending.
function resolveWaits(tasks: QueueTask[]) {
  const byId = new Map(tasks.map(t => [t.id, t.status]));
  return tasks.map(t => {
    if (t.status !== "deferred" || !t.depends_on?.length || t.depends_on.some(id => !byId.has(id))) return t;
    return { ...t, waiting_on: t.depends_on.filter(id => byId.get(id) !== "landed") };
  });
}

// Count delivered plan rows, not attempts, model calls or completed tests.
// A changing status must not make unfinished work disappear from the total.
export function deliveryProgress(tasks: QueueTask[], now = Date.now()) {
  const byId = new Map(tasks.map(task => [task.id, task.status]));
  const stats = { open: 0, landed: 0, lastHour: 0, latest: "", dependencies: 0, intake: 0,
    noncoding: 0, waiting: 0, building: 0, grouped: 0, unknown: 0 };
  for (const task of tasks) {
    if (task.status === "excluded") continue;
    if (task.status === "unknown") { stats.unknown++; continue; }
    if (task.status === "landed") {
      stats.landed++;
      const time = timestamp(task.transition_at);
      if (time && time <= now) {
        if (time > now - 3600000) stats.lastHour++;
        if (time > timestamp(stats.latest)) stats.latest = task.transition_at!;
      }
      continue;
    }
    stats.open++;
    if (task.build?.stage === "waiting") stats.waiting++;
    if (task.build?.stage === "active") stats.building++;
    if (task.build?.stage === "group") stats.grouped++;
    if (task.status !== "deferred") continue;
    if (task.depends_on?.some(id => byId.get(id) !== "landed")) stats.dependencies++;
    else if (task.non_coding) stats.noncoding++;
    else stats.intake++;
  }
  return stats;
}

export function countRange(confirmed: number, pending: number) {
  return pending ? `${confirmed}–${confirmed + pending}` : String(confirmed);
}

function summarize(tasks: QueueTask[]) {
  let issuing = 0;
  const plan = {
    total: 0, excluded: 0, undispatched: 0, ready: 0, deferred: 0,
    reasons: { dependencies: 0, probe: 0, brief: 0, other: 0, onHold: 0, verification: 0, retryWait: 0 },
    running: 0, coding: 0, testing: 0, reviewing: 0, awaiting: 0, landed: 0,
    failed: 0, manual: 0, unassigned: 0, unknown: 0
  };
  for (const task of tasks) {
    if (task.status === "excluded") {
      plan.excluded++;
      continue;
    }
    plan.total++;
    if (task.cycle) {
      plan.awaiting++;
      if (task.cycle.stage === "review") plan.reviewing++;
      if (task.cycle.stage === "prepare") plan.testing++;
      continue;
    }
    switch (task.status) {
      case "issuing": issuing++; break;
      case "pending": plan.ready++; break;
      case "deferred":
        plan.deferred++;
        plan.reasons[waitingReason(task)]++;
        break;
      case "running":
        plan.running++;
        if (task.phase === "coding" || task.phase === "rework") plan.coding++;
        else if (task.phase === "acceptance") plan.testing++;
        else if (task.phase?.startsWith("reviewing")) plan.reviewing++;
        break;
      case "done":
        if (task.worker_id) plan.awaiting++;
        else plan.unassigned++;
        break;
      case "landed": plan.landed++; break;
      case "failed":
      case "blocked": plan.failed++; break;
      case "manual": plan.manual++; break;
      default: plan.unknown++;
    }
  }
  plan.undispatched = plan.ready + plan.deferred;
  return { ...plan, ...(issuing ? { issuing } : {}) };
}

export type Plan = ReturnType<typeof summarize>;

function cycleStages(tasks: QueueTask[]) {
  const stages = new Map<NonNullable<QueueTask["cycle"]>["stage"], number>();
  for (const { cycle } of tasks) if (cycle) stages.set(cycle.stage, 1 + (stages.get(cycle.stage) ?? 0));
  return stages;
}

function results(tasks: QueueTask[]) {
  const groups = { needed: 0, accepted: 0, contract: 0 };
  for (const task of tasks) {
    if (task.cycle || task.status !== "done" || !task.worker_id) continue;
    groups[task.decision ?? "needed"]++;
  }
  return groups;
}

export type Results = ReturnType<typeof results>;

function currentRuns(activity: QueueActivity) {
  if (!Array.isArray(activity.runs) || !activity.primary || !activity.service || activity.primary === activity.service) return null;
  const latest = new Map<string, QueueRun>();
  for (const run of activity.runs) {
    if (run.session_id !== activity.primary && run.session_id !== activity.service) continue;
    if (!run.worker_id || !Number.isSafeInteger(run.run_count) || run.run_count < 0 ||
        (run.kind === "coding" && !run.run_count)) return null;
    const prior = latest.get(run.worker_id);
    if (!prior || run.run_count > prior.run_count) latest.set(run.worker_id, run);
  }
  for (const run of activity.runs) {
    const selected = latest.get(run.worker_id);
    if (selected && selected.run_count === run.run_count && (selected.session_id !== run.session_id ||
        selected.kind !== run.kind || selected.relation !== run.relation || selected.task_id !== run.task_id)) return null;
  }
  return latest;
}

function summarizeActivity(activity?: QueueActivity) {
  if (!activity) return undefined;
  const runs = currentRuns(activity);
  if (!runs) return null;
  const primary = { id: activity.primary, coding: 0, planned: 0, outside: 0, unlinked: 0 };
  const service = { ...primary, id: activity.service };
  const total = { coding: 0, planned: 0, outside: 0, unlinked: 0, queued: 0, testing: 0, probe: 0, other: 0 };
  const planned = new Map<string, QueueRun>();
  const extra: QueueRun[] = [];
  for (const run of runs.values()) {
    const role = run.session_id === primary.id ? primary : service;
    total[run.kind]++;
    if (run.kind === "coding") {
      total[run.relation]++;
      role.coding++;
      role[run.relation]++;
    }
    if (run.relation === "planned") planned.set(run.worker_id, run);
    else extra.push(run);
  }
  return { total, primary, service, planned, extra, runs, limit: activity.provider_limit };
}

export type Activity = ReturnType<typeof summarizeActivity>;

export function boardHeader(session: SessionDetail, activity: Activity) {
  if (!activity) return activity;
  const { primary, service, total, limit, runs } = activity;
  if (session.id !== primary.id && session.id !== service.id) return undefined;
  const speech = primary.id === "example-project" && service.id === "example-project-service";
  const peer = session.id === primary.id ? service.id : primary.id;
  return {
    coding: total.coding,
    limit: limit !== undefined && Number.isSafeInteger(limit) && limit > 0 ? limit : undefined,
    roles: [
      { label: speech ? "runs.speech" : "runs.primary", coding: primary.coding },
      { label: speech ? "runs.supervisor" : "runs.service", coding: service.coding }
    ] as const,
    running: session.counts.running ?? 0, cards: session.worker_count,
    hasWork: runs.size > 0,
    peer: [...runs.values()].some(run => run.session_id === peer) ? peer : null
  };
}

function timestamp(value?: string | null) {
  const time = Date.parse(value ?? "");
  return Number.isFinite(time) ? time : 0;
}

const priority = ["pending", "deferred", "issuing", "blocked", "failed", "manual", "done", "running", "landed", "excluded"];

function uniqueRows(queues: QueueOverview[]) {
  const sections = queues.map(queue => queue.tasks.map(task => ({
    task,
    file: queue.file,
    shared: !!queue.activity,
    time: timestamp(task.updated_at) || timestamp(queue.updated_at),
    phaseKnown: !!task.phase && task.phase !== task.status
  })));
  // Resolve logical IDs first: an obsolete attempt must not claim another row's worker.
  const ranked = sections.flat().sort((a, b) => Number(b.shared) - Number(a.shared) || b.time - a.time ||
    priority.indexOf(b.task.status) - priority.indexOf(a.task.status) ||
    Number(!!b.task.worker_id) - Number(!!a.task.worker_id) ||
    Number(b.phaseKnown) - Number(a.phaseKnown) ||
    timestamp(b.task.finished_at) - timestamp(a.task.finished_at) ||
    (a.file ?? "").localeCompare(b.file ?? "") || a.task.id.localeCompare(b.task.id) ||
    (a.task.worker_id ?? "").localeCompare(b.task.worker_id ?? ""));
  const ids = new Set<string>();
  const workers = new Set<string>();
  const selected = new Set<typeof ranked[number]>();
  for (const candidate of ranked) {
    const { id, worker_id } = candidate.task;
    if (ids.has(id)) continue;
    ids.add(id);
    if (worker_id && (!candidate.shared || candidate.task.run_count)) {
      if (workers.has(worker_id)) continue;
      workers.add(worker_id);
    }
    selected.add(candidate);
  }
  return queues.map((queue, index) => {
    const tasks = sections[index].filter(row => selected.has(row)).map(row => row.task);
    const counts: Record<string, number> = {};
    for (const { status } of tasks) counts[status] = (counts[status] ?? 0) + 1;
    return { ...queue, tasks, counts, active_count: (counts.pending ?? 0) + (counts.running ?? 0) };
  });
}

export function sessionFlow(pages: SessionDetail[], queues: QueueOverview[], stale = false) {
  const session = pages[0]!;
  const workers = pages.flatMap(page => page.workers);
  const ids = new Set(session.worker_ids ?? workers.map(w => w.id));
  const landed = new Set(session.landed_ids ?? workers.filter(w => w.landed_at).map(w => w.id));
  const coding = new Set(session.now?.map(w => w.id));
  const testing = new Set(session.testing_ids ?? workers.filter(w => w.acceptance === "running").map(w => w.id));
  const snapshots = new Map<string | QueueOverview, QueueOverview>();
  for (const queue of queues) {
    if (queue.activity) {
      if (session.id !== queue.activity.primary && session.id !== queue.activity.service) continue;
    } else if (queue.name !== session.id && !queue.tasks.some(t => t.worker_id && ids.has(t.worker_id))) continue;
    const key = queue.file || queue;
    const previous = snapshots.get(key);
    if (queue.activity && previous?.activity) {
      const a = previous.activity;
      const b = queue.activity;
      const first = currentRuns(a);
      const next = currentRuns(b);
      const agree = a.primary === b.primary && a.service === b.service && first && next &&
        first.size === next.size && [...first.values()].every(run => {
          const other = next.get(run.worker_id);
          return other && other.run_count === run.run_count && other.session_id === run.session_id &&
            other.kind === run.kind && other.relation === run.relation && other.task_id === run.task_id;
        });
      snapshots.set(key, { ...queue, activity: { ...b, runs: agree ? b.runs : null,
        provider_limit: a.provider_limit === b.provider_limit ? b.provider_limit : undefined } });
    } else if (queue.activity || !previous || (!previous.activity && timestamp(queue.updated_at) > timestamp(previous.updated_at))) {
      snapshots.set(key, queue);
    } else if (!previous.activity && timestamp(queue.updated_at) === timestamp(previous.updated_at)) {
      snapshots.set(key, { ...queue, tasks: [...previous.tasks, ...queue.tasks] });
    }
  }

  function reconcile(task: QueueTask): QueueTask {
    const id = task.worker_id;
    if (task.projection || !id || task.status === "excluded" || task.status === "landed") return task;
    if (landed.has(id)) return { ...task, status: "landed", phase: "landed", error: null };
    const checking = testing.has(id);
    if (task.status === "running" && task.phase && task.phase !== "running") {
      if (!checking || (task.phase !== "coding" && task.phase !== "rework")) return task;
    }
    const phase = checking ? "acceptance" : coding.has(id) ? "rework" : null;
    if (phase) {
      return { ...task, status: "running", phase, error: null, resumed: task.status !== "running" || task.resumed };
    }
    // A lead can rerun checks outside the dispatcher after the recorded handoff.
    const check = session.check_times?.[id];
    if (task.status === "done" && check && timestamp(check) > timestamp(task.finished_at ?? task.updated_at)) {
      return { ...task, finished_at: check };
    }
    return task;
  }

  const relevant = uniqueRows([...snapshots.values()].map(q => q.activity ? q : { ...q, tasks: q.tasks.map(reconcile) }))
    .map(q => ({ ...q, tasks: resolveWaits(q.tasks) }));
  const linked = relevant.filter(q => q.activity);
  const shared = linked[0]?.activity;
  const activity = (stale && shared) || linked.length > 1 ? null : summarizeActivity(shared);
  // Only the shared file is authoritative, even when the local session has private queues.
  const scopePlan = activity ? summarize(linked[0]!.tasks) : null;
  const backlog = scopePlan && !scopePlan.unknown
    ? { undispatched: scopePlan.undispatched, ready: scopePlan.ready } : null;
  // An unbound attempt during resume is local uncertainty, not an
  // outage of the whole queue. Never show a stale or ambiguous plan.
  const partialBacklog = scopePlan?.unknown ? {
    undispatched: scopePlan.undispatched, ready: scopePlan.ready, unknown: scopePlan.unknown
  } : null;
  shared?.runs?.forEach(run => landed.delete(run.worker_id));
  const tasks = relevant.flatMap(q => q.tasks);
  for (const t of tasks) {
    if (t.projection && t.worker_id) landed.delete(t.worker_id);
    if (t.status === "landed") landed.add(t.worker_id || `queue:${t.id}`);
  }
  const plan = summarize(tasks);
  return {
    relevant, plan, stages: cycleStages(tasks), results: results(tasks), activity, backlog, partialBacklog,
    landed: landed.size,
    testing: plan.testing,
    reviewing: plan.reviewing,
    awaiting: plan.awaiting,
    pending: plan.undispatched
  };
}

function order(task: QueueTask) {
  if (task.cycle) return 0;
  if (task.status === "done" && task.worker_id) return 0;
  if (task.status === "running") return 1;
  if (task.status === "pending") return 2;
  if (task.status === "deferred") return 3;
  return task.status === "landed" ? 5 : 4;
}

function workRows(activity: Activity, rows: QueueTask[], pages: SessionDetail[]) {
  if (!activity) return [];
  const planned = new Map(rows.filter(task => task.status === "running").map(task => [task.worker_id, task]));
  const workers = new Map(pages.flatMap(page => page.workers.map(worker =>
    [worker.id, { worker, session: page.id }] as const)));
  const work = [];
  for (const run of activity.runs.values()) {
    const task = run.relation === "planned" ? planned.get(run.worker_id) : undefined;
    if (run.relation === "planned" && (!task || task.run_count !== run.run_count || task.id !== run.task_id)) continue;
    const card = workers.get(run.worker_id);
    const worker = card?.worker;
    const now = pages.find(page => page.id === run.session_id)?.now?.find(line => line.id === run.worker_id);
    const matches = !card || (card.session === run.session_id && card.worker.session_id === run.session_id &&
      card.worker.run_count === run.run_count);
    const name = matches ? now?.title || worker?.title : null;
    const phase = matches ? now?.phase ?? worker?.phase : null;
    const action = task?.build?.stage === "group" ? "runs.buildGroup"
      : task?.build?.stage === "waiting" ? "runs.buildWaiting" : task?.build?.stage === "active" ? "runs.buildActive"
      : run.kind === "testing" || task?.phase === "acceptance" ? "runs.checking"
      : run.kind !== "coding" ? `runs.${run.kind}` as const
      : phase === "command" ? "runs.command" : "runs.codingNow";
    const taskId = run.relation === "unlinked" ? null : run.task_id;
    const summary = { name: name || taskId, relation: run.relation, action } as const;
    work.push({
      run, task, taskId, summary, model: matches ? worker?.model : null,
      detailAction: matches ? worker?.current_action || now?.current_action : null
    });
  }
  return work.sort((a, b) => Number(b.run.kind === "coding") - Number(a.run.kind === "coding"));
}

export type WorkRow = ReturnType<typeof workRows>[number];

// Only verified tickets belong here. Do not infer a build from a worker's
// last command or mark an unknown/legacy test as stuck. Age != ETA: a
// dependency or a ready integration can run ahead of a normal check.
export function splitWork(work: WorkRow[]) {
  const active: WorkRow[] = [], queued: WorkRow[] = [];
  let first = 0, repeat = 0;
  for (const row of work) {
    if (row.task?.build?.stage === "waiting") { queued.push(row); continue; }
    active.push(row);
    if (row.run.kind !== "coding" || row.run.relation !== "planned") continue;
    if (row.run.run_count === 1) first++;
    else if (row.run.run_count > 1) repeat++;
  }
  queued.sort((a, b) => (timestamp(a.task?.build?.since) || Infinity) - (timestamp(b.task?.build?.since) || Infinity));
  return { active, queued, first, repeat };
}

export function queueFlow(queue: QueueOverview, pages: SessionDetail[] = []) {
  const rows = resolveWaits(queue.tasks).sort((a, b) => order(a) - order(b) ||
    (order(a) === 0 ? timestamp(a.finished_at ?? a.updated_at) - timestamp(b.finished_at ?? b.updated_at) : 0));
  const awaiting = rows.filter(task => order(task) === 0);
  const plan = summarize(rows);
  const running = rows.filter(task => task.status === "running");
  const atLimit = !queue.autonomous && !!queue.lead_limit && awaiting.length >= queue.lead_limit;
  const stopped = queue.dispatcher === false && (plan.ready > 0 || running.some(t => !t.resumed) ||
    !!queue.autonomous && (awaiting.length > 0 || plan.undispatched > 0));
  const activity = summarizeActivity(queue.activity);
  const work = workRows(activity, rows, pages);
  const visible = new Set(work.map(item => item.task));
  const firstDecision = awaiting.find(task => !task.cycle && (!task.decision || task.decision === "needed"));
  const stages = cycleStages(awaiting);
  const remaining = rows.filter(task => !visible.has(task) && task !== firstDecision);
  // A preview in the source order, not a prediction of dispatcher priority.
  const ready = remaining.filter(task => task.status === "pending");
  const deferred = remaining.filter(task => task.status === "deferred");
  const explained = deferred.filter(task => task.depends_on?.length || task.error || (task.phase && task.phase !== task.status));
  const preview = (ready.length ? ready : explained.length ? explained : deferred).slice(0, 3);
  return { rows, awaiting, stages, plan, activity, work, remaining, preview, firstDecision, results: results(awaiting), coding: plan.coding, stopped, atLimit,
    lastSpare: plan.ready === 1 && queue.counts.pending === 1 && running.length > 0 && !stopped,
    noReserve: !plan.ready && (running.length > 0 || awaiting.length > 0) };
}
