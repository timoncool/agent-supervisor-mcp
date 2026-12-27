import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("a stale recovery must not interrupt a successor or replace a committed verdict, even if timestamps coincide", async t => {
  const home = mkdtempSync(join(tmpdir(),"reconcile-cas-"));
  process.env.SUPERVISOR_HOME = home;
  const { registerRunnerReaders } = await import("../../src/infra/store/runner-readers.js");
  registerRunnerReaders({nativeGoal: () => null,agentMessage: () => null});
  const { openDb } = await import("../../src/infra/store/db.js");
  const { upsertTask, getTask, reconcileIfCurrent } = await import("../../src/infra/store/tasks.js");
  const { reconcileDetachedActiveTasks } = await import("../../src/infra/store/reconcile.js");
  t.after(() => { openDb().close(); rmSync(home,{recursive:true,force:true}); });
  const stamp = new Date().toISOString();
  const task = { id:"single",status:"completed",worker:"codex",cwd:home,project_root:home,session_id:"test",
    sandbox:"workspace-write",title:"x",prompt:"x",run_log:join(home,"log"),run_count:1,pid:null,
    exit_code:null,run_host_pid:2147483646,created_at:stamp,updated_at:stamp,started_at:stamp,
    acceptance_results:{status:"running",passed:null,run:1,supervisor_pid:2147483646,started_at:stamp} };
  const read = () => getTask("single",{hydrateGoal:false});
  await upsertTask(task);
  const stale = await read();
  const recovery = {...stale, acceptance_results:{...stale.acceptance_results,status:"interrupted"}};
  const successor = {...stale,run_host_pid:process.pid,
    acceptance_results:{...stale.acceptance_results,supervisor_pid:process.pid}};
  await upsertTask(successor);
  assert.equal(reconcileIfCurrent(stale,recovery),false);
  await reconcileDetachedActiveTasks();
  assert.equal((await read()).acceptance_results.supervisor_pid,process.pid);
  assert.equal((await read()).acceptance_results.status,"running");
  for (const change of [{acceptance_results:{status:"passed",run:1}},{cancel_requested_at:stamp},
    {run_count:2},{landed_head:"a".repeat(40)}]) {
    await upsertTask({...stale,...change});
    assert.equal(reconcileIfCurrent(stale,recovery),false);
  }
  await upsertTask(stale);
  assert.equal(reconcileIfCurrent(stale,recovery),true);
  assert.equal((await read()).acceptance_results.status,"interrupted");
});
