import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { runDelivery, restoreDelivery } from "../queue-approval-delivery.mjs";
import { queueOwner } from "../queue-owner.mjs";
import { absent, digest } from "../queue-wake.mjs";
import { notifyLanding } from "../queue-refill.mjs";
import { policy } from "../routing.mjs";
import { buildRuntimeContract, runtimeContractHash } from "../../src/domain/worker-preflight.js";

const head="a".repeat(40);
const {model,effort}=policy.roles.standard;
const timeout={timeout:30000};
const read=path=>JSON.parse(fs.readFileSync(path));
const write=(path,doc)=>fs.writeFileSync(path,JSON.stringify(doc));
const sum=path=>digest(fs.readFileSync(path));
const script=fileURLToPath(new URL("../queue-approval-delivery.mjs",import.meta.url));

async function until(test) {
  const deadline=Date.now()+12000;
  while (Date.now()<deadline) {
    if (test()) return;
    await sleep(25);
  }
  assert.fail("transition not observed: "+test);
}

function fixture(t,ids,probeCommands=()=>["node --version"]) {
  const root=fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(),"delivery-")));
  const file=join(root,"queue.json");
  const cwd=join(root,"project");
  const gitDir=join(root,"git");
  const dir=file+".approval-delivery";
  const manifest=join(dir,"manifest.json");
  const status=join(dir,"status.json");
  const lease=join(dir,"lease.json");
  for (const path of [cwd,gitDir,dir,file+".approvals"]) fs.mkdirSync(path);
  const session={id:"one",approval_state:"approved",policy_revision:0};
  const auth={version:1,enabled:true,queue:file,epoch:randomUUID(),bindings:[{cwd,session_id:"one",policy_revision:0}]};
  write(file+".wake.json",auth);
  const versionHash=sum(file+".wake.json");
  const input=join(cwd,"input");
  write(input,"exact");
  const queue={active:true,maxAwaitingLead:3,provider_limits:{codex:1},tasks:[]};
  for (const id of ids) {
    const brief=join(cwd,id+".json");
    const plan={id,cwd,session:{id:"one"},runner:"codex",model,reasoning_effort:effort,worker_profile:"standard",
      goal:{objective:"complete "+id},title:id,task:"Implement "+id+"\nverify "+id,owned_paths:["shared.txt"],
      workspace:{kind:"git_worktree",base_ref:head},sandbox:{mode:"workspace-write",network_access:false,
        allowed_commands:["node --version"],writable_roots:[]},
      acceptance:{commands:["verify "+id]},context:{files:[{path:input}],contracts:[]}};
    write(brief,plan);
    queue.tasks.push({id,cwd,brief,session_id:"one",runner:"codex",model,status:"deferred",
      phase:"registered",depends_on:[],owned_paths:plan.owned_paths});
  }
  write(file,queue);
  const row=id=>read(file).tasks.find(task=>task.id===id);
  const final=id=>join(file+".approvals",id+".json");
  const tmp=entry=>join(file+".approvals",entry.id+"-"+entry.stage+".tmp");
  const decision=entry=>join(file+".qa",entry.stage_sha256+".decision");
  const view=id=>fs.existsSync(status) && read(status).entries.find(entry=>entry.id===id);
  const workers=[],events=[],probes=new Map(),calls=[],starts=[],owners=[];
  const worker=id=>workers.find(w=>w.id==="worker-"+id);
  const io={
    snapshot(ids) {
      return structuredClone({sessions:[session],workers:workers.filter(w=>ids.includes(w.id)).map(w=>({...w,
        acceptance:JSON.stringify(w.acceptance),acceptance_results:JSON.stringify(w.acceptance_results)})),
        events:events.filter(e=>ids.includes(e.task_id)).map(e=>({...e,payload:JSON.stringify(e.payload)}))});
    },
    lookupBaseActivity:()=>[],
    git(project,args) {
      assert.equal(project,cwd);
      const ok=stdout=>({status:0,stdout});
      if (args[0]==="branch") return ok("main");
      if (args[0]==="rev-parse") return ok(args[1]==="HEAD" ? head : args[1]==="--absolute-git-dir" ? gitDir : cwd);
      if (["merge-base","ls-files","--literal-pathspecs"].includes(args[0])) return ok("");
      throw Error("unexpected_git");
    },
    cli(tool,plan) {
      if (tool==="preflight_worker") {
        calls.push("probe:"+plan.title);
        const id="probe-"+plan.title;
        const contract=buildRuntimeContract({projectRoot:cwd,baseCommit:head,sandbox:"workspace-write",
          ownedPaths:plan.owned_paths.map(path=>join(cwd,path)),allowedCommands:probeCommands(plan.title),
          networkAccess:false,writableRoots:[],context:plan.context.files,contracts:plan.context.contracts,
          workspaceSetup:null,runner:"codex"});
        probes.set(id,{task_id:id,status:{id,status:"completed",worker:"codex",project_root:cwd,base_commit:head,
          model,reasoning_effort:effort,run_count:1},preflight:{task_id:id,terminal:true,status:"passed",contract,
          contract_hash:runtimeContractHash(contract),failed_commands:[],
          probes:probeCommands(plan.title).map(command=>({command,status:"completed",executed:true,passed:true,exit_code:0}))}});
        return {id};
      }
      if (tool==="create_worker") {
        calls.push(plan.id);
        const id="worker-"+plan.id;
        workers.push({id,worker:"codex",project_root:cwd,session_id:"one",session_policy_revision:0,
          base_commit:head,run_count:1,status:"running",phase:"coding",claimed:1,attention_reason:null,
          acceptance:plan.acceptance.commands});
        return {id,base_commit:head,run_count:1};
      }
      assert.equal(tool,"get_worker");
      if (plan.include[1]==="preflight") return probes.get(plan.task_id);
      const w=workers.find(row=>row.id===plan.task_id);
      const {id,project_root,base_commit,status,run_count}=w;
      return {task_id:id,status:{id,project_root,base_commit,status,run_count},result:{task_id:id,status,
        exit_code:w.exit_code,acceptance:{...w.acceptance_results,configured:true,commands:w.acceptance},
        landed:w.landed_at ? {at:w.landed_at,head} : undefined}};
    },
    start(path,ticket) {
      assert.equal(path,file);
      starts.push(ticket);
      const controller=new AbortController();
      const run=queueOwner(["--queue",file,"--handoff",ticket],{...io,signal:controller.signal});
      owners.push({controller,run});
    }
  };
  function complete(id) {
    const w=worker(id);
    Object.assign(w,{status:"completed",phase:null,exit_code:0,claimed:0,
      acceptance_results:{status:"passed",passed:true,run:1,checks:w.acceptance.map(command=>({command,exit_code:0}))}});
    write(join(file+".approvals","changed"),id);
  }
  function land(id) {
    const w=worker(id);
    Object.assign(w,{landed_head:head,landed_branch:"main",landed_at:"2026-10-15T00:00:00Z"});
    events.push({id:1,actor:"supervisor",task_id:w.id,event_type:"supervisor.landed",run_id:"run-"+w.id+"-1",
      payload:{type:"supervisor.landed",source:"git_land",head,branch:"main",target:cwd,landed_at:w.landed_at}});
    assert.equal(notifyLanding(w.id,root,io),1);
  }
  const keys=new Map();
  async function prepare() {
    await queueOwner(["--queue",file],io);
    assert.equal(fs.existsSync(file+".dispatcher.lock"),false);
    const batch=await queueOwner(["--queue",file,"--wait-qa"],io);
    assert.equal(batch.ok,true);
    for (const event of batch.events) keys.set(event.id,event.key);
    assert.equal(keys.size,ids.length);
  }
  function freeze(id,patch={}) {
    const {brief,depends_on}=row(id);
    const plan=read(brief);
    const qa_key=keys.get(id);
    const doc={approved:true,id,queue:file,cwd,brief,brief_sha256:sum(brief),base_ref:head,runner:"codex",model,
      owned_paths:plan.owned_paths,depends_on,acceptance:plan.acceptance,context_sha256:[sum(input)],writable_roots:[],
      refresh:{allow_descendant:true,probe_commands:["node --version"],inputs:[]},qa_key,...patch};
    const entry={id,stage:"QA"+qa_key.slice(0,8).toUpperCase(),qa_key,versionHash};
    fs.writeFileSync(tmp(entry),JSON.stringify(doc)+"\n");
    return {...entry,stage_sha256:sum(tmp(entry))};
  }
  function publish(generation,entries,patch={}) {
    const doc={version:1,enabled:true,queue:file,epoch:auth.epoch,versionHash,generation,entries,...patch};
    const path=join(dir,randomUUID()+".new");
    write(path,doc);
    fs.renameSync(path,manifest);
    return doc;
  }
  let controller,run;
  function start() {
    controller=new AbortController();
    run=runDelivery(file,{...io,signal:controller.signal});
  }
  async function stop() {
    controller?.abort();
    await run;
  }
  t.after(async ()=>{
    try {
      await stop();
      for (const owner of owners) owner.controller.abort();
      await Promise.all(owners.map(owner=>owner.run));
    } finally { fs.rmSync(root,{recursive:true,force:true,maxRetries:5}); }
  });
  return {root,file,cwd,input,dir,manifest,lease,status,versionHash,auth,session,queue,row,worker,view,io,
    final,tmp,decision,prepare,freeze,publish,complete,land,start,stop,calls,starts,keys,probes,workers,owners};
}

async function exactIntake(t,ids) {
  const f=fixture(t,ids);
  f.queue.maxAwaitingLead=3;
  f.queue.provider_limits.codex=8;
  const entries=[];
  for(const task of f.queue.tasks) {
    task.owned_paths=[task.id+".txt"];
    const plan={...read(task.brief),owned_paths:task.owned_paths};
    const {id}=f.io.cli("preflight_worker",plan);
    write(task.brief,{...plan,preflight_id:id});
  }
  f.calls.length=0;
  write(f.file,f.queue);
  await f.prepare();
  for(const id of ids)entries.push(f.freeze(id,{preflight_id:"probe-"+id,refresh:undefined}));
  return {f,entries};
}

test("initial exact approvals fill eight writers and replace one without waiting for review",timeout,async t=>{
  const ids=Array.from({length:9},(_,i)=>"exact"+i);
  const {f,entries}=await exactIntake(t,ids);
  f.publish(1,entries);
  f.start();
  await until(()=>f.calls.length>=8 || entries.some(e=>f.view(e.id)?.reason==="invalid_decision"));
  assert.equal(f.calls.length,8,JSON.stringify(f.view(ids[0])));
  assert.equal(new Set(f.calls).size,8);
  const first=f.calls[0];
  f.complete(first);
  await until(()=>f.calls.length===9);
  assert.deepEqual(f.calls.toSorted(),ids);
  assert.equal(f.row(first).status,"done");
  assert.equal(f.workers.filter(w=>w.status==="running").length,8);
  for(const id of ids)assert.equal(f.row(id).admission.preflight_id,"probe-"+id);
});

test("an initial exact decision cannot substitute a different preflight",timeout,async t=>{
  const {f}=await exactIntake(t,["wrong"]);
  const entry=f.freeze("wrong",{preflight_id:"other",refresh:undefined});
  f.publish(1,[entry]);
  f.start();
  await until(()=>f.view("wrong")?.phase==="hold");
  assert.equal(fs.existsSync(f.final("wrong")),false);
  assert.deepEqual(f.calls,[]);
});

test("12 awaiting / 8 codex: ordinary live admission matches its persisted receipt before create",timeout,async t=>{
  const f=fixture(t,["plain","explicit"]);
  f.queue.maxAwaitingLead=12;
  f.queue.provider_limits.codex=8;
  const task=f.queue.tasks[1];
  task.reason="registered";
  task.error=null;
  task.owned_paths=["independent"];
  write(task.brief,{...read(task.brief),owned_paths:task.owned_paths});
  write(f.file,f.queue);
  await f.prepare();
  const entries=f.queue.tasks.map(task=>f.freeze(task.id));
  f.publish(1,entries);
  f.start();
  await until(()=>entries.every(entry=>f.view(entry.id)?.phase==="issued"));
  const previous={status:"deferred",phase:"registered",registered_reads:null};
  assert.deepEqual(f.row("plain").admission.previous,previous);
  assert.deepEqual(f.row("explicit").admission.previous,{...previous,reason:"registered",error:null});
  assert.deepEqual(f.calls.toSorted(),["explicit","plain","probe:explicit","probe:plain"]);
  assert.equal(f.starts.length,1);
});

async function renewal(t,{maxAwaitingLead=3,codex=1}={}) {
  let db;
  t.after(()=>db?.close());
  const f=fixture(t,["A","B"]);
  const {file,cwd,io,probes}=f;
  const brief=f.row("A").brief;
  const plan=read(brief);
  f.queue.maxAwaitingLead=maxAwaitingLead;
  f.queue.provider_limits.codex=codex;
  const neighbor=f.queue.tasks[1];
  neighbor.owned_paths=["independent"];
  write(neighbor.brief,{...read(neighbor.brief),owned_paths:neighbor.owned_paths});
  write(file,f.queue);
  io.renewalDatabase=join(f.root,"attempts.sqlite");
  db=new DatabaseSync(io.renewalDatabase);
  db.exec(`CREATE TABLE tasks(id,title,worker,project_root,session_id,session_policy_revision,model,reasoning_effort,
    status,run_count,base_commit,exit_code,attention_reason,guard_policy,owned_paths);
    CREATE TABLE runs(id,task_id,attempt,base_sha,run_status,started_at,finished_at);
    CREATE TABLE run_claims(task_id,owner_pid);
    CREATE TABLE task_events(id,seq,task_id,run_id,actor,event_type,payload);`);
  let tip=head,next;
  const {git,cli}=io;
  io.git=(project,args)=>{
    if (args[0]==="rev-parse" && args[1]==="HEAD") {
      if (next && f.row("A").status==="issuing") {
        tip=next;
        next=undefined;
      }
      return {status:0,stdout:tip};
    }
    return git(project,args);
  };
  const created=[];
  function probe(id) {
    const contract=buildRuntimeContract({projectRoot:cwd,baseCommit:tip,sandbox:"workspace-write",
      ownedPaths:plan.owned_paths.map(path=>join(cwd,path)),allowedCommands:["node --version"],
      networkAccess:false,writableRoots:[],context:plan.context.files,contracts:[],runner:"codex"});
    const metadata={version:1,contract,contract_hash:runtimeContractHash(contract),probe_commands:["node --version"]};
    const title="Preflight: "+plan.title;
    db.prepare("INSERT INTO tasks VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(id,title,"codex",cwd,null,null,model,
      effort,"completed",1,tip,0,null,JSON.stringify({preflight:metadata}),JSON.stringify(contract.owned_paths));
    db.prepare("INSERT INTO runs VALUES(?,?,?,?,?,?,?)").run("run-"+id+"-1",id,1,tip,"completed",1,2);
    probes.set(id,{task_id:id,status:{id,status:"completed",worker:"codex",project_root:cwd,base_commit:tip,
      title,model,reasoning_effort:effort,run_count:1,session_id:null,exit_code:0},
      preflight:{task_id:id,terminal:true,status:"passed",contract,contract_hash:metadata.contract_hash,failed_commands:[],
        worker_outcome:{status:"completed",exit_code:0,exit_confirmed:true,report_ignored:false,missing_exit_tolerated:false},
        run_log:{run_id:"run-"+id+"-1"},
        probes:[{command:"node --version",status:"completed",executed:true,passed:true,exit_code:0}]}});
  }
  io.cli=(tool,args)=>{
    if (tool==="preflight_worker" && args.title==="A") {
      assert.equal(Object.hasOwn(args,"session"),false);
      assert.equal(args.workspace.base_ref,tip);
      assert.deepEqual(args.probe_commands,["node --version"]);
      f.calls.push("probe:A");
      probe("fresh-A");
      return {id:"fresh-A"};
    }
    if (tool==="create_worker") created.push([args.id,args.preflight_id,args.workspace.base_ref]);
    const reply=cli(tool,args);
    if (tool==="preflight_worker") {
      const {status,preflight}=probes.get(reply.id);
      status.base_commit=preflight.contract.base_commit=tip;
      preflight.contract_hash=runtimeContractHash(preflight.contract);
    }
    if (tool==="create_worker") f.worker(args.id).base_commit=reply.base_commit=tip;
    return reply;
  };
  async function stage(id) {
    plan.workspace.base_ref=tip;
    plan.preflight_id=id;
    if (id) probe(id);
    write(brief,plan);
    await f.prepare();
    return f.freeze("A",{base_ref:tip,...(id ? {preflight_id:id,refresh:undefined} : {})});
  }
  const prior=[],originals=[];
  const witness=join(file+".qa",digest(JSON.stringify([file,"a"])));
  for (const letter of ["b","c"]) {
    const entry=await stage("old-"+letter);
    originals.push(fs.readFileSync(f.tmp(entry)));
    f.publish(prior.length+1,[entry]);
    next=letter.repeat(40);
    const result=await queueOwner(["--queue",file,"--publish-approval","A",entry.stage,entry.stage_sha256],io);
    assert.equal(result.delivered,true,JSON.stringify({letter,result}));
    await f.owners.at(-1).run;
    assert.equal(f.row("A").admission_error,"admission_stale_head");
    assert.equal(f.row("A").admission_history.length,prior.length+1);
    const admission=read(witness+"."+prior.length+".admitted");
    assert.deepEqual(admission.authority,{epoch:f.auth.epoch,session_id:"one",policy_revision:0,
      runner:"codex",model,effort,profile:"standard"});
    assert.equal(admission.event.key,entry.qa_key);
    assert.equal(admission.receipt.preflight_id,"old-"+letter);
    assert.deepEqual(f.calls,[]);
    prior.push(entry);
  }
  return {...f,db,stage,created,prior,originals,tip,witness,history:JSON.stringify(f.row("A").admission_history)};
}

for (const limits of [{maxAwaitingLead:3,codex:1},{maxAwaitingLead:12,codex:8}]) for (const exact of [true,false]) {
  test("two owner revocations, new QA and one issue across DELIVERY restart, exact="+exact+
      ", codex="+limits.codex,timeout,async t=>{
    const f=await renewal(t,limits);
    const entry=await f.stage(exact ? "exact-A" : undefined);
    f.publish(3,[entry]);
    const start=f.io.start;
    f.io.start=()=>false;
    f.start();
    await until(()=>fs.existsSync(f.final("A")));
    await assert.rejects(runDelivery(f.file,f.io),/client_exists/);
    await f.stop();
    f.io.start=start;
    f.start();
    await until(()=>f.view("A")?.worker_id==="worker-A");
    await f.stop();
    f.owners.at(-1).controller.abort();
    await f.owners.at(-1).run;
    const token=read(f.status).token;
    f.start();
    await until(()=>read(f.status).token!==token);
    assert.equal(f.view("A").worker_id,"worker-A");
    assert.deepEqual(f.created,[["A",exact ? "exact-A" : "fresh-A",f.tip]]);
    assert.deepEqual(f.calls,exact ? ["A"] : ["probe:A","A"]);
    assert.equal(JSON.stringify(f.row("A").admission_history),f.history);
    for (const old of f.prior) assert.deepEqual(read(f.decision(old)),{key:old.qa_key});
  });
}

test("renewed refresh consumed during probe: restart polls the same receipt",timeout,async t=>{
  const f=await renewal(t);
  const entry=await f.stage();
  f.publish(3,[entry]);
  const event={kind:"approval",id:"A",sha256:entry.stage_sha256,key:entry.qa_key,versionHash:f.versionHash};
  const consumed=join(f.file+".wake",digest(JSON.stringify(event))+".consumed");
  const cli=f.io.cli;
  f.io.cli=(tool,args)=>{
    const reply=cli(tool,args);
    if (tool!=="get_worker" || args.task_id!=="fresh-A") return reply;
    return {...reply,status:{...reply.status,status:"running"},preflight:{...reply.preflight,status:"running",terminal:false}};
  };
  f.start();
  await until(()=>fs.existsSync(consumed) && read(f.file).deferred_probes?.[0].state==="probing");
  await f.stop();
  const owner=f.owners.at(-1);
  owner.controller.abort();
  await owner.run;
  f.io.cli=cli;
  f.start();
  await until(()=>f.view("A")?.worker_id==="worker-A");
  assert.deepEqual(f.calls,["probe:A","A"]);
  assert.deepEqual(f.created,[["A","fresh-A",f.tip]]);
  assert.deepEqual(read(consumed),event);
});

for (const [reason,change] of Object.entries({
  truncated:(f,row)=>row.admission_history.shift(),
  edited:(f,row)=>row.admission_history[0].previous.phase="forged",
  duplicate:(f,row)=>row.admission_history.push(row.admission_history[1]),
  refusal:(f,row)=>row.admission_history[0].reason="preflight_not_passed",
  unknown:(f,row)=>row.history=[{id:"A",result:{issuance_unknown:true}}],
  manual:(f,row)=>row.manual_check=true,
  changed:(f,row)=>fs.appendFileSync(row.brief," "),
  head:f=>{
    const {git,cli}=f.io;
    let moved=false;
    f.io.cli=(tool,args)=>{
      if (args.task_id==="exact-A") moved=true;
      return cli(tool,args);
    };
    f.io.git=(cwd,args)=>{
      if (!moved || args[0]!=="rev-parse" || args[1]!=="HEAD") return git(cwd,args);
      moved=false;
      return {status:0,stdout:"d".repeat(40)};
    };
  },
  claim:f=>f.db.exec("INSERT INTO run_claims VALUES('old-b',17)"),
  worker:f=>f.db.exec("INSERT INTO tasks SELECT 'hidden',title,worker,project_root,session_id,session_policy_revision,"+
    "model,reasoning_effort,status,run_count,base_commit,exit_code,attention_reason,'{}',owned_paths FROM tasks LIMIT 1"),
  role:f=>f.db.exec("UPDATE tasks SET guard_policy='{}' WHERE id='old-b'"),
  sqlTitle:f=>f.db.exec("UPDATE tasks SET title='A' WHERE id='old-c'"),
  sqlSession:f=>f.db.exec("UPDATE tasks SET session_id='other' WHERE id='old-b'"),
  reportedSession:f=>f.probes.get("old-c").status.session_id="other",
  reportedRevision:f=>f.probes.get("exact-A").status.session_policy_revision=1,
  reportedRole:f=>f.probes.get("old-b").status.worker_profile="complex",
  reportedTitle:f=>f.probes.get("exact-A").status.title="Preflight: B",
  reportedEffort:f=>f.probes.get("old-c").status.reasoning_effort="other",
  lostExit:f=>f.probes.get("exact-A").preflight.worker_outcome.exit_confirmed=false,
  attempt:f=>f.db.exec("UPDATE runs SET attempt=2 WHERE task_id='exact-A'"),
  hold:f=>f.db.exec("INSERT INTO task_events VALUES(1,1,'old-c','run-old-c-1','lead','lead.hold','{}')"),
  failed:f=>f.probes.get("exact-A").preflight.probes[0].exit_code=1,
  session:f=>f.db.exec("UPDATE tasks SET session_policy_revision=1 WHERE id='old-c'"),
  missing:f=>fs.unlinkSync(f.decision(f.prior[0])),
  missingWitness:f=>fs.unlinkSync(f.witness+".0.admitted"),
  missingRevocation:f=>fs.unlinkSync(f.witness+".1.revoked"),
  differentAuthority:f=>{
    const path=f.witness+".0.admitted";
    const proof=read(path);
    proof.authority.profile="complex";
    write(path,proof);
  },
  replay:(f,row,entry)=>{
    Object.assign(entry,f.prior[0]);
    fs.writeFileSync(f.tmp(entry),f.originals[0]);
  },
  denied:(f,row,entry)=>{
    write(f.tmp(entry),{...read(f.tmp(entry)),approved:false});
    entry.stage_sha256=sum(f.tmp(entry));
  }
})) {
  test("renewal holds only A on "+reason,timeout,async t=>{
    const f=await renewal(t);
    const entry=await f.stage("exact-A");
    const queue=read(f.file);
    change(f,queue.tasks[0],entry);
    write(f.file,queue);
    f.publish(3,[entry,f.freeze("B")]);
    f.start();
    await until(()=>f.view("B")?.worker_id==="worker-B");
    assert.equal(f.view("A").phase,"hold");
    assert.equal(fs.existsSync(f.final("A")),false);
    assert.deepEqual(f.calls,["probe:B","B"]);
    assert.deepEqual(f.row("A").admission_history,queue.tasks[0].admission_history);
  });
}

test("service rejects renewed probe: reservation and unknown submission survive restart",timeout,async t=>{
  const f=await renewal(t);
  const entry=await f.stage();
  f.publish(3,[entry]);
  const cli=f.io.cli;
  let submitted=0;
  f.io.cli=(tool,args)=>{
    if (tool!=="preflight_worker") return cli(tool,args);
    submitted++;
    return {ok:false,error:"rejected"};
  };
  f.start();
  await until(()=>read(f.file).deferred_probes?.[0].state==="claimed");
  await f.stop();
  assert.equal((await f.owners.at(-1).run).fault.reason,"probe_submission_unknown");
  const reservation=read(f.file).auto_reservations;
  const token=read(f.status).token;
  f.start();
  await until(()=>read(f.status).token!==token);
  assert.equal(submitted,1);
  assert.deepEqual(read(f.file).auto_reservations,reservation);
  assert.deepEqual(f.created,[]);
});

test("renewed create refused by service cannot be replayed by a second client",timeout,async t=>{
  const f=await renewal(t);
  const entry=await f.stage("exact-A");
  const cli=f.io.cli;
  const sends=[];
  f.io.cli=(tool,args)=>{
    if (tool!=="create_worker") return cli(tool,args);
    sends.push(args.preflight_id);
    return {ok:false,error:"denied"};
  };
  f.publish(3,[entry]);
  f.start();
  await until(()=>f.row("A").result?.issuance_unknown);
  await f.stop();
  await f.owners.at(-1).run;
  const token=read(f.status).token;
  f.start();
  await until(()=>read(f.status).token!==token);
  assert.equal(f.view("A").phase,"hold");
  assert.deepEqual(sends,["exact-A"]);
  assert.equal(JSON.stringify(f.row("A").admission_history),f.history);
});

// --recover-approval ID manifestHash evidenceHash leaseHash reuses the original
// event key. Only .starting gains recovery:{id,proof,lock}; --handoff TICKET
// still enters the exclusive owner, never a publication or fabricated event.
async function recoveryFixture(t,neighbors=false) {
  const commands=["node --version","git rev-parse HEAD"];
  const f=fixture(t,neighbors ? ["A","B","C"] : ["A"],id=>id==="A" ? commands : ["node --version"]);
  f.queue.provider_limits.codex=8;
  for (const task of f.queue.tasks) {
    const plan=read(task.brief);
    if (task.id==="B") task.owned_paths=plan.owned_paths=["independent"];
    if (task.id==="A") plan.sandbox.allowed_commands=commands;
    write(task.brief,plan);
  }
  write(f.file,f.queue);
  await f.prepare();
  const entry=f.freeze("A",{refresh:{allow_descendant:true,probe_commands:commands,inputs:[]}});
  const event={kind:"approval",id:"A",sha256:entry.stage_sha256,key:entry.qa_key,versionHash:f.versionHash};
  const key=digest(JSON.stringify(event));
  const prefix=join(f.file+".wake",key);
  f.publish(4,[entry]);
  async function publishNeighbors() {
    for (const id of ["B","C"]) {
      const other=f.freeze(id);
      const reply=await queueOwner(["--queue",f.file,"--publish-approval",id,other.stage,other.stage_sha256],
        {...f.io,git(...args) {
          if (fs.existsSync(f.final(id))) throw Error("interrupted_before_signal");
          return f.io.git(...args);
        }});
      assert.deepEqual(reply,{ok:true,published:true,retry:false,delivered:false});
      assert.equal(sum(f.final(id)),other.stage_sha256);
    }
  }
  return {...f,entry,key,event,publishNeighbors,pending:prefix+".pending",consumed:prefix+".consumed",
    lock:f.file+".dispatcher.lock",starting:f.file+".starting"};
}

// Only the external Supervisor calls cross IPC. The old process exits inside
// submit, after the parent has persisted the external result but before reply.
async function ownerProcess() {
  const [module,file,ticket,root,head]=process.argv.slice(1);
  const {queueOwner}=await import(module);
  const fs=await import("node:fs");
  const {join}=await import("node:path");
  const controller=new AbortController();
  process.once("disconnect",()=>controller.abort());
  process.once("message",()=>controller.abort());
  const timer=setTimeout(()=>controller.abort(),20000);
  let sequence=0;
  function request(tool,args) {
    const path=join(root,ticket+"-"+(++sequence));
    process.send({tool,args,path});
    const deadline=Date.now()+6000;
    const wait=new Int32Array(new SharedArrayBuffer(4));
    while (!fs.existsSync(path) && Date.now()<deadline) Atomics.wait(wait,0,0,5);
    const reply=JSON.parse(fs.readFileSync(path));
    if (reply.exit) process.exit(0);
    return reply;
  }
  try {
    const result=await queueOwner(["--queue",file,"--handoff",ticket],{
      signal:controller.signal,cli:request,snapshot:ids=>request("snapshot",ids),lookupBaseActivity:()=>[],
      start(){ throw Error("unexpected_start"); },
      git(project,args) {
        if (project!==join(root,"project") || fs.existsSync(file+".dispatcher.gate")) throw Error("invalid_git");
        if (args[0]==="rev-parse") return {status:0,stdout:args[1]==="HEAD" ? head :
          args[1]==="--absolute-git-dir" ? join(root,"git") : project};
        if (["merge-base","ls-files","--literal-pathspecs"].includes(args[0])) return {status:0,stdout:""};
        throw Error("unexpected_git");
      }
    });
    if (result.error!=="auto_stopped") throw Error(JSON.stringify(result));
  } finally {
    clearTimeout(timer);
    if (process.connected) process.disconnect();
  }
}

test("live DELIVERY observes submitter exit, recovers pending A and only issues B across processes",timeout,async t=>{
  const f=await recoveryFixture(t,true);
  await f.publishNeighbors();
  const children=[],polls=[],errors=[];
  const module=new URL("../queue-owner.mjs",import.meta.url).href;
  let cut;
  f.io.start=(file,ticket)=>{
    const claim=read(f.starting);
    const child=spawn(process.execPath,["--input-type=module","-e","("+ownerProcess.toString()+")()",
      module,file,ticket,f.root,head],{env:{},windowsHide:true,stdio:["ignore","ignore","pipe","ipc"]});
    const exited=new Promise(resolve=>child.once("exit",resolve));
    children.push({child,exited,claim});
    child.stderr.on("data",bytes=>errors.push(bytes.toString()));
    child.on("message",({tool,args,path})=>{
      const reply=value=>{
        write(path+".tmp",value);
        fs.renameSync(path+".tmp",path);
      };
      if (tool==="snapshot") return reply(f.io.snapshot(args));
      if (tool==="get_worker") polls.push(args.task_id);
      const value=f.io.cli(tool,args);
      if (tool==="preflight_worker" && args.title==="A") cut=()=>reply({exit:true});
      else reply(value);
    });
    return child.pid;
  };
  try {
    f.start();
    const lease=read(f.lease);
    await until(()=>cut);
    const first=children[0];
    assert.equal(lease.pid,process.pid);
    assert.notEqual(first.child.pid,lease.pid);
    assert.equal(first.claim.key,f.key);
    assert.equal(first.claim.recovery,undefined);
    const old=read(f.lock);
    assert.equal(old.pid,first.child.pid);
    const saved=read(f.file);
    const [probe]=saved.deferred_probes;
    assert.equal(probe.state,"claimed");
    assert.equal(probe.probe_id,undefined);
    assert.equal(saved.auto_reservations[0].key,probe.key);
    assert.notEqual(probe.key,f.key);
    assert.deepEqual(f.calls,["probe:A"]);
    assert.deepEqual(f.probes.get("probe-A").preflight.probes.map(p=>p.exit_code),[0,0]);
    assert.deepEqual(read(f.pending),f.event);
    const inode=path=>fs.statSync(path,{bigint:true}).ino;
    const original=[f.final("A"),f.decision(f.entry),f.pending].map(inode);
    assert.equal(fs.existsSync(f.tmp(f.entry)),false);
    await until(()=>f.view("A")?.reason==="probe_submission_unknown");
    assert.equal(children.length,1);
    cut();
    assert.equal(await first.exited,0);
    assert.equal(absent(old.pid),true);
    await until(()=>f.row("B").worker_id && fs.existsSync(f.consumed));
    assert.equal(children.length,2);
    const successor=children[1];
    assert.equal(successor.claim.key,f.key);
    assert.equal(successor.claim.recovery.id,"A");
    assert.equal(new Set([old.pid,lease.pid,successor.child.pid]).size,3);
    assert.equal(read(f.lock).pid,successor.child.pid);
    assert.notEqual(read(f.lock).token,old.token);
    assert.deepEqual(read(f.lease),lease);
    assert.equal(read(f.status).generation,4);
    assert.deepEqual([f.final("A"),f.decision(f.entry),f.consumed].map(inode),original);
    assert.deepEqual(read(f.consumed),f.event);
    assert.equal(fs.existsSync(f.pending),false);
    assert.deepEqual(read(f.file).auto_reservations,saved.auto_reservations);
    assert.deepEqual(read(f.file).deferred_probes.filter(p=>p.id==="A"),[probe]);
    assert.equal(polls.includes("probe-A"),false);
    assert.equal(f.row("A").worker_id,undefined);
    assert.equal(f.row("C").worker_id,undefined);
    assert.equal(f.row("B").worker_id,"worker-B");
    assert.deepEqual(f.calls,["probe:A","probe:B","B"]);
    t.diagnostic("generation 4: claimed + pending -> PID exit -> 1 successor; A 1 submit/0 polls/0 creates, B 1/1 create, C 0");
  } finally {
    await f.stop();
    if (cut && children[0].child.exitCode===null) cut();
    for (const {child} of children) if (child.connected) child.send("stop");
    assert.deepEqual(await Promise.all(children.map(item=>item.exited)),children.map(()=>0),errors.join(""));
  }
});

async function interrupt(f,claimed) {
  const cli=f.io.cli;
  f.io.cli=(tool,args)=>{
    const reply=cli(tool,args);
    if (claimed && tool==="preflight_worker") throw Error("lost_reply");
    if (tool==="get_worker" && args.task_id==="probe-A") return {...reply,
      status:{...reply.status,status:"running"},preflight:{...reply.preflight,status:"running",terminal:false}};
    return reply;
  };
  const {id,stage,stage_sha256}=f.entry;
  const reply=await queueOwner(["--queue",f.file,"--publish-approval",id,stage,stage_sha256],f.io);
  assert.equal(reply.delivered,true);
  const first=f.owners[0];
  if (!claimed) {
    await until(()=>fs.existsSync(f.consumed) && read(f.file).deferred_probes?.[0].state==="probing");
    first.controller.abort();
    assert.equal((await first.run).error,"auto_stopped");
  } else {
    assert.equal((await first.run).fault.reason,"probe_submission_unknown");
    assert.equal(read(f.file).deferred_probes[0].state,"claimed");
  }
  assert.deepEqual(read(claimed ? f.pending : f.consumed),f.event);
  assert.equal(fs.existsSync(f.lock),false);
  assert.deepEqual(f.calls,["probe:A"]);
  f.io.cli=cli;
}

test("consumed before exit: retry cold start, poll original r1 through issue, no replay on DELIVERY restart",timeout,async t=>{
  const f=await recoveryFixture(t);
  await interrupt(f,false);
  const receipt=read(f.file).deferred_probes[0];
  const {start,cli}=f.io;
  const attempts=[],reads=[];
  const inode=fs.statSync(f.consumed).ino;
  f.io.start=(file,ticket)=>{
    attempts.push(read(f.starting));
    if (attempts.length===1) return false;
    return start(file,ticket);
  };
  f.io.cli=(tool,args)=>{
    if (tool==="get_worker" && args.include[1]==="preflight") {
      assert.ok(fs.existsSync(f.lock));
      reads.push(args.task_id);
    }
    if (tool==="create_worker") assert.equal(args.preflight_id,receipt.probe_id);
    return cli(tool,args);
  };
  f.start();
  await until(()=>f.view("A")?.reason==="recovery_start_failed");
  assert.equal(fs.existsSync(f.starting),false);
  await until(()=>f.view("A")?.worker_id==="worker-A");
  assert.deepEqual(attempts.map(row=>row.key),[f.key,f.key]);
  assert.equal(attempts[1].recovery.id,"A");
  assert.equal(fs.statSync(f.consumed).ino,inode);
  assert.equal(fs.existsSync(f.pending),false);
  assert.ok(reads.length>=4);
  assert.deepEqual([...new Set(reads)],["probe-A"]);
  assert.equal(f.row("A").admission.preflight_id,"probe-A");
  assert.deepEqual(read(f.file).deferred_probes,[{...receipt,state:"passed"}]);
  assert.deepEqual(f.calls,["probe:A","A"]);
  await f.stop();
  f.owners[1].controller.abort();
  await f.owners[1].run;
  const previous=read(f.status);
  f.start();
  await until(()=>read(f.status).token!==previous.token);
  assert.deepEqual(read(f.status).entries,previous.entries);
  assert.equal(attempts.length,2);
  assert.equal(fs.existsSync(f.lock),false);
  assert.deepEqual(f.calls,["probe:A","A"]);
  t.diagnostic("consumed: 1 failed spawn, 1 successor, 1 probe, "+reads.length+" original-ID reads, 1 create");
});

test("7 running + claimed A: B waits for a proven free seat, C stays reserved",timeout,async t=>{
  const f=await recoveryFixture(t,true);
  const queue=read(f.file);
  for (let i=0;i<7;i++) {
    const id="busy"+i;
    const acceptance=["verify "+id];
    f.workers.push({id:"worker-"+id,project_root:f.cwd,session_id:"one",session_policy_revision:0,
      worker:"codex",base_commit:head,run_count:1,status:"running",claimed:1,acceptance});
    queue.tasks.push({id,cwd:f.cwd,status:"running",phase:"coding",runner:"codex",worker_id:"worker-"+id,
      run:1,base_commit:head,owned_paths:[id],acceptance:{commands:acceptance}});
  }
  write(f.file,queue);
  await interrupt(f,true);
  await f.publishNeighbors();
  const held=read(f.file).auto_reservations;
  f.start();
  await until(()=>fs.existsSync(f.consumed));
  const lock=read(f.lock);
  assert.equal(f.starts.length,2);
  assert.deepEqual(f.calls,["probe:A"]);
  assert.equal(f.row("B").worker_id,undefined);
  f.complete("busy3");
  await until(()=>f.row("B").worker_id);
  assert.equal(f.row("busy3").status,"done");
  assert.deepEqual(read(f.lock),lock);
  assert.deepEqual(f.calls,["probe:A","probe:B","B"]);
  assert.equal(f.row("C").worker_id,undefined);
  assert.deepEqual(read(f.file).auto_reservations,held);
  assert.equal(read(f.file).tasks.filter(row=>row.status==="running").length,7);
});

test("recovery rechecks starting PID, authentic wake, reservation and rights before a single retry",timeout,async t=>{
  const f=await recoveryFixture(t);
  await interrupt(f,true);
  const queue=read(f.file);
  const pending=fs.readFileSync(f.pending);
  const pid=74940;
  let gone=false;
  const start=f.io.start;
  let ticket;
  f.io.start=(file,id)=>{
    if (ticket) return start(file,id);
    ticket=id;
    return pid;
  };
  f.io.absent=id=>id===pid ? gone : absent(id);
  let generation=4;
  async function observe(reason,entries=[f.entry]) {
    f.publish(++generation,entries);
    await until(()=>fs.existsSync(f.status) && read(f.status).generation===generation &&
      f.view("A")?.phase!=="checking");
    assert.equal(f.view("A")?.reason,reason);
    assert.deepEqual(f.calls,["probe:A"]);
    assert.equal(f.owners.length,1);
  }
  f.session.approval_state="pending";
  f.start();
  await until(()=>f.view("A")?.reason==="binding_unavailable");
  f.session.approval_state="approved";
  fs.appendFileSync(f.pending," ");
  await observe("wake_conflict");
  fs.writeFileSync(f.pending,pending);
  fs.copyFileSync(f.pending,f.consumed);
  await observe("wake_conflict");
  fs.unlinkSync(f.consumed);
  write(f.decision(f.entry),{key:f.entry.qa_key.slice(0,8)+"0".repeat(56)});
  await observe("decision_conflict");
  write(f.decision(f.entry),{key:f.entry.qa_key});
  const changed=structuredClone(queue);
  changed.auto_reservations[0].read_paths=[];
  write(f.file,changed);
  await observe("recovery_unverified");
  write(f.file,{...queue,claims:[{id:"A"}]});
  await observe("recovery_unverified");
  const probe=queue.deferred_probes[0];
  write(f.file,{...queue,deferred_probes:[probe,{...probe,key:f.key}]});
  await observe("probe_conflict");
  write(f.file,{...queue,deferred_probes:[{...probe,state:"failed",probe_id:"closed"}]});
  await observe("probe_failed");
  write(f.file,queue);
  write(f.input,"replaced");
  await observe("recovery_unverified");
  write(f.input,"exact");
  await observe(undefined,[]);
  assert.equal(ticket,undefined);
  await observe("probe_submission_unknown");
  const starting=read(f.starting);
  assert.equal(starting.ticket,ticket);
  const {id,stage,stage_sha256}=f.entry;
  const duplicate=await queueOwner(["--queue",f.file,"--publish-approval",id,stage,stage_sha256],f.io);
  assert.deepEqual(duplicate,{ok:true,published:true,retry:true,delivered:false});
  assert.equal((await queueOwner(["--queue",f.file,"--handoff",ticket],f.io)).error,"invalid_handoff");
  assert.deepEqual(read(f.starting),starting);
  gone=undefined;
  await observe("receiver_unknown");
  gone=false;
  await observe("probe_submission_unknown");
  assert.deepEqual(read(f.starting),starting);
  await f.stop();
  gone=true;
  f.start();
  await until(()=>fs.existsSync(f.consumed));
  assert.equal(f.starts.length,2);
  assert.equal(fs.existsSync(f.starting),false);
  assert.deepEqual(read(f.file).auto_reservations,queue.auto_reservations);
  assert.deepEqual(f.calls,["probe:A"]);
});

for (const change of ["withdraw","input","decision","rights","receipt","stage","history"]) {
  test("consumed recovery refuses handoff after "+change,timeout,async t=>{
    const f=await recoveryFixture(t);
    await interrupt(f,false);
    const start=f.io.start;
    f.io.start=(file,ticket)=>{
      const queue=read(file);
      if (change==="withdraw") f.publish(5,[]);
      if (change==="input") write(f.input,"other");
      if (change==="decision") fs.appendFileSync(f.final("A")," ");
      if (change==="rights") f.session.policy_revision++;
      if (change==="receipt") {
        queue.deferred_probes[0].probe_id="other-probe";
        write(file,queue);
      }
      if (change==="stage") fs.copyFileSync(f.final("A"),f.tmp(f.entry));
      if (change==="history") {
        const record=queue.deferred_probes[0];
        queue.deferred_probes.push({...record,key:f.key,state:"failed",probe_id:"old"});
        write(file,queue);
      }
      return start(file,ticket);
    };
    f.start();
    await until(()=>f.owners.length>1);
    const result=await f.owners[1].run;
    await f.stop();
    assert.equal(result.ok,false);
    assert.equal(fs.existsSync(f.lock),false);
    assert.equal(fs.existsSync(f.pending),false);
    assert.equal(f.row("A").worker_id,undefined);
    assert.deepEqual(f.calls,["probe:A"]);
  });
}

for (const change of ["run","contract","commands"]) {
  test("recovered poll holds the original ID on changed "+change,timeout,async t=>{
    const f=await recoveryFixture(t);
    await interrupt(f,false);
    const reply=f.probes.get("probe-A");
    if (change==="run") reply.status.run_count++;
    if (change==="contract") reply.preflight.contract.owned_paths=[];
    if (change==="commands") reply.preflight.probes.pop();
    const cli=f.io.cli;
    let polls=0;
    f.io.cli=(tool,args)=>{
      if (tool==="get_worker" && args.task_id==="probe-A") polls++;
      return cli(tool,args);
    };
    f.start();
    await until(()=>change==="commands" ? read(f.file).deferred_probes[0].state==="failed" : polls>=2);
    assert.ok(polls);
    assert.equal(f.row("A").worker_id,undefined);
    assert.equal(f.starts.length,2);
    assert.deepEqual(f.calls,["probe:A"]);
  });
}

test("cold wake, hot reserve on a full slot, confirmed landing releases the conflict once",timeout,async t=>{
  const f=fixture(t,["left","right"]);
  await f.prepare();
  const first=f.freeze("left");
  const second=f.freeze("right");
  f.publish(1,[first]);
  f.start();
  await until(()=>f.view("left")?.phase==="issued");
  assert.equal(f.view("left").worker_id,"worker-left");
  assert.equal(fs.existsSync(f.final("right")),false);
  const lock=read(f.file+".dispatcher.lock");
  f.publish(2,[first,second]);
  await until(()=>f.view("right")?.phase==="accepted");
  for (const entry of [first,second]) {
    assert.equal(sum(f.final(entry.id)),entry.stage_sha256);
    assert.equal(fs.existsSync(f.tmp(entry)),false);
    assert.equal(read(f.decision(entry)).key,entry.qa_key);
    assert.equal(f.view(entry.id).attempts,1);
  }
  assert.deepEqual(f.calls,["probe:left","left"]);
  assert.equal(f.row("right").status,"deferred");
  assert.equal(read(f.file).provider_limits.codex,1);
  f.complete("left");
  await until(()=>f.row("left").status==="done");
  assert.deepEqual(f.calls,["probe:left","left"]);
  f.land("left");
  await until(()=>f.view("right")?.phase==="issued");
  assert.equal(f.row("left").status,"landed");
  assert.equal(f.view("right").worker_id,"worker-right");
  assert.deepEqual(read(f.file+".dispatcher.lock"),lock);
  await f.stop();
  f.publish(3,[]);
  f.start();
  await until(()=>read(f.status).generation===3);
  f.publish(4,[first,second]);
  await until(()=>read(f.status).generation===4 && f.view("right")?.phase==="issued");
  assert.deepEqual(read(f.status).entries.map(e=>e.attempts),[1,1]);
  assert.deepEqual(f.calls,["probe:left","left","probe:right","right"]);
  assert.equal(f.starts.length,1);
  t.diagnostic("2 publications, 0 retries, 2 probes, 2 workers, 1 owner, 1 slot");
  f.worker("right").run_count=2;
  f.publish(5,[second]);
  await until(()=>f.view("right")?.reason==="run_conflict");
  assert.equal(f.view("right").worker_id,undefined);
});

test("phase pending permits only a registered deferred seed, not status pending",timeout,async t=>{
  const f=fixture(t,["unsigned","ready"]);
  for (const task of f.queue.tasks) task.phase="pending";
  f.queue.tasks[0].status="pending";
  write(f.file,f.queue);
  await f.prepare();
  const unsigned=f.freeze("unsigned");
  const ready=f.freeze("ready");
  f.publish(1,[unsigned,ready]);
  f.start();
  await until(()=>f.view("ready")?.phase==="issued");
  assert.equal(f.view("unsigned").reason,"not_deferred");
  assert.equal(f.view("unsigned").attempts,0);
  assert.equal(f.row("unsigned").admission,undefined);
  assert.equal(sum(f.tmp(unsigned)),unsigned.stage_sha256);
  assert.equal(fs.existsSync(f.final("unsigned")),false);
  assert.equal(f.row("ready").admission.previous.phase,"pending");
  assert.equal(f.row("ready").admission.approval_sha256,ready.stage_sha256);
  assert.deepEqual(f.calls,["probe:ready","ready"]);
});

for (const restart of [false,true]) {
  test("spawn ACK without consumption: recover the same pending handoff, restart="+restart,timeout,async t=>{
    const f=fixture(t,["one"]);
    await f.prepare();
    const entry=f.freeze("one");
    f.publish(1,[entry]);
    const event={kind:"approval",id:entry.id,sha256:entry.stage_sha256,key:entry.qa_key,versionHash:f.versionHash};
    const key=digest(JSON.stringify(event));
    const prefix=join(f.file+".wake",key);
    const pending=prefix+".pending",consumed=prefix+".consumed";
    const starting=f.file+".starting",lock=f.file+".dispatcher.lock";
    const start=f.io.start;
    const pid=77528;
    let launches=0,failed,dead=false;
    f.io.absent=id=>id===pid ? dead : absent(id);
    f.io.start=(file,ticket,onFailure)=>{
      if (++launches===1) {
        failed=onFailure;
        return pid;
      }
      return start(file,ticket);
    };
    f.start();
    await until(()=>f.view("one")?.phase==="signalled");
    const claim=read(starting);
    assert.equal(claim.pid,pid);
    assert.equal(claim.key,key);
    assert.deepEqual(read(pending),event);
    const pendingId=fs.statSync(pending).ino;
    const finalId=fs.statSync(f.final("one")).ino;
    const decisionId=fs.statSync(f.decision(entry)).ino;
    assert.equal(fs.existsSync(f.tmp(entry)),false);
    dead=undefined;
    f.publish(2,[entry]);
    await until(()=>read(f.status).generation===2);
    assert.equal(f.view("one").reason,"receiver_unknown");
    assert.equal(f.view("one").attempts,1);
    assert.deepEqual(read(starting),claim);
    dead=false;
    f.publish(3,[entry]);
    await until(()=>read(f.status).generation===3);
    assert.equal(f.view("one").phase,"signalled");
    assert.equal(f.view("one").attempts,1);
    const live={pid:process.pid,token:randomUUID()};
    write(lock,live);
    dead=true;
    f.publish(4,[entry]);
    await until(()=>read(f.status).generation===4);
    assert.deepEqual(read(lock),live);
    assert.equal(f.view("one").attempts,1);
    assert.equal(launches,1);
    assert.deepEqual(f.calls,[]);
    assert.equal(read(f.file).deferred_probes,undefined);
    assert.equal(f.row("one").worker_id,undefined);
    assert.equal(fs.existsSync(consumed),false);
    if (restart) {
      await f.stop();
      failed();
      assert.equal(fs.existsSync(starting),false);
    }
    fs.unlinkSync(lock);
    if (restart) f.start();
    await until(()=>f.view("one")?.phase==="issued");
    assert.equal(launches,2);
    assert.equal(f.starts.length,1);
    assert.equal(f.view("one").attempts,2);
    assert.equal(fs.existsSync(pending),false);
    assert.deepEqual(read(consumed),event);
    assert.equal(fs.statSync(consumed).ino,pendingId);
    assert.equal(fs.statSync(f.final("one")).ino,finalId);
    assert.equal(sum(f.final("one")),entry.stage_sha256);
    assert.equal(fs.statSync(f.decision(entry)).ino,decisionId);
    assert.equal(f.row("one").worker_id,"worker-one");
    assert.deepEqual(f.calls,["probe:one","one"]);
    t.diagnostic("1 final, 1 retry after lost receiver, 1 consumption, 1 probe, 1 worker");
  });
}

test("strict opt-in and durable generation fence, no authority from reports or loose stages",timeout,async t=>{
  const f=fixture(t,["only"]);
  await f.prepare();
  const entry=f.freeze("only");
  write(join(f.root,"quality-admission.json"),{approved:true});
  const rejected=()=>assert.rejects(runDelivery(f.file,{...f.io,signal:AbortSignal.abort()}));
  await rejected();
  f.publish(3,[]);
  f.start();
  await until(()=>fs.existsSync(f.status));
  await f.stop();
  const unchanged=fs.readFileSync(f.manifest);
  fs.appendFileSync(f.manifest," ");
  await rejected();
  f.publish(2,[entry]);
  await rejected();
  for (const patch of [{queue:f.cwd},{epoch:"wrong"},{versionHash:"0".repeat(64)},{enabled:false},
    {extra:true},{generation:1.5},{generation:0},{generation:Number.MAX_SAFE_INTEGER+1}]) {
    f.publish(4,[entry],patch);
    await rejected();
  }
  for (const patch of [{id:"ONLY"},{id:"../bad"},{id:"bad."},{id:"CON"},{id:"other",stage:"spec"},
    {id:"other",stage_sha256:"A".repeat(64)},{id:"other",versionHash:"0".repeat(64)},{path:f.file}]) {
    f.publish(4,[entry,{...entry,...patch}]);
    await rejected();
  }
  for (const bytes of [Buffer.concat([Buffer.from([239,187,191]),unchanged]),
    unchanged.toString().replace("{",'{"version":1,'),Buffer.concat([unchanged,Buffer.from([255])])]) {
    fs.writeFileSync(f.manifest,bytes);
    await rejected();
  }
  f.publish(4,[entry]);
  fs.linkSync(f.manifest,join(f.root,"alias"));
  await rejected();
  assert.equal(sum(f.tmp(entry)),entry.stage_sha256);
  assert.equal(fs.existsSync(f.final("only")),false);
  assert.deepEqual(f.calls,[]);
});

test("addressed holds leave foreign evidence intact and do not starve a valid neighbor",timeout,async t=>{
  const invalid=["negative","key","root","id","preflight","followup","checkpoint","lost","byte","link",
    "pending","hold","unregistered","stage"];
  const f=fixture(t,[...invalid,"good"]);
  await f.prepare();
  const key=f.keys.get("key");
  const patches={negative:{approved:false},key:{qa_key:key.slice(0,8)+"0".repeat(56)},root:{queue:f.cwd},
    id:{id:"good"},preflight:{preflight_id:"extra"},followup:{followup_of:"other"},checkpoint:{execution_checkpoint:head}};
  const entries=invalid.map(id=>f.freeze(id,patches[id]));
  const tmp=id=>f.tmp(entries.find(e=>e.id===id));
  fs.truncateSync(tmp("lost"),fs.statSync(tmp("lost")).size-1);
  fs.appendFileSync(tmp("byte")," ");
  const alias=join(f.root,"alias");
  fs.linkSync(tmp("link"),alias);
  fs.renameSync(tmp("stage"),join(f.file+".approvals","stage-spec.tmp"));
  const live=read(f.file);
  live.tasks.find(t=>t.id==="hold").hold=true;
  live.tasks.find(t=>t.id==="pending").status="pending";
  live.tasks.find(t=>t.id==="unregistered").phase="pre_registration";
  write(f.file,live);
  const good=f.freeze("good");
  f.publish(1,[...entries,good]);
  f.start();
  await until(()=>f.view("good")?.phase==="issued");
  for (const id of invalid) {
    assert.equal(f.view(id).phase,"hold",id);
    assert.equal(f.view(id).attempts,0,id);
    assert.equal(fs.existsSync(f.final(id)),false,id);
  }
  assert.equal(sum(tmp("link")),sum(alias));
  assert.deepEqual(f.calls,["probe:good","good"]);
});

test("only the frozen CROSS fields of this registration can reach publication",timeout,async t=>{
  const ids=["missing","extra","fields","version","duplicate","decision","wrong","alias"];
  const f=fixture(t,ids);
  await f.prepare();
  const entries=ids.map(id=>{
    const dependency_projects=[{id:"foreign",cwd:f.cwd,session_id:"one",policy_revision:0,branch:"main"}];
    const graph={version:1,id,queue:f.file,depends_on:[],dependency_projects};
    const patch={dependency_projects};
    if (id==="extra") patch.waiver=true;
    if (id==="fields") graph.extra=true;
    if (id==="version") graph.version=2;
    if (id==="duplicate") dependency_projects.push(dependency_projects[0]);
    if (id==="decision") patch.decision_dependencies=[{id:"foreign",kind:"keep_pin",sha256:"a".repeat(64)}];
    if (id==="wrong") graph.id="other";
    const path=f.final(id+".graph");
    if (id!=="missing") write(path,graph);
    if (id==="alias") fs.linkSync(path,join(f.root,"alias"));
    return f.freeze(id,patch);
  });
  f.publish(1,entries);
  f.start();
  await until(()=>ids.every(id=>f.view(id)?.phase==="hold"));
  for (const entry of entries) {
    assert.equal(f.view(entry.id).attempts,0);
    assert.equal(sum(f.tmp(entry)),entry.stage_sha256);
    assert.equal(fs.existsSync(f.final(entry.id)),false);
  }
  assert.deepEqual(f.calls,[]);
});

test("existing finals are not replaced or signalled on ambiguity or a different digest",timeout,async t=>{
  const f=fixture(t,["ambiguous","other-final"]);
  await f.prepare();
  const both=f.freeze("ambiguous");
  const other=f.freeze("other-final");
  fs.copyFileSync(f.tmp(both),f.final(both.id));
  fs.renameSync(f.tmp(other),f.final(other.id));
  fs.appendFileSync(f.final(other.id)," ");
  const before=sum(f.final(other.id));
  f.publish(1,[both,other]);
  f.start();
  await until(()=>f.view(other.id)?.reason==="digest_conflict");
  assert.equal(f.view(both.id).reason,"ambiguous_files");
  assert.deepEqual(read(f.status).entries.map(e=>e.attempts),[0,0]);
  assert.equal(sum(f.final(other.id)),before);
  assert.equal(sum(f.final(both.id)),sum(f.tmp(both)));
  assert.deepEqual(f.starts,[]);
});

test("redirected approvals cannot supply a stage",timeout,async t=>{
  const f=fixture(t,["one"]);
  await f.prepare();
  const entry=f.freeze("one");
  const outside=join(f.root,"outside");
  fs.renameSync(f.file+".approvals",outside);
  fs.symlinkSync(outside,f.file+".approvals","junction");
  f.publish(1,[entry]);
  f.start();
  await until(()=>f.view("one")?.phase==="hold");
  assert.equal(f.view("one").attempts,0);
  assert.equal(sum(f.tmp(entry)),entry.stage_sha256);
  assert.deepEqual(f.calls,[]);
});

test("delivery isolates stale embedded context without retrying owner or holding a neighbor",timeout,async t=>{
  const f=fixture(t,["stale","ready"]);
  for(const task of f.queue.tasks) task.phase="pending";
  write(f.file,f.queue);
  const brief=f.row("stale").brief,plan=read(brief);
  plan.context.files[0].sha256="f".repeat(64);
  write(brief,plan);
  await f.prepare();
  const stale=f.freeze("stale"),ready=f.freeze("ready");
  f.publish(1,[stale,ready]);
  f.start();
  await until(()=>f.view("ready")?.phase==="issued");
  await f.stop();
  f.start();
  await until(()=>f.view("ready")?.phase==="issued" && fs.existsSync(f.lease));
  await f.stop();
  assert.equal(f.view("stale").reason,"stage_context_mismatch");
  assert.equal(f.view("stale").attempts,1);
  assert.equal(sum(f.tmp(stale)),stale.stage_sha256);
  assert.equal(fs.existsSync(f.final("stale")),false);
  assert.deepEqual(f.calls,["probe:ready","ready"]);
});

test("publication distinguishes a changed revision from an owner outage and recovers on new evidence",timeout,async t=>{
  const f=fixture(t,["one"]);
  await f.prepare();
  const old=fs.readFileSync(f.input);
  const entry=f.freeze("one");
  write(f.input,"drift");
  f.publish(1,[entry]);
  f.start();
  await until(()=>f.view("one")?.phase==="retry");
  assert.equal(f.view("one").reason,"approval_mismatch");
  assert.equal(fs.existsSync(f.final("one")),false);
  assert.deepEqual(f.calls,[]);
  fs.writeFileSync(f.input,old);
  await until(()=>f.view("one")?.phase==="issued");
  assert.deepEqual(f.calls,["probe:one","one"]);
});

for (const change of ["pinned_base","ancestry","context","session","revision"]) {
  test("no publication with stale "+change,timeout,async t=>{
    const f=fixture(t,["one"]);
    if (change==="pinned_base") {
      const path=f.row("one").brief;
      const plan=read(path);
      plan.task+=" pinned "+head;
      write(path,plan);
    }
    await f.prepare();
    const entry=f.freeze("one");
    const git=f.io.git;
    f.io.git=(cwd,args)=>{
      if (change==="ancestry" && args[0]==="merge-base") return {status:1};
      if (change==="pinned_base" && args[1]==="HEAD") return {status:0,stdout:"b".repeat(40)};
      return git(cwd,args);
    };
    if (change==="context") write(f.input,"changed");
    if (change==="session") f.session.policy_revision++;
    if (change==="revision") {
      const qa_key=entry.qa_key.slice(0,8)+"0".repeat(56);
      Object.assign(entry,f.freeze("one",{qa_key}),{qa_key});
    }
    f.publish(1,[entry]);
    f.start();
    await until(()=>["hold","retry"].includes(f.view("one")?.phase));
    assert.equal(f.view("one").attempts,change==="session" ? 0 : 1);
    assert.equal(fs.existsSync(f.final("one")),false);
    assert.equal(sum(f.tmp(entry)),entry.stage_sha256);
    assert.deepEqual(f.calls,[]);
  });
}

for (const cut of ["verification","decision","final","reply"]) {
  test("ordinary owner retry after interruption at "+cut,timeout,async t=>{
    const f=fixture(t,["one"]);
    await f.prepare();
    const entry=f.freeze("one");
    f.publish(1,[entry]);
    const git=f.io.git,start=f.io.start;
    let disrupted=false,receipt;
    f.io.git=(cwd,args)=>{
      if (!disrupted && (cut==="verification" || cut==="decision" && fs.existsSync(f.decision(entry)))) {
        disrupted=true;
        const live=read(f.file);
        write(f.file,{...live,other_update:1});
        if (cut==="decision") receipt=fs.statSync(f.decision(entry)).ino;
      }
      return git(cwd,args);
    };
    f.io.start=(file,ticket)=>{
      if (!disrupted && ["final","reply"].includes(cut)) {
        disrupted=true;
        receipt=fs.statSync(f.final("one")).ino;
        if (cut==="reply") f.publish(2,[]);
        throw Error("receiver_unavailable");
      }
      return start(file,ticket);
    };
    f.start();
    if (cut==="reply") {
      await until(()=>fs.existsSync(f.status) && read(f.status).generation===2);
      assert.deepEqual(read(f.status).entries,[]);
      assert.deepEqual(f.calls,[]);
      await f.stop();
      f.publish(3,[entry]);
      f.start();
    } else if (cut==="final") {
      await until(()=>f.view("one")?.phase==="published");
      assert.equal(fs.existsSync(f.tmp(entry)),false);
      assert.equal(f.view("one").worker_id,undefined);
    } else {
      await until(()=>f.view("one")?.reason==="owner_unverified");
      assert.equal(fs.existsSync(f.final("one")),false);
      assert.equal(sum(f.tmp(entry)),entry.stage_sha256);
    }
    await until(()=>f.view("one")?.phase==="issued");
    assert.equal(disrupted,true);
    assert.equal(f.view("one").attempts,2);
    assert.equal(sum(f.final("one")),entry.stage_sha256);
    if (receipt!==undefined)
      assert.equal(fs.statSync(cut==="decision" ? f.decision(entry) : f.final("one")).ino,receipt);
    assert.deepEqual(f.calls,["probe:one","one"]);
    assert.equal(f.starts.length,1);
    t.diagnostic(cut+": 1 final, 1 retry, 1 worker");
  });
}

test("replace generation inside a failed check: no stale retry or publication of removed neighbors",timeout,async t=>{
  const f=fixture(t,["old","removed","new"]);
  await f.prepare();
  const entries=["old","removed","new"].map(id=>f.freeze(id));
  f.publish(1,entries.slice(0,2));
  const git=f.io.git;
  let changed=false;
  f.io.git=(cwd,args)=>{
    if (!changed) {
      changed=true;
      write(f.file,{...read(f.file),unrelated:1});
      f.publish(2,[entries[2]]);
    }
    return git(cwd,args);
  };
  f.start();
  await until(()=>f.view("new")?.phase==="issued");
  assert.deepEqual(read(f.status).entries.map(e=>e.id),["new"]);
  assert.deepEqual(f.calls,["probe:new","new"]);
  for (const entry of entries.slice(0,2)) assert.equal(sum(f.tmp(entry)),entry.stage_sha256);
});

function command(file,mode,expected=0) {
  return new Promise((resolve,reject)=>{
    execFile(process.execPath,[script,"--queue",file,mode],{windowsHide:true,timeout:15000},(error,stdout,stderr)=>{
      try {
        assert.equal(error ? error.code : 0,expected,stdout+" "+stderr);
        const result=JSON.parse(stdout);
        assert.equal(result.ok,expected===0);
        resolve(result);
      } catch (failure) { reject(failure); }
    });
  });
}

test("CLI stop drains an in-flight publish and does not attempt its neighbor",timeout,async t=>{
  const f=fixture(t,["first","next"]);
  await f.prepare();
  const first=f.freeze("first"),next=f.freeze("next");
  f.publish(1,[first,next]);
  const request=join(f.dir,"request.json");
  const git=f.io.git;
  let stopped,draining=false;
  f.io.git=(cwd,args)=>{
    if (!stopped && fs.existsSync(f.decision(first))) {
      stopped=command(f.file,"--stop");
      // queueOwner verifies synchronously. Let the real CLI request a stop
      // between approval events without assuming a particular startup time.
      const deadline=Date.now()+10000;
      const wait=new Int32Array(new SharedArrayBuffer(4));
      while (!fs.existsSync(request) && Date.now()<deadline) Atomics.wait(wait,0,0,10);
      draining=read(request).stop && fs.existsSync(f.lease) && !fs.existsSync(f.final("first"));
    }
    return git(cwd,args);
  };
  f.io.start=()=>process.pid;
  f.start();
  assert.ok(stopped);
  assert.equal((await stopped).active,false);
  assert.equal(draining,true);
  assert.equal(fs.existsSync(f.lease),false);
  assert.equal(sum(f.final("first")),first.stage_sha256);
  assert.equal(f.view("first").phase,"signalled");
  assert.equal(f.view("next").attempts,0);
  assert.equal(sum(f.tmp(next)),next.stage_sha256);
  assert.deepEqual(f.calls,[]);
});

test("two launchers exit, one detached client acknowledges control, rechecks and releases only its lease",timeout,async t=>{
  const f=fixture(t,["ineligible"]);
  f.publish(1,[]);
  const start=()=>command(f.file,"--start");
  const status=()=>command(f.file,"--status");
  const stop=()=>command(f.file,"--stop");
  const launches=[start(),start()];
  try {
    const [first,second]=await Promise.all(launches);
    assert.equal(first.active,true);
    assert.equal(second.pid,first.pid);
    assert.equal(first.client,sum(script));
    assert.equal(first.versionHash,f.versionHash);
    assert.equal(first.generation,1);
    assert.deepEqual(await status(),first);
    assert.equal(absent(first.pid),false);
    const lease=read(f.lease);
    assert.equal(JSON.stringify(first).includes(lease.token),false);
    const entry={id:"ineligible",versionHash:f.versionHash,stage:"QA12345678",
      qa_key:"12345678"+"f".repeat(56),stage_sha256:"a".repeat(64)};
    f.publish(2,[entry]);
    await until(()=>f.view(entry.id)?.reason==="stage_missing");
    fs.writeFileSync(f.tmp(entry),"not a decision");
    await until(()=>f.view(entry.id)?.reason==="digest_conflict");
    const updated=await status();
    assert.equal(updated.generation,2);
    assert.equal(updated.pid,first.pid);
    assert.equal(updated.entries[0].attempts,0);
    assert.equal(fs.existsSync(f.file+".dispatcher.lock"),false);
    assert.equal((await stop()).active,false);
    await until(()=>absent(first.pid));
    assert.equal(fs.existsSync(f.lease),false);
    assert.equal((await status()).active,false);
    f.publish(1,[]);
    assert.equal((await command(f.file,"--start",1)).error,"manifest_rollback");
    f.publish(2,[entry]);
    const restarted=await start();
    assert.deepEqual(restarted.entries,updated.entries);
    const replacement={...read(f.lease),pid:process.pid};
    write(f.lease,replacement);
    await until(()=>absent(restarted.pid));
    for (const mode of ["--start","--stop","--status"])
      assert.equal((await command(f.file,mode,1)).error,"lease_unverified");
    assert.deepEqual(read(f.lease),replacement);
    fs.unlinkSync(f.lease);
    const last=await start();
    write(f.file+".wake.json",{...f.auth,epoch:randomUUID()});
    await until(()=>absent(last.pid));
    assert.equal(fs.existsSync(f.lease),false);
    assert.equal((await command(f.file,"--start",1)).error,"invalid_manifest");
  } finally {
    await Promise.allSettled(launches);
    if (fs.existsSync(f.lease) && read(f.lease).pid!==process.pid) {
      const pid=read(f.lease).pid;
      fs.unlinkSync(f.manifest);
      await until(()=>absent(pid));
    }
  }
});

test("owner rotation: disabled epoch releases DELIVERY; exact restoration starts only one; explicit stop persists",timeout,async t=>{
  const f=fixture(t,["waiting"]);
  f.publish(1,[]);
  const first=await command(f.file,"--start");
  try {
    assert.equal(restoreDelivery(f.file,()=>assert.fail("live")),undefined);
    const wake=f.file+".wake.json";
    const original=fs.readFileSync(wake);
    write(wake,{...f.auth,enabled:false});
    await until(()=>!fs.existsSync(f.lease) && absent(first.pid));
    assert.equal(read(join(f.dir,"exit.json")).reason,"wake_disabled");
    assert.throws(()=>restoreDelivery(f.file,()=>assert.fail("disabled")));
    fs.writeFileSync(wake,original);
    assert.throws(()=>restoreDelivery(f.file,()=>{throw Error("owner changed")}),/owner changed/);
    const next=restoreDelivery(f.file,()=>{});
    assert.notEqual(first.pid,next.pid);
    assert.equal(restoreDelivery(f.file,()=>assert.fail("second launch")),undefined);
    await until(()=>read(f.status).token===read(f.lease).token);
    assert.equal((await command(f.file,"--status")).pid,next.pid);
    await command(f.file,"--stop");
    await until(()=>absent(next.pid));
    assert.equal(restoreDelivery(f.file,()=>assert.fail("explicit stop")),undefined);
    assert.equal(fs.existsSync(f.lease),false);
  } finally {
    fs.writeFileSync(f.file+".wake.json",JSON.stringify(f.auth));
    if(fs.existsSync(f.lease))await command(f.file,"--stop");
  }
});

test("delivery retains only the original worker with a complete same-ID rework history", async()=>{
 const {sameDeliveryAttempt}=await import("../queue-approval-delivery.mjs");
 const id="worker-right",base="d".repeat(40);
 const task={id:"right",run:2,worker_id:id,history:[{id:"right",worker_id:id,run:1,
    base_commit:base,result:{workerId:id,run:1},status:"blocked"}]};
 const actual={id,run_count:2,base_commit:base,current_run:{task_id:id,id:"run-"+id+"-2",attempt:2,base_sha:base}};
 const check=(task,actual,row={worker_id:id})=>sameDeliveryAttempt(task,row,actual,{base_ref:base});
 assert.equal(check(task,actual),true);
 assert.equal(check(task,actual,{}),false);
 assert.equal(check(task,actual,{worker_id:"different"}),false);
 assert.equal(check({...task,history:[]},actual),false);
 assert.equal(check({...task,run:1},actual),false);
 assert.equal(check(task,{...actual,current_run:null}),false);
 assert.equal(check(task,{...actual,current_run:{...actual.current_run,attempt:1}}),false);
 assert.equal(check({...task,history:[{...task.history[0],worker_id:"other"}]},actual),false);
});
