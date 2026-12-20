import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { waitForHostAnswer } from "../../src/app/windows-launch.js";
import { dispatchArgs, tempHome, waitFor, withMcp } from "./helpers.js";

function handshakePaths(t) {
  const directory = mkdtempSync(join(tmpdir(), "supervisor-windows-launch-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { ackPath: join(directory, "run.ack.json"), pidPath: join(directory, "run.job.json.pid") };
}

test("reads and removes an existing run host answer", async (t) => {
  const paths = handshakePaths(t);
  const answer = { ok: true, record: { task_id: "task" } };
  writeFileSync(paths.ackPath, JSON.stringify(answer));

  assert.deepEqual(await waitForHostAnswer({ ...paths, deadline: Date.now() + 5000 }), { answer });
  assert.equal(existsSync(paths.ackPath), false);
});

test("reports a dead run host without waiting for the startup deadline", async (t) => {
  const paths = handshakePaths(t);
  const pid = 4321;
  writeFileSync(paths.pidPath, String(pid));
  const started = Date.now();

  const outcome = await waitForHostAnswer({
    ...paths,
    deadline: started + 5000,
    isAlive: (checkedPid) => {
      assert.equal(checkedPid, pid);
      return false;
    }
  });

  assert.deepEqual(outcome, { dead: pid });
  assert.ok(Date.now() - started < 1000);
});

test("prefers a run host answer published during the liveness check", async (t) => {
  const paths = handshakePaths(t);
  const answer = { ok: false, record: { task_id: "task" } };
  writeFileSync(paths.pidPath, "4321");

  const outcome = await waitForHostAnswer({
    ...paths,
    deadline: Date.now() + 5000,
    isAlive: () => {
      writeFileSync(paths.ackPath, JSON.stringify(answer));
      return false;
    }
  });

  assert.deepEqual(outcome, { answer });
  assert.equal(existsSync(paths.ackPath), false);
});

test("times out while there is no PID or answer", async (t) => {
  const paths = handshakePaths(t);
  const deadline = Date.now() + 300;

  assert.deepEqual(await waitForHostAnswer({ ...paths, deadline }), { timedOut: true });
  assert.ok(Date.now() >= deadline);
});

test("reports an unreadable run host answer", async (t) => {
  const paths = handshakePaths(t);
  writeFileSync(paths.ackPath, "{");

  const outcome = await waitForHostAnswer({ ...paths, deadline: Date.now() + 5000 });

  assert.deepEqual(Object.keys(outcome), ["unreadable"]);
  assert.match(outcome.unreadable, /JSON/);
});

// Nothing here proves the host dead, so the wait goes on to the deadline,
// whose abandonLateHost cleans up, instead of throwing out of the start.
test("a half-written pid or a failing liveness check keeps the wait going", async (t) => {
  const paths = handshakePaths(t);
  writeFileSync(paths.pidPath, "12ab");
  assert.deepEqual(await waitForHostAnswer({ ...paths, deadline: Date.now() + 300 }), { timedOut: true });

  writeFileSync(paths.pidPath, "4321");
  const isAlive = () => { throw Object.assign(new Error("access denied"), { code: "EACCES" }); };
  assert.deepEqual(await waitForHostAnswer({ ...paths, deadline: Date.now() + 300, isAlive }), { timedOut: true });
});

// run_log is per task, so a resume reuses the job, answer and pid paths: a
// pid left by an earlier launch must not read as the new host having died.
test("a resume starts although an earlier launch left its pid file", { skip: process.platform !== "win32" && "the shared-console launch is Windows only" }, async () => {
  const home = await tempHome("supervisor-windows-stale-pid-");
  await withMcp({ SUPERVISOR_HOME: home }, async ({ call }) => {
    const worker = await call("create_worker", dispatchArgs("stale-pid", join(home, "workspace")));
    const first = await waitFor(call, worker.id, (task) => task.exit_code === 0);
    const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(`${first.run_log.replace(/\.jsonl$/, "")}.job.json.pid`, String(deadPid));
    const resumed = await call("resume_worker", { task_id: worker.id, prompt: "again" });
    assert.ok(!resumed.error, JSON.stringify(resumed).slice(0, 300));
    await waitFor(call, worker.id, (task) => task.exit_code === 0 && task.run_count === 2);
  });
});
