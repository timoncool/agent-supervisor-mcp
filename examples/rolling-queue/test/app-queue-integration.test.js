import "./isolate.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

function repository(t) {
  const root=fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(),"ff-")));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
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
  fs.writeFileSync(join(cwd,".gitignore"),"ignored\n");
  fs.writeFileSync(join(cwd,"source"),"initial\n");
  fs.writeFileSync(join(cwd,"common"),"immutable\n");
  git("add",".");
  git("commit","-qm","base");
  const old={head:git("rev-parse","HEAD"),tree:git("rev-parse","HEAD^{tree}")};
  function checkout(id) {
    const tree=join(root,id);
    git("worktree","add","-q","-b","worker/"+id,tree,old.head);
    return tree;
  }
  return {root,cwd,old,checkout,git,call};
}

import { applyFastForward, commandScope, gitState, intersects } from "../queue-integration.js";
import { baseHead } from "../deferred-auto.mjs";

function fixture(t) {
  const f=repository(t);
  const {cwd,old,checkout,call}=f;
  const workers=["UI-FORM","UI-TABLE"].map(checkout);
  const tree=checkout("build");
  fs.writeFileSync(join(tree,"source"),Buffer.from([0,1,2,3]));
  fs.writeFileSync(join(tree,"ignored"),"new");
  call(tree,"add","-f","source","ignored");
  call(tree,"commit","-qm","build");
  const candidate={head:call(tree,"rev-parse","HEAD"),tree:call(tree,"rev-parse","HEAD^{tree}")};
  const doc={cwd,old,candidate,writes:["ignored","source"],branch:"main"};
  return {...f,doc,workers,tree};
}

test("prepared HEAD CAS installs exact binary checkout; both registered branches stay on old",async t=>{
  const {cwd,old,workers,call,doc,git}=fixture(t);
  const marker=join(cwd,".git","REBASE_HEAD");
  fs.writeFileSync(marker,old.head+"\n");
  await applyFastForward(doc,gitState(doc,baseHead),()=>{});
  gitState(doc,baseHead,true);
  assert.equal(git("rev-parse","HEAD"),doc.candidate.head);
  assert.deepEqual(fs.readFileSync(join(cwd,"source")),Buffer.from([0,1,2,3]));
  assert.equal(fs.readFileSync(marker,"utf8"),old.head+"\n");
  for (const worker of workers) assert.equal(call(worker,"rev-parse","HEAD"),old.head);
});

test("stat-only changes compare clean without rewriting the live index",t=>{
  const {cwd,old,doc,git,workers,call}=fixture(t);
  const file=join(cwd,"source");
  const index=join(cwd,".git","index");
  const initial=fs.readFileSync(index);
  const saved=fs.readFileSync(file);
  const modified=fs.statSync(file).mtimeMs/1000-60;
  fs.writeFileSync(file,"dirty\n");
  assert.throws(()=>gitState(doc,baseHead),/dirty_checkout/);
  assert.deepEqual(fs.readFileSync(index),initial);
  fs.writeFileSync(file,saved);
  fs.utimesSync(file,modified,modified);
  for (let i=0;i<2;i++) {
    gitState(doc,baseHead);
    assert.deepEqual(fs.readFileSync(index),initial);
    assert.equal(git("rev-parse","HEAD"),old.head);
    assert.equal(fs.existsSync(index+".lock"),false);
  }

  // Each unguarded probe has its own disposable worktree and index.
  for (const [i,flags] of [["--quiet"],["--name-only"]].entries()) {
    const root=workers[i];
    const probeIndex=join(call(root,"rev-parse","--absolute-git-dir"),"index");
    const entries=call(root,"ls-files","--stage","-z");
    const before=fs.readFileSync(probeIndex);
    fs.utimesSync(join(root,"source"),modified,modified);
    assert.equal(call(root,"status","--porcelain=v1","-z","--untracked-files=all","--ignore-submodules=none"),"");
    const afterStatus=fs.readFileSync(probeIndex);
    assert.equal(call(root,"diff",...flags,"--no-ext-diff","--ignore-submodules=none","--"),"");
    const afterDiff=fs.readFileSync(probeIndex);
    assert.equal(call(root,"ls-files","--stage","-z"),entries);
    assert.equal(call(root,"rev-parse","HEAD"),old.head);
    t.diagnostic("GIT_OPTIONAL_LOCKS=0; unchanged staged entries; index refreshed by status="+
      !before.equals(afterStatus)+", diff "+flags[0]+"="+!afterStatus.equals(afterDiff));
  }
});

test("dirty, unmerged, in-progress, ignored collisions and untrusted Git configuration hold",t=>{
  const {cwd,old,doc,git}=fixture(t);
  const check=()=>assert.throws(()=>gitState(doc,baseHead));
  for (const [path,value] of [[".git/MERGE_HEAD",old.head],[".git/rebase-apply","active"],
    [".git/index.lock","foreign"],[".git/REBASE_HEAD","broken"],["untracked","x"],["ignored","x"]]) {
    fs.writeFileSync(join(cwd,path),value);
    check();
    assert.equal(fs.readFileSync(join(cwd,path),"utf8"),value);
    fs.unlinkSync(join(cwd,path));
  }
  assert.throws(()=>gitState({...doc,branch:"other"},baseHead));
  assert.throws(()=>gitState({...doc,candidate:{...doc.candidate,tree:old.tree}},baseHead));
  git("update-index","--assume-unchanged","source");
  check();
  git("update-index","--no-assume-unchanged","source");
  git("update-index","--skip-worktree","source");
  check();
  git("update-index","--no-skip-worktree","source");
  git("config","filter.invalid.clean","disabled");
  check();
  git("config","--unset","filter.invalid.clean");
  fs.writeFileSync(join(cwd,"source"),"changed\n");
  check();
  git("add","source");
  check();

});

for (const race of ["ref","index","file","lock","owner"]) {
  test("late "+race+" preserves competing change",async t=>{
    const {cwd,old,doc,git,tree,call}=fixture(t);
    const state=gitState(doc,baseHead);
    const path=join(cwd,"source");
    let head=old.head;
    const mode=fs.statSync(path).mode;
    if (race==="ref") {
      head=call(tree,"commit-tree",old.tree,"-p",old.head,"-m","other");
      git("update-ref","refs/heads/main",head,old.head);
    }
    if (race==="index") {
      fs.writeFileSync(path,"competing\n");
      git("add","source");
    }
    if (race==="lock") fs.writeFileSync(join(cwd,".git","index.lock"),"foreign");
    const index=fs.readFileSync(join(cwd,".git","index"));
    let calls=0;
    await assert.rejects(applyFastForward(doc,state,()=>{
      if (++calls===2 && race==="file") fs.writeFileSync(path,"competing\n");
      if (race==="owner") throw Error("lost");
    }));
    assert.equal(git("rev-parse","HEAD"),head);
    assert.equal(fs.statSync(path).mode,mode);
    assert.equal(fs.readFileSync(path,"utf8"),["file","index"].includes(race) ? "competing\n" : "initial\n");
    assert.deepEqual(fs.readFileSync(join(cwd,".git","index")),index);
    if (race==="lock") assert.equal(fs.readFileSync(join(cwd,".git","index.lock"),"utf8"),"foreign");
  });
}

test("shared reads coexist; directory writers exclude readers and other writers by segment",()=>{
  const a={reads:["/cache","/src/shared"],writes:["/src/ui"],lanes:[]};
  const b={reads:["/cache/.vite"],writes:["/src/ui2"],lanes:[]};
  assert.equal(intersects(a,b),false);
  for (const path of ["/cache/.tmp","/src/ui/file","/src"])
    assert.equal(intersects(a,{...b,writes:[path]}),true);
});

test("UI and Cargo proof consumes every literal argument and only approved targets",()=>{
  const cwd=join(tmpdir(),"synthetic-project");
  const target=join(cwd,"target");
  const ui="npm.cmd --prefix frontend test -- --pool=threads tests/one.test.ts tests/last.test.tsx";
  const cargo="cargo test --locked --offline --target-dir "+target+" -p sample-server --lib -- engines::a:: engines::b::";
  const tree="cargo tree --locked --offline -p sample-server --depth 0";
  const diff="git diff --exit-code -- Cargo.toml crates/sample-server/Cargo.toml Cargo.lock desktop/src-tauri/Cargo.lock";
  const paths=["frontend/package.json","frontend/tests/one.test.ts","frontend/tests/last.test.tsx",
    "Cargo.toml","crates/sample-server/Cargo.toml","Cargo.lock","desktop/src-tauri/Cargo.lock"];
  const all=[ui,cargo,diff,tree];
  commandScope(all,new Set(paths),[target],cwd);
  commandScope([tree],new Set(["Cargo.toml","Cargo.lock"]),[],cwd);
  for (const only of ["Cargo.toml","Cargo.lock"])
    assert.throws(()=>commandScope([tree],new Set([only]),[],cwd,()=>true),/unknown_read/);
  for (const command of [tree.replace("sample-server","-x"),tree.replace("sample-server","sample-server@1"),
    tree.replace("sample-server","../sample-server"),tree.replace("tree","check"),tree.replace("--locked ",""),
    tree.replace("--offline ",""),tree.replace("0","Cargo.lock"),tree.replace("0","1"),tree+" --depth 0",
    tree.replace("--locked --offline","--offline --locked"),tree+" --lib",tree+"; git diff --check",
    tree.replace("--depth 0",""),tree.replace("--depth 0","--depth=0"),tree.replace("tree","test")])
    assert.throws(()=>commandScope([command],new Set([...paths,"0","1"]),[target],cwd));
  for (const missing of paths)
    assert.throws(()=>commandScope(all,new Set(paths.filter(path=>path!==missing)),[target],cwd),/unknown_read/);
  for (const command of [ui+" tests/other.test.ts",ui.replace("test --","run build --"),
    ui.replace("last","../last"),cargo.replace("engines::b::","--config"),cargo.replace("test ","run "),
    cargo.replace(target,target+"2"),diff+" ../Cargo.lock",diff.replace("Cargo.lock","Cargo.toml")])
    assert.throws(()=>commandScope([command],new Set(paths),[target],cwd));
});
