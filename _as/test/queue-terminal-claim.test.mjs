import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {idleCandidates,recoverIdleClaim,claimIdleLocked,releaseLocked} from "../../src/infra/store/idle-claim.js";
import {lookupBaseActivity,reconcileIdleClaims} from "../queue-state.mjs";

function fixture(t){
 const root=mkdtempSync(join(tmpdir(),"terminal-claim-")),path=join(root,"db.sqlite"),db=new DatabaseSync(path);
 t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
 db.exec(`CREATE TABLE tasks(id TEXT PRIMARY KEY,project_root TEXT,run_count INTEGER,status TEXT,phase TEXT,
 started_at TEXT,completed_at TEXT,base_commit TEXT,worktree_path TEXT,exit_code INTEGER,acceptance TEXT,acceptance_results TEXT);
 CREATE TABLE runs(id TEXT PRIMARY KEY,task_id TEXT,attempt INTEGER,run_status TEXT,base_sha TEXT,worktree_path TEXT,finished_at TEXT);
 CREATE TABLE run_claims(task_id TEXT PRIMARY KEY,token TEXT,owner_pid INTEGER);
 INSERT INTO runs VALUES('run-probe-1','probe',1,'completed','base','worktree','2026-12-26T01:48:57.384Z');
 INSERT INTO run_claims VALUES('probe','cleanup',51148);`);
 db.prepare("INSERT INTO tasks VALUES('probe',?,1,'completed',NULL,'2026-12-26T01:48:38.858Z','2026-12-26T01:48:57.384Z','base','worktree',0,NULL,NULL)").run(root);
 const signal=t.mock.method(process,"kill",(pid,n)=>{
   assert.equal(pid,51148);assert.equal(n,0);throw Object.assign(Error("gone"),{code:"ESRCH"});
 });
 const claim=()=>db.prepare("SELECT * FROM run_claims").get();
 const owner={check(){}};
 return {root,path,db,signal,claim,owner};
}

test("indexed activity preserves case and separator aliases and sees a new root on the next snapshot",t=>{
 const {root,path,db}=fixture(t);
 db.exec("CREATE INDEX idx_tasks_project_root ON tasks(project_root)");
 const insert=db.prepare("INSERT INTO tasks(id,project_root,run_count,status) VALUES(?,?,1,'running')");
 insert.run("other",join(root,"other"));
 insert.run("none",null);
 assert.deepEqual(lookupBaseActivity(root,false,path).map(r=>r.id),["probe"]);
 insert.run("alias",root.toUpperCase().replaceAll("\\","/")+"/./");
 assert.deepEqual(lookupBaseActivity(root,false,path).map(r=>r.id).sort(),["alias","probe"]);
 assert.equal(lookupBaseActivity(join(root,"missing"),false,path).length,0);
});

test("ESRCH on terminal preflight: owner drains one dead cleanup claim and ordinary readers see no reservation",t=>{
 const {root,path,db,owner,claim}=fixture(t);
 assert.equal(lookupBaseActivity(root,false,path)[0].claimed,1);
 assert.deepEqual(reconcileIdleClaims([tmpdir()],owner,path),[]);
 assert.deepEqual(reconcileIdleClaims([root],owner,path),["probe"]);
 assert.deepEqual(reconcileIdleClaims([root],owner,path),[]);
 assert.equal(lookupBaseActivity(root,false,path)[0].claimed,0);
 assert.equal(claim(),undefined);
 const token=claimIdleLocked(db,"probe");
 assert.ok(token);
 assert.equal(releaseLocked(db,"probe","wrong").changes,0);
 assert.equal(releaseLocked(db,"probe",token).changes,1);
});

for (const code of ["live","EPERM","EACCES","EINVAL",undefined])test("claim remains on live/ambiguous owner "+code,t=>{
 const {root,path,owner,claim,signal}=fixture(t);
 signal.mock.mockImplementation(()=>{if(code!=="live")throw Object.assign(Error(),{code});});
 assert.deepEqual(reconcileIdleClaims([root],owner,path),[]);
 assert.equal(claim().token,"cleanup");
});

for (const query of [
 "UPDATE run_claims SET token='new-cleanup'",
 "UPDATE run_claims SET owner_pid=51149",
 "UPDATE tasks SET run_count=2",
 "UPDATE tasks SET base_commit='other'; UPDATE runs SET base_sha='other'",
 "UPDATE runs SET finished_at='2026-12-26T01:48:59.384Z'",
 "UPDATE tasks SET phase='acceptance'",
 "UPDATE tasks SET status='running'",
 "UPDATE tasks SET exit_code=NULL",
 "UPDATE runs SET run_status='running'",
 "UPDATE runs SET finished_at=NULL",
 "UPDATE runs SET base_sha='different'",
 "UPDATE tasks SET acceptance_results='{\"status\":\"running\",\"run\":1}'",
 "UPDATE tasks SET acceptance_results='{\"status\":\"passed\",\"run\":2}'"
])test("claim snapshot race: "+query,t=>{
 const {db,root,claim}=fixture(t),[candidate]=idleCandidates(db,[root]);
 db.exec(query);
 const current=claim();
 assert.equal(recoverIdleClaim(db,candidate),false);
 assert.deepEqual(claim(),current);
});

test("PID reused between observation and exclusive acquisition",t=>{
 const {db,root,claim,signal}=fixture(t),[candidate]=idleCandidates(db,[root]);
 signal.mock.mockImplementation(()=>true);
 assert.equal(recoverIdleClaim(db,candidate),false);
 assert.equal(claim().token,"cleanup");
});
