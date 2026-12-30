import { availableParallelism } from "node:os";
import { ACTIVE_STATUSES } from "../../domain/status.js";
import { readTaskChangesAsync } from "../../infra/worktree.js";

// Session pages can include 200 workers, and multiple tabs poll at once.
// Share only in-flight reads, not stale active-worker results. Each job
// starts at most one Git process at a time. This is not a worker limit.
const slots = availableParallelism();
const waiting = [];
let busy = 0;
const pending = new Map();
const counts = new Map();
const keyOf = task => JSON.stringify([task.id, task.run_count, task.updated_at, task.status, task.worktree_path, task.base_commit]);

async function read(task) {
  if (busy < slots) busy++;
  else await new Promise(resolve => waiting.push(resolve));
  try {
    return await readTaskChangesAsync(task);
  } finally {
    if (waiting.length) waiting.shift()();
    else busy--;
  }
}

export function observedChanges(task) {
  const key = keyOf(task);
  if (!pending.has(key)) pending.set(key, read(task).finally(() => pending.delete(key)));
  return pending.get(key);
}

export async function changeCount(task) {
  const key = keyOf(task);
  if (counts.has(key)) return counts.get(key);
  const count = (await observedChanges(task)).length;
  if (!ACTIVE_STATUSES.has(task.status)) {
    counts.set(key, count);
    if (counts.size > 2000) counts.delete(counts.keys().next().value);
  }
  return count;
}
