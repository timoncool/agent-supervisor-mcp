import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { readCapacity, routePool, setCapacity, validReservations, rollingLimits } from "../queue-capacity.mjs";
import { modelSlots } from "../queue-slots.mjs";
import { runQueue } from "../supervisor-autoreview.mjs";

function fixture(t,count) {
  const dir=mkdtempSync(join(tmpdir(),"rolling-capacity-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,"q.json");
  const tasks=Array.from({length:count},(_,i)=>{
    const id="ticket-"+i,brief=join(dir,id+".json");
    writeFileSync(brief,JSON.stringify({title:id,cwd:dir,owned_paths:["file-"+i],acceptance:{commands:["verify"]}}));
    return {id,brief,status:"pending"};
  });
  const queue={active:true,name:"capacity",provider_limits:{codex:2},tasks};
  writeFileSync(file,JSON.stringify(queue));
  return {file,queue};
}
const update=(file,workers,pools={})=>setCapacity(file,{workers,pools});
async function until(check) {
  const until=Date.now()+30000;
  while (!check()) {
    assert.ok(Date.now()<until,"expected a scheduling transition");
    await wait(10);
  }
}
test("hot resize, continuous refill and drain: no batch barrier, replay or forgotten attempt", {timeout:90000}, async t=>{
  const {file}=fixture(t,217);
  const active=new Map(),issued=new Set();
  let peak=0;
  const run=runQueue(file,{land:true,executeTask:async (_,{snapshotBrief:b,onPhase})=>{
    const id=b.title;
    assert.ok(!issued.has(id));
    issued.add(id);
    const done=Promise.withResolvers();
    active.set(id,done);
    peak=Math.max(peak,active.size);
    onPhase("coding",{worker_id:"worker-"+id});
    await done.promise;
    active.delete(id);
    return {ok:true,landed:true,workerId:"worker-"+id};
  }});
  await until(()=>active.size===2);
  const queueBytes=readFileSync(file);
  update(file,100);
  assert.deepEqual(readFileSync(file),queueBytes);
  await until(()=>active.size===100);
  assert.equal(issued.size,100);
  active.get("ticket-83").resolve();
  await until(()=>issued.size===101);
  assert.equal(active.size,100);
  assert.ok(active.has("ticket-0"));
  update(file,7);
  for (const item of [...active.values()].slice(0,93)) item.resolve();
  await until(()=>active.size===7);
  assert.equal(issued.size,101,"decreasing a live budget never launches or cancels a worker");
  active.values().next().value.resolve();
  await until(()=>issued.size===102);
  assert.equal(active.size,7);
  update(file,37);
  await until(()=>active.size===37);
  while (issued.size<217 || active.size) {
    for (const item of active.values()) item.resolve();
    await wait(10);
  }
  const result=await run;
  assert.equal(result.ok,true);
  assert.equal(result.summary.landed,217);
  assert.equal(peak,100);
  assert.equal(issued.size,217);
});

test("rolling queue: hot limits isolate four routes, ignore saturated heads and drain without replay", {timeout:45000}, async t=>{
  const {file,queue}=fixture(t,12);
  const routes=[["codex","gpt-6.3-astra"],["devin","devin"],["qwen","qwen"],["codex","deepseek/deepseek-flash"]];
  const pools=queue.provider_limits={codex:1,devin:1,qwen:1,deepseek:1};
  queue.maxAwaitingLead=12;
  for (const [i,task] of queue.tasks.entries()) {
    const [runner,model]=routes[Math.floor(i/3)];
    Object.assign(task,{runner,model});
    const brief=JSON.parse(readFileSync(task.brief));
    writeFileSync(task.brief,JSON.stringify({...brief,runner,model}));
  }
  writeFileSync(file,JSON.stringify(queue));
  assert.equal(rollingLimits(queue),true);
  assert.equal(rollingLimits({...queue,tasks:[{runner:"unknown"}]}),false);
  const claim={id:"ticket-3",state:"claimed"};
  assert.equal(validReservations(queue,[claim]),true);
  assert.equal(validReservations(queue,[claim,claim]),false);
  assert.equal(validReservations(queue,[{...claim,id:"absent"}]),false);
  assert.equal(readCapacity(file,queue).workers,4);
  const live=new Map(),seen=new Set();
  const result=runQueue(file,{land:false,executeTask:async (_,{snapshotBrief:b,onPhase})=>{
    const id=b.title,pool=routePool(b,pools),gate=Promise.withResolvers();
    assert.ok(!seen.has(id));seen.add(id);
    live.set(id,{pool,gate});
    onPhase("coding",{worker_id:"worker-"+id});
    await gate.promise;live.delete(id);
    return {ok:true,landed:true,workerId:"worker-"+id};
  }});
  await until(()=>live.size===4);
  assert.deepEqual([...live.keys()],["ticket-0","ticket-3","ticket-6","ticket-9"]);
  update(file,6,{devin:3});
  await until(()=>live.size===6);
  assert.equal([...live.values()].filter(r=>r.pool==="devin").length,3);
  update(file,4,{devin:1});
  live.get("ticket-3").gate.resolve();live.get("ticket-4").gate.resolve();
  await until(()=>live.size===4);
  live.get("ticket-9").gate.resolve();
  await until(()=>live.has("ticket-10"));
  assert.equal(live.size,4);
  while(live.size || seen.size<12) {
    for(const row of live.values())row.gate.resolve();
    await wait(10);
  }
  assert.equal((await result).summary.landed,12);
  assert.equal(seen.size,12);
});
test("restart counts observed provider processes once, releases testing and lets other pools run",async()=>{
  const pools={codex:2,deepseek:1,qwen:1,devin:1};
  const s=modelSlots(4,()=>{},pools);
  const external=[{runner:"codex",model:"deepseek/chat"},{runner:"qwen"}];
  s.resize(4,pools,2,external);
  assert.equal(s.free,2);
  assert.equal(s.room("deepseek"),0);
  assert.equal(s.room("qwen"),0);
  const own=s.start("local","devin");
  const restored=s.restore("probe","codex");
  assert.equal(s.free,0);
  s.resize(2,pools,2,external);
  own.finish();restored.finish();
  assert.equal(s.free,0);
  s.resize(2,pools,1,external.slice(1));
  assert.equal(s.room("deepseek"),1);
  assert.equal(s.room("qwen"),0);
});
test("a parked return has priority; shrinking never transfers a slot above the new limit",async()=>{
  const slots=modelSlots(2);
  const a=slots.start("a"),b=slots.start("b");
  a.park({status:"completed",run_count:1,acceptance:{run:1,status:"running"}},1);
  const c=slots.start("c");
  let started=false;
  const queued=a.reacquire().then(()=>started=true);
  slots.resize(1);
  b.finish();
  await wait(0);
  assert.equal(started,false);
  assert.equal(slots.free,0);
  slots.resize(2);
  await queued;
  assert.equal(slots.free,0);
  a.finish();c.finish();
  assert.equal(slots.free,2);
  await assert.rejects(a.reacquire(),/expired_model_slot/);
  const next=slots.start("a");
  a.finish();
  assert.equal(slots.used,1);
  next.finish();
});
test("a provider waiting on quota does not block a different provider or exceed the total",async()=>{
  const slots=modelSlots(3,()=>{},{devin:1,codex:2});
  const a=slots.start("a","devin"),b=slots.start("b","codex"),c=slots.start("c","codex");
  b.yield();c.yield();
  const pending=b.reacquire(()=>{},"devin");
  assert.equal(slots.waiting,1);
  await c.reacquire();
  assert.equal(slots.used,2);
  assert.throws(()=>slots.start("unavailable","devin"),/full/);
  a.finish();await pending;
  assert.equal(slots.waiting,0);
  b.finish();c.finish();
  assert.equal(slots.free,3);
});
test("operator settings are scoped, validated, resettable; catalog names are not runner replacements",t=>{
  const {file,queue}=fixture(t,3);
  queue.tasks[0].model="deepseek/deepseek-flash";
  queue.tasks[1].runner="devin";
  writeFileSync(file,JSON.stringify(queue));
  const pools={codex:9,devin:4,deepseek:2};
  const report=update(file,12,pools);
  assert.deepEqual(report.limits,pools);
  assert.equal(routePool(queue.tasks[0],pools),"deepseek");
  assert.equal(routePool(queue.tasks[0],{codex:2}),"codex");
  assert.equal(routePool(queue.tasks[1],pools),"devin");
  for (const value of [0,1.5,"3",Infinity,-1]) assert.throws(()=>update(file,value),/invalid_capacity/);
  assert.throws(()=>update(file,3,{constructor:1}),/invalid_capacity/);
  assert.equal(readCapacity(file,{...queue,name:"another"}).workers,0);
  setCapacity(file,null);
  assert.equal(readCapacity(file,queue).limits.codex,2);
  writeFileSync(file+".capacity","{");
  assert.equal(readCapacity(file,queue).workers,0);
});

test("three independently configurable analysis pools never become writer routes", t=>{
  const {file,queue}=fixture(t,16);
  const review={review:6,screen:4,diagnose:2};
  setCapacity(file,{workers:8,pools:{},review});
  const saved=readCapacity(file,queue);
  assert.deepEqual(saved,{workers:8,limits:{codex:8},custom:true,review});
  for(const invalid of [{screen:0},{review:-1},{other:1},{diagnose:1.2},null,[]])
    assert.throws(()=>setCapacity(file,{workers:8,pools:{},review:invalid}),/invalid_review_capacity/);
  assert.deepEqual(readCapacity(file,queue),saved);
});
