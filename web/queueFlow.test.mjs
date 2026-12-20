import test from "node:test";
import assert from "node:assert/strict";
import { queueFlow, sessionFlow } from "./src/lib/queueFlow.ts";

const row = (id, status, phase = status) => ({ id, worker_id: id, status, phase });
const completed = { ...row("old", "done"), finished_at: "2026-12-20T10:00:00Z" };
const base = { name: "ums", lead_limit: 2, dispatcher: true, counts: { pending: 1 },
  tasks: [row("merged", "landed"), row("x", "running", "acceptance"),
    { ...row("new", "done"), finished_at: "2026-12-20T11:00:00Z" }, completed,
    row("next", "pending"), row("repair", "running", "rework"), row("review", "running", "reviewing (r2)")] };

test("lead backlog sorted oldest first, without mutating dispatcher order", () => {
  const f = queueFlow(base);
  assert.equal(f.atLimit, true);
  assert.equal(f.coding, 1);
  assert.deepEqual(f.rows.slice(0, 2).map(r => r.id), ["old", "new"]);
  assert.equal(base.tasks[0].id, "merged");
  assert.equal(f.stopped, false);
});

test("no dispatcher, no reserve and no lead limit are different cases", () => {
  assert.equal(queueFlow({ ...base, dispatcher: false }).stopped, true);
  assert.equal(queueFlow({ ...base, lead_limit: null }).atLimit, false);
  assert.equal(queueFlow({ ...base, counts: {}, tasks: [row("w", "running")] }).noReserve, true);
  assert.equal(queueFlow({ ...base, counts: {}, tasks: [completed], dispatcher: false }).stopped, false);
});

test("done is not landed, rework is not review, other studio does not enter the counts", () => {
  const f = sessionFlow([{ id: "ums", workers: [], worker_ids: ["merged"], landed_ids: ["merged", "prior"] }],
    [base, { name: "art", tasks: [row("another", "running", "acceptance"), row("other", "landed")] }]);
  assert.equal(f.relevant.length, 1);
  assert.deepEqual([f.landed, f.awaiting, f.testing, f.reviewing, f.pending], [2, 2, 1, 1, 1]);
});

test("resuming existing IDs is visible even after the original dispatcher exited", () => {
  const queue = { name: "ums", counts: { manual: 2 }, dispatcher: false,
    tasks: [row("a","manual"),row("b","manual")] };
  const f = sessionFlow([{id:"ums",workers:[],now:[{id:"a"}],testing_ids:["b"]}], [queue]);
  const live = queueFlow(f.relevant[0]);
  assert.deepEqual([live.coding, f.testing, live.stopped], [1,1,false]);
  assert.equal(queue.counts.manual,2);
});
