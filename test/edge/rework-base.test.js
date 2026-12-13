import test from "node:test";
import assert from "node:assert/strict";
import { reworkBase, sharedFormatFailure } from "../../src/app/rework-base.js";

test("route unchanged shared rustfmt failures to integration, never infer a pass", () => {
  const task = {owned_paths:["src-tauri/tests/own.rs","src-tauri/src"]};
  const check = {command:"cargo fmt --manifest-path src-tauri/Cargo.toml --check",exit_code:1};
  const run = (file, result=0, cmd=check, prefix="") => sharedFormatFailure(task, {
    ...worker,worktree_path:"C:/Work Area/job",
    acceptance:{checks:[{...cmd,output_tail:"Diff in " + prefix + "C:\\Work Area\\job\\" + file + ":605:\r\n- old"}]}
  }, () => ({status:result}));
  const shared = "src-tauri\\tests\\shared.rs";
  assert.equal(run(shared),"src-tauri/tests/shared.rs");
  assert.equal(run(shared,0,check,"\\\\?\\"),"src-tauri/tests/shared.rs");
  for (const f of ["src-tauri/tests/own.rs","src-tauri/src/a.rs","../other.rs","src-tauri/tests/*.rs"])
    assert.equal(run(f),null);
  for (const status of [1,128,null]) assert.equal(run(shared,status),null);
  assert.equal(run(shared,0,{...check,exit_code:0}),null);
  assert.equal(run(shared,0,{...check,command:"cargo test"}),null);
});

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
