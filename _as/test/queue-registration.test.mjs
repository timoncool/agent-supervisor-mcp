import {test} from "node:test";
import assert from "node:assert/strict";
import {aggregate,continuationProof,registerOnAcquire,noWorker,retainService} from "../queue-registration.mjs";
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
import {runtimeContractHash} from "../../src/domain/worker-preflight.js";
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

test("only an exact landed sibling can account for an ambiguous registration prefix",()=>{
  const coder={id:"w",run_count:1,title:"X-SERVER: tests",base_commit:"base",project_root:process.cwd(),
    session_id:"s",status:"completed",landed_head:"head"};
  const sibling={id:"X-SERVER",status:"landed",worker_id:"w",base_commit:"base",cwd:process.cwd(),run:1,landed_head:"head"};
  const check=(patch={},tasks=[sibling])=>noWorker({prepare:()=>({all:()=>[{...coder,...patch}]})},"X",{tasks});
  assert(check());assert(!check({},[]));assert(!check({},[sibling,sibling]));
  for(const patch of [{title:"X: body"},{title:"X-SERVER: X"},{landed_head:"wrong"},
    {run_count:2},{status:"running"},{session_id:null},{base_commit:"other"}])assert(!check(patch));
});

test("single-root relocation authenticates old row before loading new brief, with no admission",()=>{
 const s=setup((q,docs)=>{
   docs.A.cwd=q.tasks[0].cwd+"/next";
   docs.A.preflight_id="probe-a";
   docs.A.owned_paths=["A"];
 });
 const {plan,docs,queue,run}=s;
 const previous=queue.tasks[0];
 Object.assign(plan,{sources:[],size:[1,3],inputs:{A:plan.inputs.A},
   relocate:{from:previous.cwd,to:docs.A.cwd,preflight_id:"probe-a"}});
 const next=run().tasks[0];
 assert.equal(next.cwd,docs.A.cwd);
 assert.notEqual(next.cwd,previous.cwd);
 assert.equal(next.admission,undefined);
 assert.equal(next.preflight_id,undefined);
 assert.deepEqual(next.depends_on,previous.depends_on);
 for(const patch of [{from:"foreign"},{to:"elsewhere"},{preflight_id:"foreign"}]){
   const saved=plan.relocate;
   plan.relocate={...saved,...patch};
   assert.throws(run);plan.relocate=saved;
 }
 queue.auto_reservations=[{id:"A"}];assert.throws(run);
});

test("service alias is not a local landing; unproved runs and existing dependents are retained",async()=>{
 const fs=await import("node:fs"),path=await import("node:path");
 const root=fs.mkdtempSync(path.join((await import("node:os")).tmpdir(),"service-alias-"));
 const doc={title:"external",acceptance:{commands:["ok"]}};
 const file=path.join(fs.realpathSync.native(root),"brief.json");
 fs.writeFileSync(file,JSON.stringify(doc));
 try{
   const task={id:"A",status:"deferred",brief:file,owned_paths:["a.txt"]};
   const queue={tasks:[task]};
   const host={run:2,status:"passed",passed:true,checks:[{exit_code:0}]};
   const payload={head:"c".repeat(40),source:"git_land",target:root,landed_at:"time"};
   const record={id:"A",worker:"w",run:2,head:payload.head,project:root,event:42,source:"git_land",
     task_hash:hash(task),brief_hash:hash(doc),host:hash(host),proof:hash(payload)};
   const row={actor:"supervisor",event_type:"supervisor.landed",title:"external",project_root:root,
     worker:"codex",session_id:"sample-queue-service",run_count:2,run_status:"completed",status:"completed",
     exit_code:0,base_sha:"a",base_commit:"a",landed_head:payload.head,landed_at:"time",landed_branch:"main",
     payload:JSON.stringify(payload),acceptance:JSON.stringify(["ok"]),acceptance_results:JSON.stringify(host),
     owned_paths:JSON.stringify([path.join(root,"a.txt")])};
   const db={prepare(){return {get:()=>row}}};
   const [result]=retainService(queue,record,db).tasks;
   assert.equal(result.status,"excluded");
   assert.equal(result.worker_id,undefined);
   assert.equal(result.landed_head,undefined);
   assert.equal(result.service_receipt.event,42);
   assert.equal(task.status,"deferred");
   assert.throws(()=>retainService(queue,{...record,run:3},db));
   assert.throws(()=>retainService(queue,{...record,proof:"wrong"},db));
   assert.throws(()=>retainService({...queue,tasks:[task,{id:"B",depends_on:["A"]}]},record,db));
 }finally{fs.unlinkSync(file);fs.rmdirSync(root)}
});

import { hotPreview,commitHot } from "../queue-registration.mjs";
function hotSample() {
  const {queue,docs}=setup();
  const input={};
  for(const t of queue.tasks){
    const old=t.id;
    t.id="APP-"+old;
    t.depends_on=t.depends_on.map(id=>"APP-"+id);
    input[t.id]=docs[old];
  }
  const active=queue.tasks.at(-1);
  Object.assign(active,{status:"running",worker_id:"existing",run:2});
  const plan={id:"APP-A",sources:["APP-B"],size:[2,3],
    inputs:Object.fromEntries(queue.tasks.slice(0,3).map(t=>[t.id,[hash(t),hash(input[t.id])]]))};
  const load=t=>Buffer.from(JSON.stringify(input[t.id]));
  return {queue,input,active,plan,load};
}
test("hot registration: same owner retains a running attempt and updates only reviewed rows; crash replay is inert",async t=>{
  const root=mkdtempSync(join(tmpdir(),"hot-register-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const {queue,active,plan,load}=hotSample(),file=join(root,"queue.json");
  writeFileSync(file,JSON.stringify(queue));
  await exclusiveQueue(file,async(path,owner)=>{
    const inspect=()=>hotPreview(queue,[plan],load);
    const before=readFileSync(file);
    let count=0;
    assert.throws(()=>commitHot({file},owner,queue,()=>++count===1?inspect():{next:queue,applied:[]}));
    assert.deepEqual(readFileSync(file),before);
    assert.equal(queue.tasks[1].status,"deferred");
    owner.check();
    const applied=commitHot({file},owner,queue,inspect);
    assert.deepEqual(applied,[{id:plan.id,stamp:hash(plan)}]);
    assert.equal(active,queue.tasks.at(-1));
    assert.equal(queue.tasks[0].status,"deferred");
    assert.equal(queue.tasks[0].admission,undefined);
    assert.equal(queue.tasks[1].merged_into,plan.id);
    assert.deepEqual(queue.tasks[2].depends_on,[plan.id]);
    assert.deepEqual(JSON.parse(owner.contents),queue);
    assert.deepEqual(commitHot({file},owner,queue,inspect),applied);
    assert.equal(active,queue.tasks.at(-1));
    owner.check();
  });
});
test("hot registration refuses a live probe, previous admission, hidden grant, stale brief, missing child or binding change",()=>{
  for(const change of [
    ({queue})=>queue.auto_reservations=[{id:"APP-B"}],
    ({queue,plan})=>{queue.tasks[0].admission_history=[{}];plan.inputs[plan.id][0]=hash(queue.tasks[0]);},
    ({plan})=>plan.approved=true,
    ({input})=>input["APP-B"].task+="x",
    ({plan})=>delete plan.inputs["APP-C"],
    ({plan})=>plan.relocate={from:"a",to:"b"}
  ]){
    const s=hotSample();change(s);
    const before=structuredClone(s.queue);
    assert.throws(()=>hotPreview(s.queue,[s.plan],s.load));
    assert.deepEqual(s.queue,before);
  }
});

test("reviewed registration API through one live owner: stale isolated, new manifest admitted once, no grants",async t=>{
  const {queue,plan,input,active}=hotSample();
  const {registerHooks}=await import("node:module");
  const {mkdirSync,realpathSync}=await import("node:fs");
  const {permission}=await import("../queue-wake.mjs");
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),"cas-import-")));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const dir=join(root,"superpowers","sample-studio"),sys=join(root,"_as");
  const file=join(sys,"queues","sample-queue.json");
  for(const d of [dir,join(sys,"briefs"),join(sys,"queues")])mkdirSync(d,{recursive:true});
  for(const row of queue.tasks.slice(0,3)){
    row.brief=join(sys,"briefs",row.id+".json");
    writeFileSync(row.brief,JSON.stringify(input[row.id]));
    plan.inputs[row.id][0]=hash(row);
  }
  writeFileSync(file,JSON.stringify(queue));
  const pair={cwd:process.cwd(),session_id:"approved",policy_revision:0};
  writeFileSync(file+".wake.json",JSON.stringify({version:1,epoch:"test",enabled:true,queue:file,bindings:[pair]}));
  const auth=permission(file);
  // Only the test copy points the pin at this temporary wake file.
  const hooks=registerHooks({load(url,ctx,next){
    const mod=next(url,ctx);
    return url.endsWith("/queue-registration.mjs?hot") ?
      {...mod,source:mod.source.toString().replace(/const version=null/,'const version="'+auth.versionHash+'"')}:mod;
  }});
  const m=await import("../queue-registration.mjs?hot");
  hooks.deregister();
  const db=new DatabaseSync(":memory:");t.after(()=>db.close());
  db.exec("CREATE TABLE tasks(id,title,session_id,status,landed_head);CREATE TABLE run_claims(task_id);");
  const io={registrationDb:db,snapshot:()=>({workers:[],events:[],sessions:[{id:"approved",approval_state:"approved",policy_revision:0}]})};
  const publish=(name,value)=>{
    const p="2026-12-26-spec-registration-"+name+".json";
    writeFileSync(join(dir,p),JSON.stringify([value]));
    return [p,hash([value])];
  };
  const bad=publish("stale",{...plan,size:[22,33]}),args=publish("group",plan);
  assert.throws(()=>m.requestRegistration(auth,["../"+args[0],args[1]]));
  assert.throws(()=>m.requestRegistration(auth,[args[0],"0".repeat(64)]));
  await exclusiveQueue(file,async(path,owner)=>{
    assert.ok(m.requestRegistration(auth,bad).pending);
    assert.ok(m.requestRegistration(auth,args).pending);
    const drain=()=>m.drainRegistrations(auth,queue,owner,io,()=>{});
    queue.auto_bases=[{cwd:pair.cwd}];drain();
    assert.equal(queue.tasks[1].status,"deferred");
    delete queue.auto_bases;drain();
    assert.equal(m.requestRegistration(auth,bad).ok,false);
    assert.deepEqual(m.requestRegistration(auth,args).applied,[{id:plan.id,stamp:hash(plan)}]);
    assert.equal(queue.tasks[1].status,"excluded");
    assert.equal(active,queue.tasks.at(-1));
    assert.equal(queue.tasks[0].status,"deferred");
    const prior=owner.contents;drain();assert.equal(owner.contents,prior);
  });
});
import {DatabaseSync} from "node:sqlite";

test("hot registration checks projected ownership and preserves an already combined child",()=>{
  const {queue,plan,load}=hotSample();
  queue.tasks[2].merged_from=["APP-C1","APP-C2"];
  plan.inputs["APP-C"][0]=hash(queue.tasks[2]);
  const seen=[];
  const {next}=hotPreview(queue,[plan],load,t=>{
    seen.push(t.id);
    if(t.id==="APP-A")assert.deepEqual(t.owned_paths,["A","B"]);
    if(t.id==="APP-C")assert.deepEqual(t.depends_on,["APP-A"]);
  });
  assert.deepEqual(seen,["APP-A","APP-C"]);
  assert.deepEqual(next.tasks[2].merged_from,["APP-C1","APP-C2"]);
  assert.throws(()=>hotPreview(queue,[plan],load,()=>{throw Error("bad projection");}),/bad projection/);
  assert.equal(queue.tasks[1].status,"deferred");
});

test("prefix owner without top-level run needs the complete matching first acceptance",()=>{
 const checks=[{exit_code:0,command:"test"}],commands=["test"];
 const a={run:1,status:"passed",passed:true,checks,commands,stale:false};
 const r={workerId:"w",run:1,ok:true,acceptance:a};
 const task={id:"X-MCP",status:"landed",worker_id:"w",base_commit:"base",cwd:process.cwd(),result:r,landed_head:"head"};
 const sql={id:"w",title:"X-MCP: sibling",status:"completed",session_id:"s",run_count:1,exit_code:0,
   project_root:task.cwd,base_commit:"base",landed_head:"head",acceptance:JSON.stringify(commands),acceptance_results:JSON.stringify(a)};
 const check=(patch={},data={})=>noWorker({prepare:()=>({all:()=>[{...sql,...data}]})},"X",{tasks:[{...task,...patch}]});
 assert(check());
 for(const patch of [{run:null},{run:2},{history:[{}]},{result:{...r,run:2}},{result:{...r,workerId:"other"}},
    {result:{...r,acceptance:{...a,stale:true}}},{result:{...r,acceptance:{...a,checks:[]}}}])assert(!check(patch));
 for(const data of [{acceptance_results:"{}"},{acceptance_results:"bad"},{exit_code:1},{run_count:2},
    {acceptance:'["other"]'},{landed_head:"other"},{title:"X-MCP: also X"}])assert(!check({},data));
});

test("FP8 CUDA inserts only its new deferred identity with a matching isolated preflight",()=>{
  const id="APP-AMPH-FP8-CUDA",parent="APP-AMPH-FP8",preflight_id="codex-fixture-1a82eebb3f";
  const insert={id,status:"deferred",runner:"codex",model:"gpt-6.3-astra",cwd:process.cwd(),
    owned_paths:["impl.cu"],read_paths:["decl.h"],depends_on:[parent]};
  const queue={tasks:[{id:parent,status:"landed"}]};
  const doc={...insert,preflight_id,reasoning_effort:"medium",acceptance:{commands:["test"]},
    context:{files:[]},sandbox:{allowed_commands:[]},task:"test"};
  const plan={id,sources:[],inputs:{[id]:[null,hash(doc)]},size:[1,1],insert,preflight_id};
  const run=(changes={})=>aggregate(queue,{...plan,...changes},()=>Buffer.from(JSON.stringify(doc)));
  assert.deepEqual(run().tasks[1],{...insert,registration_digest:hash(plan),phase:"ТЗ зарегистрировано: проверка условий допуска"});
  assert.throws(()=>run({preflight_id:"codex-fixture-bdf3b77547"}),/mismatch/);
  assert.throws(()=>run({insert:{...insert,depends_on:[]}}),/mismatch/);
  assert.throws(()=>run({id:"APP-AMPH-BACKBONE"}));
  assert.throws(()=>hotPreview(queue,[plan],()=>Buffer.from(JSON.stringify(doc))),/plan/);
  assert.equal(queue.tasks.length,1);
});


test("ACPP Ninja inserts only its new deferred identity with a matching isolated preflight",()=>{
  const id="APP-ACPP-NINJA",parent="APP-ACPP-MERGE",preflight_id="codex-fixture-1a82eebb3f";
  const insert={id,status:"deferred",runner:"codex",model:"gpt-6.3-astra",cwd:process.cwd(),
    owned_paths:["CMakeLists.txt"],read_paths:["scripts/build_windows.ps1"],depends_on:[parent]};
  const queue={tasks:[{id:parent,status:"landed"}]};
  const doc={...insert,preflight_id,reasoning_effort:"medium",acceptance:{commands:["test"]},
    context:{files:[]},sandbox:{allowed_commands:[]},task:"test"};
  const plan={id,sources:[],inputs:{[id]:[null,hash(doc)]},size:[1,1],insert,preflight_id};
  const run=(changes={})=>aggregate(queue,{...plan,...changes},()=>Buffer.from(JSON.stringify(doc)));
  assert.deepEqual(run().tasks[1],{...insert,registration_digest:hash(plan),phase:"ТЗ зарегистрировано: проверка условий допуска"});
  assert.throws(()=>run({preflight_id:"codex-fixture-bdf3b77547"}),/mismatch/);
  assert.throws(()=>run({insert:{...insert,depends_on:[]}}),/mismatch/);
  assert.throws(()=>run({id:"APP-AMPH-BACKBONE"}));
  assert.throws(()=>hotPreview(queue,[plan],()=>Buffer.from(JSON.stringify(doc))),/plan/);
  assert.equal(queue.tasks.length,1);
});

test("a witnessed continuation only redirects the dependency of a still unissued child",()=>{
  function prepare(edit=()=>{},proof=()=>true){
    const {queue,docs}=setup();
    const [from,to,child]=queue.tasks;
    Object.assign(from,{status:"failed",worker_id:"original",run:1,base_commit:"a".repeat(40),
      no_delivery:{run:1,event_id:7,reason:"additional file needed"},result:{error:"no_delivery"},
      admission:{brief_sha256:"1".repeat(64)},acceptance:{commands:["verify"]}});
    Object.assign(to,{status:"blocked",worker_id:"replacement",run:2,depends_on:["P"],owned_paths:["A","B"],
      admission:{brief_sha256:"2".repeat(64)},acceptance:{commands:["verify","verify-extra"]}});
    child.depends_on=["A","D"];
    docs.C.task="test-C";
    edit(from,to,child);
    const plan={id:"C",sources:[],size:[1,3],inputs:{C:[hash(child),hash(docs.C)]},replaceParent:{
      from:"A",to:"B",event:7,source:from.admission.brief_sha256,successor:to.admission.brief_sha256}};
    const run=()=>aggregate(queue,plan,t=>Buffer.from(JSON.stringify(docs[t.id])),proof);
    return {queue,run,plan,from,to};
  }
  const {run,queue,from,to,plan}=prepare();
  const next=run();
  assert.deepEqual(next.tasks[2].depends_on,["B","D"]);
  assert.equal(next.tasks[2].status,"deferred");
  assert.deepEqual(next.tasks.slice(0,2),queue.tasks.slice(0,2));
  assert.deepEqual(queue.tasks[2].depends_on,["A","D"]);
  plan.replaceParent.event++;
  assert.throws(run,/successor/);
  assert.throws(prepare(undefined,()=>false).run,/successor_receipt/);
  for(const mutate of [
    f=>f.status="done",(f,r)=>r.no_dispatch=true,f=>f.landed_head="a".repeat(40),f=>f.no_delivery.run=3,
    (f,r)=>r.owned_paths.shift(), (f,r)=>r.read_paths=[],
    (f,r)=>r.acceptance.commands.shift(), (f,r)=>r.depends_on=[],
    (f,r)=>r.depends_on.push("A"),(f,r)=>r.integration_depends_on=["C"],
    (f,r,c)=>c.worker_id="claimed",(f,r,c)=>c.admission={}
  ])assert.throws(prepare(mutate).run);
  const event={actor:"lead",task_id:"original",event_type:"lead.escalated",run_id:"run-original-1",
    payload:JSON.stringify({type:"lead.escalated",text:"no_delivery:A:1:"+from.base_commit+":"+from.no_delivery.reason,run:1})};
  const load=item=>Buffer.from(JSON.stringify({session:{id:"session"},acceptance:item.acceptance,owned_paths:item.owned_paths,
    task:item===from?"initial":"continue A from original"}));
  const rows={};
  for(const item of [from,to]){
    item.admission.brief_sha256=digest(load(item));
    rows[item.worker_id]={id:item.worker_id,run_count:item.run,session_id:"session",project_root:item.cwd,
      owned_paths:JSON.stringify(item.owned_paths),acceptance:JSON.stringify(item.acceptance.commands)};
  }
  const db={prepare:()=>({get:id=>id===7?event:rows[id]})};
  const prove=()=>continuationProof(db,from,to,load);
  assert.equal(prove(),true);
  rows.replacement.run_count++;
  assert.throws(prove,/identity/);
  event.actor="worker";
  assert.throws(prove,/refusal/);
});

test("hot insertion can serialize a shared symbol without blocking unrelated work",()=>{
  const {queue,input,load}=hotSample();
  const insert=queue.tasks.shift(),id=insert.id;
  queue.provider_limits={codex:8};
  const plan={id,sources:[],size:[2,3],extraWrites:["B"],inputs:{[id]:[null,hash(input[id])]}};
  const run=resources=>hotPreview(queue,[{...plan,insert:{...insert,resources}}],load).next;
  const resources=["symbol:queue/publish"];
  assert.deepEqual(run(resources).tasks.at(-1).resources,resources);
  for(const bad of ["x",null,[null],[""],["a","a"],["x\n"],[" ".repeat(4)]])
    assert.throws(()=>run(bad),/insert/);
});
