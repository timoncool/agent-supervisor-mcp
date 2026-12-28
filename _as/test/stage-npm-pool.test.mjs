import test from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";

test("append only a late verified npm slot, never change a live assignment", t=>{
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),"npm-slot-test-")));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const q=join(root,"_as","queues","q.json");
  const dir=join(root,"_rtest","q.json.npm-pool");
  const path=join(dir,"allocation.json");
  const hash=()=>createHash("sha256").update(readFileSync(path)).digest("hex");
  for(const p of ["_as/queues","_rtest","frontend/node_modules"])mkdirSync(join(root,p),{recursive:true});
  for(const p of ["package.json","package-lock.json","node_modules/.package-lock.json"])
    writeFileSync(join(root,"frontend",p),p);
  const brief=join(root,"brief.json"),link="frontend/node_modules";
  writeFileSync(brief,JSON.stringify({workspace:{setup:{links:[{path:link,source:link}]}}}));
  const write=(...ids)=>writeFileSync(q,JSON.stringify({tasks:ids.map(id=>({id,cwd:root,brief,status:"deferred"}))}));
  const run=(mode,id,pin="")=>spawnSync(process.execPath,
    [fileURLToPath(new URL("../stage-npm-pool.mjs",import.meta.url)),q,root,mode,id],
    {windowsHide:true,env:{...process.env,EXPECTED_NPM_ALLOCATION:pin},encoding:"utf8"});
  write("A");
  assert.equal(run("1","A").status,0);
  const old=hash();
  write("A","B");
  assert.notEqual(run("--prepare-add","A").status,0);
  writeFileSync(q+".dispatcher.lock","active");
  const prep=run("--prepare-add","B");
  assert.equal(prep.status,0,prep.stderr);
  const pin=prep.stdout.trim().split(" ").at(-1);
  assert.notEqual(run("--apply-add","B",pin).status,0);
  rmSync(q+".dispatcher.lock");
  assert.notEqual(run("--apply-add","B",old).status,0);
  const extra=join(dir,"1","node_modules","changed.js");
  writeFileSync(extra,"changed");
  assert.notEqual(run("--apply-add","B",pin).status,0);
  rmSync(extra);
  assert.equal(hash(),old);
  const result=run("--apply-add","B",pin);
  assert.equal(result.status,0,result.stderr);
  assert.equal(hash(),pin);
  assert.equal(readFileSync(q+".npm-pool.sha256","utf8").trim(),pin);
  const {tasks}=JSON.parse(readFileSync(path));
  assert.equal(tasks.A.slot,0);
  assert.equal(tasks.B.slot,1);
  assert.notEqual(run("--apply-add","B",pin).status,0);
});
