import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { commandInputs,launchSnapshot } from "../deferred-admission.mjs";
import { automationFor,configureAutomation,deriveContract,selectProbes } from "../queue-automation.mjs";

const cargo="cargo tree --offline --manifest-path Cargo.toml --depth 0";

test("separate pinned npm installations run together; same slot and original links still serialize",async t=>{
  const {npmWorkspace,placementPolicy}=await import("../queue-isolation.mjs");
  const {digest}=await import("../queue-wake.mjs");
  const {cwd}=scope(t);
  const auth={file:join(cwd,"_as","queues","test.json")},base=join(cwd,"_rtest","test.json.npm-pool");
  mkdirSync(join(cwd,"_as","queues"),{recursive:true});
  writeFileSync(join(cwd,"_as","allow-overlap"),"");
  const ui=join(cwd,"frontend"),nm="frontend/node_modules";
  mkdirSync(join(ui,"node_modules"),{recursive:true});
  const pins=["package.json","package-lock.json","node_modules/.package-lock.json"].map(p=>{
    writeFileSync(join(ui,p),p);
    return digest(p);
  });
  for(const slot of ["0","1"]){
    mkdirSync(join(base,slot,"node_modules"),{recursive:true});
    writeFileSync(join(base,slot,"node_modules",".package-lock.json"),"node_modules/.package-lock.json");
  }
  const tasks={},plan={cwd,session:{id:"p"},owned_paths:["index.ts"],sandbox:{mode:"workspace-write",network_access:false},
    workspace:{kind:"git_worktree",setup:{links:[{path:nm,source:nm}]}}};
  const bytes=JSON.stringify(plan),hash=digest(bytes);
  const rows=["A","B","C","D","E"].map((id,i)=>{
    const brief=join(cwd,id+".json");
    writeFileSync(brief,bytes);
    if(i<3)tasks[id]={slot:i%2,brief:hash};
    return {id,brief,status:"deferred",cwd,owned_paths:plan.owned_paths};
  });
  const [a,b,c,d,e]=rows;
  const path=join(base,"allocation.json");
  writeFileSync(path,JSON.stringify({version:1,queue:auth.file,cwd,pins,tree:digest("tree"),width:2,tasks}));
  assert.equal(npmWorkspace(auth.file,a,plan,hash),plan);
  writeFileSync(auth.file+".npm-pool.sha256",digest(readFileSync(path)));
  const policy=placementPolicy(auth,{mode:"auto",root:()=>({session_id:"p"})});
  policy.update({tasks:rows},new Map());
  assert.equal(policy.conflicts(a,b),false);
  assert.equal(policy.conflicts(a,c),true);
  assert.equal(policy.conflicts(d,e),true);
  assert.equal(policy.conflicts(a,d),false);
  assert.equal(npmWorkspace(auth.file,a,plan,hash).workspace.setup.links[0].source,join(base,"0","node_modules"));
  assert.equal(plan.workspace.setup.links[0].source,nm);
  assert.throws(()=>npmWorkspace(auth.file,a,plan,"bad"),/binding_changed/);
  const pinned={...plan,preflight_id:"fixed"};
  assert.equal(npmWorkspace(auth.file,a,pinned,hash),pinned);
  writeFileSync(join(ui,"package-lock.json"),"changed");
  assert.throws(()=>npmWorkspace(auth.file,a,plan,hash),/install_changed/);
  writeFileSync(path,"{}");
  assert.throws(()=>npmWorkspace(auth.file,a,plan,hash),/npm_pool_changed/);
});

test("passed stale host is a checkout reservation, not an implicit landed dependency",async t=>{
  const {reservationParents}=await import("../queue-cross.mjs");
  const {placementPolicy,detachedStale,detachedReservation}=await import("../queue-isolation.mjs");
  const {digest}=await import("../queue-wake.mjs");
  const {cwd}=scope(t);
  const auth={file:join(cwd,"queues","auto.json")};
  writeFileSync(join(cwd,"allow-overlap"),"");
  const policy={mode:"auto",root:()=>({session_id:"proj"})};
  const placement=placementPolicy(auth,policy);
  const make=id=>{
    const brief=join(cwd,id+".json");
    const plan={id,cwd,session:{id:"proj"},context:{files:[]},owned_paths:["shared.rs"],
      workspace:{kind:"git_worktree"},sandbox:{mode:"workspace-write",network_access:false,allowed_commands:[]}};
    writeFileSync(brief,JSON.stringify(plan));
    return {id,cwd,brief,runner:"codex",status:"deferred",read_paths:[],owned_paths:plan.owned_paths,depends_on:[]};
  };
  const a=make("earlier"),b=make("next"),plan=JSON.parse(readFileSync(b.brief));
  const acceptance={run:2,stale:true,status:"passed",passed:true};
  Object.assign(a,{status:"blocked",phase:"blocked",run:2,worker_id:"worker",base_commit:"a".repeat(40),
    admission:{brief_sha256:digest(readFileSync(a.brief))},result:{workerId:"worker",run:2,blocked:true,ok:false,
      error:"acceptance_stale_base",acceptance}});
  const q={tasks:[a,b]},wt=join(cwd,"worker");
  const row={workspace_kind:"git_worktree",worktree_path:wt,project_root:cwd,session_id:"proj",claimed:0,
    claim_count:0,run_count:2,base_commit:a.base_commit,exit_code:0,status:"completed",
    current_run:{attempt:2,run_status:"completed",base_sha:a.base_commit,worktree_path:wt,branch:"worker/worker"},
    acceptance_event_count:1,acceptance_results:JSON.stringify(acceptance)};
  const busy=delta=>{
    placement.update(q,new Map([["worker",{...row,...delta}]]));
    return placement.index(q.tasks.filter(detachedStale)).conflicts(b);
  };
  assert.deepEqual(reservationParents(q,b,plan,{},false),[a]);
  assert.deepEqual(reservationParents(q,b,plan,{},true),[]);
  assert(!busy({}));
  for(const change of [{claimed:1},{run_count:3},{claim_count:1},{acceptance_event_count:0},
    {workspace_kind:"direct"},{status:"running"},{acceptance_results:"{}"},{base_commit:"b".repeat(40)}])assert(busy(change));
  a.resources=b.resources=["device"];
  assert(busy({}));
  b.depends_on=[a.id];
  assert.deepEqual(reservationParents(q,b,plan,{},true),[a]);
  b.depends_on=[];
  acceptance.passed=false;
  assert.deepEqual(reservationParents(q,b,plan,{},true),[a]);
  // Failed and timed-out work retains its own checkout. Same names in
  // another verified worktree are not a shared lock or dependency.
  delete a.resources;delete b.resources;
  Object.assign(row,{id:"worker",worker:"codex",phase:null});
  Object.assign(row.current_run,{task_id:"worker",id:"run-worker-2",finished_at:"done"});
  const collision=delta=>{
    placement.update(q,new Map([["worker",{...row,...delta}]]));
    return placement.index([b]).conflicts(a);
  };
  a.status="failed";a.result.error="no_delivery";
  assert(!collision({}));
  for(const delta of [{claimed:1},{claim_count:1},{worker:"qwen"},{run_count:3},{cancel_requested_at:"held"},
    {acceptance_event_count:0},{landed_head:"x"},{current_run:null},{workspace_kind:"direct"}])assert(collision(delta));
  a.result.error="acceptance_failed";
  assert(collision({}));
  assert(!collision({acceptance_results:JSON.stringify({status:"failed",passed:false,run:2})}));
  a.result.error="worker_timed_out";
  Object.assign(row,{status:"timed_out",attention_reason:"run_time_limit",acceptance_event_count:0,
    acceptance_results:null,current_run:{...row.current_run,run_status:"timed_out"}});
  assert(!collision({}));
  assert(collision({current_run:{...row.current_run,finished_at:null}}));
  a.resources=b.resources=["accelerator"];
  assert(collision({}));
  delete a.resources; delete b.resources;
  for(const scenario of ["worker_timed_out","worker_failed","acceptance_failed","no_work","stale_no_work","red_no_work","two_stall","red_two_stall"]){
    const red=scenario.startsWith("red_");
    const error=scenario.replace(/^(red_|stale_)/,"");
    const empty=error==="no_work" || error==="two_stall";
    const tested=empty || error==="acceptance_failed";
    const status=tested?"completed":error==="worker_failed"?"failed":"timed_out";
    const checks=red?{run:2,status:"failed",passed:false}:empty?{run:2,status:"passed",passed:true,stale:scenario==="stale_no_work"}:
      tested?{run:2,status:"failed",passed:false,stale:true}:{run:null,status:null,passed:null};
    Object.assign(a,{status:"blocked",error});
    Object.assign(a.result,{error,acceptance:checks});
    Object.assign(row,{status,attention_reason:status==="timed_out"?"run_time_limit":null,
      acceptance_event_count:+tested,acceptance_results:tested?JSON.stringify(checks):null,
      current_run:{...row.current_run,run_status:status}});
    const blocked=delta=>{
      placement.update(q,new Map([["worker",{...row,...delta}]]));
      return placement.index(q.tasks.filter(detachedReservation)).conflicts(b);
    };
    assert.equal(detachedReservation(a),true);
    assert.deepEqual(reservationParents(q,b,plan,{},false),[a]);
    assert.deepEqual(reservationParents(q,b,plan,{},true),[]);
    assert(!blocked({}));
    for(const delta of [{claimed:1},{run_count:3},{workspace_kind:"direct"},{current_run:null},
      {acceptance_event_count:2},{base_commit:"b".repeat(40)}])assert(blocked(delta));
    for(const edge of ["depends_on","integration_depends_on"]){
      b[edge]=[a.id];assert.deepEqual(reservationParents(q,b,plan,{},true),[a]);b[edge]=[];
    }
    a.lane=b.lane="writer";
    assert(blocked({}));
    delete a.lane;delete b.lane;
    for(const bad of [{run:3},{worker_id:"other"},{issuance_unknown:true},{execution_checkpoint:{}},
      {error:"hold"},{result:{...a.result,acceptance:empty?{...checks,run:3}:{status:"passed",run:2,passed:true}}}])
      assert.equal(detachedReservation({...a,...bad}),false);
    if(empty){
      for(const change of [{passed:!checks.passed},{status:red?"passed":"failed"},{stale:"unknown"}])
        assert(!detachedReservation({...a,result:{...a.result,acceptance:{...checks,...change}}}));
      for(const delta of [{exit_code:1},{acceptance_results:null},{acceptance_results:JSON.stringify({...checks,passed:!checks.passed})},
          {acceptance_results:JSON.stringify({...checks,status:red?"passed":"failed",passed:red})}])
        assert(blocked(delta));
    }
  }
});

for(const kind of ["queue-prepare/1","rolling-journal-read/1"])test("a staged circular import handles each "+kind+" job exactly once",async t=>{
  const {Worker}=await import("node:worker_threads");
  const entry=new URL("../queue-owner.mjs",import.meta.url).href;
  // Staged delivery imports the immutable owner as well as the entry.
  const code=[
    'import {parentPort} from "node:worker_threads";',
    'import {fileURLToPath} from "node:url";',
    'const entry='+JSON.stringify(entry)+';',
    'process.argv[1]=fileURLToPath(entry);',
    'await import(entry+"?immutable");',
    'await import(entry);',
    'parentPort.on("message", m=>parentPort.postMessage({end:m.id}));'
  ].join("\n");
  const worker=new Worker(new URL("data:text/javascript,"+encodeURIComponent(code)),{workerData:{kind}});
  t.after(()=>worker.terminate());
  const ids=[];
  await new Promise((ok,fail)=>{
    worker.on("error",fail);
    worker.on("message",m=>{if(m.end==="c")ok();else if(m.id)ids.push(m.id);});
    for(const id of ["a","b","c"])worker.postMessage({file:join(tmpdir(),"absent-queue-duplicate-test.json"),id,key:id});
  });
  assert.deepEqual(ids,["a","b","c"]);
});
const locked=cargo.replace(" tree "," tree --locked ");
const npm="npm.cmd --prefix ui update --offline --package-lock-only --ignore-scripts --no-audit --no-fund @app/cli";
function scope(t) {
  const cwd=realpathSync.native(mkdtempSync(join(tmpdir(),"auto-scope-")));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  mkdirSync(join(cwd,"ui"));
  const plan={cwd,owned_paths:["Cargo.lock","ui/package-lock.json"],
    sandbox:{allowed_commands:[cargo,locked,npm,"node --version","cmd /c whoami","git diff --check"]}};
  const doc={refresh:{probe_commands:selectProbes(plan)}};
  return {cwd,plan,doc,parse:c=>commandInputs(c,plan,doc)};
}
test("only the locked read is probed; an offline worker tree refresh requires its output lock",t=>{
  const {cwd,doc,plan,parse}=scope(t);
  assert.deepEqual(doc.refresh.probe_commands,["node --version",locked]);
  assert.deepEqual(parse(cargo).paths,[join(cwd,"Cargo.toml"),join(cwd,"Cargo.lock")]);
  assert.throws(()=>parse(cargo+" --target all"));
  assert.throws(()=>parse(cargo.replace("--offline","")));
  doc.refresh.probe_commands.push(cargo);
  assert.throws(()=>parse(cargo),/probe_commands_not_allowed/);
  doc.refresh.probe_commands=[locked];
  plan.owned_paths=[];
  assert.throws(()=>parse(cargo),/unowned_cargo_lock/);
  doc.refresh.probe_commands=[];
  assert.throws(()=>parse(cargo),/unresolved_command_input/);
});

test("only opted-in distinct Git copies can overlap; unknown, direct and shared writers stay exclusive",async t=>{
  const {placementPolicy}=await import("../queue-isolation.mjs");
  const {digest}=await import("../queue-wake.mjs");
  const {selectReadyQueueTasks}=await import("../../src/app/studio-wave.js");
  const {cwd}=scope(t);
  const auth={file:join(cwd,"queues","auto.json")};
  const policy={root:()=>({session_id:"proj"})};
  assert(!placementPolicy(auth,policy));
  writeFileSync(join(cwd,"allow-overlap"),"");
  const placement=placementPolicy(auth,policy);
  const tasks=Array.from({length:10},(_,i)=>{
    const id="q"+i,brief=join(cwd,id+".json");
    const row={id,cwd,brief,runner:"codex",owned_paths:["common.cpp"],status:"pending",depends_on:[]};
    writeFileSync(brief,JSON.stringify({id,cwd,session:{id:"proj"},owned_paths:row.owned_paths,workspace:{kind:"git_worktree"},
      sandbox:{mode:"workspace-write",network_access:false,allowed_commands:[]}}));
    return row;
  });
  placement.update({tasks},new Map());
  assert.equal(selectReadyQueueTasks(tasks,[],{codex:8}).length,1);
  assert.equal(selectReadyQueueTasks(tasks,[],{codex:8},undefined,placement.index).length,8);
  const [a,b]=tasks;
  a.worker_id="worker";a.status="running";
  const read=()=>JSON.parse(readFileSync(a.brief));
  const set=overrides=>{
    const worktree_path=join(cwd,"wt");
    const row={id:"worker",workspace_kind:"git_worktree",project_root:cwd,session_id:"proj",worktree_path,
      current_run:{worktree_path,branch:"worker/worker"},...overrides};
    placement.update({tasks},new Map([[row.id,row]]));
    return placement.conflicts(a,b);
  };
  assert(set({}));
  a.admission={brief_sha256:digest(readFileSync(a.brief))};
  assert(!set({}));
  assert(set({claimed:true}));
  assert(set({workspace_kind:"direct"}));
  assert(set({current_run:{branch:"worker/other"}}));
  assert(set({worktree_path:cwd}));
  assert(set({session_id:"other"}));
  a.resources=b.resources=["gpu"];
  assert(set({}));
  delete a.resources;delete b.resources;
  a.lane=b.lane="exclusive";
  assert(set({}));
  delete a.lane;delete b.lane;
  const updateBoth=sandbox=>{
    for(const task of [a,b]){
      const plan=JSON.parse(readFileSync(task.brief));
      writeFileSync(task.brief,JSON.stringify({...plan,sandbox:{...plan.sandbox,...sandbox}}));
    }
    a.admission.brief_sha256=digest(readFileSync(a.brief));
  };
  const root=join(cwd,"build").replaceAll("\\","/");
  updateBoth({writable_roots:[root]});
  assert(set({}));
  updateBoth({allowed_commands:["cargo test --offline --target-dir "+root]});
  assert(!set({}));
  updateBoth({allowed_commands:["cargo test --offline --target-dir "+root,"other "+root]});
  assert(set({}));
  assert.equal(read().workspace.kind,"git_worktree");
});

test("nested audit and preparation clients share physical readers without sharing replies",async ()=>{
  const {Worker}=await import("node:worker_threads");
  const {pathToFileURL}=await import("node:url");
  const root=pathToFileURL(join(tmpdir(),"nonexistent-readers")+"/");
  const channel=new URL("../queue-read-channel.mjs",import.meta.url).href;
  const {MessageChannel}=await import("node:worker_threads");
  const {port1,port2}=new MessageChannel();
  const worker=new Worker(`
    const {workerData,parentPort}=require("node:worker_threads");
    (async()=>{
      const {workerReader}=await import(workerData.url);
      const c=workerReader(new URL(workerData.root));
      const one=c.request("worker-a",0),two=c.request("worker-b",3,"preflight");
      const slow=c.request("stale",0);
      const original=Atomics.wait;
      Atomics.wait=()=>"timed-out";
      try {require("node:assert/strict").throws(slow,/reader_unavailable/);}
      finally {Atomics.wait=original;}
      const fresh=c.request("fresh",0);
      parentPort.postMessage([two(),one(),fresh()]);
      c.close();
    })().catch(e=>{throw e;});
  `,{eval:true,workerData:{readPorts:[port2],root:root.href,url:channel},transferList:[port2]});
  const result=new Promise((resolve,reject)=>{worker.on("message",resolve);worker.on("error",reject);});
  port1.on("message",({args,reply,flag})=>{
    reply.postMessage({text:args.task_id+"-"+args.include[1]});
    reply.close();
    Atomics.store(flag,0,1);
    Atomics.notify(flag,0);
  });
  try {assert.deepEqual(await result,["worker-b-preflight","worker-a-result","fresh-result"]);}
  finally {port1.close();await worker.terminate();}
});
test("npm input extraction is literal, scoped and cannot turn install or build into probes",t=>{
  const {cwd,doc,plan,parse}=scope(t);
  for(const cmd of [npm,"npm --prefix ui ci --offline --no-audit --no-fund","npm --prefix ui ls @app/cli",
    "npm.cmd --prefix ui run build","npm --prefix ui run tool -- --version"]){
    assert.deepEqual(parse(cmd).paths,[join(cwd,"ui","package.json"),join(cwd,"ui","package-lock.json")]);
    doc.refresh.probe_commands.push(cmd);
    assert.throws(()=>parse(cmd),/probe_commands_not_allowed/);
  }
  for(const invalid of [npm.replace("ui","../ui"),npm+" --global",npm.replace("--ignore-scripts","--force"),
    npm.replace("@app/cli","../cli"),"npm --prefix ui run build -- --config path","npm --prefix ui ci"]){
    assert.throws(()=>parse(invalid));
  }
  doc.refresh.probe_commands=[];
  plan.owned_paths=[];
  assert.throws(()=>parse(npm),/unowned_npm_lock/);
});
test("automatic policy is bound to the registered project, epoch and owner bytes; it cannot expand restricted scope",t=>{
  const {cwd}=scope(t);
  const auth={file:join(cwd,"queue.json"),versionHash:"a".repeat(64),bindings:[
    {cwd,session_id:"primary",policy_revision:0},
    {cwd:join(cwd,"ui"),session_id:"restricted",policy_revision:0,task_ids:["second"]}],
    restricted:new Map([["second",{}]])};
  const git=()=>({status:0,stdout:"main\n"});
  assert.equal(automationFor(auth),null);
  configureAutomation(auth,"prepare",{},git);
  const p=automationFor(auth);
  assert.equal(p.root({id:"first",cwd}).branch,"main");
  assert(!p.root({id:"second",cwd}));
  assert(!p.root({id:"third",cwd:join(cwd,"ui")}));
  assert(!p.root({id:"fourth",cwd,manual_check:true}));
  assert.throws(()=>automationFor({...auth,versionHash:"b".repeat(64)}));
  configureAutomation(auth,"off",{},git);
  assert.throws(p.check);
  assert.equal(automationFor(auth),null);
  writeFileSync(auth.file+".automation","{}");
  assert.throws(()=>automationFor(auth));
});

test("a package depth read has an exact locked graph and an owned lock, including the implicit root",t=>{
  const {cwd,plan,doc,parse}=scope(t);
  const root="cargo tree --offline -p app --depth 1";
  const sub=root.replace("-p app","--manifest-path ui/Cargo.toml -p app");
  const twin=cmd=>cmd.replace("tree ","tree --locked ");
  plan.sandbox.allowed_commands=[root,sub,twin(root).replace("depth 1","depth 0"),twin(sub)];
  doc.refresh.probe_commands=selectProbes(plan);
  assert.deepEqual(doc.refresh.probe_commands,plan.sandbox.allowed_commands.slice(2));
  assert.deepEqual(parse(root).paths,[join(cwd,"Cargo.toml"),join(cwd,"Cargo.lock")]);
  assert.throws(()=>parse(sub),/unowned_cargo_lock/);
  plan.owned_paths.push("ui/Cargo.lock");
  assert.equal(parse(sub).paths[1],join(cwd,"ui","Cargo.lock"));
  for(const other of [root.replace("app","lib"),root.replace("depth 1","depth 2"),root+" --target all"])
    assert.throws(()=>parse(other));
  plan.owned_paths=[];
  assert.throws(()=>parse(root),/unowned_cargo_lock/);
});

test("only a generated checkout stamp can advance; goal, literal pins and the input stay immutable",()=>{
  const base="a".repeat(40),head="b".repeat(40);
  const original={workspace:{base_ref:base},task:"База "+base+".\r\nBuild",sandbox:{},context:{}};
  assert.equal(launchSnapshot(original,head,true).task,"База "+head+".\r\nBuild");
  assert.equal(original.workspace.base_ref,base);
  assert.throws(()=>launchSnapshot(original,head),/brief_pinned_base/);
  for(const change of [{task:"Use "+base},{task:original.task+" "+base},{goal:{owner:base}},
    {task:"База "+base+". Do not change"},{context:{contracts:[base.toUpperCase()]}}])
    assert.throws(()=>launchSnapshot({...original,...change},head,true),/brief_pinned_base/);
});

test("a newer registered checkout earns a new probe, never the old result or broader permissions",t=>{
  const {cwd}=scope(t);
  const auth={file:join(cwd,"queue.json"),restricted:new Map()};
  const plan={cwd,runner:"codex",model:"m",workspace:{base_ref:"a".repeat(40)},context:{files:[]},
    sandbox:{allowed_commands:["node --version"]},owned_paths:["output.txt"],acceptance:{commands:["node --version"]}};
  const task={id:"feature",status:"deferred",brief:join(cwd,"brief.json"),depends_on:[],cwd,
    registration_digest:"c".repeat(64)};
  const seed={plan,inputs:[],brief_sha256:"a".repeat(64)};
  const event={type:"QA_READY",key:"b".repeat(64),brief_sha256:seed.brief_sha256,id:task.id};
  const old=deriveContract(auth,task,seed,event);
  const updated={...plan,workspace:{base_ref:"b".repeat(40)},acceptance:{...plan.acceptance,timeout_ms:180000}};
  const fresh={...seed,plan:updated,brief_sha256:"d".repeat(64)};
  const current={...event,key:"f".repeat(64),brief_sha256:fresh.brief_sha256};
  const probe=(_,args)=>({status:0,stdout:args[0]==="rev-parse"?"c".repeat(40):""});
  const build=(before={},change={},run=probe)=>deriveContract(auth,task,
    {...fresh,plan:{...updated,...change}},current,null,{...old,...before},true,run);
  const next=build();
  assert.equal(next.qa_key,current.key);
  assert.equal(next.brief_sha256,fresh.brief_sha256);
  assert.equal(next.acceptance.timeout_ms,180000);
  assert.deepEqual(next.refresh.probe_commands,["node --version"]);
  assert.equal(next.refresh.current_inputs,true);
  assert.equal(old.acceptance.timeout_ms,undefined);
  for(const change of [{approved:false},{delivery_hold:true},{model:"other"},{owned_paths:["other"]},
      {depends_on:["other"]},{preflight_id:"old"},{qa_key:current.key},{refresh:undefined}])assert.throws(()=>build(change));
  for(const patch of [{acceptance:{commands:["other"]}},{acceptance:{...updated.acceptance,timeout_ms:1}},
    {sandbox:{allowed_commands:["node --version"],writable_roots:["other"]}},
    {sandbox:{allowed_commands:["not-registered"]}}])assert.throws(()=>build({},patch));
  assert.throws(()=>build({}, {},()=>({status:1})));
  delete task.registration_digest;
  assert.throws(()=>build());
});

test("only a matching, expired unsent preflight can be replaced with a fresh guarded probe",t=>{
  const {cwd}=scope(t);
  const auth={file:join(cwd,"queue.json"),restricted:new Map()};
  const seed={plan:{cwd,runner:"codex",model:"m",workspace:{base_ref:"a".repeat(40)},
    context:{files:[]},preflight_id:"old",sandbox:{allowed_commands:["node --version"]},
    owned_paths:["output.txt"],acceptance:{commands:["node --version"]}},inputs:[],brief_sha256:"a".repeat(64)};
  const task={id:"feature",status:"deferred",brief:join(cwd,"brief.json"),depends_on:[],cwd};
  const event={type:"QA_READY",key:"b".repeat(64),brief_sha256:seed.brief_sha256,id:task.id};
  const old=deriveContract(auth,task,seed,event);
  const git=(_,args)=>({status:0,stdout:args[0]==="rev-parse"?"c".repeat(40):""});
  const refresh=(change={},run=git)=>deriveContract(auth,task,seed,{...event,key:"f".repeat(64)},null,{...old,...change},true,run);
  assert.deepEqual(refresh().refresh.probe_commands,["node --version"]);
  for(const change of [{approved:false},{delivery_hold:true},{model:"other"},{preflight_id:"new"},
    {qa_key:"f".repeat(64)},{owned_paths:["extra"]}])assert.throws(()=>refresh(change));
  assert.throws(()=>refresh({},()=>({status:1})));
  auth.restricted.set("feature",{});
  assert.throws(()=>refresh());
});

test("registered PowerShell scripts bind a read-only local file, never shell text or a probe",t=>{
  const {cwd,plan,parse,doc}=scope(t);
  mkdirSync(join(cwd,"scripts"));
  const file=join(cwd,"scripts","check.ps1");
  writeFileSync(file,"throw 'audit must not run me'");
  const script="pwsh -NoProfile -File scripts/check.ps1";
  const version='pwsh -NoProfile -Command "$PSVersionTable.PSVersion.ToString()"';
  assert.throws(()=>parse(script));
  plan.sandbox.allowed_commands.push(script,version);
  assert.deepEqual(parse(script).paths,[file]);
  assert.deepEqual(parse(version).paths,[]);
  for(const cmd of [version+"; exit",script+" -Command x",script+"; exit",script.replace("scripts/","../"),
    script.replace("check","missing"),script.replace("scripts/","C:/local/")]){
    plan.sandbox.allowed_commands.push(cmd);
    assert.throws(()=>parse(cmd));
  }
  doc.refresh.probe_commands.push(script);
  assert.throws(()=>parse(script),/probe_commands_not_allowed/);
  doc.refresh.probe_commands.pop();
  plan.owned_paths.push("scripts/check.ps1");
  assert.throws(()=>parse(script),/unsafe_script_input/);
  const owned="pwsh -NoProfile -File scripts/test-feature.ps1";
  plan.sandbox.allowed_commands.push(owned);
  plan.owned_paths.push("scripts/test-feature.ps1");
  assert.throws(()=>parse(owned),/unsafe_script_input/);
  plan.acceptance={commands:[owned]};
  assert.deepEqual(parse(owned),{paths:[join(cwd,"scripts","test-feature.ps1")],allowFutureTests:true});
});

test("project tsc requires a registered package mount and an exact project input",t=>{
  const {cwd,plan,parse}=scope(t);
  const cmd="ui/node_modules/.bin/tsc.cmd -p ui/tsconfig.app.json --incremental false";
  plan.sandbox.allowed_commands.push(cmd);
  assert.throws(()=>parse(cmd));
  plan.workspace={setup:{links:[{path:"ui/node_modules",source:join(cwd,"unsafe","node_modules")}]}};
  assert.throws(()=>parse(cmd));
  plan.workspace.setup.links[0].source="ui/node_modules";
  assert.deepEqual(parse(cmd).paths,["tsconfig.app.json","package.json","package-lock.json"].map(p=>join(cwd,"ui",p)));
  for(const x of [cmd.replace("ui/tsconfig","other/tsconfig"),cmd.replace("-p ","-p ../"),cmd+" --outDir elsewhere"]){
    plan.sandbox.allowed_commands.push(x);
    assert.throws(()=>parse(x));
  }
});

test("only the acceptance contract can specify literal libtest skips",t=>{
  const {plan,parse,doc}=scope(t);
  const cmd="cargo test --locked --offline --test pair -- --skip first --skip other::test";
  assert.throws(()=>parse(cmd));
  plan.acceptance={commands:[cmd]};
  assert.deepEqual(parse(cmd).paths,[]);
  for(const x of [cmd+" --skip",cmd+" --skip ../private",cmd+" --skip --nocapture"]){
    plan.acceptance.commands.push(x);
    assert.throws(()=>parse(x));
  }
  doc.refresh.probe_commands.push(cmd);
  assert.throws(()=>parse(cmd));
});
