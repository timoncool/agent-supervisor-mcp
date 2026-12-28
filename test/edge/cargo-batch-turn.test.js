import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { rebalanceCargoTurns, takeCargoTurn } from "../../src/infra/cargo-turn.js";

function queue(t) {
  const dir = mkdtempSync(join(tmpdir(), "cargo-batch-turn-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const take = (id, cohort = "A", cancel = () => false) =>
    takeCargoTurn("shared", cancel, dir, { taskId: id, run: 2, offer: { cohort, digest: id } });
  return { take, dir };
}

test("only offered peers receive a result while one process owns the target", { timeout: 10000 }, async t => {
  const { take, dir } = queue(t);
  const unlock = await take("block");
  const a = take("a"), b = take("b"), c = take("c","B");
  unlock();
  const first = await a;
  assert.deepEqual(first.batch.others.map(row => row.task_id), ["b"]);
  const [{ token }] = first.batch.others;
  assert.ok(first.batch.begin([undefined, token]));
  const group = new DatabaseSync(join(dir, "cargo-turns.sqlite"));
  try {
    assert.equal(group.prepare("SELECT count(*) n FROM turn_group WHERE size=2").get().n, 2);
    first.batch.end();
    assert.equal(group.prepare("SELECT count(*) n FROM turn_group").get().n, 0);
  } finally { group.close(); }
  assert.equal(first.batch.deliver([[token, { proof: 12 }]]), true);
  const peer = await b;
  assert.deepEqual(peer.receipt, { proof: 12 });
  peer();
  assert.equal(first.batch.active(token), false);
  assert.equal(first.batch.deliver([[token, { proof: 13 }]]), false);
  first();
  const last = await c;
  assert.ok(!last.receipt);
  last();
  const retry = await take("b");
  assert.ok(!retry.receipt);
  retry();
  const db = new DatabaseSync(join(dir, "cargo-turns.sqlite"));
  try { assert.equal(db.prepare("SELECT count(*) AS n FROM turn_batch").get().n, 0); }
  finally { db.close(); }
});

function twoLanes(t) {
  const { dir } = queue(t);
  const take = (taskId, cohort, integration = false) => takeCargoTurn("original", () => false, dir,
    { taskId, run: 1, lanes: ["one", "two"], ...(cohort ? { offer: { cohort } } : {}), integration });
  return { dir, take };
}

test("two busy lanes keep compatible pending tickets together and steal independent work", {timeout: 12000}, async t => {
  const { dir, take } = twoLanes(t);
  const a = await take("a"), b = await take("b");
  assert.deepEqual([a.lane, b.lane], ["one", "two"]);
  const c = take("c", "rust"), d = take("d", "rust");
  const e = take("e", null, true);
  const db = new DatabaseSync(join(dir, "cargo-turns.sqlite"));
  try {
    const places = () => db.prepare("SELECT i.task_id id,t.target lane FROM turns t JOIN turn_info i USING(token) ORDER BY t.rowid").all()
      .map(r => [r.id, r.lane]);
    assert.deepEqual(places().slice(2), [["c","one"],["d","one"],["e","two"]]);
    a();
    const first = await c;
    assert.deepEqual(first.batch.others.map(r => r.task_id), ["d"]);
    const token = first.batch.others[0].token;
    assert.ok(first.batch.begin([undefined,token]));
    assert.ok(first.batch.deliver([[token,{verified:"one"}]]));
    first.batch.end();
    const follower = await d;
    assert.deepEqual(follower.receipt,{verified:"one"});
    follower();
    first();
    // b remains busy. e is allowed to use the now-idle lane one.
    const next = await e;
    assert.equal(next.lane, "one");
    assert.deepEqual(places(), [["b","two"],["e","one"]]);
    next();
  } finally { db.close(); a(); b(); }
});

test("no idle lane may steal an in-flight batch member or strand its receipt", {timeout: 10000}, async t => {
  const { take } = twoLanes(t);
  const a = await take("a"), b = await take("b");
  const c = take("c","rust"), d = take("d","rust");
  a();
  const first = await c;
  const token = first.batch.others[0].token;
  assert.ok(first.batch.begin([undefined,token]));
  b();
  await new Promise(resolve => setTimeout(resolve, 1600));
  assert.ok(first.batch.active(token));
  assert.ok(first.batch.deliver([[token,{verified:"one"}]]));
  first.batch.end();
  first();
  const last = await d;
  assert.deepEqual(last.receipt,{verified:"one"});
  last();
});

test("a queued cohort beats a single high-pressure check once, then repays FIFO, including old hosts", {timeout: 10000}, async t => {
  const { take, dir } = queue(t);
  const unlock = await take("running");
  const single = take("single", "B");
  const db = new DatabaseSync(join(dir, "cargo-turns.sqlite"));
  const rank = () => db.prepare("SELECT task_id,COALESCE(pressure,0) p FROM turn_info LEFT JOIN turn_priority USING(token) WHERE started IS NULL ORDER BY p DESC").all();
  try {
    db.exec("INSERT INTO turn_priority SELECT token,83 FROM turn_info WHERE task_id='single'");
    const a = take("a"), b = take("b");
    assert.equal(rank()[0].task_id, "a");
    db.exec("DELETE FROM turn_priority WHERE pressure=84");
    assert.deepEqual(rebalanceCargoTurns(dir), [2]);
    assert.deepEqual(rebalanceCargoTurns(dir), [2]);
    assert.equal(rank()[0].p, 84);
    unlock();
    const first = await a;
    assert.ok(first.batch.others.length === 1);
    assert.equal(db.prepare("SELECT owed FROM turn_info WHERE task_id='single'").get().owed, 1);
    const c = take("c");
    first();
    const owed = await single;
    assert.equal(rank()[0].task_id, "b");
    owed();
    const second = await b;
    second();
    (await c)();
  } finally { db.close(); unlock(); }
});

test("cancel, stale leader and expiry cannot grant a partial group result", { timeout: 10000 }, async t => {
  const { take, dir } = queue(t);
  let cancelled = false;
  const unlock = await take("block");
  const a = take("a"), b = take("b"), c = take("c","A", () => cancelled);
  unlock();
  const first = await a;
  const ids = first.batch.others.map(r => r.token);
  assert.equal(ids.length, 2);
  cancelled = true;
  (await c)();
  assert.equal(first.batch.deliver(ids.map(id => [id, { proof: 1 }])), false);
  const db = new DatabaseSync(join(dir, "cargo-turns.sqlite"));
  try { db.exec("UPDATE turns SET expires=0 WHERE token IN (SELECT token FROM turn_info WHERE started IS NOT NULL)"); }
  finally { db.close(); }
  assert.equal(first.batch.deliver([[ids[0], { proof: 1 }]]), false);
  first();
  const next = await b;
  assert.ok(!next.receipt);
  next();
});
