import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { hostChecks } from "../../src/app/acceptance.js";
import { takeCargoTurn } from "../../src/infra/cargo-turn.js";
import { prepareHead, runPrepared } from "../../src/infra/cargo-lanes.js";

test("private preparation never replaces nextest or consumes its filters", async () => {
  const opts = "--locked --offline --target-dir F:/target/jobs -p speech-server --lib";
  const cmd = "cargo nextest run " + opts + " verify29_cast foo::bar";
  assert.equal(prepareHead(cmd), "cargo test " + opts);
  assert.equal(prepareHead(cmd + " --no-tests=pass"), undefined);
  assert.equal(prepareHead(cmd + " && echo ok"), undefined);
  const calls = [];
  const result = await runPrepared(cmd, "C:/lane-1", {}, new Map(), async line => {
    calls.push(line);
    return { exit_code: line === cmd ? 1 : 0, duration_ms: 1 };
  }, () => false);
  assert.match(calls[0], /^cargo test .* --no-run$/);
  assert.deepEqual(calls.slice(1), [cmd]);
  assert.equal(result.exit_code, 1);
});

test("opted-in library tests run once on the exclusive lane with exact filters and diagnostics", async () => {
  const opts = "--locked --offline --target-dir F:/target/jobs -p sample --lib";
  for (const cmd of ["cargo nextest run " + opts + " one two", "cargo test " + opts + " -- x --exact"]) {
    const calls = [];
    const r = await runPrepared(cmd, "C:/cache space/lane-3", {}, new Map(), async (line, env) => {
      calls.push(line);
      assert.equal(env.SUPERVISOR_CARGO_PREPARE, "C:/cache space/lane-3/prepare");
      assert.equal(env.CARGO_BUILD_BUILD_DIR, "C:/cache space/lane-3/intermediate");
      return { command: line, exit_code: 101, duration_ms: 11, cargo_tests_passed: 0 };
    }, () => false, true);
    assert.deepEqual(calls, [cmd.replace("F:/target/jobs", '"$SUPERVISOR_CARGO_PREPARE"')]);
    assert.equal(r.command, cmd);
    assert.equal(r.cargo_executed_command, calls[0]);
    assert.equal(r.exit_code, 101);
    assert.equal(r.cargo_tests_passed, 0);
    assert.equal(r.cargo_lane, 3);
  }
});

const worker = { session_id: "w", workspace_kind: "git_worktree", sandbox: "workspace-write",
  guard_policy: { writableRoots: ["F:\\jobs", "G:\\other"] } };
const first = "cargo test --locked --offline --target-dir F:/jobs -p x";
const next = { command: "cargo check --target-dir f:/JOBS" };
const other = "cargo test --target-dir G:/other";
const checks = [first, next, other, "git diff --check", first];

test("nextest uses the same host lease and refresh as cargo test without widening worker access", async () => {
  const cmd = "cargo nextest run --locked --offline --target-dir F:/jobs -p x --lib verify";
  const legacy = { ...worker, guard_policy: { writableRoots: [] } };
  for (const [w, context] of [[worker, {}], [legacy, {hostCargoTarget:"F:/jobs"}]]) {
    const events = [];
    for (const {wait,target} of hostChecks([cmd,first], w, {}, "win32", key => {
      events.push(key); return () => events.push("released");
    }, context)) {
      await wait;
      assert.equal(target, "f:\\jobs");
    }
    assert.deepEqual(events, ["f:\\jobs","released"]);
  }
  assert.deepEqual(legacy.guard_policy.writableRoots, []);
});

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
