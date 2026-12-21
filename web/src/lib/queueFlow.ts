import type { QueueOverview, QueueTask, SessionDetail } from "../api";

export function sessionFlow(pages: SessionDetail[], queues: QueueOverview[]) {
  const session = pages[0]!;
  const workers = pages.flatMap(page => page.workers);
  const ids = new Set(session.worker_ids ?? workers.map(w => w.id));
  const landed = new Set(session.landed_ids ?? workers.filter(w => w.landed_at).map(w => w.id));
  const coding = new Set(session.now?.map(w => w.id));
  const testing = new Set(session.testing_ids ?? workers.filter(w => w.acceptance === "running").map(w => w.id));
  const relevant = queues.filter(q => q.name === session.id || q.tasks.some(t => t.worker_id && ids.has(t.worker_id)))
    .map(q => {
      const counts = { ...q.counts };
      const tasks = q.tasks.map(t => {
        const id = t.worker_id;
        if (!id || t.status === "landed" || t.status === "running") return t;
        const phase = landed.has(id) ? "landed" : testing.has(id) ? "acceptance" : coding.has(id) ? "rework" : null;
        if (!phase) {
          // A lead can rerun a worker outside the dispatcher. The queue still
          // has the previous handoff time, not the latest acceptance time.
          const check = session.check_times?.[id];
          const ready = Date.parse(t.finished_at ?? t.updated_at ?? "");
          return t.status === "done" && check && Number.isFinite(Date.parse(check)) &&
            (!Number.isFinite(ready) || Date.parse(check) > ready) ? {...t, finished_at:check} : t;
        }
        counts[t.status] = Math.max(0, (counts[t.status] ?? 0) - 1);
        const status = phase === "landed" ? "landed" : "running";
        counts[status] = (counts[status] ?? 0) + 1;
        return { ...t, status, phase, error: null, resumed: true };
      });
      return { ...q, tasks, counts, active_count: (counts.pending ?? 0) + (counts.running ?? 0) };
    });
  const tasks = relevant.flatMap(q => q.tasks);
  for (const t of tasks) {
    if (t.status === "landed") landed.add(t.worker_id ?? `queue:${t.id}`);
  }
  const active = tasks.filter(t => t.status === "running");
  return {
    relevant,
    landed: landed.size,
    testing: active.filter(t => t.phase === "acceptance").length,
    reviewing: active.filter(t => t.phase?.startsWith("reviewing")).length,
    awaiting: tasks.filter(t => t.status === "done" && t.worker_id && !landed.has(t.worker_id)).length,
    pending: tasks.filter(t => t.status === "pending").length
  };
}

function order(task: QueueTask) {
  if (task.status === "done" && task.worker_id) return 0;
  if (task.status === "running") return 1;
  if (task.status === "pending") return 2;
  return task.status === "landed" ? 4 : 3;
}

export function queueFlow(queue: QueueOverview) {
  const rows = [...queue.tasks].sort((a, b) => order(a) - order(b) ||
    (order(a) === 0 ? (a.finished_at ?? a.updated_at ?? "").localeCompare(b.finished_at ?? b.updated_at ?? "") : 0));
  const awaiting = rows.filter(task => order(task) === 0);
  const pending = queue.counts.pending ?? 0;
  const running = rows.filter(task => task.status === "running");
  const coding = running.filter(task => task.phase === "coding" || task.phase === "rework").length;
  const atLimit = !!queue.lead_limit && awaiting.length >= queue.lead_limit;
  const stopped = queue.dispatcher === false && (pending > 0 || running.some(t => !t.resumed));
  return { rows, awaiting, coding, stopped, atLimit,
    lastSpare: pending === 1 && running.length > 0 && !stopped,
    noReserve: !pending && (running.length > 0 || awaiting.length > 0) };
}
