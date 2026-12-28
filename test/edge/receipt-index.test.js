import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { TASK_EVENTS_DDL, TASK_EVENTS_INDEX_DDL } from "../../src/infra/store/schema.js";

test("receipt index preserves historical and typed recovery events and excludes command payloads", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(TASK_EVENTS_DDL);
  const add = db.prepare("INSERT INTO task_events(task_id,run_id,seq,created_at,actor,event_type,payload) VALUES(?,?,?,'now',?,?,?)");
  let seq = 1;
  for (const run of [null, "run-a-1", "run-a-2"]) {
    for (const type of ["item.completed", "lead.note", "supervisor.acceptance", "supervisor.integration_tested",
      "supervisor.landed", "supervisor.branch_removed", "supervisor.resumed"]) {
      add.run("a", run, seq++, type.split(".")[0], type, JSON.stringify({ type, seq }));
    }
  }
  const sql = "SELECT * FROM task_events WHERE task_id=? AND event_type IN " +
    "('supervisor.acceptance','supervisor.integration_tested','supervisor.landed','lead.escalated','lead.rework','lead.hold','lead.rejected','lead.review_ok','lead.note') ORDER BY id";
  const old = db.prepare(sql).all("a");
  const before = db.prepare("SELECT * FROM task_events ORDER BY id").all();
  db.exec(TASK_EVENTS_INDEX_DDL);
  db.exec(TASK_EVENTS_INDEX_DDL);
  assert.deepEqual(db.prepare(sql).all("a"), old);
  assert.deepEqual(db.prepare("SELECT * FROM task_events ORDER BY id").all(), before);
  assert.equal(old.length, 12);
  assert.ok(db.prepare("EXPLAIN QUERY PLAN " + sql).all("a").some(r => r.detail.includes("idx_task_events_flow")));
  add.run("a", "run-a-3", seq++, "supervisor", "supervisor.acceptance", "{}");
  assert.equal(db.prepare(sql).all("a").length, old.length + 1);
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
});
