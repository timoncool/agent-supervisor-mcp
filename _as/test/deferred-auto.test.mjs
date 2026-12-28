import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { runQueue, verifiedChecks } from "../supervisor-autoreview.mjs";
import { holdBase, tryHoldBase, releaseBase, notifyLanding, submitPromote, submitRefill } from "../queue-refill.mjs";
import { policy } from "../routing.mjs";
import { deferredAuto } from "../deferred-auto.mjs";
import { probeStarter } from "../deferred-reprobe.mjs";
import { promoteBatch, promoteRequest } from "../deferred-admission.mjs";
import { exclusiveQueue, QueueFaults, saveQueue } from "../queue-state.mjs";
import { modelSlots } from "../queue-slots.mjs";
import { preflightFromBrief } from "../brief-tools.mjs";
import { buildRuntimeContract, runtimeContractHash } from "../../src/domain/worker-preflight.js";

const read=path=>JSON.parse(fs.readFileSync(path));
const write=(path,value)=>fs.writeFileSync(path,JSON.stringify(value));
const digest=path=>createHash("sha256").update(fs.readFileSync(path)).digest("hex");
const H0="a".repeat(40),H1="b".repeat(40),H2="c".repeat(40);
const {model,effort}=policy.roles.standard;
const timeout={timeout:15000};

function fixture(t) {
  const root=fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(),"auto-")));
  const file=join(root,"queue.json");
  const lock=file+".dispatcher.lock";
  const approval=id=>join(file+".approvals",id+".json");
  fs.mkdirSync(file+".approvals");
  const heads=new Map();
  const indexes=new Map();
  function project(name) {
    const cwd=join(root,name);
    const gitDir=join(root,"git-"+name);
    fs.mkdirSync(cwd);
    fs.mkdirSync(gitDir);
    indexes.set(cwd,{gitDir,unmerged:{status:0,stdout:""},cached:{status:0,stdout:""},checks:0});
    heads.set(cwd,H0);
    return cwd;
  }
  const cwd=project("project");
  const queue={active:true,provider_limits:{codex:2},maxAwaitingLead:3,tasks:[]};
  const tasks=()=>read(file).tasks;
  const row=id=>tasks().find(task=>task.id===id);
  const calls=[],probes=[],events=[],errors=[];
  const workers=new Map(),proofs=new Map(),gates=new Map();
  const signal=new AbortController();
  const watchers=new Set();
  const reads=new Map();
  const probeCommands=["node --version","git rev-parse HEAD"];
  let run;
  t.after(async ()=>{
    signal.abort();
    for (const gate of gates.values()) gate.resolve();
    await run;
    for (const watcher of watchers) watcher.close();
    fs.rmSync(root,{recursive:true,force:true});
    assert.deepEqual(errors,[]);
  });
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
      const watcher=fs.watch(root,check);
      watchers.add(watcher);
      check();
    });
  }
  function nextRead(id) {
    const gate=Promise.withResolvers();
    reads.set(id,gate);
    return gate.promise;
  }
  function proof(id,plan,running=false) {
    const base=plan.workspace.base_ref;
    const contract=buildRuntimeContract({projectRoot:plan.cwd,baseCommit:base,sandbox:"workspace-write",
      ownedPaths:plan.owned_paths.map(path=>join(plan.cwd,path)),allowedCommands:probeCommands,
      networkAccess:false,writableRoots:[],context:plan.context.files,contracts:[],workspaceSetup:null,runner:"codex"});
    proofs.set(id,{task_id:id,status:{id,status:running ? "running" : "completed",worker:"codex",
      project_root:plan.cwd,base_commit:base,model,reasoning_effort:effort,run_count:1},
      preflight:{task_id:id,terminal:!running,status:running ? "running" : "passed",contract,
        contract_hash:runtimeContractHash(contract),failed_commands:[],
        probes:probeCommands.map(command=>({command,executed:true,passed:true,exit_code:0,status:"completed"}))}});
  }
  function add(id,{project=cwd,deps=[],seed=true,owned=[id+".txt"],reads=[],lane="lane-"+id}={}) {
    const brief=join(project,id+".json");
    const commands=["verify "+id];
    const plan={title:id,task:"Implement "+id+"\n"+commands.join("\n"),goal:{objective:"complete "+id},
      session:{id:"synthetic"},cwd:project,runner:"codex",model,reasoning_effort:effort,worker_profile:"standard",
      owned_paths:owned,workspace:{kind:"git_worktree",base_ref:H0},
      sandbox:{mode:"workspace-write",network_access:false,allowed_commands:probeCommands},
      context:{files:reads.map(path=>({path:join(project,path)})),contracts:[]},acceptance:{commands}};
    if (seed) {
      plan.preflight_id="seed-"+id;
      proof(plan.preflight_id,plan);
    }
    write(brief,plan);
    write(approval(id),{approved:true,id,queue:file,brief,brief_sha256:digest(brief),
      cwd:project,base_ref:H0,runner:"codex",model,owned_paths:owned,depends_on:deps,
      acceptance:plan.acceptance,preflight_id:plan.preflight_id,context_sha256:plan.context.files.map(f=>digest(f.path)),
      refresh:{allow_descendant:true,probe_commands:probeCommands,inputs:[]}});
    const task={id,status:"deferred",runner:"codex",model,phase:"registered",lane,cwd:project,depends_on:deps};
    queue.tasks.push(task);
    return task;
  }
  function legacy(id,settings) {
    const task=add(id,settings);
    const {brief,owned_paths}=read(approval(id));
    return Object.assign(task,{status:"pending",brief,owned_paths});
  }
  function worker(id,project,base,commands) {
    const task_id="worker-"+id;
    const data={task_id,status:{id:task_id,project_root:project,status:"completed",run_count:1,base_commit:base},
      result:{task_id,status:"completed",run_count:1,exit_code:0,acceptance:{configured:true,run:1,
        status:"passed",passed:true,commands,checks:commands.map(command=>({command,exit_code:0}))}}};
    workers.set(task_id,data);
    return data;
  }
  function done(id,project=cwd) {
    const data=worker(id,project,H0,["verify "+id]);
    const task={id,status:"done",phase:"done",runner:"codex",cwd:project,owned_paths:[id+".txt"],worker_id:data.task_id};
    queue.tasks.push(task);
    return task;
  }
  function land(id,head=H0) {
    const data=workers.get("worker-"+id);
    data.result.landed={at:"now",head};
    heads.set(data.status.project_root,head);
  }
  function wake() {
    const path=join(file+".approvals","event");
    fs.writeFileSync(path,"event");
  }
  function block(id) {
    const gate=Promise.withResolvers();
    gates.set(id,gate);
    return gate.resolve;
  }
  const options={
    autoPromote:true,land:false,signal:signal.signal,
    lookupBaseActivity:()=>[],
    lookupLanding(id) {
      const data=workers.get(id);
      const landed=data?.result.landed;
      return landed && {id,landed_at:landed.at,landed_head:landed.head,status:"completed",run_count:1,
        check_run:1,check_status:"passed"};
    },
    admissionGit(project,args) {
      assert.ok(heads.has(project));
      const ok=stdout=>({status:0,stdout});
      if (args[0]==="rev-parse") {
        if (args[1]==="HEAD") return ok(heads.get(project));
        if (args[1]==="--show-toplevel") return ok(project);
        if (args[1]==="--absolute-git-dir") return ok(indexes.get(project).gitDir);
      }
      if (args[0]==="merge-base") {
        assert.equal(args[1],"--is-ancestor");
        return {status:args[2]<=args[3] && args[3]===heads.get(project) ? 0 : 1};
      }
      const index=indexes.get(project);
      if (args[0]==="ls-files") {
        assert.deepEqual(args,["ls-files","--unmerged","-z"]);
        return index.unmerged;
      }
      if (args[0]==="diff") {
        assert.deepEqual(args,["diff","--cached","--quiet","--no-ext-diff","--ignore-submodules=none",heads.get(project),"--"]);
        index.checks++;
        return index.cached;
      }
      assert.equal(args[0],"--literal-pathspecs");
      return ok("");
    },
    readAdmissionWorker({task_id,include}) {
      reads.get(task_id)?.resolve();
      reads.delete(task_id);
      return include[1]==="result" ? workers.get(task_id) : proofs.get(task_id);
    },
    startAdmissionProbe:probeStarter((tool,payload)=>{
      const id="fresh-"+(probes.length+1);
      probes.push({tool,payload,id});
      events.push("probe:"+payload.title);
      proof(id,payload,true);
      return {id};
    }),
    async executeTask(path,{snapshotBrief:brief,onPhase,slot}) {
      const id=brief.title;
      calls.push(id);
      events.push("start:"+id);
      try {
        assert.equal(brief.session.id,"synthetic");
        assert.equal(brief.runner,"codex");
        assert.equal(brief.model,model);
        assert.equal(brief.workspace.kind,"git_worktree");
        assert.equal(brief.workspace.base_ref,heads.get(brief.cwd));
        assert.deepEqual(brief.owned_paths,row(id).owned_paths);
        const probe=proofs.get(brief.preflight_id);
        assert.equal(probe.preflight.status,"passed");
        assert.equal(probe.status.base_commit,brief.workspace.base_ref);
        assert.deepEqual(brief.acceptance.commands,["verify "+id]);
        if (options.autoPromote && queue.tasks.some(task=>task.id===id && task.status==="pending" && !task.admission)) {
          assert.notEqual(row(id).status,"running");
          assert.equal(row(id).started_at,undefined);
        }
        assert.equal(row(id).brief,path);
        const {task_id:workerId,result}=worker(id,brief.cwd,brief.workspace.base_ref,brief.acceptance.commands);
        onPhase("coding",{worker_id:workerId,base_commit:brief.workspace.base_ref});
        assert.equal(row(id).status,"running");
        assert.ok(row(id).started_at);
        assert.equal(row(id).worker_id,workerId);
        assert.equal(row(id).base_commit,brief.workspace.base_ref);
        if (gates.has(id)) await gates.get(id).promise;
        const checking={...result,acceptance:{configured:true,run:1,status:"running"}};
        slot.park(checking,checking.run_count);
        onPhase("acceptance");
        assert.equal(row(id).phase,"acceptance");
        assert.equal(row(id).worker_id,workerId);
        if (gates.has("park-"+id)) await gates.get("park-"+id).promise;
        const ok=verifiedChecks(result,brief);
        events.push("done:"+id);
        return {ok,workerId,run:result.run_count,acceptance:result.acceptance,blocked:!ok,error:ok ? undefined : "failed"};
      } catch (error) { errors.push(error); throw error; }
    }
  };
  function start(restart=false) {
    if (!restart) write(file,queue);
    run=runQueue(file,options);
    return run;
  }
  async function stop() {
    signal.abort();
    const result=await run;
    assert.equal(result.ok,false);
    assert.equal(result.error,"auto_stopped");
    assert.equal(fs.existsSync(lock),false);
  }
  return {file,root,cwd,lock,approval,queue,project,tasks,row,until,nextRead,proof,proofs,add,legacy,workers,done,land,
    heads,indexes,wake,block,gates,calls,events,probes,probeCommands,options,start,stop,signal};
}

test("rolling does not inspect the rest of a batch before starting the first approved coder",timeout,async t=>{
  const f=fixture(t);
  f.queue.provider_limits.codex=8;
  const ids=[..."ABCDEFGH"];
  for (const id of ids) { f.add(id); f.block(id); }
  const readWorker=f.options.readAdmissionWorker;
  const firstChecks=new Map();
  f.options.readAdmissionWorker=args=>{
    if (!firstChecks.has(args.task_id)) firstChecks.set(args.task_id,[...f.calls]);
    return readWorker(args);
  };
  f.start();
  await f.until(()=>f.row("H").worker_id);
  assert.deepEqual(f.calls,ids);
  for (const [index,id] of ids.entries())
    assert.deepEqual(firstChecks.get("seed-"+id),ids.slice(0,index));
});

test("rolling gives completed preflights an event turn between submissions",timeout,async t=>{
  const f=fixture(t);
  f.queue.provider_limits.codex=8;
  for (const id of ["A","B","C"]) f.add(id,{seed:false});
  const submit=f.options.startAdmissionProbe;
  const turns=[];
  f.options.startAdmissionProbe=async payload=>{
    turns.push("submit:"+payload.title);
    const receipt=await submit(payload);
    await new Promise(resolve=>setImmediate(resolve));
    turns.push("receipt:"+payload.title);
    return receipt;
  };
  f.start();
  await f.until(()=>read(f.file).deferred_probes?.filter(r=>r.state==="probing").length===3);
  assert.ok(turns.indexOf("receipt:A")<turns.indexOf("submit:C"),JSON.stringify(turns));
  assert.equal(f.probes.length,3);
});

test("rolling owner handles a queued stop between productive passes",timeout,async t=>{
  const f=fixture(t);
  f.queue.provider_limits.codex=1;
  f.add("first");
  f.add("second");
  f.add("third");
  const execute=f.options.executeTask;
  f.options.executeTask=(path,options)=>{
    if (options.snapshotBrief.title==="first") setImmediate(()=>f.signal.abort());
    return execute(path,options);
  };
  const result=await f.start();
  assert.equal(result.error,"auto_stopped");
  assert.deepEqual(f.calls,["first"]);
  assert.equal(fs.existsSync(f.lock),false);
});

test("A and C run on H0; only proven A on H1 unlocks B in the same dispatcher",timeout,async t=>{
  const f=fixture(t);
  f.add("A"); f.add("B",{deps:["A"]}); f.add("C");
  const source=read(f.approval("B"));
  const original=[digest(source.brief),digest(f.approval("B"))];
  write(f.file,f.queue);
  assert.equal((await runQueue(f.file,{...f.options,executeTask:undefined})).error,"auto_executor_required");
  assert.equal(fs.existsSync(f.lock),false);
  const finish=f.block("A");
  f.start();
  await f.until(()=>f.row("C").status==="done");
  assert.equal(f.row("A").phase,"coding");
  const owner=read(f.lock);
  finish();
  await f.until(()=>f.row("A").status==="done");
  assert.equal((await runQueue(f.file,f.options)).error,"dispatcher_lock_exists");
  const observed=Promise.withResolvers();
  const lookup=f.options.lookupLanding;
  f.options.lookupLanding=id=>{ observed.resolve(); return lookup(id); };
  assert.equal(notifyLanding("worker-A",f.root),1);
  await observed.promise;
  assert.deepEqual(f.calls,["A","C"]);
  assert.equal(f.probes.length,0);
  assert.equal(f.row("B").phase,"registered");
  const running=f.nextRead("fresh-1");
  f.land("A",H1);
  assert.equal(notifyLanding("worker-A",f.root),1);
  await running;
  assert.equal(f.row("A").status,"landed");
  assert.equal(f.row("B").worker_id,undefined);
  const plan=read(source.brief);
  plan.workspace.base_ref=H1;
  assert.deepEqual(f.probes,[{tool:"preflight_worker",payload:preflightFromBrief(plan,f.probeCommands),id:"fresh-1"}]);
  f.proof("fresh-1",plan);
  f.wake();
  await f.until(()=>f.row("B").status==="done");
  assert.deepEqual(read(f.lock),owner);
  assert.deepEqual(f.events,["start:A","start:C","done:C","done:A","probe:B","start:B","done:B"]);
  assert.deepEqual(f.tasks().map(t=>t.id),["A","B","C"]);
  assert.equal(f.row("B").worker_id,"worker-B");
  assert.equal(f.row("B").admission.previous.status,"deferred");
  assert.equal(f.row("B").admission.base_ref,H1);
  assert.equal(f.row("B").admission.preflight_id,"fresh-1");
  assert.equal(read(f.file).deferred_probes[0].state,"passed");
  assert.deepEqual([digest(source.brief),digest(f.approval("B"))],original);
  await f.stop();
});

test("lead limit is a threshold, not credit: 6,5,4,3 remain paused until 2",timeout,async t=>{
  const f=fixture(t);
  for (let n=1;n<=6;n++) f.done("D"+n);
  f.add("next",{seed:false});
  const lookup=f.options.lookupLanding;
  let checked=Promise.withResolvers();
  f.options.lookupLanding=id=>{
    if (id==="worker-D6") checked.resolve();
    return lookup(id);
  };
  f.start();
  await checked.promise;
  const owner=read(f.lock);
  assert.equal((await runQueue(f.file,f.options)).error,"dispatcher_lock_exists");
  for (let n=0;n<=4;n++) {
    checked=Promise.withResolvers();
    if (n) f.land("D"+n);
    notifyLanding("worker-D"+(n || 1),f.root);
    await checked.promise;
    assert.equal(f.tasks().filter(row=>row.status==="done").length,6-n);
    assert.deepEqual(read(f.lock),owner);
    if (n<4) assert.deepEqual(f.events,[]);
  }
  await f.until(()=>read(f.file).deferred_probes?.[0]?.state==="probing");
  f.proof("fresh-1",f.probes[0].payload);
  f.wake();
  await f.until(()=>f.row("next").status==="done");
  assert.deepEqual(f.events,["probe:next","start:next","done:next"]);
  assert.deepEqual(f.tasks().slice(0,6).map(t=>t.worker_id),[1,2,3,4,5,6].map(n=>"worker-D"+n));
  assert.deepEqual(f.tasks().slice(4,6).map(t=>t.status),["done","done"]);
  assert.equal(read(f.file).maxAwaitingLead,3);
  await f.stop();
});

test("last active finishes at exactly 3/3; missed landing notification is recovered",timeout,async t=>{
  const f=fixture(t);
  f.done("one"); f.done("two"); f.add("last"); f.add("next");
  f.queue.provider_limits.codex=1;
  const release=f.block("last");
  f.start();
  await f.until(()=>f.row("last").worker_id);
  release();
  await f.until(()=>f.row("last").status==="done");
  assert.equal((await runQueue(f.file,f.options)).error,"dispatcher_lock_exists");
  assert.deepEqual(f.calls,["last"]);
  f.land("two");
  await f.until(()=>f.row("next").status==="done");
  assert.deepEqual(f.calls,["last","next"]);
  await f.stop();
});

test("base drain is per project; active, uncertain DB and rework facts precede a fresh release",timeout,async t=>{
  const f=fixture(t);
  const y=f.project("other");
  f.queue.maxAwaitingLead=5;
  f.add("A"); f.add("X",{deps:["A"]}); f.add("Y",{project:y}); f.add("Z",{project:y,deps:["Y"]});
  const finish=f.block("A");
  let activity=()=>{ throw Error("private read error"); };
  f.options.lookupBaseActivity=cwd=>{ assert.equal(cwd,f.cwd); return activity(); };
  f.start();
  await f.until(()=>f.row("Y").status==="done");
  const hold=()=>holdBase(f.file,f.cwd);
  await assert.rejects(tryHoldBase(f.file,f.cwd),/base_not_quiet/);
  assert.deepEqual(read(f.file).auto_bases??[],[]);
  const lease=await hold();
  assert.equal(lease.phase,"draining");
  assert.deepEqual(lease.active,["worker-A"]);
  assert.notEqual(lease.lease,read(f.lock).token);
  await assert.rejects(holdBase(f.file,f.root),/unknown_project/);
  finish();
  await f.until(()=>f.row("A").status==="done");
  assert.equal((await hold()).phase,"draining");
  const idle={id:"outside",run_count:2,status:"completed",exit_code:0,check_run:2,check_status:"passed"};
  for (const patch of [{phase:"rework"},{claimed:1},{check_status:"running"},{check_run:null,check_status:"pending"}]) {
    activity=()=>[{...idle,...patch}];
    const state=await hold();
    assert.equal(state.phase,"draining");
    assert.deepEqual(state.active,["outside"]);
    assert.equal(state.lease,lease.lease);
    await assert.rejects(releaseBase(f.file,f.cwd,state.lease),/not_quiet/);
  }
  activity=()=>[idle];
  const held=await hold();
  assert.equal(held.phase,"held");
  assert.equal(held.head,H0);
  await assert.rejects(tryHoldBase(f.file,f.cwd),/base_not_quiet/);
  assert.deepEqual(held.awaiting,["worker-A"]);
  assert.deepEqual(read(f.file).auto_bases,[held]);
  await assert.rejects(releaseBase(f.file,y,held.lease),/invalid_lease/);
  await assert.rejects(releaseBase(f.file,f.cwd,"wrong"),/invalid_lease/);
  f.land("A",H1); f.land("Y");
  notifyLanding("worker-Y",f.root);
  await f.until(()=>f.row("Z").status==="done");
  assert.deepEqual(f.calls,["A","Y","Z"]);
  assert.equal(f.probes.length,0);
  const released=await releaseBase(f.file,f.cwd,held.lease);
  assert.equal(released.phase,"released");
  assert.equal(released.head,H1);
  await f.until(()=>read(f.file).deferred_probes?.[0]?.state==="probing");
  assert.equal(f.probes[0].payload.workspace.base_ref,H1);
  f.proof("fresh-1",f.probes[0].payload);
  f.wake();
  await f.until(()=>f.row("X").status==="done");
  assert.deepEqual(f.calls,["A","Y","Z","X"]);
  await f.stop();
  await assert.rejects(hold(),/unavailable/);
});

test("historical REBASE_HEAD permits a lease; release rechecks Git and claims while another project runs",timeout,async t=>{
  const f=fixture(t);
  const other=f.project("other");
  f.done("A"); f.add("B",{deps:["A"]});
  f.done("Y",other); f.add("Z",{project:other,deps:["Y"]});
  const index=f.indexes.get(f.cwd);
  const ref=join(index.gitDir,"REBASE_HEAD");
  fs.writeFileSync(ref,H2+"\n");
  let activity=[];
  f.options.lookupBaseActivity=()=>activity;
  f.start();
  const held=await tryHoldBase(f.file,f.cwd);
  assert.equal(held.phase,"held");
  assert.equal(held.head,H0);
  assert.ok(index.checks>0);
  const release=()=>releaseBase(f.file,f.cwd,held.lease);
  const rebase=join(index.gitDir,"rebase-merge");
  fs.mkdirSync(rebase);
  await assert.rejects(release(),/base_not_quiet/);
  const [protectedBase]=read(f.file).auto_bases;
  assert.equal(protectedBase.phase,"draining");
  assert.equal(protectedBase.lease,held.lease);
  f.land("A"); f.land("Y");
  notifyLanding("worker-Y",f.root);
  await f.until(()=>f.row("Z").status==="done");
  assert.deepEqual(f.calls,["Z"]);
  fs.rmdirSync(rebase);
  activity=[{id:"outside",claimed:1}];
  await assert.rejects(release(),/base_not_quiet/);
  assert.deepEqual(read(f.file).auto_bases[0].active,["outside"]);
  assert.deepEqual(f.calls,["Z"]);
  activity=[];
  const checks=index.checks;
  const released=await release();
  assert.equal(released.phase,"released");
  assert.equal(released.lease,held.lease);
  assert.ok(index.checks>checks);
  await f.until(()=>f.row("B").status==="done");
  assert.deepEqual(f.calls,["Z","B"]);
  assert.equal(fs.readFileSync(ref,"utf8"),H2+"\n");
  await f.stop();
});

test("unsafe worktree Git state keeps each AUTO lease draining and denies release",timeout,async t=>{
  const f=fixture(t);
  const projects=[];
  function project(name,historical=true) {
    const cwd=f.project(name);
    f.done(name,cwd);
    projects.push(cwd);
    const index=f.indexes.get(cwd);
    if (historical) fs.writeFileSync(join(index.gitDir,"REBASE_HEAD"),H2+"\n");
    return index;
  }
  for (const marker of ["rebase-merge","rebase-apply"]) for (const historical of [true,false]) {
    fs.mkdirSync(join(project(marker+historical,historical).gitDir,marker));
  }
  project("conflict").unmerged.stdout="100644 "+H0+" 3\toutside.txt\0";
  project("staged").cached.status=1;
  project("failed").cached.status=128;
  project("unknown").cached=undefined;
  project("incomplete").unmerged={status:0};
  fs.writeFileSync(join(project("locked").gitDir,"index.lock"),"");
  fs.writeFileSync(join(project("broken",false).gitDir,"REBASE_HEAD"),"0".repeat(40)+"\n");
  f.start();
  for (const cwd of projects) {
    const state=await holdBase(f.file,cwd);
    assert.equal(state.phase,"draining",cwd);
    await assert.rejects(releaseBase(f.file,cwd,state.lease),/base_not_quiet/);
    const saved=read(f.file).auto_bases.find(base=>base.cwd===cwd);
    assert.equal(saved.phase,"draining");
    assert.equal(saved.lease,state.lease);
  }
  assert.deepEqual(f.events,[]);
  await f.stop();
});

test("recover a paused project under a new lease, never an old token",timeout,async t=>{
  const f=fixture(t);
  f.done("A"); f.add("B",{deps:["A"]});
  f.start();
  await f.until(()=>fs.existsSync(f.lock));
  const first=await holdBase(f.file,f.cwd);
  await f.stop();
  f.land("A");
  const controller=new AbortController();
  f.options.signal=controller.signal;
  const run=f.start(true);
  try {
    await assert.rejects(releaseBase(f.file,f.cwd,first.lease),/invalid_lease/);
    const next=await holdBase(f.file,f.cwd);
    assert.notEqual(next.lease,first.lease);
    assert.equal(next.phase,"held");
    assert.deepEqual(f.calls,[]);
    await releaseBase(f.file,f.cwd,next.lease);
    await f.until(()=>f.row("B").status==="done");
  } finally { controller.abort(); }
  assert.equal((await run).error,"auto_stopped");
});

test("a streamed admission sees a newly started repair before its SQL claim and skips just the overlapping row",t=>{
  const f=fixture(t);
  const rows=["a","b","c"].map(id=>({id,cwd:f.cwd,status:"pending",owned_paths:[id+".ts"],read_paths:[],admission:{}}));
  const returning=[];
  const wake={returning:()=>returning,held:()=>false,allowed:()=>true,graph:()=>null};
  const owner={check(){},faults:new QueueFaults()};
  const auto=deferredAuto(f.file,{tasks:rows},owner,{}, {wake},()=>{});
  const iter=auto.candidates([],new Map(),3,[],undefined,true);
  const current=()=>iter.next().value.find(t=>t.status==="pending").id;
  assert.equal(current(),"a");
  returning.push({id:"retry",cwd:f.cwd,owned_paths:["b.ts"]});
  assert.equal(current(),"c");
  assert.equal(iter.next().done,true);
});

async function withAuto(f,run) {
  const faults=new QueueFaults();
  faults.registrations=new Set(f.queue.tasks.map(task=>task.id));
  return exclusiveQueue(f.file,async (file,owner)=>{
    const queue=read(file);
    const slots=modelSlots(queue.provider_limits.codex,()=>{});
    const finished=[];
    const start=slots.start;
    slots.start=id=>{
      const lease=start(id);
      return {...lease,finish() {
        lease.finish();
        finished.push({key:id.description,at:performance.now()});
      }};
    };
    const auto=deferredAuto(file,queue,owner,f.options,f.options,()=>saveQueue(file,queue,owner));
    auto.restore(slots);
    const actions=new Map();
    auto.candidates([],actions,slots.free,[]);
    for (const [id,action] of actions) {
      assert.equal(action.state,"needs_probe");
      assert.equal(auto.admit(queue.tasks.find(task=>task.id===id),action,slots),true);
    }
    await Promise.all(auto.submissions.values());
    return run({auto,queue,owner,slots,finished,faults});
  },undefined,faults);
}

test("two terminal leases retire before any admission Git; rolling restart rechecks both at start",timeout,async t=>{
  const f=fixture(t);
  const other=f.project("second");
  f.add("A",{seed:false});
  f.add("B",{project:other,seed:false});
  write(f.file,f.queue);
  const marks=new Map();
  const mark=name=>{ if (!marks.has(name)) marks.set(name,performance.now()); };
  const calls=[];
  let git=0,authorized=0;
  const lookup=f.options.readAdmissionWorker;
  const checkGit=f.options.admissionGit;
  const execute=f.options.executeTask;
  f.options.readAdmissionWorker=args=>{
    calls.push(args.task_id);
    mark("read:"+args.task_id);
    return lookup(args);
  };
  await withAuto(f,async ({auto,queue,owner,slots,finished})=>{
    assert.equal(slots.free,0);
    assert.equal(auto.count,2);
    assert.deepEqual(calls,[]);
    const saved=owner.saved;
    owner.saved=bytes=>{
      saved(bytes);
      const state=read(f.file);
      const passed=state.deferred_probes.filter(row=>row.state==="passed");
      mark("saved:"+passed.at(-1).id);
      assert.deepEqual(state.auto_reservations.map(row=>row.id),passed.length===1 ? ["B"] : []);
      assert.equal(slots.free,passed.length-1);
    };
    f.options.authorize=()=>authorized++;
    f.options.admissionGit=(cwd,args)=>{
      if (++git===1) {
        mark("git");
        assert.equal(cwd,f.cwd);
        createHash("sha256").update(Buffer.alloc(8*1024*1024)).digest();
      }
      return checkGit(cwd,args);
    };
    for (const {id,payload} of f.probes) f.proof(id,payload);
    mark("terminal");
    await auto.poll();
    assert.equal(auto.submissions.size,0);
    await auto.poll();
    assert.equal(slots.free,2);
    assert.equal(auto.count,0);
    assert.deepEqual(auto.probeClaims(),[]);
    assert.deepEqual(queue.deferred_probes.map(p=>p.state),["passed","passed"]);
    assert.deepEqual(finished.map(row=>row.key),queue.deferred_probes.map(p=>p.key));
    marks.set("finish:A",finished[0].at);
    marks.set("finish:B",finished[1].at);
    assert.deepEqual(calls,["fresh-1","fresh-2"]);
    assert.equal(authorized,0);
    assert.equal(git,0);
  });
  const releaseA=f.block("A"),releaseB=f.block("B");
  f.options.executeTask=(path,options)=>{
    mark("start:"+options.snapshotBrief.title);
    return execute(path,options);
  };
  f.start(true);
  await f.until(()=>f.row("A").worker_id && f.row("B").worker_id);
  assert.deepEqual(f.calls,["A","B"]);
  assert.equal(f.probes.length,2);
  assert.ok(git>0);
  for (const {id} of f.probes) assert.equal(calls.filter(value=>value===id).length,4);
  const order=["terminal","read:fresh-1","saved:A","finish:A","read:fresh-2","saved:B","finish:B","git","start:A"];
  const times=order.map(name=>marks.get(name));
  assert.ok(times.every((value,index)=>Number.isFinite(value) && (!index || value>=times[index-1])));
  t.diagnostic(order.map((name,i)=>name+"="+(times[i]-times[0]).toFixed(2)+"ms").join(" ")+
    "; poll: reads=2 finishes=2 Git=0 authorize=0; restart: Git="+git+" proof reads="+(calls.length-2));
  releaseA();
  releaseB();
  await f.stop();
});

test("rolling progress cannot starve a settled probe behind a chain of new approvals",timeout,async t=>{
  const f=fixture(t);
  f.queue.provider_limits.codex=8;
  f.add("A",{seed:false});
  const chain=[..."BCDEFGH"];
  const approvals=new Map();
  for (const id of chain) {
    f.legacy(id);
    if (id!=="B") {
      approvals.set(id,read(f.approval(id)));
      fs.unlinkSync(f.approval(id));
    }
  }
  for (const id of ["A",...chain]) f.block(id);
  const {startAdmissionProbe,readAdmissionWorker,executeTask}=f.options;
  const starts=[];
  let terminal,firstRead;
  f.options.startAdmissionProbe=async payload=>{
    const id=await startAdmissionProbe(payload);
    f.proof(id,payload);
    terminal=performance.now();
    return id;
  };
  f.options.readAdmissionWorker=args=>{
    if (args.task_id==="fresh-1" && !firstRead)
      firstRead={at:performance.now(),count:starts.length,queue:read(f.file)};
    return readAdmissionWorker(args);
  };
  f.options.executeTask=(path,options)=>{
    const id=options.snapshotBrief.title;
    const state=read(f.file);
    starts.push({id,at:performance.now(),probe:state.deferred_probes[0].state,held:state.auto_reservations.length});
    const index=chain.indexOf(id);
    if (index>=0 && index+1<chain.length) {
      const next=chain[index+1];
      write(f.approval(next),approvals.get(next));
    }
    return executeTask(path,options);
  };
  f.start();
  try {
    await f.until(()=>f.row("A").worker_id && f.row("H").worker_id);
    assert.equal(f.probes.length,1);
    assert.deepEqual(f.calls.filter(id=>id!=="A"),chain);
    assert.equal(starts.length,8);
    assert.equal(firstRead.queue.deferred_probes[0].state,"probing");
    assert.equal(firstRead.queue.auto_reservations.length,1);
    assert.ok(firstRead.count>0 && firstRead.count<chain.length);
    const before=starts.slice(0,firstRead.count);
    assert.ok(before.every(row=>row.held===1 && ["claimed","probing"].includes(row.probe)));
    assert.ok(before.filter(row=>row.probe==="probing").length<=1);
    assert.ok(starts.slice(firstRead.count).every(row=>row.held===0 && row.probe==="passed"));
    assert.equal(f.row("A").admission.preflight_id,"fresh-1");
    const start=starts.find(row=>row.id==="A");
    t.diagnostic("progress: "+starts.map(row=>row.id+":"+row.probe).join(" ")+
      "; terminal to poll="+(firstRead.at-terminal).toFixed(2)+"ms, start A="+(start.at-terminal).toFixed(2)+"ms");
  } finally {
    f.signal.abort();
    for (const gate of f.gates.values()) gate.resolve();
  }
  await f.stop();
});

test("rolling polls A and B before admission while C awaits its receipt and D is pending",timeout,async t=>{
  const f=fixture(t);
  f.queue.provider_limits.codex=3;
  const input=join(f.cwd,"input.txt");
  fs.writeFileSync(input,"signed");
  f.add("A",{seed:false,reads:["input.txt"]});
  f.add("B",{seed:false});
  f.add("C",{seed:false});
  f.legacy("conflict",{owned:["C.txt"]});
  f.legacy("D");
  f.legacy("overflow");
  const receipt=f.block("receipt");
  f.block("B");
  f.block("D");
  const {startAdmissionProbe,readAdmissionWorker,admissionGit,executeTask}=f.options;
  f.options.startAdmissionProbe=async payload=>{
    const id=await startAdmissionProbe(payload);
    if (payload.title==="C") await f.gates.get("receipt").promise;
    return id;
  };
  let terminal,firstGit,firstStart;
  const reads=[];
  f.options.readAdmissionWorker=args=>{
    if (terminal!==undefined) reads.push(args.task_id);
    return readAdmissionWorker(args);
  };
  f.options.admissionGit=(cwd,args)=>{
    if (terminal!==undefined && !firstGit) {
      firstGit={at:performance.now(),reads:[...reads],queue:read(f.file)};
      createHash("sha256").update(Buffer.alloc(8*1024*1024)).digest();
    }
    return admissionGit(cwd,args);
  };
  f.options.executeTask=(path,options)=>{
    firstStart ??= {at:performance.now(),reads:[...reads]};
    return executeTask(path,options);
  };
  const bothPolling=f.nextRead("fresh-2");
  f.start();
  try {
    await bothPolling;
    const before=read(f.file);
    assert.deepEqual(before.deferred_probes.map(p=>p.state),["probing","probing","claimed"]);
    assert.equal(f.row("D").status,"pending");
    assert.deepEqual(f.calls,[]);
    const claim=before.deferred_probes[2];
    const footprint=before.auto_reservations.find(row=>row.key===claim.key);
    assert.equal(footprint.id,"C");
    fs.writeFileSync(input,"changed after submission");
    for (const {id,payload} of f.probes.slice(0,2)) f.proof(id,payload);
    terminal=performance.now();
    f.wake();
    await f.until(()=>f.row("B").worker_id && f.row("D").worker_id);
    assert.deepEqual(firstGit.reads,["fresh-1","fresh-2"]);
    assert.deepEqual(firstGit.queue.deferred_probes,[...before.deferred_probes.slice(0,2)
      .map(row=>({...row,state:"passed"})),claim]);
    assert.deepEqual(firstGit.queue.auto_reservations,[footprint]);
    // The first coder starts before D's admission. Both must be running
    // concurrently while C holds the third slot and before either finishes.
    assert.equal(firstStart.reads.includes("seed-D"),false);
    assert.ok(reads.includes("seed-D"));
    assert.deepEqual(["B","D"].map(id=>f.row(id).status),["running","running"]);
    assert.deepEqual(f.calls,["B","D"]);
    assert.equal(f.probes.length,3);
    assert.equal(reads.includes("fresh-3"),false);
    assert.deepEqual(read(f.file).deferred_probes[2],claim);
    assert.deepEqual(read(f.file).auto_reservations,[footprint]);
    t.diagnostic("rolling: terminal to first Git="+(firstGit.at-terminal).toFixed(2)+
      "ms, first start="+(firstStart.at-terminal).toFixed(2)+"ms; A/B passed, C claimed, B+D coding");
  } finally {
    f.signal.abort();
    receipt();
    for (const gate of f.gates.values()) gate.resolve();
  }
  await f.stop();
});

test("an ambiguous first run keeps its lease across restart; a proven failure retires only its own",async t=>{
  const f=fixture(t);
  f.add("A",{seed:false});
  f.add("B",{seed:false});
  write(f.file,f.queue);
  await withAuto(f,async ({auto,slots,finished})=>{
    const [a,b]=f.probes;
    f.proof(a.id,a.payload);
    f.proof(b.id,b.payload);
    const stale=f.proofs.get(a.id);
    stale.status.run_count=2;
    stale.preflight.run=1;
    const failed=f.proofs.get(b.id);
    failed.status.status="failed";
    failed.preflight.status="failed";
    const before=read(f.file);
    await auto.poll();
    const state=read(f.file);
    assert.deepEqual(state.deferred_probes,[before.deferred_probes[0],{...before.deferred_probes[1],state:"failed"}]);
    assert.deepEqual(state.auto_reservations,[before.auto_reservations[0]]);
    assert.deepEqual(finished.map(row=>row.key),[before.deferred_probes[1].key]);
    assert.equal(slots.free,1);
    assert.equal(auto.probeClaims()[0].worker_id,a.id);
  });
  await withAuto(f,async ({auto,slots,finished})=>{
    assert.equal(slots.free,1);
    const [a]=f.probes;
    const original=read(f.file);
    for (const change of [
      reply=>reply.preflight.run_count=2,
      reply=>reply.preflight.task_id="fresh-2",
      reply=>reply.status.worker_profile="complex",
      reply=>reply.preflight.contract_hash="f".repeat(64),
      reply=>delete reply.preflight.contract,
      reply=>reply.status.status="running",
      ()=>f.proofs.delete(a.id)
    ]) {
      f.proof(a.id,a.payload);
      change(f.proofs.get(a.id));
      await auto.poll();
      assert.deepEqual(read(f.file),original);
      assert.equal(slots.free,1);
      assert.deepEqual(finished,[]);
    }
    f.proof(a.id,a.payload);
    await auto.poll();
    assert.equal(slots.free,2);
    assert.equal(finished.length,1);
    assert.deepEqual(read(f.file).deferred_probes.map(row=>row.state),["passed","failed"]);
    const actions=new Map();
    auto.candidates([],actions,2,[]);
    assert.deepEqual([...actions.keys()],["A"]);
    assert.equal(f.probes.length,2);
  });
});

for (const failure of ["owner","before_rename","confirm"]) {
  test("no lease release on terminal "+failure+" failure; restart trusts only the disk",async t=>{
    const f=fixture(t);
    f.queue.provider_limits.codex=1;
    f.add("A",{seed:false});
    write(f.file,f.queue);
    let fault,held;
    await assert.rejects(withAuto(f,async ({auto,slots,finished,owner,faults})=>{
      const [probe]=f.probes;
      f.proof(probe.id,probe.payload);
      const lookup=f.options.readAdmissionWorker;
      const check=owner.check;
      const saved=owner.saved;
      if (failure==="owner") f.options.readAdmissionWorker=args=>{
        const reply=lookup(args);
        write(f.lock,{token:"other"});
        return reply;
      };
      if (failure==="before_rename") owner.check=stage=>{
        check(stage);
        if (stage==="before_rename") throw Object.assign(Error("private"),{code:"EIO"});
      };
      if (failure==="confirm") owner.saved=bytes=>{
        saved(bytes);
        throw Object.assign(Error("private"),{code:"EIO"});
      };
      try { await auto.poll(); }
      finally {
        fault=faults.primary;
        f.options.readAdmissionWorker=lookup;
        held={finished,free:slots.free,count:auto.count};
      }
    }),/admission_io_failed_check_queue/);
    if (failure==="owner") fs.unlinkSync(f.lock);
    assert.deepEqual(held,{finished:[],free:0,count:1});
    assert.equal(fault.phase,"probe_poll");
    assert.equal(fault.worker_id,"fresh-1");
    assert.equal(fault.reason,failure==="owner" ? "dispatcher_token_changed_check_queue" : "queue_write_failed_check_queue");
    assert.equal(read(f.file).deferred_probes[0].state,failure==="confirm" ? "passed" : "probing");
    f.start(true);
    await f.until(()=>f.row("A").status==="done");
    assert.equal(f.row("A").admission.preflight_id,"fresh-1");
    assert.deepEqual(f.calls,["A"]);
    assert.equal(f.probes.length,1);
    await f.stop();
  });
}

test("rolling 7 + 1: only an independent start can reuse the slot after final input drift",timeout,async t=>{
  const f=fixture(t);
  f.queue.provider_limits.codex=8;
  const busy=Array.from({length:7},(_,i)=>"busy"+i);
  for (const id of busy) { f.add(id); f.block(id); }
  const input=join(f.cwd,"input.txt");
  fs.writeFileSync(input,"signed");
  f.legacy("A",{seed:false,reads:["input.txt"]});
  f.add("conflict",{owned:["busy0.txt"]});
  f.add("free");
  f.block("free");
  const running=f.nextRead("fresh-1");
  const lookup=f.options.readAdmissionWorker;
  let reads=0,issueRead;
  f.options.readAdmissionWorker=args=>{
    if (args.task_id==="fresh-1" && f.proofs.get(args.task_id).preflight.terminal) {
      reads++;
      if (f.row("A").status==="issuing") {
        fs.writeFileSync(input,"changed at issue");
        issueRead=reads;
      }
    }
    return lookup(args);
  };
  f.start();
  await running;
  assert.deepEqual(f.calls,busy);
  assert.equal(read(f.file).auto_reservations.length,1);
  const [probe]=f.probes;
  f.proof(probe.id,probe.payload);
  f.proofs.get(probe.id).status.run_count=2;
  const ambiguous=f.nextRead(probe.id);
  f.wake();
  await ambiguous;
  assert.equal(read(f.file).deferred_probes[0].state,"probing");
  assert.deepEqual(f.calls,busy);
  reads=0;
  f.proof(probe.id,probe.payload);
  f.wake();
  await f.until(()=>f.row("free").worker_id);
  assert.equal(issueRead,4);
  assert.equal(f.row("A").admission_history[0].reason,"context_changed");
  assert.equal(read(f.file).deferred_probes[0].state,"passed");
  assert.deepEqual(read(f.file).auto_reservations,[]);
  assert.equal(f.probes.length,1);
  assert.deepEqual(f.calls,[...busy,"free"]);
  assert.equal(f.tasks().filter(row=>row.phase==="coding").length,8);
  f.signal.abort();
  for (const gate of f.gates.values()) gate.resolve();
  await f.stop();
});

test("unknown submission holds its paths and slot across restart but independent work continues",timeout,async t=>{
  const f=fixture(t);
  fs.writeFileSync(join(f.cwd,"shared.txt"),"input");
  f.add("B",{seed:false,reads:["shared.txt"]});
  f.add("busy",{owned:["shared.txt"]});
  f.add("same",{lane:"lane-B"});
  f.add("C");
  let attempts=0;
  const receipt=Promise.withResolvers();
  f.options.startAdmissionProbe=async ()=>{ attempts++; await receipt.promise; throw Error("private"); };
  f.start();
  try {
    await f.until(()=>f.row("C").status==="done");
    assert.deepEqual(f.calls,["C"]);
    assert.equal(read(f.file).deferred_probes[0].state,"claimed");
  } finally { receipt.resolve(); }
  await f.stop();
  const controller=new AbortController();
  f.options.signal=controller.signal;
  const run=f.start(true);
  try {
    const hold=await holdBase(f.file,f.cwd);
    assert.equal(hold.phase,"draining");
    assert.equal(attempts,1);
    assert.equal(f.row("B").worker_id,undefined);
    assert.deepEqual(f.calls,["C"]);
  } finally { controller.abort(); await run; }
});

test("cold recovery polls the original probe and drains it before retargeting HEAD twice",timeout,async t=>{
  const f=fixture(t);
  f.add("B",{seed:false});
  f.add("other",{owned:["B.txt"]});
  const first=f.nextRead("fresh-1");
  f.start();
  await first;
  await f.stop();
  f.heads.set(f.cwd,H1);
  const controller=new AbortController();
  f.options.signal=controller.signal;
  const original=f.nextRead("fresh-1");
  const run=f.start(true);
  try {
    await original;
    assert.equal(f.probes.length,1);
    assert.deepEqual(f.calls,[]);
    for (const [index,head] of [[0,H1],[1,H2]]) {
      const next=f.nextRead("fresh-"+(index+2));
      f.heads.set(f.cwd,head);
      f.proof(f.probes[index].id,f.probes[index].payload);
      f.wake();
      await next;
      assert.equal(f.probes[index+1].payload.workspace.base_ref,head);
      assert.deepEqual(f.calls,[]);
    }
    f.proof("fresh-3",f.probes[2].payload);
    f.wake();
    await f.until(()=>f.row("B").status==="done");
    assert.equal(f.row("B").admission.preflight_id,"fresh-3");
    assert.deepEqual(read(f.file).deferred_probes.map(p=>p.state),["passed","passed","passed"]);
    assert.deepEqual(f.calls,["B"]);
  } finally { controller.abort(); await run; }
});

test("forged documentary pins, failed, stale and foreign parents hold promoted and legacy children only",timeout,async t=>{
  const f=fixture(t);
  const other=f.project("other");
  for (const id of ["failed","foreign","stale","good"]) {
    const task=f.done(id);
    f.land(id);
    Object.assign(task,{status:"landed",landed_head:H0});
  }
  f.workers.get("worker-failed").result.status="failed";
  f.workers.get("worker-foreign").status.project_root=other;
  f.workers.get("worker-stale").result.acceptance.stale=true;
  const document=f.add("doc",{seed:false});
  Object.assign(document,{manual_check:true,phase:"Удержание текущего пина Dub (без смены кода)"});
  const noCode=f.add("noCode");
  Object.assign(noCode,{manual_check:true,phase:"Сверка updates · без выдачи кода",status:"done"});
  for (const id of ["doc","noCode","failed","foreign","stale"]) {
    f.add("child-"+id,{deps:[id],seed:false});
    const pending=f.add("old-"+id,{deps:[id]});
    Object.assign(pending,{status:"pending",brief:read(f.approval(pending.id)).brief});
  }
  const no=f.add("bad");
  fs.writeFileSync(f.approval(no.id),"{");
  f.add("unavailable"); f.proofs.delete("seed-unavailable");
  f.add("denied"); write(f.approval("denied"),{approved:false});
  f.add("child-good",{deps:["good"]}); f.add("C");
  f.start();
  await f.until(()=>f.row("C").status==="done");
  await assert.rejects(submitPromote(f.file,[f.approval("doc")]),/dependency_unverified/);
  assert.deepEqual(f.row("doc"),document);
  assert.deepEqual(f.row("noCode"),noCode);
  assert.deepEqual(f.calls,["child-good","C"]);
  assert.deepEqual(f.probes,[]);
  await f.stop();
});

test("legacy pending uses signed inputs and a fresh probe after base release, with and without parents",timeout,async t=>{
  const f=fixture(t);
  const other=f.project("independent");
  f.queue.provider_limits.codex=3;
  f.queue.maxAwaitingLead=1;
  f.done("parent");
  const input=join(f.cwd,"input.txt");
  fs.writeFileSync(input,"signed");
  f.legacy("changed",{reads:["input.txt"]});
  f.legacy("unsigned");
  fs.unlinkSync(f.approval("unsigned"));
  f.legacy("pin").manual_check=true;
  f.legacy("B",{deps:["parent"]});
  const pending=f.legacy("independentB");
  delete pending.phase;
  delete pending.model;
  f.legacy("C",{project:other});
  const finish=f.block("C");
  const finishB=f.block("B"),finishIndependent=f.block("independentB");
  f.start();
  const held=await holdBase(f.file,f.cwd);
  assert.equal(held.phase,"held");
  fs.writeFileSync(input,"different");
  f.land("parent",H1);
  notifyLanding("worker-parent",f.root);
  await f.until(()=>f.row("C").worker_id);
  assert.deepEqual(f.calls,["C"]);
  assert.equal(f.probes.length,0);
  await releaseBase(f.file,f.cwd,held.lease);
  await f.until(()=>f.probes.length===2 || f.calls.length>1);
  assert.deepEqual(f.calls,["C"]);
  assert.deepEqual(f.probes.map(p=>p.payload.title),["B","independentB"]);
  for (const {id,payload} of f.probes) {
    assert.equal(payload.workspace.base_ref,H1);
    assert.equal(f.row(payload.title).started_at,undefined);
    f.proof(id,payload);
  }
  f.wake();
  await f.until(()=>f.row("B").worker_id && f.row("independentB").worker_id);
  finish();
  finishB();
  finishIndependent();
  for (const {id,payload} of f.probes) {
    const row=f.row(payload.title);
    assert.equal(row.worker_id,"worker-"+payload.title);
    assert.equal(row.base_commit,H1);
    assert.equal(row.admission.preflight_id,id);
  }
  for (const id of ["changed","unsigned","pin"]) {
    assert.equal(f.row(id).status,"pending");
    assert.equal(f.row(id).started_at,undefined);
    assert.equal(f.row(id).worker_id,undefined);
  }
  assert.equal(f.row("changed").admission_error,"context_changed");
  assert.equal(f.row("unsigned").admission_error,"approval_unavailable");
  await f.stop();
});

test("base activity distinguishes incomplete configured checks from terminal failures and preflights",timeout,async t=>{
  const f=fixture(t);
  f.done("waiting");
  const completed={id:"worker",run_count:2,status:"completed",exit_code:0,acceptance_configured:1};
  let facts=[completed];
  f.options.lookupBaseActivity=()=>facts;
  f.start();
  const hold=()=>holdBase(f.file,f.cwd);
  assert.equal((await hold()).phase,"draining");
  facts=[{...completed,check_run:1,check_status:"passed"}];
  assert.equal((await hold()).phase,"draining");
  facts=["failed","lost","timed_out"].map(status=>({...completed,id:status,status,phase:"coding",exit_code:null,claimed:0}));
  facts.push({...completed,id:"preflight",acceptance_configured:0});
  assert.equal((await hold()).phase,"held");
  facts[0].claimed=1;
  assert.equal((await hold()).phase,"draining");
  await f.stop();
});

test("one slot scans 76 conflicting legacy and three admitted rows without backlog RPCs",timeout,async t=>{
  const f=fixture(t);
  f.queue.provider_limits.codex=1;
  Object.assign(f.done("parent"),{status:"landed",landed_head:H0});
  f.land("parent");
  f.done("waiting").lane="busy";
  for (let n=0;n<76;n++) f.legacy("old"+n,{deps:["parent"],lane:"busy"});
  const paths=["one","two","three"].map(id=>{
    f.add(id,{deps:["parent"],lane:"busy"});
    return f.approval(id);
  });
  f.add("C");
  write(f.file,f.queue);
  await exclusiveQueue(f.file,(path,owner)=>{
    promoteBatch(path,f.queue,new Map(),promoteRequest(path,paths),f.options,owner);
  });
  const reads=[];
  const lookup=f.options.readAdmissionWorker;
  f.options.readAdmissionWorker=args=>{ reads.push(args.task_id); return lookup(args); };
  let first,elapsed;
  const execute=f.options.executeTask;
  f.options.executeTask=(path,options)=>{
    first=reads.length;
    elapsed=performance.now()-started;
    return execute(path,options);
  };
  const started=performance.now();
  f.start(true);
  await f.until(()=>f.row("C").status==="done");
  const held=await holdBase(f.file,f.cwd);
  assert.equal(held.phase,"held");
  t.diagnostic("C: "+elapsed.toFixed(1)+" ms, RPCs="+first+", idle RPCs="+(reads.length-first));
  assert.deepEqual(f.calls,["C"]);
  assert.ok(first>0 && first<=3);
  assert.ok(reads.every(id=>id==="seed-C"));
  assert.equal(reads.length,first);
  await f.stop();
});

test("shared rejected parent is read once per selection, accepted legacy proof is fresh at create",timeout,async t=>{
  const f=fixture(t);
  f.queue.provider_limits.codex=1;
  for (const id of ["bad","good"]) {
    Object.assign(f.done(id),{status:"landed",landed_head:H0});
    f.land(id);
  }
  f.workers.get("worker-bad").result.acceptance.stale=true;
  for (let n=0;n<6;n++) f.legacy("held"+n,{deps:["bad"]});
  f.legacy("C",{deps:["good"]});
  const reads=new Map();
  const lookup=f.options.readAdmissionWorker;
  f.options.readAdmissionWorker=args=>{
    reads.set(args.task_id,(reads.get(args.task_id) || 0)+1);
    return lookup(args);
  };
  const execute=f.options.executeTask;
  const create=Promise.withResolvers();
  const release=f.block("create");
  f.options.executeTask=async (path,options)=>{
    create.resolve();
    await f.gates.get("create").promise;
    return execute(path,options);
  };
  f.start();
  await create.promise;
  assert.equal(reads.get("worker-bad"),1);
  assert.equal(reads.get("worker-good"),3);
  assert.equal(reads.get("seed-C"),3);
  assert.equal(f.row("C").status,"issuing");
  assert.equal(f.row("C").started_at,undefined);
  assert.equal(f.row("C").worker_id,undefined);
  assert.equal((await holdBase(f.file,f.cwd)).phase,"draining");
  release();
  await f.until(()=>f.row("C").status==="done");
  assert.deepEqual(f.calls,["C"]);
  await f.stop();
});

test("a stale manually admitted pending is revoked at the slot and refreshed, not replayed",timeout,async t=>{
  const f=fixture(t);
  f.queue.provider_limits.codex=1;
  f.add("A"); f.add("B");
  const finish=f.block("A");
  f.start();
  await f.until(()=>f.row("A").worker_id);
  const submit=()=>submitPromote(f.file,[f.approval("B")]);
  assert.deepEqual(await Promise.all([submit(),submit()]),[["B"],["B"]]);
  assert.equal(f.row("B").status,"pending");
  const running=f.nextRead("fresh-1");
  f.heads.set(f.cwd,H1);
  finish();
  await running;
  assert.equal(f.row("B").admission_history[0].reason,"admission_stale_head");
  assert.equal(f.row("B").status,"deferred");
  f.proof("fresh-1",f.probes[0].payload);
  f.wake();
  await f.until(()=>f.row("B").status==="done");
  assert.equal(f.row("B").base_commit,H1);
  assert.deepEqual(f.calls,["A","B"]);
  await f.stop();
});

test("approval arrivals and revocation during a probe never authorize substituted bytes",timeout,async t=>{
  const f=fixture(t);
  f.add("A"); f.add("B",{seed:false}); f.add("C");
  const approval=read(f.approval("C"));
  fs.unlinkSync(f.approval("C"));
  const running=f.nextRead("fresh-1");
  f.start();
  await running;
  fs.appendFileSync(read(f.approval("B")).brief," ");
  f.proof("fresh-1",f.probes[0].payload);
  write(f.approval("C"),approval);
  await f.until(()=>f.row("C").status==="done" && read(f.file).deferred_probes[0].state==="passed");
  assert.deepEqual(f.calls,["A","C"]);
  assert.equal(f.row("B").status,"deferred");
  await f.stop();
});

test("legacy append rejects case aliases at both boundaries, atomically",timeout,async t=>{
  for (const status of ["excluded","deferred"]) {
    const f=fixture(t);
    f.options.autoPromote=false;
    const task=f.add("A");
    Object.assign(task,{status:"pending",brief:read(f.approval("A")).brief});
    f.queue.tasks.push({id:"APP-A",status,cwd:f.cwd,runner:"codex"});
    const finish=f.block("A");
    const run=f.start();
    await f.until(()=>f.row("A").worker_id);
    const append=id=>{
      const path=join(f.root,"append-"+id+"-"+id.charCodeAt(0)+".json");
      const brief=path+".brief";
      write(brief,{...read(task.brief),title:id,owned_paths:[id+".txt"],acceptance:{commands:["verify "+id]}});
      write(path,{id,status:"pending",runner:"codex",brief,depends_on:[]});
      return path;
    };
    const b=append("B"),alias=append("app-a");
    await assert.rejects(submitRefill(f.file,[b,alias]),/invalid_refill/);
    await assert.rejects(submitRefill(f.file,[b,append("b")]),/invalid_refill/);
    const dir=f.file+".refill-"+read(f.lock).token;
    const key=join(dir,"synthetic");
    const rejected=[b,alias].map(path=>({task:read(path),hash:digest(read(path).brief)}));
    const error=new Promise(resolve=>{
      const watcher=fs.watch(dir,()=>{
        if (fs.existsSync(key+".error")) { watcher.close(); resolve(); }
      });
      write(key+".tmp",rejected);
      fs.renameSync(key+".tmp",key+".ready");
    });
    await error;
    assert.match(fs.readFileSync(key+".error","utf8"),/invalid_refill/);
    assert.deepEqual(f.tasks().map(row=>row.id),["A","APP-A"]);
    assert.deepEqual(f.calls,["A"]);
    assert.deepEqual(await submitRefill(f.file,[b]),["B"]);
    finish();
    await run;
    assert.deepEqual(f.calls,["A","B"]);
  }
});

test("parking retains ownership, a waiting return beats new work, abort drains the worker",timeout,async t=>{
  const f=fixture(t);
  f.queue.provider_limits.codex=1;
  f.add("A"); f.add("conflict",{owned:["A.txt"]}); f.add("B"); f.add("C");
  const back=f.block("back"),finish=f.block("finish"),finishB=f.block("B"),finishC=f.block("C");
  const waiting=Promise.withResolvers(),resumed=Promise.withResolvers();
  const execute=f.options.executeTask;
  f.options.executeTask=async (path,options)=>{
    const result=await execute(path,options);
    if (options.snapshotBrief.title==="A") {
      await f.gates.get("back").promise;
      await options.slot.reacquire(waiting.resolve);
      resumed.resolve();
      await f.gates.get("finish").promise;
    }
    return result;
  };
  f.start();
  await f.until(()=>f.row("B").worker_id);
  back();
  await waiting.promise;
  finishB();
  await resumed.promise;
  assert.deepEqual(f.calls,["A","B"]);
  finish();
  await f.until(()=>f.row("C").worker_id);
  assert.equal(f.row("conflict").worker_id,undefined);
  f.signal.abort();
  assert.equal(fs.existsSync(f.lock),true);
  finishC();
  await f.stop();
  assert.equal(f.row("C").status,"done");
  assert.deepEqual(f.calls,["A","B","C"]);
});

test("no actionable work: invalid, excluded, cyclic and unsigned registrations do not keep an idle owner",timeout,async t=>{
  const f=fixture(t);
  f.add("U320");
  f.add("unsigned");
  fs.unlinkSync(f.approval("unsigned"));
  f.add("cycle",{deps:["cycle"]});
  f.add("unknown",{deps:["missing"]});
  const broken=f.add("broken");
  fs.writeFileSync(f.approval(broken.id),"{");
  const result=await f.start();
  assert.equal(result.ok,false);
  assert.equal(fs.existsSync(f.lock),false);
  assert.deepEqual(f.events,[]);
  assert.deepEqual(read(f.file),f.queue);
});
