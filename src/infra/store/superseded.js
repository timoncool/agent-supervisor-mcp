import { openDb, runIdFor, runWithRetry } from "./db.js";
import { storedForm } from "./event-body.js";

// A resumed task may have lost its old host before it wrote an exit.
// Never infer success (or an exit time) from a later, successful attempt.
// The timestamp below is when the loss was recorded, not an inferred exit.
function proven(db, id, head) {
  const task = db.prepare("SELECT * FROM tasks WHERE id=?").get(id);
  if (!task || task.status !== "completed" || task.exit_code !== 0 || task.phase ||
      !task.landed_at || !head || task.landed_head !== head || task.run_count < 2 ||
      db.prepare("SELECT 1 FROM run_claims WHERE task_id=?").get(id)) return [];
  const runs = db.prepare("SELECT * FROM runs WHERE task_id=? ORDER BY attempt").all(id);
  const last = runs.at(-1);
  if (runs.length !== task.run_count || !runs.every((run, i) =>
    run.id === runIdFor(id, i + 1) && run.attempt === i + 1 && run.worktree_path === task.worktree_path &&
    run.branch === "worker/" + id && Number.isFinite(Date.parse(run.started_at))) ||
    last.base_sha !== task.base_commit || last.run_status !== "completed" ||
    !(Date.parse(last.finished_at) >= Date.parse(last.started_at)) ||
    !(Date.parse(task.landed_at) >= Date.parse(last.finished_at))) return [];
  const receipts = db.prepare("SELECT payload FROM task_events WHERE task_id=? AND run_id=? AND actor='supervisor' AND event_type='supervisor.landed'").all(id, last.id);
  if (receipts.length !== 1) return [];
  const receipt = JSON.parse(receipts[0].payload);
  if (receipt.head !== head || receipt.branch !== task.landed_branch || receipt.landed_at !== task.landed_at ||
      receipt.target !== task.project_root || receipt.match_complete === false) return [];
  return runs.slice(0, -1).filter((run, i) => {
    const next = runs[i + 1];
    if (run.run_status !== "running" || run.finished_at !== null || !next.finished_at ||
        next.run_status !== "completed" || !(Date.parse(run.started_at) < Date.parse(next.started_at))) return false;
    const events = db.prepare("SELECT created_at,event_type FROM task_events WHERE task_id=? AND run_id=?").all(id, run.id);
    return events.length && events.every(e => Date.parse(e.created_at) < Date.parse(next.started_at) &&
      !/^(turn\.(completed|failed)|supervisor\.(acceptance|landed|completed|failed|cancelled|lost))$/.test(e.event_type));
  });
}

export function reconcileSuperseded(id, head, db = openDb()) {
  return runWithRetry(db, () => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const stale = proven(db, id, head);
      for (const run of stale) {
        const now = new Date().toISOString();
        const event = { type: "supervisor.superseded_lost", run: run.attempt, previous: run.run_status,
          next_run: runIdFor(id, run.attempt + 1), landed_head: head, detected_at: now, exit_time_unknown: true };
        const stored = storedForm(event);
        const result = db.prepare("UPDATE runs SET run_status='lost',finished_at=? WHERE id=? AND task_id=? AND run_status='running' AND finished_at IS NULL").run(now, run.id, id);
        if (result.changes !== 1) throw new Error("superseded attempt changed");
        db.prepare(`INSERT INTO task_events(task_id,run_id,seq,created_at,actor,event_type,payload,payload_sha256)
          SELECT ?,?,COALESCE(MAX(seq),0)+1,?,'supervisor',?,?,? FROM task_events WHERE task_id=?`)
          .run(id, run.id, now, event.type, stored.payload, stored.sha256, id);
      }
      db.exec("COMMIT");
      return stale.map(run => run.id);
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
}
