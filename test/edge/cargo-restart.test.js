import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { rowToTask } from "../../src/infra/store/tasks.js";
import { waitingCheck, transferWaiter } from "../../src/run-host/queued-restart.js";

test("only a completed turn parked before its first check can change hosts; stale and executing hosts never signalled", async t => {
  const db = new DatabaseSync(":memory:"), queue = new DatabaseSync(":memory:");
  t.after(() => { db.close(); queue.close(); });
  const request = {id:"w",session:"s",attempt:2,host:process.ppid};
  db.exec("CREATE TABLE tasks (id,session_id,worker,run_count,pid,run_host_pid,status,worktree_path,cwd,base_commit,completed_at,run_evidence,acceptance_results,workspace_kind);" +
    "CREATE TABLE runs (id,task_id,attempt,run_status,finished_at,worktree_path,base_sha);" +
    "CREATE TABLE run_claims (task_id);CREATE TABLE task_events (actor,event_type,payload,task_id,run_id,seq);" +
    "INSERT INTO runs VALUES ('run-w-2','w',2,'running',NULL,'dir','base')");
  db.prepare("INSERT INTO tasks VALUES('w','s','codex',2,2147483646,?,'completed','dir','dir','base','now',?,?,'git_worktree')")
    .run(request.host,JSON.stringify({run:2,structured_report:{valid:true}}),
      JSON.stringify({status:"running",passed:null,run:2,supervisor_pid:request.host}));
  const task = rowToTask(db.prepare("SELECT * FROM tasks").get(), {hydrateGoal:false});
  assert.ok(waitingCheck(task, request));
  for (const patch of [{cancel_requested_at:"now"},{exit_code:0},{run_host_pid:7},{status:"running"},
    {acceptance_results:{...task.acceptance_results, checks:[]}}, {run_count:1}, {landed_head:"landed"}]) {
    assert.equal(waitingCheck({...task,...patch}, request),false);
  }
  queue.exec("CREATE TABLE turns(token,target,expires);CREATE TABLE turn_info(token,task_id,attempt,kind,started);" +
    "CREATE TABLE turn_group(member);CREATE TABLE turn_batch(token,cohort,offer,receipt);CREATE TABLE turn_priority(token);" +
    "INSERT INTO turns VALUES ('tok','target',100);INSERT INTO turn_info VALUES ('tok','w',2,'acceptance',NULL)");
  let signals = 0;
  const attempt = async (allow = false) => transferWaiter(db,queue,task,"target",async pid => {
    assert.equal(pid,request.host);
    signals++;
    return allow;
  }, 10);
  await assert.rejects(attempt(),/state_changed/);
  db.prepare("INSERT INTO task_events VALUES('codex','turn.completed',?,'w','run-w-2',3)").run('{"type":"turn.completed"}');
  for (const [store,change] of [[db,"INSERT INTO run_claims VALUES('w')"],[queue,"UPDATE turn_info SET started=12"],
    [queue,"INSERT INTO turn_group VALUES('tok')"],[queue,"INSERT INTO turn_batch(token) VALUES('tok')"],
    [queue,"UPDATE turns SET expires=9"],[db,"UPDATE tasks SET status='failed'"],
    [db,"INSERT INTO task_events VALUES('supervisor','supervisor.acceptance','{}','w','run-w-2',2)"]]) {
    store.exec(change);
    await assert.rejects(attempt(),/state_changed/);
    db.exec("DELETE FROM run_claims; UPDATE tasks SET status='completed'; DELETE FROM task_events WHERE seq=2");
    queue.exec("DELETE FROM turn_group;DELETE FROM turn_batch;UPDATE turn_info SET started=NULL;UPDATE turns SET expires=100");
  }
  const ready = () => transferWaiter(db,queue,task,"target", () => { signals++; return true; }, 10, true);
  queue.prepare("INSERT INTO turn_batch VALUES ('tok','same',?,?)").run(JSON.stringify({pid:request.host}),"pending");
  await assert.rejects(ready(),/state_changed/);
  queue.exec("UPDATE turn_batch SET receipt=NULL; INSERT INTO turns VALUES('busy','target',100);" +
    "INSERT INTO turn_batch VALUES('busy','same','{}',NULL); INSERT INTO turn_info VALUES ('busy','other',2,'acceptance',3)");
  await assert.rejects(ready(),/state_changed/);
  queue.exec("DELETE FROM turn_batch; DELETE FROM turn_info WHERE token='busy'; DELETE FROM turns WHERE token='busy'");
  assert.equal(signals,0);
  await assert.rejects(attempt(),/state_changed/);
  assert.equal(db.prepare("SELECT run_host_pid FROM tasks").get().run_host_pid, request.host);
  assert.equal(queue.prepare("SELECT COUNT(*) n FROM turns").get().n, 1);
  await attempt(true);
  assert.equal(db.prepare("SELECT run_host_pid FROM tasks").get().run_host_pid, process.pid);
  assert.equal(queue.prepare("SELECT COUNT(*) n FROM turns").get().n, 0);
  await assert.rejects(attempt(),/state_changed/);
  assert.equal(signals,2);
});

test("rollback on older node:sqlite does not require the isTransaction getter", async () => {
  const { rollbackOwned } = await import("../../src/infra/rollback.js");
  const db = new DatabaseSync(":memory:");
  try {
    const legacy = { exec: sql => db.exec(sql) };
    db.exec("CREATE TABLE guard(x); BEGIN IMMEDIATE; INSERT INTO guard VALUES(1)");
    rollbackOwned(legacy);
    assert.equal(db.prepare("SELECT count(*) AS n FROM guard").get().n, 0);
    db.exec("BEGIN IMMEDIATE; ROLLBACK");
    rollbackOwned(legacy);
    assert.throws(() => rollbackOwned({ exec() { throw Error("disk error"); } }), /disk error/);
  } finally { db.close(); }
});
