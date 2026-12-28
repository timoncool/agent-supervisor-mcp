import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { policy } from "../routing.mjs";
import { queueOwner, transport } from "../queue-owner.mjs";
import { runQueue } from "../supervisor-autoreview.mjs";
import { digest, pendingEvents, permission, signal } from "../queue-wake.mjs";
import { holdBase, releaseBase } from "../queue-refill.mjs";
import { exclusiveQueue, saveQueue, QueueFaults } from "../queue-state.mjs";
import { buildRuntimeContract, runtimeContractHash } from "../../src/domain/worker-preflight.js";

const read=path=>JSON.parse(fs.readFileSync(path));
const write=(path,value)=>fs.writeFileSync(path,JSON.stringify(value));
const head="a".repeat(40);
const {model,effort}=policy.roles.standard;
const secret="forbidden_CANARY";
const failure=(code=secret,message=secret)=>Object.assign(Error(message),
  {stack:secret,path:secret,code,errno:-17,id:"other",worker_id:"worker-other",run:99});

function fixture(t) {
  const root=fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(),"fault-")));
  const file=join(root,"queue.json"),lock=file+".dispatcher.lock";
  const trace=join(file+".wake","owner.fault");
  const cwd=join(root,"one"),second=join(root,"two");
  for (const dir of [cwd,second,file+".approvals"]) fs.mkdirSync(dir);
  const auth={version:1,enabled:true,queue:file,epoch:randomUUID(),independentFlow:true,
    primary_session_id:"main",bindings:[cwd,second].map(cwd=>({cwd,session_id:"main",policy_revision:0}))};
  const queue={active:true,provider_limits:{codex:3},maxAwaitingLead:3,tasks:[]};
  const probes=new Map(),workers=new Map(),calls=[],starts=[],runs=[];
  const approval=id=>join(file+".approvals",id+".json");
  const state=()=>read(file);
  const row=id=>state().tasks.find(task=>task.id===id);
  function proof(id,plan) {
    const contract=buildRuntimeContract({projectRoot:plan.cwd,baseCommit:head,sandbox:"workspace-write",
      ownedPaths:plan.owned_paths.map(path=>join(plan.cwd,path)),allowedCommands:["node --version"],
      networkAccess:false,writableRoots:[],context:[],contracts:[],workspaceSetup:null,runner:"codex"});
    probes.set(id,{task_id:id,status:{id,worker:"codex",status:"completed",project_root:plan.cwd,model,
      reasoning_effort:effort,base_commit:head,run_count:1},preflight:{task_id:id,status:"passed",terminal:true,
      contract,contract_hash:runtimeContractHash(contract),failed_commands:[],
      probes:[{command:"node --version",executed:true,passed:true,exit_code:0,status:"completed"}]}});
  }
  function add(id,{project=cwd,probe=false,owned=id+".txt",deps=[]}={}) {
    const brief=join(project,id+".json");
    const plan={id,title:id,cwd:project,runner:"codex",model,reasoning_effort:effort,worker_profile:"standard",
      session:{id:"main"},task:"execute "+id+"\nverify "+id,goal:{objective:"complete "+id},
      owned_paths:[owned],workspace:{kind:"git_worktree",base_ref:head},context:{files:[],contracts:[]},
      sandbox:{mode:"workspace-write",network_access:false,allowed_commands:["node --version"]},
      acceptance:{commands:["verify "+id]}};
    if (!probe) {
      plan.preflight_id="seed-"+id;
      proof(plan.preflight_id,plan);
    }
    write(brief,plan);
    const registration={id,cwd:project,brief,runner:"codex",model,owned_paths:plan.owned_paths,depends_on:deps};
    write(approval(id),{...registration,approved:true,queue:file,base_ref:head,context_sha256:[],
      brief_sha256:digest(fs.readFileSync(brief)),acceptance:plan.acceptance,preflight_id:plan.preflight_id,
      ...(probe ? {refresh:{allow_descendant:true,probe_commands:["node --version"],inputs:[]}} : {})});
    queue.tasks.push({...registration,status:"pending"});
  }
  function issue(id,path=cwd) {
    const worker={id:"worker-"+id,worker:"codex",session_id:"main",session_policy_revision:0,
      project_root:path,status:"running",phase:"coding",run_count:1,claimed:1,base_commit:head,
      exit_code:null,acceptance:JSON.stringify(["verify "+id]),acceptance_results:null};
    workers.set(worker.id,worker);
    return worker;
  }
  function complete(id,run=1) {
    const worker=workers.get("worker-"+id);
    const started_at="2026-12-26T01:00:00Z",worktree_path=join(root,worker.id),run_id="run-"+worker.id+"-"+run;
    Object.assign(worker,{run_count:run,status:"completed",phase:null,claimed:0,exit_code:0,worktree_path,started_at,
      current_run:{id:run_id,task_id:worker.id,attempt:run,base_sha:head,worktree_path,
        branch:"worker/"+worker.id,run_status:"completed",started_at,finished_at:"2026-12-26T01:01:00Z"},
      acceptance_event_count:1,acceptance_event:{id:[...workers.keys()].indexOf(worker.id)+1,seq:1,
        actor:"supervisor",task_id:worker.id,run_id},
      acceptance_results:JSON.stringify({run,status:"passed",passed:true,checks:[{command:"verify "+id,exit_code:0}]})});
  }
  const io={
    snapshot(ids) {
      return {sessions:[{id:"main",policy_revision:0,approval_state:"approved"}],events:[],
        observedSessions:[{id:"outside",policy_revision:0}],
        workers:structuredClone([...workers.values()].filter(w=>ids.includes(w.id)))};
    },
    git(path,args) {
      const stdout=args[0]==="branch" ? "main" : args[0]!=="rev-parse" ? "" : args[1]==="HEAD" ? head : path;
      return {status:0,stdout};
    },
    lookupBaseActivity:()=>[],
    absent:()=>false,
    start(path,ticket) { starts.push(ticket); },
    cli(tool,args) {
      if (tool==="preflight_worker") {
        calls.push("probe:"+args.title);
        const id="probe-"+args.title;
        proof(id,args);
        return {id};
      }
      if (tool==="create_worker") {
        calls.push(args.id);
        const row=issue(args.id,args.cwd);
        return {id:row.id,base_commit:head,run_count:1};
      }
      if (tool!=="get_worker") throw Error("unexpected_tool");
      if (args.include[1]==="preflight") return probes.get(args.task_id);
      const worker=workers.get(args.task_id);
      return {task_id:worker.id,status:structuredClone(worker),result:{task_id:worker.id,status:worker.status,
        exit_code:worker.exit_code,acceptance:{...JSON.parse(worker.acceptance_results),
          configured:true,commands:JSON.parse(worker.acceptance)}}};
    }
  };
  function save() { write(file,queue); write(file+".wake.json",auth); }
  function start({direct=false,ticket,executeTask}={}) {
    const controller=new AbortController();
    const options={...io,signal:controller.signal};
    let run;
    if (direct) {
      const wake=transport(permission(file),undefined,options);
      run=runQueue(file,{...options,autoPromote:true,land:false,independentFlow:true,wake,
        readAdmissionWorker:args=>io.cli("get_worker",args),admissionGit:io.git,
        executeTask:executeTask ?? wake.executeTask,startAdmissionProbe:async plan=>io.cli("preflight_worker",plan).id});
    } else run=queueOwner(["--queue",file,...(ticket ? ["--handoff",ticket] : [])],options);
    runs.push({run,controller});
    return run;
  }
  async function stop() {
    for (const {controller} of runs) controller.abort();
    await Promise.all(runs.map(({run})=>run));
  }
  async function until(predicate) {
    for (let index=0;index<500;index++) {
      if (predicate()) return;
      await sleep(10);
    }
    assert.fail("queue transition not observed");
  }
  t.after(async ()=>{
    await stop();
    t.mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(root,{recursive:true,force:true});
  });
  return {file,root,trace,lock,cwd,second,auth,queue,io,calls,starts,state,row,add,save,approval,
    start,stop,until,issue,complete,workers,pulse:()=>write(join(file+".approvals","pulse"),randomUUID())};
}

test("rolling: a neighbour changing run between claim and send cannot strand a probe or kill the owner",async t=>{
  const f=fixture(t);
  delete f.auth.independentFlow;
  delete f.auth.primary_session_id;
  f.add("neighbour");
  const old=f.issue("neighbour");
  f.complete("neighbour");
  Object.assign(f.queue.tasks[0],{status:"blocked",phase:"blocked",run:1,base_commit:head,worker_id:old.id,
    acceptance:{commands:JSON.parse(old.acceptance)},
    result:{ok:false,workerId:old.id,run:1,blocked:true,error:"acceptance_failed"}});
  f.add("A",{probe:true});
  f.add("B");
  f.save();
  let changed=false;
  const snapshot=f.io.snapshot;
  f.io.snapshot=(...args)=>{
    if (!changed && f.state().deferred_probes?.some(p=>p.id==="A" && p.state==="claimed")) {
      changed=true;
      f.complete("neighbour",2);
    }
    return snapshot(...args);
  };
  const result=f.start();
  const progress=await Promise.race([result,f.until(()=>f.row("A").worker_id && f.row("B").worker_id).catch(error=>{
    t.diagnostic(JSON.stringify([f.calls,f.state().recovery_holds,f.state().deferred_probes,f.state().tasks.map(r=>[r.id,r.status,r.admission_error])]));
    throw error;
  })]);
  assert.equal(changed,true);
  assert.equal(progress,undefined,JSON.stringify(progress));
  assert.equal(f.calls.filter(id=>id==="probe:A").length,1);
  assert.equal(f.calls.filter(id=>id==="A").length,1);
  assert.equal(f.calls.filter(id=>id==="B").length,1);
  assert.deepEqual(f.state().deferred_probes.map(p=>p.state),["passed"]);
  assert.deepEqual(f.state().auto_reservations,[]);
});

function inject(t,name,intercept) {
  const original=fs[name];
  const mock=t.mock.method(fs,name,(...args)=>intercept(original,...args));
  syncBuiltinESMExports();
  return ()=>{ mock.mock.restore(); syncBuiltinESMExports(); };
}

for(const mode of ["transient","busy","permanent","foreign","lock","tamper","ambiguous","full"]) {
  test("confirmed refresh rename: "+mode,async t=>{
    const f=fixture(t);
    f.add("A");f.save();
    const initial=fs.readFileSync(f.file,"utf8"),next={...f.state(),revision:2};
    let attempts=0,actions=0;
    const restore=inject(t,"renameSync",(rename,from,to)=>{
      if(to!==f.file)return rename(from,to);
      attempts++;
      if(mode!=="permanent" && attempts>1)return rename(from,to);
      if(mode==="foreign")write(to,{revision:99});
      if(mode==="lock")write(f.lock,{pid:process.pid,token:"next"});
      if(mode==="tamper")write(from,{revision:100});
      if(mode==="ambiguous")rename(from,to);
      throw Object.assign(failure(mode==="full"?"ENOSPC":mode==="busy"?"EBUSY":"EPERM"),
        {syscall:"rename",path:from,dest:to});
    });
    const faults=new QueueFaults();
    try {
      const commit=exclusiveQueue(f.file,(path,owner)=>{
        actions++;
        faults.scope={phase:"refresh",id:"A",commit:"confirmed"};
        saveQueue(path,next,owner);
      },undefined,faults);
      if(mode==="transient" || mode==="busy"){
        await commit;
        assert.deepEqual(f.state(),next);
        assert.equal(faults.primary,null);
        assert.equal(attempts,2);
      }else{
        await assert.rejects(commit);
        if(mode==="foreign")assert.equal(f.state().revision,99);
        else if(mode==="ambiguous")assert.deepEqual(f.state(),next);
        else assert.equal(fs.readFileSync(f.file,"utf8"),initial);
        if(mode==="lock")assert.equal(read(f.lock).token,"next");
        if(mode==="permanent")assert.ok(attempts>1 && attempts<=5);
        else assert.equal(attempts,1);
      }
      assert.equal(actions,1);
    }finally{restore();}
  });
}

test("promote retries Windows sharing violation before send, not the launch",async t=>{
  const f=fixture(t);
  f.add("A"); f.save();
  let busy=0;
  const restore=inject(t,"renameSync",(rename,from,to)=>{
    if(to===f.file && read(from).tasks[0]?.status==="pending" && ++busy===1)
      throw Object.assign(failure("EPERM"),{syscall:"rename",path:from,dest:to});
    return rename(from,to);
  });
  try {
    f.start({direct:true});
    await f.until(()=>f.row("A").worker_id);
    assert.ok(busy>=2);
    assert.deepEqual(f.calls,["A"]);
    assert.equal(f.row("A").worker_id,"worker-A");
  }finally{restore();}
});

for (const mode of ["changed","one-shot","lost-lock","same"]) test("retry guarded admission: "+mode,async t=>{
  const f=fixture(t);
  f.add("A"); f.save();
  const before=f.state(),next={...before,revision:2};
  let checks=0,attempts=0;
  const restore=inject(t,"renameSync",(rename,from,to)=>{
    if(to!==f.file || ++attempts>1)return rename(from,to);
    throw Object.assign(failure("EBUSY"),{syscall:"rename",path:from,dest:to});
  });
  try {
    const commit=exclusiveQueue(f.file,(path,owner)=>saveQueue(path,next,owner,()=>{
      checks++;
      if(checks===2 && mode==="changed")throw Error("context_changed");
      if(checks===2 && mode==="lost-lock")write(f.lock,{pid:process.pid,token:"next"});
    },{recheckOnBusy:mode!=="one-shot"}));
    if(mode==="same")await commit;
    else await assert.rejects(commit);
    assert.equal(checks,mode==="one-shot"?1:2);
    assert.equal(attempts,mode==="same"?2:1);
    assert.deepEqual(f.state(),mode==="same"?next:before);
  }finally{restore();}
});

function check(f,result,expected) {
  assert.equal(result.ok,false);
  assert.ok(result.fault);
  for (const [key,value] of Object.entries(expected)) assert.equal(result.fault[key],value,key);
  assert.equal(result.fault.action,"check_queue");
  const output=JSON.stringify(result);
  assert.ok(!output.includes(f.root) && !output.includes("verify ") && !output.includes(secret));
  assert.ok(!JSON.stringify(f.state()).includes(secret));
  if (fs.existsSync(f.trace)) assert.ok(!fs.readFileSync(f.trace,"utf8").includes(secret));
}

for (const issuing of [false,true]) test("base hold between SELECT and create, issuing="+issuing,async t=>{
  const f=fixture(t);
  f.add("A");
  f.add("overlap",{project:f.second,owned:"blocked"});
  f.queue.tasks[0].resources=["exclusive"];
  f.queue.tasks[1].resources=["exclusive"];
  f.add("child",{deps:["A"]});
  f.add("B",{project:f.second});
  f.save();
  let hold,admission,reads=0;
  const {cli,snapshot}=f.io;
  f.io.cli=(tool,args)=>{
    if (!issuing && args.task_id==="seed-A" && ++reads===3) hold=holdBase(f.file,f.cwd);
    return cli(tool,args);
  };
  f.io.snapshot=(...args)=>{
    if (issuing && !hold && f.row("A").status==="issuing") {
      admission=f.row("A").admission;
      hold=holdBase(f.file,f.cwd);
    }
    return snapshot(...args);
  };
  f.start();
  await f.until(()=>f.row("B").worker_id);
  const lease=await hold;
  const lock=read(f.lock);
  assert.equal(lease.phase,issuing ? "draining" : "held");
  assert.equal(f.row("A").status,"pending");
  assert.ok(f.row("A").admission);
  if (issuing) assert.deepEqual(f.row("A").admission,admission);
  assert.deepEqual(f.calls,["B"]);
  await f.until(()=>f.state().auto_bases.some(base=>base.cwd===f.cwd && base.lease===lease.lease && base.phase==="held"));
  assert.deepEqual(read(f.lock),lock);
  assert.deepEqual(f.calls,["B"]);
  await releaseBase(f.file,f.cwd,lease.lease);
  await f.until(()=>f.row("A").worker_id);
  assert.deepEqual(read(f.lock),lock);
  assert.deepEqual(f.calls,["B","A"]);
  await f.stop();
});

for (const probe of [false,true]) test("lost delivery is not replayed, probe="+probe,async t=>{
  const f=fixture(t);
  f.add("A",{probe});
  f.add("B");
  f.save();
  const {cli}=f.io;
  f.io.cli=(tool,args)=>{
    const result=cli(tool,args);
    if (tool===(probe ? "preflight_worker" : "create_worker")) throw failure(secret,"independent_issuance_held");
    return result;
  };
  const result=await f.start();
  check(f,result,{phase:probe ? "probe_submit" : "create",reason:probe ? "probe_submission_unknown" : "issuance_unknown",
    id:"A",worker_id:null,run:null,commit:"possible",code:null,errno:-17});
  assert.equal(fs.existsSync(f.lock),false);
  assert.deepEqual(read(f.trace).fault,result.fault);
  if (probe) {
    assert.equal(f.state().deferred_probes[0].state,"claimed");
    assert.equal(f.state().auto_reservations.length,1);
  } else {
    assert.equal(f.row("A").result.issuance_unknown,true);
    assert.equal(f.state().independent_flow.free,0);
  }
  f.io.cli=cli;
  const restart=f.start();
  if (probe) assert.equal((await restart).fault.reason,"probe_submission_unknown");
  else {
    await f.until(()=>f.state().recovery_holds.some(h=>h.id==="A" && h.reason==="issuance_unknown"));
    await f.stop();
  }
  assert.deepEqual(f.calls,[probe ? "probe:A" : "A"]);
  assert.equal(f.row("A").worker_id,undefined);
});

for (const stage of ["write_temp","before_rename","rename","confirm"]) {
  test("create receipt storage failure: "+stage,async t=>{
    const f=fixture(t);
    f.add("A");
    f.add("B");
    f.save();
    let injected=false;
    const restore=stage==="rename" || stage==="confirm"
      ? inject(t,"renameSync",(rename,from,to)=>{
        if (to!==f.file || injected || !read(from).tasks[0].worker_id) return rename(from,to);
        injected=true;
        if (stage==="rename") throw failure("EPERM");
        rename(from,to);
        write(f.file,{...f.state(),foreign:true});
      })
      : inject(t,"writeFileSync",(save,path,bytes,options)=>{
        if (!path.startsWith(f.file+".") || !path.endsWith(".tmp") || injected ||
            !JSON.parse(bytes).tasks?.[0].worker_id) return save(path,bytes,options);
        injected=true;
        if (stage==="write_temp") throw failure("ENOSPC");
        save(path,bytes,options);
        write(f.file,{...f.state(),foreign:true});
      });
    const result=await f.start({direct:true});
    restore();
    const foreign=stage==="before_rename" || stage==="confirm";
    check(f,result,{phase:"create_receipt",stage,commit:"id_received",id:"A",worker_id:"worker-A",run:1,
      reason:foreign ? "queue_changed_check_queue" : "queue_write_failed_check_queue",
      code:foreign ? null : stage==="rename" ? "EPERM" : "ENOSPC"});
    assert.equal(fs.existsSync(f.lock),false);
    assert.equal(f.state().foreign,foreign ? true : undefined);
    assert.equal(f.row("A").status,stage==="confirm" ? "running" : "issuing");
    assert.equal(fs.existsSync(f.trace),!foreign);
    assert.deepEqual(f.calls,["A"]);
    if (stage==="confirm") f.complete("A");
    f.start();
    if (stage==="confirm") {
      await f.until(()=>f.row("A").status==="done" && f.row("B").worker_id);
      assert.deepEqual(f.calls,["A","B"]);
      assert.equal(f.row("A").result.run,1);
    } else {
      await f.until(()=>f.state().recovery_holds?.some(h=>h.id==="A" && h.reason==="issuance_unknown"));
      assert.deepEqual(f.calls,["A"]);
    }
    await f.stop();
  });
}

for (const receipt of [false,true]) test("probe never outruns its durable claim, receipt="+receipt,async t=>{
  const f=fixture(t);
  f.add("A",{probe:true});
  f.add("B");
  f.save();
  const restore=inject(t,"renameSync",(rename,from,to)=>{
    if (to===f.file && read(from).deferred_probes?.[0].state===(receipt ? "probing" : "claimed"))
      throw failure("EIO");
    return rename(from,to);
  });
  const result=await f.start();
  restore();
  check(f,result,{phase:receipt ? "probe_receipt" : "probe_claim",stage:"rename",code:"EIO",
    id:"A",worker_id:receipt ? "probe-A" : null,run:null,commit:receipt ? "id_received" : "before_send"});
  assert.deepEqual(f.calls,receipt ? ["probe:A"] : []);
  if (receipt) {
    assert.equal(f.state().deferred_probes[0].state,"claimed");
    assert.equal((await f.start()).fault.commit,"possible");
    assert.deepEqual(f.calls,["probe:A"]);
  } else assert.equal(f.state().deferred_probes,undefined);
});

for (const kind of ["permission","rolling_permission","lock","portfolio"]) test("closed boundary: "+kind,async t=>{
  const f=fixture(t);
  if (kind==="rolling_permission") {
    f.auth.independentFlow=false;
    delete f.auth.primary_session_id;
  }
  const revoke=kind==="permission" || kind==="rolling_permission";
  f.add("A"); f.add("B");
  f.save();
  const replacement={pid:123,token:randomUUID()};
  const {snapshot}=f.io;
  f.io.snapshot=(ids,sessions,roots)=>{
    if (f.row("A").status==="issuing") {
      if (revoke) write(f.file+".wake.json",{...f.auth,enabled:false});
      if (kind==="lock") write(f.lock,replacement);
      if (kind==="portfolio" && roots.length) throw failure(secret,"dispatcher_token_changed_check_queue");
    }
    return snapshot(ids,sessions,roots);
  };
  const result=await f.start();
  check(f,result,{id:"A",worker_id:null,run:null,phase:"issuing",commit:"before_send",
    reason:revoke ? "wake_disabled" : kind==="lock" ? "dispatcher_token_changed_check_queue" : "unverified_failure"});
  assert.equal(f.row("A").status,"issuing");
  assert.deepEqual(f.calls,[]);
  if (kind==="lock") assert.deepEqual(read(f.lock),replacement);
  else assert.equal(fs.existsSync(f.lock),false);
  assert.equal(fs.existsSync(f.trace),kind==="portfolio");
});

for (const independent of [false,true]) test("async create rejection retains attempt, independent="+independent,async t=>{
  const f=fixture(t);
  if (!independent) {
    f.auth.independentFlow=false;
    delete f.auth.primary_session_id;
  }
  f.add("A"); f.add("B");
  f.save();
  const {cli}=f.io;
  f.io.cli=(tool,args)=>{
    const result=cli(tool,args);
    if (tool!=="create_worker") return result;
    return Promise.reject(failure("EIO","wake_disabled"));
  };
  const result=await f.start();
  check(f,result,{id:"A",phase:"create",reason:"issuance_unknown",commit:"possible",
    worker_id:null,run:null,code:"EIO",errno:-17});
  assert.deepEqual(read(f.trace).fault,result.fault);
  assert.equal(f.row("A").result.issuance_unknown,true);
  assert.equal(f.row("A").worker_id,undefined);
  assert.deepEqual(f.calls,["A"]);
  f.io.cli=cli;
  f.start();
  await f.until(()=>fs.existsSync(f.lock) && f.state().recovery_holds?.some(h=>h.id==="A" && h.reason==="issuance_unknown"));
  await f.stop();
  assert.deepEqual(f.calls,["A"]);
});

test("permission lost while saving an unknown create does not replace the async failure",async t=>{
  const f=fixture(t);
  f.add("A"); f.add("B");
  f.save();
  const {cli}=f.io;
  f.io.cli=(tool,args)=>{
    const reply=cli(tool,args);
    if (tool!=="create_worker") return reply;
    return Promise.resolve().then(()=>{
      write(f.file+".wake.json",{...f.auth,enabled:false});
      throw failure("EIO");
    });
  };
  const result=await f.start();
  check(f,result,{id:"A",phase:"create",reason:"issuance_unknown",commit:"possible",
    worker_id:null,run:null,code:"EIO",errno:-17});
  assert.equal(f.row("A").status,"issuing");
  assert.equal(fs.existsSync(f.trace),false);
  assert.equal(fs.existsSync(f.lock),false);
  assert.deepEqual(f.calls,["A"]);
});

test("confirmed A and B keep independent attempts across asynchronous callbacks",async t=>{
  const f=fixture(t);
  f.add("A"); f.add("B");
  f.save();
  const gate=Promise.withResolvers();
  const restore=inject(t,"renameSync",(rename,from,to)=>{
    if (to===f.file && read(from).tasks[0].phase==="acceptance") throw failure("EPERM");
    return rename(from,to);
  });
  const result=await f.start({direct:true,async executeTask(path,{snapshotBrief:plan,onPhase}) {
    const row=f.io.cli("create_worker",plan);
    onPhase("coding",{worker_id:row.id,base_commit:head,run:plan.id==="A" ? undefined : 1});
    if (plan.id==="B") gate.resolve();
    else {
      await gate.promise;
      onPhase("acceptance");
    }
    return {detached:true};
  }});
  restore();
  assert.deepEqual(f.calls,["A","B"]);
  check(f,result,{phase:"worker",stage:"rename",id:"A",worker_id:"worker-A",run:null,commit:"confirmed"});
  assert.equal(f.row("A").phase,"coding");
  assert.equal(f.row("B").worker_id,"worker-B");
  f.complete("A"); f.complete("B");
  f.start();
  await f.until(()=>f.state().tasks.every(task=>task.status==="done"));
  assert.deepEqual(f.calls,["A","B"]);
  await f.stop();
});

test("synthetic done + passed + draining + outside r2: only the injected base write fails",async t=>{
  const f=fixture(t);
  f.add("A"); f.add("P",{probe:true,project:f.second});
  const service=f.issue("service",join(f.root,"outside"));
  service.session_id="outside";
  f.queue.tasks.push({id:"service",status:"running",worker_id:service.id,cwd:service.project_root,
    run:1,runner:"codex",base_commit:head,owned_paths:["service.txt"]});
  const {cli}=f.io;
  f.io.cli=(tool,args)=>{
    if (args.task_id==="probe-P" && fs.existsSync(f.approval("P"))) fs.unlinkSync(f.approval("P"));
    return cli(tool,args);
  };
  f.save();
  const run=f.start();
  await f.until(()=>f.state().deferred_probes?.[0].state==="passed" && !f.state().auto_reservations.length);
  const lease=await holdBase(f.file,f.cwd);
  assert.deepEqual(lease.active,["worker-A"]);
  const restore=inject(t,"renameSync",(rename,from,to)=>{
    if (to===f.file && read(from).auto_bases?.[0].phase==="held") throw failure("ENOSPC");
    return rename(from,to);
  });
  f.complete("service",2);
  Object.assign(service,{landed_at:"now",landed_head:head,landed_branch:"main"});
  f.complete("A");
  f.pulse();
  const result=await run;
  restore();
  check(f,result,{phase:"base_control",stage:"rename",reason:"queue_write_failed_check_queue",
    id:null,worker_id:null,run:null,code:"ENOSPC",commit:"unknown"});
  const state=f.state();
  assert.equal(f.row("A").status,"done");
  assert.equal(f.row("service").run,1);
  assert.deepEqual(state.recovery_holds,[{id:"service",reason:"worker_identity_mismatch"}]);
  assert.equal(state.deferred_probes[0].state,"passed");
  assert.deepEqual(state.auto_bases,[lease]);
  assert.equal(fs.existsSync(f.lock),false);
  f.start();
  await f.until(()=>f.state().auto_bases[0].phase==="held");
  await assert.rejects(releaseBase(f.file,f.cwd,lease.lease),/invalid_lease/);
  assert.deepEqual(f.calls,["A","probe:P"]);
  await f.stop();
});

test("handoff preserves its event; one bounded owner trace, no wake or authority from diagnostics",async t=>{
  const f=fixture(t);
  f.add("A");
  f.save();
  const staged=join(f.file+".approvals","A-stage.tmp");
  fs.renameSync(f.approval("A"),staged);
  const {snapshot}=f.io;
  f.io.snapshot=(ids,sessions,roots)=>{
    if (roots.length) throw failure("ENOENT","independent_issuance_held");
    return snapshot(ids);
  };
  const published=await queueOwner(["--queue",f.file,"--publish-approval","A","stage",
    digest(fs.readFileSync(staged))],f.io);
  assert.equal(published.delivered,true);
  const auth=permission(f.file);
  const [event]=pendingEvents(auth);
  for (let n=0;n<12;n++) {
    if (n) assert.equal(signal(auth,event.record,f.io),true);
    const result=await f.start({ticket:f.starts.at(-1)});
    check(f,result,{phase:"refresh",reason:"unverified_failure",code:"ENOENT",errno:-17,id:null});
    const trace=read(f.trace);
    assert.deepEqual(trace.fault,result.fault);
    assert.deepEqual(trace.history,[]);
    assert.equal(f.starts.length,n+1);
    assert.deepEqual(pendingEvents(auth),[event]);
    assert.equal(fs.existsSync(f.file+".starting"),false);
    assert.equal(fs.existsSync(f.lock),false);
  }
  const dir=f.file+".wake";
  assert.equal(fs.readdirSync(dir).filter(name=>name.endsWith(".fault")).length,1);
  fs.unlinkSync(event.path);
  write(join(dir,event.key+".fault"),event.record);
  assert.deepEqual(pendingEvents(auth),[]);
  fs.unlinkSync(f.approval("A"));
  f.io.snapshot=snapshot;
  await f.start();
  assert.deepEqual(f.calls,[]);
  assert.equal(f.starts.length,12);
});

test("foreign or unavailable diagnostic target never hides the primary fault",async t=>{
  const f=fixture(t);
  f.add("A"); f.save();
  const {snapshot}=f.io;
  f.io.snapshot=(ids,sessions,roots)=>{
    if (roots.length) throw failure("ENOSPC");
    return snapshot(ids);
  };
  const restore=inject(t,"linkSync",(link,from,to)=>{
    if (to===f.trace) throw failure("EPERM");
    return link(from,to);
  });
  check(f,await f.start(),{code:"ENOSPC",phase:"refresh"});
  restore();
  assert.equal(fs.existsSync(f.trace),false);
  const other=join(f.root,"foreign");
  write(other,{foreign:true});
  fs.linkSync(other,f.trace);
  check(f,await f.start(),{code:"ENOSPC",phase:"refresh"});
  assert.deepEqual(read(other),{foreign:true});
  assert.deepEqual(read(f.trace),{foreign:true});
  assert.equal(fs.existsSync(f.lock),false);
});

test("release failure surfaces without automatic handoff; cleanup cannot replace the first error",async t=>{
  for (const earlier of [false,true]) {
    const f=fixture(t);
    f.add("A");
    fs.unlinkSync(f.approval("A"));
    f.save();
    const {snapshot}=f.io;
    f.io.snapshot=(ids,sessions,roots)=>{
      if (earlier && roots.length) throw failure("EIO");
      return snapshot(ids);
    };
    const restore=inject(t,"unlinkSync",(unlink,path)=>{
      if (path===f.lock) throw failure("EPERM");
      return unlink(path);
    });
    const result=await f.start();
    restore();
    check(f,result,earlier ? {phase:"refresh",code:"EIO"} : {phase:"release",reason:"release_failed",code:"EPERM"});
    assert.equal(fs.existsSync(f.lock),true);
    assert.deepEqual(f.starts,[]);
  }
});
