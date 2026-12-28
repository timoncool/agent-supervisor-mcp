import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { readBuildTurns } from "../../src/interface/web/queue-sources.js";

test("only live unambiguous Cargo tickets identify a run; do not expose paths or lease tokens", t => {
  const root = mkdtempSync(join(tmpdir(), "build-view-"));
  const path = join(root, "test.sqlite");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(readBuildTurns(path).size, 0);
  const db = new DatabaseSync(path);
  try {
    db.exec("CREATE TABLE turns(token TEXT PRIMARY KEY,target TEXT,expires INTEGER)");
    assert.equal(readBuildTurns(path).size, 0);
    db.exec("CREATE TABLE turn_info(token TEXT,task_id TEXT,attempt INTEGER,kind TEXT,enqueued INTEGER,started INTEGER)");
    const add = (token, task, run, expires, kind, started) => {
      db.prepare("INSERT INTO turns VALUES(?,'private',?)").run(token, expires);
      db.prepare("INSERT INTO turn_info VALUES(?,?,?,?,1,?)").run(token, task, run, kind, started);
    };
    add("a", "task", 1, 2, "acceptance", 2);
    add("b", "task", 2, 8, "acceptance", null);
    add("c", "other", 3, 8, "integration", 3);
    add("d", "dupe", 1, 8, "integration", null);
    add("e", "dupe", 1, 8, "acceptance", 2);
    const current = readBuildTurns(path, 4);
    assert.equal(current.has("task:1"), false);
    assert.equal(current.get("dupe:1"), null);
    assert.deepEqual(current.get("task:2"), { stage: "waiting", kind: "acceptance", since: new Date(1).toISOString() });
    assert.deepEqual(current.get("other:3"), { stage: "active", kind: "integration", since: new Date(3).toISOString() });
    assert.equal(readBuildTurns(path, 9).size, 0);
    add("f", "lead", 1, 7, "acceptance", 3);
    db.exec("CREATE TABLE turn_group(member TEXT PRIMARY KEY, leader TEXT, begun INTEGER, size INTEGER)");
    db.exec("INSERT INTO turn_group VALUES('b','f',4,2),('f','f',4,2)");
    const group = readBuildTurns(path, 6);
    assert.deepEqual(group.get("task:2"), {stage:"group",size:2,kind:"acceptance",since:new Date(4).toISOString()});
    assert.deepEqual(group.get("task:2"), group.get("lead:1"));
    assert.equal(group.get("other:3").stage, "active");
    assert.equal(readBuildTurns(path, 7).get("task:2").stage, "waiting");
    db.exec("UPDATE turns SET target='other' WHERE token='f'");
    assert.equal(readBuildTurns(path, 6).get("task:2").stage, "waiting");
  } finally { db.close(); }
});
