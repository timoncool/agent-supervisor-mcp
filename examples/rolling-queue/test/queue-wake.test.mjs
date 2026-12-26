import "./isolate.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { publicationSnapshot, queueOwner, sameReservation, scanJournal } from "../queue-owner.mjs";
import { exclusiveQueue, saveQueue } from "../queue-state.mjs";
import { preflightFromBrief } from "../brief-tools.mjs";
import { policy, routeBrief } from "../routing.mjs";
import { notifyLanding, holdBase, releaseBase } from "../queue-refill.mjs";
import { landEvent, permission } from "../queue-wake.mjs";
import { buildRuntimeContract, runtimeContractHash } from "../../../src/domain/worker-preflight.js";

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
  const queues=sibling ? join(process.env.SUPERVISOR_HOME,"queues") : root;
  const briefs=join(process.env.SUPERVISOR_HOME,"briefs");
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
  function job(id,{root=cwd,deps=[],approved=true,owned=id+".txt",probe=false,session,context=[]}={}) {
    const brief=join(sibling ? briefs : root,id+".json");
    const session_id=session ?? auth.bindings.find(b=>b.cwd===root).session_id;
    const plan={id,cwd:root,session:{id:session_id},runner:"codex",model,reasoning_effort:effort,worker_profile:"standard",
      goal:{objective:"complete "+id},title:id,task:"Implement "+id+"\nverify "+id,owned_paths:[owned],
      workspace:{kind:"git_worktree",base_ref:head},sandbox:{mode:"workspace-write",allowed_commands:["node --version"],
        network_access:false},acceptance:{commands:["verify "+id]},context:{files:context.map(path=>({path})),contracts:[]}};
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
      if (args[0]==="branch") return ok("main");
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
        calls.push(args.title);
        const w=issued(args.title,args.cwd,"running");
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
    if (sibling) for (const dir of [queues,briefs]) fs.rmSync(dir,{recursive:true,force:true});
    fs.rmSync(root,{recursive:true,force:true});
  });
  return {file,lock,queue,auth,sessions,workers,events,calls,reads,gitCalls,starts,runs,signals,io,cwd,approval,docs,project,
    job,parent,worker,complete,land,row,tasks,until,save,entry,start,stop,notify,pulse,stage};
}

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
    scanJournal(auth,read(f.file),proofs,f.sessions,f.io,new Set(),new Map(),log);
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
  const id="BUILD-BASE",left="BUILD-UI",right="BUILD-API";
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

function publication(t,count=1) {
  const f=fixture(t);
  const id="EXAMPLE-QA";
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
  const task=f.job(id,{deps:parents.slice(-2).map(row=>row.id),approved:false});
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
    alias:f=>f.queue.tasks.push({id:"example-qa",status:"pending"}),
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
  f.job("NO-CODE-x");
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

test("dead lock: three lost workers resume externally on original IDs; parked checks retain paths",timeout,async t=>{
  const f=fixture(t);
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
    const {id,...payloadPlan}=routeBrief(plan);
    const expected=[preflightFromBrief(plan,doc.refresh.probe_commands),{...payloadPlan,preflight_id:"fresh-large"}];
    const tools=outcome==="partial" ? ["preflight_worker"] : ["preflight_worker","create_worker"];
    assert.deepEqual(received.map(item=>item.tool),tools);
    for (const [i,{exe,argv,options,script,flag,bytes}] of received.entries()) {
      assert.equal(exe,process.execPath);
      assert.equal(basename(script),"cli.js");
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
test("rolling inherited r2 stale CLI settles only as blocked; keeps SQL receipt and cannot approve",async()=>{
  const {staleTerminal}=await import("../queue-owner.mjs");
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
