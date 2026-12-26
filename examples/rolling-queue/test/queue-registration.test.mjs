import "./isolate.mjs";
import {test} from "node:test";
import assert from "node:assert/strict";
import {aggregate,registerOnAcquire} from "../queue-registration.mjs";
import {excluded} from "../deferred-admission.mjs";
import {digest} from "../queue-wake.mjs";

const hash=t=>digest(JSON.stringify(t));
function setup(change=()=>{}){
  const row=(id,depends_on=[])=>({id,status:"deferred",cwd:process.cwd(),runner:"codex",model:"m",
    owned_paths:[id],read_paths:["common",id],depends_on});
  const queue={tasks:[row("A",["P"]),row("B",["A","R"]),row("C",["B"]),row("P"),row("R"),row("D")]};
  const docs=Object.fromEntries(queue.tasks.map(t=>[t.id,{cwd:t.cwd,runner:t.runner,model:t.model,
    owned_paths:t.id==="A"?["A","B"]:t.owned_paths,context:{files:[{path:"context"}]},
    sandbox:{allowed_commands:["Get-Content -Raw -LiteralPath read"]},task:"test-A test-B",
    acceptance:{commands:t.id==="A"?["test-A","test-B"]:["test-"+t.id]}}]));
  change(queue,docs);
  const plan={id:"A",sources:["B"],size:[2,3],inputs:Object.fromEntries(
    queue.tasks.slice(0,3).map(t=>[t.id,[hash(t),hash(docs[t.id])]]))};
  const run=()=>aggregate(queue,plan,t=>Buffer.from(JSON.stringify(docs[t.id])));
  return {queue,docs,plan,run};
}

test("one canonical task preserves both scopes, external gates and command coverage",()=>{
  const {queue,run}=setup();
  const before=structuredClone(queue);
  const next=run();
  assert.deepEqual(queue,before);
  const [a,b,c]=next.tasks;
  assert.deepEqual(a.depends_on,["P","R"]);
  assert.deepEqual(c.depends_on,["A"]);
  assert.deepEqual(a.owned_paths,["A","B"]);
  assert.deepEqual(a.read_paths,["common","context","read"]);
  assert.equal(a.status,"deferred"); assert(!a.admission);
  assert.equal(b.merged_into,"A"); assert(excluded(b)); assert(!b.landed_head && !b.worker_id);
  assert.deepEqual(next.tasks.slice(3),before.tasks.slice(3));
});
test("changed queue or brief, retained execution, reservation and approval block mutation",()=>{
  for(const mutate of [s=>s.queue.tasks[0].phase="new",s=>s.docs.B.task="new",s=>s.queue.claims=[{id:"A"}],
    s=>s.queue.auto_reservations=[{id:"C"}],s=>s.queue.tasks[1].worker_id="w"]){
    const s=setup(); mutate(s); assert.throws(s.run);
  }
  assert.throws(setup(q=>q.tasks[1].admission={}).run);
  assert.throws(setup(q=>q.tasks[1].run=2).run);
});
test("no weakening of gates or unreviewed successor rewrite",()=>{
  assert.throws(setup((q,d)=>d.A.acceptance.commands.pop()).run);
  assert.throws(setup((q,d)=>d.A.owned_paths.pop()).run);
  assert.throws(setup(q=>q.tasks[5].depends_on=["B"]).run);
  assert.throws(setup(q=>q.tasks[4].depends_on=["C"]).run);
  assert.throws(setup(q=>q.tasks[1].depends_on.push("missing")).run);
});
test("another permission epoch does not enter migration or access SQL",()=>{
  registerOnAcquire({versionHash:"different"},null);
});

import {commitRegistration} from "../queue-registration.mjs";
import {exclusiveQueue} from "../queue-state.mjs";
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

test("insert only as deferred, retaining every gate, or fail on a second registration",()=>{
  const s=setup();
  const insert=s.queue.tasks.shift();
  const plan={id:"A",sources:[],size:[2,4],extraWrites:["B"],extraReads:["extra"],
    extraParents:["R"],insert,inputs:{A:[null,hash(s.docs.A)]}};
  const load=()=>Buffer.from(JSON.stringify(s.docs.A));
  const job=aggregate(s.queue,plan,load);
  const row=job.tasks.at(-1);
  assert.deepEqual(row.depends_on,["P","R"]);
  assert(row.read_paths.includes("extra"));
  assert.equal(row.status,"deferred");
  assert.throws(()=>aggregate(job,plan,load));
});

test("real owner lock excludes a second writer and authorizes one durable registration",async t=>{
  const root=mkdtempSync(join(tmpdir(),"registration-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const path=join(root,"queue.json");
  const s=setup();
  writeFileSync(path,JSON.stringify(s.queue));
  await exclusiveQueue(path,async(file,owner)=>{
    const contender=await exclusiveQueue(file,()=>assert.fail("duplicate owner"));
    assert.equal(contender.error,"dispatcher_lock_exists");
    const inspect=()=>({queue:s.run(),held:[],changes:["A"]});
    let calls=0;
    assert.throws(()=>commitRegistration(file,owner,()=>({...inspect(),generation:++calls})));
    assert.deepEqual(JSON.parse(readFileSync(file)),s.queue);
    commitRegistration(file,owner,inspect);
    assert.deepEqual(JSON.parse(owner.contents),s.run());
    assert.deepEqual(JSON.parse(readFileSync(file)),s.run());
    owner.check();
  });
});

import {bindReceipt} from "../queue-registration.mjs";
import {runtimeContractHash} from "../../../src/domain/worker-preflight.js";
test("recover exact missing preflight reply only; poll and release remain owned by the normal loop",()=>{
  const id="task-A",probe_id="codex-1234-abcdef",root=process.cwd(),head="a".repeat(40);
  const contract={base_commit:head,project_root:root},contract_hash=runtimeContractHash(contract);
  const record={id,state:"claimed",key:hash(id),contract_hash,profile:hash("standard"),
    identity:hash([root,"codex","model","high",head,contract_hash]),commands:hash(["node -v"])};
  const queue={tasks:[{id,status:"deferred"}],deferred_probes:[record],auto_reservations:[{id,key:record.key}]};
  const reply={task_id:probe_id,status:{id:probe_id,status:"completed",project_root:root,worker:"codex",
    model:"model",reasoning_effort:"high",base_commit:head,run_count:1,worker_profile:"standard"},
    preflight:{task_id:probe_id,terminal:true,status:"passed",failed_commands:[],contract,contract_hash,
      probes:[{command:"node -v",executed:true,passed:true,exit_code:0}]}};
  const apply=(q,answer)=>bindReceipt(q,record,probe_id,{readAdmissionWorker:()=>answer});
  const result=apply(queue,reply);
  assert.deepEqual(result.deferred_probes,[{...record,state:"probing",probe_id}]);
  assert.equal(record.state,"claimed");
  assert.equal(result.auto_reservations,queue.auto_reservations);
  assert.equal(result.tasks,queue.tasks);
  assert.throws(()=>apply(result,reply));
  for(const change of [x=>x.status.run_count++,x=>x.status.base_commit="b".repeat(40),
    x=>x.preflight.probes[0].command="other",x=>x.preflight.probes[0].exit_code=1,
    x=>x.preflight.contract.base_commit="b".repeat(40),x=>x.task_id="wrong"]) {
    const mutated=structuredClone(reply);change(mutated);assert.throws(()=>apply(queue,mutated));
  }
  assert.throws(()=>apply({...queue,auto_reservations:[]},reply));
  assert.throws(()=>apply({...queue,tasks:[{id,worker_id:probe_id}]},reply));
});
