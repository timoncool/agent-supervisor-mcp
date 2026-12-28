import type { QueueOverview, QueueTask, SessionDetail } from "../api";

export function waitingReason(task: QueueTask) {
  const phase = task.phase?.trim();
  const text = phase && phase !== "deferred" ? phase : task.error?.trim();
  if (!text) return task.depends_on?.length ? "dependencies" : "other";
  const primary = text.split(/[;；]/, 1)[0];
  if (/тз|технич\S* задан|\b(?:brief|spec(?:ification)?s?|requirements?)\b|任务书|需求/i.test(primary)) return "brief";
  if (/проб[ауыое]|баз[ауыое]|\b(?:probe|baseline|base|sample)\b|探测|基线|试跑/i.test(primary)) return "probe";
  if (/общие файлы|пересеч|overlap|shared files|文件冲突/i.test(primary)) return "other";
  if (/жд[её]т|ожидание|зависим|\b(?:wait(?:ing)? for|depends? on|dependenc\w*)\b|依赖/i.test(primary)) return "dependencies";
  return "other";
}

function summarize(tasks: QueueTask[]) {
  const plan = {
    total: 0, excluded: 0, undispatched: 0, ready: 0, deferred: 0,
    reasons: { dependencies: 0, probe: 0, brief: 0, other: 0 },
    running: 0, coding: 0, testing: 0, reviewing: 0, awaiting: 0, landed: 0,
    failed: 0, manual: 0, unassigned: 0, unknown: 0
  };
  for (const task of tasks) {
    if (task.status === "excluded") {
      plan.excluded++;
      continue;
    }
    plan.total++;
    switch (task.status) {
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
  return plan;
}

export type Plan = ReturnType<typeof summarize>;

function timestamp(value?: string | null) {
  const time = Date.parse(value ?? "");
  return Number.isFinite(time) ? time : 0;
}

const priority = ["pending", "deferred", "blocked", "failed", "manual", "done", "running", "landed", "excluded"];

function uniqueRows(queues: QueueOverview[]) {
  const sections = queues.map(queue => queue.tasks.map(task => ({
    task,
    file: queue.file,
    time: timestamp(task.updated_at) || timestamp(queue.updated_at),
    phaseKnown: !!task.phase && task.phase !== task.status
  })));
  // Resolve logical IDs first: an obsolete attempt must not claim another row's worker.
  const ranked = sections.flat().sort((a, b) => b.time - a.time ||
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
    if (worker_id && workers.has(worker_id)) continue;
    if (worker_id) workers.add(worker_id);
    selected.add(candidate);
  }
  return queues.map((queue, index) => {
    const tasks = sections[index].filter(row => selected.has(row)).map(row => row.task);
    const counts: Record<string, number> = {};
    for (const { status } of tasks) counts[status] = (counts[status] ?? 0) + 1;
    return { ...queue, tasks, counts, active_count: (counts.pending ?? 0) + (counts.running ?? 0) };
  });
}

export function sessionFlow(pages: SessionDetail[], queues: QueueOverview[]) {
  const session = pages[0]!;
  const workers = pages.flatMap(page => page.workers);
  const ids = new Set(session.worker_ids ?? workers.map(w => w.id));
  const landed = new Set(session.landed_ids ?? workers.filter(w => w.landed_at).map(w => w.id));
  const coding = new Set(session.now?.map(w => w.id));
  const testing = new Set(session.testing_ids ?? workers.filter(w => w.acceptance === "running").map(w => w.id));
  const snapshots = new Map<string | QueueOverview, QueueOverview>();
  for (const queue of queues) {
    if (queue.name !== session.id && !queue.tasks.some(t => t.worker_id && ids.has(t.worker_id))) continue;
    const key = queue.file || queue;
    const previous = snapshots.get(key);
    if (!previous || timestamp(queue.updated_at) > timestamp(previous.updated_at)) {
      snapshots.set(key, queue);
    } else if (timestamp(queue.updated_at) === timestamp(previous.updated_at)) {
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

  const relevant = uniqueRows([...snapshots.values()].map(q => ({ ...q, tasks: q.tasks.map(reconcile) })));
  const tasks = relevant.flatMap(q => q.tasks);
  for (const t of tasks) {
    if (t.projection && t.worker_id) landed.delete(t.worker_id);
    if (t.status === "landed") landed.add(t.worker_id || `queue:${t.id}`);
  }
  const plan = summarize(tasks);
  return {
    relevant, plan,
    landed: landed.size,
    testing: plan.testing,
    reviewing: plan.reviewing,
    awaiting: plan.awaiting,
    pending: plan.undispatched
  };
}

function order(task: QueueTask) {
  if (task.status === "done" && task.worker_id) return 0;
  if (task.status === "running") return 1;
  if (task.status === "pending") return 2;
  if (task.status === "deferred") return 3;
  return task.status === "landed" ? 5 : 4;
}

export function queueFlow(queue: QueueOverview) {
  const rows = [...queue.tasks].sort((a, b) => order(a) - order(b) ||
    (order(a) === 0 ? timestamp(a.finished_at ?? a.updated_at) - timestamp(b.finished_at ?? b.updated_at) : 0));
  const awaiting = rows.filter(task => order(task) === 0);
  const plan = summarize(rows);
  const running = rows.filter(task => task.status === "running");
  const atLimit = !!queue.lead_limit && awaiting.length >= queue.lead_limit;
  const stopped = queue.dispatcher === false && (plan.ready > 0 || running.some(t => !t.resumed));
  return { rows, awaiting, plan, coding: plan.coding, stopped, atLimit,
    lastSpare: plan.ready === 1 && queue.counts.pending === 1 && running.length > 0 && !stopped,
    noReserve: !plan.ready && (running.length > 0 || awaiting.length > 0) };
}
