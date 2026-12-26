import "./isolate.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { activeQueue, deliveryQueueReader } from "../queue-wake.mjs";

test("delivery reuses only immutable equal bytes and sees same-size replacements immediately", t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "delivery-bytes-")));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const auth = {file:join(root, "q.json")};
  const doc = {active:true, provider_limits:{codex:8}, maxAwaitingLead:3,
    tasks:[{id:"first", read_paths:["src/a"]}]};
  const put = value => fs.writeFileSync(auth.file, value);
  const source = JSON.stringify(doc);
  put(source);
  const read = deliveryQueueReader();
  const first = read(auth);
  assert.equal(first, read(auth));
  assert.deepEqual(first, activeQueue(auth));
  assert.throws(() => first.tasks[0].read_paths.push("injected"));
  assert.throws(() => {first.tasks[0].id="other";});
  assert.notEqual(first, deliveryQueueReader()(auth));
  const stamp = fs.statSync(auth.file).mtime;
  put(source.replace("first", "other"));
  fs.utimesSync(auth.file, stamp, stamp);
  assert.equal(read(auth).tasks[0].id, "other");
  assert.equal(first.tasks[0].id, "first");
  for (const bad of [
    source.replace("true", "false"),
    source.replace("{", '{"active":true,'),
    source.replace("first", "other").slice(0,-1),
    JSON.stringify({...doc, tasks:[...doc.tasks, {id:"FIRST"}]})
  ]) {
    put(bad);
    assert.throws(() => read(auth));
    assert.throws(() => read(auth));
  }
  put(source);
  assert.deepEqual(read(auth), doc);
  fs.linkSync(auth.file, join(root, "alias"));
  assert.throws(() => read(auth));
  fs.unlinkSync(auth.file);
  assert.throws(() => read(auth));
});
