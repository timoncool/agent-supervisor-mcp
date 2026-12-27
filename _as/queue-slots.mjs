import { DatabaseSync } from "node:sqlite";
import { routePool } from "./queue-capacity.mjs";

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

export function modelSlots(limit, wake=()=>{}, pools={}) {
  const holders=new Map(), leases=new Map(), returning=new Map(), counts=new Map();
  let inherited=0;
  let externalPools=new Map();
  const valid=n=>Number.isSafeInteger(n) && n>=0;
  const free=()=>Math.max(0,limit-holders.size-inherited);
  const room=pool=>Math.min(free(),Math.max(0,(pools[pool] ?? limit)-(counts.get(pool) ?? 0)-(externalPools.get(pool) ?? 0)));
  function take(id,pool) {
    holders.set(id,pool);
    counts.set(pool,(counts.get(pool) ?? 0)+1);
  }
  function drain() {
    // FIFO among runnable returns. A saturated provider cannot block others.
    for (const [id,job] of returning) {
      if (!free()) break;
      if (!room(job.pool)) continue;
      returning.delete(id);
      take(id,job.pool);
      job.resolve();
    }
    if (free()) wake();
  }
  function release(id) {
    if (!holders.has(id)) return;
    const pool=holders.get(id);
    holders.delete(id);
    counts.set(pool,counts.get(pool)-1);
    drain();
  }
  function start(id,pool="codex",restore=false) {
    if (leases.has(id) || (!restore && !room(pool))) throw Error("model_slot_full:"+String(id));
    const token=Symbol(), current=()=>leases.get(id)===token;
    leases.set(id,token);
    take(id,pool);
    return {
      get charged() { return current() && holders.get(id)===pool; },
      park(row,run) {
        if (current() && inDetachedAcceptance(row,run)) release(id);
      },
      yield() { if (current()) release(id); },
      async reacquire(onWait=()=>{},nextPool=pool) {
        if (!current()) throw Error("expired_model_slot");
        if (holders.get(id)===nextPool) return;
        if (returning.has(id)) throw Error("model_slot_already_waiting");
        release(id);
        pool=nextPool;
        if (room(pool)) { take(id,pool); return; }
        const job={pool,...Promise.withResolvers()};
        returning.set(id,job);
        try { onWait(); } catch(error) { returning.delete(id); throw error; }
        return job.promise;
      },
      finish() {
        if (!current()) return;
        leases.delete(id);
        if (returning.has(id)) {
          returning.get(id).reject(Error("expired_model_slot"));
          returning.delete(id);
        }
        release(id);
      }
    };
  }
  return {
    get free() { return free(); },
    get used() { return holders.size+inherited; },
    get limit() { return limit; },
    get waiting() { return returning.size; },
    get inherited() { return inherited; },
    pool:task=>routePool(task,pools),
    start,
    room,
    restore:(id,pool)=>start(id,pool,true),
    resize(next,nextPools=pools,external=inherited,externalTasks) {
      if (!valid(next) || !valid(external) || !Object.values(nextPools).every(valid)) throw Error("invalid_slot_limit");
      const occupied=new Map();
      if(externalTasks)for(const task of externalTasks) {
        const pool=routePool(task,nextPools);
        occupied.set(pool,(occupied.get(pool)??0)+1);
      }
      const changed=next!==limit || external!==inherited || occupied.size!==externalPools.size ||
        [...occupied].some(([name,n])=>externalPools.get(name)!==n) ||
        Object.keys(pools).length!==Object.keys(nextPools).length ||
        Object.keys(nextPools).some(pool=>nextPools[pool]!==pools[pool]);
      limit=next;
      pools={...nextPools};
      inherited=external;
      externalPools=occupied;
      if (changed) drain();
    }
  };
}
