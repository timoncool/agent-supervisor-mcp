import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { previewWave, validateWave, queueConflict, verifiedChecks } from "../../src/app/studio-wave.js";

const sha = "b".repeat(40);
const task = (id, lane, runner, deps = []) => ({
  id, lane, runner, status: "planned", depends_on: deps, model: "test",
  cwd: tmpdir(), owned_paths: [id + ".rs"], read_paths: []
});
test("only verified Main gates release two Qwen and three Sol slots", () => {
  const plan = { provider_limits: { qwen: 2, codex: 3 }, tasks: [task("base","M","main"),
    ...["Q1","Q2","S1","S2","S3","Q3","S4"].map(l=>task(l,l,l[0]==="Q"?"qwen":"codex",["base"]))] };
  assert.deepEqual(previewWave(plan,{}).gates.map(t=>t.id),["base"]);
  assert.throws(()=>previewWave(plan,{base:"done"}),/invalid_commit/);
  assert.deepEqual(previewWave(plan,{base:sha}).workers.map(t=>t.id),["Q1","Q2","S1","S2","S3"]);
  assert.equal(plan.tasks[0].status,"planned");
});
test("reject same lane and read/write in either order, allow concurrent reads", () => {
  const a=task("a","S1","codex"), b=task("b","Q1","qwen");
  a.read_paths=["dir"]; b.read_paths=["DIR/foo"];
  assert(!queueConflict(a,b));
  assert(queueConflict(a,{...b,lane:a.lane}));
  b.owned_paths=["dir/Sub/b"];
  assert(queueConflict(a,b)); assert(queueConflict(b,a));
});
test("strict batch: accepts bound input only and detects missing preflight, base drift, context conflict",t=>{
  const dir=mkdtempSync(join(tmpdir(),"wave-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const queue={provider_limits:{qwen:2,codex:3},active:true,strict_wave:true,base_commit:sha,tasks:[task("a","S1","codex"),task("b","Q1","qwen")]};
  const options={land:false};
  const write=(x, p={})=>{
    x.cwd=dir; x.status="pending"; x.brief=join(dir,x.id+".json");
    writeFileSync(x.brief,JSON.stringify({...x,preflight_id:"probe",workspace:{base_ref:sha,kind:"git_worktree"},
      context:{files:[]},sandbox:{mode:"workspace-write",network_access:false},acceptance:{commands:["test"]},...p}));
  };
  for(const x of queue.tasks)write(x);
  assert.equal(validateWave(queue,options).size,2);
  assert.throws(()=>validateWave(queue,{land:true}),/no_land/);
  assert.throws(()=>validateWave({...queue,base_commit:"c".repeat(40)},options),/workspace/);
  write(queue.tasks[0],{preflight_id:null});
  assert.throws(()=>validateWave(queue,options),/preflight/);
  write(queue.tasks[0],{context:{files:[{path:join(dir,"b.rs")}]}});
  assert.throws(()=>validateWave(queue,options),/conflict/);
});
test("no implicit pass on skipped checks, stale results or missing evidence",()=>{
  const b={acceptance:{commands:["test"]}};
  const a={run:2,status:"passed",configured:true,passed:true,checks:[{command:"test",exit_code:0}]};
  const verify=p=>verifiedChecks({run_count:2,status:"completed",acceptance:{...a,...p}},b);
  assert(verify({}));
  for(const p of [{run:1},{configured:false},{stale:true},{checks:[]},{checks:[{command:"test",exit_code:1}]},
    {checks:[{command:"other",exit_code:0}]}])assert(!verify(p));
});
