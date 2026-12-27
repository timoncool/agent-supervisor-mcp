import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { syncBuiltinESMExports } from "node:module";
import { publicationSnapshot, queueOwner } from "../queue-owner.mjs";
import { runDelivery } from "../queue-approval-delivery.mjs";
import { snapshot, git, projectTip, landingBatch } from "../queue-wake.mjs";
import { policy } from "../routing.mjs";
import { buildRuntimeContract, runtimeContractHash } from "../../src/domain/worker-preflight.js";

const read=path=>JSON.parse(fs.readFileSync(path));
const write=(path,value)=>fs.writeFileSync(path,JSON.stringify(value));
const digest=path=>createHash("sha256").update(fs.readFileSync(path)).digest("hex");
const head="a".repeat(40),checkpoint="b".repeat(40),merged="c".repeat(40);
const {model,effort}=policy.roles.standard;

const initial="d".repeat(40),newer="e".repeat(40),tree="f".repeat(40);
const hash=bytes=>createHash("sha256").update(bytes).digest("hex");
const change=path=>Buffer.from(":100644 100644 "+initial+" "+tree+" M\0"+path+"\0");

function fixture(t,independent=true,sql=false) {
  const limit=8;
  const root=fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(),"cross-")));
  const file=join(root,"queue.json");
  const queue={active:true,provider_limits:{codex:limit},maxAwaitingLead:3,tasks:[]};
  const auth={version:1,enabled:true,epoch:randomUUID(),queue:file,bindings:[],
    ...(independent ? {independentFlow:true,primary_session_id:"primary"} : {})};
  const sessions=[],workers=[],events=[],calls=[],probes=new Map(),docs=new Map(),projects=new Map(),reads=[];
  const approval=id=>join(file+".approvals",id+".json");
  fs.mkdirSync(file+".approvals");
  const state=()=>read(file);
  const row=id=>state().tasks.find(task=>task.id===id);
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
  const cwd=project("project","primary");
  const pair=path=>path===source ? external : auth.bindings.find(b=>b.cwd===path);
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
  function issued(id,path) {
    const w={id:"worker-"+id,worker:"codex",project_root:path,session_policy_revision:0,
      session_id:pair(path).session_id,base_commit:projects.get(path).head,followup_of:null,
      attention_reason:null,claim_owner_pid:null,acceptance:["verify "+id]};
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
  const source=project("source","source-session");
  const external=auth.bindings.pop();
  const bind=id=>({...external,id,branch:"main"});
  const dir=file+".integrations";
  fs.mkdirSync(join(dir,"evidence"),{recursive:true});
  const index={version:1,queue:file,entries:[],decisions:[]};
  function evidence(content,ext=".log") {
    const bytes=typeof content==="string" ? content : JSON.stringify(content);
    const key=hash(bytes);
    fs.writeFileSync(join(dir,"evidence",key+ext),bytes);
    return key;
  }
  function register(id,extra={}) {
    Object.assign(docs.get(id),extra);
    write(approval(id),docs.get(id));
  }
  function accepted(id,path=cwd,run=1,base=initial) {
    const task=parent(id,run,path);
    worker(id).base_commit=base;
    if (sql) event(id,2,"supervisor.acceptance",{type:"supervisor.acceptance",run});
    land(id);
    Object.assign(task,{base_commit:base,status:"landed",phase:"landed",landed_head:worker(id).landed_head,
      landed_at:worker(id).landed_at,landed_branch:"main"});
    return task;
  }
  const effects=[];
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
      if (info.answer) {
        const result=info.answer(args);
        if (result!==undefined) return result;
      }
      if (args[0]==="rev-parse" && args[1].startsWith("refs/heads/worker/")) return ok(checkpoint);
      if (args[0]==="rev-parse" && args[1].endsWith("^{tree}")) return ok(tree);
      if (args.includes("--name-only")) return ok(Buffer.from("manual.txt\0"));
      if (args.includes("--raw") && args.includes(initial)) return ok(change("manual.txt"));
      if (args[1]==="log") return ok(merged);
      if (args[0]==="branch") return ok(info.branch);
      if (args[0]==="rev-parse") return ok(args[1]==="HEAD" ? info.head :
        args[1]==="--absolute-git-dir" ? info.dir : project);
      if (args[0]==="merge-base") return ok("");
      if (args[0]==="ls-files" || args[0]==="--literal-pathspecs") return ok("");
      throw Error("unexpected_git");
    },
    cli(tool,args) {
      if (tool==="get_worker") reads.push(args.task_id);
      else effects.push(structuredClone(args));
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
    }
  };
  async function run() {
    write(file,queue);
    write(file+".wake.json",auth);
    write(join(dir,"index.json"),index);
    const controller=new AbortController();
    const stop=setImmediate(()=>controller.abort());
    try {
      const result=await queueOwner(["--queue",file],{...io,signal:controller.signal});
      assert.ok(!result.error || result.error==="auto_stopped",JSON.stringify(result));
      assert.ok(effects.every(plan=>plan.cwd===cwd && plan.depends_on===undefined));
    } finally { clearImmediate(stop); }
  }
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  return {file,cwd,source,bind,projects,auth,queue,sessions,events,workers,worker,event,job,accepted,register,
    dir,index,evidence,io,run,calls,reads,docs,approval,probes,row,state,effects};
}

function manual(f,{stale=false,transfer=false,mutate=()=>{},local=false,blocked=false,run=1,
    repeat=false,suite,archive=false,configure}={}) {
  const cwd=local ? f.cwd : f.source;
  const id="manual";
  const commands=suite ? [...suite.map(item=>item.command),"git diff --check"] :
    transfer ? ["cmake -S . -B out -DCMAKE_BUILD_TYPE=Release",
    "heavy.ps1 cmake --build out --config Release",
    ...Array.from({length:6},(_,i)=>'ctest -C Release -R "^case'+i+'$" --no-tests=error'),"git diff --check"]
    : ["node --test cases.js","git diff --check"];
  const task=f.accepted(id,cwd,run);
  const w=f.worker(id);
  f.events.pop();
  const lead=f.event(id,10,"lead.note");
  const status=stale ? "passed" : "failed";
  const checks=stale ? commands.map(command=>({command,exit_code:0})) :
    [{command:commands[0],exit_code:1,stderr:"C1083"}];
  const original={status,run,stale};
  w.acceptance=commands;
  w.acceptance_results={...original,passed:stale,checks};
  task.acceptance={commands};
  task.result={ok:false,workerId:w.id,run,acceptance:{configured:true,commands,...w.acceptance_results}};
  task.landed_head=w.landed_head=merged;
  if (blocked) {
    task.status=task.phase="blocked";
    task.result.blocked=true;
    task.result.error=stale ? "acceptance_stale_base" : "acceptance_failed";
    delete task.landed_head;
    delete task.landed_branch;
    delete task.landed_at;
  }
  if (archive) {
    task.error="needs_lead_completed_failed";
    task.result={ok:false,workerId:w.id,run:1,acceptance:"failed",blocked:true,error:task.error};
    delete task.run;
    delete task.acceptance;
    delete task.landed_branch;
    delete task.landed_at;
  }
  const land=f.event(id,11,"supervisor.landed",{type:"supervisor.landed",source:"manual_integration",
    target:cwd,head:merged,branch:"main",landed_at:w.landed_at,already_landed:[checkpoint],
    manual_integration:{head:merged,run,base:initial,worker:checkpoint,evidence:"receipt",acceptance:status}});
  const identity={version:1,queue:f.file,id,worker_id:w.id,run,session_id:w.session_id,base_commit:initial,
    checkpoint,matched_head:merged,land_event_id:land.id,lead_event_id:lead.id};
  const entry={id,worker_id:w.id,run};
  const project=f.bind(id);
  if (stale || repeat) Object.assign(entry,{mode:"recheck",checked_head:newer});
  if (transfer) {
    const parents=["1".repeat(40),"2".repeat(40)];
    project.transfer=entry.transfer={source_cwd:cwd,source_branch:"main",source_head:merged,target_cwd:f.cwd,
      target_branch:"main",target_head:head,tree,parents:[...parents]};
    f.projects.get(f.cwd).answer=args=>{
      if (args[0]==="show") return {status:0,stdout:parents.join(" ")};
      if (args[0]==="rev-list") return {status:0,stdout:[head,...parents].join("\n")};
    };
  }
  const integration={cwd:transfer ? f.cwd : cwd,branch:"main",head:transfer ? head : stale || repeat ? newer : merged,tree};
  let source=[integration.cwd,tree,integration.head,w.id,land.id].join(" ")+"\n";
  const records=commands.map((command,index)=>{
    const diff=command==="git diff --check",ctest=command.startsWith("ctest");
    const name=ctest ? "case"+(index-2) : "unit";
    const build=index===0 ? "Configuring done" : "Built target object";
    const log=diff ? "" : suite ? suite[index].log : ctest ? "1/1 Test #1: "+name+" .... Passed 0.1 sec\n100% tests passed"+
      (index%2 ? ", 0 tests failed" : "")+" out of 1\n" :
      transfer ? (index===0 && configure ? configure : build+"\n") :
        "ok 1 - unit\n# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n";
    const artifact_sha256=f.evidence(log);
    source+=command+" exit=0 "+artifact_sha256+"\n";
    const test=!diff && (!transfer || ctest);
    const record={command,index,exit_code:0,artifact_sha256,first_byte:0,end_byte:Buffer.byteLength(log),
      kind:test ? "test" : diff ? "other" : "build",markers:diff ? [] : [test ? name : build],
      tests_passed:test ? 1 : null,tests_failed:test ? 0 : null};
    if (transfer && !diff) record.build={configuration:"Release",toolchain:"cmake",
      freshness_sha256:f.evidence(["Release","cmake",integration.cwd,tree,command].join("\n"))};
    if (suite && !diff) {
      const item=suite[index];
      record.markers=item.markers;
      record.tests_passed=item.total;
      if (command.startsWith("cargo")) record.build={configuration:"debug",toolchain:"rustc",
        freshness_sha256:f.evidence(["rustc","debug",integration.cwd,tree,command,"fresh.d",...item.markers].join("\n"))};
    }
    return record;
  });
  const proof={...identity,...integration,verified_by:"control",source_sha256:f.evidence(source),checks:records};
  const doc={...identity,cwd,branch:"main",original,integration,commands,
    checks:records.map(({command,exit_code,artifact_sha256,first_byte,end_byte})=>
      ({command,exit_code,artifact_sha256,first_byte,end_byte}))};
  mutate({doc,proof,task,entry,project,w,lead,land});
  doc.proof_sha256=f.evidence(proof,".json");
  const path=join(f.dir,id+".json");
  write(path,doc);
  entry.sha256=digest(path);
  f.index.entries.push(entry);
  return {project,task,doc,path,w};
}

for (const independent of [true,false]) for (const stale of [true,false])
  test("owner admits one consumer of shared graph, independent="+independent+" stale="+stale,async t=>{
    const f=fixture(t,independent);
    f.accepted("common");
    const {project,task}=manual(f,{stale,blocked:!stale});
    task.depends_on=["common"];
    f.job("child",{deps:["manual","common"]});
    f.register("child",{dependency_projects:[project]});
    f.job("unbound",{deps:["manual"]});
    f.job("neighbor",{deps:["common"]});
    await f.run();
    assert.deepEqual(f.calls,["child","neighbor"]);
    assert.equal(f.row("child").worker_id,"worker-child");
    assert.deepEqual(f.row("manual"),task);
    assert.equal(f.row("unbound").worker_id,undefined);
  });

for (const state of ["retired","different attempt","recreated branch","wrong checkpoint","missing object"]) {
  test("manual proof after worker branch cleanup: "+state,async t=>{
    const f=fixture(t);
    const {w}=manual(f,{local:true});
    w.released_branch=JSON.stringify({
      type:"supervisor.branch_removed",run:state==="different attempt" ? 2 : w.run_count,
      task_id:w.id,branch:"worker/"+w.id,base:w.base_commit,head:w.landed_head,
      worker_head:state==="wrong checkpoint" ? newer : checkpoint,
      landed_at:w.landed_at,target_branch:w.landed_branch
    });
    const git=f.io.git;
    f.io.git=(cwd,args)=>{
      if (args[0]==="for-each-ref") return {status:0,stdout:state==="recreated branch" ? newer : ""};
      if (args[0]==="rev-parse" && args[1]==="--verify")
        return {status:state==="missing object" ? 1 : 0,stdout:args[2].slice(0,40)};
      if (args[1]==="refs/heads/worker/"+w.id) return {status:1};
      return git(cwd,args);
    };
    f.job("child",{deps:["manual"]});
    f.job("other");
    await f.run();
    assert.deepEqual(f.calls,state==="retired" ? ["child","other"] : ["other"]);
  });
}

test("rolling CROSS reuses only verified immutable deltas; scope, refs and objects stay live",t=>{
  const f=fixture(t,false);
  const {task,w}=manual(f,{local:true});
  const child=f.job("child",{deps:["manual"]});
  write(join(f.dir,"index.json"),f.index);
  fs.mkdirSync(join(f.cwd,".git"));
  write(f.file,f.queue);
  write(f.file+".wake.json",f.auth);
  const auth=permission(f.file);
  let diffReads=0,objectChecks=0,ref=checkpoint,lost=false,conf="core.filemode=false";
  const git=f.io.git;
  f.io.git=(cwd,args,binary,input)=>{
    if(args[0]==="for-each-ref") return {status:0,stdout:"refs/heads/worker/"+w.id+" "+ref};
    if(args[0]==="config") return {status:0,stdout:conf};
    if(args[0]==="cat-file"){
      objectChecks++;
      const lines=input.trim().split("\n").map(id=>id.includes(":") ? tree+" tree" : id+" commit");
      return {status:0,stdout:lost ? "missing" : lines.join("\n")};
    }
    if(args.includes("--name-only"))diffReads++;
    return git(cwd,args,binary,input);
  };
  const scan=()=>{
    const log={states:{},events:[]};
    scanJournal(auth,f.queue,new Map(),f.sessions,f.io,new Set(["manual"]),new Map(),log,new Map(),[child]);
    return log.states.child;
  };
  const first=scan();
  assert.equal(first.state,"approved",JSON.stringify(first));
  assert.deepEqual(scan(),first);
  assert.equal(diffReads,1,"second proof repeated immutable delta");
  assert.equal(objectChecks,2);
  assert.equal(f.reads.filter(id=>id===w.id).length,2);
  task.owned_paths=["other.txt"];
  assert.notEqual(scan().state,"approved");
  task.owned_paths=["manual.txt"];
  ref=newer;
  assert.notEqual(scan().state,"approved");
  ref=checkpoint;lost=true;
  assert.notEqual(scan().state,"approved");
  lost=false;conf="core.filemode=true";
  assert.deepEqual(scan(),first);
  assert.equal(diffReads,2);
});

test("local retained failure removes only its own reservation for this consumer",async t=>{
  const f=fixture(t);
  const {task}=manual(f,{local:true});
  f.job("child",{deps:["manual"],owned:"manual.txt"});
  f.job("collision",{owned:"manual.txt"});
  f.job("other");
  await f.run();
  assert.deepEqual(f.calls,["child","other"]);
  assert.deepEqual(f.row("manual"),task);
});

function rust(filter,count=1) {
  const markers=Array.from({length:count},(_,i)=>"router::"+filter+"_"+i);
  return {command:"cargo test -p synthetic "+filter,markers,total:count,
    log:["running "+count+" tests",...markers.map(name=>"test "+name+" ... ok"),
      "test result: ok. "+count+" passed; 0 failed; 0 ignored; 0 measured; 1 filtered out\n"].join("\n")};
}

for (const variant of ["valid","later run","wrong reason","not blocked","unconfirmed","no control"]) {
  test("archived failed string verdict: "+variant,async t=>{
    const f=fixture(t);
    const {task}=manual(f,{local:true,archive:true,run:variant==="later run" ? 2 : 1});
    if (variant==="wrong reason") task.result.error="unrelated";
    if (variant==="not blocked") task.result.blocked=false;
    if (variant==="unconfirmed") f.events.pop();
    if (variant==="no control") f.index.entries=[];
    f.job("child",{deps:["manual"]});
    f.job("other");
    await f.run();
    assert.deepEqual(f.calls,variant==="valid" ? ["child","other"] : ["other"]);
    assert.deepEqual(f.row("manual"),task);
  });
}

for (const variant of ["valid","no history","no key","wrong event","unrelated base"]) {
  test("blocked continuation uses current SQL event and original probe: "+variant,async t=>{
    const f=fixture(t);
    const project=f.projects.get(f.cwd);
    project.head=newer;
    const registration=f.job("manual",{probe:true});
    const plan=read(registration.brief);
    plan.acceptance.commands=["node --test cases.js","git diff --check"];
    plan.task+="\n"+plan.acceptance.commands.join("\n");
    write(registration.brief,plan);
    f.register("manual",{brief_sha256:digest(registration.brief),acceptance:plan.acceptance});
    await f.run();
    const previous=f.row("manual");
    assert.deepEqual(f.calls,["probe:manual","manual"]);
    assert.ok(previous.admission.probe_key);
    f.queue.deferred_probes=f.state().deferred_probes;
    f.queue.tasks.pop();
    f.workers.pop();
    project.head=head;
    const {task}=manual(f,{local:true,blocked:true,run:2,repeat:true});
    Object.assign(task,{depends_on:[],brief:previous.brief,admission:previous.admission,history:[{
      id:previous.id,worker_id:previous.worker_id,run:previous.run,base_commit:previous.base_commit
    }]});
    if (variant==="no history") delete task.history;
    if (variant==="no key") delete task.admission.probe_key;
    if (variant==="wrong event") f.events.at(-1).run_id="run-worker-manual-1";
    if (variant==="unrelated base") project.answer=args=>{
      if (args[0]==="merge-base" && args[2]===newer && args[3]===initial) return {status:1};
    };
    f.job("child",{deps:["manual"]});
    f.job("other");
    await f.run();
    assert.deepEqual(f.calls.slice(2),variant==="valid" ? ["child","other"] : ["other"]);
    assert.deepEqual(f.row("manual"),task);
  });
}

for (const variant of ["valid","path","run","files","tests","ignored","missing name","count ignored","duplicate case",
  "only summary","case exit","runner exit","lost digest","insert digest","shift digest","replace digest",
  "marker order","missing marker","unexpected success"]) {
  test("addressed npm, cargo ignored and release checksum evidence: "+variant,async t=>{
    const f=fixture(t);
    const files=["a","b","c","d"].map(name=>"tests/"+name+".test.ts");
    const web={command:"npm.cmd --prefix frontend test -- --pool=threads "+files.join(" "),
      markers:files,total:33,log:["> vitest run --pool=threads "+files.join(" ")," RUN v5.1.2",
        " Test Files  4 passed (4)"," Tests  33 passed (33)"].join("\n")};
    if (variant==="path") {
      web.log=web.log.replace(files[0],"tests/other.test.ts");
      web.markers=["tests/other.test.ts",...files.slice(1)];
    }
    if (variant==="run") web.log=web.log.replace("RUN v5.1.2","");
    if (variant==="files") web.log=web.log.replace("4 passed (4)","3 passed (3)");
    if (variant==="tests") web.log=web.log.replace("33 passed (33)","32 passed (33)");
    const cargo=[rust("suite",31),rust("subset",5)];
    for (const [index,item] of cargo.entries()) {
      const ignored=2-index;
      const rows=Array.from({length:ignored},(_,i)=>"test "+(index ? "subset" : "suite")+"_ignored_"+i+" ... ignored");
      item.log=item.log.replace("running "+item.total,"running "+(item.total+ignored))
        .replace("test result:",rows.join("\n")+"\ntest result:").replace("0 ignored",ignored+" ignored");
    }
    if (variant==="ignored") cargo[0].log=cargo[0].log.replace("2 ignored","1 ignored");
    if (variant==="missing name") cargo[1].log=cargo[1].log.replace("test subset_ignored_0 ... ignored","");
    if (variant==="count ignored") cargo[1].total=6;
    const markers=Array.from({length:36},(_,i)=>i>=26 && i<30 ? "invalid or empty digest" : "checksum "+i);
    const lines=markers.map((name,i)=>"[OK] "+name+" (exit "+([2,3,4,5,35].includes(i) ? 0 : 1)+")");
    const summary="[OK] 36 offline release checksum cases passed";
    if (variant==="duplicate case") {
      lines[1]=lines[0];
      markers[1]=markers[0];
    }
    if (variant==="lost digest") lines.splice(27,1);
    if (variant==="insert digest") lines.splice(27,0,lines[26]);
    if (variant==="shift digest") {
      [lines[26],lines[30]]=[lines[30],lines[26]];
      [markers[26],markers[30]]=[markers[30],markers[26]];
    }
    if (variant==="replace digest") {
      markers[29]="different input";
      lines[29]="[OK] different input (exit 1)";
    }
    if (variant==="marker order") [markers[0],markers[1]]=[markers[1],markers[0]];
    if (variant==="missing marker") markers.splice(27,1);
    if (variant==="unexpected success") lines[7]="[OK] checksum 7 (exit 0)";
    if (variant==="case exit") lines[1]="[OK] checksum 1 (exit 2)";
    const sums={command:"powershell.exe -NoProfile -NonInteractive -File scripts/test-release-sums.ps1",
      total:36,markers:variant==="only summary" ? [summary] : markers,
      log:variant==="only summary" ? summary : [...lines,summary].join("\r\n")};
    const {task}=manual(f,{local:true,archive:true,suite:[web,...cargo,sums],mutate({doc,proof}) {
      if (variant==="runner exit") doc.checks[3].exit_code=proof.checks[3].exit_code=1;
    }});
    f.job("child",{deps:["manual"]});
    f.job("other");
    await f.run();
    assert.deepEqual(f.calls,variant==="valid" ? ["child","other"] : ["other"]);
    assert.deepEqual(f.row("manual"),task);
  });
}

for (const independent of [true,false]) {
  for (const variant of ["read","write","reverse","claim","second","changed","run","gate","drift"]) {
    test("blocked r2, addressed reservation "+variant+" independent="+independent,async t=>{
      const f=fixture(t,independent);
      const {task,w,path}=manual(f,{local:true,run:2,repeat:true,blocked:true,suite:[rust("profile",32)]});
      task.owned_paths=["app/router.rs"];
      task.read_paths=["app.rs"];
      f.projects.get(f.cwd).answer=args=>{
        if (args.includes("--name-only")) return {status:0,stdout:Buffer.from("app/router.rs\0")};
        if (args.includes("--raw") && args.includes(initial)) return {status:0,stdout:change("app/router.rs")};
        if (variant==="drift" && args.includes("--raw") && args.includes(newer) && args.includes(head))
          return {status:0,stdout:change("app.rs")};
      };
      const deps=[];
      if (variant==="gate") {
        const gate=f.accepted("gate");
        gate.result.acceptance.status="failed";
        f.worker("gate").acceptance_results.status="failed";
        deps.push("gate");
      }
      if (variant==="claim") w.claimed=1;
      if (variant==="run") w.run_count++;
      if (variant==="second") {
        const second=f.accepted("second");
        second.status=second.phase="blocked";
        second.owned_paths=["app/router.rs"];
        delete f.worker("second").landed_head;
      }
      if (variant==="changed") {
        const cli=f.io.cli;
        f.io.cli=(tool,args)=>{
          if (tool==="get_worker" && args.task_id===w.id && f.row("consumer").status==="issuing")
            fs.appendFileSync(path," ");
          return cli(tool,args);
        };
      }
      if (variant==="read") {
        const router=join(f.cwd,"app","router.rs");
        fs.mkdirSync(join(f.cwd,"app"));
        fs.writeFileSync(router,"synthetic router");
        f.job("consumer",{context:[router]});
      } else f.job("consumer",{owned:variant==="reverse" ? "app.rs" : "app\\router.rs",deps});
      f.job("neighbor");
      await f.run();
      const allowed=["read","write","reverse"].includes(variant);
      assert.deepEqual(f.calls,allowed ? ["consumer","neighbor"] : ["neighbor"]);
      assert.deepEqual(f.row("consumer").depends_on,deps);
      assert.deepEqual(f.row("manual"),task);
      assert.equal(f.row("neighbor").worker_id,"worker-neighbor");
    });
  }
}

for (const variant of ["valid","file","summary","marker","filter","freshness"]) {
  test("full Vitest files and separate Rust filters: "+variant,async t=>{
    const f=fixture(t);
    const markers=["a","b","c","d"].map(name=>name+".test.ts");
    const files=markers.map((name,i)=>"✓ "+name+" ("+(i===0 ? 9 : 8)+" tests) 1ms");
    const web={command:"vitest run "+markers.join(" "),markers,total:33,
      log:[...files,"Test Files 4 passed (4)","Tests 33 passed (33)"].join("\n")};
    if (variant==="file") web.markers=markers.slice(1);
    if (variant==="summary") web.log=web.log.replace("33 passed (33)","32 passed (32)");
    const suite=[web,rust("first",2),rust("second",2)];
    if (variant==="marker") suite[1].markers.pop();
    if (variant==="filter") suite[2].command="cargo test -p synthetic unrelated";
    manual(f,{local:true,blocked:true,suite,mutate({proof}) {
      if (variant==="freshness")
        proof.checks[2].build.freshness_sha256=proof.checks[1].build.freshness_sha256;
    }});
    f.job("consumer",{deps:["manual"]});
    f.job("neighbor");
    await f.run();
    assert.deepEqual(f.calls,variant==="valid" ? ["consumer","neighbor"] : ["neighbor"]);
  });
}

for (const [name,mutate] of Object.entries({
  "wrong run":({proof})=>proof.run++,
  "wrong command":({proof})=>proof.checks[0].command+=" extra",
  "wrong index":({proof})=>proof.checks[0].index++,
  "wrong range":({proof})=>proof.checks[0].end_byte--,
  "wrong log":({proof})=>proof.checks[0].artifact_sha256=proof.source_sha256,
  "foreign tree":({doc})=>doc.integration.tree=head,
  "worker only":({doc})=>doc.integration.cwd="worktree",
  "missing check":({doc})=>doc.checks.pop(),
  "empty run":({proof})=>proof.checks[0].tests_passed=0,
  "foreign lead":({lead})=>lead.payload.run++,
  "waiver":({land})=>land.payload.acceptance_waived=true,
  "wrong session":({project})=>project.policy_revision++,
  "wrong branch":({project})=>project.branch="elsewhere",
  "claim":({w})=>w.claimed=1,
  "missing prefix":({w})=>w.acceptance_results.checks=[],
  "stale SQL":({w})=>w.run_count++,
  "hold":({task})=>task.hold=true,
  "cycle":({task})=>task.depends_on=["child"]
})) test(name+" holds the dependent only",async t=>{
  const f=fixture(t);
  const {project,task}=manual(f,{mutate});
  f.job("child",{deps:["manual"]}).verified=true;
  f.register("child",{dependency_projects:[project]});
  f.job("other");
  await f.run();
  assert.deepEqual(f.calls,["other"]);
  assert.deepEqual(f.row("manual").result,task.result);
});

for (const variant of ["valid","archive","configure error","other failure","missing","wrong name","summary only",
  "configuration","parents","single pin","prefix","late probe","incomplete","unknown probe","build failure",
  "no generation","no output"])
  test("transfer, two consumers and nine commands: "+variant,async t=>{
    const f=fixture(t);
    const archive=["archive","configure error","other failure","late probe","incomplete","unknown probe",
      "build failure","no generation","no output"].includes(variant);
    const cpu="-- Performing Test GGML_CPU_HAS_OPTIMIZED_V1 - Failed";
    const configure=archive ? [
      "-- Performing Test CMAKE_HAVE_LIBC_PTHREAD - Failed",
      variant==="late probe" ? "" : cpu,
      variant==="unknown probe" ? "-- Performing Test OTHER_FEATURE - Failed" : "",
      variant==="configure error" ? "CMake Error at CMakeLists.txt:1" : "",
      variant==="incomplete" ? "-- Configuring incomplete, errors occurred!" : "",
      "-- Configuring done (11.2s)",
      variant==="other failure" ? "-- Compiling project - Failed" : "",
      variant==="late probe" ? cpu : "",
      variant==="no generation" ? "" : "-- Generating done (1.2s)",
      variant==="no output" ? "" : "-- Build files have been written to: synthetic/out"
    ].filter(Boolean).join("\r\n") : undefined;
    const {project,task}=manual(f,{transfer:true,archive,configure,mutate({doc,proof,w,entry}) {
      if (variant==="missing") doc.checks.pop();
      if (variant==="configuration") proof.checks[1].build.configuration="Debug";
      if (variant==="parents") entry.transfer.parents.reverse();
      if (variant==="prefix") w.acceptance_results.checks=[];
      if (["wrong name","summary only","build failure"].includes(variant)) {
        const index=variant==="build failure" ? 1 : 2;
        const log=index===1 ? "Built target object\n"+cpu+"\n" :
          (variant==="wrong name" ? "1/1 Test #1: other .... Passed\n" : "")+
          "100% tests passed, 0 tests failed out of 1\n";
        const old=proof.checks[index].artifact_sha256;
        const file=join(f.dir,"evidence",proof.source_sha256+".log");
        const artifact_sha256=f.evidence(log);
        proof.source_sha256=f.evidence(fs.readFileSync(file,"utf8").replace(old,artifact_sha256));
        for (const item of [doc.checks[index],proof.checks[index]])
          Object.assign(item,{artifact_sha256,end_byte:Buffer.byteLength(log)});
        if (index===2) proof.checks[2].markers=[variant==="wrong name" ? "other" : "100%"];
      }
    }});
    if (variant==="single pin") delete project.transfer;
    for (const id of ["one","two"]) {
      const path=join(f.cwd,id+".in");
      fs.writeFileSync(path,id);
      f.job(id,{deps:["manual"],context:[path]});
      f.register(id,{dependency_projects:[project]});
    }
    f.probes.delete("probe-two");
    f.job("neighbor");
    await f.run();
    assert.deepEqual(f.calls,["valid","archive"].includes(variant) ? ["one","neighbor"] : ["neighbor"]);
    assert.deepEqual(f.row("manual"),task);
    assert.equal(archive ? f.row("manual").result.acceptance : f.row("manual").result.acceptance.status,"failed");
  });

test("105 unrelated historical rows never cause get_worker before D",async t=>{
  const f=fixture(t);
  for (let i=0;i<105;i++) {
    const row=f.accepted("past"+i);
    Object.assign(f.job("reserve"+i,{deps:[row.id],approved:false}),{status:"deferred",phase:"waiting"});
  }
  f.job("D");
  await f.run();
  assert.equal(f.row("D").worker_id,"worker-D");
  assert.equal(f.reads.filter(id=>id.startsWith("worker-past")).length,0);
});

for (const variant of ["valid","mode","deletion","reordered","checkpoint","head"]) {
  test("two distinct matched commits preserve each raw change: "+variant,async t=>{
    const f=fixture(t);
    const path=f.projects.get(f.cwd);
    const task=f.accepted("patch");
    task.owned_paths=["file","gone"];
    const first="1".repeat(40),second="2".repeat(40),third="3".repeat(40);
    const p=f.events[0].payload;
    p.source="patch_equivalent";
    p.already_landed=[first,variant==="checkpoint" ? first : checkpoint];
    p.head=task.landed_head=f.worker("patch").landed_head=variant==="head" ? head : third;
    const parents=new Map([[first,initial],[checkpoint,first],[second,initial],[third,second]]);
    const edit=change("file"),remove=Buffer.from(":100644 000000 "+tree+" "+"0".repeat(40)+" D\0gone\0");
    const deltas=new Map([[first,edit],[checkpoint,remove],[second,edit],[third,remove]]);
    if (variant==="mode") deltas.set(second,Buffer.from(edit.toString().replace(" 100644 "," 100755 ")));
    if (variant==="deletion") deltas.set(third,Buffer.alloc(0));
    if (variant==="reordered") { deltas.set(second,remove); deltas.set(third,edit); }
    path.answer=args=>{
      if (args[0]==="show") return {status:0,stdout:parents.get(args.at(-1))};
      if (args[0]==="rev-list") return {status:0,stdout:second+"\n"+third};
      if (args.includes("--raw")) {
        const [from,to]=args.slice(args.indexOf("--no-abbrev")+1);
        const stdout=from===initial && [checkpoint,third].includes(to) ? Buffer.concat([edit,remove]) :
          deltas.has(to) ? deltas.get(to) : Buffer.alloc(0);
        return {status:0,stdout};
      }
    };
    f.job("child",{deps:["patch"]});
    f.job("other");
    await f.run();
    assert.deepEqual(f.calls,variant==="valid" ? ["child","other"] : ["other"]);
  });
}

for (const variant of ["valid","manual","newer edits","merge delta","unreachable","sql","inline","edge",
  "session","base","order","missing","reopen"]) {
  test("historical no-ff followup through owner: "+variant,async t=>{
    const f=fixture(t);
    for (const [id,run,base] of [["parent",3,initial],["child",1,checkpoint]]) {
      const task=f.accepted(id,f.cwd,run,base);
      const w=f.worker(id);
      task.landed_head=w.landed_head=f.events.at(-1).payload.head=merged;
      if (["manual","newer edits","merge delta","unreachable"].includes(variant)) {
        const worker=id==="parent" ? checkpoint : newer;
        Object.assign(f.events.at(-1).payload,{source:"manual_integration",already_landed:[worker],
          manual_integration:{head:merged,base,worker,run,acceptance:"passed",evidence:"checked"}});
      }
      if (id==="child") {
        task.depends_on=variant==="edge" ? [] : ["parent"];
        w.followup_of=variant==="sql" ? "foreign" : "worker-parent";
        if (variant==="inline") task.followup_of="worker-foreign";
        if (variant==="session") w.session_id="foreign";
        if (variant==="base") task.base_commit=w.base_commit=initial;
        if (variant==="reopen") w.run_count++;
      }
    }
    if (variant==="missing") f.events.shift();
    f.projects.get(f.cwd).answer=args=>{
      if (args[0]==="show" && args.at(-1)===merged) return {status:0,stdout:initial+" "+newer};
      if (args[1]==="refs/heads/worker/worker-child") return {status:0,stdout:newer};
      if (args.includes("--name-only")) return {status:0,stdout:Buffer.from(
        (args.at(-1)===newer ? "child.txt" : "parent.txt")+"\0")};
      if (args[0]==="merge-base" && args[2]===checkpoint && args[3]===newer && variant==="order")
        return {status:1};
      if (args[0]==="merge-base" && args[2]===merged && args[3]===head && variant==="unreachable")
        return {status:1};
      if (args.includes("--raw")) {
        if (variant==="merge delta" && args[8]===checkpoint && args[9]===merged)
          return {status:0,stdout:change("different.txt")};
        if (variant==="newer edits" && args.includes(merged) && args.includes(head))
          return {status:0,stdout:change("parent.txt")};
        if (args.includes("--no-abbrev")) return {status:0,stdout:change(args[8]===checkpoint ? "child.txt" : "parent.txt")};
        return {status:0,stdout:""};
      }
    };
    f.job("next",{deps:["child"]});
    f.job("neighbor");
    await f.run();
    assert.deepEqual(f.calls,["valid","manual","newer edits"].includes(variant) ? ["next","neighbor"] : ["neighbor"]);
    assert.equal(f.row("child").followup_of,variant==="inline" ? "worker-foreign" : undefined);
    assert.equal(f.row("parent").run,3);
  });
}

function cargoGraph(pin,commands) {
  const url="https://git.example.invalid/team/repo?rev="+pin;
  const version=pin===initial ? "1.9.1" : "2.0.0";
  const packages=[{name:"dub-core",ver:version,source:"git+"+url+"#"+pin},
    {name:"ort",ver:"2.0.0-rc.15",source:"registry+https://registry.example.invalid/index"}];
  const lock=packages.map(p=>'[[package]]\nname = "'+p.name+'"\nversion = "'+p.ver+'"\nsource = "'+p.source+'"').join("\n\n");
  const runs=commands.map((cmd,i)=>{
    const root=i<2 ? "dub-core v"+version+" ("+url+"#"+pin.slice(0,8)+")" : "ort v2.0.0-rc.15";
    const consumer=i%2 ? "desktop-shell" : "sample-server";
    return {cmd,exit:0,out:root+"\n└── "+consumer+" v0.1.0 (synthetic/path)\n"};
  });
  return {packages,lock,runs};
}

function documentary(f,variant,approved=true) {
  f.accepted("technical");
  const id="document",consumer="pin",owner="updates",kind="keep_pin";
  const task={id,manual_check:true,phase:"decision",status:"deferred",runner:"codex",model,depends_on:["technical"]};
  f.queue.tasks.push(task);
  const pin=initial,candidate=newer,live="crates/acpp-server/src/live.rs";
  const commands=["dub-core","ort"].flatMap(name=>["Cargo.toml","desktop/src-tauri/Cargo.toml"]
    .map(path=>"cargo tree --locked --offline --manifest-path "+path+" -i "+name));
  const {packages,lock,runs}=cargoGraph(pin,commands);
  const data={base:head,old:{"Cargo.lock":packages,"desktop/src-tauri/Cargo.lock":structuredClone(packages)},
    dub:{source:pin,candidate,common:pin,reviewedAncestor:checkpoint,truncated:false,
      diffs:[{path:live,from:tree,to:null}],decision:"Retain current revision",
      originalTrees:runs}};
  if (variant==="missing output") data.dub.originalTrees[2].out="";
  if (variant==="root only") runs[0].out=runs[0].out.split("\n")[0];
  if (variant==="wrong source") runs[1].out=runs[1].out.replace("team/repo","other/repo");
  if (variant==="wrong ort") runs[3].out=runs[3].out.replace("rc.15","rc.16");
  if (variant==="wrong record") data.old["desktop/src-tauri/Cargo.lock"][1].source+="2";
  const doc={version:1,queue:f.file,id,owner,kind,consumer,depends_on:task.depends_on,cwd:f.cwd,
    session_id:"primary",policy_revision:0,base_ref:head,source_pin:pin,rejected_pin:candidate,
    reviewed_ancestor:checkpoint,reviewed_cwd:f.source,live_path:live,live_blob:tree,commands,
    decision_sha256:f.evidence("Retain "+pin+" instead of "+candidate,".md"),evidence_sha256:f.evidence(data,".json")};
  const path=join(f.dir,id+".decision.json");
  write(path,doc);
  const sha256=digest(path);
  f.index.decisions.push({id,owner,consumer,kind,sha256});
  f.projects.get(f.source).answer=args=>{
    if (args[0]==="merge-base" && args[1]===pin) return {status:0,stdout:pin};
    if (args[0]==="ls-tree") return {status:0,stdout:args[1]===candidate ? "" :
      "100644 blob "+(variant==="blob" ? initial : tree)+"\t"+live};
  };
  f.projects.get(f.cwd).answer=args=>{
    if (args[0]!=="show") return;
    if (variant==="different locks" && args[1].endsWith(":desktop/src-tauri/Cargo.lock"))
      return {status:0,stdout:lock.replace("rc.15","rc.16")};
    return {status:0,stdout:variant==="pin" ? lock.replaceAll(pin,candidate) : lock};
  };
  if (variant==="owned") task.owned_paths=["old"];
  if (variant==="flag") delete task.manual_check;
  if (variant==="revoked") f.index.decisions=[];
  if (variant==="ancestor") f.worker("technical").acceptance_results.passed=false;
  if (variant==="consumer") f.index.decisions[0].consumer="other";
  if (variant==="document") fs.unlinkSync(path);
  const job=f.job(consumer,{deps:[id],probe:true,approved});
  const links={dependency_projects:[f.bind(id)],decision_dependencies:[{id,kind,sha256}]};
  if (approved) f.register(consumer,links);
  else Object.assign(f.docs.get(consumer),links);
  return {task,job,commands,lock};
}

for (const variant of ["valid","flag","consumer","document","missing output","blob","pin","owned","revoked","ancestor",
  "root only","wrong source","wrong ort","wrong record","different locks"]) {
  test("documentary decision as input only: "+variant,async t=>{
    const f=fixture(t);
    const {task}=documentary(f,variant);
    f.job("neighbor");
    await f.run();
    assert.deepEqual(f.calls,variant==="valid" ? ["probe:pin","pin","neighbor"] : ["neighbor"]);
    assert.deepEqual(f.row("document"),task);
  });
}

for (const variant of ["direct","library flags","library arguments","wrong skip","wrong oracle","tree order","incompatible","unchecked","drift",
  "wrapper","wrapper missing","wrapper changed","wrapper wrong run","wrapper blob","wrapper checkpoint",
  "wrapper tip","wrapper order","wrapper incomplete","wrapper empty","wrapper failure","wrapper library",
  "wrapper position","wrapper short","wrapper root only","wrapper not a branch","wrapper wrong ort",
  "wrapper wrong source","wrapper same prefix","wrapper foreign locks","wrapper lock version","wrapper lock source","wrapper duplicate ort",
  "wrapper short pin","wrapper missing server","wrapper missing engines","wrapper missing setup","wrapper duplicate group",
  "wrapper skipped tests","wrapper unlocked"]) {
  test("transitive pin decision keeps its historical base: "+variant,async t=>{
    const f=fixture(t);
    const {task,job,commands,lock}=documentary(f,"valid");
    f.queue.tasks.splice(f.queue.tasks.indexOf(job),1);
    const target=f.projects.get(f.cwd);
    target.head=merged;
    const pin=f.accepted("pin",f.cwd,1,head);
    const worker=f.worker("pin");
    const prefix="cargo test --locked --offline --test ort_pair -- ";
    const checks=[...commands,prefix+(variant==="wrong oracle" ? "--exact other" : "--exact oracle"),
      prefix+"--skip ruaccent_first --skip "+(variant==="wrong skip" ? "other_first" : "wespeaker_first"),
      "git diff --check"];
    if (["library flags","wrapper library"].includes(variant))
      checks.splice(4,2,"cargo test --lib oracle","cargo test --lib -- --skip live_first --skip live_last");
    if (variant==="library arguments") checks[4]=checks[4].replace("--test ort_pair","--lib -- --test ort_pair");
    if (variant==="tree order") [checks[1],checks[2]]=[checks[2],checks[1]];
    if (variant==="unchecked") checks.splice(4,1);
    const script="scripts/test-dub-pin.ps1";
    const blob="8".repeat(40);
    const accepted=cargoGraph(variant==="incompatible" ? newer : checkpoint,commands);
    if (variant.startsWith("wrapper")) {
      const cargo="cargo test --locked --offline ";
      checks.splice(0,4,"pwsh -NoProfile -File "+script,
        cargo+"--target-dir build -p sample-server --lib -- --test-threads=1",
        cargo+"-p sample-engines --lib",cargo+"-p sample-setup --lib -- --test-threads=1");
      if (variant==="wrapper missing server") checks[1]="cargo check --locked";
      if (variant==="wrapper missing engines") checks[2]="cargo test --lib";
      if (variant==="wrapper missing setup") checks[3]="cargo test --doc";
      if (variant==="wrapper duplicate group") checks[3]=checks[1]+" --nocapture";
      if (variant==="wrapper skipped tests") checks[2]=cargo+"--no-run -p sample-engines --lib";
      if (variant==="wrapper unlocked") checks[3]=checks[3].replace("--locked ","");
      const journal={version:1,queue:f.file,id:task.id,consumer:pin.id,worker_id:worker.id,run:1,cwd:f.cwd,
        branch:"main",head:merged,tree,land_event_id:f.events.at(-1).id,checkpoint,command:checks[0],blob,
        checks:accepted.runs};
      if (variant==="wrapper root only") journal.checks[3].out=journal.checks[3].out.split("\n")[0];
      if (variant==="wrapper not a branch") journal.checks[0].out=journal.checks[0].out.split("\n")[0]+"\ntext";
      if (variant==="wrapper wrong ort") journal.checks[3].out=journal.checks[3].out.replace("2.0.0-rc.15","OTHER");
      if (variant==="wrapper wrong source") journal.checks[0].out=journal.checks[0].out.replace("team/repo","other/repo");
      if (variant==="wrapper same prefix")
        journal.checks[1].out=journal.checks[1].out.replace(checkpoint,checkpoint.slice(0,8)+initial.slice(8));
      if (variant==="wrapper foreign locks") {
        accepted.lock=accepted.lock.replace("team/repo","other/repo");
        for (const run of journal.checks) run.out=run.out.replace("team/repo","other/repo");
      }
      if (variant==="wrapper position") [checks[0],checks[1]]=[checks[1],checks[0]];
      if (variant==="wrapper short") checks.splice(2,1);
      if (variant==="wrapper wrong run") journal.run++;
      if (variant==="wrapper blob") journal.blob=initial;
      if (variant==="wrapper order") journal.checks.reverse();
      if (variant==="wrapper incomplete") journal.checks.pop();
      if (variant==="wrapper empty") journal.checks[2].out=" ";
      if (variant==="wrapper failure") journal.checks[1].exit=1;
      if (variant!=="wrapper missing") {
        const key=f.evidence(journal,".json");
        f.index.decisions[0].wrapper_sha256=key;
        if (variant==="wrapper changed") fs.appendFileSync(join(f.dir,"evidence",key+".json")," ");
      }
    }
    worker.acceptance=checks;
    worker.acceptance_results.checks=checks.map(command=>({command,exit_code:0}));
    Object.assign(pin,{depends_on:job.depends_on,owned_paths:["Cargo.lock","desktop/src-tauri/Cargo.lock"],
      acceptance:{commands:checks}});
    pin.result.acceptance={...worker.acceptance_results,configured:true,commands:checks};
    f.register("pin",{owned_paths:pin.owned_paths,acceptance:pin.acceptance});
    target.head=tree;
    target.answer=args=>{
      if (args[0]==="ls-tree" && args.at(-1)===script) {
        const changed=variant==="wrapper checkpoint" && args[1]===checkpoint ||
          variant==="wrapper tip" && args[1]===target.head;
        return {status:0,stdout:"100644 blob "+(changed ? initial : blob)+"\t"+script};
      }
      if (args[0]==="show") {
        if (!args[1].startsWith(merged+":")) return {status:0,stdout:lock};
        let output=accepted.lock;
        if (args[1].endsWith(":desktop/src-tauri/Cargo.lock")) {
          if (variant==="wrapper lock version") output=output.replace("rc.15","rc.16");
          if (variant==="wrapper lock source") output=output.replace("registry.example","other.example");
          if (variant==="wrapper duplicate ort") output+="\n\n"+output.slice(output.lastIndexOf("[[package]]"));
        }
        if (variant==="wrapper short pin") output=output.replace("#"+checkpoint,"#"+checkpoint.slice(0,8));
        return {status:0,stdout:output};
      }
      if (variant==="drift" && args.includes("--raw") && args.includes(merged))
        return {status:0,stdout:change("Cargo.lock")};
    };
    f.job("consumer",{deps:["pin"]});
    f.register("consumer",{dependency_projects:[f.bind("document")]});
    f.job("neighbor");
    await f.run();
    assert.deepEqual(f.calls,["direct","wrapper"].includes(variant) ? ["consumer","neighbor"] : ["neighbor"]);
    assert.deepEqual(f.row("document"),task);
  });
}

for (const [name,sql] of Object.entries({
  claim:"INSERT INTO run_claims VALUES('worker-manual',9999)",
  result:"UPDATE tasks SET acceptance_results=acceptance_results||' '",
  followup:"UPDATE tasks SET followup_of='worker-other'",
  run:"UPDATE runs SET attempt=3",
  active:"UPDATE runs SET run_status='running',finished_at=NULL",
  signature:"UPDATE sessions SET approval_state='pending' WHERE id='source-session'",
  lead:"UPDATE task_events SET payload=payload||' ' WHERE event_type='lead.note'",
  rework:"UPDATE task_events SET event_type='lead.rework' WHERE event_type='lead.note'",
  receipt:"UPDATE task_events SET actor='lead' WHERE event_type='supervisor.acceptance'",
  order:"UPDATE task_events SET seq=12 WHERE event_type='supervisor.acceptance'",
  target:"UPDATE task_events SET payload=json_set(payload,'$.target','other') WHERE event_type='supervisor.landed'"
})) test("SQL changed after QA: "+name,async t=>{
  const f=await signedGraph(t,true,"source");
  f.transaction(db=>db.exec(sql));
  for (let attempt=0;attempt<2;attempt++) assert.equal((await f.publish()).ok,false);
  assert.equal(fs.existsSync(f.approval(f.id)),false);
  assert.equal(fs.existsSync(f.receipt),false);
  assert.deepEqual(f.starts,[]);
  assert.deepEqual(f.calls,[]);
});

for (const [phase,kind,change] of [
  ["decision","source",f=>fs.appendFileSync(f.graph," ")],
  ["decision","document",f=>fs.appendFileSync(f.proofPath," ")],
  ["link","reservation",f=>fs.appendFileSync(f.proofPath," ")],
  ["link","source",f=>fs.appendFileSync(f.receipt," ")],
  ["link","source",f=>f.transaction(db=>db.exec("UPDATE tasks SET pid=7777"))],
  ["link","reservation",f=>{
    const queue=f.state();
    queue.tasks.find(row=>row.id==="ancestor").worker_id="different";
    write(f.file,queue);
  }],
  ["signal","source",f=>fs.appendFileSync(f.graph," ")],
  ["signal","document",f=>fs.appendFileSync(f.proofPath," ")]
]) test("protected CROSS "+phase+" "+kind+" "+change.toString().split("=>")[1].slice(0,35),async t=>{
  const f=await signedGraph(t,true,kind);
  const mkdir=fs.mkdirSync;
  const target=f.approval(f.id);
  let injected=false;
  const hook=t.mock.method(fs,"mkdirSync",(path,options)=>{
    const window=fs.existsSync(target) ? "signal" : fs.existsSync(f.receipt) ? "link" : "decision";
    if (!injected && path===f.file+".dispatcher.gate" && phase===window) {
      change(f);
      injected=true;
    }
    return mkdir(path,options);
  });
  syncBuiltinESMExports();
  let result;
  try { result=await f.publish(); }
  finally { hook.mock.restore(); syncBuiltinESMExports(); }
  assert.ok(injected,JSON.stringify(result));
  assert.equal(result.ok,phase==="signal");
  assert.equal(fs.existsSync(target),phase==="signal");
  assert.equal(digest(phase==="signal" ? target : f.path),f.entry.stage_sha256);
  assert.equal(fs.existsSync(f.receipt),phase!=="decision");
  assert.deepEqual(f.starts,[]);
  assert.deepEqual(f.calls,[]);
});

for (const independent of [true,false]) test("lost CROSS create is never retried, independent="+independent,async t=>{
  const f=await signedGraph(t,independent,"source");
  assert.equal((await f.publish()).delivered,true);
  const cli=f.io.cli;
  f.io.cli=(tool,args)=>{
    if (tool!=="create_worker") return cli(tool,args);
    f.calls.push(args.id);
    throw Error("unknown delivery");
  };
  const result=await f.dispatch(f.starts[0]);
  assert.equal(result.fault?.reason,"issuance_unknown",JSON.stringify(result));
  assert.equal(f.row(f.id).result.issuance_unknown,true);
  await f.dispatch();
  assert.deepEqual(f.calls,["probe:"+f.id,f.id]);
});

function databaseFor(f) {
  const database=join(f.cwd,"fixture.sqlite");
  function transaction(change) {
    const db=new DatabaseSync(database);
    try { change(db); }
    finally { db.close(); }
  }
  function insert(db,w,index) {
    const path=join(f.cwd,"checkout-"+w.id);
    const started="2026-10-14T01:00:00Z";
    db.prepare("INSERT INTO tasks VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
      w.id,w.worker,w.project_root,w.session_id,w.session_policy_revision,w.status,w.phase,w.run_count,
      w.base_commit,w.exit_code,w.attention_reason,JSON.stringify(w.acceptance),JSON.stringify(w.acceptance_results),
      w.landed_at ?? null,w.landed_head ?? null,w.landed_branch ?? null,w.followup_of,path,
      1200+index,2200+index,started);
    db.prepare("INSERT INTO runs VALUES(?,?,?,?,?,?,?,?,?)").run("run-"+w.id+"-"+w.run_count,w.id,w.run_count,
      path,"worker/"+w.id,w.base_commit,w.status,started,w.claimed ? null : "2026-10-14T02:00:00Z");
    if (w.claimed) db.prepare("INSERT INTO run_claims VALUES(?,?)").run(w.id,3200+index);
  }
  transaction(db=>{
    db.exec("CREATE TABLE sessions(id,approval_state,policy_revision);"+
      "CREATE TABLE tasks(id,worker,project_root,session_id,session_policy_revision,status,phase,run_count,base_commit,"+
      "exit_code,attention_reason,acceptance,acceptance_results,landed_at,landed_head,landed_branch,followup_of,"+
      "worktree_path,pid,run_host_pid,started_at);"+
      "CREATE TABLE runs(id,task_id,attempt,worktree_path,branch,base_sha,run_status,started_at,finished_at);"+
      "CREATE TABLE run_claims(task_id,owner_pid);"+
      "CREATE TABLE task_events(id,seq,task_id,run_id,actor,event_type,payload);");
    for (const s of f.sessions)
      db.prepare("INSERT INTO sessions VALUES(?,?,?)").run(s.id,s.approval_state,s.policy_revision);
    f.workers.forEach((w,index)=>insert(db,w,index));
    for (const e of f.events.toReversed()) db.prepare("INSERT INTO task_events VALUES(?,?,?,?,?,?,?)")
      .run(e.id,e.seq,e.task_id,e.run_id,e.actor,e.event_type,JSON.stringify(e.payload));
  });
  const cli=f.io.cli;
  f.io.cli=(tool,args)=>{
    const result=cli(tool,args);
    if (tool==="create_worker") transaction(db=>insert(db,f.worker(args.id),f.workers.length));
    return result;
  };
  f.io.snapshot=(ids,sessions,roots)=>snapshot(ids,sessions,roots,database);
  const publishSnapshot=(ids,sessions,roots)=>publicationSnapshot(ids,sessions,roots,database);
  return {transaction,publishSnapshot};
}

async function signedGraph(t,independent,kind,exact=false) {
  const f=fixture(t,independent,true);
  f.projects.get(f.source).head=newer;
  let original,proofPath,task;
  if (kind==="document") {
    const document=documentary(f,"valid",false);
    task=document.job;
    original=document.task;
    proofPath=join(f.dir,"document.decision.json");
  } else if (kind==="history") {
    original=f.accepted("parent",f.cwd,3,initial);
    f.accepted("followup",f.cwd,1,checkpoint).depends_on=["parent"];
    f.worker("followup").followup_of="worker-parent";
    f.projects.get(f.cwd).answer=args=>{
      if (args[1]==="refs/heads/worker/worker-followup") return {status:0,stdout:newer};
      if (args.includes("--raw")) return {status:0,stdout:args.includes("--no-abbrev") ?
        change(args.includes(newer) ? "followup.txt" : "parent.txt") : ""};
    };
    task=f.job("consumer",{deps:["followup"],probe:true,approved:false});
  } else {
    const local=kind==="reservation";
    const parent=manual(f,{local,run:2,repeat:true,blocked:true});
    original=parent.task;
    proofPath=parent.path;
    if (local) {
      f.accepted("ancestor");
      original.depends_on=["ancestor"];
    }
    task=f.job("consumer",{deps:local ? [] : ["manual"],owned:local ? "manual.txt" : "other.txt",
      probe:!exact,approved:false});
    if (!local) f.docs.get(task.id).dependency_projects=[parent.project];
  }
  Object.assign(task,{status:"deferred",phase:"registered"});
  const {id,depends_on}=task;
  const doc=f.docs.get(id);
  const graph=f.approval(id+".graph");
  if (doc.dependency_projects) write(graph,{version:1,queue:f.file,id,depends_on,
    dependency_projects:doc.dependency_projects,decision_dependencies:doc.decision_dependencies});
  const sql=databaseFor(f);
  await f.run();
  const batch=await queueOwner(["--queue",f.file,"--wait-qa"],{...f.io,signal:AbortSignal.timeout(2000)});
  assert.equal(batch.ok,true,JSON.stringify(batch));
  const [event]=batch.events;
  assert.equal(event.id,id);
  assert.ok(event.parents.some(row=>row.id===original.id));
  const qa_key=event.key;
  const stage="QA"+qa_key.slice(0,8).toUpperCase();
  const path=join(f.file+".approvals",id+"-"+stage+".tmp");
  write(path,{...doc,qa_key,writable_roots:[]});
  const stage_sha256=digest(path);
  const entry={id,qa_key,stage,stage_sha256,versionHash:digest(f.file+".wake.json")};
  const receipt=join(f.file+".qa",stage_sha256+".decision");
  const starts=[];
  const publication={...f.io,snapshot:sql.publishSnapshot,start(file,ticket) {
    starts.push(ticket);
    return 5555;
  }};
  const publish=()=>queueOwner(["--queue",f.file,"--publish-approval",id,stage,stage_sha256],publication);
  async function dispatch(ticket) {
    const controller=new AbortController();
    const stop=setImmediate(()=>controller.abort());
    try {
      return await queueOwner(["--queue",f.file,...(ticket ? ["--handoff",ticket] : [])],
        {...f.io,signal:controller.signal,start:publication.start});
    } finally { clearImmediate(stop); }
  }
  return {...f,...sql,original,proofPath,id,path,graph,entry,publication,receipt,starts,publish,dispatch};
}

for (const independent of [false,true]) for (const kind of ["source","reservation","document","history"]) {
  test("SQL QA to delivery, probe and single create: "+kind+" independent="+independent,async t=>{
    const f=await signedGraph(t,independent,kind);
    const dir=f.file+".approval-delivery";
    fs.mkdirSync(dir);
    const manifest=join(dir,"manifest.json");
    write(manifest,{version:1,enabled:true,epoch:f.auth.epoch,queue:f.file,
      versionHash:f.entry.versionHash,generation:1,entries:[f.entry]});
    const frozen=digest(manifest);
    const controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(),2000);
    try {
      await runDelivery(f.file,{...f.publication,signal:controller.signal,start(file,ticket) {
        controller.abort();
        return f.publication.start(file,ticket);
      }});
    } finally { clearTimeout(timer); }
    assert.equal(digest(manifest),frozen);
    assert.equal(f.starts.length,1,JSON.stringify(read(join(dir,"status.json")).entries));
    assert.deepEqual(f.calls,[]);
    assert.equal(digest(f.approval(f.id)),f.entry.stage_sha256);
    assert.deepEqual(read(f.receipt),{key:f.entry.qa_key});
    const result=await f.dispatch(f.starts[0]);
    assert.deepEqual(f.calls,["probe:"+f.id,f.id],JSON.stringify(result));
    const receipt=f.row(f.id).admission;
    const probe=f.state().deferred_probes.find(row=>row.key===receipt.probe_key);
    assert.match(receipt.graph_sha256,/^[a-f0-9]{64}$/);
    assert.equal(probe.graph_sha256,receipt.graph_sha256);
    assert.equal(probe.state,"passed");
    assert.deepEqual(f.row(f.original.id),f.original);
    await f.dispatch();
    assert.deepEqual(f.calls,["probe:"+f.id,f.id]);
  });
}
for(const independent of [false,true])test("unissued direct dependency rejects before CROSS Git scans independent="+independent,async t=>{
  async function measure(count) {
    const f=fixture(t,independent);
    manual(f,{local:true});
    f.job("waiting",{approved:false});
    for(let i=0;i<count;i++) f.job("child"+i,{owned:"manual.txt",deps:["waiting"]});
    f.job("unrelated");
    let gitCalls=0;
    const git=f.io.git;
    f.io.git=(...args)=>{gitCalls++;return git(...args);};
    await f.run();
    assert.deepEqual(f.calls,["unrelated"]);
    assert.equal(f.row("child0").worker_id,undefined);
    return gitCalls;
  }
  const one=await measure(1);
  assert.equal(await measure(7),one);
});
import { scanJournal } from "../queue-owner.mjs";
import { permission } from "../queue-wake.mjs";
test("an unfinished edge defers seed IO, not the unrelated coder or later validation", t=>{
  const f=fixture(t,false);
  const parent=f.job("building");
  const child=f.job("waiting",{deps:[parent.id]});
  const ready=f.job("ready");
  write(f.file,f.queue);
  write(f.file+".wake.json",f.auth);
  const auth=permission(f.file);
  const log={states:{waiting:{state:"approved",key:"old"}},events:[]};
  const scan=()=>scanJournal(auth,f.queue,new Map(),f.sessions,f.io,new Set(),new Map(),log,new Map());
  const readFile=fs.readFileSync;
  const seen=[];
  fs.readFileSync=function(path,...args){
    if (path===child.brief) seen.push(path);
    return readFile.call(this,path,...args);
  };
  syncBuiltinESMExports();
  try {
    const candidates=scan();
    assert.ok(candidates.has(ready.id));
    assert.ok(!candidates.has(child.id));
    assert.equal(log.states.waiting.state,"dependencies");
    assert.deepEqual(seen,[]);
    parent.status="landed";
    write(child.brief,{});
    assert.ok(!scan().has(child.id));
    assert.equal(log.states.waiting.state,"unverified");
    assert.deepEqual(seen,[child.brief]);
    assert.equal(log.events.some(e=>e.id===child.id),false);
  } finally {
    fs.readFileSync=readFile;
    syncBuiltinESMExports();
  }
});
test("background journal proves the same landed followup parent as the full owner", t=>{
  const f=fixture(t,false);
  const parent=f.accepted("parent");
  const child=f.accepted("sibling");
  child.depends_on=[parent.id];
  f.worker("sibling").followup_of=parent.worker_id;
  const consumer=f.job("next",{deps:[parent.id],approved:false});
  write(f.file,f.queue);
  write(f.file+".wake.json",f.auth);
  write(join(f.dir,"index.json"),f.index);
  const auth=permission(f.file);
  function scan(special) {
    const log={states:{},events:[]};
    scanJournal(auth,f.queue,new Map(),f.sessions,f.io,special,new Map(),log,new Map(),[consumer]);
    return log;
  }
  const foreground=scan(new Set([parent.id]));
  assert.equal(foreground.states.next.state,"qa",JSON.stringify(foreground.states.next));
  assert.deepEqual(scan(undefined),foreground);
  f.worker("sibling").followup_of=null;
  assert.equal(scan(undefined).states.next.reason,"dependency_unverified");
});

test("journal shares only matching terminal CROSS replies within one scan", t=>{
  const f=fixture(t,false);
  const {w}=manual(f,{local:true});
  for(let i=0;i<7;i++)f.job("child"+i,{deps:["manual"]});
  write(f.file,f.queue);
  write(f.file+".wake.json",f.auth);
  write(join(f.dir,"index.json"),f.index);
  const auth=permission(f.file);
  function scan(cache){
    const log={states:{},events:[]};
    f.reads.length=0;
    const result=scanJournal(auth,f.queue,new Map(),f.sessions,f.io,new Set(["manual"]),new Map(),log,cache);
    assert.equal(result.size,7);
    return {reads:f.reads.length,log};
  }
  const baseline=scan(undefined),fast=scan(new Map());
  assert.equal(baseline.reads,7);
  assert.equal(fast.reads,1);
  assert.deepEqual(fast.log,baseline.log);
  assert.equal(scan(new Map()).reads,1);
  const snapshot=f.io.snapshot;
  let calls=0;
  f.io.snapshot=(...args)=>{
    const data=snapshot(...args);
    // SQL snapshot and its confirmation must see identical bytes. After
    // the first consumer, a new footprint must force another CLI read.
    if (++calls>2) data.workers.find(row=>row.id===w.id).revision=2;
    return data;
  };
  assert.equal(scan(new Map()).reads,2);
});
test("rolling exact probe reuses the checked projection for inspection, never for create",async t=>{
  const f=await signedGraph(t,false,"reservation",true);
  const decision=await f.publish();
  assert.equal(decision.ok,true,JSON.stringify(decision));
  const w=f.worker("manual");
  const cli=f.io.cli,timeline=[];
  f.io.cli=(tool,args)=>{
    if(tool==="get_worker" && args.task_id===w.id)timeline.push("parent");
    if(tool==="get_worker" && args.task_id==="probe-consumer")timeline.push("probe");
    if(tool==="create_worker")timeline.push("create");
    return cli(tool,args);
  };
  const outcome=await f.dispatch(f.starts[0]);
  assert.deepEqual(f.calls,["consumer"],JSON.stringify([outcome,timeline]));
  const first=timeline.indexOf("probe"),create=timeline.indexOf("create");
  assert.ok(first>0 && create>first,JSON.stringify(timeline));
  // Two independent handoff checks precede the journal and create checks.
  assert.equal(timeline.filter((x,i)=>i<create && x==="parent").length,4,JSON.stringify(timeline));
  assert.ok(timeline.slice(first+1,create).includes("parent"));
});

test("rolling exact probe cannot use the journal reply at create if a parent verdict changes",async t=>{
  const f=await signedGraph(t,false,"reservation",true);
  assert.equal((await f.publish()).ok,true);
  const cli=f.io.cli;
  let probes=0,changed=false;
  f.io.cli=(tool,args)=>{
    const reply=cli(tool,args);
    if(tool==="get_worker" && args.task_id==="probe-consumer")probes++;
    if(tool==="get_worker" && args.task_id==="worker-manual" && probes>=3) {
      changed=true;
      return {...reply,result:{...reply.result,acceptance:null}};
    }
    return reply;
  };
  await f.dispatch(f.starts[0]);
  assert.equal(changed,true);
  assert.deepEqual(f.calls,[]);
  assert.equal(f.row("consumer").worker_id,undefined);
});

test("one slow stale probe cannot starve an exact CROSS approval on every owner tick",async t=>{
  const f=fixture(t,false);
  f.job("old",{probe:true});
  await f.run();
  assert.deepEqual(f.calls,["probe:old","old"]);
  f.queue.deferred_probes=f.state().deferred_probes;
  f.queue.tasks.pop();
  f.workers.pop();
  f.calls.length=0;
  const {w}=manual(f,{local:true});
  f.job("old",{deps:["manual"],probe:true});
  f.register("old",{qa_key:"0".repeat(64)});
  f.job("exact",{deps:["manual"]});
  // Charge more than one foreground slice for the parent, without a wall clock race.
  let now=0;
  t.mock.method(performance,"now",()=>now);
  const cli=f.io.cli;
  f.io.cli=(tool,args)=>{
    if(tool==="get_worker" && args.task_id===w.id)now+=300;
    return cli(tool,args);
  };
  await f.run();
  assert.deepEqual(f.calls,["exact"]);
  assert.equal(f.row("old").worker_id,undefined);
  assert.equal(f.row("exact").worker_id,"worker-exact");
});

test("a reserved CROSS candidate cannot consume foreground proof work ahead of an independent coder",async t=>{
  const f=fixture(t,false);
  const {w}=manual(f,{local:true});
  const held=f.accepted("held");
  f.events.pop();
  for (const row of [held,f.worker("held")]) {
    delete row.landed_at; delete row.landed_head; delete row.landed_branch;
  }
  held.phase=held.status="done";
  f.job("blocked",{deps:["manual"],owned:"held.txt"});
  f.job("independent");
  const times=[];
  const cli=f.io.cli;
  f.io.cli=(tool,args)=>{
    if (tool==="get_worker" && args.task_id===w.id) times.push("reserved");
    if (tool==="create_worker") times.push(args.id);
    return cli(tool,args);
  };
  await f.run();
  assert.deepEqual(f.calls,["independent"]);
  assert.equal(times[0],"independent",JSON.stringify(times));
  assert.equal(f.row("blocked").worker_id,undefined);
});

test("a missing CROSS approval never delays an independent worker",async t=>{
  const f=fixture(t,false);
  const {project,w}=manual(f);
  f.job("consumer",{deps:["manual"],approved:false});
  const doc={version:1,queue:f.file,id:"consumer",depends_on:["manual"],dependency_projects:[project]};
  write(join(f.file+".approvals","consumer.graph.json"),doc);
  f.job("independent");
  const timeline=[];
  const cli=f.io.cli;
  f.io.cli=(tool,args)=>{
    if(tool==="get_worker" && args.task_id===w.id)timeline.push("manual");
    if(tool==="create_worker")timeline.push(args.id);
    return cli(tool,args);
  };
  await f.run();
  assert.deepEqual(f.calls,["independent"]);
  assert.equal(f.row("consumer").worker_id,undefined);
  assert.ok(!timeline.includes("manual") || timeline.indexOf("manual")>timeline.indexOf("independent"));
});
test("CROSS ignores unrelated valid entries, rejects malformed index and consumed row drift",t=>{
  const f=fixture(t,false);
  manual(f,{local:true});
  f.job("child",{deps:["manual"]});
  write(f.file,f.queue);
  write(f.file+".wake.json",f.auth);
  const auth=permission(f.file);
  function state(){
    write(join(f.dir,"index.json"),f.index);
    const log={states:{},events:[]};
    scanJournal(auth,f.queue,new Map(),f.sessions,f.io,new Set(["manual"]),new Map(),log,new Map());
    return log.states.child;
  }
  const before=state();
  assert.equal(before.state,"approved");
  const other={id:"other",worker_id:"worker-other",run:2,sha256:"a".repeat(64)};
  f.index.entries.unshift(other);
  assert.deepEqual(state(),before);
  other.run=-1;
  assert.equal(state().state,"dependencies");
  other.run=2;
  f.index.entries.at(-1).sha256="8".repeat(64);
  assert.equal(state().state,"dependencies");
});

for(const variant of ["valid","extra","verdict","no review","receipt","no control"]) {
  test("legacy blocked with exact host event and independent evidence: "+variant,async t=>{
    const f=fixture(t,false,true);
    const {task,w}=manual(f,{local:true,blocked:true});
    const {stale,...saved}=w.acceptance_results;
    w.acceptance_results={...saved,started_at:"2026-10-14T00:00:00Z",finished_at:"2026-10-14T00:00:01Z"};
    task.result={workerId:w.id,run:1,ok:false,acceptance:structuredClone(w.acceptance_results)};
    const receipt=f.events.find(e=>e.event_type==="supervisor.acceptance");
    receipt.payload={type:receipt.event_type,...structuredClone(w.acceptance_results)};
    const review=f.events.find(e=>e.event_type==="lead.note");
    if(variant!=="no review")review.event_type=review.payload.type="lead.review_ok";
    if(variant==="extra")task.result.blocked=false;
    if(variant==="verdict")task.result.acceptance.started_at="2026-10-13T00:00:00Z";
    if(variant==="receipt")receipt.payload.checks[0].exit_code=2;
    if(variant==="no control")f.index.entries=[];
    f.job("child",{deps:["manual"]});
    f.job("other");
    await f.run();
    assert.deepEqual(f.calls,variant==="valid" ? ["child","other"] : ["other"]);
    assert.deepEqual(f.row("manual"),task);
  });
}

import {reconcileControl} from "../queue-owner.mjs";
import {proveGraph} from "../queue-cross.mjs";
import {queueGate} from "../queue-state.mjs";

for(const kind of ["unrelated","ancestor","integration","branch","preparation","legacy","tree","reverted","missing receipt","dirty contract","blocked","active"]) {
  test("autonomous historical checkout cannot freeze future unrelated work: "+kind,async t=>{
    const f=fixture(t,false);
    const {task:prior,path}=manual(f,{local:true,repeat:true,blocked:kind==="blocked"});
    const row=f.job("fresh",{owned:"manual.txt",deps:kind==="ancestor"?[prior.id]:[]});
    if(kind==="integration")row.integration_depends_on=[prior.id];
    write(f.file,f.queue);
    write(f.file+".wake.json",f.auth);
    write(join(f.dir,"index.json"),f.index);
    const auth=permission(f.file);
    const plan=read(row.brief);
    const approval=f.docs.get(row.id);
    if(kind!=="legacy")f.io.automation={mode:kind==="preparation"?"prepare":"auto",root:()=>({branch:kind==="branch"?"dev":"main"})};
    if(kind==="dirty contract")plan.sandbox.network_access=true;
    if(kind==="missing receipt")write(path,{changed:true});
    if(kind==="active")f.worker("manual").claimed=1;
    f.projects.get(f.cwd).answer=args=>{
      if(args.includes("--raw") && args.includes(newer) && args.includes(head))return {status:0,stdout:change("manual.txt")};
      if(kind==="tree" && args.includes(newer+"^{tree}"))return {status:0,stdout:head};
      if(kind==="reverted" && args[0]==="merge-base" && args.includes(newer) && args.includes(head))return {status:1,stdout:""};
    };
    const project=()=>proveGraph(f.file,f.queue,row,plan,approval,head,f.io,auth);
    if(kind!=="unrelated"){ assert.throws(project);return; }
    const proof=project();
    assert.equal(proof.parents.length,1);
    assert.equal(proof.parents[0].decision.checked_head,newer);
    assert.equal(proof.targets[0].head,head);
    proof.confirm();
    write(path,{changed:true});
    assert.throws(()=>proof.confirm());
  });
}
for(const variant of ["ok","no proof","wrong run","changed evidence"])test("verified control projection into owner: "+variant,async t=>{
  const f=fixture(t,false);
  const {task,path}=manual(f,{local:true,blocked:true});
  const child=f.job("child",{deps:["manual"]});
  const original=structuredClone(task);
  if(variant==="wrong run")f.index.entries[0].run++;
  if(variant==="no proof")f.index.entries=[];
  write(f.file,f.queue);
  write(f.file+".wake.json",f.auth);
  write(join(f.dir,"index.json"),f.index);
  const auth=permission(f.file);
  const project=()=>proveGraph(f.file,f.queue,child,read(child.brief),f.docs.get(child.id),head,f.io,auth);
  const key=variant==="ok" ? project().key : null;
  let committed=0;
  const owner={check(){}};
  const save=()=>{
    if(variant==="changed evidence")write(path,{changed:true});
    queueGate(f.file,()=>{write(f.file,f.queue);committed++});
  };
  const install=()=>reconcileControl(auth,f.queue,owner,f.io,save,new Map());
  if(variant==="changed evidence")assert.throws(install);
  else install();
  if(variant!=="ok"){
    assert.equal(committed,0);
    assert.deepEqual(f.row("manual"),original);
    return;
  }
  install();
  assert.equal(committed,1);
  assert.equal(f.row("manual").status,"landed");
  assert.deepEqual(f.row("manual").result,original.result);
  assert.equal(project().key,key);
  f.queue.tasks.find(t=>t.id==="manual").event_id++;
  assert.throws(project);
});

test("persistent reader forwards only exact get_worker queries, without caching or retrying replies",async()=>{
  const {selectRead}=await import("../queue-read-channel.mjs");
  const args={task_id:"job",include:["status","preflight"]};
  const calls=[];
  const submit=(id,lane,part)=>{
    calls.push([id,lane,part]);
    return ()=>calls.length;
  };
  assert.equal(selectRead("get_worker",args,submit)(),1);
  assert.equal(selectRead("get_worker",args,submit)(),2);
  assert.equal(selectRead("get_worker",{...args,include:["status","result"]},submit)(),3);
  assert.deepEqual(calls,[["job",0,"preflight"],["job",0,"preflight"],["job",0,"result"]]);
  for(const tool of ["create_worker","preflight_worker","resume_worker"])assert.equal(selectRead(tool,args,submit),undefined);
  for(const invalid of [{...args,limit:1},{...args,include:["status","prompt"]},
    {...args,include:["result"]},{...args,include:["result","status"]},{...args,task_id:null}]){
    assert.equal(selectRead("get_worker",invalid,submit),undefined);
  }
  assert.equal(calls.length,3);
  let attempts=0;
  const fail=selectRead("get_worker",args,()=>()=>{attempts++;throw Error("invalid response");});
  assert.throws(fail,/invalid response/);
  assert.equal(attempts,1);
});

test("cold landing receipts share a single immutable diff batch, with exact paths and no trust across roots",t=>{
  const root=fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(),"check-landing-raw-")));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const run=(...args)=>{
    const r=git(root,args);
    assert.equal(r.status,0,r.stderr);
    return r.stdout.trim();
  };
  const commit=msg=>{
    run("add","-A");
    run("-c","user.name=test","-c","user.email=test@invalid","-c","commit.gpgsign=false",
      "commit","-q","-m",msg);
    return run("rev-parse","HEAD");
  };
  run("init","-q","-b","main");
  const file="a file.txt",other="и.txt";
  fs.writeFileSync(join(root,file),"old");
  const base=commit("base");
  const ids=["coder-a","coder-b"];
  run("checkout","-qb","worker/"+ids[0]);
  fs.writeFileSync(join(root,file),"new");
  const a=commit("first");
  run("checkout","-qb","worker/"+ids[1],base);
  fs.writeFileSync(join(root,other),"independent");
  const b=commit("second");
  run("checkout","-q","main");
  fs.writeFileSync(join(root,file),"new");
  fs.writeFileSync(join(root,other),"independent");
  const head=commit("together");
  const rows=ids.map(id=>({id,project_root:root,base_commit:base,landed_head:head}));
  const calls=[];
  const io={git:(cwd,args,...rest)=>{calls.push(args);return git(cwd,args,...rest);}};
  const batch=landingBatch(root,io,new Map(),ids,rows);
  assert.deepEqual(batch.manual(ids[0],{base,worker:a,head},rows[0]),[file]);
  assert.deepEqual(batch.manual(ids[1],{base,worker:b,head},rows[1]),[other]);
  batch.finish();
  assert.equal(calls.filter(args=>args.includes("diff-tree")).length,1);
  assert.equal(calls.filter(args=>args.includes("diff") && args.includes("--raw")).length,0);
  // Same checkpoint and base but target omitted one user's work.
  const wrong=landingBatch(root,io,new Map(),ids,rows);
  assert.throws(()=>wrong.manual(ids[1],{base,worker:b,head:a},rows[1]));
  // Git may hit an output limit. No partial batch can certify any member.
  let clipped=0;
  const fallback=landingBatch(root,{git(cwd,args,...rest){
    if(args.includes("diff-tree")){clipped++;return {status:0,stdout:Buffer.from(a+"\0:")};}
    return git(cwd,args,...rest);
  }},new Map(),ids,rows);
  assert.deepEqual(fallback.manual(ids[1],{base,worker:b,head},rows[1]),[other]);
  fallback.finish();
  assert.equal(clipped,1);
});

test("batch reads exact commit edges once, never mixing unrelated tips or guessing missing parents",t=>{
  const root=fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(),"check-cross-dag-")));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const run=(...args)=>{
    const r=git(root,args);
    assert.equal(r.status,0,r.stderr);
    return r.stdout.trim();
  };
  run("init","-q","-b","main");
  function commit(message){
    run("-c","user.name=test","-c","user.email=test@invalid","-c","commit.gpgsign=false",
      "commit","--allow-empty","-q","-m",message);
    return run("rev-parse","HEAD");
  }
  const base=commit("root"),a=commit("main");
  run("checkout","-qb","other",base);
  const b=commit("sibling");
  run("checkout","-q","main");
  run("-c","user.name=test","-c","user.email=test@invalid","-c","commit.gpgsign=false",
    "merge","-q","--no-ff","other","-m","join");
  const head=run("rev-parse","HEAD");
  const calls=[];
  const io={git:(cwd,args,binary,input)=>{
    calls.push(args[0]); return git(cwd,args,binary,input);
  }};
  const tip=landingBatch(root,io,new Map(),["left","right"]);
  for(const [from,to] of [[base,head],[a,head],[b,head],[base,a],[base,b]]){
    assert.equal(tip.call(["merge-base","--is-ancestor",from,to]),"");
  }
  assert.equal(calls.filter(x=>x==="merge-base").length,0);
  assert.equal(calls.filter(x=>x==="rev-list").length,1);
  // All three lookups are immutable and in the just-read DAG. Keep the
  // first parent in Git order, even when HEAD has two parents.
  const revs=calls.filter(x=>x==="rev-parse").length;
  assert.equal(tip.call(["rev-parse",head+"^"]),a);
  assert.equal(tip.call(["rev-parse",b+"^"]),base);
  assert.equal(tip.call(["rev-parse",head+"^{tree}"]),run("rev-parse",head+"^{tree}"));
  assert.equal(calls.filter(x=>x==="rev-parse").length,revs);
  assert.throws(()=>tip.call(["rev-parse",base+"^"]));
  assert.equal(calls.filter(x=>x==="rev-parse").length,revs+1);
  assert.throws(()=>tip.call(["merge-base","--is-ancestor",a,b]));
  assert.throws(()=>tip.call(["merge-base","--is-ancestor",head,a]));
  assert.equal(calls.filter(x=>x==="merge-base").length,2);
  tip.finish();
  const broken=landingBatch(root,{git:(cwd,args,...rest)=>args[0]==="rev-list"?
    {status:0,stdout:head+" "+base+"\n"+base+" corrupt\n"}:git(cwd,args,...rest)},new Map(),["left","right"]);
  assert.throws(()=>broken.call(["merge-base","--is-ancestor",base,head]));
});

test("publication forwards the batch stdin of manual CROSS through the HEAD fence",async t=>{
  const f=await signedGraph(t,false,"reservation");
  fs.mkdirSync(join(f.cwd,".git"));
  const git=f.publication.git;
  let batches=0,deltas=0,walks=0;
  f.publication.git=(cwd,args,binary,input)=>{
    if(args.includes("--first-parent"))deltas++;
    if(args[0]==="rev-list" && args.includes("--format=%H%x20%T%x20%P")){
      walks++;
      assert.ok(input.trim().split("\n").includes(head));
      // Truncated history is a hint only; all missing edges need real probes.
      return {status:0,stdout:head+" "+tree+"\n"};
    }
    if(args[0]==="for-each-ref") return {status:0,stdout:"refs/heads/worker/worker-manual "+checkpoint};
    if(args[0]==="config") return {status:0,stdout:"core.filemode=false"};
    if(args[0]==="cat-file"){
      batches++;
      if(!input?.trim())return {status:0,stdout:""};
      const lines=input.trim().split("\n").map(id=>id.includes(":") ? tree+" tree" : id+" commit");
      return {status:0,stdout:lines.join("\n")};
    }
    return git(cwd,args,binary,input);
  };
  const reply=await f.publish();
  assert.ok(batches>=2,"object availability must be checked again");
  assert.equal(walks,batches,"each proof needs a fresh walk");
  assert.equal(reply.delivered,true,JSON.stringify(reply));
  assert.equal(f.starts.length,1);
  assert.equal(deltas,1,"the same immutable change should be read only once");
});

test("publication refuses disappearing objects even after a warm first pass",async t=>{
  const f=await signedGraph(t,false,"source");
  fs.mkdirSync(join(f.source,".git"));
  const git=f.publication.git;
  let batches=0,deltas=0;
  f.publication.git=(cwd,args,binary,input)=>{
    if(args.includes("--first-parent"))deltas++;
    if(args[0]==="for-each-ref")return {status:0,stdout:"refs/heads/worker/worker-manual "+checkpoint};
    if(args[0]==="config")return {status:0,stdout:"core.filemode=false"};
    if(args[0]==="cat-file" && args[1].startsWith("--batch-check")){
      batches++;
      if(batches===2)return {status:0,stdout:checkpoint+" missing"};
      return {status:0,stdout:input.trim().split("\n").map(id=>id.includes(":") ? tree+" tree" : id+" commit").join("\n")};
    }
    return git(cwd,args,binary,input);
  };
  const result=await f.publish();
  assert.equal(result.ok,false);
  assert.equal(batches,2);
  assert.equal(deltas,1);
  assert.equal(f.starts.length,0);
  assert.equal(fs.existsSync(f.approval(f.id)),false);
  assert.equal(fs.existsSync(f.path),true);
});

for (const phase of ["draining","held"]) test("base "+phase+" defers idle CROSS only; active, probe and other project stay observable",async t=>{
  const {journalScheduler:scheduler}=await import("../queue-owner.mjs");
  const {permission}=await import("../queue-wake.mjs");
  const f=fixture(t,false);
  manual(f,{local:true});
  f.job("idle",{deps:["manual"]});
  f.job("liveProbe",{deps:["manual"],probe:true});
  const active=f.job("active");
  Object.assign(active,{worker_id:"worker-active",status:"running",run:1});
  f.auth.bindings.push({cwd:f.source,session_id:"source-session",policy_revision:0});
  f.job("neighbor",{path:f.source});
  f.queue.auto_bases=[{cwd:f.cwd,phase}];
  f.queue.deferred_probes=[{id:"liveProbe",state:"probing",probe_id:"actual-probe"}];
  write(f.file,f.queue);write(f.file+".wake.json",f.auth);write(join(f.dir,"index.json"),f.index);
  const auth=permission(f.file);
  const s=scheduler(auth,f.io),owner={check(){}};
  t.after(()=>s.cancel());
  const update=()=>s.update(f.queue,new Map(),f.sessions,owner,new Set(["manual"]),new Map());
  const states=()=>read(join(f.file+".qa",auth.versionHash+".events")).states;
  assert.ok(update().has("neighbor"));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(states().active.worker_id,"worker-active");
  assert.equal(states().liveProbe.state,"approved");
  assert.equal(states().idle,undefined);
  f.queue.auto_bases=[];
  update();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(states().idle.state,"approved");
});

test("real Git project tip reads root, object and local reference once per boundary",async t=>{
  const root=fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(),"exact git tip ")));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const run=(...args)=>{
    const r=git(root,args);
    assert.equal(r.status,0,r.stderr);
    return r.stdout.trim();
  };
  run("init","-q","-b","topic/primary");
  const commit=msg=>run("-c","user.name=test","-c","user.email=test@invalid","-c","commit.gpgsign=false",
    "commit","--allow-empty","-q","-m",msg);
  commit("base");
  const head=run("rev-parse","HEAD");
  const {default:cp}=await import("node:child_process");
  const original=cp.spawnSync,calls=[];
  let replacement;
  try {
    cp.spawnSync=(exe,args,options)=>{
      if(args[0]==="-C" && args[1]===root) {
        calls.push(args.slice(2));
        if(replacement)return {status:0,stdout:replacement,stderr:""};
      }
      return original(exe,args,options);
    };
    syncBuiltinESMExports();
    const expected=["rev-parse","--show-toplevel","HEAD","--symbolic-full-name","HEAD"];
    const tip=projectTip(root,{});
    assert.equal(tip.head,head);
    assert.equal(tip.branch,"topic/primary");
    assert.deepEqual(calls,[expected]);
    commit("advanced");
    calls.length=0;
    assert.notEqual(projectTip(root,{git}).head,head);
    assert.deepEqual(calls,[expected]);
    for (const ref of ["HEAD","refs/tags/other","refs/heads/","refs/heads/main\nextra"]){
      replacement=root+"\n"+head+"\n"+ref+"\n";
      assert.throws(()=>projectTip(root,{}),/landing_branch_mismatch/);
    }
    replacement=undefined;
    const custom=[];
    projectTip(root,{git:(cwd,args)=>{custom.push(args);return git(cwd,args);}});
    assert.deepEqual(custom,[["rev-parse","HEAD"],["branch","--show-current"],["rev-parse","--show-toplevel"]]);
    run("checkout","--detach","-q",head);
    assert.throws(()=>projectTip(root,{}),/landing_branch_mismatch/);
  } finally {
    cp.spawnSync=original;
    syncBuiltinESMExports();
  }
});
