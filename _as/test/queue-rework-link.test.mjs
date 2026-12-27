import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { queueOwner } from "../queue-owner.mjs";
import { runQueue } from "../supervisor-autoreview.mjs";
import { permission, snapshot } from "../queue-wake.mjs";
import { policy } from "../routing.mjs";
import { notifyLanding, holdBase, releaseBase } from "../queue-refill.mjs";
import { buildRuntimeContract, runtimeContractHash } from "../../src/domain/worker-preflight.js";

const timeout={timeout:20000};
const read=path=>JSON.parse(fs.readFileSync(path));
const write=(path,value)=>fs.writeFileSync(path,JSON.stringify(value));
const digest=path=>createHash("sha256").update(fs.readFileSync(path)).digest("hex");
const head="a".repeat(40),checkpoint="b".repeat(40),merged="c".repeat(40);
const {model,effort}=policy.roles.standard;

function fixture(t,limit=8,sqlite=false) {
  const root=fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(),"link-")));
  const file=join(root,"queue.json");
  const lock=file+".dispatcher.lock";
  const queue={active:true,provider_limits:{codex:limit},maxAwaitingLead:3,tasks:[]};
  const auth={version:1,enabled:true,epoch:randomUUID(),queue:file,bindings:[],
    independentFlow:true,primary_session_id:"primary",linked_session_id:"service"};
  const sessions=[],workers=[],events=[],calls=[],starts=[],runs=[],probes=new Map(),docs=new Map();
  const signals=[],watchers=new Set(),projects=new Map(),gates=new Map();
  const approval=id=>join(file+".approvals",id+".json");
  fs.mkdirSync(file+".approvals");
  const state=()=>read(file);
  const row=id=>state().tasks.find(task=>task.id===id);
  function until(predicate) {
    return new Promise((resolve,reject)=>{
      const watcher=fs.watch(root,check);
      watchers.add(watcher);
      function check() {
        try {
          if (!predicate()) return;
          watcher.close();
          watchers.delete(watcher);
          resolve();
        } catch (error) { watcher.close(); reject(error); }
      }
      check();
    });
  }
  function project(name,session_id,id) {
    const cwd=join(root,name);
    fs.mkdirSync(cwd);
    const dir=join(root,"git-"+name);
    fs.mkdirSync(dir);
    projects.set(cwd,{dir,head,branch:"main"});
    if (!sessions.some(s=>s.id===session_id)) sessions.push({id:session_id,policy_revision:0,approval_state:"approved"});
    auth.bindings.push({session_id,cwd,policy_revision:0,...(id ? {task_ids:[id]} : {})});
    return cwd;
  }
  const service=project("service","service","service-only");
  const cwd=project("project","primary");
  const pair=path=>auth.bindings.find(b=>b.cwd===path);
  function proof(id,plan,running=false) {
    const setup=plan.workspace.setup;
    const workspaceSetup=setup ? {links:setup.links,commands:[],submodules:false} : null;
    const contract=buildRuntimeContract({projectRoot:plan.cwd,baseCommit:plan.workspace.base_ref,sandbox:"workspace-write",
      ownedPaths:plan.owned_paths.map(p=>join(plan.cwd,p)),allowedCommands:["node --version"],
      networkAccess:false,writableRoots:[],context:plan.context.files,contracts:plan.context.contracts,workspaceSetup,runner:"codex"});
    probes.set(id,{task_id:id,status:{id,status:running ? "running" : "completed",worker:"codex",project_root:plan.cwd,
      base_commit:plan.workspace.base_ref,model,reasoning_effort:effort,run_count:1},preflight:{task_id:id,terminal:!running,
      status:running ? "running" : "passed",contract,contract_hash:runtimeContractHash(contract),failed_commands:[],
      probes:[{command:"node --version",executed:true,passed:true,exit_code:0,status:"completed"}]}});
  }
  function job(id,{path=cwd,deps=[],approved=true,owned=id+".txt",probe=false,context=[]}={}) {
    const brief=join(path,id+".json");
    const session_id=pair(path).session_id;
    const base_ref=projects.get(path).head;
    const plan={id,cwd:path,session:{id:session_id},runner:"codex",model,reasoning_effort:effort,worker_profile:"standard",
      goal:{objective:"complete "+id},title:id,task:"Implement "+id+"\nverify "+id,owned_paths:[owned],
      workspace:{kind:"git_worktree",base_ref},sandbox:{mode:"workspace-write",allowed_commands:["node --version"],
        network_access:false},acceptance:{commands:["verify "+id]},context:{files:context.map(path=>({path})),contracts:[]}};
    if (!probe) {
      plan.preflight_id="probe-"+id;
      proof(plan.preflight_id,plan);
    }
    write(brief,plan);
    const doc={approved:true,id,queue:file,cwd:path,brief,brief_sha256:digest(brief),runner:"codex",model,
      owned_paths:plan.owned_paths,depends_on:deps,base_ref,acceptance:plan.acceptance,
      context_sha256:context.map(digest),preflight_id:plan.preflight_id};
    if (probe) doc.refresh={allow_descendant:true,probe_commands:["node --version"],inputs:[]};
    docs.set(id,doc);
    if (approved) write(approval(id),doc);
    const task={id,cwd:path,brief,runner:"codex",model,status:"pending",owned_paths:plan.owned_paths,depends_on:deps};
    queue.tasks.push(task);
    return task;
  }
  const worker=id=>workers.find(w=>w.id==="worker-"+id);
  function complete(id,run=worker(id).run_count) {
    const w=worker(id);
    Object.assign(w,{status:"completed",phase:null,exit_code:0,run_count:run,claimed:0,
      acceptance_results:{status:"passed",passed:true,run,checks:w.acceptance.map(command=>({command,exit_code:0}))}});
  }
  function coding(id,run) {
    Object.assign(worker(id),{status:"running",run_count:run,phase:"coding",claimed:1,exit_code:null,acceptance_results:null});
  }
  function park(id) {
    const w=worker(id);
    Object.assign(w,{status:"completed",phase:"acceptance",claimed:0,exit_code:null,
      acceptance_results:{run:w.run_count,status:"running",supervisor_pid:process.pid}});
  }
  function issued(id,path) {
    const w={id:"worker-"+id,worker:"codex",project_root:path,session_policy_revision:0,
      session_id:pair(path).session_id,base_commit:projects.get(path).head,followup_of:null,
      attention_reason:null,acceptance:["verify "+id]};
    workers.push(w);
    coding(id,1);
    return w;
  }
  function parent(id,run=1,path=cwd) {
    const w=issued(id,path);
    complete(id,run);
    const task={id,cwd:path,status:"done",phase:"done",runner:"codex",worker_id:w.id,run,read_paths:[],
      owned_paths:[id+".txt"],base_commit:w.base_commit,acceptance:{commands:w.acceptance},
      result:{workerId:w.id,run,ok:true,acceptance:{...w.acceptance_results,configured:true,commands:w.acceptance}}};
    queue.tasks.push(task);
    return task;
  }
  function event(id,seq,type="lead.rework",payload={type,run:worker(id).run_count,text:"private"}) {
    const w=worker(id);
    const record={id:events.length+1,seq,actor:type.startsWith("lead.") ? "lead" : "supervisor",
      task_id:w.id,event_type:type,run_id:"run-"+w.id+"-"+w.run_count,payload};
    events.push(record);
    return record;
  }
  function land(id,seq=100) {
    const w=worker(id);
    const {head,branch}=projects.get(w.project_root);
    Object.assign(w,{landed_head:head,landed_branch:branch,landed_at:"2026-10-15T00:00:00Z"});
    event(id,seq,"supervisor.landed",{type:"supervisor.landed",source:"git_land",head,branch,
      target:w.project_root,landed_at:w.landed_at});
  }
  const io={
    snapshot(ids) {
      return structuredClone({sessions,
        workers:workers.filter(w=>ids.includes(w.id)).map(w=>({...w,
          acceptance:JSON.stringify(w.acceptance),acceptance_results:JSON.stringify(w.acceptance_results)})),
        events:events.filter(e=>ids.includes(e.task_id)).map(e=>({...e,payload:JSON.stringify(e.payload)}))});
    },
    absent:()=>false,
    lookupBaseActivity:()=>[],
    git(project,args) {
      const info=projects.get(project);
      const ok=stdout=>({status:0,stdout});
      if (args[0]==="branch") return ok(info.branch);
      if (args[0]==="rev-parse") return ok(args[1]==="HEAD" ? info.head :
        args[1]==="--absolute-git-dir" ? info.dir : project);
      if (args[0]==="merge-base") return ok("");
      if (args[0]==="ls-files" || args[0]==="--literal-pathspecs") return ok("");
      throw Error("unexpected_git");
    },
    cli(tool,args) {
      if (tool==="preflight_worker") {
        calls.push("probe:"+args.title);
        const id="fresh-"+args.title;
        proof(id,args,io.blockProbe);
        return {id};
      }
      if (tool==="create_worker") {
        calls.push(args.id);
        const w=issued(args.id,args.cwd);
        return {id:w.id,run_count:1,base_commit:w.base_commit};
      }
      if (tool!=="get_worker") { calls.push(tool); throw Error("unexpected_tool"); }
      if (args.include[1]==="preflight") return probes.get(args.task_id);
      const w=workers.find(row=>row.id===args.task_id);
      const {id,project_root,session_id,base_commit,status,run_count}=w;
      return {task_id:id,status:{id,project_root,session_id,base_commit,status,run_count},
        result:{task_id:id,status,exit_code:w.exit_code,acceptance:{...w.acceptance_results,configured:true,commands:w.acceptance},
          landed:w.landed_at ? {at:w.landed_at,head:w.landed_head,branch:w.landed_branch} : undefined}};
    },
    start(path,ticket) {
      assert.equal(path,file);
      starts.push(ticket);
      start("--handoff",ticket);
    }
  };
  function save() { write(file,queue); write(file+".wake.json",auth); }
  function start(...args) {
    const controller=new AbortController();
    signals.push(controller);
    const promise=queueOwner(["--queue",file,...args],{...io,signal:controller.signal});
    runs.push(promise);
    return promise;
  }
  function direct(extra={}) {
    const controller=new AbortController();
    signals.push(controller);
    const promise=runQueue(file,{autoPromote:true,land:false,independentFlow:true,signal:controller.signal,
      snapshot:io.snapshot,admissionGit:io.git,lookupBaseActivity:io.lookupBaseActivity,
      readAdmissionWorker:args=>io.cli("get_worker",args),
      startAdmissionProbe:async plan=>io.cli("preflight_worker",plan).id,
      async executeTask(path,{snapshotBrief:brief,onPhase,slot}) {
        const id=brief.id;
        const w=io.cli("create_worker",brief);
        onPhase("coding",{worker_id:w.id,base_commit:w.base_commit});
        const gate=Promise.withResolvers();
        gates.set(id,gate);
        await gate.promise;
        park(id);
        onPhase("acceptance");
        slot.park({status:"completed",run_count:1,acceptance:worker(id).acceptance_results},1);
        if (gate.parked) await gate.parked.promise;
        complete(id);
        const {acceptance}=io.cli("get_worker",{task_id:w.id,include:["status","result"]}).result;
        return {ok:true,workerId:w.id,run:1,acceptance};
      },...extra});
    runs.push(promise);
    return promise;
  }
  async function stop() {
    for (const controller of signals) controller.abort();
    for (const gate of gates.values()) {
      gate.resolve();
      gate.parked?.resolve();
    }
    await Promise.all(runs);
  }
  const notify=id=>notifyLanding("worker-"+id,root,io);
  const pulse=()=>write(join(file+".approvals","changed"),randomUUID());
  const database=join(root,"temporary.sqlite");
  let db;
  t.after(async ()=>{
    try { await stop(); }
    finally {
      db?.close();
      for (const watcher of watchers) watcher.close();
      fs.rmSync(root,{recursive:true,force:true});
    }
  });
  if (sqlite) db=new DatabaseSync(database);
  return {root,file,lock,db,database,queue,auth,sessions,workers,events,calls,starts,runs,signals,io,cwd,service,projects,
    approval,docs,project,proof,job,parent,worker,coding,complete,park,event,land,row,state,until,save,start,direct,gates,stop,notify,pulse};
}

for (const width of [8,12]) test("real AUTO at 3/3 fills "+width+", keeps claims across probe and park",timeout,async t=>{
  const f=fixture(t,width);
  const a=f.parent("A");
  a.lane="busy";
  a.read_paths=["shared"];
  f.parent("B");
  f.parent("C");
  write(join(f.cwd,"A.txt"),"input");
  f.job("child",{deps:["A"],probe:true});
  f.job("writer",{owned:"shared/sub",probe:true});
  f.job("reader",{context:[join(f.cwd,"A.txt")],probe:true});
  f.job("lane",{probe:true}).lane="busy";
  f.job("unsigned",{approved:false});
  f.job("manual").manual_check=true;
  f.job("D");
  f.job("reserve",{probe:true});
  f.job("overlap",{owned:"reserve.txt"});
  const jobs=Array.from({length:width-1},(_,i)=>"job"+(i+1));
  for (const id of jobs) f.job(id);
  f.job("D-reader",{owned:"D.txt"});
  f.io.blockProbe=true;
  f.save();
  f.direct();
  await f.until(()=>f.row(jobs.at(-2)).worker_id && f.state().independent_flow.free===0);
  assert.deepEqual(f.calls,["D","probe:reserve",...jobs.slice(0,-1)]);
  assert.equal(f.state().independent_flow.counts.awaiting,3);
  assert.equal(f.state().deferred_probes[0].state,"probing");
  const gate=f.gates.get("D");
  gate.parked=Promise.withResolvers();
  gate.resolve();
  await f.until(()=>f.row(jobs.at(-1)).worker_id);
  assert.equal(f.row("D").phase,"acceptance");
  assert.equal(f.state().independent_flow.parked,1);
  f.io.blockProbe=false;
  const probe=f.row("reserve");
  const brief=read(probe.brief);
  f.proof("fresh-reserve",brief);
  f.pulse();
  await f.until(()=>f.row("reserve").worker_id);
  assert.deepEqual(f.calls.slice(width),[jobs.at(-1),"reserve"]);
  assert.equal(f.row("reserve").admission.preflight_id,"fresh-reserve");
  assert.equal(f.state().deferred_probes[0].state,"passed");
  assert.equal(f.row("D-reader").worker_id,undefined);
  assert.equal(f.row("overlap").worker_id,undefined);
  assert.equal(f.state().provider_limits.codex,width);
  await f.stop();
  assert.equal(fs.existsSync(f.lock),false);
});

for (const independent of [false,true]) {
  test("6,5,4,3,2 awaiting, independent="+independent,timeout,async t=>{
    const f=fixture(t,1);
    for (let i=1;i<=6;i++) f.parent("D"+i);
    // Rolling and independent owners must both reserve the unlanded paths
    // and dependencies without charging them to unrelated coder slots.
    f.job("overlap",{owned:"D6.txt"});
    f.job("child",{deps:["D5"]});
    f.job("next",{probe:true});
    if (!independent) {
      delete f.auth.primary_session_id;
      delete f.auth.linked_session_id;
      f.auth.independentFlow=false;
      f.queue.independentFlow=true;
    }
    f.save();
    f.start();
    await f.until(()=>f.row("next").worker_id);
    const lock=read(f.lock);
    for (let i=0;i<=4;i++) {
      if (i) {
        f.land("D"+i);
        f.notify("D"+i);
        await f.until(()=>f.row("D"+i).status==="landed");
      }
      assert.deepEqual(read(f.lock),lock);
      if (independent) assert.equal(f.state().independent_flow.counts.awaiting,6-i);
      else assert.equal(f.state().independent_flow,undefined);
      assert.equal(f.state().tasks.filter(row=>row.status==="done").length,6-i);
      assert.equal(f.row("overlap").worker_id,undefined);
      assert.equal(f.row("child").worker_id,undefined);
      assert.equal(f.row("next").worker_id,"worker-next");
      assert.deepEqual(f.calls,["probe:next","next"]);
    }
    await f.stop();
  });
  test("last active reaches 3/3 on one slot, independent="+independent,timeout,async t=>{
    const f=fixture(t,1);
    f.parent("one"); f.parent("two"); f.job("last"); f.job("next");
    if (!independent) {
      delete f.auth.primary_session_id;
      delete f.auth.linked_session_id;
      delete f.auth.independentFlow;
    }
    f.save();
    f.start();
    await f.until(()=>f.row("last").worker_id);
    assert.deepEqual(f.calls,["last"]);
    f.complete("last");
    f.pulse();
    await f.until(()=>f.row("last").status==="done");
    await f.until(()=>f.row("next").worker_id);
    assert.equal(f.state().tasks.filter(row=>row.status==="done").length,3);
    assert.equal(f.state().tasks.filter(row=>row.status==="running").length,1);
    f.land("two");
    f.notify("two");
    await f.until(()=>f.row("two").status==="landed");
    assert.deepEqual(f.calls,["last","next"]);
    assert.equal(f.row("next").worker_id,"worker-next");
    await f.stop();
  });
}

test("named queue cold owner and notifyLanding handoff use the loaded FLOW and dispatcher",timeout,async t=>{
  const f=fixture(t,1);
  for (const id of ["A","B","C"]) f.parent(id);
  f.job("wrong",{path:f.service});
  f.job("D");
  f.job("service-only",{path:f.service});
  f.save();
  const first=f.start();
  await f.until(()=>f.row("D").worker_id);
  await f.stop();
  const {flow}=await first;
  assert.equal(flow.mode,"independent");
  assert.equal(flow.counts.awaiting,3);
  for (const name of ["_as/supervisor-autoreview.mjs","agent-supervisor-mcp/src/app/queue-rework-flow.js"])
    assert.equal(flow.modules[name],digest(new URL("../../"+name.replace(/^agent-supervisor-mcp\//,""),import.meta.url)));
  assert.equal(JSON.stringify(flow).includes(f.root),false);
  assert.equal(fs.existsSync(f.lock),false);
  f.complete("D");
  f.land("D");
  assert.equal(f.notify("D"),1);
  f.notify("D");
  await f.until(()=>f.row("service-only").worker_id);
  assert.equal(f.state().independent_flow.counts.awaiting,3);
  assert.equal(f.notify("D"),0);
  assert.equal((await f.start()).error,"dispatcher_lock_exists");
  assert.deepEqual(f.calls,["D","service-only"]);
  assert.equal(f.starts.length,1);
  await f.stop();
  assert.equal((await f.runs[1]).flow.mode,"independent");
  assert.equal(fs.existsSync(f.lock),false);
  assert.equal(f.notify("D"),0);
  for (const patch of [{enabled:false},{independentFlow:"true"},{primary_session_id:"service"},
    {linked_session_id:"unknown"},{primary_session_id:undefined},{queue:join(f.root,"elsewhere.json")}]) {
    write(f.file+".wake.json",{...f.auth,...patch});
    assert.throws(()=>permission(f.file));
  }
});

test("cold independent D does not query 105 landed ancestors of unprepared reserve",timeout,async t=>{
  const f=fixture(t,1);
  const second=f.project("second","service");
  for (let i=0;i<105;i++) {
    const path=i<88 ? f.cwd : second;
    const id="history"+i;
    Object.assign(f.parent(id,1,path),{status:"landed",phase:"landed",landed_head:head});
    f.land(id);
    const task=f.job("reserve"+i,{path,deps:[id],approved:false});
    Object.assign(task,{status:"deferred",phase:"registered"});
  }
  f.job("D");
  const reads=[];
  const cli=f.io.cli;
  let atCreate;
  f.io.cli=(tool,args)=>{
    if (tool==="get_worker") reads.push(args.task_id);
    if (tool==="create_worker") atCreate=[...reads];
    return cli(tool,args);
  };
  f.save();
  const owner=f.start();
  const early=await Promise.race([f.until(()=>f.row("D").worker_id),owner]);
  assert.equal(early,undefined,JSON.stringify(early));
  assert.deepEqual(f.calls,["D"]);
  assert.equal(f.row("D").worker_id,"worker-D");
  assert.ok(atCreate.length>0 && atCreate.length<=3);
  assert.ok(atCreate.every(id=>id==="probe-D"));
  assert.equal(reads.some(id=>id.startsWith("worker-history")),false);
  t.diagnostic("get_worker before D: "+atCreate.length+", historical: 0");
  await f.stop();
});

test("lazy receipts: dependency and path proofs are fresh at create and a changed ancestor holds only its child",timeout,async t=>{
  const f=fixture(t);
  for (const id of ["base","middle","other-parent","overlap"]) {
    const task=f.parent(id);
    Object.assign(task,{status:"landed",phase:"landed",landed_head:head});
    if (id==="middle") task.depends_on=["base"];
    f.land(id);
  }
  f.job("dependent",{deps:["middle"]});
  f.job("approved",{deps:["other-parent"]});
  f.job("writer",{owned:"overlap.txt"});
  const cli=f.io.cli;
  const final=[];
  f.io.cli=(tool,args)=>{
    const reply=cli(tool,args);
    if (tool==="get_worker" && args.include[1]==="result") {
      const issuing=f.state().tasks.find(t=>t.status==="issuing");
      if (issuing) {
        final.push([issuing.id,args.task_id]);
        if (args.task_id==="worker-base") reply.result.acceptance.run=2;
      }
    }
    return reply;
  };
  f.save();
  const owner=f.start();
  const early=await Promise.race([f.until(()=>f.row("writer").worker_id),owner]);
  assert.equal(early,undefined,JSON.stringify(early));
  assert.deepEqual(f.calls,["approved","writer"]);
  assert.equal(f.row("dependent").worker_id,undefined);
  assert.equal(f.row("dependent").error,"portfolio_changed");
  assert.equal(f.row("dependent").result.notStarted,true);
  assert.deepEqual(final,[["dependent","worker-middle"],["dependent","worker-base"],
    ["approved","worker-other-parent"],["writer","worker-overlap"]]);
  await f.stop();
});

test("W survives restart once; live host parks, verdict retains files, land releases",timeout,async t=>{
  const f=fixture(t);
  const w=f.parent("W");
  Object.assign(w,{status:"running",phase:"coding",lane:"W",read_paths:["shared"]});
  delete w.result;
  f.coding("W",1);
  f.job("writer",{owned:"shared/child"}); f.job("child",{deps:["W"]});
  f.job("lane").lane="W";
  f.job("overlap",{owned:"W.txt"});
  for (let i=1;i<=8;i++) f.job("ready"+i);
  f.save();
  f.start();
  await f.until(()=>f.row("ready7").worker_id && f.state().independent_flow.free===0);
  assert.deepEqual(f.calls,Array.from({length:7},(_,i)=>"ready"+(i+1)));
  await f.stop();
  f.start();
  await f.until(()=>fs.existsSync(f.lock));
  f.park("W");
  f.pulse();
  await f.until(()=>f.row("ready8").worker_id);
  assert.equal(f.state().independent_flow.parked,1);
  f.complete("ready1");
  f.complete("W");
  f.pulse();
  await f.until(()=>f.row("W").status==="done" && f.state().independent_flow.counts.awaiting===2);
  assert.equal(f.calls.length,8);
  f.land("W");
  f.notify("W");
  await f.until(()=>f.row("writer").worker_id);
  assert.equal(f.row("W").status,"landed");
  assert.equal(f.calls.length,9);
  assert.equal(f.calls.includes("W"),false);
  await f.stop();
});

test("old owner drains DEVICE-CARDS before WAKE r4 and 068-A r2 share six spare seats",timeout,async t=>{
  const f=fixture(t);
  f.parent("WAKE",3);
  f.parent("068-A");
  f.job("DEVICE-CARDS");
  f.job("conflict",{owned:"WAKE.txt"});
  for (let i=0;i<7;i++) f.job("fresh"+i,{approved:false});
  f.save();
  const first=f.direct();
  await f.until(()=>f.row("DEVICE-CARDS").worker_id);
  f.signals[0].abort();
  assert.equal((await f.start()).error,"dispatcher_lock_exists");
  f.gates.get("DEVICE-CARDS").resolve();
  await first;
  assert.equal(fs.existsSync(f.lock),false);
  f.coding("WAKE",4);
  f.coding("068-A",2);
  for (let i=0;i<7;i++) write(f.approval("fresh"+i),f.docs.get("fresh"+i));
  f.start();
  await f.until(()=>f.row("fresh5").worker_id && f.state().independent_flow.free===0);
  assert.equal(f.calls.length,7);
  assert.equal(f.row("WAKE").run,4);
  assert.equal(f.row("068-A").run,2);
  f.park("WAKE");
  f.pulse();
  await f.until(()=>f.row("fresh6").worker_id);
  assert.equal(f.calls.length,8);
  assert.equal(f.row("conflict").worker_id,undefined);
  await f.stop();
});

function link(f,id,seq,after) {
  const parent=f.parent(id);
  const record=f.event(id,seq);
  const name=id+"-CONTRACT";
  const path=f.project(name,"service",name);
  const checkout=f.projects.get(path);
  Object.assign(checkout,{branch:"repair-"+id,head:checkpoint});
  const child=f.job(name,{path,owned:"repairs/"+id});
  child.followup_of=parent.worker_id;
  const doc=f.docs.get(name);
  Object.assign(doc,{session_id:"service",policy_revision:0,execution_checkpoint:checkpoint,followup_of:parent.worker_id,
    parent_run:1,rework_seq:seq,integration_depends_on:after,inputs:[],read_paths:[]});
  write(f.approval(name),doc);
  return {child,doc,record,checkout};
}

function signSetup(f,{child,doc},links,refreshProof=true) {
  const plan=read(child.brief);
  plan.workspace.setup={links};
  const owned=[...child.owned_paths,child.id+"-view.js",child.id+"-spec.js"];
  const reads=["one","two","three","four"].map(name=>"shared/"+child.id+"-"+name);
  const additional=["alpha","beta","gamma"].map(name=>"inputs/"+child.id+"-"+name);
  for (const name of ["repairs","shared","inputs"]) fs.mkdirSync(join(child.cwd,name));
  for (const path of [...owned,...reads,...additional]) write(join(child.cwd,path),{path});
  plan.owned_paths=owned;
  plan.context.files=[...owned,...reads].map(path=>({path:join(child.cwd,path)}));
  child.owned_paths=[...owned];
  child.read_paths=[...reads,...additional];
  doc.owned_paths=[...owned];
  doc.read_paths=[...child.read_paths];
  doc.context_sha256=plan.context.files.map(input=>digest(input.path));
  doc.inputs=additional.map(name=>{
    const path=join(child.cwd,name);
    return {path,sha256:digest(path)};
  });
  write(child.brief,plan);
  doc.brief_sha256=digest(child.brief);
  write(f.approval(child.id),doc);
  if (!refreshProof) delete plan.workspace.setup;
  f.proof(doc.preflight_id,plan);
}

test("closed CONTRACT links; 042 r1 → coding r2 → testing → review → landing, no replay",timeout,async t=>{
  const f=fixture(t);
  f.parent("012-A");
  const left=link(f,"016-A",39,["012-A"]);
  const source=join(f.cwd,"frontend","node_modules");
  fs.mkdirSync(source,{recursive:true});
  signSetup(f,left,[{path:"frontend/node_modules",source}]);
  link(f,"DEP-RUNTIME",80,[]);
  f.event("DEP-RUNTIME",81,"lead.note");
  const original=f.parent("042");
  f.event("042",102);
  f.coding("042",2);
  f.job("E",{deps:["042"]});
  f.job("writer",{owned:"repairs/016-A"});
  f.job("writer2",{owned:"repairs/DEP-RUNTIME"});
  f.job("other");
  f.save();
  f.start();
  await f.until(()=>f.row("other").worker_id);
  const flow=()=>f.state().independent_flow;
  assert.deepEqual(flow().returned.map(r=>[r.id,r.reason]),[["016-A","signed_followup"],["DEP-RUNTIME","signed_followup"]]);
  assert.equal(f.row("042").history.length,1);
  assert.deepEqual(f.row("042").history[0].result,original.result);
  f.park("042"); f.pulse();
  await f.until(()=>flow().testing.some(r=>r.id==="042" && r.run===2));
  f.complete("042");
  f.event("042",163,"supervisor.acceptance");
  f.pulse();
  await f.until(()=>flow().awaiting.some(r=>r.id==="042" && r.run===2));
  f.event("042",164,"lead.review_ok");
  f.pulse();
  await f.until(()=>flow().integrating.some(r=>r.id==="042"));
  assert.deepEqual(f.calls,["other"]);
  assert.equal(f.row("042").history.length,1);
  f.land("042",165); f.notify("042");
  await f.until(()=>f.row("E").worker_id);
  assert.equal(f.row("042").result.run,2);
  assert.equal(f.row("042").event_id,f.events.at(-1).id);
  assert.equal(f.row("016-A").status,"done");
  assert.deepEqual(f.row(left.child.id),left.child);
  assert.equal(JSON.stringify(flow()).includes("private"),false);
  await f.stop();

  const saved=f.state();
  const completed=f.parent(left.child.id,1,left.child.cwd);
  f.worker(left.child.id).followup_of=left.child.followup_of;
  Object.assign(saved.tasks.find(t=>t.id===left.child.id),completed,
    {owned_paths:left.child.owned_paths,read_paths:left.child.read_paths});
  left.checkout.head=merged;
  f.land(left.child.id);
  f.land("016-A");
  write(f.file,saved);
  f.start();
  await f.until(()=>fs.existsSync(f.lock) && flow().counts.returned===2 && flow().reservations>0);
  assert.equal(f.row("writer").worker_id,undefined);
  f.land("012-A"); f.notify("012-A");
  await f.until(()=>f.row("writer").worker_id);
  assert.equal(f.row(left.child.id).landed_branch,left.checkout.branch);
  assert.equal(f.row("016-A").landed_branch,"main");
  assert.equal(f.row("writer2").worker_id,undefined);
  assert.deepEqual(f.calls,["other","E","writer"]);
  await f.stop();
});

test("correction setup requires the signed parent directory, sole destination and matching preflight",timeout,async t=>{
  const f=fixture(t);
  const source=join(f.cwd,"frontend","node_modules");
  const foreign=join(f.service,"frontend","node_modules");
  for (const path of [source,foreign]) fs.mkdirSync(path,{recursive:true});
  const valid={path:"frontend/node_modules",source};
  const signed=link(f,"signed",19,[]);
  signSetup(f,signed,[valid]);
  assert.equal(signed.doc.context_sha256.length,7);
  assert.equal(signed.doc.inputs.length,3);
  assert.equal(signed.child.read_paths.length,7);
  f.job("read-writer",{owned:signed.child.read_paths[0],probe:true});
  f.job("input-writer",{owned:signed.child.read_paths.at(-1),probe:true});
  f.job("setup-writer",{owned:"frontend/node_modules/package.js",probe:true});
  for (const [id,links] of [
    ["foreign",[{...valid,source:foreign}]],
    ["wrong-path",[{...valid,path:"backend/node_modules"}]],
    ["extra",[valid,{...valid,path:"second"}]],
    ["stale-probe",[valid]]
  ]) {
    const data=link(f,id,19,[]);
    signSetup(f,data,links,id!=="stale-probe");
    f.job("writer-"+id,{owned:"repairs/"+id,probe:true});
  }
  f.job("independent");
  f.save();
  f.start();
  await f.until(()=>f.row("independent").worker_id);
  const flow=f.state().independent_flow;
  assert.deepEqual(flow.returned.map(r=>r.reason),["signed_followup",...Array(4).fill("rework_requested")]);
  assert.equal(flow.held.filter(r=>r.reason==="unverified_followup").length,4);
  assert.deepEqual(f.calls,["independent"]);
  await f.stop();
});

test("CONTRACT closure binds owned context bytes and all seven read-only inputs",timeout,async t=>{
  const f=fixture(t);
  const source=join(f.cwd,"frontend","node_modules");
  fs.mkdirSync(source,{recursive:true});
  const cases=[
    ({child})=>write(join(child.cwd,child.owned_paths[1]),"changed"),
    ({child})=>write(join(child.cwd,child.read_paths[2]),"changed"),
    ({doc})=>write(doc.inputs[2].path,"changed"),
    ({doc})=>{ doc.inputs[0].sha256="0".repeat(64); },
    ({doc})=>{ doc.inputs.pop(); },
    ({doc})=>{ doc.inputs[1].path=doc.inputs[0].path; },
    ({child,doc})=>{ child.read_paths.pop(); doc.read_paths.pop(); },
    ({child,doc})=>{ child.read_paths[1]=doc.read_paths[1]=child.owned_paths[0]; },
    ({child,doc})=>{ child.read_paths[2]=doc.read_paths[2]="other.txt"; },
    ({child,doc})=>{ child.read_paths.push(child.read_paths[0]); doc.read_paths.push(doc.read_paths[0]); },
    ({doc})=>{ doc.brief_sha256="0".repeat(64); },
    ({child})=>{ f.auth.bindings.find(b=>b.cwd===child.cwd).task_ids=["not-authorized"]; }
  ];
  for (const [index,change] of cases.entries()) {
    const data=link(f,"case"+index,39,[]);
    signSetup(f,data,[{path:"frontend/node_modules",source}]);
    change(data);
    write(f.approval(data.child.id),data.doc);
    f.job("writer"+index,{owned:data.child.owned_paths[0],probe:true});
  }
  // The substituted read in case8 still reserves other.txt on the parent.
  f.job("substituted-writer",{owned:"other.txt",probe:true});
  f.job("other",{owned:"isolated/other.txt"});
  f.save();
  const owner=f.start();
  const early=await Promise.race([f.until(()=>f.row("other").worker_id),owner]);
  assert.equal(early,undefined,JSON.stringify(early));
  const flow=f.state().independent_flow;
  assert.deepEqual(f.state().recovery_holds,cases.map((_,i)=>({id:"case"+i+"-CONTRACT",reason:"unverified_followup"})));
  assert.equal(flow.held.filter(r=>r.reason==="unverified_followup").length,cases.length);
  assert.deepEqual(flow.returned.map(r=>r.reason),Array(cases.length).fill("rework_requested"));
  assert.deepEqual(f.calls,["other"]);
  await f.stop();
});

test("wrong approval, event, checkpoint and hidden dependency never authorize AUTO",timeout,async t=>{
  const f=fixture(t);
  for (const [index,modify] of [
    ({record})=>{ record.actor="worker"; },
    ({record})=>{ delete record.payload.run; },
    ({doc})=>{ doc.rework_seq++; },
    ({doc})=>{ doc.parent_run=2; },
    ({doc})=>{ doc.session_id="primary"; },
    ({doc})=>{ doc.execution_checkpoint=head; },
    ({doc})=>{ doc.brief_sha256="0".repeat(64); },
    ({doc})=>{ delete doc.integration_depends_on; },
    ({child})=>{ child.base_ref=head; },
    ({doc})=>{ doc.integration_depends_on=["missing"]; },
    ({doc})=>{ doc.integration_depends_on=[doc.id]; }
  ].entries()) {
    const id="parent"+index;
    const data=link(f,id,10,[]);
    modify(data);
    write(f.approval(data.child.id),data.doc);
    f.job("blocked"+index,{owned:"repairs/"+id,probe:true});
  }
  f.job("independent");
  f.save();
  f.start();
  await f.until(()=>f.row("independent").worker_id);
  assert.deepEqual(f.calls,["independent"]);
  assert.equal(f.state().independent_flow.returned.filter(row=>row.reason==="signed_followup").length,2);
  await f.stop();
});

function portfolioSchema(db) {
  db.exec("CREATE TABLE sessions(id,approval_state,policy_revision);"+
    "CREATE TABLE tasks(id,worker,project_root,session_id,session_policy_revision,status,phase,run_count,base_commit,"+
    "exit_code,attention_reason,acceptance,acceptance_results,landed_at,landed_head,landed_branch,followup_of);"+
    "CREATE TABLE run_claims(task_id,token,owner_pid);"+
    "CREATE TABLE task_events(id,seq,task_id,run_id,actor,event_type,payload);");
}

test("SQLite portfolio selects real claims without run_id or historical slots; missed r2",timeout,async t=>{
  const f=fixture(t,2,true);
  const {database,db}=f;
  f.parent("old");
  f.event("old",102);
  f.complete("old",2);
  f.event("old",164,"lead.review_ok");
  f.job("D",{path:f.cwd});
  f.job("other");
  portfolioSchema(db);
  for (const s of f.sessions) db.prepare("INSERT INTO sessions VALUES(?,?,?)").run(s.id,s.approval_state,0);
  const insert=w=>db.prepare("INSERT INTO tasks VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,NULL,NULL)")
    .run(w.id,w.worker,w.project_root,w.session_id,0,w.status,w.phase,w.run_count,w.base_commit,w.exit_code,
      null,JSON.stringify(w.acceptance),JSON.stringify(w.acceptance_results));
  for (const e of f.events) db.prepare("INSERT INTO task_events VALUES(?,?,?,?,?,?,?)")
    .run(e.id,e.seq,e.task_id,e.run_id,e.actor,e.event_type,JSON.stringify(e.payload));
  insert(f.worker("old"));
  const outside={...f.worker("old"),project_root:f.service,session_id:"service"};
  insert({...outside,id:"outside"});
  insert({...outside,id:"historical"});
  db.exec("INSERT INTO run_claims VALUES('outside','hidden-token',1234)");
  f.io.snapshot=(ids,sessions,roots)=>snapshot(ids,sessions,roots,database);
  const cli=f.io.cli;
  f.io.cli=(tool,args)=>{
    const reply=cli(tool,args);
    if (tool==="create_worker") {
      const w=f.worker(args.id);
      insert(w);
      db.prepare("INSERT INTO run_claims VALUES(?,?,?)").run(w.id,"hidden-token",process.pid);
    }
    return reply;
  };
  f.save();
  f.start();
  await f.until(()=>f.row("D").worker_id && f.state().independent_flow.free===0);
  assert.deepEqual(f.calls,["D"]);
  assert.deepEqual(f.state().recovery_holds,undefined);
  assert.deepEqual(f.state().independent_flow.coding.map(r=>r.worker_id),["worker-D"]);
  assert.deepEqual(f.state().independent_flow.held.filter(r=>r.reason==="unmatched_worker")
    .map(r=>r.worker_id),["outside"]);
  assert.equal(f.row("old").result.run,2);
  assert.equal(f.row("old").history[0].run,1);
  assert.equal(f.state().independent_flow.integrating[0].run,2);
  assert.equal(JSON.stringify(f.state()).includes("hidden-token"),false);
  db.exec("DELETE FROM run_claims WHERE task_id='worker-D'");
  f.pulse();
  await f.until(()=>f.state().recovery_holds?.some(h=>h.id==="D" && h.reason==="attempt_unverified"));
  assert.equal(f.state().independent_flow.free,0);
  assert.deepEqual(f.calls,["D"]);
  db.prepare("INSERT INTO run_claims VALUES(?,?,?)").run("worker-D","hidden-token",process.pid);
  f.pulse();
  await f.until(()=>f.state().recovery_holds?.length===0);
  assert.equal(f.state().independent_flow.free,0);
  assert.deepEqual(f.calls,["D"]);
  db.exec("DELETE FROM run_claims WHERE task_id='outside'");
  f.pulse();
  await f.until(()=>f.state().independent_flow.counts.coding===2);
  assert.deepEqual(f.calls,["D","other"]);
  assert.equal(f.row("other").worker_id,"worker-other");
  assert.equal(f.state().independent_flow.free,0);
  assert.equal(f.row("old").history.length,1);
  await f.stop();
});

function sharedQueue(t) {
  const f=fixture(t,8,true);
  const {db}=f;
  delete f.auth.linked_session_id;
  f.auth.bindings=f.auth.bindings.filter(b=>b.session_id==="primary");
  portfolioSchema(db);
  db.exec("INSERT INTO sessions VALUES('primary','approved',0),('outside','approved',0)");
  const insert=db.prepare("INSERT INTO tasks(id,worker,project_root,session_id,session_policy_revision,status,phase,"+
    "run_count,base_commit,exit_code,attention_reason,acceptance,acceptance_results,landed_at,landed_head,landed_branch,"+
    "followup_of) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
  const claim=db.prepare("INSERT INTO run_claims VALUES(?, 'private-token', ?)");
  const record=db.prepare("INSERT INTO task_events VALUES(?,?,?,?,?,?,?)");
  const reads=[];
  const cli=f.io.cli;
  f.io.cli=(tool,args)=>{
    if (tool==="get_worker") reads.push(args.task_id);
    const reply=cli(tool,args);
    if (tool==="create_worker") {
      const w=f.worker(args.id);
      insert.run(w.id,w.worker,w.project_root,w.session_id,0,w.status,w.phase,w.run_count,w.base_commit,null,
        null,JSON.stringify(w.acceptance),null,null,null,null,null);
      claim.run(w.id,process.pid);
    }
    return reply;
  };
  f.io.snapshot=(ids,sessions,roots)=>snapshot(ids,sessions,roots,f.database);
  function outside(index,run,{parent,manual=false,running=false}={}) {
    const id="old"+index,worker="outside-"+index;
    const cwd=join(f.cwd,id);
    fs.mkdirSync(cwd);
    const branch="archive-"+index;
    const at="2026-10-15T00:00:00Z";
    const command="verify "+id;
    const check={run,status:manual ? "failed" : "passed",passed:!manual,
      checks:[{command,exit_code:manual ? 1 : 0}]};
    const task={id,cwd,worker_id:worker,runner:"codex",owned_paths:["source"],read_paths:["shared"],
      status:"landed",phase:"landed",landed_head:merged,result:{workerId:worker,run:1}};
    if (run===1) {
      task.run=run;
      task.result.acceptance=check;
    }
    if (parent) task.followup_of=parent.worker_id;
    if (running) {
      Object.assign(task,{status:"running",phase:"coding",run:1,base_commit:head});
      delete task.result;
      delete task.landed_head;
    }
    f.queue.tasks.push(task);
    const payload={type:"supervisor.landed",source:"git_land",head:merged,branch,target:cwd,landed_at:at};
    const runId="run-"+worker+"-"+run;
    if (manual) {
      payload.source="manual_integration";
      payload.manual_integration={head:merged,base:head,worker:checkpoint,run,acceptance:"failed",evidence:"rechecked"};
      payload.already_landed=[checkpoint];
      record.run(100+index,1,worker,runId,"lead","lead.rework",JSON.stringify({type:"lead.rework",run,text:"fix"}));
    }
    insert.run(worker,"codex",cwd,"outside",0,running ? "running" : "completed",running ? "coding" : null,
      run,head,running ? null : 0,null,JSON.stringify([command]),running ? null : JSON.stringify(check),
      running ? null : at,running ? null : merged,running ? null : branch,parent?.worker_id ?? null);
    if (running) claim.run(worker,1234);
    else record.run(200+index,2,worker,runId,"supervisor","supervisor.landed",JSON.stringify(payload));
    return task;
  }
  return {...f,outside,claim,reads};
}

function livePortfolio(t) {
  const f=sharedQueue(t);
  const {db,root}=f;
  db.exec(`ALTER TABLE tasks ADD worktree_path;
    ALTER TABLE tasks ADD pid;
    ALTER TABLE tasks ADD run_host_pid;
    ALTER TABLE tasks ADD started_at;
    CREATE TABLE runs(id,task_id,attempt,worktree_path,branch,base_sha,run_status,started_at,finished_at);`);
  const empty=join(root,"empty");
  fs.mkdirSync(empty);
  const config=join(root,"gitconfig");
  fs.writeFileSync(config,"");
  const alive=new Set([process.pid]);
  f.io.absent=pid=>!alive.has(pid);
  // The integration boundary uses a second SQL observation for a claimless host.
  f.io.lookupBaseActivity=(cwd,portfolio)=>portfolio ? db.prepare(
    "SELECT t.*,(SELECT count(*) FROM run_claims c WHERE c.task_id=t.id) claim_count FROM tasks t WHERE project_root=?"
  ).all(cwd) : [];
  const cli=f.io.cli;
  f.io.cli=(tool,args)=>{
    const reply=cli(tool,args);
    if (tool==="get_worker" && reply.result) {
      const worker=f.workers.find(w=>w.id===args.task_id);
      if (worker.worktree_path) Object.assign(reply.status,db.prepare("SELECT pid,run_host_pid FROM tasks WHERE id=?").get(worker.id));
      if (worker.worktree_path) Object.assign(reply.result,{run_count:worker.run_count,
        worktree_path:worker.worktree_path,base_commit:worker.base_commit});
    }
    return reply;
  };
  let seq=0;
  function attempt(external,run=1,index=0) {
    const id=external ? "remote" : index ? "local"+index : "local";
    const worker=external ? "outside-live" : "worker-"+id;
    const cwd=external ? join(f.cwd,"archive") : f.cwd;
    if (external) fs.mkdirSync(cwd);
    function git(...args) {
      const {PATH,SystemRoot,TEMP,TMP}=process.env;
      const result=spawnSync("git",["-c","core.hooksPath="+empty,"-c","user.name=fixture",
        "-c","user.email=fixture@example.invalid",...args],{cwd,windowsHide:true,shell:false,encoding:"utf8",input:"",
        env:{PATH,SystemRoot,TEMP,TMP,HOME:root,GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:config,
          GIT_CEILING_DIRECTORIES:root}});
      assert.equal(result.status,0,result.error?.message || result.stderr);
      return result.stdout.trim();
    }
    let first,base;
    if (index) first=base=git("rev-parse","HEAD");
    else {
      git("init","-q","-b","main","--template="+empty);
      const tree=git("mktree");
      first=git("commit-tree",tree,"-m","base");
      base=run===1 ? first : git("commit-tree",tree,"-p",first,"-m","next");
      git("update-ref","refs/heads/main",base);
    }
    const path=join(root,"checkout-"+id);
    const branch="worker/"+worker;
    git("worktree","add","-q","-b",branch,path,base);
    const pid=external ? 3101 : 3201+index*2,host=pid+1;
    alive.add(pid);
    alive.add(host);
    const commands=["verify "+id];
    const task=external ? {id,cwd,worker_id:worker,run:1,base_commit:base,runner:"codex",model,
      brief:join(cwd,id+".json"),depends_on:[],acceptance:{commands}} : f.parent(id);
    if (external) f.queue.tasks.push(task);
    const started_at="2026-10-14T01:01:02Z";
    Object.assign(task,{base_commit:first,owned_paths:["src/"+id],read_paths:["types/"+id],
      lane:id,resources:["device-"+id]});
    if (run===1) {
      Object.assign(task,{status:"running",phase:"coding",started_at,updated_at:started_at});
      delete task.result;
    }
    const local=f.worker(id);
    if (local) {
      f.projects.get(cwd).head=base;
      f.coding(id,run);
      Object.assign(local,{base_commit:base,claimed:0,pid,run_host_pid:host,worktree_path:path});
    }
    db.prepare("INSERT INTO tasks VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(worker,"codex",cwd,external ? "outside" : "primary",0,"running","working",run,base,null,null,
        JSON.stringify(commands),null,null,null,null,null,path,pid,host,started_at);
    const runId="run-"+worker+"-"+run;
    const insert=db.prepare("INSERT INTO runs VALUES(?,?,?,?,?,?,?,?,?)");
    if (run===2) insert.run("run-"+worker+"-1",worker,1,path,branch,first,"completed",
      "2026-10-12T01:00:00Z","2026-10-13T01:00:00Z");
    insert.run(runId,worker,run,path,branch,base,"running","2026-10-14T01:01:03Z",null);
    function event(actor,type,payload,attempt=runId) {
      ++seq;
      db.prepare("INSERT INTO task_events VALUES(?,?,?,?,?,?,?)")
        .run(seq,seq,worker,attempt,actor,type,JSON.stringify(payload));
    }
    if (run===2) event("codex","message","previous","run-"+worker+"-1");
    event("codex","message","private current message");
    function result(check,exit) {
      if (local) Object.assign(local,{status:"completed",phase:null,exit_code:exit,acceptance_results:check});
      db.prepare("UPDATE tasks SET status='completed',phase=NULL,exit_code=?,acceptance_results=? WHERE id=?")
        .run(exit,JSON.stringify(check),worker);
    }
    function park() {
      alive.delete(pid);
      result({status:"running",run,supervisor_pid:host,passed:null,started_at:"2026-10-14T01:02:00Z"},null);
    }
    function receipt() { event("supervisor","supervisor.acceptance",{type:"supervisor.acceptance",run}); }
    function finish(passed=true) {
      alive.delete(pid);
      alive.delete(host);
      result({run,status:passed ? "passed" : "failed",passed,
        checks:[{command:commands[0],exit_code:passed ? 0 : 1}]},0);
    }
    function close() {
      db.prepare("UPDATE runs SET run_status='completed',finished_at=? WHERE id=?")
        .run("2026-10-14T01:03:00Z",runId);
    }
    function land() {
      const at="2026-10-15T01:00:00Z";
      db.prepare("UPDATE tasks SET landed_at=?,landed_head=?,landed_branch='main' WHERE id=?").run(at,merged,worker);
      event("supervisor","supervisor.landed",{type:"supervisor.landed",source:"git_land",head:merged,
        branch:"main",target:cwd,landed_at:at,run});
    }
    return {task,worker,pid,host,path,park,receipt,finish,close,land,event};
  }
  const snapshot=f.io.snapshot;
  let next;
  f.io.snapshot=(ids,sessions,roots)=>{
    const data=snapshot(ids,sessions,roots);
    if (roots.length && next) {
      next.resolve(data);
      next=undefined;
    }
    return data;
  };
  function refreshed() {
    next=Promise.withResolvers();
    return next.promise;
  }
  return {...f,alive,attempt,refreshed};
}

for (const [primary,outside] of [[0,true],[1,false],[2,false],[2,true]]) {
  test("SQLite claimless primary r"+primary+", outside="+outside+": capacity and restart",timeout,async t=>{
    const f=livePortfolio(t);
    const local=primary && f.attempt(false,primary);
    const remote=outside && f.attempt(true);
    const count=8-Number(!!primary)-Number(outside);
    for (const {task} of [local,remote].filter(Boolean)) {
      const prefix=task===remote.task ? "archive/" : "";
      const id=task.id;
      const path=prefix+task.owned_paths[0];
      f.job("same-"+id,{owned:path});
      f.job("parent-"+id,{owned:prefix+"src"});
      f.job("child-"+id,{owned:path+"/nested"});
      f.job("writer-"+id,{owned:prefix+task.read_paths[0]+"/type"});
      f.job("lane-"+id).lane=id;
      f.job("device-"+id).resources=task.resources;
      fs.mkdirSync(join(task.cwd,"src"));
      write(join(task.cwd,task.owned_paths[0]),"input");
      f.job("reader-"+id,{context:[join(task.cwd,task.owned_paths[0])]});
    }
    const ready=Array.from({length:9},(_,i)=>"ready"+i);
    for (const id of ready) f.job(id);
    f.save();
    assert.equal(f.db.prepare("SELECT count(*) n FROM run_claims").get().n,0);
    const owner=f.start();
    const early=await Promise.race([owner,f.until(()=>f.state().independent_flow?.free===0)]);
    assert.equal(early,undefined,JSON.stringify(early));
    assert.deepEqual(f.state().recovery_holds,undefined);
    assert.deepEqual(f.calls,ready.slice(0,count));
    assert.equal(new Set(f.calls.map(id=>f.row(id).worker_id)).size,count);
    assert.equal(f.row(ready[count]).worker_id,undefined);
    assert.equal(f.state().independent_flow.counts.coding,8-Number(outside));
    if (outside) {
      assert.deepEqual(f.row("remote"),remote.task);
      assert.equal(f.reads.includes(remote.worker),false);
    }
    if (primary===2) {
      assert.deepEqual(f.row("local").history[0].result,local.task.result);
      assert.notEqual(f.row("local").base_commit,local.task.base_commit);
      assert.equal(f.row("local").run,2);
    }
    await f.stop();
    const refreshed=f.refreshed();
    f.start();
    const data=await refreshed;
    assert.equal(JSON.stringify(data).includes("private"),false);
    assert.equal(f.state().independent_flow.free,0);
    assert.deepEqual(f.calls,ready.slice(0,count));
    assert.equal(f.state().recovery_holds,undefined);
    if (primary===2) assert.equal(f.row("local").history.length,1);
    await f.stop();
  });
}

test("same owner: r2 coding -> live detached host -> final receipt -> return, SQLite alone",timeout,async t=>{
  const f=livePortfolio(t);
  const run=f.attempt(false,2);
  f.queue.provider_limits.codex=1;
  f.job("same",{owned:"src/local"});
  f.job("next");
  f.save();
  f.start();
  await f.until(()=>f.state().independent_flow?.coding.some(row=>row.id==="local" && row.run===2));
  const lock=read(f.lock);
  assert.deepEqual(f.calls,[]);
  run.park();
  await f.until(()=>f.row("next").worker_id);
  assert.equal(f.state().independent_flow.parked,1);
  assert.equal(f.row("local").phase,"acceptance");
  run.receipt();
  const data=await f.refreshed();
  assert.equal(data.workers.find(w=>w.id===run.worker).acceptance_event.actor,"supervisor");
  assert.equal(f.row("local").status,"running");
  run.finish();
  await f.until(()=>f.state().recovery_holds?.some(h=>h.id==="local"));
  assert.equal(f.row("local").result,undefined);
  run.close();
  run.event("lead","lead.rework",{type:"lead.rework",run:2,text:"return"});
  await f.until(()=>f.state().independent_flow.returned.some(r=>r.run===2));
  assert.equal(f.row("local").result.acceptance.status,"passed");
  assert.equal(f.row("local").history.length,1);
  assert.equal(f.state().independent_flow.parked,0);
  assert.deepEqual(f.state().recovery_holds,[]);
  assert.deepEqual(f.calls,["next"]);
  assert.deepEqual(read(f.lock),lock);
  await f.stop();
});

test("outside only: poll SQL through detached checks and a premature event until verified delivery",timeout,async t=>{
  const f=livePortfolio(t);
  const run=f.attempt(true);
  f.job("overlap",{owned:"archive/src/remote"});
  f.job("dependent",{deps:["remote"]});
  f.save();
  const flow=()=>f.state().independent_flow;
  f.start();
  await f.until(()=>flow()?.held.some(r=>r.reason==="external_active"));
  const lock=read(f.lock);
  assert.equal(flow().free,7);
  run.park();
  await f.until(()=>flow().parked===1);
  assert.equal(flow().free,8);
  assert.deepEqual(f.calls,[]);
  run.receipt();
  const data=await f.refreshed();
  assert.equal(data.workers[0].acceptance_event.actor,"supervisor");
  assert.equal(flow().parked,1);
  run.finish();
  run.close();
  f.alive.add(run.pid);
  await f.until(()=>flow().held.some(r=>r.reason==="external_finished"));
  assert.equal(flow().free,8);
  assert.equal(flow().parked,0);
  assert.equal(flow().reservations,1);
  assert.deepEqual(f.calls,[]);
  run.land();
  await f.until(()=>f.row("overlap").worker_id);
  assert.deepEqual(f.calls,["overlap"]);
  assert.deepEqual(f.row("remote"),run.task);
  assert.equal(f.reads.includes(run.worker),false);
  assert.equal(flow().held.find(r=>r.id==="remote").reason,"external_landed");
  assert.deepEqual(read(f.lock),lock);
  await f.stop();
});

for (const outside of [false,true]) {
  test("failed r1 host frees only the model seat without a pulse, outside="+outside,timeout,async t=>{
    const f=livePortfolio(t);
    const run=f.attempt(outside);
    f.queue.provider_limits.codex=1;
    f.job("overlap",{owned:outside ? "archive/src/remote" : "src/local"});
    f.job("independent");
    f.save();
    f.start();
    await f.until(()=>f.state().independent_flow?.free===0);
    assert.deepEqual(f.calls,[]);
    run.receipt();
    run.finish(false);
    run.close();
    f.claim.run(run.worker,12345);
    await f.until(()=>f.state().recovery_holds?.length);
    assert.deepEqual(f.calls,[]);
    f.db.exec("DELETE FROM run_claims");
    await f.until(()=>f.row("independent").worker_id);
    assert.deepEqual(f.calls,["independent"]);
    if (outside) assert.deepEqual(f.row("remote"),run.task);
    else {
      assert.equal(f.row("local").status,"blocked");
      assert.equal(f.row("local").result.acceptance.status,"failed");
      assert.equal(f.row("local").result.ok,false);
    }
    assert.equal(f.state().independent_flow.reservations,2);
    await f.stop();
  });
}

test("missing host, unavailable PID probes, inconsistent run or checkout never attest a coder",timeout,async t=>{
  const f=livePortfolio(t);
  const run=f.attempt(false);
  f.job("next");
  f.save();
  const absent=f.io.absent;
  const cli=f.io.cli;
  f.db.exec("CREATE TEMP TABLE initial_tasks AS SELECT * FROM tasks; CREATE TEMP TABLE initial_runs AS SELECT * FROM runs");
  for (const [index,change] of [
    ()=>f.db.exec("UPDATE tasks SET run_host_pid=NULL"),
    ()=>f.db.exec("UPDATE tasks SET pid=1234"),
    ()=>f.db.exec("UPDATE tasks SET run_host_pid=1234"),
    ()=>{ f.io.absent=()=>undefined; },
    ()=>{ f.io.absent=()=>{ throw Error("unknown"); }; },
    ()=>f.db.exec("DELETE FROM runs"),
    ()=>f.db.exec("INSERT INTO runs SELECT * FROM runs"),
    ()=>f.db.exec("UPDATE runs SET id='run-worker-local-2'"),
    ()=>f.db.exec("UPDATE runs SET task_id='other'"),
    ()=>f.db.exec("UPDATE runs SET base_sha='invalid'"),
    ()=>f.db.exec("UPDATE runs SET worktree_path='other'"),
    ()=>f.db.exec("UPDATE tasks SET worktree_path=project_root; UPDATE runs SET worktree_path=(SELECT project_root FROM tasks)"),
    ()=>f.db.exec("UPDATE tasks SET session_policy_revision=1"),
    ()=>f.db.exec("UPDATE tasks SET acceptance='{'"),
    ()=>{ f.io.cli=(tool,args)=>{
      const reply=cli(tool,args);
      if (args.task_id===run.worker) reply.result.worktree_path=f.cwd;
      return reply;
    }; }
  ].entries()) {
    change();
    const refreshed=f.refreshed();
    f.start();
    await refreshed;
    assert.equal(f.state().independent_flow.free,0,String(index));
    assert.equal(f.state().recovery_holds[0].id,"local",String(index));
    assert.deepEqual(f.calls,[]);
    await f.stop();
    f.db.exec("DELETE FROM tasks; INSERT INTO tasks SELECT * FROM initial_tasks;"+
      "DELETE FROM runs; INSERT INTO runs SELECT * FROM initial_runs");
    f.io.absent=absent;
    f.io.cli=cli;
  }
});

for (const live of [0,1]) {
  test("SQLite primary alone: 13 foreign receipts, "+live+" outside + "+(8-live)+" starts",timeout,async t=>{
    const f=sharedQueue(t);
    const history=[];
    for (const [i,run] of [2,2,3,2,2,5,4,1,1,1,1,1,1].entries())
      history.push(f.outside(i,run,{parent:i>9 ? history[i-1] : undefined,manual:i>=9 && i<12}));
    Object.assign(history[0],{lane:"archive",resources:["device"]});
    if (live) {
      const busy=f.outside(13,2,{running:true,parent:history[12]});
      busy.resources=["busy"];
      f.job("overlap",{owned:"old13/source",probe:true});
      f.job("projection",{owned:"old12/source",probe:true});
      f.job("resource",{probe:true}).resources=["busy"];
    }
    f.job("dependent",{deps:["old0"],probe:true});
    const denied=f.job("outside-candidate",{probe:true});
    denied.session_id="outside";
    const ready=Array.from({length:9},(_,i)=>"ready"+i);
    const paths=["old0/source","old0/shared","old9/source"];
    for (const [i,id] of ready.entries()) f.job(id,{owned:paths[i]});
    f.queue.tasks.find(t=>t.id==="ready3").lane="archive";
    f.queue.tasks.find(t=>t.id==="ready4").resources=["device"];
    f.save();
    const auth=permission(f.file);
    assert.equal(auth.bindings.length,1);
    assert.equal(auth.linked_session_id,undefined);
    const owner=f.start();
    const early=await Promise.race([owner,f.until(()=>f.state().independent_flow?.counts.coding===8-live)]);
    assert.equal(early,undefined,JSON.stringify(early));
    const flow=f.state().independent_flow;
    assert.equal(flow.free,0);
    assert.equal(flow.held.filter(row=>row.reason==="external_landed").length,13);
    assert.equal(flow.held.filter(row=>row.reason==="external_active").length,live);
    assert.equal(flow.reservations,8+live);
    assert.deepEqual(f.calls,ready.slice(0,8-live));
    assert.equal(new Set(f.calls.map(id=>f.row(id).worker_id)).size,8-live);
    assert.equal(f.row("ready8").worker_id,undefined);
    assert.deepEqual(f.state().tasks.slice(0,13),history);
    assert.equal(f.reads.some(id=>id.startsWith("outside-")),false);
    assert.equal(JSON.stringify(f.state()).includes("private-token"),false);
    await f.stop();
  });
}

test("SQLite outside restart and pulse: r2, claim, host and missing receipts retain their own paths",timeout,async t=>{
  const f=sharedQueue(t);
  const {db}=f;
  const rows=Array.from({length:6},(_,i)=>f.outside(i,2));
  db.exec("UPDATE task_events SET run_id='run-outside-0-1' WHERE task_id='outside-0';"+
    "DELETE FROM task_events WHERE task_id='outside-1';"+
    "UPDATE tasks SET acceptance_results='{\"run\":2,\"status\":\"running\"}' WHERE id='outside-2';"+
    "UPDATE tasks SET session_policy_revision=1 WHERE id='outside-3';"+
    "UPDATE tasks SET status='running',phase='coding',run_count=1,exit_code=NULL,acceptance_results=NULL,"+
    "landed_at=NULL,landed_head=NULL,landed_branch=NULL WHERE id='outside-5';"+
    "DELETE FROM task_events WHERE task_id='outside-5'");
  f.claim.run("outside-4",1234);
  f.claim.run("outside-5",4321);
  for (const row of rows) f.job("write-"+row.id,{owned:row.id+"/shared"});
  f.job("independent");
  f.job("dependent",{deps:["old5"],probe:true});
  f.save();
  f.start();
  await f.until(()=>f.state().independent_flow?.counts.coding===1);
  assert.equal(f.state().independent_flow.free,1);
  assert.equal(f.state().independent_flow.reservations,7);
  assert.deepEqual(f.calls,["independent"]);
  await f.stop();
  const refreshed=Promise.withResolvers();
  const readSnapshot=f.io.snapshot;
  f.io.snapshot=(ids,sessions,roots)=>{
    const data=readSnapshot(ids,sessions,roots);
    if (roots.length) refreshed.resolve();
    return data;
  };
  f.start();
  await refreshed.promise;
  const lock=read(f.lock);
  const at="2026-10-15T00:00:00Z";
  const check={status:"passed",passed:true,run:2,checks:[{command:"verify old5",exit_code:0}]};
  db.prepare("UPDATE tasks SET status='completed',phase=NULL,run_count=2,exit_code=0,acceptance_results=?,"+
    "landed_at=?,landed_head=?,landed_branch='archive-5' WHERE id='outside-5'").run(JSON.stringify(check),at,merged);
  db.prepare("INSERT INTO task_events VALUES(205,2,'outside-5','run-outside-5-2','supervisor','supervisor.landed',?)")
    .run(JSON.stringify({type:"supervisor.landed",source:"git_land",head:merged,branch:"archive-5",
      target:rows[5].cwd,landed_at:at}));
  f.pulse();
  await f.until(()=>f.state().independent_flow.held.some(r=>r.id==="old5" && r.run===2));
  assert.deepEqual(f.calls,["independent"]);
  db.exec("DELETE FROM run_claims WHERE task_id='outside-5'");
  f.pulse();
  await f.until(()=>f.state().independent_flow.counts.coding===2);
  assert.deepEqual(f.calls,["independent","write-old5"]);
  assert.equal(f.state().independent_flow.free,1);
  assert.equal(f.state().independent_flow.reservations,7);
  assert.deepEqual(read(f.lock),lock);
  assert.deepEqual(f.state().tasks.slice(0,6),rows);
  await f.stop();
});

test("SQLite unavailable outside evidence and unknown issuance cannot borrow a historical release",timeout,async t=>{
  const f=sharedQueue(t);
  f.outside(0,2);
  f.queue.tasks.push({id:"unknown",cwd:f.cwd,runner:"codex",status:"issuing",owned_paths:["uncertain"]});
  f.job("next");
  f.save();
  const readSnapshot=f.io.snapshot;
  f.io.snapshot=(ids,sessions,roots)=>{
    if (roots.length) throw Error("snapshot_unavailable");
    return readSnapshot(ids,sessions,roots);
  };
  assert.equal((await f.start()).ok,false);
  assert.deepEqual(f.calls,[]);
  f.io.snapshot=readSnapshot;
  f.start();
  await f.until(()=>f.state().recovery_holds?.some(r=>r.reason==="issuance_unknown"));
  assert.equal(f.state().independent_flow.free,0);
  assert.equal(f.state().independent_flow.held.find(r=>r.id==="old0").reason,"external_landed");
  assert.deepEqual(f.calls,[]);
  await f.stop();
});

test("holdBase drains only its checkout and release rechecks claims",timeout,async t=>{
  const f=fixture(t);
  f.parent("A");
  f.job("next",{approved:false});
  f.job("service-only",{path:f.service,approved:false});
  let busy=true;
  f.io.lookupBaseActivity=()=>busy ? [{id:"outside",claimed:1}] : [];
  f.save();
  f.start();
  await f.until(()=>f.state().independent_flow);
  const lease=await holdBase(f.file,f.cwd);
  assert.equal(lease.phase,"draining");
  for (const id of ["next","service-only"]) write(f.approval(id),f.docs.get(id));
  await f.until(()=>f.row("service-only").worker_id);
  assert.deepEqual(f.calls,["service-only"]);
  await assert.rejects(releaseBase(f.file,f.cwd,lease.lease),/not_quiet/);
  busy=false;
  assert.equal((await releaseBase(f.file,f.cwd,lease.lease)).phase,"released");
  await f.until(()=>f.row("next").worker_id);
  await f.stop();
});

test("unknown create stays held through close, no second attempt",timeout,async t=>{
  const f=fixture(t);
  f.job("A");
  f.job("B");
  const cli=f.io.cli;
  f.io.cli=(tool,args)=>{
    if (tool==="create_worker") { f.calls.push(args.id); throw Error("unknown"); }
    return cli(tool,args);
  };
  f.save();
  f.start();
  await f.until(()=>f.row("A").result?.issuance_unknown);
  assert.deepEqual(f.calls,["A"]);
  assert.equal(f.state().independent_flow.free,0);
  await f.stop();
  const restarted=Promise.withResolvers();
  const snapshot=f.io.snapshot;
  f.io.snapshot=(ids,sessions,roots)=>{
    if (roots.length) restarted.resolve();
    return snapshot(ids,sessions,roots);
  };
  f.start();
  await restarted.promise;
  await f.until(()=>f.state().recovery_holds?.some(h=>h.id==="A") && f.state().independent_flow.free===0);
  assert.deepEqual(f.calls,["A"]);
  assert.equal(f.row("B").admission,undefined);
  await f.stop();
});

function rolling(f) {
  delete f.auth.independentFlow;
  delete f.auth.primary_session_id;
  delete f.auth.linked_session_id;
}

function measure(t,f,target) {
  const phases={};
  const refreshCosts=[];
  const now=()=>performance.now();
  const previousLimit=Error.stackTraceLimit;
  Error.stackTraceLimit=30;
  t.after(()=>{ Error.stackTraceLimit=previousLimit; });
  let issued,assigned,created,responded,started,sql,next;
  const {cli,git,snapshot}=f.io;
  const delay=new Int32Array(new SharedArrayBuffer(4));
  const metric=(phase,name,ms)=>{
    const group=phases[phase] ??= {};
    const entry=group[name] ??= {count:0,ms:0};
    entry.count++;
    entry.ms=Math.round((entry.ms+ms)*100)/100;
  };
  function phase(stack) {
    const task=f.row(target);
    if (task.worker_id) assigned ??= now();
    if (task.status!=="issuing") return assigned ? "assigned" : "ready";
    issued ??= now();
    if (stack.includes("recheckAdmission")) return "recheck";
    if (stack.includes("atBoundary")) return "boundary";
    return "final";
  }
  for (const [proto,key] of [[DatabaseSync.prototype,"exec"],[StatementSync.prototype,"all"],
    [StatementSync.prototype,"get"],[StatementSync.prototype,"iterate"]]) {
    const method=proto[key];
    t.mock.method(proto,key,function(...args) {
      if (!sql) return method.apply(this,args);
      const start=now();
      const value=method.apply(this,args);
      metric(sql,"sql",now()-start);
      return value;
    });
  }
  f.io.snapshot=(...args)=>{
    const stack=new Error().stack;
    sql=phase(stack);
    const measuring=sql==="ready" && /at (Object\.)?refresh\b/.test(stack);
    const before=phases.ready?.sql?.count ?? 0;
    try { return snapshot(...args); }
    finally {
      if (measuring) refreshCosts.push(phases.ready.sql.count-before);
      sql=undefined;
      if (next && /at (Object\.)?refresh\b/.test(stack)) {
        const current=next;
        next=undefined;
        setImmediate(current.resolve);
      }
    }
  };
  f.io.git=(cwd,args,binary,input)=>{
    const group=phase(new Error().stack);
    const start=now();
    const value=git(cwd,args,binary,input);
    metric(group,args[0]==="rev-parse" && args[1]==="HEAD" ? "HEAD" : args[0],now()-start);
    return value;
  };
  f.io.cli=(tool,args)=>{
    const group=phase(new Error().stack);
    const start=now();
    if (tool==="create_worker") {
      created=start;
      const child=spawnSync(process.execPath,["-e","process.stdin.pipe(process.stdout)"],{
        cwd:f.root,env:{SystemRoot:process.env.SystemRoot},input:args.id,encoding:"utf8",windowsHide:true});
      assert.equal(child.status,0,child.stderr);
      assert.equal(child.stdout,args.id);
      metric("create","receiver",now()-start);
    }
    if (args.include?.[1]==="result") Atomics.wait(delay,0,0,10);
    const value=cli(tool,args);
    if (tool==="create_worker") responded=now();
    metric(tool==="create_worker" ? "create" : group,args.include?.[1] ?? tool,now()-start);
    return value;
  };
  return {
    phases,refreshCosts,
    pass(start=false) {
      next=Promise.withResolvers();
      const {promise}=next;
      if (start) f.start();
      else f.pulse();
      return promise;
    },
    begin() {
      delete phases.ready;
      started=now();
    },
    report(label) {
      phase("");
      const timings={readyToIssuing:issued-started,issuingToId:assigned-issued,
        create:responded-created,writeId:assigned-responded,total:assigned-started};
      t.diagnostic(label+" "+JSON.stringify({timings,phases}));
      assert.ok(Object.values(timings).every(n=>Number.isFinite(n) && n>=0));
      assert.equal(phases.create.receiver.count,1);
      assert.equal(phases.create.create_worker.count,1);
    }
  };
}

for (const independent of [false,true]) for (const claimed of [true,false]) {
  const label="7+1 independent="+independent+" claimed="+claimed;
  test(label,{timeout:60000},async t=>{
    const counts=[];
    for (const count of [1,7]) {
      const f=livePortfolio(t);
      if (!independent) rolling(f);
      const active=Array.from({length:count},(_,i)=>f.attempt(false,1,i));
      if (claimed) for (const run of active) f.claim.run(run.worker,run.host);
      const ids=active.map(run=>run.worker);
      f.job("conflict",{owned:"types/local/sub",approved:false});
      f.job("eight",{approved:false});
      f.job("nine",{approved:false});
      f.save();
      const m=measure(t,f,"eight");
      await m.pass(true);
      assert.deepEqual(f.reads,ids);
      f.reads.length=0;
      delete m.phases.ready;
      m.refreshCosts.length=0;
      for (let n=0;n<5;n++) await m.pass();
      // Windows can signal create and content separately. Count each actual
      // refresh, including extra notifications, rather than assuming one per
      // pulse. Extra SQL outside refresh or a variable cost per pass fails.
      const costs=m.refreshCosts;
      assert.ok(costs.length>=5);
      assert.equal(new Set(costs).size,1,JSON.stringify(costs));
      assert.equal(costs.reduce((a,b)=>a+b,0),m.phases.ready.sql.count);
      counts.push(costs[0]);
      const repeats=f.reads.length;
      t.diagnostic(label+" N="+count+" pulses=5 refreshes="+costs.length+" sqlPerRefresh="+costs[0]+" "+JSON.stringify(m.phases));
      if (count===7) {
        write(f.approval("conflict"),f.docs.get("conflict"));
        m.begin();
        write(f.approval("eight"),f.docs.get("eight"));
        await f.until(()=>f.row("eight").worker_id);
        m.report(label);
        assert.equal(f.row("eight").worker_id,"worker-eight");
        assert.ok(m.phases.ready.preflight.count>=2);
        write(f.approval("nine"),f.docs.get("nine"));
        await m.pass();
        assert.ok(f.reads.includes("worker-eight"));
        assert.deepEqual(f.calls,["eight"]);
        await f.stop();
        f.reads.length=0;
        await m.pass(true);
        assert.deepEqual(f.reads.filter(id=>ids.includes(id)),ids);
        assert.deepEqual(f.calls,["eight"]);
        assert.equal(m.phases.ready.result?.count ?? 0,0);
        assert.equal(repeats,0);
        if (!claimed) {
          const local=active[0];
          local.park();
          await m.pass();
          await f.until(()=>f.row("nine").worker_id);
          assert.equal(f.row("local").phase,"acceptance");
          local.finish();
          local.receipt();
          local.close();
          active[1].park();
          await m.pass();
          assert.equal(f.row("local").status,"done");
          assert.deepEqual(f.calls,["eight","nine"]);
          local.land();
          Object.assign(f.worker("local"),f.db.prepare(
            "SELECT landed_at,landed_head,landed_branch FROM tasks WHERE id=?").get(local.worker));
          f.reads.length=0;
          await m.pass();
          await f.until(()=>f.row("conflict").worker_id);
          assert.equal(f.row("local").status,"landed");
          assert.ok(f.reads.includes(local.worker));
          assert.deepEqual(f.calls,["eight","nine","conflict"]);
        }
      }
      await f.stop();
    }
    assert.ok(counts[0]>0);
    assert.equal(counts[0],counts[1]);
  });
}

function manualGraph(t,count) {
  const f=sharedQueue(t);
  rolling(f);
  const {PATH,SystemRoot,TEMP,TMP}=process.env;
  const env={PATH,SystemRoot,TEMP,TMP,HOME:f.root,GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:join(f.root,"empty"),
    GIT_CEILING_DIRECTORIES:f.root};
  const invoke=(args,input="",binary=false)=>spawnSync("git",args,{cwd:f.cwd,env,windowsHide:true,
    encoding:binary ? null : "utf8",input});
  function git(args,input) {
    const result=invoke(args,input);
    assert.equal(result.status,0,result.stderr);
    return result.stdout.trim();
  }
  git(["init","-q","-b","main","--template="]);
  const ids=Array.from({length:count},(_,i)=>"parent"+i);
  const marks=join(f.root,"marks");
  const commit=(ref,mark,parent="",file="")=>"commit refs/heads/"+ref+"\nmark :"+mark+
    "\ncommitter Test <test@example.invalid> 1700000000 +0000\ndata 1\nx\n"+parent+file+"\n";
  let stream=commit("main",1);
  for (const [i,id] of ids.entries()) {
    const from="from :"+(2*i+1)+"\n";
    const file="M 100644 inline "+id+".txt\ndata 1\nx\n";
    stream+=commit("worker/worker-"+id,2*i+2,from,file).replace("data 1\nx\nfrom","data 1\nw\nfrom")+
      commit("main",2*i+3,from,file);
  }
  git(["fast-import","--quiet","--export-marks="+marks],stream);
  git(["read-tree","-m","-u","HEAD"]);
  const objects=new Map(fs.readFileSync(marks,"utf8").trim().split(/\r?\n/).map(line=>line.split(" ")));
  const insert=f.db.prepare("INSERT INTO tasks VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
  const record=f.db.prepare("INSERT INTO task_events VALUES(?,?,?,?,?,?,?)");
  for (const [i,id] of ids.entries()) {
    const project=f.projects.get(f.cwd);
    project.head=objects.get(":"+(2*i+1));
    const task=f.parent(id);
    task.depends_on=i===0 ? [] : i===3 ? ids.slice(1,3) : [ids[i===2 ? 0 : i-1]];
    project.head=objects.get(":"+(2*i+3));
    f.land(id);
    const w=f.worker(id);
    Object.assign(task,{status:"landed",phase:"landed",landed_head:project.head});
    const e=f.events.at(-1);
    const worker=objects.get(":"+(2*i+2));
    Object.assign(e.payload,{source:"manual_integration",already_landed:[worker],
      manual_integration:{run:1,worker,base:w.base_commit,head:project.head,evidence:"verified",acceptance:"passed"}});
    insert.run(w.id,w.worker,w.project_root,w.session_id,0,w.status,null,1,w.base_commit,0,null,
      JSON.stringify(w.acceptance),JSON.stringify(w.acceptance_results),w.landed_at,w.landed_head,w.landed_branch,null);
    record.run(e.id,e.seq,e.task_id,e.run_id,e.actor,e.event_type,JSON.stringify(e.payload));
  }
  const input=join(f.cwd,"input");
  write(input,"registered");
  f.job("child",{deps:[ids.at(-1)],context:[input]});
  f.io.git=(cwd,args,binary,input)=>{
    assert.equal(cwd,f.cwd);
    return invoke(args,input,binary);
  };
  f.save();
  return {...f,git,input};
}

for (const count of [4,5,9]) test("rolling manual diamond "+count,{timeout:180000},async t=>{
  const f=manualGraph(t,count);
  const m=measure(t,f,"child");
  m.begin();
  const owner=f.start();
  const early=await Promise.race([owner,f.until(()=>f.row("child").worker_id)]);
  assert.equal(early,undefined,JSON.stringify([early,f.row("child").admission_error]));
  m.report("rolling "+count);
  assert.deepEqual(f.calls,["child"]);
  assert.equal(f.row("child").worker_id,"worker-child");
  const {recheck,boundary,ready}=m.phases;
  assert.equal(recheck.preflight.count,1);
  assert.equal(boundary.result.count,count);
  assert.ok(ready.result.count>=count);
  assert.ok((recheck.result?.count ?? 0)<=count);
  assert.ok(recheck.branch.count<=4 && boundary.branch.count<=2);
  assert.equal(recheck["--literal-pathspecs"]?.count ?? 0,0);
  assert.equal(boundary["--literal-pathspecs"]?.count ?? 0,0);
  assert.equal(ready["--literal-pathspecs"].count,count*4);
  assert.ok(recheck.HEAD.count<=10 && boundary.HEAD.count<=4);
  assert.ok(recheck.sql.count && boundary.sql.count && m.phases.final.sql.count);
  await f.stop();
});

for (const change of ["checks","claim","rework","policy","epoch","input","approval","ref","branch","cli"]) {
  test("rolling refuses drift during final parent confirmation: "+change,{timeout:60000},async t=>{
    const f=manualGraph(t,1);
    const {db,git}=f;
    const cli=f.io.cli;
    let changed=false;
    f.io.cli=(tool,args)=>{
      const reply=cli(tool,args);
      if (args.task_id!=="worker-parent0" || f.row("child").status!=="issuing" ||
          !new Error().stack.includes("atBoundary")) return reply;
      changed=true;
      switch (change) {
        case "checks":
          db.exec("UPDATE tasks SET acceptance_results=json_set(acceptance_results,'$.checks[0].exit_code',1)");
          break;
        case "claim": f.claim.run(args.task_id,process.pid); break;
        case "rework": db.exec("INSERT INTO task_events VALUES(2,101,'worker-parent0','run-worker-parent0-1','lead','lead.rework','{}')"); break;
        case "policy": db.exec("UPDATE sessions SET policy_revision=1 WHERE id='primary'"); break;
        case "epoch": write(f.file+".wake.json",{...f.auth,epoch:randomUUID()}); break;
        case "input": write(f.input,"substituted"); break;
        case "approval": write(f.approval("child"),{approved:false}); break;
        case "ref": git(["update-ref","refs/heads/worker/worker-parent0","HEAD"]); break;
        case "branch":
          git(["update-ref","refs/heads/other","HEAD"]);
          git(["symbolic-ref","HEAD","refs/heads/other"]);
          break;
        case "cli": reply.result.acceptance.checks=[{command:"verify parent0",exit_code:0,passed:true}]; break;
      }
      return reply;
    };
    f.save();
    const owner=f.start();
    await Promise.race([owner,f.until(()=>f.row("child").result || f.row("child").worker_id)]);
    assert.equal(changed,true);
    assert.deepEqual(f.calls,[]);
    await f.stop();
  });
}

for (const independent of [false,true]) {
  test("live coder invalidation, independent="+independent,{timeout:60000},async t=>{
    const f=livePortfolio(t);
    if (!independent) rolling(f);
    const local=f.attempt(false);
    const neighbor=f.attempt(false,1,1);
    f.claim.run(local.worker,local.host);
    f.job("writer",{owned:"src/local"});
    f.job("child",{deps:["local"]});
    f.save();
    const cli=f.io.cli;
    let stale=false;
    f.io.cli=(tool,args)=>{
      const reply=cli(tool,args);
      if (stale && args.task_id===local.worker) reply.result.acceptance.run=2;
      return reply;
    };
    const m=measure(t,f,"child");
    await m.pass(true);
    assert.deepEqual(f.reads.filter(id=>id.startsWith("worker-")),[local.worker,neighbor.worker]);
    f.reads.length=0;
    await m.pass();
    assert.ok(!f.reads.includes(local.worker));
    async function changed(action) {
      f.reads.length=0;
      action();
      await m.pass();
      assert.ok(f.reads.includes(local.worker));
      assert.ok(!f.reads.includes(neighbor.worker));
      assert.deepEqual(f.calls,[]);
      assert.equal(f.row("local").status,"running");
    }
    const {db}=f;
    const update=sql=>db.exec("UPDATE tasks SET "+sql+" WHERE id='worker-local'");
    await changed(()=>db.exec("UPDATE run_claims SET token='replacement'"));
    assert.ok(!JSON.stringify(snapshot([local.worker],["primary"],[],f.database)).includes("replacement"));
    await changed(()=>db.exec("DELETE FROM run_claims"));
    await changed(()=>{ f.alive.add(5101); update("pid=5101"); });
    await changed(()=>{ f.alive.add(5102); update("run_host_pid=5102"); });
    await changed(()=>f.alive.delete(5102));
    assert.ok(f.state().recovery_holds.some(row=>row.id==="local"));
    await changed(()=>f.alive.add(5102));
    await changed(()=>db.exec("UPDATE runs SET branch='other' WHERE task_id='worker-local'"));
    assert.ok(f.state().recovery_holds.some(row=>row.id==="local"));
    await changed(()=>db.exec("UPDATE runs SET branch='worker/worker-local' WHERE task_id='worker-local'"));
    await changed(()=>update("acceptance_results='{\"run\":1,\"status\":\"pending\"}'"));
    await changed(()=>update("acceptance_results=NULL"));
    await changed(()=>local.event("lead","lead.rework",{type:"lead.rework",run:1,text:"return"}));
    await changed(()=>update("run_count=2"));
    assert.equal(f.row("local").run,1);
    await changed(()=>update("run_count=1"));
    f.alive.delete(5101);
    f.alive.delete(5102);
    local.finish();
    local.receipt();
    local.close();
    await changed(()=>{ stale=true; });
    stale=false;
    await m.pass();
    assert.equal(f.row("local").status,"done");
    assert.deepEqual(f.calls,[]);
    await f.stop();
  });
}
for (const deferred of [true,false]) {
 test("rolling: catch a complete r2 between polls, late receipt="+deferred,timeout,async t=>{
  const f=livePortfolio(t);
  rolling(f);
  const run=f.attempt(false,2);
  Object.assign(run.task,{status:"blocked",phase:"blocked",error:"acceptance_failed"});
  const previous=structuredClone(run.task.result);
  run.finish();
  run.close();
  if (!deferred) run.receipt();
  f.save();
  f.start();
  if (deferred) {
   await f.until(()=>f.state().recovery_holds?.some(h=>h.id==="local"));
   assert.equal(f.row("local").run,1);
   run.receipt();
   f.pulse();
  }
  await f.until(()=>f.row("local").status==="done");
  assert.equal(f.row("local").run,2);
  assert.equal(f.row("local").worker_id,run.worker);
  assert.equal(f.row("local").error,undefined);
  assert.deepEqual(f.row("local").history[0].result,previous);
  assert.deepEqual(f.calls,[]);
  await f.stop();
 });
}
test("rolling refresh fences actual ownership, not CLI display progress", {timeout:60000},async t=>{
  const f=livePortfolio(t);
  rolling(f);
  const local=f.attempt(false);
  f.job("child",{deps:["local"]});
  f.save();
  const update=f.db.prepare("UPDATE tasks SET phase=? WHERE id=?");
  update.run("editing",local.worker);
  const cli=f.io.cli;
  let changed=0;
  f.io.cli=(tool,args)=>{
    const reply=cli(tool,args);
    if(args.task_id===local.worker && new Error().stack.includes("refresh")){
      update.run(changed%2 ? "editing" : "command",local.worker);
      changed++;
    }
    return reply;
  };
  const m=measure(t,f,"child");
  await m.pass(true);
  assert.ok(changed);
  assert.deepEqual(f.state().recovery_holds??[],[]);
  assert.equal(f.row("local").status,"running");
  assert.deepEqual(f.calls,[]);
  await f.stop();
});
