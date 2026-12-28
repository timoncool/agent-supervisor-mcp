import assert from "node:assert/strict";
import test from "node:test";
import {mkdtempSync,rmSync,realpathSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {isolatedLanding} from "../deferred-auto.mjs";
import {openRefill,tryLanding} from "../queue-refill.mjs";
import {randomUUID} from "node:crypto";
import {writeFileSync,existsSync} from "node:fs";

function mailbox(t){
  let box;
  t.after(()=>box?.close());
  const {cwd}=fixture(t),file=join(cwd,"queue.json"),token=randomUUID();
  writeFileSync(file,"{}");
  writeFileSync(file+".dispatcher.lock",JSON.stringify({pid:process.pid,token}));
  box=openRefill(file,{check(){}},true);
  return {file,cwd,box,dir:file+".refill-"+token};
}
test("a busy owner answers a single landing request even after the legacy 10 second deadline", async t=>{
  const {file,cwd,box}=mailbox(t);
  t.mock.timers.enable({apis:["setTimeout"]});
  const request=tryLanding(file,cwd,"worker-a",2);
  let error;
  request.catch(e=>{error=e});
  for(let i=0;i<115;i++){t.mock.timers.tick(100);await Promise.resolve();}
  assert.ifError(error);
  const controls=[];
  box.drain({},null,[],controls,true);
  assert.equal(controls.length,1);
  controls[0](req=>({lease:"unique",member:req.member}));
  t.mock.timers.tick(100);
  assert.deepEqual(await request,{lease:"unique",member:{id:"worker-a",run:2}});
});
test("an abandoned member request cannot create a late lease", t=>{
  const {cwd,dir,box}=mailbox(t);
  const path=join(dir,randomUUID()+".base.ready");
  writeFileSync(path,JSON.stringify({kind:"try-landing",cwd,member:{id:"worker-a",run:2}}));
  const controls=[];
  box.drain({},null,[],controls);
  let accepted=false;
  for(const control of controls)control(()=>{accepted=true;return {};});
  assert.equal(accepted,false);
  assert.equal(existsSync(path),false);
});
test("UI language additions are data, but package files, config and other JSON are not eligible",t=>{
  for(const file of ["frontend/src/locales/additions/idea15.json","frontend/package.json","Cargo.lock","other/data.json","frontend/src/locales/additions/../package.json"]){
    const f=fixture(t);
    f.queue.tasks[0].owned_paths.push(file);
    f.rows[0].owned_paths=JSON.stringify(f.queue.tasks[0].owned_paths);
    if(file.endsWith("idea15.json"))assert.equal(isolatedLanding(f).length,1);
    else assert.throws(()=>isolatedLanding(f),/base_not_quiet/);
  }
});

function fixture(t){
  const base=mkdtempSync(join(realpathSync.native(tmpdir()),"land-"));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const cwd=mkdtempSync(join(base,"root-"));
  const head="a".repeat(40),member={id:"worker-a",run:2};
  const pair={session_id:"batch",policy_revision:0};
  const tasks=["a","b"].map(id=>({id,worker_id:"worker-"+id,status:id==="a"?"done":"running",
    run:2,cwd,admission:{base_ref:head},base_commit:head,owned_paths:[id+".ts"],read_paths:["shared.rs"]}));
  const acceptance={run:2,status:"passed",passed:true,checks:[{command:"verify",exit_code:0,passed:true}]};
  tasks[0].result={workerId:member.id,ok:true,run:2,acceptance};
  const rows=tasks.map(t=>({id:t.worker_id,run_count:t.run,session_id:"batch",session_policy_revision:0,
    status:t.id==="a"?"completed":"running",workspace_kind:"git_worktree",project_root:cwd,
    worktree_path:mkdtempSync(join(base,"tree-")),base_commit:head,owned_paths:JSON.stringify(t.owned_paths),
    ...(t.id==="a"?{exit_code:0,check_status:"passed",check_run:2,acceptance_results:JSON.stringify(acceptance),
      acceptance:JSON.stringify(["verify"])}:{})}));
  const listing=rows.map(r=>"worktree "+r.worktree_path+"\0HEAD "+head+"\0branch refs/heads/worker/"+r.id+"\0\0").join("");
  return {queue:{tasks},cwd,rows,member,git:()=>({status:0,stdout:listing}),bound:()=>pair};
}
test("only exact, independently checked Git worktrees can run through a short landing",t=>{
  const f=fixture(t);
  assert.deepEqual(isolatedLanding(f),[{id:"worker-b",run:2}]);
  Object.assign(f.rows[1],{status:"completed",check_run:2,check_status:"running"});
  assert.equal(isolatedLanding(f).length,1);
});
test("foreign, ambiguous, overlapping or unchecked work is never silently isolated",t=>{
  for(const mutate of [
    f=>f.rows.push({id:"unknown",status:"running"}),
    f=>f.rows[0].check_status="failed",f=>f.rows[1].workspace_kind="in_place",
    f=>f.rows[1].worktree_path=f.cwd,f=>f.rows[1].run_count++,
    f=>f.rows[1].claimed=true,f=>f.rows[1].session_id="foreign",
    f=>f.queue.tasks[1].read_paths=["a.ts"],f=>f.queue.tasks[0].read_paths=["b.ts"],
    f=>f.queue.tasks[1].status="issuing",f=>f.queue.tasks[0].status="blocked",
    f=>f.queue.recovery_holds=[{}], f=>f.git=()=>({status:1}),
    f=>f.rows[0].acceptance_results='{}', f=>f.rows[0].owned_paths='[]',
    f=>f.rows[0].check_run=1,f=>f.member.run=1,f=>f.queue.tasks[1].result={issuance_unknown:true}
  ]){const f=fixture(t);mutate(f);assert.throws(()=>isolatedLanding(f),undefined,String(mutate));}
});
