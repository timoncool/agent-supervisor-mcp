import test from "node:test";
import assert from "node:assert/strict";
import { reworkBase } from "../../src/app/rework-base.js";

const old = "a".repeat(40), head = "b".repeat(40);
const brief = { cwd: "main", context: { files: [{path:"input", content:"stale"}] } };
const worker = { base_commit: old, worktree_path: "worker" };
function probe({ tip = head, dirty = "", ancestor = true, error = false } = {}) {
  return (cwd, [action]) => {
    if (action === "status") return {status: error ? null : 0, stdout: dirty};
    assert.equal(cwd,"main");
    if (action === "rev-parse") return {status:0, stdout:tip};
    assert.equal(action,"merge-base");
    return {status:ancestor ? 0 : 1};
  };
}
test("combine rework and fast-forward refresh without reusing input content", () => {
  assert.deepEqual(reworkBase(brief, worker, probe()), {rebase_onto:head,context_files:[{path:"input"}]});
  assert.deepEqual(reworkBase(brief, worker, probe({tip:old})), {});
});
test("no rebase with dirty paths, unrelated tips, bad refs or failed probes", () => {
  for (const opts of [{dirty:"?? file"}, {ancestor:false}, {tip:"HEAD"}, {error:true}])
    assert.throws(() => reworkBase(brief, worker, probe(opts)), /unsafe/);
});
