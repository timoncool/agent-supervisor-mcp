import test from "node:test";
import assert from "node:assert/strict";
import { workerRoute } from "../../src/app/model-policy.js";
import { parseReviewFindings } from "../../src/app/review-output.js";
import { verifiedChecks, selectReadyQueueTasks } from "../../src/app/studio-wave.js";

const policy = {roles:{standard:{model:"gpt-6.3-astra",effort:"medium"},complex:{model:"gpt-6.3-astra",effort:"high"}}};
test("profiles apply to fresh Codex workers only, not explicitly pinned values", () => {
  assert.equal(workerRoute({},policy).reasoning_effort,"medium");
  assert.equal(workerRoute({worker_profile:"complex"},policy).reasoning_effort,"high");
  assert.equal(workerRoute({reasoning_effort:"low"},policy).reasoning_effort,"low");
  for(const args of [{runner:"claude"},{model:"other/local"},{followup_of:"abc"},{model:"gpt-6.2-sol"}])
    assert.equal(workerRoute(args,policy),args);
  assert.throws(()=>workerRoute({worker_profile:"bogus"},policy));
});
test("acceptance checks match supported shapes, never a cancelled or empty run",()=>{
  const check={command:"node --test",exit_code:0};
  const worker={status:"completed",run_count:1,acceptance:{configured:true,passed:true,run:1,status:"passed",checks:[check]}};
  for(const commands of [check.command,[check.command],[{command:check.command,report_path:"report.json"}]])
    assert.ok(verifiedChecks(worker,{acceptance:{commands}}));
  for(const field of ["cancelled","empty_test_run"]) {
    check[field]=true;
    assert.equal(verifiedChecks(worker,{acceptance:{commands:[check.command]}}),false);
    delete check[field];
  }
});
test("unknown review and incomplete approvals cannot open the landing gate",()=>{
  for(const reply of ["timeout","codex\nI could not review","codex\n{bad","CLEAN\nerror"])
    assert.throws(()=>parseReviewFindings(reply));
  const tasks=[{id:"base",status:"done",owned_paths:["x"]},{id:"child",status:"pending",depends_on:["base"]}];
  assert.equal(selectReadyQueueTasks(tasks,[]).length,0);
  tasks[0].status="landed";
  assert.equal(selectReadyQueueTasks(tasks,[]).length,1);
  assert.throws(()=>selectReadyQueueTasks([...tasks,tasks[0]],[]));
});
