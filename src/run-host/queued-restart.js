// Rolling upgrade of a dedicated *waiting* host. Never restart a model,
// an executing command, a multi-stage setup, or a host with a receipt.
// The platform adapter pins a specific, childless host before entering.
// Supersession uses the same terminal-turn recovery and full acceptance
// path as a normal run. No verdict is synthesized by this module.
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { acceptanceTree } from "../app/acceptance-tree.js";
import { batchPlan } from "../app/cargo-batch.js";
import { batchPatch } from "../app/cargo-batch-tree.js";
import { buildLanes } from "../infra/cargo-lanes.js";
import { incrementalHostTest } from "../infra/cargo-freshness.js";
import { dataDir } from "../infra/paths.js";
import { runGitAsync } from "../infra/git.js";
import { openDb, runIdFor } from "../infra/store/db.js";
import { appendTaskEvent } from "../infra/store/events.js";
import { recoveredRow } from "../infra/store/reconcile.js";
import { getTask, isPidAlive, overlapAllowed, rowToTask } from "../infra/store/tasks.js";
import { settleWithAcceptance } from "./finalize.js";

function requireState(ok) {
  if (!ok) throw Error("cargo_restart_state_changed");
}

// A pre-upgrade recovery process can have read a dead host just before
// the move committed. Reattach only a proven, still-live check, never a
// pass. The old exit recovery and requeue event stay in the audit log.
export async function reattachWaitingCheck(id, eventId, apply = false) {
  const task = await getTask(id, { hydrateGoal: false });
  const db = openDb();
  const runId = runIdFor(id, task.run_count);
  const event = db.prepare("SELECT payload,created_at FROM task_events WHERE id=? AND task_id=? AND run_id=? " +
    "AND actor='supervisor' AND event_type='supervisor.acceptance_requeued'").get(eventId, id, runId);
  requireState(event);
  const move = JSON.parse(event.payload), a = task.acceptance_results;
  requireState(move.type === "supervisor.acceptance_requeued" && move.run === task.run_count &&
    task.status === "completed" && task.run_host_pid === move.previous_host && task.exit_code === 0 &&
    !task.cancel_requested_at && !task.attention_reason && !task.landed_at && !task.landed_head &&
    a?.status === "interrupted" && a.passed == null && a.run === move.run && !a.checks &&
    a.supervisor_pid === move.previous_host && a.started_at === move.previous_started_at &&
    acceptanceTree(task) === move.tree);
  const plan = batchPlan(task, move.tree, move.supervisor_pid);
  requireState(plan);
  const tickets = new DatabaseSync(join(dataDir, "cargo-turns.sqlite"), { timeout: 1000 });
  try {
    tickets.exec("BEGIN IMMEDIATE");
    const list = tickets.prepare("SELECT b.offer,b.receipt FROM turns t JOIN turn_info i USING(token) " +
      "JOIN turn_batch b USING(token) WHERE i.task_id=? AND i.attempt=? AND i.kind='acceptance' AND t.expires>?")
      .all(id, move.run, Date.now());
    requireState(list.length === 1 && !list[0].receipt && isDeepStrictEqual(JSON.parse(list[0].offer), plan.offer));
    db.exec("BEGIN IMMEDIATE");
    try {
      requireState(isDeepStrictEqual(task,rowToTask(db.prepare("SELECT * FROM tasks WHERE id=?").get(id), { hydrateGoal:false })));
      requireState(!db.prepare("SELECT 1 FROM run_claims WHERE task_id=?").get(id));
      const after = db.prepare("SELECT event_type,actor FROM task_events WHERE task_id=? AND id>?").all(id,eventId);
      requireState(after.length > 0 && after.every(e => e.actor === "supervisor" && e.event_type === "supervisor.exit_recovered"));
      requireState(isPidAlive(move.supervisor_pid) && !isPidAlive(move.previous_host));
      const state = {status:"running", passed:null, run:move.run, supervisor_pid:move.supervisor_pid, started_at:event.created_at};
      requireState(db.prepare("UPDATE runs SET run_status='running',finished_at=NULL WHERE id=? AND task_id=? AND attempt=? " +
        "AND worktree_path=? AND base_sha=? AND run_status='completed' AND finished_at=?")
        .run(runId,id,move.run,task.worktree_path,task.base_commit,task.completed_at).changes === 1);
      requireState(db.prepare("UPDATE tasks SET run_host_pid=?,acceptance_results=?,exit_code=NULL,updated_at=?," +
        "current_action='Running acceptance' WHERE id=? AND run_count=? AND run_host_pid=?")
        .run(move.supervisor_pid,JSON.stringify(state),new Date().toISOString(),id,move.run,move.previous_host).changes === 1);
      db.exec(apply ? "COMMIT" : "ROLLBACK");
    } catch (e) { if (db.isTransaction) db.exec("ROLLBACK"); throw e; }
  } finally { if (tickets.isTransaction) tickets.exec("ROLLBACK"); tickets.close(); }
  if (apply) await appendTaskEvent(id,{type:"supervisor.acceptance_reattached",event_id:eventId,run:move.run,
    supervisor_pid:move.supervisor_pid},{runId,actor:"supervisor"});
  return move.supervisor_pid;
}

export function waitingCheck(task, expected) {
  const a = task?.acceptance_results;
  return !!task && task.id === expected.id && task.session_id === expected.session &&
    task.run_count === expected.attempt && task.run_host_pid === expected.host &&
    Number.isSafeInteger(expected.host) && expected.host > 0 && expected.host !== process.pid &&
    task.status === "completed" && task.phase == null && task.exit_code == null && !task.signal &&
    task.worker === "codex" && task.workspace_kind === "git_worktree" && task.cwd === task.worktree_path &&
    !task.cancel_requested_at && !task.attention_reason && !task.landed_at && !task.landed_head &&
    !task.landed_branch && !task.error && !!task.completed_at && task.run_evidence?.run === expected.attempt &&
    task.run_evidence?.structured_report?.valid === true && a?.status === "running" && a.passed === null &&
    a.supervisor_pid === expected.host && a.run === expected.attempt && !a.checks && !a.finished_at;
}

// Recheck both stores under short write locks. A lost race means no signal.
// The ticket is deliberately left untouched if any assertion fails.
export async function transferWaiter(db, tickets, task, target, retirePinned, now = Date.now(), lanesReady = false) {
  const { id, run_count: attempt, run_host_pid: host } = task;
  const runId = runIdFor(id, attempt);
  tickets.exec("BEGIN IMMEDIATE");
  try {
    const rows = tickets.prepare("SELECT t.token,i.started,i.kind,t.target,b.token AS offer,g.member FROM turns t " +
      "JOIN turn_info i USING(token) LEFT JOIN turn_batch b USING(token) LEFT JOIN turn_group g ON g.member=t.token " +
      "WHERE i.task_id=? AND i.attempt=? AND t.expires>?").all(id, attempt, now);
    const [row] = rows;
    requireState(rows.length === 1 && row.kind === "acceptance" && row.target === target &&
      row.started === null && row.member == null);
    if (row.offer != null) {
      // A legacy batch host may switch to a prepared lane only before
      // selection. Reject delivered offers and the leader-selection gap.
      requireState(lanesReady);
      const pending = tickets.prepare("SELECT cohort,offer,receipt FROM turn_batch WHERE token=?").get(row.token);
      requireState(pending?.cohort && !pending.receipt && JSON.parse(pending.offer).pid === host);
      requireState(!tickets.prepare("SELECT 1 FROM turn_batch b JOIN turns t USING(token) JOIN turn_info i USING(token) " +
        "WHERE b.cohort=? AND t.target=? AND t.expires>? AND i.started IS NOT NULL").get(pending.cohort, target, now));
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      const fresh = rowToTask(db.prepare("SELECT * FROM tasks WHERE id=?").get(id), { hydrateGoal: false });
      requireState(isDeepStrictEqual(task, fresh) && waitingCheck(fresh, {id, attempt, host, session: task.session_id}));
      requireState(db.prepare("SELECT 1 FROM runs WHERE task_id=? AND attempt=? AND id=? AND run_status='running' " +
        "AND finished_at IS NULL AND worktree_path=? AND base_sha=?").get(id, attempt, runId, task.worktree_path, task.base_commit));
      requireState(!db.prepare("SELECT 1 FROM run_claims WHERE task_id=?").get(id));
      const last = db.prepare("SELECT actor,event_type,payload FROM task_events WHERE task_id=? AND run_id=? ORDER BY seq DESC LIMIT 1").get(id, runId);
      requireState(last?.actor === task.worker && last.event_type === "turn.completed" &&
        JSON.parse(last.payload).type === last.event_type);
      requireState(!db.prepare("SELECT 1 FROM task_events WHERE task_id=? AND run_id=? AND " +
        "(actor='lead' OR event_type IN ('supervisor.acceptance','supervisor.landed','turn.failed'))").get(id, runId));
      requireState(!isPidAlive(task.pid) && isPidAlive(host));
      const updated = db.prepare("UPDATE tasks SET run_host_pid=?,acceptance_results=json_set(acceptance_results,'$.supervisor_pid',?) " +
        "WHERE id=? AND run_count=? AND run_host_pid=?").run(process.pid, process.pid, id, attempt, host);
      requireState(updated.changes === 1);
      if (row.offer != null) tickets.prepare("DELETE FROM turn_batch WHERE token=?").run(row.token);
      for (const name of ["turn_priority", "turn_info", "turns"]) tickets.prepare("DELETE FROM " + name + " WHERE token=?").run(row.token);
      requireState(await retirePinned(host) === true);
      db.exec("COMMIT");
    } catch (e) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw e;
    }
    tickets.exec("COMMIT");
  } catch (e) {
    if (tickets.isTransaction) tickets.exec("ROLLBACK");
    throw e;
  }
}

export async function restartWaitingCheck(expected, pin) {
  const task = await getTask(expected.id, { hydrateGoal: false });
  requireState(overlapAllowed() && waitingCheck(task, expected));
  const tree = acceptanceTree(task);
  const plan = batchPlan(task, tree, process.pid);
  requireState(plan && !plan.before.length && plan.prefix.length === 1 &&
    plan.tail.every(c => c === "git diff --check") &&
    await incrementalHostTest({ target: plan.target, sessionId: task.session_id, command: plan.prefix[0], env: process.env }));
  const lanesReady = !!buildLanes(task.acceptance, task, plan.target)?.length;
  const parent = await runGitAsync(task.project_root, ["rev-parse", "HEAD"]);
  requireState(await batchPatch(task, tree, parent));
  const db = openDb();
  const tickets = new DatabaseSync(join(dataDir, "cargo-turns.sqlite"), { timeout: 1000 });
  try {
    const handle = await pin(task);
    try { await transferWaiter(db, tickets, task, plan.target, handle.retire, Date.now(), lanesReady); }
    finally { handle.close(); }
  } finally { tickets.close(); }
  const runId = runIdFor(task.id, task.run_count);
  const now = new Date().toISOString();
  const record = { ...task, run_host_pid: process.pid, acceptance_results: null };
  const next = recoveredRow(record, record.run_evidence, now);
  const run = { record, live: record, runId, logPath: task.run_log, writeChain: Promise.resolve() };
  await appendTaskEvent(task.id, { type: "supervisor.acceptance_requeued", previous_host: expected.host,
    supervisor_pid: process.pid, run: task.run_count, tree, reason: "legacy_cargo_wait",
    previous_started_at: task.acceptance_results.started_at, recovered_from: "turn.completed" },
  { runId, actor: "supervisor" }).catch(e => process.stderr.write("restart audit: " + e.message + "\n"));
  await settleWithAcceptance(run, next, record.acceptance, now);
  return run.live.acceptance_results;
}
