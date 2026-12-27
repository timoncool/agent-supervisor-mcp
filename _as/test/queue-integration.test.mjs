import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import childProcess, { spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { lookupBaseActivity } from "../queue-state.mjs";
import { scopedGit, snapshot } from "../queue-wake.mjs";

const uiReads=["frontend/package.json","frontend/tests/uiScale.test.ts","frontend/src/lib/api.ts",
  "frontend/tests/noHardcodedText.test.ts","frontend/tests/hubPrivacy.test.ts","frontend/tests/problemReportDialog.test.tsx"];
const cargoReads=["Cargo.toml","crates/sample-server/Cargo.toml","crates/speech-text/Cargo.toml","Cargo.lock",
  "desktop/src-tauri/Cargo.lock"];

function repository(_t) {
  const root=fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(),"ff-")));
  const cwd=join(root,"project");
  fs.mkdirSync(cwd);
  const env={PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,TEMP:root,TMP:root,
    GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:join(root,"empty"),GIT_OPTIONAL_LOCKS:"0",
    GIT_AUTHOR_NAME:"Synthetic",GIT_AUTHOR_EMAIL:"test@example.invalid",
    GIT_COMMITTER_NAME:"Synthetic",GIT_COMMITTER_EMAIL:"test@example.invalid"};
  function call(dir,...args) {
    const result=spawnSync("git",["-c","core.hooksPath="+join(root,"empty"),...args],
      {cwd:dir,env,windowsHide:true,encoding:"utf8"});
    assert.equal(result.status,0,result.stderr);
    return result.stdout.trim();
  }
  const git=(...args)=>call(cwd,...args);
  git("init","-q","-b","main");
  fs.writeFileSync(join(cwd,".gitignore"),"ignored\nfrontend/node_modules/\n");
  fs.writeFileSync(join(cwd,"source"),"initial\n");
  fs.writeFileSync(join(cwd,"common"),"immutable\n");
  for (const path of ["part0.txt","CHANGELOG.md","frontend/tests/example.test.ts","file",...uiReads,...cargoReads]) {
    fs.mkdirSync(dirname(join(cwd,path)),{recursive:true});
    fs.writeFileSync(join(cwd,path),path+"\n");
  }
  for (const path of ["part0.txt","file"]) fs.writeFileSync(join(cwd,path),"old\n");
  git("add",".");
  git("commit","-qm","base");
  const seed=git("rev-parse","HEAD");
  fs.writeFileSync(join(cwd,"unrelated"),"new\n");
  git("add","unrelated");
  git("commit","-qm","descendant");
  const old={head:git("rev-parse","HEAD"),tree:git("rev-parse","HEAD^{tree}")};
  function checkout(id) {
    const tree=join(root,id);
    git("worktree","add","-q","-b","worker/"+id,tree,old.head);
    return tree;
  }
  return {root,cwd,seed,old,checkout,git,call,env};
}

import { generateKeyPairSync, sign, createHash } from "node:crypto";
import { queueOwner } from "../queue-owner.mjs";
import { applyIntegration, finishIntegration, integrationStatus, reserveIntegration, holdBase,
  releaseBase, notifyLanding } from "../queue-refill.mjs";
import { policy } from "../routing.mjs";
import { buildRuntimeContract, runtimeContractHash } from "../../src/domain/worker-preflight.js";

const hash=bytes=>createHash("sha256").update(bytes).digest("hex");
const write=(path,value)=>{
  const bytes=JSON.stringify(value);
  fs.writeFileSync(path+".tmp",bytes);
  fs.renameSync(path+".tmp",path);
  return hash(bytes);
};
const read=path=>JSON.parse(fs.readFileSync(path));
const commands=["node --version"];
const checks={run:1,configured:true,passed:true,status:"passed",commands,checks:[{command:commands[0],exit_code:0}]};
const slash=path=>path.replaceAll("\\","/");
const executorPid=process.pid+10,hostPid=process.pid+11,foreignPid=process.pid+12,absentPid=process.pid+13;
const runStarted="2026-10-01T00:00:00Z";

function sqlTransport(root,workers,events) {
  const database=join(root,"temp.sqlite");
  const db=new DatabaseSync(database);
  const columns=["id","worker","project_root","session_id","session_policy_revision","status","phase","run_count",
    "base_commit","exit_code","attention_reason","acceptance","acceptance_results","landed_at","landed_head",
    "landed_branch","followup_of","worktree_path","guard_policy","owned_paths","input_context","pid","run_host_pid","started_at"];
  db.exec("CREATE TABLE tasks("+columns.join(",")+");"+
    "CREATE TABLE runs(id PRIMARY KEY,task_id,attempt,worktree_path,branch,base_sha,run_status,started_at,finished_at);"+
    "CREATE TABLE run_claims(task_id,token,owner_pid);"+
    "CREATE TABLE task_events(id,seq,task_id,run_id,actor,event_type,payload);"+
    "CREATE TABLE sessions(id,approval_state,policy_revision);"+
    "INSERT INTO sessions VALUES ('primary','approved',0),('service','approved',0),('outside','approved',0)");
  const insert=db.prepare("INSERT INTO tasks VALUES("+columns.map(()=>"?").join(",")+")");
  const run=db.prepare("INSERT INTO runs VALUES(?,?,?,?,?,?,?,?,?)");
  const claim=db.prepare("INSERT INTO run_claims VALUES(?,?,?)");
  const event=db.prepare("INSERT INTO task_events VALUES(?,?,?,?,?,?,?)");
  let version;
  return {
    snapshot(ids,sessions,roots) {
      const next=JSON.stringify([workers,events]);
      if (version!==next) {
        db.exec("BEGIN; DELETE FROM tasks; DELETE FROM runs; DELETE FROM run_claims; DELETE FROM task_events");
        for (const row of workers) {
          insert.run(...columns.map(name=>row[name] ?? null));
          const checks=JSON.parse(row.acceptance_results);
          const testing=row.status==="completed" && checks?.status==="running";
          if(row.worktree_path && row.status==="completed" && !testing) {
            event.run(10000+workers.indexOf(row),1,row.id,"run-"+row.id+"-"+row.run_count,
              "supervisor","supervisor.acceptance",row.acceptance_results);
          }
          if (row.worktree_path) run.run("run-"+row.id+"-"+row.run_count,row.id,row.run_count,
            row.worktree_path,"worker/"+row.id,row.base_commit,testing ? "running" : row.status,runStarted,
            testing || row.status==="running" ? null : "2026-10-01T00:00:01Z");
          for (let i=0;i<row.claim_count;i++) claim.run(row.id,"synthetic-"+i,row.claim_owner_pid);
        }
        for (const e of events) event.run(e.id,e.seq,e.task_id,e.run_id,e.actor,e.event_type,e.payload);
        db.exec("COMMIT");
        version=next;
      }
      return snapshot(ids,sessions,roots,database);
    },
    lookupBaseActivity:(cwd,portfolio)=>lookupBaseActivity(cwd,portfolio,database),
    currentRun:id=>db.prepare("SELECT * FROM runs WHERE task_id=?").get(id),
    close:()=>db.close()
  };
}

function portfolio(t,count=1,external=false,futureTest=false) {
  const f=repository(t);
  const {root,cwd,checkout,call,old,env}=f;
  const file=join(root,"queue.json");
  const dir=file+".integration-requests";
  fs.mkdirSync(dir);
  fs.mkdirSync(file+".approvals");
  const {model,effort}=policy.roles.standard;
  const session_id="primary";
  const service=checkout("service");
  const cache=join(cwd,"frontend","node_modules"),target=join(root,"target");
  fs.mkdirSync(cache);
  fs.mkdirSync(target);
  const auth={version:1,enabled:true,epoch:"epoch",queue:file,independentFlow:true,
    primary_session_id:session_id,linked_session_id:"service",bindings:[{session_id,policy_revision:0,cwd},
      {session_id:"service",policy_revision:0,cwd:service,task_ids:["service-only"]}]};
  const {privateKey,publicKey}=generateKeyPairSync("ed25519");
  write(join(dir,"control.json"),{version:1,queue:file,policy_sha256:write(file+".wake.json",auth),
    public_key:publicKey.export({type:"spki",format:"pem"})});
  const tasks=[],workers=[],members=[],events=[],starts=[],probes=[],active=[];
  const build=checkout("build");
  const makeRow=(id,status,worktree_path,guard_policy)=>({
    id,worker:"codex",project_root:cwd,session_id,session_policy_revision:0,status,
    worktree_path,guard_policy,started_at:runStarted,base_commit:old.head,run_count:1,followup_of:null,attention_reason:null,
    phase:status==="running" ? "coding" : null,exit_code:status==="running" ? null : 0,
    acceptance:JSON.stringify(commands),acceptance_results:status==="running" ? null : JSON.stringify(checks),
    claim_count:Number(status==="running"),claimed:Number(status==="running"),
    claim_owner_pid:status==="running" ? process.pid : null});
  for (const id of [...Array.from({length:count},(_,i)=>"part"+i),"UX-HELP","UX-MONITOR"]) {
    const live=id.startsWith("UX");
    const worker_id="job-"+id;
    const worktree=checkout(worker_id);
    const brief=join(root,id+".json");
    const ui=id==="part0" || id==="UX-HELP";
    const owned_paths=[id+".txt"];
    const paths=ui ? ["common","frontend/tests/example.test.ts",...uiReads] : ["common",...cargoReads];
    if (id==="part0") paths.push("part0.txt");
    const read_paths=[...paths,"file"].sort();
    const allowed=ui ? ["node --version","npm --version","npm.cmd --prefix frontend test -- --pool=threads tests/uiScale.test.ts",
      "Get-Content -Raw -LiteralPath frontend/src/lib/api.ts",
      "npm.cmd --prefix frontend test -- --pool=threads tests/noHardcodedText.test.ts tests/hubPrivacy.test.ts tests/problemReportDialog.test.tsx",
      "npm.cmd --prefix frontend test -- --pool=threads tests/example.test.ts",
      "Get-Content -Raw -Encoding utf8 -LiteralPath file","git diff --check"] :
      ["rustc --version","cargo --version","cargo tree --locked --offline -p sample-server --depth 0",
        "cargo test --locked --offline --target-dir "+slash(target)+
        " -p sample-server --lib -- module::tests::","git diff --exit-code -- Cargo.toml Cargo.lock",
        "cargo test --locked --offline --target-dir "+slash(target)+
        " -p sample-server --lib -- engines::acpp::tests:: engines::tts_host::tests::",
        "git diff --exit-code -- "+cargoReads.join(" "),"git diff --check"];
    const setup=ui ? {links:[{path:"frontend/node_modules",source:live ? "frontend/node_modules" : slash(cache)}]} : undefined;
    if (futureTest && id==="UX-HELP") {
      owned_paths.push("frontend/tests/future.test.tsx");
      allowed.push("npm.cmd --prefix frontend test -- --pool=threads tests/uiScale.test.ts tests/future.test.tsx");
    }
    const writable_roots=ui ? [] : [slash(target)];
    const plan={id,runner:"codex",cwd:slash(cwd),model,session:{id:session_id,policy_revision:0},owned_paths,
      context:{files:paths.map(path=>({path:slash(join(cwd,path))}))},sandbox:{mode:"workspace-write",network_access:false,
        allowed_commands:allowed,writable_roots},workspace:{kind:"git_worktree",base_ref:old.head,setup},
      acceptance:{commands:allowed}};
    const brief_sha256=write(brief,plan);
    const approval_sha256=write(join(file+".approvals",id+".json"),{id,queue:file,cwd,brief,brief_sha256,
      approved:true,runner:"codex",model,context_sha256:paths.map(path=>hash(fs.readFileSync(join(cwd,path)))),
      depends_on:[],owned_paths,writable_roots,refresh:{allow_descendant:true,probe_commands:[allowed[0]],
        inputs:[{path:slash(join(cwd,"file")),sha256:hash("old\n")}]},
      base_ref:old.head,acceptance:plan.acceptance});
    const guard_policy=JSON.stringify({allowedCommands:allowed,networkAccess:false,writableRoots:writable_roots.map(p=>join(p)),
      workspaceKind:"git_worktree",workspace:{kind:"git_worktree",source_root:cwd,execution_root:worktree,
        base_commit:old.head,branch:"worker/"+worker_id}});
    const row=makeRow(worker_id,live ? "running" : "completed",worktree,guard_policy);
    const acceptance={...checks,commands:allowed,checks:allowed.map(command=>({command,exit_code:0}))};
    const files=plan.context.files.map(({path})=>({path,sha256:hash(fs.readFileSync(path))}));
    Object.assign(row,{owned_paths:JSON.stringify(owned_paths.map(p=>join(cwd,p))),
      input_context:JSON.stringify({context:live ? files : {files}}),pid:live ? foreignPid : null,
      run_host_pid:live ? process.pid : null,
      acceptance:JSON.stringify(allowed),acceptance_results:live ? null : JSON.stringify(acceptance)});
    if (id==="UX-HELP") Object.assign(row,{pid:executorPid,run_host_pid:hostPid,claimed:0,claim_count:0,claim_owner_pid:null});
    workers.push(row);
    const task={id,worker_id,cwd:slash(cwd),runner:"codex",model,owned_paths,read_paths,brief,depends_on:[],package_hash:brief_sha256,
      status:live ? "running" : "done",phase:live ? "coding" : "done",run:1,base_commit:old.head,acceptance:plan.acceptance};
    tasks.push(task);
    task.read_paths=[...read_paths,...read_paths.map(p=>join(p))];
    if (live) {
      if (ui) fs.symlinkSync(cache,join(worktree,"frontend","node_modules"),"junction");
      active.push(row);
      continue;
    }
    task.result={workerId:worker_id,run:1,ok:true,acceptance};
    for (const where of [worktree,build]) fs.writeFileSync(join(where,owned_paths[0]),id+"\n");
    call(worktree,"add",".");
    call(worktree,"commit","-qm",id);
    if (ui) fs.symlinkSync(cache,join(worktree,"frontend","node_modules"),"junction");
    members.push({id,worker_id,run:1,base_commit:old.head,checkpoint:call(worktree,"rev-parse","HEAD"),
      approval_sha256,guard_sha256:hash(guard_policy),read_paths,owned_paths,resources:[],lane:null,integration_depends_on:[]});
  }
  fs.writeFileSync(join(build,"CHANGELOG.md"),"Reviewed release\n");
  call(build,"add",".");
  call(build,"commit","-qm","integrated");
  const candidate={head:call(build,"rev-parse","HEAD"),tree:call(build,"rev-parse","HEAD^{tree}")};
  const suite=[...new Set(tasks.filter(t=>t.status==="done").flatMap(t=>t.acceptance.commands))];
  const document={version:1,kind:"reserve",id:"batch",queue:file,epoch:"epoch",session_id,policy_revision:0,
    cwd,branch:"main",old,candidate,members,reads:[...new Set(members.flatMap(m=>m.read_paths))].sort(),
    documentation:["CHANGELOG.md"],writes:[...members.flatMap(m=>m.owned_paths),"CHANGELOG.md"].sort(),
    resources:["read:cache"],checks:{...checks,...candidate,commands:suite,checks:suite.map(command=>({command,exit_code:0})),
      final:true,independent:true}};
  function publish(name,body) {
    const signature=sign(null,Buffer.from(JSON.stringify(body)),privateKey).toString("base64");
    return write(join(dir,name+".json"),{body,signature});
  }
  const reserve=()=>reserveIntegration(file,document.id,publish(document.id,document));
  const decide=({owner,lease,request_sha256},kind="apply")=>publish(document.id+".decision",
    {version:1,owner,lease,request_sha256,request:document,kind});
  function land(row,head=candidate.head) {
    Object.assign(row,{status:"completed",phase:null,exit_code:0,claimed:0,claim_owner_pid:null,claim_count:0,
      landed_at:"2026-10-01T00:00:00Z",landed_branch:"main",landed_head:head});
    events.push({id:20000+events.length+1,seq:2,event_type:"supervisor.landed",actor:"supervisor",task_id:row.id,
      run_id:"run-"+row.id+"-1",payload:JSON.stringify({head,branch:"main",type:"supervisor.landed",
        landed_at:row.landed_at,source:"git_land",target:row.project_root})});
  }
  const outside=makeRow("foreign","running",null,null);
  outside.session_id="outside";
  const foreign={id:"foreign",cwd,worker_id:outside.id,runner:"codex",status:"running",run:1,owned_paths:["z"],
    session_id:"outside",resources:["write:cache"],base_commit:old.head,acceptance:{commands}};
  if (external) { tasks.push(foreign); workers.push(outside); }
  function retire() {
    foreign.cwd=outside.project_root=checkout("outside");
    outside.acceptance_results=JSON.stringify(checks);
    land(outside,old.head);
    Object.assign(foreign,{status:"landed",phase:"landed",landed_head:old.head,result:{run:1,workerId:outside.id}});
  }
  function dependent() {
    const id="child",brief=join(file+".approvals","..",id+".json");
    const owned_paths=["new.txt"],depends_on=["part0"];
    const plan={id,cwd,session:{id:session_id},runner:"codex",model,reasoning_effort:effort,worker_profile:"standard",
      goal:{objective:"child"},title:id,task:"verify node --version",owned_paths,
      workspace:{kind:"git_worktree",base_ref:old.head},sandbox:{mode:"workspace-write",allowed_commands:commands,
        network_access:false},acceptance:{commands},context:{files:[],contracts:[]}};
    write(join(file+".approvals",id+".json"),{approved:true,id,queue:file,cwd,brief,brief_sha256:write(brief,plan),
      runner:"codex",model,owned_paths,depends_on,base_ref:old.head,acceptance:{commands},context_sha256:[],
      refresh:{allow_descendant:true,probe_commands:commands,inputs:[]}});
    tasks.push({id,cwd,brief,runner:"codex",model,status:"pending",owned_paths,depends_on});
  }
  const queue={active:true,provider_limits:{codex:8},maxAwaitingLead:3,tasks};
  const created=Promise.withResolvers();
  function refreshUI() {
    const index=tasks.findIndex(task=>task.id==="UX-HELP");
    const {id,cwd,brief,owned_paths,read_paths}=tasks[index];
    workers.splice(workers.indexOf(active[0]),1);
    tasks[index]={id,cwd,brief,owned_paths,read_paths,runner:"codex",model,status:"pending",depends_on:[]};
    const plan=read(brief);
    plan.workspace.base_ref=f.seed;
    Object.assign(plan,{title:id,goal:{objective:id},task:plan.acceptance.commands.join("\n"),
      reasoning_effort:effort,worker_profile:"standard"});
    const path=join(file+".approvals",id+".json");
    write(path,{...read(path),base_ref:f.seed,brief_sha256:write(brief,plan)});
  }
  let preflight;
  const io={
    ...sqlTransport(root,workers,events),
    git:scopedGit(env,["-c","core.hooksPath="+join(root,"empty")]),
    absent:pid=>![process.pid,executorPid,hostPid,foreignPid].includes(pid),
    cli(tool,args) {
      if (tool==="preflight_worker") {
        probes.push(args.workspace.base_ref);
        const id="fresh";
        const contract=buildRuntimeContract({projectRoot:cwd,baseCommit:args.workspace.base_ref,sandbox:"workspace-write",
          ownedPaths:args.owned_paths.map(path=>join(cwd,path)),allowedCommands:args.sandbox.allowed_commands,
          networkAccess:false,writableRoots:[],context:args.context.files,contracts:[],
          workspaceSetup:args.workspace.setup ? {links:[{path:"frontend/node_modules",source:cache}],
            commands:[],submodules:false} : null,runner:"codex"});
        preflight={task_id:id,status:{id,status:"completed",worker:"codex",project_root:cwd,
          base_commit:args.workspace.base_ref,model,reasoning_effort:effort,run_count:1},
          preflight:{task_id:id,terminal:true,status:"passed",contract,contract_hash:runtimeContractHash(contract),
            failed_commands:[],probes:[{command:commands[0],executed:true,passed:true,exit_code:0,status:"completed"}]}};
        return {id};
      }
      if (tool==="create_worker") {
        starts.push(args.workspace.base_ref);
        const w=args.id==="UX-HELP" ? active[0] : makeRow("created","running",null,null);
        w.base_commit=args.workspace.base_ref;
        workers.push(w);
        created.resolve();
        return {id:w.id,base_commit:w.base_commit,run_count:1};
      }
      assert.equal(tool,"get_worker");
      if (args.task_id==="fresh") return preflight;
      const row=workers.find(w=>w.id===args.task_id);
      const {id,status,run_count,base_commit,exit_code,worktree_path}=row;
      return {task_id:id,status:{id,status,run_count,base_commit,project_root:row.project_root,worktree_path,
        pid:row.pid,run_host_pid:row.run_host_pid,session_id:row.session_id,session_policy_revision:row.session_policy_revision},result:{
        task_id:id,status,run_count,base_commit,exit_code,worktree_path,
        acceptance:{...JSON.parse(row.acceptance_results),configured:true,commands:JSON.parse(row.acceptance)},
        landed:row.landed_at ? {head:row.landed_head,branch:"main",at:row.landed_at} : undefined}};
    }
  };
  let runner,controller;
  async function stop() {
    controller.abort();
    return runner;
  }
  async function start() {
    if (!fs.existsSync(file)) write(file,queue);
    controller=new AbortController();
    const ready=Promise.withResolvers();
    const watcher=fs.watch(root,()=>{
      if (fs.existsSync(file+".dispatcher.lock") && read(file).independent_flow) ready.resolve();
    });
    runner=queueOwner(["--queue",file],{...io,signal:controller.signal});
    try {
      await Promise.race([ready.promise,runner.then(result=>assert.fail(JSON.stringify(result)))]);
    } finally { watcher.close(); }
  }
  t.after(async()=>{ if (runner) await stop(); io.close(); fs.rmSync(root,{recursive:true,force:true}); });
  return {...f,document,workers,tasks,active,file,io,start,stop,land,decide,reserve,dependent,retire,
    created,starts,probes,dir,candidate,cache,target,service,refreshUI};
}

const timeout={timeout:120000};
test("real descendant admission keeps H0 approval, re-probes H1 and keeps both H1 workers through FF",timeout,async t=>{
  const f=portfolio(t,1,false,true);
  f.refreshUI();
  await f.start();
  await f.created.promise;
  const approval=read(join(f.file+".approvals","UX-HELP.json"));
  const task=read(f.file).tasks.find(row=>row.id==="UX-HELP");
  assert.equal(approval.base_ref,f.seed);
  assert.notEqual(f.seed,f.old.head);
  assert.deepEqual(f.probes,[f.old.head]);
  assert.equal(task.admission.base_ref,f.old.head);
  assert.equal(task.base_commit,f.old.head);
  assert.equal(task.admission.preflight_id,"fresh");
  assert.ok(!task.read_paths.some(p=>slash(p).endsWith("future.test.tsx")));
  const ready=await f.reserve();
  assert.equal(ready.stage,"ready",JSON.stringify(ready));
  const result=await applyIntegration(f.file,ready.lease,f.decide(ready));
  assert.equal(result.stage,"applied_waiting_receipts",JSON.stringify(result));
  assert.equal(f.git("rev-parse","HEAD"),f.candidate.head);
  for (const w of f.active) assert.equal(f.call(w.worktree_path,"rev-parse","HEAD"),f.old.head);
  assert.deepEqual(read(join(f.file+".approvals","UX-HELP.json")),approval);
});

test("eight verified patches, two isolated coders, one explicit apply; receipt barrier precedes fresh probe",timeout,async t=>{
  const f=portfolio(t,8,true);
  f.retire();
  f.dependent();
  await f.start();
  const {file,candidate,old}=f;
  const lease=await f.reserve();
  assert.equal(lease.stage,"ready",JSON.stringify(lease));
  assert.equal(lease.decision,"missing");
  assert.equal(f.git("rev-parse","HEAD"),old.head);
  assert.equal(read(file).independent_flow.free,6);
  assert.equal(read(file).independent_flow.held.find(r=>r.id==="foreign").reason,"external_landed");
  await assert.rejects(applyIntegration(file,lease.lease,"0".repeat(64)));
  await assert.rejects(finishIntegration(file,"wrong"));
  const decision=f.decide(lease);
  const replies=await Promise.all([applyIntegration(file,lease.lease,decision),applyIntegration(file,lease.lease,decision)]);
  for (const reply of replies) assert.equal(reply.stage,"applied_waiting_receipts",JSON.stringify(reply));
  assert.equal(f.git("rev-parse","HEAD"),candidate.head);
  assert.equal(fs.readFileSync(join(f.cwd,"part0.txt"),"utf8"),"part0\n");
  assert.equal(fs.readFileSync(join(f.cwd,"CHANGELOG.md"),"utf8"),"Reviewed release\n");
  assert.equal(f.git("reflog","show","--format=%H","main").split("\n").filter(h=>h===candidate.head).length,1);
  for (const w of f.active) {
    assert.equal(f.call(w.worktree_path,"rev-parse","HEAD"),old.head);
    assert.equal(read(file).tasks.find(task=>task.worker_id===w.id).base_commit,old.head);
  }
  assert.equal(read(file).independent_flow.free,6);
  assert.deepEqual(f.probes,[]);
  const cancelled=f.decide(lease,"cancel");
  await assert.rejects(applyIntegration(file,lease.lease,cancelled));
  f.decide(lease);
  for (const w of f.workers.slice(0,7)) {
    f.land(w);
    if (w.id==="job-part0") fs.unlinkSync(join(w.worktree_path,"frontend","node_modules"));
    f.git("worktree","remove",w.worktree_path);
  }
  assert.equal(notifyLanding(f.workers[0].id,f.root,f.io),1);
  const partial=await finishIntegration(file,lease.lease);
  assert.equal(partial.receipts,7);
  assert.equal(partial.stage,"applied_waiting_receipts");
  assert.deepEqual(f.probes,[]);
  assert.deepEqual(f.starts,[]);
  f.land(f.workers[7]);
  f.git("worktree","remove",f.workers[7].worktree_path);
  assert.equal(notifyLanding(f.workers[7].id,f.root,f.io),1);
  assert.equal((await finishIntegration(file,lease.lease)).stage,"finished");
  await f.created.promise;
  assert.deepEqual(f.probes,[candidate.head]);
  assert.deepEqual(f.starts,[candidate.head]);
  assert.equal(f.git("rev-parse","worker/job-part0"),f.document.members[0].checkpoint);
  assert.equal(fs.existsSync(f.workers[0].worktree_path),false);
});

test("full hold drains; a scoped request cannot bypass it",timeout,async t=>{
  const f=portfolio(t,1,true);
  await f.start();
  const held=await holdBase(f.file,f.cwd);
  assert.equal(held.phase,"draining");
  await assert.rejects(releaseBase(f.file,f.cwd,"other"));
  assert.equal((await f.reserve()).reason,"base_reserved");
});

test("external writer holds independently and cannot grant control; cancel once",timeout,async t=>{
  const f=portfolio(t,1,true);
  await f.start();
  const status=await f.reserve();
  assert.equal(status.stage,"draining");
  assert.equal(status.reason,"resource_conflict");
  const wrong=f.decide({...status,owner:"x"},"cancel");
  await assert.rejects(applyIntegration(f.file,status.lease,wrong));
  const apply=f.decide(status);
  const cancel=f.decide(status,"cancel");
  const racing=await Promise.allSettled([applyIntegration(f.file,status.lease,apply),
    applyIntegration(f.file,status.lease,cancel)]);
  assert.equal(racing[0].status,"rejected");
  assert.equal(racing[1].value.stage,"cancelled");
  assert.equal((await applyIntegration(f.file,status.lease,cancel)).stage,"cancelled");
  await assert.rejects(applyIntegration(f.file,status.lease,f.decide(status)));
  assert.equal(f.git("rev-parse","HEAD"),f.old.head);
});

test("approval, claim and control drift cannot consume an evaluated lease",timeout,async t=>{
  const f=portfolio(t);
  await f.start();
  const ready=await f.reserve();
  assert.equal(ready.stage,"ready",JSON.stringify(ready));
  const decision=f.decide(ready);
  f.workers[0].claim_count=1;
  const changed=await applyIntegration(f.file,ready.lease,decision);
  assert.equal(changed.stage,"draining");
  f.workers[0].claim_count=0;
  const path=join(f.dir,"batch.decision.json");
  fs.appendFileSync(path," ");
  await assert.rejects(applyIntegration(f.file,ready.lease,decision));
  fs.appendFileSync(join(f.file+".approvals","part0.json")," ");
  assert.equal((await integrationStatus(f.file,"batch")).stage,"draining");
  assert.equal(f.git("rev-parse","HEAD"),f.old.head);
});

test("real SQLite: detached checks keep junction and target; known reads do not conflict with reads",timeout,async t=>{
  const f=portfolio(t);
  const [ui,cargo]=f.active;
  Object.assign(ui,{status:"completed",phase:null,pid:absentPid,run_host_pid:process.pid,claim_count:0,claim_owner_pid:null,
    acceptance_results:JSON.stringify({run:1,status:"running",supervisor_pid:process.pid})});
  f.tasks.find(t=>t.worker_id===ui.id).resources=["read:cache"];
  await f.start();
  const first=await f.reserve();
  assert.equal(first.stage,"ready",JSON.stringify(first));
  assert.equal(read(f.file).independent_flow.parked,1);
  assert.equal((await applyIntegration(f.file,first.lease,f.decide(first,"cancel"))).stage,"cancelled");
  for (const [id,path] of [["junction",join(f.cache,".vite")],["cargo",join(f.target,"debug")]]) {
    f.document.id=id;
    f.document.resources=["read:"+path];
    const blocked=await f.reserve();
    assert.equal(blocked.reason,"shared_conflict",JSON.stringify(blocked));
    assert.equal((await applyIntegration(f.file,blocked.lease,f.decide(blocked,"cancel"))).stage,"cancelled");
  }
  assert.equal(cargo.claim_count,1);
  assert.equal(f.git("rev-parse","HEAD"),f.old.head);
});

function checkoutGuard(f) {
  const index=join(f.cwd,".git","index");
  const bytes=fs.readFileSync(index);
  const sha256=hash(bytes);
  return step=>{
    assert.equal(f.git("rev-parse","HEAD"),f.old.head,step);
    const actual=fs.readFileSync(index);
    assert.equal(hash(actual),sha256,step);
    assert.deepEqual(actual,bytes,step);
    assert.equal(fs.existsSync(index+".lock"),false,step);
  };
}

test("warm signed status reuses only Git objects and still rejects missing objects and moved checkpoints",timeout,async t=>{
  const f=portfolio(t);
  await f.start();
  const unchanged=checkoutGuard(f);
  const calls=[];
  const original=spawnSync;
  const observed=t.mock.method(childProcess,"spawnSync",(file,args,options)=>{
    if (file==="git" && args.includes("core.ignoreStat=false")) calls.push(args);
    return original(file,args,options);
  });
  syncBuiltinESMExports();
  async function measure() {
    calls.length=0;
    const status=await f.reserve();
    assert.equal(status.stage,"ready",JSON.stringify(status));
    const count=command=>calls.filter(args=>args.includes(command)).length;
    return {total:calls.length,trees:count("ls-tree"),deltas:count("diff-tree"),refs:count("--verify")};
  }
  try {
    const cold=await measure();
    const warm=await measure();
    t.diagnostic(JSON.stringify({cold,warm}));
    assert.deepEqual(cold,{total:warm.total+3,trees:1,deltas:2,refs:1});
    assert.deepEqual(warm,{total:cold.total-3,trees:0,deltas:0,refs:1});
    f.git("config","integration.synthetic","changed");
    assert.deepEqual(await measure(),cold);
    const member=f.document.members[0];
    const id=f.git("rev-parse",member.checkpoint+":part0.txt");
    const blob=join(f.cwd,".git","objects",id.slice(0,2),id.slice(2));
    fs.renameSync(blob,blob+".saved");
    const missing=await integrationStatus(f.file,"batch");
    assert.equal(missing.stage,"draining");
    assert.equal(missing.reason,"object_unavailable");
    await assert.rejects(applyIntegration(f.file,missing.lease,f.decide(missing)));
    unchanged();
    fs.renameSync(blob+".saved",blob);
    assert.equal((await integrationStatus(f.file,"batch")).stage,"ready");
    const ref="refs/heads/worker/"+member.worker_id;
    f.git("update-ref",ref,f.old.head,member.checkpoint);
    const moved=await integrationStatus(f.file,"batch");
    assert.equal(moved.stage,"draining");
    assert.equal(moved.reason,"member_checkout_changed");
    unchanged();
    f.git("update-ref",ref,member.checkpoint,f.old.head);
    assert.equal((await integrationStatus(f.file,"batch")).stage,"ready");
    assert.equal(f.git("rev-parse","HEAD"),f.old.head);
  } finally {
    observed.mock.restore();
    syncBuiltinESMExports();
  }
});

async function isolationChecks(f) {
  const unchanged=checkoutGuard(f);
  const ready=await f.reserve();
  assert.equal(ready.stage,"ready",JSON.stringify(ready));
  unchanged();
  return {
    unchanged,
    async held(reason,taskId) {
      const status=await integrationStatus(f.file,"batch");
      assert.equal(status.lease,ready.lease);
      assert.equal(status.stage,"draining",JSON.stringify(status));
      assert.equal(status.reason,reason);
      const {recovery_holds}=read(f.file);
      if (taskId) {
        assert.equal(reason,"base_reserved");
        assert.deepEqual(recovery_holds,[{id:taskId,reason:"attempt_unverified"}]);
      } else assert.ok(!recovery_holds?.length);
      unchanged();
    },
    async restored() {
      const status=await integrationStatus(f.file,"batch");
      assert.equal(status.lease,ready.lease);
      assert.equal(status.stage,"ready",JSON.stringify(status));
      assert.ok(!read(f.file).recovery_holds?.length);
      unchanged();
    }
  };
}

for (const key of ["pid","run_host_pid"]) {
  test("unclaimed UX-HELP requires a live and unchanged "+key+" matching get_worker",timeout,async t=>{
    const f=portfolio(t);
    const [ui]=f.active;
    const cli=f.io.cli;
    let mismatch=false,reported;
    f.io.cli=(tool,args)=>{
      const reply=cli(tool,args);
      if (args.task_id===ui.id) {
        if (mismatch) reply.status[key]=foreignPid;
        reported=reply.status[key];
      }
      return reply;
    };
    await f.start();
    const check=await isolationChecks(f);
    assert.notEqual(ui.pid,ui.run_host_pid);
    assert.equal(ui.claim_count,0);
    assert.deepEqual({...f.io.currentRun(ui.id)},{id:"run-"+ui.id+"-1",task_id:ui.id,attempt:1,
      worktree_path:ui.worktree_path,branch:"worker/"+ui.id,base_sha:f.old.head,run_status:"running",
      started_at:runStarted,finished_at:null});
    const previous=ui[key];
    const sql=()=>f.io.lookupBaseActivity(f.cwd,true).find(row=>row.id===ui.id);
    assert.equal(reported,previous);
    assert.equal(f.io.absent(previous),false);
    assert.equal(f.io.absent(foreignPid),false);
    assert.equal(f.io.absent(absentPid),true);
    mismatch=true;
    await check.held("base_reserved","UX-HELP");
    assert.equal(sql()[key],previous);
    assert.equal(reported,foreignPid);
    mismatch=false;
    await check.restored();
    for (const value of [0,absentPid,foreignPid]) {
      ui[key]=value;
      if (value===foreignPid) await check.held("attempt_changed");
      else await check.held("base_reserved","UX-HELP");
      assert.equal(sql()[key],value);
      assert.equal(reported,value);
      ui[key]=previous;
      await check.restored();
      assert.equal(sql()[key],previous);
      assert.equal(reported,previous);
    }
  });
}

for (const group of ["context","contract"]) {
  // Each held -> restored round trip goes through the live owner, hash
  // verification and Git. Keep the same per-scenario deadline rather than
  // spending the last scenario's time in four preceding negative cases.
  test("changed "+group+" evidence cannot prove active checkout isolation",async t=>{
    const f=portfolio(t);
    const [ui]=f.active;
    const context=JSON.parse(ui.input_context).context;
    const guard=JSON.parse(ui.guard_policy);
    const patches=group==="context" ? [
      {input_context:JSON.stringify({context:context.slice(0,-1)})},
      {input_context:JSON.stringify({context:[...context].reverse()})},
      {input_context:JSON.stringify({context:[...context.slice(0,-1),{path:context.at(-1).path}]})},
      {input_context:JSON.stringify({context:[...context.slice(0,-1),{...context.at(-1),sha256:"0".repeat(64)}]})},
      {input_context:JSON.stringify({context:{files:[]}})}
    ] : [
      {owned_paths:JSON.stringify(["outside"])},
      {guard_policy:JSON.stringify({...guard,allowedCommands:["npm run build"]})},
      {guard_policy:JSON.stringify({...guard,networkAccess:true})},
      {guard_policy:JSON.stringify({...guard,writableRoots:[f.cwd]})}
    ];
    let check;
    await t.test("reserve the verified baseline",timeout,async ()=>{
      await f.start();
      check=await isolationChecks(f);
    });
    assert.ok(check);
    const names=group==="context" ? ["missing input","reordered","missing hash","wrong hash","wrong shape"]
      : ["changed writes","changed commands","network access","changed roots"];
    assert.equal(names.length,patches.length);
    for (const [i,patch] of patches.entries()) {
      await t.test(names[i],timeout,async ()=>{
        const previous={...ui};
        try {
          Object.assign(ui,patch);
          await check.held(group+"_changed");
        } finally {
          Object.assign(ui,previous);
        }
        await check.restored();
      });
    }
  });
}

test("changed attempt, input bytes and junction are never treated as isolation",timeout,async t=>{
  const f=portfolio(t);
  const [ui]=f.active;
  await f.start();
  const index=join(f.cwd,".git","index");
  const originalIndex=hash(fs.readFileSync(index));
  const originalGit=spawnSync;
  const changes=[];
  const observed=t.mock.method(childProcess,"spawnSync",(file,args,options)=>{
    const result=originalGit(file,args,options);
    if (file==="git" && options.cwd===f.cwd && hash(fs.readFileSync(index))!==originalIndex)
      changes.push(args.join(" "));
    return result;
  });
  syncBuiltinESMExports();
  t.after(()=>{
    observed.mock.restore();
    syncBuiltinESMExports();
    assert.deepEqual(changes.slice(0,1),[],"first Git command with a changed index");
  });
  const check=await isolationChecks(f);
  const original=f.workers[0];
  original.run_count=2;
  await check.held("base_reserved","part0");
  const sql=f.io.lookupBaseActivity(f.cwd,true).find(row=>row.id===original.id);
  assert.equal(sql.run_count,2);
  assert.equal(f.io.currentRun(original.id).attempt,2);
  assert.equal(sql.check_run,1);
  original.run_count=1;
  await check.restored();
  assert.equal(f.io.currentRun(original.id).attempt,1);
  for (const name of [uiReads.at(-1),"file"]) {
    const path=join(f.cwd,name);
    const saved=fs.readFileSync(path);
    const modified=fs.statSync(path).mtimeMs/1000-60;
    fs.writeFileSync(path,"changed\n");
    await check.held("dirty_checkout");
    check.unchanged("before diff --name-only "+name);
    assert.equal(f.git("-c","diff.autoRefreshIndex=false","diff","--name-only","--",name),name);
    check.unchanged("after diff --name-only "+name);
    assert.equal(f.git("status","--porcelain=v1","--untracked-files=all"),"M "+name);
    check.unchanged("before restoring "+name);
    fs.writeFileSync(path,saved);
    check.unchanged("after restoring "+name);
    fs.utimesSync(path,modified,modified);
    check.unchanged("before integration-status "+name);
    await check.restored();
    check.unchanged("after integration-status "+name);
  }
  const link=join(ui.worktree_path,"frontend","node_modules");
  fs.unlinkSync(link);
  fs.symlinkSync(f.target,link,"junction");
  await check.held("link_changed");
  assert.equal(fs.realpathSync.native(link),f.target);
  fs.unlinkSync(link);
  fs.symlinkSync(f.cache,link,"junction");
  await check.restored();
});

test("last guarded snapshot sees new claim and retains intent without ref retry or cancellation",timeout,async t=>{
  const f=portfolio(t);
  const lookup=f.io.lookupBaseActivity;
  let injected=false;
  f.io.lookupBaseActivity=(cwd,portfolio)=>{
    if (fs.existsSync(join(f.cwd,".git","HEAD.lock")) && !injected) {
      injected=true;
      f.workers[0].claim_count=1;
      f.workers[0].claim_owner_pid=process.pid;
    }
    return lookup(cwd,portfolio);
  };
  await f.start();
  const lease=await f.reserve();
  assert.equal(lease.stage,"ready",JSON.stringify(lease));
  const decision=f.decide(lease);
  assert.equal((await applyIntegration(f.file,lease.lease,decision)).stage,"uncertain");
  assert.ok(injected);
  assert.equal(f.git("rev-parse","HEAD"),f.old.head);
  assert.equal(fs.readFileSync(join(f.cwd,"part0.txt"),"utf8"),"old\n");
  await assert.rejects(applyIntegration(f.file,lease.lease,f.decide(lease,"cancel")));
  f.decide(lease);
  await f.stop();
  await f.start();
  const restored=await integrationStatus(f.file,"batch");
  assert.equal(restored.stage,"uncertain");
  assert.notEqual(restored.lease,lease.lease);
  await assert.rejects(applyIntegration(f.file,lease.lease,decision));
  assert.equal((await applyIntegration(f.file,restored.lease,decision)).stage,"uncertain");
  assert.equal(f.git("rev-parse","HEAD"),f.old.head);
});

test("owner restart after apply revalidates cleaned worker branch and receipt; old lease is inert",timeout,async t=>{
  const f=portfolio(t);
  await f.start();
  const lease=await f.reserve();
  const decision=f.decide(lease);
  const applied=await applyIntegration(f.file,lease.lease,decision);
  assert.equal(applied.stage,"applied_waiting_receipts",JSON.stringify(applied));
  await f.stop();
  await f.start();
  const restored=await integrationStatus(f.file,"batch");
  assert.equal(restored.stage,"applied_waiting_receipts");
  assert.notEqual(restored.owner,lease.owner);
  await assert.rejects(finishIntegration(f.file,lease.lease));
  assert.equal((await finishIntegration(f.file,restored.lease)).receipts,0);
  const w=f.workers[0];
  f.land(w);
  fs.unlinkSync(join(w.worktree_path,"frontend","node_modules"));
  f.git("worktree","remove",w.worktree_path);
  assert.equal(notifyLanding(w.id,f.root,f.io),1);
  assert.equal(notifyLanding(w.id,f.root,f.io),1);
  assert.equal((await finishIntegration(f.file,restored.lease)).stage,"finished");
  assert.equal(f.git("reflog","show","--format=%H","main").split("\n").filter(h=>h===f.candidate.head).length,1);
});

test("failure after ref commit does not replay; a new owner requires the exact landed checkpoint",timeout,async t=>{
  const f=portfolio(t);
  const lookup=f.io.lookupBaseActivity;
  let failed=false;
  f.io.lookupBaseActivity=(cwd,portfolio)=>{
    if (!failed && fs.readFileSync(join(f.cwd,".git","refs","heads","main"),"utf8").trim()===f.candidate.head) {
      failed=true;
      throw Error("after_commit");
    }
    return lookup(cwd,portfolio);
  };
  await f.start();
  const lease=await f.reserve();
  const decision=f.decide(lease);
  const response=await applyIntegration(f.file,lease.lease,decision);
  assert.equal(response.stage,"uncertain",JSON.stringify(response));
  assert.ok(failed);
  assert.equal(f.git("rev-parse","HEAD"),f.candidate.head);
  await f.stop();
  await f.start();
  const restored=await integrationStatus(f.file,"batch");
  assert.equal(restored.stage,"uncertain");
  assert.equal((await applyIntegration(f.file,restored.lease,decision)).stage,"uncertain");
  assert.equal((await finishIntegration(f.file,restored.lease)).receipts,0);
  const w=f.workers[0];
  f.land(w);
  assert.equal(notifyLanding(w.id,f.root,f.io),1);
  assert.equal((await finishIntegration(f.file,restored.lease)).stage,"finished");
  assert.equal(f.git("reflog","show","--format=%H","main").split("\n").filter(h=>h===f.candidate.head).length,1);
});
