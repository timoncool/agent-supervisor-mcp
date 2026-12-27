import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { hostChecks } from "../../src/app/acceptance.js";
import { takeCargoTurn } from "../../src/infra/cargo-turn.js";

const worker = { session_id: "w", workspace_kind: "git_worktree", sandbox: "workspace-write",
  guard_policy: { writableRoots: ["F:\\jobs", "G:\\other"] } };
const first = "cargo test --locked --offline --target-dir F:/jobs -p x";
const next = { command: "cargo check --target-dir f:/JOBS" };
const other = "cargo test --target-dir G:/other";
const checks = [first, next, other, "git diff --check", first];

test("host gates just consecutive registered checks, leaving every original command in order", async () => {
  const log = [];
  const take = key => { log.push("take " + key); return () => log.push("release " + key); };
  for (const { check, wait } of hostChecks(checks, worker, {}, "win32", take)) { if (wait) await wait; log.push(check); }
  assert.deepEqual(log, ["take f:\\jobs", first, next, "release f:\\jobs", "take g:\\other", other,
    "release g:\\other", checks[3], "take f:\\jobs", first, "release f:\\jobs"]);
  log.length = 0;
  for (const { check, wait } of hostChecks(checks, worker, {}, "win32", take)) { await wait; log.push(check); break; }
  assert.deepEqual(log, ["take f:\\jobs", first, "release f:\\jobs"]);
  for (const [platform, item, cmd] of [["linux", worker, first], ["win32", null, first],
    ["win32", worker, "cargo test --target-dir F:/unregistered"]]) {
    for (const { check } of hostChecks([cmd], item, {}, platform, assert.fail)) assert.equal(check, cmd);
  }
});

test("a busy writer cannot bypass the lane, steal a group or start native Cargo", { timeout: 12000 }, async t => {
  const dir = home(t);
  const lanes = ["lane"];
  const lead = await takeCargoTurn("jobs", () => false, dir, {taskId:"leader",lanes});
  const db = new DatabaseSync(join(dir, "cargo-turns.sqlite"));
  try {
    const granted = [];
    db.exec("BEGIN IMMEDIATE");
    const next = takeCargoTurn("jobs", () => false, dir, { taskId:"next", lanes })
      .then(end => { granted.push(end); return end; });
    await delay(1200);
    assert.deepEqual(granted, [], "a busy sidecar must not become a grant");
    db.exec("COMMIT");
    for (let i = 0; i < 30 && db.prepare("SELECT count(*) n FROM turns").get().n < 2; i++) await delay(50);
    assert.equal(db.prepare("SELECT count(*) n FROM turns").get().n, 2);
    assert.deepEqual(granted, []);
    lead();
    const release = await next;
    try {
      assert.equal(release.lane, "lane");
      assert.ok(release.busyRetries >= 1);
      assert.equal(release.fallback, undefined);
    } finally { release(); }
    assert.equal(db.prepare("SELECT count(*) n FROM turns").get().n, 0);
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
    lead();
    db.close();
  }
});

test("contention remains cancellable and an existing rollback journal is not migrated", { timeout: 7000 }, async t => {
  const dir = home(t);
  const db = new DatabaseSync(join(dir, "cargo-turns.sqlite"));
  try {
    db.exec("PRAGMA journal_mode=DELETE; CREATE TABLE turns(token TEXT UNIQUE, target TEXT NOT NULL, expires INTEGER NOT NULL)");
    db.exec("BEGIN EXCLUSIVE");
    let stopped = false;
    const turn = takeCargoTurn("jobs", () => stopped, dir);
    stopped = true;
    const end = await turn;
    assert.equal(end.fallback, undefined);
    end();
    db.exec("COMMIT");
    (await takeCargoTurn("jobs", () => false, dir))();
    assert.equal(db.prepare("PRAGMA journal_mode").get().journal_mode, "delete");
    assert.equal(db.prepare("SELECT count(*) n FROM turns").get().n, 0);
  } finally { db.close(); }
});

const suite = "npm.cmd --prefix frontend test -- --pool=threads tests/panel.test.ts";
test("a targeted frontend suite bridges two filters on the same cache, not an arbitrary command", async () => {
  for (const [middle, after, keep] of [[suite, next, true], [{command:suite}, next, true],
    [suite, other, false], [suite + " && echo extra", first, false], ["npm test", first, false]]) {
    const log = [];
    const take = () => { log.push("+"); return () => log.push("-"); };
    for (const { check, wait, target } of hostChecks([first, middle, after], worker, {}, "win32", take)) {
      if (wait) await wait;
      if (check === middle) assert.equal(target, undefined);
      log.push(check);
    }
    assert.deepEqual(log, keep ? ["+",first,middle,after,"-"] : ["+",first,"-",middle,"+",after,"-"]);
  }
});

test("slow JS gives up the warm slot; cancellation releases once; reacquisition requires refresh", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const cancel of [true, false]) {
    const log = [];
    const take = () => { log.push("+"); return () => log.push("-"); };
    for (const { check, wait } of hostChecks([first, suite, next], worker, {}, "win32", take)) {
      if (check !== suite) assert.ok(wait);
      if (wait) await wait;
      if (check === suite) {
        if (cancel) break;
        t.mock.timers.tick(5001);
        assert.deepEqual(log, ["+", "-"]);
      }
    }
    t.mock.timers.tick(6000);
    assert.deepEqual(log, cancel ? ["+", "-"] : ["+", "-", "+", "-"]);
  }
});

function home(t) {
  const dir = mkdtempSync(join(tmpdir(), "cargo-turn-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("separate host connections queue fairly, unrelated targets enter, a cancelled waiter releases", { timeout: 10000 }, async t => {
  const dir = home(t);
  let cancelled = false;
  const take = (key, stop = () => false) => takeCargoTurn(key, stop, dir);
  const log = [];
  const release = await take("jobs");
  const queued = take("jobs", () => cancelled);
  const b = take("jobs").then(end => { log.push("b"); return end; });
  const c = take("jobs").then(end => { log.push("c"); end(); });
  (await take("other"))();
  cancelled = true;
  (await queued)();
  assert.deepEqual(log, []);
  release();
  const finish = await b;
  await delay(240);
  assert.deepEqual(log, ["b"]);
  finish();
  await c;
  assert.deepEqual(log, ["b", "c"]);
});

test("expired tickets cannot wedge startup and storage failure leaves checks intact", { timeout: 5000 }, async t => {
  const dir = home(t);
  (await takeCargoTurn("jobs", () => false, dir))();
  const path = join(dir, "cargo-turns.sqlite");
  const db = new DatabaseSync(path);
  db.exec("INSERT INTO turns VALUES('abandoned','jobs',1)");
  (await takeCargoTurn("jobs", () => false, dir))();
  assert.equal(db.prepare("SELECT count(*) n FROM turns").get().n, 0);
  db.close();
  const seen = [];
  for (const { check, wait } of hostChecks(checks, worker, {}, "win32", (key, stop) => takeCargoTurn(key, stop, path))) {
    if (wait) await wait;
    seen.push(check);
  }
  assert.deepEqual(seen, checks);
});

test("the first shared command is cancellable synchronously even while waiting", async t => {
  const dir = home(t);
  const control = {};
  const take = (target, stop) => takeCargoTurn(target, stop, dir);
  const end = await take("f:\\jobs", () => false);
  try {
    for (const { wait } of hostChecks(checks, worker, control, "win32", take)) {
      control.kill();
      assert.equal(await wait, true);
      assert.equal(control.kill, null);
      break;
    }
  } finally { end(); }
});

test("a ready merge can pass first checks once, never an active build or an owed job", { timeout: 12000 }, async t => {
  const dir = home(t);
  const start = (taskId, integration = false) =>
    takeCargoTurn("jobs", () => false, dir, { taskId, run: 2, integration });
  const release = await start("active");
  const order = [];
  const queue = (...args) => start(...args).then(end => { order.push(args[0]); end(); });
  const all = [queue("check"), queue("another"), queue("merge", true), queue("merge2", true)];
  const db = new DatabaseSync(join(dir, "cargo-turns.sqlite"), { readOnly: true });
  try {
    await delay(240);
    assert.deepEqual(order, []);
    const metadata = db.prepare("SELECT task_id, attempt, kind FROM turn_info WHERE started IS NOT NULL").all();
    assert.deepEqual(metadata.map(m => [m.task_id, m.attempt, m.kind]), [["active", 2, "acceptance"]]);
    release();
    await Promise.all(all);
    assert.deepEqual(order, ["merge", "check", "merge2", "another"]);
    assert.equal(db.prepare("SELECT count(*) n FROM turn_info").get().n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM turns").get().n, 0);
  } finally {
    release();
    db.close();
  }
});

test("mixed generations drain in original order before prioritizing merges", { timeout: 10000 }, async t => {
  const dir = home(t);
  (await takeCargoTurn("jobs", () => false, dir))();
  const db = new DatabaseSync(join(dir, "cargo-turns.sqlite"));
  try {
    db.prepare("INSERT INTO turns VALUES('v1','jobs',?)").run(Date.now() + 10000);
    const order = [];
    const take = integration => takeCargoTurn("jobs", () => false, dir, { integration })
      .then(end => { order.push(integration); end(); });
    const a = take(false);
    const b = take(true);
    await delay(220);
    assert.deepEqual(order, []);
    db.exec("DELETE FROM turns WHERE token='v1'");
    await Promise.all([a, b]);
    assert.deepEqual(order, [true, false]);
  } finally { db.close(); }
});
