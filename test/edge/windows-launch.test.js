import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { waitForHostAnswer } from "../../src/app/windows-launch.js";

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
