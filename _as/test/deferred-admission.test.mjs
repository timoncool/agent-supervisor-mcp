import test from "node:test";
import assert from "node:assert/strict";
import fs, {mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync} from "node:fs";
import {syncBuiltinESMExports} from "node:module";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {createHash, randomUUID} from "node:crypto";
import {runQueue} from "../supervisor-autoreview.mjs";
import {notifyLanding, submitPromote, submitRefill} from "../queue-refill.mjs";
import {policy} from "../routing.mjs";
import {buildRuntimeContract, runtimeContractHash} from "../../src/domain/worker-preflight.js";

const write = (path,value)=>writeFileSync(path,JSON.stringify(value));
const read = path=>JSON.parse(readFileSync(path,"utf8"));
const sha256 = path=>createHash("sha256").update(readFileSync(path)).digest("hex");
const head = "a".repeat(40), landed = "b".repeat(40);
const {model,effort} = policy.roles.standard;

function fixture(t, ids=["code"]) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(),"deferred-")));
  t.after(()=>rmSync(root,{force:true,recursive:true}));
  const cwd = join(root,"project");
  mkdirSync(join(cwd,"source"),{recursive:true});
  const file = join(cwd,"queue.json");
  mkdirSync(file+".approvals");
  const context = join(cwd,"shared.txt");
  writeFileSync(context,"synthetic context");
  const approvalPath = id=>join(file+".approvals",id+".json");
  const briefPath = id=>join(cwd,id+".json");
  const parent = {id:"base",status:"done",cwd,worker_id:"worker-base",runner:"codex",
    owned_paths:["base.txt"],acceptance:{commands:["verify base"]}};
  const queue = {active:true,provider_limits:{codex:2},maxAwaitingLead:2,tasks:[parent]};
  const probes = new Map();
  for (const id of ids) {
    const commands = ["verify "+id,"lint "+id];
    const plan = {
      title:id,task:"Implement "+id+"\n"+commands.join("\n"),goal:{objective:"complete "+id},
      cwd,runner:"codex",model,owned_paths:[id+".txt"],preflight_id:"probe-"+id,
      workspace:{kind:"git_worktree",base_ref:head,setup:{links:[{path:" deps ",source:" source "}],
        submodules:true,commands:[" prepare "," "]}},
      sandbox:{mode:"workspace-write",network_access:false,allowed_commands:["verify *"],writable_roots:[cwd]},
      context:{files:[{path:context}],contracts:["contract"]},acceptance:{commands},depends_on:["worker-base"]
    };
    write(briefPath(id),plan);
    write(approvalPath(id),{approved:true,id,queue:file,brief:briefPath(id),brief_sha256:sha256(briefPath(id)),
      cwd,base_ref:head,runner:"codex",model,owned_paths:plan.owned_paths,depends_on:["base"],
      acceptance:plan.acceptance,preflight_id:plan.preflight_id,context_sha256:[sha256(context)]});
    queue.tasks.push({id,status:"deferred",runner:"codex",model,phase:"Ждёт решения",reason:"registered",
      lane:"lane-"+id,read_paths:["prior.txt"],depends_on:["base"],custom:17});
    const contract = buildRuntimeContract({
      projectRoot:cwd,baseCommit:head,sandbox:"workspace-write",ownedPaths:[resolve(cwd,id+".txt")],
      allowedCommands:["verify *"],networkAccess:false,writableRoots:[cwd],context:plan.context.files,
      contracts:plan.context.contracts,workspaceSetup:{links:[{path:"deps",source:resolve(cwd,"source")}],
        submodules:true,commands:["prepare"]}
    });
    const task_id = plan.preflight_id;
    probes.set(task_id,{task_id,status:{id:task_id,worker:"codex",status:"completed",run_count:1,
      model,reasoning_effort:effort,project_root:cwd,base_commit:head},
      preflight:{task_id,terminal:true,status:"passed",contract,contract_hash:runtimeContractHash(contract),
        probes:[{command:"probe",status:"completed",executed:true,passed:true,exit_code:0}],failed_commands:[]}});
  }
  write(file,queue);
  const receipt = {id:"worker-base",landed_at:"now",landed_head:landed,status:"completed"};
  const evidence = {task_id:"worker-base",status:{id:"worker-base",status:"completed",run_count:2,project_root:cwd},
    result:{task_id:"worker-base",status:"completed",exit_code:0,landed:{at:"now",head:landed},
      acceptance:{configured:true,status:"passed",passed:true,run:2,commands:["verify base"],
        checks:[{command:"verify base",exit_code:0}]}}};
  const calls = [];
  const options = {
    land:false,
    lookupLanding:id=>id===receipt.id ? receipt : null,
    admissionGit:(root,args)=>{
      assert.equal(root,cwd);
      if (args[0]==="rev-parse") {
        assert.deepEqual(args,["rev-parse","HEAD"]);
        return {status:0,stdout:head+"\n"};
      }
      assert.deepEqual(args,["merge-base","--is-ancestor",landed,head]);
      return {status:0};
    },
    readAdmissionWorker:({task_id,include})=>{
      if (task_id==="worker-base") {
        assert.deepEqual(include,["status","result"]);
        return evidence;
      }
      assert.deepEqual(include,["status","preflight"]);
      return probes.get(task_id);
    },
    executeTask:async (path,{snapshotBrief,onPhase})=>{
      calls.push(snapshotBrief.title);
      assert.equal(path,briefPath(snapshotBrief.title));
      const workerId = "worker-"+snapshotBrief.title;
      onPhase("coding",{worker_id:workerId});
      return {ok:true,workerId};
    }
  };
  const paths = ids.map(approvalPath);
  const cold = ()=>runQueue(file,{...options,promote:paths});
  const changePlan = patch=>{
    const approved = read(paths[0]);
    const plan = read(approved.brief);
    patch(plan);
    write(approved.brief,plan);
    write(paths[0],{...approved,brief_sha256:sha256(approved.brief)});
  };
  return {file,root,cwd,queue,context,paths,options,cold,changePlan,calls,receipt,evidence,probe:probes.get("probe-"+ids[0])};
}

function supportRoot(f) {
  const jobs=join(f.root,"jobs");
  mkdirSync(jobs);
  f.changePlan(plan=>plan.sandbox.writable_roots=[jobs]);
  write(f.paths[0],{...read(f.paths[0]),writable_roots:[jobs]});
  const probe=f.probe.preflight;
  probe.contract.writable_roots=[jobs];
  probe.contract_hash=runtimeContractHash(probe.contract);
  return jobs;
}

test("explicitly approved external support directory matches brief and completed probe",async t=>{
  const f=fixture(t);
  supportRoot(f);
  const result=await f.cold();
  assert.equal(result.ok,true,result.error);
  assert.deepEqual(f.calls,["code"]);
});

test("support roots cannot expand ownership or differ across approval, brief and proof",async t=>{
  for (const change of ["absent","extra","missing","broader","duplicate","proof","owned","alias","junction"]) {
    const f=fixture(t);
    const jobs=supportRoot(f);
    const approved=read(f.paths[0]);
    const probe=f.probe.preflight;
    if (change==="absent") delete approved.writable_roots;
    if (change==="extra") approved.writable_roots.push(f.cwd);
    if (change==="missing") {
      f.changePlan(plan=>plan.sandbox.writable_roots=[]);
      probe.contract.writable_roots=[];
    }
    if (change==="broader") {
      f.changePlan(plan=>plan.sandbox.writable_roots=[f.root]);
      probe.contract.writable_roots=[f.root];
    }
    if (change==="duplicate") f.changePlan(plan=>plan.sandbox.writable_roots=[jobs,jobs]);
    if (change==="proof") probe.contract.writable_roots=[f.root];
    if (change==="owned") {
      approved.owned_paths=[join(jobs,"output")];
      f.changePlan(plan=>plan.owned_paths=approved.owned_paths);
      probe.contract.owned_paths=approved.owned_paths;
    }
    if (change==="alias") f.changePlan(plan=>plan.sandbox.writable_roots=[f.cwd+"/../jobs"]);
    if (change==="junction") {
      const redirect=join(f.root,"redirect");
      fs.symlinkSync(jobs,redirect,"junction");
      approved.writable_roots=[redirect];
      f.changePlan(plan=>plan.sandbox.writable_roots=[redirect]);
    }
    approved.brief_sha256=read(f.paths[0]).brief_sha256;
    write(f.paths[0],approved);
    probe.contract_hash=runtimeContractHash(probe.contract);
    const result=await f.cold();
    assert.equal(result.ok,false,change);
    assert.deepEqual(read(f.file),f.queue,change);
    assert.deepEqual(f.calls,[],change);
  }
});

test("project and setup link source must not be redirected",async t=>{
  for (const target of ["project","source"]) {
    const f=fixture(t);
    const path=target==="project" ? f.cwd : join(f.cwd,"source");
    const redirected=join(f.root,"redirected");
    fs.renameSync(path,redirected);
    fs.symlinkSync(redirected,path,"junction");
    if (target==="project") {
      f.file=join(redirected,"queue.json");
      f.paths[0]=join(f.file+".approvals","code.json");
      write(f.paths[0],{...read(f.paths[0]),queue:f.file});
    }
    const result=await runQueue(f.file,{...f.options,promote:f.paths});
    assert.match(result.error,/unsafe_project|unsafe_setup_source/,target);
    assert.deepEqual(f.calls,[]);
  }
});

test("canonical Windows slash spellings work without accepting path traversal",async t=>{
  const f=fixture(t);
  const jobs=supportRoot(f);
  const slash=path=>path.replaceAll("\\","/");
  f.changePlan(plan=>{
    plan.cwd=slash(f.cwd);
    plan.sandbox.writable_roots=[slash(jobs)];
  });
  write(f.paths[0],{...read(f.paths[0]),queue:slash(f.file),cwd:slash(f.cwd)});
  f.probe.status.project_root=slash(f.cwd);
  f.evidence.status.project_root=slash(f.cwd);
  const git=f.options.admissionGit;
  f.options.admissionGit=(cwd,args)=>git(resolve(cwd),args);
  const path=slash(f.paths[0]);
  const file=slash(f.file);
  const wrong=file+".approvals/../queue.json.approvals/code.json";
  assert.equal((await runQueue(file,{...f.options,promote:[wrong]})).error,"unsafe_approval_path");
  const result=await runQueue(file,{...f.options,promote:[path]});
  assert.equal(result.ok,true,result.error);
  assert.deepEqual(f.calls,["code"]);
});

test("HEAD drift in the last worker lookup aborts the batch or revokes the ready slot",async t=>{
  for (const starting of [false,true]) {
    const f=fixture(t,starting ? ["code"] : ["code","other"]);
    const readWorker=f.options.readAdmissionWorker, git=f.options.admissionGit;
    let changed=false, parents=0;
    f.options.readAdmissionWorker=args=>{
      const reply=readWorker(args);
      if (args.include.includes("result") && ++parents===2) changed=true;
      return reply;
    };
    f.options.admissionGit=(cwd,args)=>changed && args[0]==="rev-parse"
      ? {status:0,stdout:"c".repeat(40)} : git(cwd,args);
    const result=await f.cold();
    assert.equal(parents,2);
    assert.deepEqual(f.calls,[]);
    if (starting) {
      const row=read(f.file).tasks[1];
      assert.equal(row.status,"deferred");
      assert.equal(row.admission_error,"admission_stale_head");
      assert.equal(row.admission_history[0].approval_sha256,sha256(f.paths[0]));
      assert.equal(row.started_at,undefined);
    } else {
      assert.equal(result.error,"admission_stale_head");
      assert.deepEqual(read(f.file),f.queue);
    }
  }
});

test("cold promotion patches only the registered row and replays only the complete receipt",async t=>{
  const f=fixture(t,["first","second"]);
  const result=await f.cold();
  assert.equal(result.ok,true,result.error);
  assert.deepEqual(f.calls,["first","second"]);
  const {tasks}=read(f.file);
  assert.deepEqual(tasks.map(row=>row.id),["base","first","second"]);
  assert.equal(tasks[0].status,"landed");
  const row=tasks[1];
  assert.equal(row.status,"done");
  assert.equal(row.custom,17);
  assert.equal(row.lane,"lane-first");
  assert.deepEqual(row.read_paths,["prior.txt","shared.txt"]);
  assert.deepEqual(row.depends_on,["base"]);
  assert.equal(row.admission.previous.phase,"Ждёт решения");
  assert.equal(row.admission.previous.reason,"registered");
  assert.equal(row.admission.approval_sha256,sha256(f.paths[0]));
  assert.equal(row.admission.batch_sha256,tasks[2].admission.batch_sha256);
  const original=readFileSync(f.file);
  assert.equal((await f.cold()).ok,true);
  f.paths.pop();
  assert.match((await f.cold()).error,/partial_replay/);
  assert.deepEqual(readFileSync(f.file),original);
  assert.equal(f.calls.length,2);
});

function slowNeighbor(f, overrides={}) {
  const brief=join(f.cwd,"neighbor.json");
  write(brief,{cwd:f.cwd,title:"neighbor",owned_paths:["neighbor.txt"],acceptance:{commands:["verify"]}});
  f.queue.tasks.splice(1,0,{id:"neighbor",brief,status:"pending",runner:"codex",...overrides});
  write(f.file,f.queue);
  const started=Promise.withResolvers(), release=Promise.withResolvers();
  const execute=f.options.executeTask;
  f.options.executeTask=async (path,options)=>{
    if (path!==brief) return execute(path,options);
    options.onPhase("coding",{worker_id:"worker-neighbor"});
    started.resolve();
    await release.promise;
    options.onPhase("reviewing");
    return {ok:true,workerId:"worker-neighbor",reviewFile:"neighbor-proof"};
  };
  return {started:started.promise,finish:release.resolve};
}

test("live inbox: a signal is not landing proof; concurrent submits never duplicate the worker or lose a neighbor",async t=>{
  const f=fixture(t);
  let proof=false;
  f.options.lookupLanding=id=>proof && id===f.receipt.id ? f.receipt : null;
  const neighbor=slowNeighbor(f);
  await assert.rejects(submitPromote(f.file,f.paths),/dispatcher_missing/);
  const run=runQueue(f.file,f.options);
  await neighbor.started;
  try {
    assert.equal((await f.cold()).error,"dispatcher_lock_exists");
    const submit=()=>submitPromote(f.file,f.paths);
    await assert.rejects(submit(),/dependency_not_landed/);
    assert.equal(notifyLanding("worker-base",f.cwd),1);
    await assert.rejects(submit(),/dependency_not_landed/);
    assert.deepEqual(f.calls,[]);
    proof=true;
    assert.deepEqual(await Promise.all([submit(),submit()]),[["code"],["code"]]);
    assert.deepEqual(await submit(),["code"]);
    assert.deepEqual(f.calls,["code"]);
    const append=join(f.cwd,"append.json");
    const task={id:"code",brief:read(f.paths[0]).brief,status:"pending",depends_on:[],runner:"codex"};
    write(append,task);
    await assert.rejects(submitRefill(f.file,[append]),/invalid_refill/);
    write(append,{...task,id:"new",admission:{}});
    await assert.rejects(submitRefill(f.file,[append]),/invalid_refill/);
    const brief=join(f.cwd,"new.json");
    write(brief,{...read(task.brief),title:"new",owned_paths:["new.txt"],depends_on:[]});
    write(append,{...task,id:"new",brief});
    assert.deepEqual(await submitRefill(f.file,[append]),["new"]);
  } finally { neighbor.finish(); await run; }
  assert.deepEqual(f.calls,["code","new"]);
  const tasks=read(f.file).tasks;
  assert.deepEqual(tasks.map(row=>row.id),["base","neighbor","code","new"]);
  assert.equal(tasks[1].result.reviewFile,"neighbor-proof");
});

test("pending survives restart and lost ACK; running or ambiguous worker state is never issued again",async t=>{
  const f=fixture(t);
  f.queue.maxAwaitingLead=1;
  f.queue.tasks.push({id:"busy",status:"done",worker_id:"busy",runner:"codex",cwd:f.cwd,owned_paths:["other"]});
  write(f.file,f.queue);
  assert.equal((await f.cold()).error,"lead_acceptance_required");
  assert.equal(read(f.file).tasks[1].status,"pending");
  assert.equal((await f.cold()).error,"lead_acceptance_required");
  assert.deepEqual(f.calls,[]);
  const pending=read(f.file);
  const lookupLanding=id=>id==="busy" ? {...f.receipt,id} : null;
  assert.equal((await runQueue(f.file,{...f.options,lookupLanding})).ok,true);
  for (const status of ["running","pending"]) {
    Object.assign(pending.tasks[1],{status,worker_id:"unknown"});
    write(f.file,pending);
    assert.equal((await runQueue(f.file,f.options)).error,"reconciliation_required");
  }
  assert.deepEqual(f.calls,["code"]);
});

test("slot wait revalidates HEAD before external execution; explicit re-admission preserves history",async t=>{
  const f=fixture(t);
  f.queue.provider_limits.codex=1;
  const neighbor=slowNeighbor(f);
  const git=f.options.admissionGit;
  let stale=false;
  f.options.admissionGit=(cwd,args)=>stale ? {status:0,stdout:"c".repeat(40)} : git(cwd,args);
  const run=runQueue(f.file,f.options);
  await neighbor.started;
  try {
    assert.deepEqual(await submitPromote(f.file,f.paths),["code"]);
    assert.equal(read(f.file).tasks[2].status,"pending");
    stale=true;
  } finally { neighbor.finish(); await run; }
  const row=read(f.file).tasks[2];
  assert.equal(row.status,"deferred");
  assert.equal(row.admission_error,"admission_stale_head");
  assert.equal(row.admission_history.length,1);
  assert.deepEqual(f.calls,[]);
  stale=false;
  assert.equal((await f.cold()).ok,true);
  assert.equal(read(f.file).tasks[2].admission_history.length,1);
  assert.deepEqual(f.calls,["code"]);
});

test("active lane and reads serialize, and unlanded writes still exclude a ready task",async t=>{
  for (const lane of [true,false]) {
    const f=fixture(t);
    if (!lane) f.queue.tasks[1].owned_paths=["code.txt"];
    const neighbor=slowNeighbor(f,lane ? {lane:"lane-code"} : {read_paths:["code.txt"]});
    const run=runQueue(f.file,f.options);
    await neighbor.started;
    try {
      await submitPromote(f.file,f.paths);
      assert.deepEqual(f.calls,[]);
    } finally { neighbor.finish(); await run; }
    assert.deepEqual(f.calls,lane ? ["code"] : []);
    if (!lane) {
      writeFileSync(f.context,"changed");
      await runQueue(f.file,f.options);
      assert.equal(read(f.file).tasks[2].admission_error,"context_changed");
    }
  }
});

test("invalid registration, scope, probe, or parent aborts the whole batch before publication",async t=>{
  const cases=[
    ["protected", f=>f.queue.tasks[1].phase=" u320: reserved",/excluded/],
    ["non-code", f=>f.queue.tasks[1].phase=" СВЕРКА updates · без выдачи кода: check",/excluded/],
    ["hold", f=>f.queue.tasks[1].hold=true,/excluded/],
    ["metadata", f=>f.queue.tasks[1].allow_dispatch=false,/excluded/],
    ["nested worker", f=>f.queue.tasks[1].prior={workerId:"old"},/excluded/],
    ["history", f=>f.queue.tasks[1].history=[{attempt:1}],/excluded/],
    ["phase absent", f=>delete f.queue.tasks[1].phase,/excluded/],
    ["mixed", f=>f.queue.tasks[0].runner="devin",/requires_active/],
    ["strict", f=>f.queue.strict_wave=true,/requires_active/],
    ["auto-land", f=>f.options.land=true,/requires_active/],
    ["project", f=>f.queue.tasks[0].cwd=join(f.cwd,"other"),/registration/],
    ["removed dependency", f=>f.queue.tasks[1].depends_on=[],/registration/],
    ["cycle", f=>f.queue.tasks[0].depends_on=["code"],/cycle/],
    ["worker ID", f=>f.changePlan(plan=>plan.depends_on=["base"]),/brief_dependencies/],
    ["brief substitution", f=>write(read(f.paths[0]).brief,{}),/brief_changed/],
    ["bad second", f=>write(f.paths[1],{approved:false}),/invalid_approval/],
    ["commands", f=>f.changePlan(plan=>plan.acceptance.commands.reverse()),/commands_mismatch/],
    ["task", f=>f.changePlan(plan=>plan.task="no checks"),/commands_mismatch/],
    ["goal", f=>f.changePlan(plan=>plan.goal={}),/scope_mismatch/],
    ["followup", f=>f.changePlan(plan=>plan.followup_of="old"),/scope_mismatch/],
    ["sandbox", f=>f.changePlan(plan=>plan.sandbox.network_access=true),/scope_mismatch/],
    ["context hash", f=>f.changePlan(plan=>plan.context.files[0].sha256="0".repeat(64)),/context_mismatch/],
    ["probe identity", f=>f.probe.status.id="other",/identity/],
    ["foreign probe", f=>f.probe.status.project_root="other",/preflight_mismatch/],
    ["probe run", f=>f.probe.preflight.probes[0].executed=false,/not_passed/],
    ["probe failure", f=>f.probe.preflight.failed_commands.push({}),/not_passed/],
    ["contract hash", f=>f.probe.preflight.contract_hash="0".repeat(64),/contract_mismatch/],
    ["forged contract", f=>{
      const probe=f.probe.preflight;
      probe.contract.allowed_commands=["different"];
      probe.contract_hash=runtimeContractHash(probe.contract);
    },/contract_mismatch/],
    ["wrong run", f=>f.evidence.status.run_count=3,/dependency_unverified/],
    ["stale", f=>f.evidence.result.acceptance.stale=true,/dependency_unverified/],
    ["foreign landing", f=>f.evidence.status.project_root="other",/dependency_unverified/],
    ["partial landing", f=>delete f.evidence.result.landed.at,/dependency_unverified/],
    ["wrong SHA", f=>f.evidence.result.landed.head=head,/dependency_unverified/],
    ["missing check", f=>f.evidence.result.acceptance.checks=[],/dependency_unverified/],
    ["changed parent commands", f=>f.queue.tasks[0].acceptance.commands=["different"],/dependency_unverified/],
    ["not ancestor", f=>f.options.admissionGit=(_,args)=>args[0]==="rev-parse" ?
      {status:0,stdout:head} : {status:1},/not_ancestor/],
    ["proof unavailable", f=>f.options.readAdmissionWorker=()=>{ throw Error("private output"); },/^preflight_unavailable$/]
  ];
  for (const [name,mutate,expected] of cases) {
    const f=fixture(t,["code","next"]);
    mutate(f);
    write(f.file,f.queue);
    const result=await f.cold();
    assert.match(result.error,expected,name+": "+result.error);
    assert.deepEqual(read(f.file),f.queue,name);
    assert.deepEqual(f.calls,[],name);
  }
});

test("fixed approval paths reject redirects, duplicates and ambiguous IDs",async t=>{
  const f=fixture(t);
  const path=f.paths[0];
  for (const wrong of [join(f.cwd,"code.json"),"code.json",join(f.file+".approvals","bad..id.json")]) {
    f.paths[0]=wrong;
    assert.equal((await f.cold()).error,"unsafe_approval_path");
  }
  f.paths.splice(0,1,path,path);
  assert.equal((await f.cold()).error,"duplicate_promote_id");
  f.paths.pop();
  fs.renameSync(f.file+".approvals",join(f.cwd,"redirect"));
  fs.symlinkSync(join(f.cwd,"redirect"),f.file+".approvals","junction");
  assert.equal((await f.cold()).error,"unsafe_approval_path");
  assert.deepEqual(f.calls,[]);
});

test("owner rechecks lock, approvals, context and queue just before rename",async t=>{
  for (const change of ["lock","approval","queue","context"]) {
    const f=fixture(t,["code","next"]);
    const readWorker=f.options.readAdmissionWorker;
    f.options.readAdmissionWorker=args=>{
      if (args.task_id==="probe-next") {
        if (change==="lock") write(f.file+".dispatcher.lock",{token:randomUUID()});
        if (change==="approval") write(f.paths[0],{});
        if (change==="context") writeFileSync(f.context,"other");
        if (change==="queue") write(f.file,{...f.queue,external:true});
      }
      return readWorker(args);
    };
    const result=await f.cold();
    assert.match(result.error,/token_changed|approval_changed|queue_changed|context_changed/);
    assert.deepEqual(read(f.file).tasks,f.queue.tasks);
    if (change==="queue") assert.equal(read(f.file).external,true);
    assert.deepEqual(f.calls,[]);
  }
});

test("rename failure leaves both live and durable rows deferred; retry commits once",async t=>{
  const f=fixture(t);
  const neighbor=slowNeighbor(f);
  const run=runQueue(f.file,f.options);
  await neighbor.started;
  const rename=fs.renameSync;
  const mock=t.mock.method(fs,"renameSync",(from,to)=>{
    if (to===f.file) throw Error("private storage error");
    return rename(from,to);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(submitPromote(f.file,f.paths),/admission_io_failed_check_queue/);
    assert.deepEqual(f.calls,[]);
    assert.equal(read(f.file).tasks[2].status,"deferred");
    mock.mock.restore();
    syncBuiltinESMExports();
    assert.deepEqual(await submitPromote(f.file,f.paths),["code"]);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
    neighbor.finish();
    await run;
  }
  assert.deepEqual(f.calls,["code"]);
});

import {batchHash,verifyParentReceipt} from "../deferred-admission.mjs";
test("control land of an exact same-worker retry needs the original exact probe, return and complete history",t=>{
  const f=fixture(t),a=read(f.paths[0]),worker="coder",entry={id:a.id,sha256:sha256(f.paths[0])};
  const receipt={approval_sha256:entry.sha256,brief_sha256:a.brief_sha256,preflight_id:a.preflight_id,
    base_ref:head,previous:{status:"deferred"},batch_sha256:batchHash({kind:"promote",entries:[entry]})};
  const prior={id:a.id,status:"blocked",worker_id:worker,base_commit:head,run:1,
    result:{workerId:worker,run:1,acceptance:{passed:false,checks:[{command:"verify code",exit_code:2}]}}};
  const row={...f.queue.tasks[1],cwd:a.cwd,brief:a.brief,owned_paths:a.owned_paths,
    status:"blocked",worker_id:worker,base_commit:head,run:2,history:[prior],result:{workerId:worker,run:2},admission:receipt};
  const sql={id:worker,run_count:2,preflight_source_id:a.preflight_id,base_commit:head};
  const events=[{id:1,task_id:worker,run_id:"run-coder-1",actor:"supervisor",event_type:"supervisor.acceptance",
    payload:JSON.stringify({status:"failed",run:1,...prior.result.acceptance})},
    {id:2,task_id:worker,run_id:"run-coder-1",actor:"lead",event_type:"lead.rework"}];
  const land={id:3,task_id:worker,run_id:"run-coder-2",actor:"supervisor",event_type:"supervisor.landed"};
  const verify=(candidate=row,data=sql,history=events)=>verifyParentReceipt(f.file,f.queue,candidate,data,
    a.acceptance.commands,{...f.options,events:history},land);
  verify();
  for(const patch of [{base_commit:landed},{preflight_source_id:"other"},{run_count:3},{id:"other"}])
    assert.throws(()=>verify(row,{...sql,...patch}));
  for(const patch of [{history:[]},{admission:{...receipt,batch_sha256:"0".repeat(64)}},
    {history:[{...prior,worker_id:"other"}]}])assert.throws(()=>verify({...row,...patch}));
  assert.throws(()=>verify(row,sql,events.slice(0,1)));
  f.probe.preflight.status="failed";
  assert.throws(()=>verify(),/preflight_not_passed/);
});
