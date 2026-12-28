import { DatabaseSync } from "node:sqlite";

// A lead escalation concerns one attempt only. Check before asking for more
// model work, including a repair after a long wait for a free model slot.
export function leadHold(database, workerId, expectedRun) {
  const db = new DatabaseSync(database, { readOnly: true, timeout: 5000 });
  try {
    const row = db.prepare(`SELECT t.run_count, t.landed_at, EXISTS (
        SELECT 1 FROM task_events e WHERE e.task_id=t.id AND e.actor='lead'
        AND e.run_id='run-'||t.id||'-'||t.run_count AND e.event_type='lead.escalated'
        AND json_extract(e.payload, '$.run')=t.run_count
      ) AS escalation FROM tasks t WHERE t.id=?`).get(workerId);
    if (!row || row.run_count !== expectedRun || row.landed_at) return "worker_changed_before_continuation";
    return row.escalation ? "lead_escalated" : null;
  } finally { db.close(); }
}

// A worker in detached acceptance still owns its files, but no longer runs
// Codex. Returning reviews and repairs get the next free model slot first.
export function inDetachedAcceptance(row, run) {
  return Number.isInteger(run) && run > 0 && row?.run_count === run &&
    row.status === "completed" && row.acceptance?.run === run &&
    ["running", "pending"].includes(row.acceptance.status);
}

export function modelSlots(limit, wake) {
  const holders = new Set();
  const returning = new Map();
  const release = id => {
    if (!holders.delete(id)) return;
    const first = returning.entries().next().value;
    if (first) {
      const [next, resolve] = first;
      returning.delete(next);
      holders.add(next);
      resolve();
    } else {
      wake();
    }
  };
  return {
    get free() { return limit - holders.size; },
    start(id) {
      if (holders.has(id) || holders.size >= limit) throw Error("model_slot_full:" + id);
      holders.add(id);
      return {
        park(row, run) {
          if (inDetachedAcceptance(row, run)) release(id);
        },
        async reacquire(onWait) {
          if (holders.has(id)) return;
          if (holders.size < limit) { holders.add(id); return; }
          onWait();
          await new Promise(resolve => returning.set(id, resolve));
        },
        finish() { release(id); },
      };
    },
  };
}
