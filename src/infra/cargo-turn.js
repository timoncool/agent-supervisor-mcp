// Fair scheduling for independent host processes sharing a Cargo target.
// Cargo's own lock remains authoritative. Do not hold a database transaction,
// the task database, a model slot or a worktree lock while queued or testing.
import { randomUUID } from "node:crypto";
import { rollbackOwned } from "./rollback.js";
import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { unlockPressure } from "../domain/unlock-order.js";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { dataDir } from "./paths.js";

// Read at most one session manifest per registration, never on a poll or
// inside a write transaction. It is an optional hint, not a new authority.
function priorityFor(dir, { sessionId, taskId, run, integration }) {
  if (integration || !taskId || !Number.isSafeInteger(run) || !/^[\w-][\w.-]*$/.test(sessionId ?? "")) return 0;
  try {
    const file = join(dir, "..", "queues", sessionId + ".json");
    if (!lstatSync(file).isFile()) return 0;
    const { tasks } = JSON.parse(readFileSync(file, "utf8"));
    const owners = tasks.filter(t => t.worker_id === taskId && t.run === run);
    return owners.length === 1 ? unlockPressure(tasks).get(owners[0].id) ?? 0 : 0;
  } catch { return 0; }
}

// A merge or a dependency bottleneck can pass the queue once. The oldest
// ordinary host is then owed the next turn. FIFO for ties; never preempt
// an active build, a legacy ticket or an owed job.
export function nextCargoTurn(rows) {
  if (rows.length < 2) return rows[0];
  const active = rows.find(row => row.started);
  if (active) return active;
  if (rows.some(row => row.kind == null) || rows[0].owed) return rows[0];
  return rows.find(row => row.kind === "integration") ??
    rows.reduce((best, row) => (row.pressure ?? 0) > (best.pressure ?? 0) ? row : best);
}

// Every live host, including older ones, reads turn_priority before granting
// a lease. Project the best waiting package there so a rolling deployment
// can batch existing offers. Never grant a lease here. Integration, active
// and owed turns still take precedence in nextCargoTurn.
function groupRank(db) {
  db.exec("CREATE TABLE IF NOT EXISTS turn_base_rank(token TEXT PRIMARY KEY, pressure INTEGER NOT NULL)");
  const rows = db.prepare(`SELECT t.token,b.cohort,p.pressure AS current,COALESCE(r.pressure,p.pressure,0) AS base
    FROM turns t JOIN turn_info i USING(token) LEFT JOIN turn_batch b USING(token)
    LEFT JOIN turn_priority p USING(token) LEFT JOIN turn_base_rank r USING(token)
    WHERE t.target=? AND t.expires>? AND i.started IS NULL AND i.kind='acceptance'
    AND b.receipt IS NULL ORDER BY t.rowid`);
  const save = db.prepare("INSERT OR IGNORE INTO turn_base_rank VALUES(?,?)");
  const set = db.prepare("INSERT OR REPLACE INTO turn_priority VALUES(?,?)");
  return (target, now) => {
    const waiting = rows.all(target, now);
    const groups = new Map();
    let high = 0;
    for (const row of waiting) {
      high = Math.max(high, row.base);
      if (!row.cohort) continue;
      const g = groups.get(row.cohort) ?? { first: row, size: 0, pressure: 0 };
      g.size++;
      g.pressure += row.base;
      groups.set(row.cohort, g);
    }
    let best;
    for (const g of groups.values()) {
      if (g.size >= 2 && (!best || g.size > best.size || (g.size === best.size && g.pressure > best.pressure))) best = g;
    }
    for (const row of waiting) {
      const score = row === best?.first ? high + 1 : row.base;
      if (score === (row.current ?? 0)) continue;
      save.run(row.token, row.base);
      set.run(row.token, score);
    }
    return best?.size ?? 0;
  };
}

// Refresh dispatch hints for offers made before this code was installed.
// The only writes are sidecar ranks; no worker rows, leases or receipts.
export function rebalanceCargoTurns(dir = dataDir) {
  const db = new DatabaseSync(join(dir, "cargo-turns.sqlite"), { timeout: 1000 });
  try {
    db.exec("BEGIN IMMEDIATE");
    const refresh = groupRank(db);
    const now = Date.now();
    const sizes = db.prepare("SELECT DISTINCT target FROM turns WHERE expires>?").all(now)
      .map(({ target }) => refresh(target, now));
    db.exec("COMMIT");
    return sizes;
  } finally { db.close(); }
}

function installTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS turns(token TEXT UNIQUE, target TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS turn_info(
      token TEXT PRIMARY KEY, task_id TEXT, attempt INTEGER, kind TEXT NOT NULL,
      enqueued INTEGER NOT NULL, started INTEGER, owed INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS turn_priority(token TEXT PRIMARY KEY, pressure INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS turn_batch(
      token TEXT PRIMARY KEY, cohort TEXT NOT NULL, offer TEXT NOT NULL, receipt TEXT
    );
    CREATE TABLE IF NOT EXISTS turn_group(
      member TEXT PRIMARY KEY, leader TEXT NOT NULL, begun INTEGER NOT NULL, size INTEGER NOT NULL
    );`);
}

function batchActions(db, write, result) {
  const mark = db.prepare("INSERT OR REPLACE INTO turn_group VALUES(?,?,?,?)");
  const clear = db.prepare("DELETE FROM turn_group WHERE leader=?");
  const solo = db.prepare("UPDATE turn_batch SET cohort='' WHERE token=? AND receipt IS NULL");
  const available = db.prepare(`SELECT t.token, i.task_id, i.attempt, b.offer
    FROM turns t JOIN turn_info i USING(token) JOIN turn_batch b USING(token)
    WHERE t.target=? AND b.cohort=? AND t.expires>? AND i.started IS NULL
      AND i.kind='acceptance' AND b.receipt IS NULL ORDER BY t.rowid`);
  const participating = db.prepare(`SELECT 1 FROM turns t JOIN turn_info i USING(token)
    WHERE t.token=? AND t.target=? AND t.expires>? AND (i.started IS NOT NULL)=?`);
  const finish = db.prepare("UPDATE turn_batch SET receipt=? WHERE token=? AND cohort=? AND receipt IS NULL");
  return { clear,
    batch(token, target, cohort) {
      if (result.get(token)?.cohort !== cohort) return;
      const others = available.all(target, cohort, Date.now()).map(row => ({ ...row, offer: JSON.parse(row.offer) }));
      const active = (id = token) => !!participating.get(id, target, Date.now(), Number(id === token));
      return {
        others, active,
        // These rows describe an in-flight group, NOT a second grant on
        // the target. A reader must also check the live leader lease.
        begin(ids) {
          return write(() => {
            const members = ids.map(id => id ?? token);
            if (!active() || !members.every(id => active(id))) return false;
            const now = Date.now();
            clear.run(token);
            for (const id of members) mark.run(id, token, now, members.length);
            return now;
          });
        },
        end() { clear.run(token); },
        // Deliver all successful members together, or none. If any member
        // cancelled or expired, never bless the now-different composition.
        deliver(items) {
          const values = items.map(([id, receipt]) => [id, JSON.stringify(receipt)]);
          return write(() => {
            if (!active() || !values.every(([id]) => id !== token && active(id))) return false;
            for (const [id, value] of values) {
              if (finish.run(value, id, cohort).changes !== 1) throw Error("stale_cargo_ticket");
            }
            return true;
          });
        },
        exclude(ids) {
          write(() => { for (const id of ids) if (active(id)) solo.run(id); });
        }
      };
    },
  };
}

// Compare the marginal cost of a new build, not just ticket count. A
// compatible waiting offer may consume the same compilation. An empty
// lane always wins. Never attach work to a group already in flight.
function lanePool(db, read, write) {
  const metadata = db.prepare(`SELECT t.token,b.cohort,i.kind,i.owed,i.started,p.pressure,g.member
    FROM turns t JOIN turn_info i USING(token) LEFT JOIN turn_batch b USING(token)
    LEFT JOIN turn_group g ON g.member=t.token LEFT JOIN turn_priority p USING(token)
    WHERE t.target=? AND t.expires>? AND b.receipt IS NULL ORDER BY t.rowid`);
  const move = db.prepare("UPDATE turns SET target=? WHERE token=? AND target=? AND expires>?");
  function free(lanes, from, now) {
    return lanes.find(lane => lane !== from && !read.all(lane, now).length);
  }
  return {
    select(lanes, cohort, now) {
      const vacant = free(lanes, null, now);
      if (vacant) return vacant;
      let best;
      for (const lane of lanes) {
        const rows = metadata.all(lane, now);
        const match = !!cohort && rows.some(r => !r.started && !r.member && r.cohort === cohort);
        const cost = rows.filter(r => !r.member || r.started).length + Number(!match);
        if (!best || cost < best.cost || (cost === best.cost && match && !best.match))
          best = { lane, cost, match };
      }
      return best.lane;
    },
    // A slow compilation can leave a neighbouring lane idle. Only move
    // a waiting, independent ticket. Never touch a peer already reserved
    // by a leader, an active lease, a paired cohort, or a pending receipt.
    borrow(token, from, lanes) {
      if (!free(lanes, from, Date.now())) return from;
      return write(() => {
        const now = Date.now();
        const to = free(lanes, from, now);
        if (!to) return from;
        const rows = metadata.all(from, now);
        const counts = new Map();
        for (const r of rows) if (r.cohort) counts.set(r.cohort, (counts.get(r.cohort) ?? 0) + 1);
        const movable = rows.filter(r => !r.member && !r.started && (!r.cohort || counts.get(r.cohort) === 1));
        if (nextCargoTurn(movable)?.token !== token) return from;
        return move.run(to, token, from, now).changes ? to : from;
      });
    }
  };
}

function pruneTickets(db, now) {
  db.prepare("DELETE FROM turns WHERE expires<=?").run(now);
  db.exec(`
    DELETE FROM turn_info WHERE NOT EXISTS (SELECT 1 FROM turns WHERE turns.token=turn_info.token);
    DELETE FROM turn_base_rank WHERE NOT EXISTS (SELECT 1 FROM turns WHERE turns.token=turn_base_rank.token);
    DELETE FROM turn_priority WHERE NOT EXISTS (SELECT 1 FROM turns WHERE turns.token=turn_priority.token);
    DELETE FROM turn_group WHERE NOT EXISTS (SELECT 1 FROM turns WHERE turns.token=turn_group.leader);
    DELETE FROM turn_batch WHERE NOT EXISTS (SELECT 1 FROM turns WHERE turns.token=turn_batch.token);
  `);
}

function ticketDb(db, pressure) {
  installTables(db);
  const refresh = groupRank(db);
  const unbase = db.prepare("DELETE FROM turn_base_rank WHERE token=?");
  const read = db.prepare(`SELECT t.token, m.kind, m.started, m.owed, p.pressure
    FROM turns t LEFT JOIN turn_info m USING(token) LEFT JOIN turn_priority p USING(token)
    WHERE target=? AND expires>? ORDER BY t.rowid`);
  const admit = db.prepare("UPDATE turn_info SET started=? WHERE token=?");
  const owe = db.prepare("UPDATE turn_info SET owed=1 WHERE token=?");
  const forget = db.prepare("DELETE FROM turn_info WHERE token=?");
  const unrank = db.prepare("DELETE FROM turn_priority WHERE token=?");
  const rank = db.prepare("INSERT OR IGNORE INTO turn_priority VALUES(?,?)");
  // A receipt lives only until the waiting host consumes its own ticket.
  // No result is keyed on task id alone: a retry gets a new random token.
  const enroll = db.prepare("INSERT OR IGNORE INTO turn_batch(token,cohort,offer) VALUES(?,?,?)");
  const result = db.prepare("SELECT receipt,cohort FROM turn_batch WHERE token=?");
  const { clear, batch } = batchActions(db, write, result);
  const leave = db.prepare("DELETE FROM turn_batch WHERE token=?");
  const drop = db.prepare("DELETE FROM turns WHERE token=?");
  const register = db.prepare("INSERT INTO turns VALUES(?,?,?) ON CONFLICT(token) DO UPDATE SET expires=excluded.expires");
  const describe = db.prepare(`INSERT OR IGNORE INTO turn_info(token,task_id,attempt,kind,enqueued)
    VALUES(?,?,?,?,?)`);
  function write(action) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      rollbackOwned(db);
      throw error;
    }
  }
  const pool = lanePool(db, read, write);
  return {
    borrow: pool.borrow,
    renew(token, target, { taskId, run, integration, offer }, lanes, first) {
      return write(() => {
        const now = Date.now();
        if (first) pruneTickets(db, now);
        // Pick and register in the same transaction; parallel hosts
        // cannot both select the last free lane. Heartbeats never move.
        if (lanes?.length) target = pool.select(lanes, !integration && offer?.cohort, now);
        register.run(token, target, now + 30000);
        describe.run(token, taskId ?? null, run ?? null, integration ? "integration" : "acceptance", now);
        if (pressure) rank.run(token, pressure);
        if (offer && !integration) enroll.run(token, offer.cohort, JSON.stringify(offer));
        refresh(target, now);
        return target;
      });
    },
    received(token) {
      const value = result.get(token)?.receipt;
      return value && JSON.parse(value);
    },
    batch,
    enter(token, target, offered) {
      // No write lock on a normal wait poll. Re-check both order and TTL
      // under the short write transaction only when we are next.
      if (nextCargoTurn(read.all(target, Date.now()))?.token !== token) return false;
      return write(() => {
        const now = Date.now();
        const queue = read.all(target, now);
        if (nextCargoTurn(queue)?.token !== token || (offered && result.get(token)?.receipt)) return false;
        if (queue[0].token !== token) owe.run(queue[0].token);
        return admit.run(now, token).changes === 1;
      });
    },
    remove(token) {
      write(() => { clear.run(token); leave.run(token); unbase.run(token); unrank.run(token); forget.run(token); drop.run(token); });
    }
  };
}

// Only the local host uses this ephemeral sidecar. Do not attempt a
// journal migration under live hosts with open legacy connections.
function openSidecar(dir) {
  const file = join(dir, "cargo-turns.sqlite");
  const db = new DatabaseSync(file, { timeout: 250 });
  try {
    if (!dir.startsWith("\\\\") && !dir.startsWith("//") && !db.prepare("PRAGMA schema_version").get().schema_version)
      db.exec("PRAGMA journal_mode=WAL");
    db.exec("PRAGMA synchronous=NORMAL");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// A short writer collision is *not* permission to leave the queue and
// start another compiler. Retain our token, position and any reserved
// group member. Retry with jitter; never sleep in a write transaction.
function contention(error) {
  return [5, 6].includes(error?.errcode & 255) ||
    /SQLITE_(?:BUSY|LOCKED)|database (?:table |schema )?is locked/i.test(error?.message ?? "");
}

// An abandoned ticket expires even if Windows has reused its owner's PID.
export async function takeCargoTurn(target, cancelled, dir = dataDir, context = {}) {
  const token = randomUUID();
  let db, heartbeat, tickets, collisions = 0;
  function release() {
    clearInterval(heartbeat);
    if (!db) return;
    try {
      tickets?.remove(token);
    } catch { /* expired tickets are pruned by the next host */ }
    db.close();
    db = null;
  }
  let rebalanceAt = 0;
  while (!cancelled()) {
    try {
      if (!heartbeat) {
        mkdirSync(dir, { recursive: true });
        db ??= openSidecar(dir);
        tickets ??= ticketDb(db, priorityFor(dir, context));
        target = tickets.renew(token, target, context, context.lanes, true);
        if (context.lanes?.includes(target)) release.lane = target;
        heartbeat = setInterval(() => {
          try { tickets.renew(token, target, context); } catch { /* renew on next heartbeat */ }
        }, 5000);
        heartbeat.unref();
        rebalanceAt = Date.now() + 1000;
      }
      const offer = !context.integration && context.offer;
      const receipt = offer && tickets.received(token);
      if (receipt) {
        release();
        return Object.assign(() => {}, { receipt });
      }
      if (tickets.enter(token, target, !!offer)) {
        if (offer) {
          release.batch = tickets.batch(token, target, offer.cohort);
          if (release.batch) release.batch.lane = release.lane;
        }
        if (collisions) release.busyRetries = collisions;
        return release;
      }
      if (context.lanes?.length > 1 && Date.now() >= rebalanceAt) {
        rebalanceAt = Date.now() + 1000;
        const next = tickets.borrow(token, target, context.lanes);
        if (next !== target) {
          target = release.lane = next;
          continue;
        }
      }
      await delay(200);
    } catch (error) {
      if (contention(error)) {
        collisions++;
        await delay(40 + Math.floor(Math.random() * 120));
        continue;
      }
      // A broken sidecar still permits the original commands under the
      // native Cargo lock. Record the reason without paths or task data.
      release();
      return Object.assign(() => {}, { fallback: error?.code ?? "scheduler_error" });
    }
  }
  release();
  return () => {};
}
