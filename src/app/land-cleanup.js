import "./compose.js";
import { ensureFilesystem, openDb, runIdFor } from "../infra/store/db.js";
import { appendTaskEvent } from "../infra/store/events.js";
import { getTask, readActiveTasks } from "../infra/store/tasks.js";
import { landedReceipt } from "./cleanup-facts.js";
import { retireLandedBranch } from "./land-branch.js";
import { reconcileSuperseded } from "../infra/store/superseded.js";
import { assessWorktree, recordRemoval, removeSafeWorktree } from "./cleanup-plan.js";
import { lstat } from "node:fs/promises";

const disabled = () => process.env.AGENT_SUPERVISOR_NO_AUTO_CLEANUP === "1";
const actor = "land_cleanup";
const landOnly = { landOnly: true };

function warn(error) {
  process.stderr.write(`[agent-supervisor] land cleanup: ${error.message.split("\n")[0]}\n`);
}

async function retained(task, reason) {
  const runId = runIdFor(task.id, task.run_count);
  const prior = openDb().prepare(`
    SELECT payload FROM task_events WHERE task_id=? AND run_id=? AND event_type='supervisor.cleanup_deferred'
      AND actor=? ORDER BY seq DESC LIMIT 1
  `).get(task.id, runId, actor);
  const last = prior && JSON.parse(prior.payload);
  if (last?.reason !== reason || last?.landed_at !== task.landed_at) {
    await appendTaskEvent(task.id, {
      type: "supervisor.cleanup_deferred", reason, landed_at: task.landed_at
    }, { actor, runId });
  }
  return { status: "retained", reason };
}

// A service sweep can wake between the SQL commit and the land RPC's
// cleanup. Share the result, not just the database mutex: both callers
// must observe the same checkout removal. Ref retirement is a separate step.
const inFlight = new Map();
export function cleanupLandedWorker(taskId, head) {
  const key = JSON.stringify([taskId, head]);
  if (inFlight.has(key)) return inFlight.get(key);
  const work = cleanupOnce(taskId, head).finally(() => inFlight.delete(key));
  inFlight.set(key, work);
  return work;
}

async function cleanupOnce(taskId, head) {
  if (disabled()) return { status: "disabled" };
  let task;
  try {
    task = await getTask(taskId);
    if (!task?.worktree_path || task.status !== "completed" || task.exit_code !== 0 ||
        task.landed_head !== head || !landedReceipt(task)) {
      return { status: "skipped", reason: "landing changed or missing" };
    }
    if (task.run_count > 1) reconcileSuperseded(task.id, head);
    try {
      await lstat(task.worktree_path);
    } catch (error) {
      if (error.code === "ENOENT") {
        // A second MCP or immediate retry must not race the caller reading
        // the newly landed ref. Leave the durable event for the next sweep.
        if (Date.now() - Date.parse(task.landed_at) < sweepMs) return { status: "absent", branch: "pending" };
        return { status: "absent", branch: await retireLandedBranch(task) };
      }
      throw error;
    }
    const result = await assessWorktree(task, await readActiveTasks(), Date.now(), landOnly);
    if (result.verdict !== "safe") return await retained(task, result.reasons.join("; "));
    await removeSafeWorktree(task, result.fingerprint, landOnly);
    await recordRemoval(task, { actor, reasons: result.reasons }).catch(warn);
    return { status: "removed" };
  } catch (error) {
    const reason = error.message.split("\n")[0];
    if (task) return retained(task, reason).catch(auditError => {
      warn(auditError);
      return { status: "retained", reason };
    });
    warn(error);
    return { status: "skipped", reason };
  }
}

// The landing event is the durable queue. Page by rowid so a permanently
// busy checkout cannot starve newer ones. Do not undo an explicit restore.
const batchSize = 20;
const sweepMs = 30000;
let cursor = 0;
let running = false;
let timer;

async function retryBatch() {
  if (running || disabled()) return;
  running = true;
  try {
    await ensureFilesystem();
    const rows = openDb().prepare(`
      SELECT rowid, id, landed_head FROM tasks AS t
      WHERE rowid > ? AND landed_at IS NOT NULL AND landed_head IS NOT NULL
        AND worktree_path IS NOT NULL AND status='completed' AND exit_code=0
        AND NOT EXISTS (SELECT 1 FROM run_claims WHERE task_id=t.id AND owner_pid IS NOT NULL)
        AND (SELECT CASE WHEN event_type='supervisor.cleanup_removed' AND json_valid(payload)
                  AND json_extract(payload,'$.branch_cleanup_pending')=1
                  THEN 'supervisor.branch_pending' ELSE event_type END FROM task_events WHERE task_id=t.id
             AND run_id=(SELECT id FROM runs WHERE task_id=t.id AND attempt=t.run_count)
             AND event_type IN ('supervisor.landed','supervisor.cleanup_removed','supervisor.worktree_restored',
               'supervisor.branch_retiring','supervisor.branch_removed','supervisor.branch_pending')
             ORDER BY seq DESC LIMIT 1) IN ('supervisor.landed','supervisor.branch_retiring','supervisor.branch_pending')
      ORDER BY rowid LIMIT ?
    `).all(cursor, batchSize);
    for (const row of rows) {
      cursor = row.rowid;
      await cleanupLandedWorker(row.id, row.landed_head);
    }
    if (rows.length < batchSize) cursor = 0;
  } catch (error) {
    warn(error);
  } finally {
    running = false;
    timer = setTimeout(retryBatch, cursor ? 100 : sweepMs).unref();
  }
}

export function startLandCleanup() {
  if (!disabled()) timer = setTimeout(retryBatch, 0).unref();
}

export function wakeLandCleanup() {
  if (timer && !running) {
    clearTimeout(timer);
    timer = setTimeout(retryBatch, 0).unref();
  }
}
