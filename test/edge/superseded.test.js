import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { reconcileSuperseded } from "../../src/infra/store/superseded.js";

test("only a verifiably superseded run can be marked lost; claims and later events take precedence", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE tasks(id,status,exit_code,phase,landed_at,landed_head,landed_branch,run_count,worktree_path,base_commit,project_root);
    CREATE TABLE runs(id,task_id,attempt,worktree_path,branch,started_at,base_sha,run_status,finished_at);
    CREATE TABLE task_events(task_id,run_id,seq,created_at,actor,event_type,payload,payload_sha256);
    CREATE TABLE run_claims(task_id);
    INSERT INTO tasks VALUES('a','completed',0,NULL,'2026-03-05','tip','main',2,'dir','base','repo');
    INSERT INTO runs VALUES('run-a-1','a',1,'dir','worker/a','2026-03-01','base','running',NULL),
      ('run-a-2','a',2,'dir','worker/a','2026-03-03','base','completed','2026-03-04');
    INSERT INTO task_events VALUES('a','run-a-1',1,'2026-03-02','worker','turn.started','{}',NULL),
      ('a','run-a-2',2,'2026-03-05','supervisor','supervisor.landed',
        '{"head":"tip","branch":"main","landed_at":"2026-03-05","target":"repo"}',NULL);
    INSERT INTO run_claims VALUES('a');
  `);
  const reconcile = () => reconcileSuperseded("a", "tip", db);
  assert.deepEqual(reconcile(), []);
  db.exec("DELETE FROM run_claims; UPDATE task_events SET created_at='2026-03-04' WHERE seq=1");
  assert.deepEqual(reconcile(), []);
  db.exec("UPDATE task_events SET created_at='2026-03-02' WHERE seq=1");
  assert.deepEqual(reconcileSuperseded("a", "another", db), []);
  assert.deepEqual(reconcile(), ["run-a-1"]);
  assert.deepEqual(reconcile(), []);
  assert.deepEqual(db.prepare("SELECT run_status FROM runs ORDER BY attempt").all().map(r => r.run_status), ["lost", "completed"]);
  const events = db.prepare("SELECT payload FROM task_events WHERE event_type='supervisor.superseded_lost'").all();
  assert.equal(events.length, 1);
  assert.equal(JSON.parse(events[0].payload).exit_time_unknown, true);
});
