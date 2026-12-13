import test from "node:test";
import assert from "node:assert/strict";
import { reworkBase, sharedFormatFailure, waitForReworkBase, verifyRefresh } from "../../src/app/rework-base.js";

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

test("a busy queue can advance past three distinct commits but never repeat a refresh", () => {
  const seen = new Set();
  let base=old;
  for (const key of ["b","c","d","e"]) {
    const next=key.repeat(40);
    assert.equal(verifyRefresh(seen,base,next,()=>true),next);
    base=next;
  }
  for (const bad of [base,old,head,"HEAD",""])
    assert.throws(()=>verifyRefresh(seen,base,bad,()=>true),/unsafe/);
  assert.throws(()=>verifyRefresh(seen,base,"f".repeat(40),()=>false),/unsafe/);
});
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

test("a transient Main edit releases a rework on the newly committed SHA only", async () => {
  let waits = 0;
  const updated = "c".repeat(40);
  const git = (cwd, args) => probe({
    tip: waits ? updated : head,
    dirty: cwd === "main" && !waits ? " M file" : "",
  })(cwd, args);
  const result = await waitForReworkBase(brief, worker, git, async () => { waits++; }, 1);
  assert.equal(result.rebase_onto, updated);
  assert.equal(waits, 1);
});

test("no waiting on a dirty worker or failed Git; a busy Main never bypasses checks", async () => {
  let waits = 0;
  const pause = async () => { waits++; };
  for (const git of [probe({dirty:" M bad"}),probe({error:true})])
    await assert.rejects(waitForReworkBase(brief, worker, git, pause, 2), /unsafe_rework_tree/);
  assert.equal(waits,0);
  const busy = (cwd,args) => probe({dirty:cwd==="main"?" M busy":""})(cwd,args);
  await assert.rejects(waitForReworkBase(brief, worker, busy, pause, 2), /unsafe_rework_main_busy/);
  assert.equal(waits,2);
});
