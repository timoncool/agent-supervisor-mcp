import test from "node:test";
import { EventEmitter } from "node:events";
import { checkAttempts, journalLane, journalPool, journalScheduler, prepareRegistered } from "../queue-owner.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { inspectStagedApproval, publicationSnapshot, queueOwner, sameReservation, scanJournal } from "../queue-owner.mjs";
import { exclusiveQueue, saveQueue } from "../queue-state.mjs";
import { preflightFromBrief } from "../brief-tools.mjs";
import { policy, routeBrief } from "../routing.mjs";
import { notifyLanding, holdBase, releaseBase } from "../queue-refill.mjs";
import { landEvent, permission } from "../queue-wake.mjs";
import { buildRuntimeContract, runtimeContractHash } from "../../src/domain/worker-preflight.js";

const timeout={timeout:20000};
const read=path=>JSON.parse(fs.readFileSync(path));
const write=(path,value)=>fs.writeFileSync(path,JSON.stringify(value));
const digest=path=>createHash("sha256").update(fs.readFileSync(path)).digest("hex");
const head="a".repeat(40);
const base="b".repeat(40);
const originalBase="d".repeat(40);
const checkpoint=id=>createHash("sha1").update(id).digest("hex");
const deltaPaths=["src/данные [1].mjs","src/old.txt","tools/check.sh"];
const zero="0".repeat(40);
const manualDelta=[
  ":000000 100644 "+zero+" "+checkpoint("added")+" A",deltaPaths[0],
  ":100644 000000 "+checkpoint("deleted")+" "+zero+" D",deltaPaths[1],
  ":100644 100755 "+checkpoint("script")+" "+checkpoint("script")+" M",deltaPaths[2],""
].join("\0");
const diff=["--literal-pathspecs","diff","--no-renames","--no-ext-diff","--ignore-submodules=none","-z"];
const {model,effort}=policy.roles.standard;

function fixture(t,{sibling=false}={}) {
  const root=fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(),"wake-")));
  const queues=sibling ? join(root,"_as","queues") : root;
  const briefs=join(root,"_as","briefs");
  if (sibling) {
    fs.mkdirSync(queues,{recursive:true});
    fs.mkdirSync(briefs);
  }
  const file=join(queues,"queue.json");
  const lock=file+".dispatcher.lock";
  const queue={active:true,provider_limits:{codex:1},maxAwaitingLead:3,tasks:[]};
  const auth={version:1,enabled:true,epoch:randomUUID(),queue:file,bindings:[]};
  const sessions=[],workers=[],events=[],calls=[],starts=[],runs=[],probes=new Map(),docs=new Map();
  const signals=[],watchers=new Set(),projects=new Map();
  const reads=[],gitCalls=[];
  const approval=id=>join(file+".approvals",id+".json");
  fs.mkdirSync(file+".approvals");
  const tasks=()=>read(file).tasks;
  const row=id=>tasks().find(task=>task.id===id);
  function until(predicate) {
    return new Promise((resolve,reject)=>{
      function check() {
        try {
          if (!predicate()) return;
          watcher.close();
          watchers.delete(watcher);
          resolve();
        } catch (error) { watcher.close(); reject(error); }
      }
      const watcher=fs.watch(queues,check);
      watchers.add(watcher);
      check();
    });
  }
  function project(name,session_id) {
    const cwd=join(root,name);
    fs.mkdirSync(cwd);
    const dir=join(root,"git-"+name);
    fs.mkdirSync(dir);
    projects.set(cwd,dir);
    if (!sessions.some(s=>s.id===session_id)) sessions.push({id:session_id,policy_revision:0,approval_state:"approved"});
    auth.bindings.push({session_id,cwd,policy_revision:0});
    return cwd;
  }
  const cwd=project("project","one");
  function proof(id,plan) {
    const contract=buildRuntimeContract({projectRoot:plan.cwd,baseCommit:plan.workspace.base_ref,sandbox:"workspace-write",
      ownedPaths:plan.owned_paths.map(p=>join(plan.cwd,p)),allowedCommands:["node --version"],
      networkAccess:false,writableRoots:[],context:plan.context.files,contracts:plan.context.contracts,workspaceSetup:null,runner:"codex"});
    probes.set(id,{task_id:id,status:{id,status:"completed",worker:"codex",project_root:plan.cwd,
      base_commit:plan.workspace.base_ref,model,reasoning_effort:effort,run_count:1},preflight:{task_id:id,terminal:true,
      status:"passed",contract,contract_hash:runtimeContractHash(contract),failed_commands:[],
      probes:[{command:"node --version",executed:true,passed:true,exit_code:0,status:"completed"}]}});
  }
  function job(id,{root=cwd,deps=[],approved=true,owned=id+".txt",probe=false,session,context=[],pin=false}={}) {
    const brief=join(sibling ? briefs : root,id+".json");
    const session_id=session ?? auth.bindings.find(b=>b.cwd===root).session_id;
    const plan={id,cwd:root,session:{id:session_id},runner:"codex",model,reasoning_effort:effort,worker_profile:"standard",
      goal:{objective:"complete "+id},title:id,task:"Implement "+id+"\nverify "+id,owned_paths:[owned],
      workspace:{kind:"git_worktree",base_ref:head},sandbox:{mode:"workspace-write",allowed_commands:["node --version"],
        network_access:false},acceptance:{commands:["verify "+id]},context:{files:context.map(path=>({path})),contracts:[]}};
    if(pin) for(const item of plan.context.files)item.sha256=digest(item.path);
    if (!probe) {
      plan.preflight_id="probe-"+id;
      proof(plan.preflight_id,plan);
    }
    write(brief,plan);
    const doc={approved:true,id,queue:file,cwd:root,brief,brief_sha256:digest(brief),runner:"codex",model,
      owned_paths:plan.owned_paths,depends_on:deps,base_ref:head,acceptance:plan.acceptance,
      context_sha256:context.map(digest),preflight_id:plan.preflight_id};
    if (probe) doc.refresh={allow_descendant:true,probe_commands:["node --version"],inputs:[]};
    docs.set(id,doc);
    if (approved) write(approval(id),doc);
    const task={id,cwd:root,brief,runner:"codex",session_id,model,status:"pending",owned_paths:plan.owned_paths,depends_on:deps};
    queue.tasks.push(task);
    return task;
  }
  const worker=id=>workers.find(w=>w.id==="worker-"+id);
  function complete(id,run=1) {
    const w=worker(id);
    Object.assign(w,{status:"completed",phase:null,exit_code:0,run_count:run,claimed:0,
      acceptance_results:{status:"passed",passed:true,run,
        started_at:"2026-10-14T23:58:00Z",finished_at:"2026-10-14T23:59:00Z",
        checks:w.acceptance.map(command=>({command,exit_code:0}))}});
  }
  function issued(id,project,status) {
    const w={id:"worker-"+id,worker:"codex",project_root:project,session_policy_revision:0,
      session_id:auth.bindings.find(b=>b.cwd===project).session_id,run_count:1,base_commit:head,
      status,phase:status,claimed:0,attention_reason:null,acceptance:["verify "+id],worktree_path:join(root,"worktree-"+id)};
    workers.push(w);
    return w;
  }
  function parent(id,status="done",project=cwd) {
    const w=issued(id,project,"running");
    w.base_commit=originalBase;
    complete(id);
    const task={id,cwd:project,status,phase:status,runner:"codex",worker_id:w.id,run:1,worktree_path:w.worktree_path,
      owned_paths:[id+".txt"],session_id:w.session_id,base_commit:w.base_commit,acceptance:{commands:w.acceptance},
      result:{workerId:w.id,run:1,ok:status==="done",acceptance:status==="done" ?
        {...w.acceptance_results,configured:true,commands:w.acceptance} : "failed"}};
    queue.tasks.push(task);
    return task;
  }
  function land(id,run=1,source="manual_integration",landed=head) {
    complete(id,run);
    const w=worker(id);
    Object.assign(w,{landed_head:landed,landed_branch:"main",landed_at:"2026-10-15T00:00:00Z"});
    const payload={type:"supervisor.landed",source,head:landed,branch:"main",target:w.project_root,landed_at:w.landed_at};
    if (source==="manual_integration") {
      const worker=checkpoint(w.id);
      payload.manual_integration={head:landed,worker,base:w.base_commit,run,evidence:"verified",acceptance:"passed"};
      payload.already_landed=[w.base_commit,worker];
    }
    events.push({id:events.length+1,actor:"supervisor",task_id:w.id,event_type:"supervisor.landed",
      run_id:"run-"+w.id+"-"+run,payload});
  }
  const io={
    snapshot(ids) {
      return structuredClone({sessions,
        workers:workers.filter(w=>ids.includes(w.id)).map(({worktree_path,...w})=>({...w,
          acceptance:JSON.stringify(w.acceptance),acceptance_results:JSON.stringify(w.acceptance_results)})),
        events:events.filter(e=>ids.includes(e.task_id)).map(e=>({...e,payload:JSON.stringify(e.payload)}))});
    },
    absent:pid=>pid===76543,
    lookupBaseActivity:()=>[],
    git(project,args) {
      gitCalls.push(args);
      assert.ok(projects.has(project));
      const ok=stdout=>({status:0,stdout});
      if (args[0]==="branch" || args[0]==="symbolic-ref") return ok("main");
      if (args[0]==="rev-parse" && args[1].startsWith("refs/heads/worker/")) {
        const id=args[1].slice("refs/heads/worker/".length);
        assert.ok(workers.some(w=>w.id===id && w.project_root===project));
        return ok(checkpoint(id));
      }
      if (args[0]==="rev-parse") return ok(args[1]==="HEAD" ? head :
        args[1]==="--absolute-git-dir" ? projects.get(project) : project);
      if (args[0]==="merge-base") {
        assert.equal(args[1],"--is-ancestor");
        const nonAncestor=workers.some(w=>w.project_root===project && args[2]===checkpoint(w.id) && args[3]===w.landed_head);
        return {status:nonAncestor ? 1 : 0,stdout:""};
      }
      if (args[0]==="--literal-pathspecs" && args[1]==="diff" && args.includes("--name-only")) {
        const w=workers.find(row=>checkpoint(row.id)===args.at(-1) && row.project_root===project);
        assert.deepEqual(args,[...diff,"--name-only",w.base_commit,checkpoint(w.id)]);
        return ok(Buffer.from(deltaPaths.join("\0")+"\0"));
      }
      if (args[0]==="--literal-pathspecs" && args.includes("--raw")) {
        const w=workers.find(row=>row.project_root===project && row.base_commit===args[8] &&
          (checkpoint(row.id)===args[9] || row.landed_head===args[9]));
        const raw=[...diff,"--raw","--no-abbrev",w.base_commit];
        assert.deepEqual(args,args[9]===checkpoint(w.id) ? [...raw,checkpoint(w.id)] :
          [...raw,w.landed_head,"--",...deltaPaths]);
        return ok(Buffer.from(manualDelta));
      }
      if (args[0]==="--literal-pathspecs" && args[1]==="log") {
        const w=workers.find(row=>row.project_root===project && row.base_commit+".."+row.landed_head===args[5]);
        assert.deepEqual(args,["--literal-pathspecs","log","-1","--first-parent","--format=%H",
          w.base_commit+".."+w.landed_head,"--",...deltaPaths]);
        return ok(w.landed_head+"\n");
      }
      if (args[0]==="ls-files" || (args[0]==="--literal-pathspecs" &&
          (args[1]==="ls-files" || args[1]==="ls-tree" || args.includes("--quiet")))) return ok("");
      throw Error("unexpected_git");
    },
    cli(tool,args) {
      if (tool==="preflight_worker") {
        calls.push("probe:"+args.title);
        const id="fresh-"+args.title;
        proof(id,args);
        return {id};
      }
      if (tool==="create_worker") {
        calls.push(args.id);
        const w=issued(args.id,args.cwd,"running");
        w.base_commit=args.workspace.base_ref;
        return {id:w.id,run_count:1,base_commit:w.base_commit};
      }
      if (tool!=="get_worker") { calls.push(tool); throw Error("unexpected_tool"); }
      reads.push(args.task_id);
      if (args.include[1]==="preflight") return probes.get(args.task_id);
      const w=workers.find(row=>row.id===args.task_id);
      const {id,project_root,session_id,session_policy_revision,base_commit,status,run_count}=w;
      return {task_id:id,status:{id,project_root,session_id,session_policy_revision,base_commit,status,run_count},
        result:{task_id:id,status,worktree_path:w.landed_at ? undefined : w.worktree_path,
          exit_code:w.exit_code,acceptance:{...w.acceptance_results,configured:true,commands:w.acceptance},
          landed:w.landed_at ? {at:w.landed_at,head:w.landed_head} : undefined}};
    },
    start(path,ticket) {
      assert.equal(path,file);
      starts.push(ticket);
      start("--handoff",ticket);
    }
  };
  function save() { write(file,queue); write(file+".wake.json",auth); }
  function entry(...args) { return queueOwner(["--queue",file,...args],io); }
  function start(...args) {
    const controller=new AbortController();
    signals.push(controller);
    const promise=queueOwner(["--queue",file,...args],{...io,signal:controller.signal});
    runs.push(promise);
    return promise;
  }
  async function stop() {
    for (const controller of signals) controller.abort();
    await Promise.all(runs);
  }
  function notify(id) { return notifyLanding("worker-"+id,queues,io); }
  function pulse() { write(join(file+".approvals","changed"),randomUUID()); }
  function stage(id,doc=docs.get(id)) {
    const path=join(file+".approvals",id+"-spec.tmp");
    write(path,doc);
    return ["--publish-approval",id,"spec",digest(path)];
  }
  t.after(async ()=>{
    await stop();
    for (const watcher of watchers) watcher.close();
    fs.rmSync(root,{recursive:true,force:true});
  });
  return {file,lock,queue,auth,sessions,workers,events,calls,reads,gitCalls,starts,runs,signals,io,cwd,approval,docs,project,
    job,parent,worker,complete,land,row,tasks,until,save,entry,start,stop,notify,pulse,stage};
}

function automaticFixture(t) {
  const f=fixture(t);
  const register=f.job;
  f.job=(...args)=>Object.assign(register(...args),{phase:"registered"});
  f.notices=[];
  f.io.announce=event=>f.notices.push(event);
  f.io.openPreparation=()=>{
    const channel=new EventEmitter();
    channel.ref=channel.unref=channel.terminate=()=>{};
    channel.postMessage=job=>setImmediate(()=>{
      let out;
      try {out=prepareRegistered(job,f.io);}
      catch(error){out={id:job.id,key:job.key,reason:error.message};f.notices.push({stack:error.stack?.slice(0,440)});}
      channel.emit("message",out);
    });
    return channel;
  };
  return f;
}

for(const probe of [true,false])test("autonomous registered brief, no operator or prior approval, fresh probe="+probe,timeout,async t=>{
  const f=automaticFixture(t);
  f.job("ready",{approved:false,probe}).status="deferred";
  f.save();
  assert.deepEqual(await f.entry("--configure-auto","prepare"),{ok:true,mode:"prepare"});
  const owner=f.start();
  const early=await Promise.race([owner,f.until(()=>f.row("ready").worker_id || f.notices.some(n=>n.event==="contract_retry"))]);
  assert.equal(early,undefined,JSON.stringify({early,notices:f.notices.slice(-4),task:f.row("ready"),calls:f.calls}));
  assert.deepEqual(f.calls,probe?["probe:ready","ready"]:["ready"],JSON.stringify(f.notices));
  assert.equal(f.row("ready").worker_id,"worker-ready");
  assert.equal(f.row("ready").admission.brief_sha256,digest(f.row("ready").brief));
  assert.equal(read(f.approval("ready")).qa_key.length,64);
  assert.equal(f.starts.length,0);
  await f.stop();
});

test("disabled owner drains the last review and closes refill watchers even if the receipt loses authority",timeout,async t=>{
  const f=automaticFixture(t);
  f.job("A",{approved:false}).status="deferred";
  f.save();
  assert.equal((await f.entry("--configure-auto","auto")).ok,true);
  const watch=fs.watch,open=new Set();
  const intercept=t.mock.method(fs,"watch",(path,...args)=>{
    const watcher=watch(path,...args);
    if(String(path).startsWith(f.file+".")){
      open.add(watcher);
      watcher.once("close",()=>open.delete(watcher));
    }
    return watcher;
  });
  syncBuiltinESMExports();
  const started=Promise.withResolvers(),review=Promise.withResolvers();
  f.io.openCycleJob=job=>{started.resolve(job);return review.promise;};
  try {
    const owner=f.start();
    const before=await Promise.race([f.until(()=>f.row("A")?.worker_id),owner]);
    assert.equal(before,undefined,JSON.stringify({before,notices:f.notices}));
    f.complete("A");f.pulse();
    const job=await Promise.race([started.promise,owner]);
    assert.equal(job.phase,"review",JSON.stringify({job,notices:f.notices,calls:f.calls,status:f.row("A")?.status}));
    assert.ok(open.size>=2);
    write(f.file+".wake.json",{...f.auth,enabled:false});
    f.pulse();
    await new Promise(resolve=>setImmediate(resolve));
    assert.ok(fs.existsSync(f.lock));
    review.resolve({phase:"prepare",reviewed:{run:job.run}});
    const result=await owner;
    assert.equal(result.fault?.reason,"wake_disabled");
    assert.ok(!fs.existsSync(f.lock));
    assert.equal(read(f.file+".cycle/A.json").phase,"review");
    assert.deepEqual(f.calls,["A"]);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(open.size,0,"release must close both watchers on a failed drain");
  }finally{
    review.resolve({retry:true});
    intercept.mock.restore();syncBuiltinESMExports();
    for(const watcher of open)watcher.close();
  }
});

test("one registered owner can start, return, review again, rehearse, publish and release a dependent",timeout,async t=>{
  const f=automaticFixture(t);
  f.job("A",{approved:false}).status="deferred";
  f.job("B",{deps:["A"],approved:false}).status="deferred";
  f.save();
  const calls=[];
  const originalSnapshot=f.io.snapshot;
  f.io.snapshot=(...args)=>{
    const data=originalSnapshot(...args);
    for(const row of data.workers){
      if(row.id!=="worker-A" || row.run_count!==2)continue;
      const worktree_path=f.worker("A").worktree_path,started_at="2026-10-14T23:57:00Z";
      const run_id="run-"+row.id+"-2";
      Object.assign(row,{worktree_path,started_at,claim_count:0,acceptance_event_count:1,
        acceptance_event:{id:27,seq:30,task_id:row.id,run_id,actor:"supervisor"},
        current_run:{id:run_id,task_id:row.id,attempt:2,base_sha:row.base_commit,run_status:"completed",
          worktree_path,branch:"worker/"+row.id,started_at,finished_at:"2026-10-14T23:59:00Z"}});
    }
    return data;
  };
  f.io.openCycleJob=async job=>{
    calls.push([job.id,job.run,job.phase]);
    assert.equal(job.worker,"worker-A");
    if(job.phase==="repair"){
      assert.equal(job.run,1);
      f.complete("A",2);
      return {phase:"observing",next_run:2};
    }
    if(job.phase==="review" && job.run===1)return {phase:"repair",reason:"assertion missing"};
    if(job.phase==="review")return {phase:"prepare",reviewed:{run:job.run}};
    if(job.phase==="prepare")return {phase:"publish",candidate:head};
    assert.equal(job.phase,"publish");
    f.land("A",2,"git_land");
    return {phase:"landed",head};
  };
  assert.equal((await f.entry("--configure-auto","auto")).ok,true);
  const owner=f.start();
  const until=async predicate=>{
    const timeout=Date.now()+12000;
    for(;;){
      if(predicate())return;
      if(Date.now()>timeout)assert.fail(JSON.stringify({calls,issued:f.calls,events:f.notices.slice(-5),
        tasks:f.tasks().map(t=>[t.id,t.status,t.run,t.result?.error])}));
      const early=await Promise.race([owner,new Promise(r=>setTimeout(r,25))]);
      if(early!==undefined && !predicate())assert.fail(JSON.stringify({early,calls,events:f.notices.slice(-5)}));
    }
  };
  await until(()=>f.row("A")?.worker_id);
  assert.ok(!f.row("B").worker_id);
  f.complete("A");
  f.pulse();
  await until(()=>f.row("B")?.worker_id);
  assert.equal(f.row("A").status,"landed");
  assert.deepEqual(f.calls,["A","B"]);
  assert.deepEqual(calls,[["A",1,"review"],["A",1,"repair"],["A",2,"review"],["A",2,"prepare"],["A",2,"publish"]]);
  await f.stop();
});

test("only the actual owner-charged return may move to its next run during an unrelated final proof",async()=>{
  const {reservedReturn}=await import("../queue-isolation.mjs");
  const {task,row}=closedWorker();
  task.status="blocked";
  row.workspace_kind="git_worktree";
  const {id,worktree_path}=row;
  const run=row.run_count+1,started_at="2026-01-03";
  const ids={pid:120,run_host_pid:121};
  const runtime={...ids,branch:row.current_run.branch,checkout:"snapshot",worktree_path,status:"running"};
  const next={...row,...ids,started_at,status:"running",exit_code:null,phase:"command",run_count:run,
    acceptance_results:null,runtime,acceptance_event_count:0,acceptance_event:undefined,
    current_run:{...row.current_run,attempt:run,id:"run-"+id+"-"+run,started_at,run_status:"running",finished_at:null}};
  const cycle={ownsReturn:value=>value===task};
  const check=(a,b,c=cycle)=>reservedReturn(task,[a],[b],c,()=>originalBase);
  assert.ok(check(row,next));
  assert.ok(!check(row,next,null));
  assert.ok(!check(row,next,{ownsReturn:()=>false}));
  const onNewHead={...next,base_commit:originalBase,current_run:{...next.current_run,base_sha:originalBase}};
  assert.ok(check(row,onNewHead));
  assert.ok(!reservedReturn(task,[row],[onNewHead],cycle,()=>head));
  for(const patch of [{claim_count:1},{claimed:1},{cancel_requested_at:"now"},{worker:"devin"},
    {run_count:run+1},{runtime:null},{runtime:{...runtime,checkout:null}},{worktree_path:"F:/wrong"},
    {session_id:"other"},{session_policy_revision:5},{acceptance_event_count:1},{acceptance:"[]"},
    {attention_reason:"lost"},{project_root:"D:/other"},{id:"another"},{landed_head:head}]){
    assert.ok(!check(row,{...next,...patch}),JSON.stringify(patch));
  }
  assert.ok(!check({...row,acceptance_event_count:0},next));
  assert.ok(!reservedReturn(task,[row],[next,next],cycle,()=>head));
});

test("a proved release on another isolated checkout is monotone; a new attempt, claim or hold never is",async()=>{
  const {independentProgress:progress}=await import("../queue-isolation.mjs");
  const {task,row}=closedWorker();
  const {id,run_count:run,worktree_path}=row;
  const ids={pid:120,run_host_pid:121};
  Object.assign(row,ids);
  const runtime={...ids,branch:row.current_run.branch,checkout:"snapshot",worktree_path,status:"running"};
  const writer={...row,status:"running",exit_code:null,phase:"command",acceptance_results:null,runtime,
    acceptance_event_count:0,acceptance_event:undefined,current_run:{...row.current_run,run_status:"running",finished_at:null}};
  const testing={...writer,status:"completed",phase:null,runtime:{...runtime,status:"completed"},
    acceptance_results:JSON.stringify({run,status:"running",passed:null,supervisor_pid:ids.run_host_pid})};
  const event={id:10,actor:"supervisor",task_id:id,run_id:row.current_run.id,event_type:"supervisor.acceptance"};
  assert.ok(progress(task,[writer],[testing]));
  assert.ok(progress(task,[testing],[row],[],[event]));
  assert.ok(progress(task,[writer],[row],[],[event]));
  const review={...event,id:11,actor:"lead",event_type:"lead.review_ok"};
  assert.ok(progress(task,[row],[row],[event],[event,review]));
  const tested={...event,id:13,seq:24,event_type:"supervisor.integration_tested"};
  const receipt={type:tested.event_type,run,base:row.base_commit,checks:1,worker_head:head,worker_tree:head,
    candidate:head,parent:head,tree:head,report_sha256:"e".repeat(64),commands_sha256:"c".repeat(64)};
  tested.payload=JSON.stringify(receipt);
  const prior=[event,review];
  assert.ok(progress(task,[row],[row],prior,[...prior,tested]));
  assert.ok(!progress(task,[row],[{...row,claimed:1}],prior,[...prior,tested]));
  for(const patch of [{id:8},{seq:5},{actor:"lead"},{run_id:"other"},{payload:"broken"},
    {payload:JSON.stringify({...receipt,run:run-1})},{payload:JSON.stringify({...receipt,checks:2})},
    {payload:JSON.stringify({...receipt,base:originalBase})},{event_type:"supervisor.landed"}]){
    assert.ok(!progress(task,[row],[row],prior,[...prior,{...tested,...patch}]),JSON.stringify(patch));
  }
  assert.ok(!progress(task,[row],[row],[event],[event,{...review,event_type:"lead.hold"}]));
  assert.ok(!progress(task,[row],[writer]));
  assert.ok(!progress(task,[writer],[row]));
  for(const change of [{phase:"editing"},{pid:122},{claimed:1},{run_count:3},{base_commit:"b".repeat(40)},
    {attention_reason:"two_stall"},{landed_head:"b".repeat(40)},{worktree_path:"F:/different"},{runtime:null},
    {runtime:{...testing.runtime,checkout:"substituted"}},{owned_paths:["other"]}]){
    assert.equal(progress(task,[writer],[{...testing,...change}]),false,JSON.stringify(change));
  }
});

test("autonomous rebind proves old and new blobs before probing a descendant, preserves the input",timeout,async t=>{
  const f=automaticFixture(t),path=join(f.cwd,"tracked.txt");
  fs.writeFileSync(path,"base");
  const task=f.job("tracked",{approved:false,probe:true,pin:true,context:[path]});
  task.status="deferred";
  const plan=read(task.brief);
  plan.workspace.base_ref=originalBase;
  write(task.brief,plan);
  const before=digest(task.brief);
  fs.writeFileSync(path,"committed edit");
  const git=f.io.git;
  f.io.git=(cwd,args)=>{
    if(args[0]!=="cat-file")return git(cwd,args);
    assert.ok(args[2].endsWith(":tracked.txt"));
    return {status:0,stdout:Buffer.from(args[2].startsWith(originalBase)?"base":"committed edit")};
  };
  const cli=f.io.cli;
  const observed=[];
  f.io.cli=(tool,args)=>{
    if(["create_worker","preflight_worker"].includes(tool))observed.push([tool,args.context.files[0].sha256]);
    return cli(tool,args);
  };
  f.save();
  await f.entry("--configure-auto","prepare");
  const run=f.start();
  await Promise.race([run,f.until(()=>f.row(task.id).worker_id)]);
  assert.deepEqual(observed,[["preflight_worker",digest(path)],["create_worker",digest(path)]],JSON.stringify(f.notices.slice(-3)));
  assert.equal(digest(task.brief),before);
  const doc=read(f.approval(task.id));
  assert.deepEqual(doc.refresh.pins,[{index:0,from:plan.context.files[0].sha256,to:digest(path)}]);
  await f.stop();
});

test("autonomous author gets a new probe for changed ancestor content, never for a dirty checkout",timeout,async t=>{
  const f=automaticFixture(t);
  const task=f.job("descendant",{approved:false,probe:true});
  task.status="deferred";
  const plan=read(task.brief);
  plan.workspace.base_ref=originalBase;
  write(task.brief,plan);
  const git=f.io.git;
  let clean=false;
  f.io.git=(cwd,args)=>{
    if(args.includes("--quiet") && args.includes(originalBase) && args.includes(head))return {status:1,stdout:""};
    if(args.includes("--quiet") && !args.includes("--cached") && !clean)return {status:1,stdout:""};
    return git(cwd,args);
  };
  const retry=Promise.withResolvers();
  const announce=f.io.announce;
  f.io.announce=event=>{
    announce(event);
    if(event.event==="contract_retry")retry.resolve(event.reason);
  };
  f.save();
  await f.entry("--configure-auto","prepare");
  const owner=f.start();
  assert.equal(await Promise.race([retry.promise,owner]),"refresh_tree_changed");
  assert(!fs.existsSync(f.approval(task.id)));
  assert.deepEqual(f.calls,[]);
  clean=true;
  f.pulse();
  await Promise.race([f.until(()=>f.row(task.id).worker_id),owner]);
  assert.deepEqual(f.calls,["probe:descendant","descendant"]);
  assert.equal(f.row(task.id).base_commit,head);
  await f.stop();
});

test("autonomous preparation cannot rewrite a refusal or an altered pinned input",timeout,async t=>{
  const f=automaticFixture(t);
  const context=join(f.cwd,"context");
  fs.writeFileSync(context,"before");
  f.job("denied",{approved:false,probe:true}).status="deferred";
  write(f.approval("denied"),{approved:false,id:"denied"});
  f.job("drift",{approved:false,probe:true,context:[context],pin:true}).status="deferred";
  fs.writeFileSync(context,"after");
  f.job("ready",{approved:false}).status="deferred";
  f.save();
  await f.entry("--configure-auto","prepare");
  const owner=f.start();
  const early=await Promise.race([owner,f.until(()=>f.row("ready").worker_id)]);
  assert.equal(early,undefined,JSON.stringify(early));
  assert.deepEqual(f.calls,["ready"]);
  assert.deepEqual(read(f.approval("denied")),{approved:false,id:"denied"});
  assert(!fs.existsSync(f.approval("drift")));
  await f.stop();
});

test("owner keeps signed review routing but sends only worker inputs to create_worker",timeout,async t=>{
  const f=fixture(t);
  const task=f.job("routing");
  const meta={review_effort:"medium",review_model:"gpt-6.3-astra",review_runner:"codex",review_profile:"complex"};
  const original={...read(task.brief),...meta};
  write(task.brief,original);
  const doc=f.docs.get(task.id);
  doc.brief_sha256=digest(task.brief);
  write(f.approval(task.id),doc);
  const cli=f.io.cli;
  let sent;
  f.io.cli=(tool,args)=>{
    if(tool==="create_worker") sent=args;
    return cli(tool,args);
  };
  f.save();
  f.start();
  await f.until(()=>f.row(task.id).worker_id);
  assert.deepEqual(f.calls,[task.id]);
  assert.deepEqual(read(task.brief),original);
  for(const key of Object.keys(meta)) assert.ok(!Object.hasOwn(sent,key));
  assert.deepEqual({...sent,...meta},original);
});

test("an active neighbour can edit and run commands without starving the next slot",()=>{
  const row={id:"worker-A",status:"running",phase:"editing",run_count:2,base_commit:base,exit_code:null,
    runtime:{pid:123,run_host_pid:234,worktree_path:"worktree-A"},
    current_run:{id:"run-worker-A-2",task_id:"worker-A",attempt:2,run_status:"running",finished_at:null,base_sha:base}};
  const next={...row,phase:"command"};
  assert.ok(sameReservation([row],[next]));
  assert.ok(sameReservation([row],[{...row,phase:"thinking"}]));
  for (const change of [{phase:"acceptance"},{status:"completed"},{run_count:3},{exit_code:0},
    {runtime:null},{runtime:{...row.runtime,pid:345}},{current_run:null},{claim_stamp:"different"},
    {current_run:{...row.current_run,finished_at:new Date().toISOString()}},{acceptance_results:"{}"},
    {landed_head:head},{base_commit:head},{owned_paths:["new.txt"]}]) {
    assert.equal(sameReservation([row],[{...next,...change}]),false);
  }
  assert.ok(!sameReservation([row],[]));
  assert.ok(!sameReservation([row],[next,next]));
  assert.ok(!sameReservation([{...row,runtime:null}],[{...next,runtime:null}]));
});

test("rolling release is acknowledged before the next graph scan",timeout,async t=>{
  const f=fixture(t);
  f.parent("A");
  f.job("waiting",{approved:false,deps:["A"]}).status="deferred";
  const snapshot=f.io.snapshot;
  const seen=[];
  f.io.snapshot=ids=>{
    if (seen.length) seen.push(read(f.file).auto_bases?.length);
    return snapshot(ids);
  };
  f.save();
  f.start();
  await f.until(()=>fs.existsSync(f.file+".qa") && fs.existsSync(f.lock));
  const lock=await holdBase(f.file,f.cwd);
  assert.equal(lock.phase,"held");
  seen.push("release");
  const reply=await releaseBase(f.file,f.cwd,lock.lease);
  assert.equal(reply.phase,"released");
  await f.until(()=>seen.length>1);
  assert.equal(seen[1],0);
  assert.deepEqual(f.calls,[]);
});

test("real owner exit at 3/3 then synchronous manual land wakes one of 50 pending once",timeout,async t=>{
  const f=fixture(t);
  for (const id of ["A","B","C"]) f.parent(id);
  for (let i=0;i<50;i++) f.job("next"+i);
  f.save();
  const first=f.start();
  await f.until(()=>fs.existsSync(f.file+".qa"));
  await f.stop();
  assert.equal((await first).error,"auto_stopped");
  assert.equal(fs.existsSync(f.lock),false);
  assert.equal(f.tasks().filter(t=>t.status==="pending").length,50);
  assert.equal(f.notify("A"),0);
  f.land("A");
  assert.equal(f.notify("A"),1);
  f.notify("A");
  await f.until(()=>f.row("next0").worker_id);
  assert.equal(f.notify("A"),0);
  assert.equal(f.starts.length,1);
  assert.deepEqual(f.calls,["next0"]);
  const count=status=>f.tasks().filter(t=>t.status===status).length;
  assert.deepEqual(["done","landed","pending","running"].map(count),[2,1,49,1]);
  assert.equal(f.row("next0").worker_id,"worker-next0");
  assert.equal((await f.entry()).error,"dispatcher_lock_exists");
  await f.stop();
  assert.equal(fs.existsSync(f.lock),false);
  assert.equal(f.notify("A"),0);
  assert.equal(f.starts.length,1);
});

test("a review landing at the final pre-send fence refreshes the queue without losing a create reply",timeout,async t=>{
  const f=fixture(t);
  const diagnostics=[];
  f.io.announce=event=>diagnostics.push(event);
  f.parent("review");
  f.job("ready");
  f.save();
  const snapshot=f.io.snapshot;
  let raced=false;
  f.io.snapshot=ids=>{
    if (!raced && ids.includes("worker-review") && f.row("ready").status==="issuing") {
      raced=true;
      f.land("review");
    }
    return snapshot(ids);
  };
  const owner=f.start();
  const early=await Promise.race([owner,f.until(()=>f.row("ready").worker_id)]);
  assert.equal(raced,true);
  assert.equal(early,undefined,JSON.stringify(early));
  assert.equal(f.row("review").status,"landed");
  assert.equal(f.row("ready").worker_id,"worker-ready");
  assert.deepEqual(f.calls,["ready"]);
  assert.ok(diagnostics.some(e=>e.event==="reservation_changed" && e.worker_id==="worker-review" &&
    e.id==="ready" && e.receipts_changed && !("payload" in e)));
  assert.ok(diagnostics.some(e=>e.event==="create_deferred" && e.id==="ready" &&
    e.commit==="before_send" && e.proof==="reservation_changed"));
  await f.stop();
});

test("replay skips Git only for an exact consumed notification, not for fresh landing evidence",t=>{
  const f=fixture(t);
  f.parent("A");
  f.save();
  f.land("A");
  write(f.lock,{pid:process.pid,token:randomUUID()});
  assert.equal(f.notify("A"),1);
  const dir=f.file+".wake";
  const name=fs.readdirSync(dir).find(name=>name.endsWith(".pending"));
  const pending=join(dir,name);
  const consumed=pending.replace(/\.pending$/,".consumed");
  fs.renameSync(pending,consumed);
  const bytes=fs.readFileSync(consumed);
  f.gitCalls.length=0;
  assert.equal(f.notify("A"),0);
  assert.equal(f.gitCalls.length,0);
  assert.equal(landEvent(permission(f.file),"worker-A",f.io).run,1);
  assert.ok(f.gitCalls.some(args=>args.includes("--raw")));

  // A different receipt, an unresolved signal, or a new current attempt
  // must never take the replay shortcut.
  fs.writeFileSync(consumed,Buffer.concat([bytes,Buffer.from("\n")]));
  f.gitCalls.length=0;
  f.notify("A");
  assert.ok(f.gitCalls.length>0);
  fs.writeFileSync(consumed,bytes);
  fs.writeFileSync(pending,bytes);
  f.gitCalls.length=0;
  f.notify("A");
  assert.ok(f.gitCalls.length>0);
  fs.unlinkSync(pending);
  f.land("A",2);
  f.gitCalls.length=0;
  assert.equal(f.notify("A"),1);
  assert.ok(f.gitCalls.length>0);
  assert.equal(fs.readdirSync(dir).filter(n=>n.endsWith(".pending")).length,1);
});

for (const [state,hot,missed] of [["blocked",true,false],["failed",false,false],["failed",true,true]]) {
  test(state+" r1 -> same worker r2, hot="+hot+" missed="+missed,timeout,async t=>{
    const f=fixture(t);
    const old=f.parent("base",state);
    f.job("child",{deps:["base"],probe:true});
    f.save();
    let lock;
    if (hot) {
      f.start();
      await f.until(()=>fs.existsSync(f.file+".qa"));
      lock=read(f.lock);
    }
    f.land("base",1);
    assert.equal(f.notify("base"),0);
    assert.deepEqual(f.row("base"),old);
    f.worker("base").base_commit=base;
    f.land("base",2,missed ? "git_land" : "manual_integration");
    if (!missed) assert.equal(f.notify("base"),1);
    await f.until(()=>f.row("child").worker_id);
    const parent=f.row("base");
    assert.equal(parent.result.run,2);
    assert.equal(parent.base_commit,base);
    assert.equal(parent.history[0].base_commit,originalBase);
    assert.equal(parent.result.acceptance.configured,true);
    assert.deepEqual(parent.result.acceptance.commands,["verify base"]);
    assert.equal(parent.result.acceptance.checks[0].exit_code,0);
    assert.deepEqual(parent.history[0].result,old.result);
    assert.equal(parent.worker_id,old.worker_id);
    if (hot) assert.deepEqual(read(f.lock),lock);
    assert.equal(f.starts.length,hot ? 0 : 1);
    assert.equal(f.notify("base"),0);
    assert.deepEqual(f.calls,["probe:child","child"]);
  });
}

test("hot rolling observer retires r1 only for a proven same-base terminal r2",timeout,async t=>{
  const f=fixture(t);
  f.job("interrupted");
  f.job("child",{deps:["interrupted"]});
  f.save();
  const snapshot=f.io.snapshot;
  f.io.snapshot=ids=>{
    const data=snapshot(ids);
    for(const row of data.workers){
      const w=f.worker("interrupted");
      if(w && row.id===w.id) row.worktree_path=w.worktree_path;
    }
    return data;
  };
  f.start();
  await f.until(()=>f.row("interrupted").worker_id);
  const lock=read(f.lock),w=f.worker("interrupted");
  // A quota failure followed by a manual resume while the original
  // create promise is still observed. A status alone must not free it.
  f.complete("interrupted",2);
  const run_id="run-"+w.id+"-2",started_at="2026-10-14T23:57:00Z";
  Object.assign(w,{started_at,claim_count:0,acceptance_event_count:0,
    current_run:{id:run_id,attempt:2,task_id:w.id,started_at,base_sha:w.base_commit,
      worktree_path:w.worktree_path,branch:"worker/"+w.id,run_status:"completed",finished_at:"2026-10-14T23:59:00Z"}});
  f.pulse();
  await f.until(()=>read(f.file).recovery_holds?.some(h=>h.id==="interrupted" && h.reason==="attempt_unverified"));
  assert.equal(f.row("interrupted").run,1);
  w.acceptance_event_count=1;
  w.acceptance_event={actor:"supervisor",id:10,seq:20,task_id:w.id,run_id};
  f.pulse();
  await f.until(()=>f.row("interrupted").status==="done");
  const task=f.row("interrupted");
  assert.equal(task.run,2);
  assert.equal(task.result.run,2);
  assert.equal(task.history.at(-1).run,1);
  assert.equal(task.worker_id,w.id);
  assert.equal(task.result.acceptance.run,2);
  assert.deepEqual(f.calls,["interrupted"]);
  assert.deepEqual(read(f.lock),lock);
  assert.equal(f.row("child").worker_id,undefined);
  await f.stop();
});

test("manual r2 on a descendant preserves the original probe receipt and releases a re-probed child",timeout,async t=>{
  const f=fixture(t,{sibling:true});
  f.job("parent",{probe:true});
  f.job("child",{deps:["parent"],probe:true});
  const git=f.io.git;
  let tip=head;
  f.io.git=(cwd,args)=>args[0]==="rev-parse" && args[1]==="HEAD" ? {status:0,stdout:tip} : git(cwd,args);
  f.save();
  f.start();
  await f.until(()=>f.row("parent").worker_id);
  const receipt=f.row("parent").admission;
  assert.ok(receipt.probe_key);
  const worker=f.worker("parent");
  f.complete("parent");
  worker.acceptance_results.status="failed";
  worker.acceptance_results.passed=false;
  worker.acceptance_results.checks[0].exit_code=1;
  f.pulse();
  await f.until(()=>f.row("parent").status==="blocked");
  worker.base_commit=base;
  tip="c".repeat(40);
  f.land("parent",2,"manual_integration",tip);
  assert.equal(f.notify("parent"),1);
  await f.until(()=>f.row("child").worker_id);
  const parent=f.row("parent");
  assert.deepEqual(parent.admission,receipt);
  assert.equal(parent.history[0].result.acceptance.status,"failed");
  assert.equal(parent.result.run,2);
  assert.equal(parent.base_commit,base);
  assert.equal(f.row("child").base_commit,tip);
  assert.deepEqual(f.calls,["probe:parent","parent","probe:child","child"]);
  assert.ok(f.gitCalls.some(args=>args.join(" ")==="merge-base --is-ancestor "+head+" "+base));
});

test("untrusted events, policies, projects and broken evidence cannot wake or consume a landing",timeout,t=>{
  const f=fixture(t);
  const original=f.parent("base","blocked");
  const other=f.project("other","two");
  f.job("child",{deps:["base"]});
  f.save();
  f.land("base",2);
  const w=f.worker("base"),event=f.events[0],a=w.acceptance_results;
  for (const [object,key,value] of [
    [w,"id","different"],[w,"project_root",other],[w,"session_id","two"],[w,"session_policy_revision",8],
    [w,"status","running"],[w,"run_count",1],[w,"claimed",1],[w,"exit_code",1],[w,"phase","rework"],
    [w,"landed_head","b".repeat(40)],[w,"landed_branch","wrong"],[event,"actor","user"],[event,"run_id","run-worker-base-1"],
    [event,"payload",{}],[event.payload,"target",null],[event.payload,"target",other],
    [event.payload.manual_integration,"worker","wrong"],[event.payload.manual_integration,"worker",w.id],
    [event.payload.manual_integration,"evidence",""],[event.payload.manual_integration,"evidence"," "],
    [event.payload.manual_integration,"base",base],[event.payload.manual_integration,"acceptance","failed"],
    [event.payload,"already_landed",[]],[event.payload,"already_landed",[base]],
    [w,"attention_reason","lead_hold"],[w,"acceptance",[]],[w,"acceptance",{commands:["verify base"]}],
    [w,"acceptance",["other"]],[a,"passed",false],[a,"status","failed"],
    [a,"run",1],[a,"stale",true],[a,"checks",[]],[a.checks[0],"exit_code",1],[a,"commands",["other"]],
    [f.sessions[0],"approval_state","waiting_user"],[f.sessions[0],"policy_revision",8],
    [f.io,"snapshot",()=>{ throw Error("offline"); }]
  ]) {
    const old=object[key];
    object[key]=value;
    assert.equal(f.notify("base"),0,key);
    object[key]=old;
  }
  const git=f.io.git;
  const otherCheckpoint=checkpoint("other-worker");
  event.payload.manual_integration.worker=otherCheckpoint;
  event.payload.already_landed=[base,otherCheckpoint];
  assert.equal(f.notify("base"),0);
  event.payload.manual_integration.worker=checkpoint(w.id);
  event.payload.already_landed=[base,checkpoint(w.id)];
  for (const pair of [[w.base_commit,checkpoint(w.id)],[w.base_commit,head],[head,head]]) {
    f.io.git=(cwd,args)=>args[0]==="merge-base" && args[2]===pair[0] && args[3]===pair[1]
      ? {status:1} : git(cwd,args);
    assert.equal(f.notify("base"),0);
  }
  f.io.git=git;
  for (const change of [{enabled:false},{bindings:[]},{queue:f.file+"/../queue.json"},{command:"other"},
    {bindings:[...f.auth.bindings,f.auth.bindings[0]]}]) {
    write(f.file+".wake.json",{...f.auth,...change});
    assert.equal(f.notify("base"),0);
  }
  assert.deepEqual(f.row("base"),original);
  assert.deepEqual(f.starts,[]);
  assert.deepEqual(f.calls,[]);
});

test("manual wake fails closed on unsafe paths, incomplete transfers, Git errors and unrelated last commit",timeout,t=>{
  const f=fixture(t);
  const original=f.parent("source","blocked");
  f.job("first",{deps:["source"]});
  f.job("second",{deps:["source"]});
  f.save();
  const source=f.worker("source");
  source.base_commit=base;
  f.land("source",2);
  const git=f.io.git;
  const names=args=>args.includes("--name-only");
  const worker=args=>args.includes("--raw") && args[9]===checkpoint(source.id);
  const landed=args=>args.includes("--raw") && args[9]===head;
  const log=args=>args[1]==="log";
  const omitted=manualDelta.split("\0").slice(0,2).join("\0")+"\0";
  const failures=[
    ["empty",names,{stdout:""}],
    ["unterminated",names,{stdout:deltaPaths.join("\0")}],
    ["truncated at boundary",names,{stdout:deltaPaths[0]+"\0"}],
    ["bad encoding",names,{stdout:Buffer.from([0xff,0])}],
    ["reported truncation",names,{truncated:true}],
    ["missing worker delta",worker,{stdout:""}],
    ["incomplete worker delta",worker,{stdout:omitted}],
    ["unterminated worker delta",worker,{stdout:manualDelta.slice(0,-1)}],
    ["abbreviated object",worker,{stdout:manualDelta.replace(checkpoint("added"),"1234567")}],
    ["invalid deletion",worker,{stdout:manualDelta.replace("100644 000000","100644 100644")}],
    ["partial transfer",landed,{stdout:omitted}],
    ["changed bytes",landed,{stdout:manualDelta.replace(checkpoint("added"),checkpoint("other"))}],
    ["executable bit lost",landed,{stdout:manualDelta.replace("100755","100644")}],
    ["missing deletion",landed,{stdout:manualDelta.split("\0").filter((_,i)=>i!==2 && i!==3).join("\0")}],
    ["wrong path",landed,{stdout:manualDelta.replace("old.txt","new.txt")}],
    ["wrong landing",log,{stdout:originalBase+"\n"}],
    ["no first parent",log,{stdout:""}]
  ];
  for (const path of ["../escape","/absolute","drive:stream","dir\\file",".git/config","a//b","a/./b","a\nb","aux.txt"])
    failures.push(["unsafe path",names,{stdout:path+"\0"}]);
  for (const stage of [names,worker,landed,log]) {
    failures.push(["nonzero exit",stage,{status:128}],["signal",stage,{signal:"SIGTERM"}],
      ["process failure",stage,{error:Error("unavailable")}]);
  }
  for (const [label,matches,patch] of failures) {
    let reached=false;
    const before=f.gitCalls.length;
    f.io.git=(cwd,args)=>{
      const reply=git(cwd,args);
      if (!matches(args)) return reply;
      reached=true;
      return {...reply,...patch};
    };
    assert.equal(f.notify("source"),0,label);
    assert.equal(reached,true,label);
    if (label==="unsafe path") assert.equal(f.gitCalls.slice(before).some(args=>args.includes("--raw")),false);
    if (matches===worker) assert.equal(f.gitCalls.slice(before).some(landed),false,label);
  }
  assert.deepEqual(f.row("source"),original);
  assert.deepEqual(f.starts,[]);
  assert.deepEqual(f.calls,[]);
});

test("rolling dispatches a dependent when CLI and SQL present the same checks with different metadata",timeout,async t=>{
  const f=fixture(t);
  f.parent("base");
  f.land("base");
  Object.assign(f.worker("base").acceptance_results,{
    started_at:"2026-10-14T23:55:00Z",finished_at:"2026-10-14T23:56:00Z"
  });
  const cli=f.io.cli;
  f.io.cli=(tool,args)=>{
    const reply=cli(tool,args);
    if (tool==="get_worker" && args.task_id==="worker-base") {
      const acceptance=reply.result.acceptance;
      delete acceptance.started_at;
      delete acceptance.finished_at;
      Object.assign(acceptance,{error:null,stale:false,next_step:"read the diff"});
    }
    return reply;
  };
  f.job("child",{deps:["base"],probe:true});
  f.save();
  f.start();
  await f.until(()=>f.row("child").worker_id);
  assert.deepEqual(f.calls,["probe:child","child"]);
  assert.equal(f.row("base").result.acceptance.run,1);
});

test("SQL does not fill missing or stale proof in get_worker, including projected landed r1",timeout,async t=>{
  const f=fixture(t);
  const original=f.parent("base");
  Object.assign(original,{status:"landed",landed_head:head});
  original.result.acceptance="passed";
  f.worker("base").base_commit=base;
  f.land("base",2);
  f.job("next",{deps:["base"]});
  f.save();
  const cli=f.io.cli;
  for (const mutate of [
    reply=>{ delete reply.result.acceptance.configured; },
    reply=>{ delete reply.result.acceptance.commands; },
    reply=>{ reply.result.acceptance.commands=["different"]; },
    reply=>{ reply.result.acceptance.run=1; },
    reply=>{ reply.result.acceptance.stale=true; },
    reply=>{ reply.result.acceptance.error="failed to confirm checks"; },
    reply=>{ reply.result.acceptance.checks=[]; },
    reply=>{ reply.result.attention_reason="hold"; },
    reply=>{ reply.status.run_count=1; }
  ]) {
    f.io.cli=(tool,args)=>{
      const reply=cli(tool,args);
      if (args.task_id==="worker-base") mutate(reply);
      return reply;
    };
    const result=await f.entry();
    assert.equal(result.ok,false);
    assert.deepEqual(f.row("base"),original);
    assert.deepEqual(f.calls,[]);
  }
  f.io.cli=cli;
  f.start();
  await f.until(()=>f.row("next").worker_id);
  assert.deepEqual(f.calls,["next"]);
  assert.equal(f.row("base").result.run,2);
});

test("cold owner skips 111 unrelated receipts; only changed dependencies revalidate on idle events",timeout,async t=>{
  const f=fixture(t);
  for (let i=0;i<111;i++) {
    const id="old"+i;
    Object.assign(f.parent(id),{status:"landed",landed_head:head});
    f.land(id);
  }
  for (const id of ["left","right"]) {
    Object.assign(f.parent(id),{status:"landed",landed_head:head});
    f.land(id);
  }
  f.job("waiting",{deps:["left","right"],approved:false});
  f.job("independent");
  f.save();
  const snapshot=f.io.snapshot,git=f.io.git;
  let next,tip=head;
  f.io.snapshot=ids=>{
    if (ids.includes("worker-independent")) next?.resolve();
    return snapshot(ids);
  };
  f.io.git=(project,args)=>args[0]==="rev-parse" && args[1]==="HEAD" ? {status:0,stdout:tip} : git(project,args);
  const counts=()=>["left","right"].map(id=>f.reads.filter(worker=>worker==="worker-"+id).length);
  async function cycle() {
    next=Promise.withResolvers();
    f.pulse();
    await next.promise;
  }
  f.start();
  await f.until(()=>f.row("independent").worker_id);
  assert.deepEqual(counts(),[1,1]);
  const refs=()=>f.gitCalls.filter(args=>args[1]?.startsWith("refs/heads/worker/")).length;
  assert.equal(refs(),2);
  await cycle();
  assert.deepEqual(counts(),[1,1]);
  assert.equal(refs(),2);
  f.worker("left").acceptance_results.finished_at="2026-10-14T23:59:30Z";
  await cycle();
  assert.deepEqual(counts(),[2,1]);
  f.events.at(-1).payload.manual_integration.evidence="updated proof";
  await cycle();
  assert.deepEqual(counts(),[2,2]);
  tip="c".repeat(40);
  await cycle();
  assert.deepEqual(counts(),[3,3]);
  assert.equal(f.reads.some(id=>id.startsWith("worker-old")),false);
  assert.deepEqual(f.calls,["independent"]);
});

test("fail to spawn, stale epoch and retry handoff do not burn the event",timeout,async t=>{
  const f=fixture(t);
  f.parent("base"); f.job("next"); f.save(); f.land("base");
  const start=f.io.start;
  f.io.start=()=>{ throw Error("cannot_start"); };
  assert.equal(f.notify("base"),0);
  f.io.start=(file,key)=>{
    write(file+".wake.json",{...f.auth,epoch:"replaced"});
    start(file,key);
  };
  f.notify("base");
  assert.equal((await f.runs[0]).error,"invalid_handoff");
  assert.deepEqual(f.calls,[]);
  f.save();
  f.io.start=start;
  assert.equal(f.notify("base"),1);
  await f.until(()=>f.row("next").worker_id);
  assert.deepEqual(f.calls,["next"]);
});

test("slow graph scans do not block a ready writer or restore stale QA after registration",t=>{
  const f=fixture(t);
  f.parent("origin","landed");
  f.land("origin");
  const lag=f.job("lag",{approved:false,deps:["origin"]});
  f.job("fresh");
  f.save();
  const auth=permission(f.file);
  const requests=[];
  const lane=new EventEmitter();
  lane.postMessage=request=>requests.push(request);
  lane.terminate=()=>{};
  const scheduler=journalScheduler(auth,{...f.io,backgroundJournal:true,openAuditLane:()=>lane});
  t.after(()=>scheduler.cancel());
  const pass=()=>scheduler.update(f.queue,new Map(),f.sessions,{check(){}},new Set(["origin"]),new Map());
  assert.deepEqual([...pass()],["fresh"]);
  assert.equal(requests.length,1);
  assert.equal(requests[0].id,"lag");
  pass();
  assert.equal(requests.length,1);
  write(lag.brief,{...read(lag.brief),title:"new revision"});
  lane.emit("message",{...requests[0],state:{state:"qa",key:"expired"},event:{id:"lag",key:"expired"}});
  assert.deepEqual([...pass()],["fresh"]);
  assert.equal(requests.length,2);
  assert.notEqual(requests[0].key,requests[1].key);
  const path=join(f.file+".qa",auth.versionHash+".events");
  assert.equal(read(path).events.some(e=>e.key==="expired"),false);
  lane.emit("message",{...requests[1],state:{state:"qa",key:"new"},event:{id:"lag",key:"new"}});
  assert.deepEqual([...pass()],["fresh"]);
  assert.equal(read(path).events.filter(e=>e.key==="new").length,1);
  lane.emit("message",{...requests.at(-1),state:{state:"approved"}});
  assert.deepEqual([...pass()],["fresh"]);
  assert.notEqual(read(path).states.lag.state,"approved");
  assert.equal(f.calls.length,0);
});
test("parallel graph proofs refill out of order without duplicate IDs or stale messages",()=>{
  const channels=[],sent=[];
  const pool=journalPool(()=>{
    const channel=new EventEmitter();
    channels.push(channel);
    channel.postMessage=m=>{channel.msg=m;sent.push(m.id)};
    channel.terminate=()=>{};
    return channel;
  });
  const jobs=Array.from({length:12},(_,i)=>({id:'task'+i,key:'k'+i}));
  const submit=limit=>pool.schedule(jobs,limit,()=>{});
  submit(8);submit(8);
  assert.equal(sent.length,8);
  assert.equal(new Set(sent).size,8);
  const prior=channels[5].msg;
  channels[5].emit("message",{...prior,key:'wrong'});
  assert.equal(pool.take().size,0);
  channels[5].emit("message",prior);
  channels[3].emit("message",channels[3].msg);
  assert.deepEqual([...pool.take().keys()],['task3','task5']);
  jobs.splice(5,1);jobs.splice(3,1);
  submit(8);
  assert.deepEqual(sent.slice(-2),['task8','task9']);
  channels[5].emit("message",prior);
  assert.equal(pool.take().size,0);
  submit(2);assert.equal(sent.length,10);
  channels[0].emit("error",Error("gone"));pool.take();
  assert.equal(pool.failed,false);
  submit(8);
  assert.equal(channels.length,9);
  assert.equal(sent.at(-1),'task0');
  assert.equal(pool.busy,true);
  pool.close();
  assert.equal(pool.busy,false);
});
test("a broken read lane fails over without reserving a writer or accepting late messages",()=>{
  const channel=new EventEmitter();
  channel.postMessage=()=>{};
  channel.terminate=()=>{};
  const lane=journalLane(()=>channel);
  const job={id:"A",key:"key"};
  assert.equal(lane.submit(job),true);
  assert.equal(lane.submit(job),false);
  channel.emit("error",Error("reader failed"));
  channel.emit("message",{...job,state:{state:"approved"}});
  assert.equal(lane.failed,true);
  assert.equal(lane.busy,false);
  assert.equal(lane.take(),undefined);
  lane.close();
});

// A real read transaction on the same snapshot ABI, without touching the host store.
function qaFixture(t,n=3) {
  let db;
  t.after(()=>db?.close());
  const f=fixture(t);
  const input=join(f.cwd,"source.txt");
  fs.writeFileSync(input,"original");
  for (let i=0;i<n;i++) f.job("qa-"+i,{approved:false,context:i ? [] : [input]});
  f.save();
  const auth=permission(f.file), dir=f.file+".qa";
  fs.mkdirSync(dir);
  const path=join(dir,auth.versionHash+".events");
  const log={states:{},events:[]};
  const scan=(proofs=new Map())=>{
    scanJournal(auth,read(f.file),proofs,f.sessions,f.io,new Set(),new Map(),log,new Map());
    write(path,log);
  };
  scan();
  assert.equal(log.events.length,n);
  db=new DatabaseSync(join(f.cwd,"qa-test.sqlite"));
  db.exec("CREATE TABLE source(value TEXT)");
  db.prepare("INSERT INTO source VALUES (?)").run(JSON.stringify(f.io.snapshot([])));
  const snapshot=f.io.snapshot;
  let turn=0;
  const set=value=>db.prepare("UPDATE source SET value=?").run(JSON.stringify(value));
  f.io.snapshot=()=>{
    const source=JSON.parse(db.prepare("SELECT value FROM source").get().value);
    f.change?.(++turn,structuredClone(source),set);
    return source;
  };
  return Object.assign(f,{path,dir,input,log,scan,authHash:auth.versionHash,snapshot,set});
}

test("QA cursor: unrelated heartbeat in 705 rows and journal append leave 52 stable events",timeout,async t=>{
  const f=qaFixture(t,65);
  for (let i=0;i<13;i++) {
    const id="qa-"+i, worker_id="issued-"+i;
    Object.assign(f.queue.tasks[i],{status:"running",worker_id});
    Object.defineProperty(f.log.states,id,{value:{state:"issued",worker_id},enumerable:true,configurable:true});
  }
  for(let i=65;i<705;i++) f.queue.tasks.push({id:"other-"+i,status:"excluded"});
  f.save();
  write(f.path,f.log);
  f.change=turn=>{
    if(turn!==1)return;
    f.queue.tasks[120].updated_at=123;
    f.queue.tasks.pop();
    f.job("next",{approved:false});
    f.save();
    f.scan();
  };
  const first=await f.entry("--wait-qa");
  assert.equal(first.ok,true);
  assert.deepEqual(first.events.map(e=>e.id),Array.from({length:52},(_,i)=>"qa-"+(13+i)));
  const next=await f.entry("--wait-qa","--after",first.cursor);
  assert.deepEqual(next.events.map(e=>e.id),["next"]);
  assert.deepEqual(f.calls,[]);
  assert.deepEqual(f.starts,[]);
});

test("QA cursor: a missing early input survives acknowledgement, restart, replay and cursor damage",timeout,async t=>{
  const f=qaFixture(t);
  const original=[digest(f.file),digest(f.path)];
  fs.writeFileSync(f.input,"changed");
  const first=await f.entry("--wait-qa");
  assert.deepEqual(first.events.map(e=>e.id),["qa-1","qa-2"]);
  assert.deepEqual(await f.entry("--wait-qa"),first);
  assert.deepEqual([digest(f.file),digest(f.path)],original);
  assert.deepEqual(fs.readdirSync(f.file+".approvals"),[]);
  const bookmark=join(f.dir,first.cursor+".cursor");
  assert.ok(fs.existsSync(bookmark));
  const saved=fs.readFileSync(bookmark);
  const resume=()=>f.entry("--wait-qa","--after",first.cursor);
  fs.writeFileSync(f.input,"original");
  const second=await resume();
  assert.deepEqual(second.events.map(e=>e.id),["qa-0"]);
  assert.deepEqual(await resume(),second);
  const waiting=f.start("--wait-qa","--after",second.cursor);
  await f.stop();
  assert.equal((await waiting).error,"qa_stopped");
  const invalid=async()=>{
    const result=await resume();
    assert.equal(result.ok,false);
    assert.equal(result.cursor,first.cursor);
    assert.equal(result.replay,"from_start");
  };
  f.log.events.reverse();
  write(f.path,f.log);
  await invalid();
  f.log.events.reverse();
  write(f.path,f.log);
  const link=bookmark+".alias";
  fs.linkSync(bookmark,link);
  await invalid();
  fs.unlinkSync(link);
  for(const corrupt of [saved.subarray(0,45),'{"v":1,'+saved.toString().slice(1)]) {
    fs.writeFileSync(bookmark,corrupt);
    await invalid();
  }
  fs.unlinkSync(bookmark);
  await invalid();
  assert.equal((await f.entry("--wait-qa")).events.length,3);
  assert.deepEqual(f.calls,[]);
});

test("QA cursor: changed inputs, task revision and signed publication never leak the previous event",timeout,async t=>{
  for (const kind of ["input","revision","approval","reject"]) {
    const f=qaFixture(t);
    f.change=turn=>{
      if (turn!==1) return;
      if (kind==="input") fs.writeFileSync(f.input,"different");
      if (kind==="revision") { f.queue.tasks[0].revision=2; f.save(); }
      if (kind==="approval" || kind==="reject")
        write(f.approval("qa-0"),{...f.docs.get("qa-0"),approved:kind==="approval"});
    };
    const answer=await f.entry("--wait-qa");
    assert.deepEqual(answer.events.map(e=>e.id),["qa-1","qa-2"],kind);
    if(kind==="reject"){
      const rejected=await f.entry("--wait-qa","--after",answer.cursor);
      assert.deepEqual(rejected.events.map(e=>e.id),["qa-0"]);
    }
  }
});

test("QA cursor: one shared graph, direct and transitive SQL changes strand only their consumers",timeout,async t=>{
  for (const [id,field] of [["parent","run_count"],["grandparent","landed_head"]]){
    const f=qaFixture(t,0);
    const proofs=new Map();
    for(const name of ["grandparent","parent"]){
      const row=f.parent(name);
      row.depends_on=name==="parent" ? ["grandparent"] : [];
      f.land(name);
      Object.assign(row,{status:"landed",landed_head:head});
      proofs.set(name,{worker_id:row.worker_id,landed_head:head,run:1});
    }
    for(const name of ["left","right","separate"])
      f.job(name,{approved:false,deps:name==="separate" ? [] : ["parent"]});
    f.save();
    f.scan(proofs);
    assert.equal(f.log.events.length,3);
    const valid=f.snapshot(f.workers.map(w=>w.id));
    f.set(valid);
    f.change=(turn,source,set)=>{
      if(turn!==1)return;
      source.workers.find(w=>w.id==="worker-"+id)[field]=field==="run_count" ? 2 : base;
      set(source);
    };
    const first=await f.entry("--wait-qa");
    assert.deepEqual(first.events.map(e=>e.id),["separate"]);
    assert.deepEqual(f.reads.sort(),["worker-grandparent","worker-parent"]);
    f.set(valid);
    const second=await f.entry("--wait-qa","--after",first.cursor);
    assert.deepEqual(second.events.map(e=>e.id),["left","right"]);
    assert.deepEqual(f.calls,[]);
  }
});

test("QA cursor: publication failure leaves legacy --after replayable without a partial page",timeout,async t=>{
  const f=qaFixture(t,4);
  const first=f.log.events[0];
  const legacy=createHash("sha256").update(JSON.stringify([f.authHash,first.key])).digest("hex");
  const path=f.docs.get("qa-1").brief;
  const bytes=fs.readFileSync(path);
  fs.writeFileSync(path,"{");
  const link=fs.linkSync;
  try{
    fs.linkSync=(src,dest)=>{
      if(dest.endsWith(".cursor"))throw Error("interrupt bookmark publication");
      return link(src,dest);
    };
    syncBuiltinESMExports();
    const result=await f.entry("--wait-qa","--after",legacy);
    assert.equal(result.ok,false);
    assert.equal(result.cursor,legacy);
  }finally{fs.linkSync=link;syncBuiltinESMExports();}
  assert.deepEqual(fs.readdirSync(f.dir),[basename(f.path)]);
  fs.writeFileSync(path,bytes);
  const answer=await f.entry("--wait-qa","--after",legacy);
  assert.deepEqual(answer.events.map(e=>e.id),["qa-1","qa-2","qa-3"]);
  assert.deepEqual(f.calls,[]);
});

test("QA cursor: revoke policy, permission, lease or signal during verification",timeout,async t=>{
  for (const kind of ["sql","epoch","disabled","lease","abort"]) {
    const f=qaFixture(t);
    f.change=(turn,source,set)=>{
      if(turn!==1)return;
      if(kind==="sql"){source.sessions[0].policy_revision=1;set(source);}
      if(kind==="epoch"){f.auth.epoch=randomUUID();f.save();}
      if(kind==="disabled"){f.auth.enabled=false;f.save();}
      if(kind==="lease")write(join(f.dir,f.authHash+".reader"),{token:randomUUID(),pid:process.pid});
      if(kind==="abort")f.signals.at(-1).abort();
    };
    const answer=await f.start("--wait-qa");
    assert.equal(answer.ok,false,kind);
    assert.equal(answer.events,undefined);
    assert.deepEqual(f.calls,[]);
    assert.deepEqual(f.starts,[]);
  }
});

test("QA subscription before land, cursor replay, revision, spec publish after exit and hot conflict release",timeout,async t=>{
  const f=fixture(t,{sibling:true});
  const id="APP-UP-02B",left="APP-UP-02C",right="APP-DEBT-TCPP";
  f.parent(id,"blocked");
  for (const name of [left,right]) f.job(name,{deps:[id],approved:false,owned:"shared.txt"});
  f.save();
  const reader=f.start("--wait-qa");
  assert.equal(fs.existsSync(f.lock),false);
  assert.equal((await f.entry("--wait-qa")).error,"dispatcher_lock_exists");
  assert.equal(f.notify(id),0);
  const integrated="c".repeat(40);
  const parent=f.worker(id);
  parent.base_commit=base;
  f.land(id,2,"manual_integration",integrated);
  assert.equal(fs.existsSync(parent.worktree_path),false);
  assert.equal(f.io.git(f.cwd,["merge-base","--is-ancestor",checkpoint(parent.id),integrated]).status,1);
  assert.equal(f.notify(id),1);
  const batch=await reader;
  assert.equal(batch.ok,true);
  assert.deepEqual(batch.events.map(e=>[e.type,e.id,e.parents[0].run]),[["QA_READY",left,2],["QA_READY",right,2]]);
  assert.deepEqual(batch.events.map(e=>e.parents[0].landed_head),[integrated,integrated]);
  assert.ok(f.gitCalls.some(args=>args.join(" ")==="merge-base --is-ancestor "+integrated+" "+head));
  assert.ok(f.gitCalls.some(args=>args.includes("--raw") && args[9]===integrated));
  assert.equal(f.gitCalls.some(args=>args.includes("--raw") && args[9]===head),false);
  assert.equal(f.notify(id),0);
  assert.deepEqual(await f.entry("--wait-qa"),batch);
  await f.stop();
  assert.equal(fs.existsSync(f.lock),false);
  assert.deepEqual(f.calls,[]);
  const wait=f.start("--wait-qa","--after",batch.cursor);
  const doc=f.docs.get(left);
  fs.appendFileSync(doc.brief," ");
  assert.equal((await f.entry(...f.stage(left))).ok,false);
  doc.brief_sha256=digest(doc.brief);
  write(join(f.cwd,"private-quality.json"),{entries:{[left]:{approved:true}}});
  f.start();
  const newer=await wait;
  assert.deepEqual(newer.events.map(e=>e.id),[left]);
  assert.notEqual(newer.events[0].key,batch.events[0].key);
  await f.stop();
  assert.equal(fs.existsSync(f.lock),false);
  assert.equal((await f.entry("--wait-qa","--after","0".repeat(64))).ok,false);
  for (const wrong of [{},{...doc,approved:false},{...doc,id:right},{...doc,acceptance:{commands:["wrong"]}}])
    assert.equal((await f.entry(...f.stage(left,wrong))).ok,false);
  assert.equal((await f.entry("--publish-approval",left,"../spec","0".repeat(64))).ok,false);
  assert.deepEqual(f.calls,[]);
  const publish=f.stage(left);
  const result=await f.entry(...publish);
  assert.equal(result.published,true,JSON.stringify(result));
  assert.equal(result.delivered,true,JSON.stringify(result));
  await f.until(()=>f.row(left).worker_id);
  assert.equal(f.starts.length,2);
  assert.equal((await f.entry(...publish)).retry,true);
  assert.equal((await f.entry(...f.stage(right))).published,true);
  assert.deepEqual(f.calls,[left]);
  f.complete(left);
  f.pulse();
  await f.until(()=>f.row(left).status==="done");
  f.worker(left).base_commit=base;
  f.land(left,2);
  f.notify(left);
  await f.until(()=>f.row(right).worker_id);
  assert.deepEqual(f.calls,[left,right]);
  assert.equal(f.row(id).history[0].result.run,1);
  assert.equal((await f.entry("--wait-qa","--after",newer.cursor)).finished,true);
  await f.stop();
  assert.equal(fs.existsSync(f.lock),false);
});

function publication(t,count=1,revised=false) {
  const f=fixture(t);
  const id="FK-DRAG-QA";
  const parents=[];
  for (let i=0;i<count;i++) {
    const name="dep"+i;
    const parent=f.parent(name);
    Object.assign(parent,{status:"landed",phase:"landed",landed_head:head});
    if (i>=2) parent.depends_on=["dep"+(i-2)];
    f.land(name,1,"git_land");
    parents.push(parent);
  }
  const input=join(f.cwd,"extra");
  write(input,"signed");
  const task=f.job(id,{deps:parents.slice(-2).map(row=>row.id),approved:false,
    context:revised?[input]:[],pin:revised});
  const doc=f.docs.get(id);
  doc.refresh={allow_descendant:true,probe_commands:["node --version"],inputs:[{path:input,sha256:digest(input)}]};
  const args=f.stage(id);
  const target=f.approval(id);
  const tmp=join(f.file+".approvals",id+"-spec.tmp");
  const decision=join(f.file+".qa",args[3]+".decision");
  const phase=()=>fs.existsSync(target) ? "signal" : fs.existsSync(decision) ? "link" : "decision";
  f.save();
  return {...f,id,parents,task,doc,input,args,target,tmp,decision,phase};
}

test("automatic publication checks the same parent set as admission after a sealed historical overlap",timeout,t=>{
  const f=publication(t,0);
  const row=f.parent("history","blocked");
  row.owned_paths=[...f.task.owned_paths];
  row.status=row.phase="blocked";
  row.result={...row.result,error:"acceptance_stale_base"};
  const landed_at="2026-12-26T20:02:00Z",event_id=27;
  const stamp=createHash("sha256").update(JSON.stringify([row,landed_at,head,"main",event_id])).digest("hex");
  Object.assign(row,{status:"landed",phase:"landed",landed_at,landed_head:head,landed_branch:"main",event_id,
    control_landing:{prior:"blocked",stamp}});
  f.save();
  const inspect=()=>inspectStagedApproval(permission(f.file),f.id,f.args[3],
    {...f.io,automation:{root:()=>({branch:"main"})}},()=>fs.readFileSync(f.tmp));
  const proof=inspect();
  assert.equal(proof.snapshot.view.parents.size,0);
  assert.equal(proof.snapshot.data.workers.length,0);
  row.control_landing.stamp="0".repeat(64);
  f.save();
  assert.throws(inspect,/control_state/);
});

function activeNeighbor(f,name) {
  const task=f.parent(name,"running");
  delete task.result;
  task.phase="coding";
  Object.assign(f.worker(name),{status:"running",phase:"coding",claimed:1,exit_code:null,acceptance_results:null});
  return task;
}

test("709 registrations: independent progress survives decision, link, signal and a single real handoff",timeout,async t=>{
  const f=publication(t);
  const busy=activeNeighbor(f,"busy");
  f.queue.provider_limits.codex=2;
  for (let i=0;i<706;i++) f.queue.tasks.push({id:"archive"+i,runner:"codex",cwd:f.cwd,
    status:"landed",owned_paths:["archive/"+i],worker_id:"old-"+i,landed_head:head,run:1});
  f.save();
  const cli=f.io.cli,start=f.io.start;
  const phases=[],requests=[];
  let dispatching=false;
  f.io.start=(...args)=>{
    dispatching=true;
    return start(...args);
  };
  f.io.cli=(tool,args)=>{
    if (!dispatching) {
      requests.push(args.task_id);
      if (args.task_id==="worker-dep0") {
        phases.push(f.phase());
        const queue=read(f.file);
        const neighbor=queue.tasks.find(row=>row.id===busy.id);
        neighbor.updated_at="tick-"+phases.length;
        neighbor.history=[{run:1,progress:phases.length}];
        queue.independent_flow={counts:{coding:phases.length}};
        queue.tasks.reverse();
        write(f.file,queue);
      }
    }
    return cli(tool,args);
  };
  const result=await f.entry(...f.args);
  assert.deepEqual(phases,["decision","link","signal"]);
  assert.deepEqual(requests,Array(3).fill(["worker-dep0","probe-"+f.id]).flat());
  assert.deepEqual(result,{ok:true,published:true,retry:false,delivered:true});
  await f.until(()=>f.row(f.id).worker_id);
  assert.equal(f.tasks().length,709);
  assert.equal(f.row(busy.id).updated_at,"tick-3");
  assert.equal(f.row(busy.id).history[0].progress,3);
  assert.equal(read(f.file).independent_flow.counts.coding,3);
  assert.equal(f.starts.length,1);
  assert.deepEqual(f.calls,[f.id]);
  assert.equal(f.row(f.id).worker_id,"worker-"+f.id);
  assert.equal(f.row(f.id).admission.approval_sha256,f.args[3]);
  assert.equal(digest(f.target),f.args[3]);
  await f.stop();
  assert.equal((await f.entry(...f.args)).delivered,false);
  assert.equal(f.starts.length,1);
});

test("DRAG: six transitive result reads per proof, with a separate preflight and fresh handoff",timeout,async t=>{
  const f=publication(t,6);
  const cli=f.io.cli;
  const phases={decision:[],link:[],signal:[]};
  const gate=f.file+".dispatcher.gate";
  const started=performance.now();
  let elapsed;
  const start=f.io.start;
  f.io.start=(...args)=>{
    elapsed=performance.now()-started;
    return start(...args);
  };
  f.io.cli=(tool,args)=>{
    if (elapsed===undefined) {
      assert.equal(fs.existsSync(gate),false);
      phases[f.phase()].push([tool,args.task_id,args.include]);
      if (args.task_id==="worker-dep1") {
        const current=read(f.file);
        current.stats={last:f.phase()};
        write(f.file,current);
      }
    }
    return cli(tool,args);
  };
  const result=await f.entry(...f.args);
  assert.equal(result.delivered,true,JSON.stringify(result));
  const expected=f.parents.map(row=>["get_worker",row.worker_id,["status","result"]]);
  expected.push(["get_worker","probe-"+f.id,["status","preflight"]]);
  for (const calls of Object.values(phases)) assert.deepEqual(calls,expected);
  t.diagnostic("DRAG status/result: 6 + 6 + 6; preflight: 1 + 1 + 1; synthetic publish to signal: "+elapsed.toFixed(1)+" ms");
  await f.until(()=>f.row(f.id).worker_id);
  assert.equal(read(f.file).stats.last,"signal");
  assert.deepEqual(f.calls,[f.id]);
});

test("DRAG rejects stale primary facts after the first reply and never carries replies across attempts",timeout,async t=>{
  for (const change of ["run","claim","event","acceptance","commands","target","rights","between"]) {
    const f=publication(t,6);
    const cli=f.io.cli;
    const worker=f.worker("dep0");
    const before=structuredClone(worker);
    const events=structuredClone(f.events);
    let changed=false;
    f.io.cli=(tool,args)=>{
      const reply=structuredClone(cli(tool,args));
      if (!changed && args.task_id==="worker-dep0" && (change!=="between" || f.phase()==="link")) {
        changed=true;
        if (change==="run") worker.run_count++;
        if (change==="claim") worker.claimed=1;
        if (change==="event") f.events.push({...f.events[0],id:999,event_type:"supervisor.acceptance"});
        if (change==="acceptance") worker.acceptance_results.status="running";
        if (change==="commands") worker.acceptance=["different"];
        if (change==="target") f.events[0].payload.target="other";
        if (change==="rights") f.sessions[0].policy_revision=1;
        if (change==="between") worker.acceptance_results.finished_at="2026-10-14T23:59:01Z";
      }
      return reply;
    };
    assert.equal((await f.entry(...f.args)).ok,false,change);
    assert.ok(changed,change);
    assert.equal(fs.existsSync(f.decision),change==="between");
    assert.equal(fs.existsSync(f.target),false);
    assert.equal(digest(f.tmp),f.args[3]);
    assert.deepEqual(f.starts,[]);
    assert.deepEqual(f.calls,[]);
    Object.assign(worker,before);
    f.events.splice(0,f.events.length,...events);
    f.sessions[0].policy_revision=0;
    f.reads.length=0;
    f.io.start=()=>false;
    const retry=await f.entry(...f.args);
    assert.equal(retry.published,true,change);
    assert.equal(retry.delivered,false);
    assert.equal(f.reads.filter(id=>id===worker.id).length,3);
  }
});

test("publication proves landed r2 while the registered parent still shows r1",timeout,async t=>{
  const f=publication(t);
  const parent=f.parents[0];
  parent.result.acceptance="passed";
  f.worker(parent.id).base_commit=base;
  f.land(parent.id,2,"git_land");
  f.save();
  const start=f.io.start;
  let atSignal;
  f.io.start=(...args)=>{
    atSignal=f.row(parent.id);
    return start(...args);
  };
  const result=await f.entry(...f.args);
  assert.deepEqual(result,{ok:true,published:true,retry:false,delivered:true});
  assert.deepEqual(atSignal,parent);
  assert.equal(atSignal.result.run,1);
  await f.until(()=>f.row(f.id).worker_id);
  const installed=f.row(parent.id);
  assert.equal(installed.worker_id,parent.worker_id);
  assert.equal(installed.result.run,2);
  assert.equal(installed.event_id,f.events[1].id);
  assert.deepEqual(installed.history[0].result,parent.result);
  assert.equal(f.row(f.id).admission.approval_sha256,f.args[3]);
  assert.deepEqual(f.calls,[f.id]);
  assert.equal(f.starts.length,1);
});

test("a projected r1 cannot supply missing or changing r2 evidence",timeout,async t=>{
  for (const change of ["event","worker","head","future","reply","commands","new-run"]) {
    const f=publication(t);
    const parent=f.parents[0];
    f.land(parent.id,2,"git_land");
    if (change==="event") f.events.pop();
    if (change==="worker") parent.worker_id="other";
    if (change==="head") parent.landed_head=base;
    if (change==="future") parent.result.run=3;
    if (change==="commands") parent.acceptance={commands:["unrelated"]};
    f.save();
    const cli=f.io.cli;
    let changed=false;
    f.io.cli=(tool,args)=>{
      const reply=structuredClone(cli(tool,args));
      if (args.task_id===parent.worker_id && !changed) {
        if (change==="reply") delete reply.result.acceptance.configured;
        if (change==="new-run") f.land(parent.id,3,"git_land");
        changed=true;
      }
      return reply;
    };
    assert.equal((await f.entry(...f.args)).ok,false,change);
    if (["reply","new-run"].includes(change)) assert.equal(changed,true);
    assert.equal(fs.existsSync(f.decision),false,change);
    assert.equal(fs.existsSync(f.target),false,change);
    assert.equal(digest(f.tmp),f.args[3]);
    assert.deepEqual(f.starts,[]);
    assert.deepEqual(f.calls,[]);
  }
});

async function changeAtGate(t,f,phase,change) {
  const mkdir=fs.mkdirSync;
  const original=fs.readFileSync(f.file);
  let injected=false;
  const intercept=t.mock.method(fs,"mkdirSync",(path,options)=>{
    if (!injected && path===f.file+".dispatcher.gate" && f.phase()===phase) {
      injected=true;
      change();
    }
    return mkdir(path,options);
  });
  syncBuiltinESMExports();
  let result;
  try { result=await f.entry(...f.args); }
  finally { intercept.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(injected,true,phase);
  assert.equal(f.reads.includes("worker-dep0"),true);
  assert.deepEqual(fs.readFileSync(f.file),original);
  assert.equal(fs.existsSync(f.decision),phase!=="decision");
  if (phase==="signal") {
    assert.deepEqual(result,{ok:true,published:true,retry:false,delivered:false});
    assert.equal(digest(f.target),f.args[3]);
    assert.equal(fs.existsSync(f.tmp),false);
    assert.equal(fs.existsSync(f.file+".starting"),false);
  } else {
    assert.equal(result.ok,false,phase);
    assert.equal(fs.existsSync(f.target),false);
    assert.equal(digest(f.tmp),f.args[3]);
  }
  assert.deepEqual(f.starts,[]);
  assert.deepEqual(f.calls,[]);
}

test("the gate rechecks primary facts and signed inputs after waiting, even with byte-identical queue",timeout,async t=>{
  const cases=[
    f=>f.worker("dep0").claimed=1,
    f=>f.worker("dep0").run_count++,
    f=>f.worker("dep0").acceptance_results.stale=true,
    f=>f.sessions[0].approval_state="waiting_user",
    f=>f.sessions[0].policy_revision++,
    f=>f.events[0].payload.target="elsewhere",
    f=>write(f.input,"changed at the gate"),
    f=>fs.appendFileSync(f.task.brief," ")
  ];
  for (const phase of ["decision","link","signal"]) for (const change of cases) {
    const f=publication(t);
    await changeAtGate(t,f,phase,()=>change(f));
  }
});

test("publication SQLite reads acceptance events and fails closed on a busy commit snapshot",timeout,async t=>{
  for (const change of ["acceptance","claim","locked"]) {
    const f=publication(t);
    const database=join(dirname(f.file),"publication.sqlite");
    const db=new DatabaseSync(database);
    try {
      db.exec(`CREATE TABLE sessions(id,approval_state,policy_revision);
        CREATE TABLE tasks(id,worker,project_root,session_id,session_policy_revision,status,phase,run_count,base_commit,
          exit_code,attention_reason,acceptance,acceptance_results,landed_at,landed_head,landed_branch);
        CREATE TABLE run_claims(task_id,owner_pid);
        CREATE TABLE task_events(id,seq,task_id,run_id,actor,event_type,payload);
        INSERT INTO sessions VALUES('one','approved',0);`);
      const worker=f.worker("dep0");
      db.prepare("INSERT INTO tasks VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
        worker.id,worker.worker,worker.project_root,worker.session_id,worker.session_policy_revision,
        worker.status,worker.phase,worker.run_count,worker.base_commit,worker.exit_code,worker.attention_reason,
        JSON.stringify(worker.acceptance),JSON.stringify(worker.acceptance_results),
        worker.landed_at,worker.landed_head,worker.landed_branch);
      const event=f.events[0];
      const insert=db.prepare("INSERT INTO task_events VALUES(?,?,?,?,?,?,?)");
      insert.run(event.id,1,event.task_id,event.run_id,event.actor,event.event_type,JSON.stringify(event.payload));
      f.io.snapshot=(ids,sessions,roots)=>publicationSnapshot(ids,sessions,roots,database);
      await changeAtGate(t,f,"link",()=>{
        if (change==="acceptance") insert.run(2,2,event.task_id,event.run_id,"supervisor","supervisor.acceptance","{}");
        if (change==="claim") db.prepare("INSERT INTO run_claims VALUES(?,?)").run(worker.id,123);
        if (change==="locked") db.exec("BEGIN EXCLUSIVE");
      });
    } finally { db.close(); }
  }
});

test("publication fences the real owner rename, not beforeRename or slow proof, and recovers a partial decision",timeout,async t=>{
  const f=publication(t);
  const busy=activeNeighbor(f,"busy");
  f.queue.provider_limits.codex=2;
  f.save();
  const gate=f.file+".dispatcher.gate";
  const cli=f.io.cli;
  const mkdir=fs.mkdirSync,rename=fs.renameSync,link=fs.linkSync;
  let slowSave=false,lastSave=false,failed=false,linked=false;
  const saves=[];
  const moves=t.mock.method(fs,"renameSync",(from,to)=>{
    if (to===f.file) saves.push(fs.existsSync(gate));
    return rename(from,to);
  });
  const links=t.mock.method(fs,"linkSync",(from,to)=>{
    if (to===f.target) linked=fs.existsSync(gate);
    return link(from,to);
  });
  syncBuiltinESMExports();
  try {
    await exclusiveQueue(f.file,(file,owner)=>{
      const queue=read(file);
      const save=()=>saveQueue(file,queue,owner,()=>assert.equal(fs.existsSync(gate),false));
      f.io.cli=(tool,args)=>{
        if (!slowSave && args.task_id==="worker-dep0") {
          slowSave=true;
          queue.tasks.find(row=>row.id===busy.id).progress=42;
          save();
        }
        return cli(tool,args);
      };
      const intercept=t.mock.method(fs,"mkdirSync",(path,options)=>{
        if (path===gate && f.phase()==="link" && !lastSave) {
          lastSave=true;
          queue.tasks.find(row=>row.id===f.id).lane="changed-at-commit";
          save();
        }
        return mkdir(path,options);
      });
      syncBuiltinESMExports();
      const attempt=f.entry(...f.args);
      intercept.mock.restore();
      syncBuiltinESMExports();
      assert.ok(slowSave && lastSave);
      assert.equal(f.row(busy.id).progress,42);
      assert.equal(f.row(f.id).lane,"changed-at-commit");
      assert.equal(fs.existsSync(f.target),false);
      delete queue.tasks.find(row=>row.id===f.id).lane;
      save();
      return attempt.then(result=>assert.equal(result.ok,false));
    });
    assert.deepEqual(saves,[true,true,true]);
    const receipt=read(f.decision);
    f.io.cli=cli;
    const unavailable=t.mock.method(fs,"mkdirSync",(path,options)=>{
      if (path===gate) {
        failed=true;
        throw Object.assign(Error("gate unavailable"),{code:"EACCES"});
      }
      return mkdir(path,options);
    });
    syncBuiltinESMExports();
    try { assert.equal((await f.entry(...f.args)).ok,false); }
    finally { unavailable.mock.restore(); syncBuiltinESMExports(); }
    assert.equal(failed,true);
    assert.equal(digest(f.tmp),f.args[3]);
    assert.equal(fs.existsSync(f.target),false);
    assert.deepEqual(f.starts,[]);
    const start=f.io.start;
    f.io.start=()=>false;
    assert.deepEqual(await f.entry(...f.args),{ok:true,published:true,retry:false,delivered:false});
    assert.equal(linked,true);
    assert.equal(fs.existsSync(f.tmp),false);
    assert.equal(fs.existsSync(f.file+".starting"),false);
    assert.deepEqual(f.calls,[]);
    assert.deepEqual(read(f.decision),receipt);
    f.io.start=start;
    assert.deepEqual(await f.entry(...f.args),{ok:true,published:true,retry:true,delivered:true});
    await f.until(()=>f.row(f.id).worker_id);
    assert.equal(f.starts.length,1);
    assert.equal(f.row(busy.id).progress,42);
    assert.deepEqual(f.calls,[f.id]);
  } finally {
    moves.mock.restore();
    links.mock.restore();
    syncBuiltinESMExports();
  }
});

test("a changed registration, edge, right, signed input or original stage cannot cross either commit",timeout,async t=>{
  const cases={
    seed:f=>fs.appendFileSync(f.task.brief," "),
    input:f=>write(f.input,"other"),
    stage:f=>fs.appendFileSync(f.tmp," "),
    final:f=>write(f.target,{foreign:true}),
    status:f=>f.task.status="deferred",
    phase:f=>f.task.phase="other",
    owned:f=>delete f.task.owned_paths,
    reads:f=>f.task.read_paths=["extra"],
    acceptance:f=>f.task.acceptance={commands:["new"]},
    revision:f=>f.task.revision="next",
    policy:f=>f.queue.policy={revision:1},
    epoch:f=>f.auth.epoch=randomUUID(),
    binding:f=>f.auth.bindings[0].task_ids=["other"],
    session:f=>f.sessions[0].approval_state="waiting_user",
    excluded:f=>f.task.meta={dispatchable:false},
    claim:f=>f.task.extra={claim:{kind:"starting"}},
    admission:f=>f.task.admission=null,
    history:f=>f.task.admission_history=[],
    worker:f=>f.task.worker_id="different",
    followup:f=>f.task.followup_of="worker-dep0",
    probe:f=>f.queue.deferred_probes=[{id:f.id,state:"claimed",key:f.args[3],identity:f.args[3],
      contract_hash:f.args[3],commands:f.args[3],profile:f.args[3]}],
    parent:f=>f.queue.tasks.shift(),
    run:f=>f.parents[0].run++,
    receipt:f=>f.parents[0].admission={approval_sha256:f.args[3]},
    duplicate:f=>f.queue.tasks.push({...f.parents[0],id:"clone"}),
    cycle:f=>f.parents[0].depends_on=[f.id],
    edge:f=>f.parents[1].depends_on=["dep0"],
    ambiguous:f=>f.parents[1].depends_on=["dep0","dep0"],
    invalid:f=>f.queue.tasks.push({id:"bad..name",status:"pending"}),
    alias:f=>f.queue.tasks.push({id:"fk-drag-qa",status:"pending"}),
    head:f=>{ f.currentHead=base; }
  };
  for (const phase of ["decision","link"]) for (const [name,change] of Object.entries(cases)) {
    const f=publication(t,2);
    const cli=f.io.cli,git=f.io.git;
    let changed=false;
    f.io.git=(cwd,args)=>f.currentHead && args[1]==="HEAD" ? {status:0,stdout:f.currentHead} : git(cwd,args);
    f.io.cli=(tool,args)=>{
      const reply=cli(tool,args);
      if (!changed && args.task_id==="probe-"+f.id && f.phase()===phase) {
        changed=true;
        change(f);
        f.save();
      }
      return reply;
    };
    const result=await f.entry(...f.args);
    const label=phase+" "+name;
    assert.ok(changed,label);
    assert.equal(result.ok,false,label);
    assert.equal(fs.existsSync(f.decision),phase==="link",label);
    if (name==="final") assert.deepEqual(read(f.target),{foreign:true});
    else assert.equal(fs.existsSync(f.target),false,label);
    assert.equal(fs.existsSync(f.tmp),true,label);
    assert.deepEqual(f.calls,[],label);
    assert.deepEqual(f.starts,[],label);
    if (phase==="link" && name==="revision") {
      const decision=read(f.decision);
      assert.equal((await f.entry(...f.args)).ok,false);
      assert.deepEqual(read(f.decision),decision);
      assert.equal(fs.existsSync(f.target),false);
    }
  }
});

test("stale evidence at signal leaves the published bytes intact but cannot issue",timeout,async t=>{
  const f=publication(t);
  const cli=f.io.cli;
  let changed=false;
  f.io.cli=(tool,args)=>{
    if (f.phase()==="signal" && args.task_id==="probe-"+f.id) {
      changed=true;
      write(f.input,"replaced");
    }
    return cli(tool,args);
  };
  assert.deepEqual(await f.entry(...f.args),{ok:true,published:true,retry:false,delivered:false});
  assert.equal(changed,true);
  assert.equal(digest(f.target),f.args[3]);
  assert.equal(fs.existsSync(f.tmp),false);
  assert.deepEqual(f.starts,[]);
  await f.entry();
  assert.deepEqual(f.calls,[]);
  assert.equal(f.row(f.id).worker_id,undefined);
});

test("new writer intersects a signed read: retry publishes but only proven release permits issue",timeout,async t=>{
  const f=publication(t);
  f.queue.provider_limits.codex=2;
  f.save();
  const cli=f.io.cli;
  let added=false;
  f.io.cli=(tool,args)=>{
    if (!added && args.task_id==="probe-"+f.id && f.phase()==="link") {
      added=true;
      activeNeighbor(f,"writer").owned_paths=["extra/child"];
      f.save();
    }
    return cli(tool,args);
  };
  assert.equal((await f.entry(...f.args)).ok,false);
  assert.equal(added,true);
  assert.equal(fs.existsSync(f.target),false);
  assert.equal(digest(f.tmp),f.args[3]);
  const receipt=read(f.decision);
  assert.equal((await f.entry(...f.args)).delivered,true);
  await f.until(()=>f.reads.includes("worker-writer"));
  assert.deepEqual(read(f.decision),receipt);
  assert.deepEqual(f.calls,[]);
  f.complete("writer");
  f.pulse();
  await f.until(()=>f.row("writer").status==="done");
  assert.deepEqual(f.calls,[]);
  f.land("writer",1,"git_land");
  assert.equal(f.notify("writer"),1);
  await f.until(()=>f.row(f.id).worker_id);
  await f.stop();
  f.start();
  await f.until(()=>fs.existsSync(f.lock));
  await f.stop();
  assert.deepEqual(f.calls,[f.id]);
  assert.equal(f.starts.length,1);
});

test("late quality replay repairs projected landed r1 using the real r2; no journal proof, no delivery",timeout,async t=>{
  const f=fixture(t);
  const base=f.parent("base");
  Object.assign(base,{status:"landed",landed_head:head});
  base.result.acceptance="passed";
  f.job("next",{deps:["base"],approved:false});
  f.save();
  f.land("base",2);
  const event=f.events.pop();
  await f.entry();
  assert.deepEqual(f.row("base"),base);
  f.events.push(event);
  const run=f.start();
  await f.until(()=>f.row("base").result.run===2);
  await f.stop();
  await run;
  const batch=await f.entry("--wait-qa");
  assert.deepEqual(batch.events.map(e=>e.parents),[[{id:"base",worker_id:"worker-base",run:2,landed_head:head}]]);
  const waiting=f.start("--wait-qa","--after",batch.cursor);
  await f.stop();
  assert.equal((await waiting).cursor,batch.cursor);
  assert.equal(f.row("base").history[0].result.acceptance,"passed");
  assert.deepEqual(f.calls,[]);
});

test("legacy unsigned remains pending; restricted binding matches only exact ID, session and policy",timeout,async t=>{
  const f=fixture(t);
  const special=f.project("isolated","two");
  const other=f.project("other","one");
  f.auth.bindings[1].task_ids=["only"];
  f.job("unsigned",{approved:false});
  f.job("only-prefix",{root:special});
  f.job("another",{root:special});
  f.job("foreign",{root:other,session:"two"});
  f.job("U320-x");
  f.job("only",{root:special});
  f.save();
  f.start();
  await f.until(()=>f.row("only").worker_id);
  assert.deepEqual(f.calls,["only"]);
  assert.equal(f.row("unsigned").admission_error,"approval_unavailable");
  assert.equal(f.row("unsigned").status,"pending");
  assert.equal(f.row("unsigned").admission,undefined);
  assert.equal(f.tasks().length,6);
  await f.stop();
  f.auth.bindings.push({session_id:"one",cwd:special,policy_revision:0});
  write(f.file+".wake.json",f.auth);
  assert.equal((await f.entry()).ok,false);
  assert.deepEqual(f.calls,["only"]);
});

test("rolling WAKE: lead decisions hold paths, not the eight writer slots",timeout,async t=>{
  const f=fixture(t);
  f.queue.provider_limits.codex=8;
  for (let i=0;i<12;i++) f.parent("review"+i);
  f.job("overlap",{owned:"review2.txt"});
  f.job("child",{deps:["review1"]});
  const ids=Array.from({length:9},(_,i)=>"job"+i);
  for (const id of ids) f.job(id);
  f.save();
  f.start();
  try {
    await f.until(()=>f.row("job7").worker_id);
    assert.deepEqual(f.calls,ids.slice(0,8));
    assert.equal(f.tasks().filter(row=>row.status==="done").length,12);
    assert.equal(f.row("overlap").worker_id,undefined);
    assert.equal(f.row("child").worker_id,undefined);
    f.complete("job2");
    f.pulse();
    await f.until(()=>f.row("job8").worker_id);
    assert.deepEqual(f.calls,ids);
    assert.equal(f.tasks().filter(row=>row.status==="running").length,8);
  } finally { await f.stop(); }
});

test("dead lock: verified later foreign landing is not a live attempt or local credit",timeout,async t=>{
  const f=fixture(t),other=f.project("other","two");
  const archived=f.parent("history","done",other);
  f.land("history",3);
  f.auth.bindings.pop();
  const w=f.worker("history");
  Object.assign(w,{claim_count:0,claim_owner_pid:null,current_run:{id:"run-"+w.id+"-3",
    task_id:w.id,attempt:3,base_sha:w.base_commit,run_status:"completed",finished_at:w.landed_at}});
  f.job("next");
  f.save();
  const auth=permission(f.file),data=f.io.snapshot([w.id]);
  const local={...archived,cwd:f.cwd,session_id:"one",status:"landed",landed_head:head,base_commit:base};
  const bound=structuredClone(data);
  Object.assign(bound.workers[0],{project_root:f.cwd,session_id:"one"});
  bound.events[0].payload={...JSON.parse(bound.events[0].payload),target:f.cwd};
  checkAttempts(auth,f.io,{tasks:[local]},bound,true);
  for (const change of [{status:"done"},{landed_head:base},{session_id:"wrong"}])
    assert.throws(()=>checkAttempts(auth,f.io,{tasks:[{...local,...change}]},bound,true));
  for (const status of ["done","blocked","landed"]) {
    const queue={tasks:[{...archived,status}]};
    checkAttempts(auth,f.io,queue,data,true);
    for (const corrupt of [
      d=>d.events.pop(),d=>d.events.push(d.events[0]),d=>d.workers[0].claim_count++,
      d=>d.workers[0].current_run.run_status="running",d=>d.workers[0].landed_head=base,
      d=>d.workers[0].status="running",d=>d.workers[0].project_root=f.cwd,
      d=>d.events[0].run_id="old",d=>d.workers[0].claim_owner_pid=42
    ]) {
      const broken=structuredClone(data);
      corrupt(broken);
      assert.throws(()=>checkAttempts(auth,f.io,queue,broken,true),/worker_identity_mismatch/);
    }
  }
  write(f.lock,{pid:76543,token:randomUUID()});
  f.start();
  await f.until(()=>f.row("next").worker_id);
  assert.deepEqual(f.row("history"),archived);
});

test("refresh fans out host reads, drains failures and fences late SQL changes before freeing paths",timeout,async t=>{
  const f=fixture(t);
  const trace=[];
  for(const id of ["A","B","C","D"]){
    const task=f.parent(id,"running");
    delete task.result;
    f.worker(id).status="lost";
  }
  f.io.terminalRead=(id,lane,part)=>{
    if(f.worker("D").status==="lost")return;
    trace.push(["read",id,lane,part]);
    const reply=f.io.cli("get_worker",{task_id:id,include:["status",part]});
    return ()=>{
      trace.push(["receive",id]);
      if(id==="worker-A")throw Error("reader_invalid");
      if(id==="worker-B")reply.task_id="worker-A";
      if(id==="worker-D")f.worker("C").run_count=2;
      return reply;
    };
  };
  f.job("child",{deps:["A","B","C","D"]});
  f.save();
  f.start();
  await f.until(()=>read(f.file).recovery_holds?.length===4);
  for(const id of ["A","B","C","D"]){
    f.complete(id);
    f.worker(id).acceptance_results.status="running";
  }
  f.pulse();
  await f.until(()=>f.row("D").phase==="acceptance");
  const ids=["A","B","C","D"].map(x=>"worker-"+x);
  assert.deepEqual(trace.slice(0,8),[
    ...ids.map((id,i)=>["read",id,i,"result"]),...ids.map(id=>["receive",id])]);
  assert.deepEqual(read(f.file).recovery_holds.map(h=>h.id).sort(),["A","B","C"]);
  assert.equal(f.row("C").run,1);
  assert.notEqual(f.row("A").phase,"acceptance");
  assert.notEqual(f.row("B").phase,"acceptance");
  assert.deepEqual(f.calls,[]);
});

test("dead lock: three lost workers resume externally on original IDs; parked checks retain paths",timeout,async t=>{
  const f=fixture(t);
  const diagnostics=[];
  f.io.announce=event=>diagnostics.push(event);
  const other=f.project("other","two");
  f.queue.provider_limits.codex=4;
  for (const id of ["A","B","C"]) {
    const task=f.parent(id,"running");
    delete task.result;
    f.worker(id).status="lost";
  }
  f.job("next",{deps:["A"]});
  f.job("independent",{root:other});
  f.save();
  const old={pid:76543,token:randomUUID()};
  write(f.lock,old);
  f.start();
  await f.until(()=>f.row("independent").worker_id);
  assert.notEqual(read(f.lock).token,old.token);
  assert.equal(read(f.file).recovery_holds.length,3);
  assert.deepEqual(diagnostics.filter(e=>e.event==="recovery_hold" && e.reason==="worker_lost")
    .map(e=>e.worker_id).sort(),["worker-A","worker-B","worker-C"]);
  for (const id of ["A","B","C"]) Object.assign(f.worker(id),{status:"running",run_count:2});
  f.pulse();
  await f.until(()=>f.row("A").run===2);
  assert.deepEqual(f.tasks().slice(0,3).map(t=>[t.worker_id,t.history[0].run,t.status]),
    ["A","B","C"].map(id=>["worker-"+id,1,"running"]));
  f.worker("A").status="completed";
  f.pulse();
  await f.until(()=>read(f.file).recovery_holds.some(h=>h.id==="A"));
  assert.equal(f.row("A").status,"running");
  f.complete("A",2);
  f.worker("A").acceptance_results.status="running";
  f.pulse();
  await f.until(()=>f.row("A").phase==="acceptance");
  f.complete("A",2);
  f.pulse();
  await f.until(()=>f.row("A").status==="done");
  f.land("A",2);
  f.notify("A");
  await f.until(()=>f.row("next").worker_id);
  assert.deepEqual(f.calls,["independent","next"]);
});

test("live, unknown or replaced dispatcher and interrupted create never authorize replay",timeout,async t=>{
  const f=fixture(t);
  f.job("A");
  f.save();
  const old={pid:111,token:randomUUID()};
  write(f.lock,old);
  assert.equal((await f.entry()).ok,false);
  f.io.absent=()=>undefined;
  assert.equal((await f.entry()).ok,false);
  const replacement={pid:222,token:randomUUID()};
  f.io.absent=()=>{ write(f.lock,replacement); return true; };
  assert.equal((await f.entry()).ok,false);
  assert.deepEqual(read(f.lock),replacement);
  f.io.absent=()=>true;
  const cli=f.io.cli;
  f.io.cli=(tool,args)=>{
    if (tool==="create_worker") { f.calls.push(args.id); throw Error("lost_receipt"); }
    return cli(tool,args);
  };
  f.start();
  await f.until(()=>f.row("A").result?.issuance_unknown);
  await f.stop();
  f.start();
  await f.until(()=>read(f.file).recovery_holds?.some(h=>h.reason==="issuance_unknown"));
  await f.stop();
  assert.deepEqual(f.calls,["A"]);
});

for (const mode of ["exact","refreshed","damaged"]) test("lost create retains its signed footprint: "+mode,timeout,async t=>{
  const f=fixture(t);
  f.queue.provider_limits.codex=3;
  const shared=join(f.cwd,"shared.txt");
  write(shared,"input");
  f.job("lost",{context:[shared],probe:mode==="refreshed"});
  f.job("overlap",{owned:"shared.txt",approved:false});
  f.job("child",{deps:["lost"],approved:false});
  f.job("independent",{approved:false});
  const cli=f.io.cli;
  f.io.cli=(tool,args)=>{
    if (tool==="create_worker" && args.id==="lost") {
      f.calls.push(args.id);
      throw Error("lost reply");
    }
    return cli(tool,args);
  };
  f.save();
  const failure=await f.start();
  assert.equal(failure.fault.reason,"issuance_unknown");
  const first=mode==="refreshed" ? ["probe:lost","lost"] : ["lost"];
  assert.deepEqual(f.calls,first);
  const broken=mode==="damaged";
  if (broken) fs.appendFileSync(f.approval("lost")," ");
  for (const id of ["overlap","child","independent"]) write(f.approval(id),f.docs.get(id));
  const recovered=f.start();
  await Promise.race([recovered,f.until(()=>broken ?
    read(f.file).recovery_holds?.some(row=>row.id==="lost") : f.row("independent").worker_id)]);
  await f.stop();
  assert.deepEqual(f.calls,broken ? first : first.concat("independent"));
  assert.equal(f.row("lost").result.issuance_unknown,true);
  assert.equal(f.row("overlap").worker_id,undefined);
  assert.equal(f.row("child").worker_id,undefined);
});

test("approval and input substitution or session revocation after selection prevent creation",timeout,async t=>{
  for (const change of ["approval","seed","context","policy","head"]) {
    const f=fixture(t);
    const input=join(f.cwd,"input");
    write(input,"original");
    f.job("A",{context:[input]});
    f.save();
    const cli=f.io.cli,git=f.io.git;
    const selected=Promise.withResolvers();
    let changed=false;
    f.io.cli=(tool,args)=>{
      if (!changed && args.task_id==="probe-A") {
        changed=true;
        if (change==="approval") write(f.approval("A"),{approved:false});
        if (change==="seed") fs.appendFileSync(f.docs.get("A").brief," ");
        if (change==="context") write(input,"other");
        if (change==="policy") f.sessions[0].approval_state="waiting_user";
        selected.resolve();
      }
      return cli(tool,args);
    };
    f.io.git=(cwd,args)=>changed && change==="head" && args[1]==="HEAD" ? {status:0,stdout:"b".repeat(40)} : git(cwd,args);
    const run=f.start();
    await selected.promise;
    assert.equal(changed,true);
    await f.stop();
    await run;
    assert.deepEqual(f.calls,[],change);
  }
});

test("only the exact canonical sibling briefs/ID.json may leave the project",timeout,async t=>{
  const f=fixture(t,{sibling:true});
  const outside=join(dirname(f.cwd),"elsewhere");
  fs.mkdirSync(outside);
  for (const id of ["wrong","traversal","alias","junction","unrelated"]) {
    const task=f.job(id,{approved:false});
    const dir=dirname(task.brief);
    const doc=f.docs.get(id);
    if (id==="alias") fs.linkSync(task.brief,join(outside,"copy.json"));
    if (id==="traversal") task.brief=join(dir,"missing")+"/../"+id+".json";
    if (id==="wrong") {
      task.brief=join(dir,"other.json");
      fs.copyFileSync(doc.brief,task.brief);
    }
    if (id==="unrelated") {
      task.brief=join(outside,id+".json");
      fs.copyFileSync(doc.brief,task.brief);
    }
    if (id==="junction") {
      const redirect=join(outside,"briefs");
      fs.symlinkSync(dir,redirect,"junction");
      task.brief=join(redirect,id+".json");
    }
    doc.brief=task.brief;
  }
  f.job("valid",{approved:false});
  f.save();
  await f.entry();
  const batch=await f.entry("--wait-qa");
  assert.deepEqual(batch.events.map(event=>event.id),["valid"]);
  for (const task of f.queue.tasks.slice(0,-1))
    assert.equal((await f.entry(...f.stage(task.id))).ok,false);
  assert.deepEqual(f.calls,[]);
});

test("a pending preflight CLI response does not delay a ready independent coder",timeout,async t=>{
  const f=fixture(t);
  f.queue.provider_limits.codex=2;
  f.job("checking",{probe:true});
  f.job("ready");
  f.save();
  const respond=f.io.cli;
  delete f.io.cli;
  const pending=Promise.withResolvers();
  const checking=Promise.withResolvers();
  f.io.execFile=async (_exe,argv)=>{
    assert.equal(argv[1],"preflight_worker");
    const args=JSON.parse(argv[3]);
    checking.resolve();
    await pending.promise;
    return {stdout:JSON.stringify(respond(argv[1],args))};
  };
  f.io.spawnSync=(_exe,argv)=>{
    assert.notEqual(argv[1],"preflight_worker","production must not synchronously dispatch a probe");
    return {status:0,stdout:JSON.stringify(respond(argv[1],JSON.parse(argv[3])))};
  };
  const owner=f.start();
  const exited=owner.then(result=>assert.fail("owner exited: "+JSON.stringify(result)));
  try {
    await Promise.race([checking.promise,exited]);
    await Promise.race([f.until(()=>f.row("ready").worker_id==="worker-ready"),exited]);
    assert.deepEqual(f.calls,["ready"]);
    assert.equal(read(f.file).deferred_probes.find(row=>row.id==="checking").state,"claimed");
  } finally {
    pending.resolve();
  }
  await Promise.race([f.until(()=>f.row("checking").worker_id==="worker-checking"),exited]);
  assert.deepEqual(f.calls,["ready","probe:checking","checking"]);
  await f.stop();
  await exited.catch(()=>{});
});

test("lost preflight reply retains its claim and removes only its temporary argument file",timeout,async t=>{
  const f=fixture(t);
  const task=f.job("lost",{probe:true});
  const plan=read(task.brief);
  plan.context.contracts=["контекст ".repeat(2500)];
  write(task.brief,plan);
  const doc=f.docs.get(task.id);
  doc.brief_sha256=digest(task.brief);
  write(f.approval(task.id),doc);
  f.save();
  delete f.io.cli;
  const paths=[];
  f.io.execFile=async (_exe,[,tool,flag,path])=>{
    assert.equal(tool,"preflight_worker");
    assert.equal(flag,"--args-file");
    assert.equal(read(path).context.contracts[0],plan.context.contracts[0]);
    paths.push(path);
    throw Error("receiver closed without a receipt");
  };
  const result=await f.start();
  assert.equal(result.fault.commit,"possible");
  assert.equal(result.fault.phase,"probe_submit");
  assert.equal(paths.length,1);
  assert.equal(fs.existsSync(dirname(paths[0])),false);
  const [record]=read(f.file).deferred_probes;
  assert.equal(record.state,"claimed");
  assert.equal(record.probe_id,undefined);
  assert.equal(f.row("lost").worker_id,undefined);
  const restart=f.start();
  await f.stop();
  await restart;
  assert.equal(paths.length,1);
});

for (const outcome of ["success","uncertain","exception","partial"]) {
  test("owner CLI transports full Unicode preflight and create via private args-file: "+outcome,timeout,async t=>{
    const f=fixture(t,{sibling:true});
    const task=f.job("large",{probe:true});
    const plan=read(task.brief);
    const marker='данные "строка" \\ 漢字 ';
    plan.context.contracts=[marker.repeat(3000)];
    write(task.brief,plan);
    const doc=f.docs.get(task.id);
    doc.brief_sha256=digest(task.brief);
    write(f.approval(task.id),doc);
    f.save();
    const received=[],paths=[];
    const respond=f.io.cli;
    delete f.io.cli;
    const attempted=Promise.withResolvers();
    let partial;
    if (outcome==="partial") f.io.writeArgs=(fd,bytes,path)=>{
      if (received.length===1) {
        partial=path;
        fs.writeFileSync(fd,bytes.slice(0,100),"utf8");
        attempted.resolve();
        throw Error("partial_write");
      }
      fs.writeFileSync(fd,bytes,"utf8");
    };
    f.io.spawnSync=(exe,argv,options)=>{
      const [script,tool,flag,value]=argv;
      if (tool==="get_worker") {
        const reply=respond(tool,JSON.parse(value));
        return {status:0,stdout:JSON.stringify(reply)};
      }
      const bytes=fs.readFileSync(value);
      paths.push(value);
      received.push({exe,argv,options,script,tool,flag,bytes});
      const reply=respond(tool,JSON.parse(bytes));
      if (tool==="create_worker") {
        attempted.resolve();
        if (outcome==="exception") throw Error("lost_reply");
        if (outcome==="uncertain") return {status:0,stdout:"{"};
      }
      return {status:0,stdout:JSON.stringify(reply)};
    };
    f.io.execFile=async (...args)=>f.io.spawnSync(...args);
    const original=f.start();
    await Promise.race([attempted.promise,original.then(result=>assert.fail(JSON.stringify(result)))]);
    await f.until(()=>outcome==="success" ? f.row("large").worker_id : f.row("large").result?.issuance_unknown);
    await f.stop();
    if (outcome==="partial") {
      assert.ok(partial);
      assert.equal(fs.existsSync(partial),false);
      assert.equal(fs.existsSync(dirname(partial)),false);
    }
    const expected=[preflightFromBrief(plan,doc.refresh.probe_commands),{...routeBrief(plan),preflight_id:"fresh-large"}];
    const tools=outcome==="partial" ? ["preflight_worker"] : ["preflight_worker","create_worker"];
    assert.deepEqual(received.map(item=>item.tool),tools);
    for (const [i,{exe,argv,options,script,flag,bytes}] of received.entries()) {
      assert.equal(exe,process.execPath);
      assert.equal(basename(script),"supervisor-cli.mjs");
      assert.equal(options.windowsHide,true);
      assert.equal(options.shell,undefined);
      assert.equal(argv.length,4);
      assert.equal(flag,"--args-file");
      assert.equal(argv.some(arg=>arg.includes("данные")),false);
      const payload=JSON.stringify(expected[i]);
      assert.ok(payload.length>34766);
      assert.deepEqual(bytes,Buffer.from(payload));
      assert.equal(fs.existsSync(paths[i]),false);
      assert.equal(fs.existsSync(dirname(paths[i])),false);
      assert.equal(dirname(dirname(paths[i])),fs.realpathSync.native(tmpdir()));
    }
    assert.equal(new Set(paths).size,paths.length);
    if (outcome!=="success") {
      f.start();
      await f.until(()=>read(f.file).recovery_holds?.some(h=>h.id==="large" && h.reason==="issuance_unknown"));
      await f.stop();
      assert.deepEqual(received.map(item=>item.tool),tools);
    }
  });
}
test("SIGINT during probe submission: cold poll retires exact receipt without a current approval",timeout,async t=>{
  const f=fixture(t);
  const task=f.job("checking",{probe:true});
  f.save();
  const cli=f.io.cli;
  const submit=Promise.withResolvers(),receipt=Promise.withResolvers();
  f.io.cli=(tool,args)=>{
    if(tool!=="preflight_worker") return cli(tool,args);
    const r=cli(tool,args);
    submit.resolve();
    return receipt.promise.then(()=>r);
  };
  const owner=f.start();
  await submit.promise;
  f.signals[0].abort();
  receipt.resolve();
  assert.equal((await owner).error,"auto_stopped");
  const [record]=read(f.file).deferred_probes;
  assert.equal(record.probe_id,"fresh-checking");
  assert.equal(record.state,"probing");
  fs.appendFileSync(task.brief," ");
  f.start();
  await f.until(()=>read(f.file).deferred_probes[0].state==="passed");
  assert.deepEqual(read(f.file).auto_reservations,[]);
  assert.deepEqual(f.calls,["probe:checking"]);
  assert.equal(f.row("checking").worker_id,undefined);
  await f.stop();
});
for(const exact of [false,true,"renew","revised"])for(const hot of [true,false])test((hot?"hot":"cold")+(exact?" exact "+exact:"")+" QA CAS accepts a reviewed new revision only, preserving original decision and refusing replay",timeout,async t=>{
  const revised=exact==="revised";
  const f=publication(t,0,revised);
  const hash=value=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
  f.task.status="deferred";f.task.phase="waiting for QA";
  f.save();
  const task=f.task,auth=permission(f.file);
  const version=hash([task.brief,task.cwd,task.depends_on,task.package_version,task.project_version,
    task.revision,task.read_paths,head,f.doc.context_sha256]);
  const key=hash([auth.versionHash,f.id,f.doc.brief_sha256,version,[]]);
  const stage="QA"+key.slice(0,8).toUpperCase();
  const path=join(f.file+".approvals",f.id+"-"+stage+".tmp"),qa=f.file+".qa";
  fs.mkdirSync(qa,{recursive:true});
  const prior={...f.doc,qa_key:"0".repeat(64),brief_sha256:"b".repeat(64)};
  let oldPath;
  if(exact==="renew"||revised){
    delete prior.refresh;
    if(revised)prior.context_sha256=["c".repeat(64)];
    prior.base_ref=base;prior.preflight_id="previous-probe";
    const cli=f.io.cli;
    f.io.cli=(tool,args)=>{
      if(args.task_id!==prior.preflight_id)return cli(tool,args);
      const r=structuredClone(cli(tool,{...args,task_id:f.doc.preflight_id}));
      r.task_id=r.status.id=r.preflight.task_id=prior.preflight_id;
      r.status.base_commit=r.preflight.contract.base_commit=base;
      if(revised){
        const item=r.preflight.contract.context[0];
        item.sha256=null;
        if(oldPath)item.path=oldPath;
      }
      r.preflight.contract_hash=runtimeContractHash(r.preflight.contract);
      return r;
    };
  }
  write(f.target,prior);
  write(join(qa,digest(f.target)+".decision"),{key:prior.qa_key});
  const replacement={...f.doc,qa_key:key};
  if(exact)delete replacement.refresh;
  write(path,replacement);
  const args=["--requalify-approval",f.id,stage,digest(path),digest(f.target),f.doc.brief_sha256,hash(task)];
  const db=f.io.registrationDb=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  db.exec("CREATE TABLE tasks(id,title,session_id,status,landed_head);CREATE TABLE run_claims(task_id);");
  if(revised){
    oldPath=join(f.cwd,"different");
    assert.equal((await f.entry(...args)).ok,false);
    oldPath=undefined;
    const original=fs.readFileSync(f.input);
    fs.appendFileSync(f.input,"changed after review");
    assert.equal((await f.entry(...args)).ok,false);
    fs.writeFileSync(f.input,original);
    assert.equal(digest(f.target),args[4]);
  }
  if(exact){
    for(const preflight_id of [undefined,"not-this-probe"]){
      write(path,{...replacement,preflight_id});
      const bad=[...args];bad[3]=digest(path);
      assert.equal((await f.entry(...bad)).ok,false);
      assert.equal(digest(f.target),args[4]);
    }
    write(path,replacement);
  }
  for(const i of [3,4,5,6]){
    const bad=[...args];bad[i]="1".repeat(64);
    assert.equal((await f.entry(...bad)).ok,false);
  }
  db.exec("INSERT INTO tasks VALUES ('worker','FK-DRAG-QA','s','running',NULL)");
  assert.equal((await f.entry(...args)).ok,false);
  db.exec("DELETE FROM tasks");
  f.queue.auto_bases=[{cwd:f.cwd}];f.save();
  assert.equal((await f.entry(...args)).ok,false);
  f.queue.auto_bases=[];f.save();
  assert.equal(digest(f.target),args[4]);
  if(hot) {
    f.queue.provider_limits.codex=2;
    activeNeighbor(f,"busy");
    f.save();
    f.start();
    await f.until(()=>fs.existsSync(f.lock));
  }
  const lock=hot && read(f.lock);
  const result=await f.entry(...args);
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.equal(digest(f.target),args[3]);
  assert.deepEqual(read(join(qa,args[3]+".previous")),prior);
  assert.equal((await f.entry(...args)).ok,false);
  assert.equal(result.delivered,true);
  assert.equal(f.starts.length,hot ? 0 : 1);
  await f.until(()=>f.row(f.id).worker_id);
  if(hot)assert.deepEqual(read(f.lock),lock);
  assert.deepEqual(f.calls,[f.id]);
  assert.equal(f.row(f.id).admission.approval_sha256,args[3]);
  await f.stop();
});
test("a late result only isolates a process with an exact worktree, current contract, SQL run and scope",async t=>{
  const {observedScope}=await import("../queue-owner.mjs");
  const {task,row}=closedWorker();
  const root=fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(),"supervisor-scope-")));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const file=join(root,"queue.json"),brief=join(root,"brief.json"),grant=join(file+".approvals","ticket.json");
  const pair={cwd:root,session_id:"trial",policy_revision:1};
  const auth={file,bindings:[pair],restricted:new Map()};
  const q={tasks:[task]},data={workers:[row],sessions:[{id:"trial",approval_state:"approved",policy_revision:1}]};
  fs.mkdirSync(file+".approvals");
  const plan={title:"demo",cwd:root,session:{id:"trial"},workspace:{kind:"git_worktree"},
    sandbox:{mode:"workspace-write",network_access:false,writable_roots:[join(root,"shared")]},
    context:{files:[{path:"readme"}]},owned_paths:task.owned_paths,acceptance:task.acceptance};
  write(brief,plan);
  write(grant,{id:"ticket",approved:true,owned_paths:plan.owned_paths,brief_sha256:digest(brief),brief,cwd:root,queue:file});
  Object.assign(task,{id:"ticket",cwd:root,brief,admission:{approval_sha256:digest(grant),brief_sha256:digest(brief)}});
  const pid=125,run_host_pid=123;
  Object.assign(row,{project_root:root,workspace_kind:"git_worktree",pid,run_host_pid,status:"running",
    phase:"command",exit_code:null,acceptance_results:null,acceptance_event:null,acceptance_event_count:0,
    session_id:"trial",session_policy_revision:1,runtime:{pid,run_host_pid,status:"running",worktree_path:row.worktree_path,
      branch:row.current_run.branch},current_run:{...row.current_run,run_status:"running",finished_at:null}});
  const scope=observedScope(auth,q,task,data);
  assert.ok(scope.owned_paths.includes(join(root,"shared")));
  assert.ok(scope.read_paths.includes(join(root,"readme")));
  for(const delta of [{runtime:null},{workspace_kind:"direct"},{claimed:1},{run_count:6},{session_id:"other"}])
    assert.throws(()=>observedScope(auth,q,task,{...data,workers:[{...row,...delta}]}));
  write(brief,{...plan,title:"changed"});
  assert.throws(()=>observedScope(auth,q,task,data),/ambiguous_scope/);
});

function closedWorker() {
  const id="codex-123",run=2,base_commit="a".repeat(40),commands=["verify"];
  const task={status:"running",run,worker_id:id,base_commit,cwd:"D:/source",owned_paths:["code"],acceptance:{commands}};
  const check={run,status:"passed",passed:true,checks:[{command:"verify",exit_code:0,passed:true}]};
  const worktree_path="F:/work",started_at="2026-01-01",rid="run-"+id+"-2";
  const row={id,worker:"codex",project_root:task.cwd,worktree_path,started_at,base_commit,phase:null,
    status:"completed",run_count:run,exit_code:0,claimed:0,claim_count:0,acceptance_event_count:1,
    acceptance:JSON.stringify(commands),acceptance_results:JSON.stringify(check),acceptance_event:{actor:"supervisor",id:10,seq:20,task_id:id,run_id:rid},
    current_run:{id:rid,attempt:run,started_at,task_id:id,base_sha:base_commit,worktree_path,
      branch:"worker/"+id,run_status:"completed",finished_at:"2026-01-02"}};
  const reply={exit_code:0,base_commit,base_behind:{behind:5,contains_base:true},acceptance:{...check,commands,configured:true,stale:true}};
  return {task,row,reply,base_commit};
}

test("a reported no_work with an exact, live acceptance host parks only its own files",async()=>{
  const {parkAttentionHost}=await import("../queue-owner.mjs");
  const {runtimeAttempt}=await import("../../src/app/queue-rework-flow.js");
  const {task,row,reply}=closedWorker();
  const check={run:2,status:"running",passed:null,supervisor_pid:102};
  Object.assign(row,{pid:101,run_host_pid:102,exit_code:null,acceptance_event:null,acceptance_event_count:0,
    acceptance_results:JSON.stringify(check),runtime:{pid:101,run_host_pid:102,status:row.status,
      worktree_path:row.worktree_path,branch:row.current_run.branch}});
  Object.assign(row.current_run,{run_status:"running",finished_at:null});
  Object.assign(reply,{status:row.status,task_id:row.id,worktree_path:row.worktree_path,exit_code:null,
    acceptance:{configured:true,commands:task.acceptance.commands,run:2,status:"running",passed:null,checks:[],stale:true}});
  for(const reason of ["no_work","two_stall","invalid_report"]){
    reply.attention_reason=row.attention_reason=reason;
    const before=structuredClone({task,row,reply});
    assert.equal(parkAttentionHost(task,row,reply,pid=>pid!==102),true);
    assert.equal(parkAttentionHost(task,row,{...reply,acceptance:{...reply.acceptance,stale:false}},()=>false),true);
    assert.equal(runtimeAttempt(task,row),undefined);
    assert.deepEqual({task,row,reply},before);
    for(const delta of [{claimed:1},{claim_count:1},{acceptance_event_count:1},{runtime:null},
      {run_count:3},{exit_code:0},{attention_reason:"lead_hold"},{cancel_requested_at:"now"}])
      assert.equal(parkAttentionHost(task,{...row,...delta},reply,()=>false),false);
    for(const delta of [{landed:true},{attention_reason:null},{base_commit:"b".repeat(40)},{base_behind:null},
      ...[{passed:true},{supervisor_pid:103},{commands:["other"]},{checks:[{}]},{run:1},{finished_at:"now"}]
        .map(d=>({acceptance:{...reply.acceptance,...d}}))])
      assert.equal(parkAttentionHost(task,row,{...reply,...delta},()=>false),false);
    assert.equal(parkAttentionHost(task,row,reply,()=>true),false);
  }
});

test("a confirmed no_work frees the observer, never accepts the patch and never clears the warning",async()=>{
  const {blockedTerminal,validateResponse}=await import("../queue-owner.mjs");
  const {runtimeAttempt}=await import("../../src/app/queue-rework-flow.js");
  const {verdict}=await import("../queue-wake.mjs");
  const {task,row,reply}=closedWorker();
  const id=row.id;
  reply.acceptance.stale=false;
  for(const reason of ["no_work","two_stall","invalid_report"]){
    row.attention_reason=reason;
    const status={...row},result={...reply,status:row.status,task_id:id,attention_reason:reason,worktree_path:row.worktree_path};
    const envelope={task_id:id,status,result};
    const before=structuredClone({task,row,envelope});
    assert.throws(()=>validateResponse(row,envelope),/result_mismatch/);
    const observed=validateResponse(row,envelope,true);
    assert.equal(runtimeAttempt(task,row),undefined);
    assert.throws(()=>verdict(task,row),/checks_unverified/);
    const outcome=blockedTerminal(task,row,observed);
    assert.deepEqual([outcome.workerId,outcome.run,outcome.ok,outcome.blocked,outcome.error,outcome.attention_reason],
      [id,row.run_count,false,true,reason,reason]);
    assert.deepEqual({task,row,envelope},before);
    for(const delta of [{claimed:1},{claim_count:1},{acceptance_event_count:2},{acceptance_event:null},
      {current_run:null},{landed_head:row.base_commit},{attention_reason:"lead_hold"},{exit_code:1}])
      assert.throws(()=>blockedTerminal(task,{...row,...delta},observed),/attempt_unverified/);
    for(const partial of [{result:{...result,attention_reason:null}},{status:{...status,attention_reason:"unknown"}}])
      assert.throws(()=>validateResponse(row,{...envelope,...partial},true),/result_mismatch/);
    assert.throws(()=>blockedTerminal(task,row,{...observed,acceptance:{...observed.acceptance,checks:[]}}),/attempt_unverified/);
    assert.equal(blockedTerminal({...task,run:1,status:"blocked"},row,observed).run,2);
    assert.throws(()=>blockedTerminal({...task,run:3},row,observed),/attempt_unverified/);
  }
});

test("rolling parks only a live exact detached host marked stale solely by an advancing base",async()=>{
  const {verifyRuntime,staleTerminal}=await import("../queue-owner.mjs");
  const {task,row,reply}=closedWorker();
  const check={run:task.run,status:"running",passed:null,supervisor_pid:102};
  Object.assign(row,{pid:101,run_host_pid:102,exit_code:null,acceptance_event:null,acceptance_event_count:0,
    acceptance_results:JSON.stringify(check),runtime:{pid:101,run_host_pid:102,status:row.status,
      worktree_path:row.worktree_path,branch:row.current_run.branch}});
  Object.assign(row.current_run,{run_status:"running",finished_at:null});
  Object.assign(reply,{status:row.status,task_id:row.id,worktree_path:row.worktree_path,exit_code:null,
    acceptance:{configured:true,commands:task.acceptance.commands,run:task.run,status:"running",passed:null,checks:[],stale:true}});
  const original=structuredClone({task,row,reply});
  assert.equal(verifyRuntime(task,row,reply,true),true);
  assert.equal(staleTerminal(task,row,reply),undefined);
  assert.deepEqual({task,row,reply},original);
  assert.throws(()=>verifyRuntime(task,row,reply),/attempt_unverified/);
  // The host may be observed before the r2 coding phase was seen.
  const returned={...task,status:"blocked",phase:"blocked",run:1,
    result:{workerId:row.id,run:1,ok:false,blocked:true,error:"worker_timed_out"}};
  assert.equal(verifyRuntime(returned,row,reply,true),true);
  assert.equal(staleTerminal(returned,row,reply),undefined);
  assert.throws(()=>verifyRuntime(returned,row,reply),/attempt_unverified/);
  for(const delta of [{phase:"coding"},{issuance_unknown:true},{run:0},{landed_head:row.base_commit},
    {base_commit:"c".repeat(40)},{result:{...returned.result,workerId:"other"}},
    {result:{...returned.result,blocked:false}},{result:{...returned.result,run:2}}])
    assert.throws(()=>verifyRuntime({...returned,...delta},row,reply,true),/attempt_unverified/);
  assert.throws(()=>verifyRuntime(returned,{...row,cancel_requested_at:"now"},reply,true),/attempt_unverified/);
  for(const [target,key,value] of [[task,"run",1],[row,"claimed",1],[row,"claim_count",1],
    [row,"runtime",null],[row,"acceptance_event_count",1],[row,"exit_code",0],[row,"attention_reason","no_work"],
    [row,"acceptance_results",JSON.stringify({...check,error:"host"})],
    [reply,"task_id","other"],[reply,"base_commit","b".repeat(40)],[reply,"exit_code",0],
    [reply.base_behind,"behind",0],[reply.base_behind,"contains_base",false],[reply.acceptance,"status","passed"],
    [reply.acceptance,"run",3],[reply.acceptance,"error","failure"],[reply.acceptance,"passed",true]]){
    const prior=target[key];
    target[key]=value;
    assert.throws(()=>verifyRuntime(task,row,reply,true),/attempt_unverified/,key);
    if(prior===undefined)delete target[key];else target[key]=prior;
  }
});

test("a failed check on an older base is still a negative receipt, not a project hold",async()=>{
  const {blockedTerminal}=await import("../queue-owner.mjs");
  const {task,row,reply}=closedWorker();
  const checks=[{command:"verify",exit_code:1,passed:false}];
  const check={run:task.run,status:"failed",passed:false,checks};
  row.acceptance_results=JSON.stringify(check);
  Object.assign(reply.acceptance,check);
  const outcome=blockedTerminal(task,row,reply);
  assert.deepEqual([outcome.ok,outcome.blocked,outcome.error,outcome.workerId,outcome.run],
    [false,true,"acceptance_failed",task.worker_id,task.run]);
  for(const delta of [{claimed:1},{cancel_requested_at:"now"},{acceptance_event_count:0},{landed_head:row.base_commit}])
    assert.equal(blockedTerminal(task,{...row,...delta},reply),undefined);
  assert.throws(()=>blockedTerminal(task,row,{...reply,acceptance:{...reply.acceptance,checks:[]}}),/attempt_unverified/);
});

test("closed failed model turn frees one coder only on exact identity and no live writer",async()=>{
  const {blockedTerminal,validateResponse}=await import("../queue-owner.mjs");
  for(const status of ["timed_out","failed","lost"]) {
    const {task,row,reply}=closedWorker();
    const attention_reason=status==="timed_out" ? "run_time_limit" : null;
    Object.assign(row,{status,attention_reason,acceptance_event_count:0,acceptance_event:null,
      acceptance_results:null,exit_code:status==="lost" ? null : 1,pid:111,run_host_pid:112,cancel_requested_at:null});
    row.current_run.run_status=status;
    Object.assign(reply,{task_id:row.id,status,attention_reason,worktree_path:row.worktree_path,
      exit_code:row.exit_code,acceptance:{configured:true,commands:["verify"],status:null,passed:null}});
    const result=validateResponse(row,{task_id:row.id,status:{...row},result:reply},true);
    const before=structuredClone({task,row,result});
    const outcome=blockedTerminal(task,row,result,()=>true);
    assert.deepEqual([outcome.workerId,outcome.run,outcome.blocked,outcome.ok,outcome.error],
      [row.id,row.run_count,true,false,"worker_"+status]);
    assert.deepEqual({task,row,result},before);
    for(const delta of [{claimed:1},{cancel_requested_at:"now"},{current_run:null},{acceptance_event_count:1},
        {claim_count:1},{run_count:4},{landed_head:row.base_commit},{current_run:{...row.current_run,finished_at:null}}])
      assert.throws(()=>blockedTerminal(task,{...row,...delta},result,()=>true),/attempt_unverified/);
    for(const pid of [111,112])
      assert.throws(()=>blockedTerminal(task,row,result,p=>p!==pid),/attempt_unverified/);
  }
});

test("a stale verdict that arrived during an external retry closes that exact attempt only",async()=>{
  const {blockedTerminal}=await import("../queue-owner.mjs");
  const {task,row,reply}=closedWorker();
  task.run=1;
  task.status="done";
  task.base_commit="b".repeat(40);
  const result=blockedTerminal(task,row,reply);
  assert.equal(result.error,"acceptance_stale_base");
  assert.equal(result.run,2);
  assert.equal(result.ok,false);
  assert.equal(blockedTerminal({...task,run:2},row,reply),undefined);
});

test("rolling inherited r2 stale CLI settles only as blocked; keeps SQL receipt and cannot approve",async()=>{
  const {staleTerminal}=await import("../queue-owner.mjs");
  const {task,row,reply,base_commit}=closedWorker();
  const before=structuredClone({task,row,reply});
  const result=staleTerminal(task,row,reply);
  assert.equal(result.error,"acceptance_stale_base");
  assert.ok(result.blocked && !result.ok && result.acceptance.stale);
  assert.deepEqual({task,row,reply},before);
  for(const delta of [{claimed:1},{run_count:3},{acceptance_event:null},{landed_head:base_commit}])
    assert.equal(staleTerminal(task,{...row,...delta},reply),undefined);
  assert.equal(staleTerminal(task,row,{...reply,base_behind:{behind:5,contains_base:false}}),undefined);
  assert.throws(()=>staleTerminal(task,row,{...reply,acceptance:{...reply.acceptance,checks:[]}}),/attempt_unverified/);
});

for(const [duplicate,typed] of [[false,false],[true,false],[true,true]])test("stale r2 may settle only via exact r2 host, lead, land and tree with archived stale result, top-level="+duplicate+", typed SQL="+typed,timeout,async t=>{
  const f=fixture(t),task=f.parent("base","blocked");
  task.run=2;
  f.land("base",2);
  const row=f.worker("base"),land=f.events.pop();
  const acceptance={...row.acceptance_results,configured:true,commands:row.acceptance,stale:true};
  task.result={workerId:row.id,run:2,ok:false,blocked:true,error:"acceptance_stale_base",acceptance};
  if(duplicate)task.error=task.result.error;
  const host={...land,id:10,seq:10,event_type:"supervisor.acceptance",
    payload:{type:"supervisor.acceptance",...row.acceptance_results}};
  const lead={...land,id:11,seq:11,actor:"lead",event_type:"lead.review_ok",payload:{type:"lead.review_ok"}};
  Object.assign(land,{id:12,seq:12});
  f.events.push(host,land);
  f.save();
  assert.equal(f.notify("base"),0);
  f.events.splice(1,0,lead);
  lead.run_id="run-"+row.id+"-1";
  assert.equal(f.notify("base"),0);
  lead.run_id=land.run_id;
  if(typed){
    // A recovered exit stores the full acceptance event, not just its body.
    row.acceptance_results={...host.payload,type:"supervisor.other"};
    assert.equal(f.notify("base"),0);
    row.acceptance_results={...host.payload,finished_at:"not the recorded time"};
    assert.equal(f.notify("base"),0);
    row.acceptance_results={...host.payload};
  }
  if(duplicate){
    task.error="acceptance_failed";
    f.save();
    assert.equal(f.notify("base"),0);
    task.error=task.result.error;
    task.result.issuance_unknown=true;
    f.save();
    assert.equal(f.notify("base"),0);
    delete task.result.issuance_unknown;
    f.save();
  }
  assert.equal(f.notify("base"),1);
  await f.until(()=>f.row("base").status==="landed");
  const current=f.row("base");
  assert.equal(current.history.at(-1).result.acceptance.stale,true);
  assert.equal(current.result.ok,true);
  assert.equal(current.result.run,2);
  assert.deepEqual(f.calls,[]);
});

test("late host success quarantines a failed turn without authorizing retries, acceptance or a global hold",async()=>{
  const {blockedTerminal}=await import("../queue-owner.mjs");
  const {closedRepair,detachedReservation}=await import("../queue-isolation.mjs");
  const {managedAttempt}=await import("../queue-cycle-task.mjs");
  const {digest}=await import("../queue-wake.mjs");
  const {task,row,reply}=closedWorker();
  Object.assign(row,{status:"failed",exit_code:1,pid:111,run_host_pid:112});
  row.current_run.run_status="failed";
  Object.assign(row.acceptance_event,{event_type:"supervisor.acceptance",
    stamp:digest(JSON.stringify({type:"supervisor.acceptance",...JSON.parse(row.acceptance_results)}))});
  Object.assign(reply,{task_id:row.id,status:"failed",worktree_path:row.worktree_path,exit_code:1});
  const result=blockedTerminal(task,row,reply,()=>true);
  assert.equal(result.error,"failed_turn_checked");
  assert(!result.ok && result.blocked);
  const reserved={...task,result,status:"blocked",phase:"blocked",admission:{brief_sha256:"a".repeat(64)}};
  assert(!managedAttempt(reserved,{root:()=>true}));
  assert(detachedReservation(reserved) && closedRepair(reserved,row));
  for(const change of [{claim_count:1},{claimed:1},{exit_code:0},{run_count:3},{landed_head:row.base_commit},
    {acceptance_event_count:2},{acceptance_event:null},{acceptance_event:{...row.acceptance_event,stamp:"bad"}},
    {acceptance_results:null},{current_run:{...row.current_run,finished_at:null}}]){
    assert.throws(()=>blockedTerminal(task,{...row,...change},reply,()=>true),/attempt_unverified/);
    assert(!closedRepair(reserved,{...row,...change}));
  }
  for(const change of [{status:"running"},{run:1},{checks:[]},{passed:false}])
    assert.throws(()=>blockedTerminal(task,row,{...reply,acceptance:{...reply.acceptance,...change}},()=>true),/attempt_unverified/);
  for(const pid of [111,112])assert.throws(()=>blockedTerminal(task,row,reply,p=>p!==pid),/attempt_unverified/);
});

test("a failed author and a fail-fast host leave one isolated reservation, never a retry or green result",async()=>{
  const {blockedTerminal}=await import("../queue-owner.mjs");
  const {closedRepair,detachedReservation}=await import("../queue-isolation.mjs");
  const {managedAttempt}=await import("../queue-cycle-task.mjs");
  const {digest}=await import("../queue-wake.mjs");
  const {task,row,reply}=closedWorker();
  const commands=["first","next","last"];
  task.acceptance={commands};
  Object.assign(row,{status:"failed",exit_code:1,pid:111,run_host_pid:112,acceptance:JSON.stringify(commands)});
  row.current_run.run_status="failed";
  Object.assign(reply,{task_id:row.id,status:"failed",worktree_path:row.worktree_path,exit_code:1});
  function observe(extra={}){
    const receipt={run:task.run,status:"failed",passed:false,checks:[{command:"first",exit_code:1,passed:false}],...extra};
    row.acceptance_results=JSON.stringify(receipt);
    Object.assign(row.acceptance_event,{event_type:"supervisor.acceptance",
      stamp:digest(JSON.stringify({type:"supervisor.acceptance",...receipt}))});
    reply.acceptance={...receipt,configured:true,commands};
    return blockedTerminal(task,row,reply,()=>true);
  }
  const result=observe();
  const reserved={...task,result,status:"blocked",phase:"blocked",admission:{brief_sha256:digest("contract")}};
  assert.equal(result.error,"failed_turn_checked");
  assert(!result.ok && result.blocked && !managedAttempt(reserved,{root:()=>true}));
  assert(detachedReservation(reserved) && closedRepair(reserved,row));
  assert.throws(()=>blockedTerminal(task,row,reply,pid=>pid!==112),/attempt_unverified/);
  for(const extra of [{run:1},{status:"passed",passed:true},{checks:[]},
    {checks:[{command:"next",passed:false}]},{checks:[{command:"first",passed:true}]}])
    assert.throws(()=>observe(extra),/attempt_unverified/);
  const fail={command:"first",exit_code:101,passed:false};
  for(const delta of [{exit_code:0},{signal:"SIGTERM"},{cancelled:true},{timed_out:true},{command:"next"}])
    assert.throws(()=>observe({checks:[{...fail,...delta}]}),/attempt_unverified/);
  assert.throws(()=>observe({checks:[fail,{...fail,command:"next"}]}),/attempt_unverified/);
  assert.equal(observe({checks:[{command:"first",passed:true,exit_code:0},
    {...fail,command:"next"}]}).error,"failed_turn_checked");
});
