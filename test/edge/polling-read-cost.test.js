import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

process.env.SUPERVISOR_HOME = await mkdtemp(join(tmpdir(), "supervisor-read-cost-"));
process.env.AGENT_SUPERVISOR_SKIP_SKILL_SYNC = "1";
const { ensureFilesystem, openDb } = await import("../../src/infra/store/db.js");
const { registerRunnerReaders } = await import("../../src/infra/store/runner-readers.js");
const { readActiveTasks, readTaskSummaries, getTask } = await import("../../src/infra/store/tasks.js");
const { reconcileDetachedActiveTasks } = await import("../../src/infra/store/reconcile.js");
await ensureFilesystem();
let reads = 0;
registerRunnerReaders({ nativeGoal: () => { reads++; return { storage_status: "active" }; }, agentMessage: () => null });
const db = openDb();
const insert = db.prepare(`
 INSERT INTO tasks(id,title,worker,status,cwd,project_root,sandbox,prompt,created_at,updated_at,
                   thread_id,pid,run_host_pid,exit_code,commands,acceptance_results,owned_paths,session_id,run_log)
 VALUES(?,?,'codex',?,?,?,'workspace-write',?,?,?, ?,?,?,?, ?,?,?,?,'test-run.jsonl')
`);
db.exec("BEGIN");
try {
  for (let i = 0; i < 500; i++) {
    insert.run("old-" + i, "historical " + i, "completed", process.env.SUPERVISOR_HOME,
      process.env.SUPERVISOR_HOME, "large prompt ".repeat(1000), "2026-12-01", "2026-12-01",
      "thread-" + i, null, null, 0, JSON.stringify([{ command: "one" }, { command: "two" }]),
      JSON.stringify({ status: "passed", run: i === 1 ? 2 : undefined, checks: [{ output_tail: "large evidence ".repeat(1000) }] }),
      JSON.stringify(["src/old.ts"]), "history");
  }
  insert.run("live", "live", "running", process.env.SUPERVISOR_HOME, process.env.SUPERVISOR_HOME,
    "original", "2026-12-04", "2026-12-04", "live-thread", process.pid, process.pid, null,
    "[]", null, "[]", "active");
  db.exec("COMMIT");
} catch (error) { db.exec("ROLLBACK"); throw error; }

test("active polling and reconciliation hydrate only live or unsettled rows", async () => {
  reads = 0;
  assert.deepEqual((await readActiveTasks()).map((row) => row.id), ["live"]);
  assert.equal(reads, 1, "historical native-goal databases must not be opened by active polling");
  reads = 0;
  assert.deepEqual(await reconcileDetachedActiveTasks(), []);
  assert.equal(reads, 1, "reconciliation must not hydrate 500 settled historical rows");
});

test("summary reads keep counts and scopes without materialising prompts or check logs", async () => {
  reads = 0;
  const rows = await readTaskSummaries();
  assert.equal(rows.length, 501);
  assert.equal(reads, 0, "native goals are read only for workers on the requested page");
  const row = rows.find((value) => value.id === "old-0");
  assert.equal(row.command_count, 2);
  assert.equal(row.prompt, undefined);
  assert.deepEqual(row.commands, []);
  assert.deepEqual(row.acceptance_results, { status: "passed" });
  assert.deepEqual(rows.find(r => r.id === "old-1").acceptance_results, { status: "passed", run: 2 });
  assert.deepEqual(row.owned_paths, ["src/old.ts"]);
  const detail = await getTask("old-0");
  assert.equal(detail.commands.length, 2);
  assert.ok(detail.prompt.length > 10000);
  assert.ok(detail.acceptance_results.checks[0].output_tail.length > 10000);
  assert.equal(detail.goal_status, "active", "detail still reads the fresh native goal");
});
