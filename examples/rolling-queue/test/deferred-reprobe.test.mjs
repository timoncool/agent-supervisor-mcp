import "./isolate.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { exclusiveQueue, saveQueue } from "../queue-state.mjs";
import { preflightFromBrief } from "../brief-tools.mjs";
import { policy } from "../routing.mjs";
import { promoteBatch, promoteRequest, recheckAdmission } from "../deferred-admission.mjs";
import { advanceDeferredProbe, inspectDeferredProbe, pollDeferredProbe, probeStarter } from "../deferred-reprobe.mjs";
import { buildRuntimeContract, runtimeContractHash } from "../../../src/domain/worker-preflight.js";

const bytes = path=>fs.readFileSync(path);
const read = path=>JSON.parse(bytes(path));
const write = (path,data)=>fs.writeFileSync(path,JSON.stringify(data));
const hash = path=>createHash("sha256").update(bytes(path)).digest("hex");
const base = "a".repeat(40), next = "b".repeat(40), later = "c".repeat(40), landed = "d".repeat(40);
const {model,effort} = policy.roles.standard;

function fixture(t, {seed=false,refresh=true,head=base}={}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(),"reprobe-")));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const cwd = join(root,"project"), support = join(root,"support"), source = join(root,"source");
  const gitDir = join(root,"worktree-git"), file = join(cwd,"queue.json");
  for (const path of [cwd,support,source,gitDir,file+".approvals"]) fs.mkdirSync(path);
  const approval = join(file+".approvals","child.json"), brief = join(cwd,"brief.json");
  const context = join(cwd,"context.txt"), additional = join(cwd,"extra input.txt");
  const external = join(root,"external.txt"), prior = join(cwd,"prior.txt");
  for (const path of [context,additional,external,prior]) fs.writeFileSync(path,"input bytes");
  const commands = ["node --version","git rev-parse HEAD"];
  const plan = {
    title:"child",task:"Implement child\nnode --test check.mjs",goal:{objective:"child objective"},
    runner:"codex",model,reasoning_effort:effort,worker_profile:"standard",cwd,
    owned_paths:["future.txt"],depends_on:["parent-worker"],limits:{timeout_ms:90000},
    workspace:{kind:"git_worktree",base_ref:base,setup:{links:[{path:"deps",source}]}},
    sandbox:{mode:"workspace-write",network_access:false,writable_roots:[support],
      allowed_commands:[...commands,'Get-Content -Raw -LiteralPath "'+additional+'"']},
    context:{files:[{path:context,sha256:hash(context)},{path:external}],contracts:["contract"]},
    acceptance:{commands:["node --test check.mjs"],timeout_ms:30000}
  };
  if (seed) plan.preflight_id = "seed-probe";
  write(brief,plan);
  const approved = {id:"child",approved:true,queue:file,brief,brief_sha256:hash(brief),base_ref:base,
    preflight_id:plan.preflight_id,cwd,runner:"codex",model,depends_on:["parent"],owned_paths:plan.owned_paths,
    writable_roots:[support],acceptance:plan.acceptance,context_sha256:[hash(context),hash(external)]};
  if (refresh) approved.refresh = {allow_descendant:true,probe_commands:commands,
    inputs:[prior,additional].map(path=>({path,sha256:hash(path)}))};
  write(approval,approved);
  const parent = {id:"parent",runner:"codex",cwd,status:"landed",landed_head:landed,worker_id:"parent-worker"};
  const child = {id:"child",runner:"codex",model,status:"deferred",phase:"registered",
    lane:"child-lane",depends_on:["parent"],read_paths:["prior.txt"]};
  write(file,{active:true,maxAwaitingLead:2,provider_limits:{codex:2},tasks:[parent,child]});
  const dependency = {task_id:parent.worker_id,status:{id:parent.worker_id,run_count:1,project_root:cwd},
    result:{task_id:parent.worker_id,status:"completed",exit_code:0,landed:{head:landed,at:"now"},
      acceptance:{configured:true,status:"passed",passed:true,run:1,commands:["check"],
        checks:[{command:"check",exit_code:0}]}}};
  const calls = [], proofs = new Map();
  function proof(id,sha,running) {
    const contract = buildRuntimeContract({projectRoot:cwd,baseCommit:sha,sandbox:"workspace-write",
      ownedPaths:plan.owned_paths.map(path=>join(cwd,path)),allowedCommands:plan.sandbox.allowed_commands,networkAccess:false,
      writableRoots:[support],context:plan.context.files,contracts:plan.context.contracts,
      workspaceSetup:{links:[{path:"deps",source}],commands:[],submodules:false}});
    const reply = {task_id:id,status:{id,worker:"codex",model,reasoning_effort:effort,
      project_root:cwd,base_commit:sha,run_count:1,status:running ? "running" : "completed"},
      preflight:{task_id:id,terminal:!running,status:running ? "running" : "passed",
        contract,contract_hash:runtimeContractHash(contract),failed_commands:[],
        probes:[...commands].sort().map(command=>({command,executed:true,passed:true,exit_code:0,status:"completed"}))}};
    proofs.set(id,reply);
    return reply;
  }
  if (seed) proof(plan.preflight_id,base,false);
  const f = {root,cwd,support,source,gitDir,file,approval,brief,context,additional,external,prior,
    head,plan,commands,dependency,calls,proofs,proof,scope:["context.txt","extra input.txt","future.txt","prior.txt"],
    unmerged:{status:0,stdout:""},cached:{status:0,stdout:""},indexChecks:0};
  const options = {
    land:false,
    admissionGit(project,args) {
      assert.equal(project,cwd);
      const ok = stdout=>({status:0,stdout});
      if (args[0]==="rev-parse") {
        if (args[1]==="HEAD") return ok(f.head+"\n");
        if (args[1]==="--show-toplevel") return ok(cwd);
        if (args[1]==="--absolute-git-dir") return ok(gitDir);
      }
      if (args[0]==="merge-base") {
        assert.deepEqual(args.slice(0,2),["merge-base","--is-ancestor"]);
        assert.ok([base,landed].includes(args[2]));
        assert.equal(args[3],f.head);
        return {status:f.notAncestor===args[2] ? 1 : 0};
      }
      if (args[0]==="ls-files") {
        assert.deepEqual(args,["ls-files","--unmerged","-z"]);
        return f.unmerged;
      }
      if (args[0]==="diff") {
        assert.deepEqual(args,["diff","--cached","--quiet","--no-ext-diff","--ignore-submodules=none",f.head,"--"]);
        f.indexChecks++;
        return f.cached;
      }
      assert.equal(args[0],"--literal-pathspecs");
      if (args[1]==="ls-tree") {
        assert.deepEqual(args,["--literal-pathspecs","ls-tree","-z","--name-only",f.head,"--",f.future]);
        f.absenceChecked=true;
        return ok(f.dirty==="tracked" ? f.future+"\0" : "");
      }
      assert.deepEqual(args.slice(args.indexOf("--")+1).sort(),[...f.scope].sort());
      if (args[1]==="diff") {
        const kind = args.includes("--cached") ? "staged" : args.includes(base) ? "committed" : "working";
        return {status:f.dirty===kind ? 1 : 0,stdout:""};
      }
      assert.equal(args[1],"ls-files");
      return ok(f.dirty==="untracked" && args.includes("--others") ? "future.txt\0" : "");
    },
    readAdmissionWorker({task_id,include}) {
      if (task_id===parent.worker_id) {
        assert.deepEqual(include,["status","result"]);
        return dependency;
      }
      assert.deepEqual(include,["status","preflight"]);
      return proofs.get(task_id);
    },
    startAdmissionProbe:probeStarter((tool,payload)=>{
      calls.push({tool,payload});
      assert.equal(read(file).deferred_probes.at(-1).state,"claimed");
      const id = "fresh-"+calls.length;
      proof(id,payload.workspace.base_ref,true);
      return {id};
    })
  };
  f.options = options;
  f.lock = run=>exclusiveQueue(file,(_,owner)=>{
    const queue = read(file);
    const args = [file,queue,queue.tasks[1],options,owner];
    return run({queue,owner,inspect:()=>inspectDeferredProbe(...args),step:()=>advanceDeferredProbe(...args)});
  });
  f.step = ()=>f.lock(({step})=>step());
  f.inspect = ()=>f.lock(({inspect})=>inspect());
  f.updatePlan = change=>{
    const raw = read(brief);
    change(raw);
    write(brief,raw);
    write(approval,{...read(approval),brief_sha256:hash(brief)});
  };
  return f;
}

test("a historical REBASE_HEAD permits one descendant probe, promotion and slot recheck",async t=>{
  for (const historical of [true,false]) {
    const f=fixture(t,{head:next,seed:true});
    const ref=join(f.gitDir,"REBASE_HEAD");
    const original=bytes(f.approval);
    if (historical) fs.writeFileSync(ref,later+"\n");
    else f.cached={status:1,stdout:""};
    const initial=await f.inspect();
    assert.equal(initial.state,"needs_probe",initial.reason);
    assert.equal((await f.step()).state,"probing");
    assert.equal(f.calls[0].payload.workspace.base_ref,next);
    f.proof("fresh-1",next,false);
    const ready=await f.step();
    assert.equal(ready.state,"ready",ready.reason);
    await f.lock(({queue,owner})=>{
      const snapshots=new Map();
      promoteBatch(f.file,queue,snapshots,ready.request,f.options,owner);
      assert.equal(recheckAdmission(f.file,queue,queue.tasks[1],snapshots,f.options,owner,true),true);
      assert.equal(snapshots.get("child").workspace.base_ref,next);
    });
    assert.equal(f.calls.length,1);
    assert.equal(f.indexChecks>0,historical);
    if (historical) assert.deepEqual(bytes(ref),Buffer.from(later+"\n"));
    assert.deepEqual(bytes(f.approval),original);
  }
});

const conflict="100644 "+base+" 2\toutside.txt\0";

test("active Git operations, ambiguous refs and incomplete index evidence hold before claim",async t=>{
  const cases=[];
  for (const marker of ["rebase-merge","rebase-apply"]) {
    for (const historical of [true,false]) for (const unmerged of [true,false]) {
      cases.push([marker+" ref="+historical+" unmerged="+unmerged,f=>{
        fs.mkdirSync(join(f.gitDir,marker));
        if (unmerged) f.unmerged.stdout=conflict;
      },historical]);
    }
  }
  for (const marker of ["MERGE_HEAD","CHERRY_PICK_HEAD","REVERT_HEAD","sequencer","BISECT_LOG","index.lock"]) {
    cases.push([marker,f=>fs.writeFileSync(join(f.gitDir,marker),base)]);
  }
  for (const dirty of ["working","staged","committed","untracked"]) cases.push([dirty,f=>f.dirty=dirty]);
  for (const value of ["","0".repeat(40)+"\n",later.slice(1),later+"\n\n",later+"\r\n","g".repeat(40),later+" "]) {
    cases.push(["malformed ref",(f,ref)=>fs.writeFileSync(ref,value),false]);
  }
  cases.push(
    ["directory",(f,ref)=>fs.mkdirSync(ref),false],
    ["junction",(f,ref)=>fs.symlinkSync(f.source,ref,"junction"),false],
    ["hardlink",(f,ref)=>{
      const path=join(f.root,"shared");
      fs.writeFileSync(path,later+"\n");
      fs.linkSync(path,ref);
    },false],
    ["unmerged",f=>f.unmerged.stdout=conflict],
    ["unmerged without ref",f=>f.unmerged.stdout=conflict,false],
    ["index lock without ref",f=>fs.writeFileSync(join(f.gitDir,"index.lock"),""),false],
    ["staged outside scope",f=>f.cached.status=1],
    ["missing git dir",f=>fs.rmdirSync(f.gitDir),false],
    ["adapter exception",f=>{
      const git=f.options.admissionGit;
      f.options.admissionGit=(cwd,args)=>{
        if (args[0]==="diff") throw Error("private Git failure");
        return git(cwd,args);
      };
    }]
  );
  for (const check of ["cached","unmerged"]) {
    for (const reply of [undefined,{status:0},{status:128,stdout:""},{status:0,stdout:"private output"},
      {status:0,stdout:"",error:"private failure"}]) cases.push([check+" uncertain",f=>f[check]=reply]);
  }
  for (const [name,change,historical=true] of cases) {
    const f=fixture(t,{head:next});
    const ref=join(f.gitDir,"REBASE_HEAD");
    if (historical) fs.writeFileSync(ref,later+"\n");
    change(f,ref);
    const before=bytes(f.file);
    for (const result of [await f.inspect(),await f.step()]) {
      assert.equal(result.state,"held",name);
      assert.doesNotMatch(result.reason,/private|outside\.txt/);
    }
    assert.equal(f.calls.length,0,name);
    assert.deepEqual(bytes(f.file),before,name);
    if (historical) assert.deepEqual(bytes(ref),Buffer.from(later+"\n"),name);
  }
});

test("a real rebase supersedes a historical ref before claim, after proof, at promotion and at issue",async t=>{
  for (const boundary of ["claim","proof","promote","issue"]) {
    const f=fixture(t,{head:next});
    const ref=join(f.gitDir,"REBASE_HEAD");
    fs.writeFileSync(ref,later+"\n");
    const begin=()=>fs.mkdirSync(join(f.gitDir,"rebase-apply"));
    if (boundary==="claim") {
      const before=bytes(f.file);
      const git=f.options.admissionGit;
      f.options.admissionGit=(cwd,args)=>{
        if (args[1]==="--absolute-git-dir" && f.indexChecks===1) begin();
        return git(cwd,args);
      };
      assert.equal((await f.step()).reason,"integration_in_progress");
      assert.equal(f.calls.length,0);
      assert.deepEqual(bytes(f.file),before);
      continue;
    }
    assert.equal((await f.step()).state,"probing");
    f.proof("fresh-1",next,false);
    if (boundary==="proof") begin();
    const ready=await f.step();
    if (boundary==="proof") {
      assert.equal(ready.state,"held");
      assert.equal(ready.request,undefined);
    } else await f.lock(({queue,owner})=>{
      assert.equal(ready.state,"ready");
      const snapshots=new Map();
      const promote=()=>promoteBatch(f.file,queue,snapshots,ready.request,f.options,owner);
      if (boundary==="promote") {
        begin();
        assert.throws(promote,/integration_in_progress/);
      } else {
        promote();
        begin();
        assert.equal(recheckAdmission(f.file,queue,queue.tasks[1],snapshots,f.options,owner,true),false);
        assert.equal(queue.tasks[1].admission_history[0].reason,"integration_in_progress");
      }
      assert.equal(snapshots.size,0);
    });
    assert.equal((await f.step()).state,"held");
    const queue=read(f.file);
    assert.equal(queue.tasks[1].status,"deferred");
    assert.equal(queue.tasks[1].started_at,undefined);
    assert.deepEqual(queue.deferred_probes.map(p=>[p.probe_id,p.state]),[["fresh-1","passed"]]);
    assert.equal(f.calls.length,1);
    assert.deepEqual(bytes(ref),Buffer.from(later+"\n"));
  }
});

const cargoFiles=["Cargo.toml","Cargo.lock","desktop/src-tauri/Cargo.toml","desktop/src-tauri/Cargo.lock"];
const archive=[
  "cargo update --offline --manifest-path Cargo.toml -p tar@0.4.46 --precise 0.4.47",
  "cargo update --offline --manifest-path desktop/src-tauri/Cargo.toml -p tar@0.4.46 --precise 0.4.47",
  "cargo update --offline --manifest-path Cargo.toml -p zip@9.9.0 --precise 9.10.1",
  "cargo update --offline --manifest-path desktop/src-tauri/Cargo.toml -p zip@9.9.0 --precise 9.10.1",
  "cargo tree --locked --offline --manifest-path Cargo.toml -i zip@9.10.1 --depth 1",
  "cargo tree --locked --offline --manifest-path desktop/src-tauri/Cargo.toml -i zip@9.10.1 --depth 1",
  "cargo tree --locked --offline --manifest-path Cargo.toml -i tar@0.4.47 --depth 1",
  "cargo tree --locked --offline --manifest-path desktop/src-tauri/Cargo.toml -i tar@0.4.47 --depth 1"
];
const runtime=[
  "cargo update --offline --manifest-path Cargo.toml -p libc@0.2.191 --precise 0.2.192",
  "cargo update --offline --manifest-path desktop/src-tauri/Cargo.toml -p libc@0.2.191 --precise 0.2.192",
  "cargo update --offline --manifest-path Cargo.toml -p tokio@1.54.1 --precise 1.55.0",
  "cargo update --offline --manifest-path desktop/src-tauri/Cargo.toml -p tokio@1.54.1 --precise 1.55.0",
  "cargo update --offline --manifest-path Cargo.toml -p tracing@0.1.44 --precise 0.1.45",
  "cargo update --offline --manifest-path desktop/src-tauri/Cargo.toml -p tracing@0.1.44 --precise 0.1.45",
  "cargo update --offline --manifest-path Cargo.toml -p tracing-subscriber@0.3.23 --precise 0.3.24",
  "cargo update --offline --manifest-path desktop/src-tauri/Cargo.toml -p tracing-subscriber@0.3.23 --precise 0.3.24",
  "cargo tree --locked --offline --manifest-path Cargo.toml -i tokio@1.55.0 --depth 1",
  "cargo tree --locked --offline --manifest-path desktop/src-tauri/Cargo.toml -i tokio@1.55.0 --depth 1"
];
const variants=[
  "cargo tree --locked --offline --manifest-path Cargo.toml -i tar@0.4.46 --depth 1",
  "cargo tree --locked --offline --manifest-path Cargo.toml -i tokio@1.54.1 --depth 1",
  "cargo update --offline --manifest-path desktop/src-tauri/Cargo.toml -p tauri-build@2.8.0 --precise 2.8.1",
  "cargo tree --locked --offline --manifest-path desktop/src-tauri/Cargo.toml -i tauri-build@2.8.1",
  "cargo.exe tree --offline --locked --manifest-path Cargo.toml --invert tar@0.4.46 --target all",
  "cargo tree --offline --locked --manifest-path Cargo.toml --package zip@9.9.0 --target x86_64-pc-windows-msvc",
  "cargo update --offline --manifest-path Cargo.toml --package tar@0.4.46 -p zip@9.9.0 --dry-run",
  "cargo update --offline --manifest-path Cargo.toml -p tar --precise 0.4.47",
  "cargo tree --offline --locked --manifest-path Cargo.toml -i tokio"
];

function cargoFixture(t,commands,owned=["Cargo.lock","desktop/src-tauri/Cargo.lock"]) {
  const f=fixture(t,{head:next});
  const approved=read(f.approval);
  fs.mkdirSync(join(f.cwd,"desktop","src-tauri"),{recursive:true});
  for (const name of cargoFiles) {
    const path=join(f.cwd,name);
    fs.writeFileSync(path,name);
    approved.refresh.inputs.push({path,sha256:hash(path)});
    f.scope.push(name);
  }
  f.plan.owned_paths.push(...owned);
  f.plan.sandbox.allowed_commands.push(...commands);
  write(f.brief,f.plan);
  write(f.approval,{...approved,owned_paths:f.plan.owned_paths,brief_sha256:hash(f.brief)});
  return f;
}

for (const [name,commands] of Object.entries({archive,runtime,variants})) {
  test("Cargo "+name+" pins bind manifest and lock, not pseudo-files or probe commands",async t=>{
    const f=cargoFixture(t,commands);
    const initial=await f.inspect();
    assert.equal(initial.state,"needs_probe",initial.reason);
    assert.deepEqual(initial.candidate.read_paths,
      ["prior.txt","context.txt",f.external,"extra input.txt",...cargoFiles.map(path=>join(path))]);
    assert.equal((await f.step()).state,"probing");
    const expected=structuredClone(f.plan);
    expected.workspace.base_ref=next;
    assert.deepEqual(f.calls,[{tool:"preflight_worker",payload:preflightFromBrief(expected,f.commands)}]);
    assert.deepEqual(f.calls[0].payload.probe_commands,["node --version","git rev-parse HEAD"]);
    f.proof("fresh-1",next,false);
    const ready=await f.step();
    assert.equal(ready.state,"ready",ready.reason);
    await f.lock(({queue,owner})=>{
      const snapshots=new Map();
      promoteBatch(f.file,queue,snapshots,ready.request,f.options,owner);
      assert.equal(recheckAdmission(f.file,queue,queue.tasks[1],snapshots,f.options,owner,true),true);
      assert.deepEqual(snapshots.get("child").sandbox,f.plan.sandbox);
    });
    assert.equal(f.calls.length,1);
  });
}

const packageTrees=[
  "cargo tree --locked --offline -p sample-server --depth 0",
  "cargo tree --locked --offline -p vendor-llm --features test-support --depth 0"
];
const manifestTrees=[
  "cargo tree --locked --offline --manifest-path Cargo.toml --duplicates",
  "cargo tree --locked --offline --manifest-path desktop/src-tauri/Cargo.toml --duplicates",
  "cargo tree --locked --offline --manifest-path Cargo.toml -e features -i uccharan"
];

test("unpinned Cargo tree preserves package-only and explicit manifest contracts through issue",async t=>{
  for (const commands of [packageTrees,manifestTrees]) {
    const f=commands===packageTrees ? fixture(t,{head:next}) : cargoFixture(t,commands,[]);
    if (commands===packageTrees) {
      f.plan.sandbox.allowed_commands.push(...commands);
      f.updatePlan(plan=>plan.sandbox=f.plan.sandbox);
    }
    const initial=await f.inspect();
    assert.equal(initial.state,"needs_probe",initial.reason);
    const paths=["prior.txt","context.txt",f.external,"extra input.txt"];
    if (commands===manifestTrees) paths.push(...cargoFiles.map(path=>join(path)));
    assert.deepEqual(initial.candidate.read_paths,paths);
    assert.equal((await f.step()).state,"probing");
    assert.deepEqual(f.calls[0].payload.probe_commands,["node --version","git rev-parse HEAD"]);
    assert.deepEqual(f.calls[0].payload.sandbox,f.plan.sandbox);
    f.proof("fresh-1",next,false);
    const ready=await f.step();
    assert.equal(ready.state,"ready",ready.reason);
    await f.lock(({queue,owner})=>{
      const snapshots=new Map();
      promoteBatch(f.file,queue,snapshots,ready.request,f.options,owner);
      assert.equal(recheckAdmission(f.file,queue,queue.tasks[1],snapshots,f.options,owner,true),true);
      assert.deepEqual(snapshots.get("child").sandbox,f.plan.sandbox);
    });
    assert.equal(f.calls.length,1);
  }
});

test("unpinned tree syntax cannot hide pins, inputs or extra options",async t=>{
  const f=cargoFixture(t,[],[]);
  const before=bytes(f.file);
  const tree="cargo tree --locked --offline";
  const invalid=[
    packageTrees[0].replace(" --offline",""),packageTrees[1].replace(" --locked",""),
    packageTrees[0].replace("sample-server","sample-server@1.2.3"),
    packageTrees[1].replace("vendor-llm","vendor-llm@1.2.3"),packageTrees[0].replace(" --depth 0",""),
    packageTrees[1].replace("test-support","unknown"),packageTrees[1]+" --features test-support",
    packageTrees[0].replace("sample-server","context.txt"),packageTrees[0].replace("sample-server","../other"),
    packageTrees[0].replace("--depth 0","--depth 1.2.3"),packageTrees[0]+" --precise 1.2.3",
    packageTrees[0]+" --config prior.txt",packageTrees[0]+" --unknown",packageTrees[0]+" -- update",
    packageTrees[0]+" -p second",packageTrees[0]+" --depth 0",packageTrees[0]+" --target all",
    packageTrees[1].replace("test-support","@prior.txt"),packageTrees[1].replace("test-support","1.2.3"),
    packageTrees[1].replace("test-support","test-support/other"),packageTrees[1].replace("test-support",""),
    tree+" --duplicates",tree+" -e features -i uccharan",tree+" -i uccharan@1.2.3 --depth 0",
    manifestTrees[0]+" -p tar@0.4.46",manifestTrees[0]+" --duplicates",manifestTrees[0]+" --config prior.txt",
    manifestTrees[2].replace("features","build"),manifestTrees[2].replace("uccharan","uccharan@1.2.3"),
    manifestTrees[2].replace("-i uccharan","-p uccharan"),manifestTrees[2].replace("tree","test"),
    manifestTrees[2].replace("tree","update"),manifestTrees[2].replace(" --offline",""),
    manifestTrees[2].replace(" --locked",""),manifestTrees[2]+" --manifest-path Cargo.toml",
    "cargo update --offline -p sample-server --depth 0"
  ];
  for (const command of invalid) {
    f.updatePlan(plan=>plan.sandbox.allowed_commands=[...f.plan.sandbox.allowed_commands,command]);
    const result=await f.step();
    assert.equal(result.state,"held",command);
    assert.equal(result.reason,"unresolved_command_input",command);
    assert.deepEqual(bytes(f.file),before,command);
  }
  assert.equal(f.calls.length,0);
});

test("explicit unpinned trees need signatures for their own manifest and lock",async t=>{
  for (const command of manifestTrees) {
    const f=cargoFixture(t,[command],[]);
    const approved=read(f.approval);
    const offset=command.includes("desktop/") ? 2 : 0;
    for (const name of cargoFiles.slice(offset,offset+2)) {
      const unsigned=structuredClone(approved);
      unsigned.refresh.inputs=unsigned.refresh.inputs.filter(input=>input.path!==join(f.cwd,name));
      write(f.approval,unsigned);
      assert.equal((await f.step()).reason,"unsigned_command_input",command+" "+name);
    }
    assert.equal(f.calls.length,0);
  }
});

test("Cargo pins cannot fall through to signed filenames or unrelated argument positions",async t=>{
  const f=cargoFixture(t,[]);
  const approved=read(f.approval);
  for (const name of ["tar@0.4.46","0.4.47","tar@0.4.46.txt","0.4.47.txt","other.toml"]) {
    const path=join(f.cwd,name);
    fs.writeFileSync(path,name);
    approved.refresh.inputs.push({path,sha256:hash(path)});
    f.scope.push(name);
  }
  write(f.approval,approved);
  const before=bytes(f.file);
  const update="cargo update --offline --manifest-path Cargo.toml";
  const tree="cargo tree --locked --offline --manifest-path Cargo.toml";
  const invalid=[
    update+" tar@0.4.46",tree+" 0.4.47",update+" -p 0.4.47",tree+" --depth 0.4.47 -i tar@0.4.46",
    update+" --precise 0.4.47",update+" -p tar@0.4.46 --precise",archive[0]+" --precise 0.4.47",
    update+" --precise 0.4.47 -p tar@0.4.46",archive[0]+" -p zip@9.9.0",
    update+" -p tar@0.4.46 -p tar@0.4.47",tree+" -i tar@0.4.46 -p zip@9.9.0",
    tree+" -i tar@0.4.46 --precise 0.4.47",update+" -i tar@0.4.46",tree+" -i",update+" -p",
    update+" --package=tar@0.4.46",update+" -ptar@0.4.46",update+" -p tar@0.4.46 --precise=0.4.47",
    archive[0]+" --manifest-path Cargo.toml",archive[0]+" --manifest-path desktop/src-tauri/Cargo.toml",
    archive[0].replace("Cargo.toml",""),archive[0].replace("Cargo.toml",'""'),
    archive[0].replace("Cargo.toml","../Cargo.toml"),archive[0].replace("Cargo.toml","other.toml"),
    archive[0].replace("Cargo.toml",'"'+f.external+'"'),archive[0].replace("Cargo.toml","desktop/../Cargo.toml"),
    archive[0].replace(" --offline",""),archive[4].replace(" --offline",""),archive[4].replace(" --locked",""),
    "cargo update -p tar@0.4.46","cargo tree -i tokio@1.54.1",
    archive[0].replace("update","build"),archive[0].replace("update","test"),
    tree+" -i tar@0.4.46 --dry-run",archive[0]+" --locked",archive[0]+" --depth 1",
    archive[0]+" --unknown",archive[0]+" --config prior.txt",archive[0]+" @prior.txt",
    archive[0]+" --target-dir "+f.source,archive[4]+" --target ../other",archive[4]+" --depth 2",
    archive[0]+" -- extra",archive[0]+"; echo bad",archive[4]+" | cat",archive[0]+" $(echo bad)"
  ];
  for (const value of ["tar@0.4","@0.4.46","tar@","tar@@0.4.46","tar@0.4.46.txt","tar@0.4.46-rc",
    "tar@00.4.46","tar@0.04.46","tar@0.4.046","tar@0.4.+46","tar@0..46","tar@0.4.46/foo",
    "tar\\name@0.4.46","../tar@0.4.46","-tar@0.4.46","tär@0.4.46","'tar@0.4.46 '"]) {
    invalid.push(update+" -p "+value,tree+" --invert "+value);
  }
  for (const value of ["0.4","00.4.47","0.4.47.txt","0.4.47/foo","0.4.47\\x","..","@prior.txt","'0.4.47 '"]) {
    invalid.push(update+" --package tar@0.4.46 --precise "+value);
  }
  for (const command of invalid) {
    f.updatePlan(plan=>plan.sandbox.allowed_commands=[...f.plan.sandbox.allowed_commands,command]);
    const result=await f.step();
    assert.equal(result.state,"held",command);
    assert.equal(result.reason,"unresolved_command_input",command);
    assert.equal(f.calls.length,0,command);
    assert.deepEqual(bytes(f.file),before,command);
  }
});

test("each Cargo invocation requires its own signed manifest and lock, and update owns that lock",async t=>{
  for (const [index,name] of cargoFiles.entries()) {
    const project=index<2 ? 0 : 1;
    for (const command of [archive[project],archive[4+project]]) {
      const f=cargoFixture(t,[command]);
      const approval=read(f.approval);
      const path=join(f.cwd,name);
      const unsigned=structuredClone(approval);
      unsigned.refresh.inputs=unsigned.refresh.inputs.filter(input=>input.path!==path);
      write(f.approval,unsigned);
      assert.equal((await f.step()).reason,"unsigned_command_input",name);
      write(f.approval,approval);
      fs.appendFileSync(path,"changed");
      assert.equal((await f.step()).reason,"context_changed",name);
      assert.equal(f.calls.length,0);
    }
  }
  for (const [command,other] of [[archive[0],cargoFiles[3]],[archive[1],cargoFiles[1]]]) {
    const f=cargoFixture(t,[command],[other]);
    assert.equal((await f.step()).state,"held");
    assert.equal(f.calls.length,0);
  }
  const tree=cargoFixture(t,[archive[4]],[]);
  assert.equal((await tree.inspect()).state,"needs_probe");
});

test("Cargo proof cannot survive substituted inputs or command at promotion or issue",async t=>{
  for (const change of [...cargoFiles,"additional","command"]) for (const boundary of ["promote","issue"]) {
    const f=cargoFixture(t,archive);
    assert.equal((await f.step()).state,"probing");
    f.proof("fresh-1",next,false);
    const ready=await f.step();
    assert.equal(ready.state,"ready");
    await f.lock(({queue,owner})=>{
      const snapshots=new Map();
      const promote=()=>promoteBatch(f.file,queue,snapshots,ready.request,f.options,owner);
      if (boundary==="issue") promote();
      if (change==="command") {
        const plan=read(f.brief);
        plan.sandbox.allowed_commands.pop();
        write(f.brief,plan);
      } else fs.appendFileSync(change==="additional" ? f.additional : join(f.cwd,change),"changed");
      if (boundary==="promote") assert.throws(promote,/brief_changed|context_changed/);
      else assert.equal(recheckAdmission(f.file,queue,queue.tasks[1],snapshots,f.options,owner,true),false);
      assert.equal(snapshots.size,0);
    });
    assert.equal((await f.step()).state,"held");
    assert.equal(read(f.file).tasks[1].status,"deferred");
    assert.equal(f.calls.length,1);
  }
});

function literalFixture(t,kind) {
  const f = fixture(t,{head:next});
  const approved = read(f.approval);
  const allowed = f.plan.sandbox.allowed_commands;
  const names = [];
  if (kind==="content") {
    for (let i=0;i<6;i++) names.push("client/specs/sample"+i+".ts");
    allowed.push("Get-Content -Raw -LiteralPath "+names.join(","));
    names.push("client/specs/last case.tsx");
    allowed.push("Get-Content -Raw -Encoding utf8 -LiteralPath '"+names.at(-1)+"'");
  } else if (kind==="cargo") {
    allowed.push('cargo test --locked --offline --target-dir "'+f.support.replaceAll("\\","/")+
      '" -p sample-service --lib -- demo::tools::tests:: demo::config:: demo::storage::');
  } else if (kind==="hash") {
    allowed.push('Get-FileHash -Algorithm SHA256 -LiteralPath "'+f.context+'"');
  } else if (kind==="node") {
    names.push("client/specs/current.test.mjs","client/specs/another.test.mjs");
    f.future="client/specs/new.test.mjs";
    allowed.push("node --test "+[f.future,...names].join(" "));
  } else {
    names.push("client/specs/current.test.ts");
    f.future="client/specs/new.test.ts";
    allowed.push("npm.cmd --prefix client test -- --pool=threads specs/current.test.ts specs/new.test.ts");
  }
  if (f.future) {
    f.plan.owned_paths.push(f.future);
    approved.owned_paths=f.plan.owned_paths;
    f.scope.push(f.future);
  }
  if (names.length) fs.mkdirSync(join(f.cwd,"client","specs"),{recursive:true});
  for (const name of names) {
    const path=join(f.cwd,name);
    fs.writeFileSync(path,name);
    approved.refresh.inputs.push({path,sha256:hash(path)});
    f.scope.push(name);
  }
  f.names=names;
  write(f.brief,f.plan);
  write(f.approval,{...approved,brief_sha256:hash(f.brief)});
  return f;
}

for (const kind of ["content","npm","cargo","node","hash"]) {
  test("literal "+kind+" inputs survive probe, promotion and slot recheck",async t=>{
    const f=literalFixture(t,kind);
    const initial=await f.inspect();
    assert.equal(initial.state,"needs_probe",initial.reason);
    for (const name of f.names) assert.ok(initial.candidate.read_paths.includes(join(name)));
    if (f.future) assert.equal(f.absenceChecked,true);
    assert.equal((await f.step()).state,"probing");
    assert.equal(f.calls.length,1);
    assert.deepEqual(f.calls[0].payload.sandbox,f.plan.sandbox);
    f.proof("fresh-1",next,false);
    const ready=await f.step();
    assert.equal(ready.state,"ready",ready.reason);
    await f.lock(({queue,owner})=>promoteBatch(f.file,queue,new Map(),ready.request,f.options,owner));
    await f.lock(({queue,owner})=>{
      const snapshots=new Map();
      assert.equal(recheckAdmission(f.file,queue,queue.tasks[1],snapshots,f.options,owner,true),true);
      assert.deepEqual(snapshots.get("child").sandbox,f.plan.sandbox);
    });
  });
}

test("all literal reads and existing named tests need their own signatures",async t=>{
  for (const kind of ["content","npm","node"]) {
    const f=literalFixture(t,kind);
    const approved=read(f.approval);
    for (const name of f.names) {
      const changed=structuredClone(approved);
      changed.refresh.inputs=changed.refresh.inputs.filter(input=>input.path!==join(f.cwd,name));
      if (kind==="npm") {
        const wrong=join(f.cwd,"specs","current.test.ts");
        fs.mkdirSync(join(f.cwd,"specs"));
        fs.writeFileSync(wrong,name);
        changed.refresh.inputs.push({path:wrong,sha256:hash(wrong)});
      }
      write(f.approval,changed);
      assert.equal((await f.step()).reason,"unsigned_command_input",name);
    }
    assert.equal(f.calls.length,0);
    write(f.approval,approved);
    assert.equal((await f.step()).state,"probing");
    f.proof("fresh-1",next,false);
    const ready=await f.step();
    await f.lock(({queue,owner})=>promoteBatch(f.file,queue,new Map(),ready.request,f.options,owner));
    fs.appendFileSync(join(f.cwd,f.names.at(-1)),"changed");
    await f.lock(({queue,owner})=>{
      assert.equal(recheckAdmission(f.file,queue,queue.tasks[1],new Map(),f.options,owner,true),false);
      assert.equal(queue.tasks[1].admission_error,"context_changed");
    });
    assert.equal((await f.step()).state,"held");
    assert.equal(f.calls.length,1);
  }
});

test("only literal node --test files with proven ownership and absence may be unsigned",async t=>{
  for (const change of ["tracked","exists","unowned","script","option","pattern"]) {
    const f=literalFixture(t,"node");
    if (change==="tracked") f.dirty="tracked";
    if (change==="exists") fs.writeFileSync(join(f.cwd,f.future),"unsigned");
    if (change==="unowned") {
      f.updatePlan(plan=>plan.owned_paths=["future.txt"]);
      write(f.approval,{...read(f.approval),owned_paths:["future.txt"]});
    }
    if (change==="script") f.updatePlan(plan=>plan.sandbox.allowed_commands.push("node "+f.future));
    if (change==="option") f.updatePlan(plan=>plan.sandbox.allowed_commands.push("node --test --import "+f.future));
    if (change==="pattern") f.updatePlan(plan=>plan.sandbox.allowed_commands.push("node --test client/specs/*.mjs"));
    const result=await f.step();
    assert.equal(result.state,"held",change);
    if (change==="tracked") assert.equal(result.reason,"future_test_tracked");
    if (["exists","unowned","script"].includes(change)) assert.equal(result.reason,"unsigned_command_input");
    assert.equal(f.calls.length,0,change);
  }
});

test("Get-FileHash binds the SHA256 literal to a signed absolute input only",async t=>{
  for (const change of ["file","digest","bytes","algorithm","extra","relative","wildcard","expression"]) {
    const f=literalFixture(t,"hash");
    if (change==="digest") {
      const approved=read(f.approval);
      approved.context_sha256[0]="0".repeat(64);
      write(f.approval,approved);
    } else if (change==="bytes") {
      fs.appendFileSync(f.context,"changed");
    } else {
      const other=join(f.cwd,"other.txt");
      if (change==="file") fs.copyFileSync(f.context,other);
      f.updatePlan(plan=>{
        const commands=plan.sandbox.allowed_commands;
        let command=commands.pop();
        if (change==="file") command=command.replace(f.context,other);
        if (change==="algorithm") command=command.replace("SHA256","SHA512");
        if (change==="extra") command+=" -Unknown";
        if (change==="relative") command=command.replace(f.context,"context.txt");
        if (change==="wildcard") command=command.replace("context.txt","*.txt");
        if (change==="expression") command=command.replace(f.context,"$input");
        commands.push(command);
      });
    }
    const result=await f.step();
    assert.equal(result.state,"held",change);
    if (change==="file") assert.equal(result.reason,"unsigned_command_input");
    if (change==="bytes") assert.equal(result.reason,"context_changed");
    assert.equal(f.calls.length,0,change);
  }
});

test("future test requires exact ownership, filesystem and git absence; substitutions hold",async t=>{
  for (const change of ["tracked","exists","not-owned","prefix","target","command","filter","list"]) {
    const kind = ["target","filter"].includes(change) ? "cargo" : change==="list" ? "content" : "npm";
    const f=literalFixture(t,kind);
    if (change==="tracked") f.dirty="tracked";
    if (change==="exists") fs.writeFileSync(join(f.cwd,f.future),"unsigned");
    if (change==="command") {
      const raw=read(f.brief);
      raw.sandbox.allowed_commands.pop();
      raw.sandbox.allowed_commands.push("npm.cmd --prefix client test -- --pool=forks specs/current.test.ts");
      write(f.brief,raw);
    }
    if (["target","prefix","not-owned","filter","list"].includes(change)) f.updatePlan(plan=>{
      const commands=plan.sandbox.allowed_commands;
      if (change==="target") commands[commands.length-1]='cargo test --target-dir "'+f.source+'" --lib -- demo::';
      if (change==="prefix") commands.push("npm.cmd --prefix client/../client test -- specs/current.test.ts");
      if (change==="not-owned") commands.push("npm.cmd --prefix client test -- specs/other.test.ts");
      if (change==="filter") commands.push("cargo test --lib -- demo:: ../outside.txt");
      if (change==="list") commands.push("Get-Content -LiteralPath prior.txt,,context.txt");
    });
    assert.equal((await f.step()).state,"held",change);
    assert.equal(f.calls.length,0,change);
  }
});

test("exact manual proof is reusable without opt-in, not refreshable on drift",async t=>{
  const f = fixture(t,{seed:true,refresh:false});
  assert.equal((await f.inspect()).state,"ready");
  assert.equal((await f.step()).probeId,"seed-probe");
  f.head = next;
  assert.equal((await f.step()).state,"held");
  assert.equal(f.calls.length,0);
});

test("opt-in on the exact seed reuses the approved proof, not a second probe",async t=>{
  const f = fixture(t,{seed:true});
  const exact = await f.step();
  assert.equal(exact.state,"ready",exact.reason);
  assert.equal(exact.probeId,"seed-probe");
  assert.equal(f.calls.length,0);
});

test("first and descendant probes persist once; only an internal request promotes the derived snapshot",async t=>{
  for (const seed of [false,true]) {
    const f = fixture(t,{seed,head:seed ? next : base});
    const original = [bytes(f.approval),bytes(f.brief)];
    const first = await f.inspect();
    assert.equal(first.state,"needs_probe",first.reason);
    assert.equal(first.request,undefined);
    assert.deepEqual(first.candidate.owned_paths,["future.txt"]);
    assert.equal(first.candidate.lane,"child-lane");
    assert.deepEqual(first.candidate.read_paths,["prior.txt","context.txt",f.external,"extra input.txt"]);
    first.candidate.owned_paths.push("other");
    assert.equal(f.calls.length,0);
    for (let i=0;i<3;i++) {
      const active = await f.step();
      assert.equal(active.state,"probing",active.reason);
      assert.equal(active.key,first.key);
      assert.equal(active.probeId,"fresh-1");
      assert.equal((await f.inspect()).state,"probing");
      assert.equal(read(f.file).tasks[1].status,"deferred");
    }
    const expected = structuredClone(f.plan);
    expected.workspace.base_ref = f.head;
    assert.deepEqual(f.calls,[{tool:"preflight_worker",payload:preflightFromBrief(expected,f.commands)}]);
    expected.preflight_id = "fresh-1";
    f.proof("fresh-1",f.head,false);
    const ready = await f.step();
    assert.equal(ready.state,"ready",ready.reason);
    assert.equal((await f.inspect()).probeId,"fresh-1");
    await f.lock(({queue,owner})=>{
      const snapshots = new Map();
      const promote = request=>promoteBatch(f.file,queue,snapshots,request,f.options,owner);
      assert.throws(()=>promote(promoteRequest(f.file,[f.approval])));
      assert.throws(()=>promote(structuredClone(ready.request)));
      assert.throws(()=>promote({...ready.request,probe_id:"spoof"}));
      promote(ready.request);
      assert.deepEqual(snapshots.get("child"),expected);
      assert.equal(queue.tasks[1].admission.approval_sha256,hash(f.approval));
      assert.equal(queue.tasks[1].admission.probe_key,ready.key);
    });
    for (const starting of [false,true]) await f.lock(({queue,owner})=>{
      const snapshots = new Map();
      assert.equal(recheckAdmission(f.file,queue,queue.tasks[1],snapshots,f.options,owner,starting),true);
      assert.deepEqual(snapshots.get("child"),expected);
      assert.equal(queue.tasks[1].status,starting ? "running" : "pending");
    });
    assert.deepEqual([bytes(f.approval),bytes(f.brief)],original);
    assert.equal(f.calls.length,1);
  }
});

test("a refreshed parent proves landing on its effective base while retaining the seed approval",async t=>{
  const f = fixture(t,{seed:true,head:next});
  await f.step();
  f.proof("fresh-1",next,false);
  const ready = await f.step();
  await f.lock(({queue,owner})=>{
    promoteBatch(f.file,queue,new Map(),ready.request,f.options,owner);
    const child = queue.tasks[1];
    Object.assign(child,{status:"landed",worker_id:"child-worker",landed_head:landed});
    const brief = join(f.cwd,"leaf.json");
    write(brief,{...f.plan,depends_on:["child-worker"]});
    write(join(f.file+".approvals","leaf.json"),{...read(f.approval),id:"leaf",brief,
      brief_sha256:hash(brief),depends_on:["child"]});
    const leaf = {id:"leaf",status:"deferred",phase:"registered",runner:"codex",model,depends_on:["child"]};
    queue.tasks.push(leaf);
    saveQueue(f.file,queue,owner);
    const evidence = structuredClone(f.dependency);
    evidence.task_id=evidence.status.id=evidence.result.task_id="child-worker";
    evidence.status.base_commit=next;
    evidence.result.acceptance.commands=f.plan.acceptance.commands;
    evidence.result.acceptance.checks=[{command:f.plan.acceptance.commands[0],exit_code:0}];
    const lookup=f.options.readAdmissionWorker;
    f.options.readAdmissionWorker=args=>args.task_id==="child-worker" ? evidence : lookup(args);
    const inspect = ()=>inspectDeferredProbe(f.file,queue,leaf,f.options,owner);
    f.head=later;
    assert.equal(inspect().state,"needs_probe");
    evidence.status.base_commit=base;
    assert.equal(inspect().state,"held");
    evidence.status.base_commit=next;
    write(f.approval,{...read(f.approval),changed:true});
    assert.equal(inspect().state,"held");
  });
});

test("unsigned or changed inputs, unsafe setup, stale registrations and git ambiguity never submit",async t=>{
  const cases = {
    foreign:f=>write(f.approval,{...read(f.approval),queue:f.brief}),
    text:f=>write(f.brief,{...f.plan,task:f.plan.task+" "}),
    context:f=>fs.writeFileSync(f.external,"changed"),
    additional:f=>fs.writeFileSync(f.additional,"changed"),
    prior:f=>fs.writeFileSync(f.prior,"changed"),
    missing:f=>{
      const approval = read(f.approval);
      approval.refresh.inputs.pop();
      write(f.approval,approval);
    },
    unsigned:f=>{
      const approval = read(f.approval);
      approval.refresh.inputs.shift();
      write(f.approval,approval);
    },
    implicit:f=>{
      const approval = read(f.approval);
      delete approval.refresh.inputs;
      write(f.approval,approval);
    },
    command:f=>f.updatePlan(plan=>plan.sandbox.allowed_commands.shift()),
    dynamic:f=>f.updatePlan(plan=>plan.sandbox.allowed_commands.push("Get-Content -LiteralPath $input")),
    wildcard:f=>{
      const approval = read(f.approval);
      approval.refresh.probe_commands = ["node *"];
      write(f.approval,approval);
      f.updatePlan(plan=>plan.sandbox.allowed_commands.push("node *"));
    },
    duplicate:f=>{
      const approval = read(f.approval);
      approval.refresh.probe_commands.push(f.commands[0]);
      write(f.approval,approval);
    },
    placeholder:f=>f.updatePlan(plan=>plan.preflight_id="REPLACE_ID"),
    pinned:f=>f.updatePlan(plan=>plan.task+="\nRun only on "+base),
    broad:f=>f.updatePlan(plan=>plan.sandbox.writable_roots=[f.root]),
    noApproval:f=>{
      const approval = read(f.approval);
      delete approval.writable_roots;
      write(f.approval,approval);
    },
    setup:f=>fs.renameSync(f.source,join(f.root,"moved")),
    link:f=>{
      fs.renameSync(f.support,join(f.root,"moved"));
      fs.symlinkSync(join(f.root,"moved"),f.support,"junction");
    },
    ownedLink:f=>fs.symlinkSync(f.source,join(f.cwd,"future.txt"),"junction"),
    committed:f=>f.dirty="committed",
    staged:f=>f.dirty="staged",
    working:f=>f.dirty="working",
    untracked:f=>f.dirty="untracked",
    merge:f=>fs.writeFileSync(join(f.gitDir,"MERGE_HEAD"),next),
    branch:f=>f.notAncestor=base,
    parent:f=>f.notAncestor=landed,
    acceptance:f=>f.dependency.result.acceptance.stale=true,
    excluded:f=>{
      const queue = read(f.file);
      queue.tasks[1].hold=true;
      write(f.file,queue);
    }
  };
  for (const [name,change] of Object.entries(cases)) {
    const f = fixture(t,{head:next,seed:true});
    change(f);
    const before = bytes(f.file);
    assert.equal((await f.step()).state,"held",name);
    assert.deepEqual(bytes(f.file),before,name);
    assert.equal(f.calls.length,0,name);
  }
});

test("a ready version is checked again before publication and before issuing code",async t=>{
  for (const boundary of ["ready","promote","running"]) {
    const f = fixture(t);
    await f.step();
    f.proof("fresh-1",base,false);
    const change = ()=>fs.writeFileSync(f.additional,"different");
    if (boundary==="ready") change();
    const ready = await f.step();
    if (boundary==="ready") {
      assert.equal(ready.state,"held");
      assert.equal(ready.request,undefined);
    } else await f.lock(({queue,owner})=>{
      const snapshots = new Map();
      const promote = ()=>promoteBatch(f.file,queue,snapshots,ready.request,f.options,owner);
      if (boundary==="promote") {
        change();
        assert.throws(promote,/context_changed/);
      } else {
        promote();
        change();
        assert.equal(recheckAdmission(f.file,queue,queue.tasks[1],snapshots,f.options,owner,true),false);
      }
      assert.equal(snapshots.size,0);
    });
    assert.equal(read(f.file).tasks[1].status,"deferred");
    assert.equal(f.calls.length,1);
  }
});

test("proof requires identity, first run, exact commands and contract; no blind retries",async t=>{
  const cases = {
    empty:f=>f.proofs.clear(),
    id:(_,reply)=>reply.preflight.task_id="foreign",
    model:(_,reply)=>reply.status.model="other",
    profile:(_,reply)=>reply.status.worker_profile="complex",
    run:(_,reply)=>reply.status.run_count=2,
    root:(_,reply)=>reply.status.project_root="foreign",
    stale:(_,reply)=>{
      const proof = reply.preflight;
      proof.contract.base_commit=next;
      proof.contract_hash=runtimeContractHash(proof.contract);
    },
    missing:(_,reply)=>reply.preflight.probes.pop(),
    duplicate:(_,reply)=>reply.preflight.probes[1]=reply.preflight.probes[0],
    failed:(_,reply)=>reply.preflight.probes[0].exit_code=1,
    unexecuted:(_,reply)=>reply.preflight.probes[0].executed=false,
    error:(_,reply)=>reply.preflight.failed_commands.push({}),
    terminal:(_,reply)=>reply.preflight.status="failed"
  };
  for (const [name,change] of Object.entries(cases)) {
    const f = fixture(t);
    await f.step();
    change(f,f.proof("fresh-1",base,false));
    for (let i=0;i<2;i++) assert.equal((await f.step()).state,"held",name);
    assert.equal(f.calls.length,1,name);
  }
});

test("only advance re-enters admission before returning a terminal result",async t=>{
  for (const full of [true,false]) {
    const f=fixture(t);
    const first=await f.step();
    f.proof(first.probeId,base,false);
    const counts={git:0,authorize:0,parent:0,proof:0};
    const {admissionGit,readAdmissionWorker}=f.options;
    f.options.admissionGit=(...args)=>{ counts.git++; return admissionGit(...args); };
    f.options.authorize=()=>counts.authorize++;
    f.options.readAdmissionWorker=args=>{
      if (args.task_id==="parent-worker") counts.parent++;
      else counts.proof++;
      return readAdmissionWorker(args);
    };
    const result=await f.lock(({queue,owner,step})=>full ? step() :
      pollDeferredProbe(f.file,queue,queue.tasks[1],f.options,owner,queue.deferred_probes[0]));
    t.diagnostic((full ? "advance" : "poll")+" before return: "+JSON.stringify(counts));
    if (full) {
      assert.equal(result.state,"ready");
      assert.ok(result.request);
      assert.ok(counts.git>0 && counts.authorize>0 && counts.parent>0);
      assert.equal(counts.proof,2);
    } else {
      assert.deepEqual(result,{...first,state:"passed"});
      assert.deepEqual(counts,{git:0,authorize:0,parent:0,proof:1});
      assert.equal((await f.inspect()).state,"ready");
      assert.ok(counts.git>0 && counts.authorize>0 && counts.parent>0);
    }
    assert.equal(f.calls.length,1);
  }
});

test("poll requires the live registration and receipt; terminal commit preserves sibling updates and history",async t=>{
  const f=fixture(t);
  const first=await f.step();
  f.proof(first.probeId,base,false);
  f.head=next;
  assert.equal((await f.step()).state,"needs_probe");
  const second=await f.step();
  f.proof(second.probeId,next,false);
  const before=read(f.file);
  await f.lock(({queue,owner})=>{
    const [parent,child]=queue.tasks;
    const [old,active]=queue.deferred_probes;
    const poll=(task,record)=>pollDeferredProbe(f.file,queue,task,f.options,owner,record);
    assert.throws(()=>poll({...child},active),/unregistered_candidate/);
    assert.throws(()=>poll(child,old),/probe_history_changed/);
    assert.deepEqual(read(f.file),before);
    const lookup=f.options.readAdmissionWorker;
    f.options.readAdmissionWorker=args=>{
      if (args.task_id===second.probeId) {
        parent.note="still present";
        saveQueue(f.file,queue,owner);
      }
      return lookup(args);
    };
    f.head=later;
    try {
      assert.deepEqual(poll(child,active),{...second,state:"passed"});
    } finally { f.options.readAdmissionWorker=lookup; }
    assert.equal(poll(child,undefined),undefined);
    assert.equal(queue.tasks[0],parent);
    assert.equal(queue.deferred_probes[0],old);
  });
  const state=read(f.file);
  assert.equal(state.tasks[0].note,"still present");
  assert.deepEqual(state.deferred_probes,[before.deferred_probes[0],{...before.deferred_probes[1],state:"passed"}]);
  assert.equal((await f.inspect()).state,"needs_probe");
  assert.equal(f.calls.length,2);
});

test("HEAD drift drains the old ID first and cannot retarget an issued request",async t=>{
  const f = fixture(t);
  const first = await f.step();
  f.head=next;
  assert.equal((await f.step()).probeId,first.probeId);
  f.proof(first.probeId,base,false);
  const waiting = await f.step();
  assert.equal(waiting.state,"needs_probe");
  assert.notEqual(waiting.key,first.key);
  assert.equal(f.calls.length,1);
  const second = await f.step();
  assert.equal(second.probeId,"fresh-2");
  f.proof(second.probeId,next,false);
  const ready = await f.step();
  f.head=later;
  await f.lock(({queue,owner})=>{
    assert.throws(()=>promoteBatch(f.file,queue,new Map(),ready.request,f.options,owner),/version_changed/);
    assert.equal(queue.tasks[1].status,"deferred");
  });
  assert.equal(f.calls.length,2);
});

test("claim excludes concurrent calls and receipt preserves live neighbors",async t=>{
  const f = fixture(t);
  const gate = Promise.withResolvers();
  const start = f.options.startAdmissionProbe;
  f.options.startAdmissionProbe = async payload=>{
    const id = await start(payload);
    await gate.promise;
    return id;
  };
  await f.lock(async ({queue,owner,step})=>{
    const neighbor = queue.tasks[0];
    const running = step();
    assert.equal((await step()).state,"held");
    neighbor.note = "parallel update";
    saveQueue(f.file,queue,owner);
    gate.resolve();
    assert.equal((await running).state,"probing");
    assert.equal(queue.tasks[0],neighbor);
  });
  assert.equal(read(f.file).tasks[0].note,"parallel update");
  assert.equal(f.calls.length,1);
});

test("unknown submission or lost ownership blocks a second send even after approval and HEAD changes",async t=>{
  for (const event of ["error","throw","empty","lock"]) {
    const f = fixture(t);
    let calls = 0;
    f.options.startAdmissionProbe = probeStarter(()=>{
      calls++;
      if (event==="throw") throw Error("private diagnostic");
      if (event==="error") return {error:"private diagnostic",id:"untrusted"};
      if (event==="lock") {
        write(f.file+".dispatcher.lock",{token:"other"});
        return {id:"lost-receipt"};
      }
    });
    assert.equal((await f.step()).state,"held");
    if (event==="lock") fs.unlinkSync(f.file+".dispatcher.lock");
    const queue = read(f.file);
    assert.equal(queue.deferred_probes[0].state,"claimed");
    assert.doesNotMatch(JSON.stringify(queue.deferred_probes),/private|diagnostic|node --version|lost-receipt/);
    f.head=next;
    write(f.approval,{...read(f.approval),revision:2});
    assert.equal((await f.step()).state,"held");
    assert.equal(calls,1);
  }
});

test("failed claim never sends, failed receipt write leaves durable ambiguity",async t=>{
  for (const failure of [1,2]) {
    const f = fixture(t);
    const rename = fs.renameSync;
    let saves = 0;
    const mock = t.mock.method(fs,"renameSync",(from,to)=>{
      if (to===f.file && ++saves===failure) throw Error("private storage error");
      return rename(from,to);
    });
    syncBuiltinESMExports();
    try {
      assert.equal((await f.step()).state,"held");
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal((await f.inspect()).state,failure===1 ? "needs_probe" : "held");
    if (failure===2) assert.equal((await f.step()).state,"held");
    assert.equal(f.calls.length,failure-1);
  }
});
