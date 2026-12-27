import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {mkdtempSync,writeFileSync,mkdirSync,rmSync,realpathSync} from "node:fs";
import {digest} from "../queue-wake.mjs";
import {archiveRevocations} from "../queue-registration.mjs";
const hash=x=>digest(JSON.stringify(x));

function fixture(t) {
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),"reg-revoked-")));
  const db=new DatabaseSync(":memory:");
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  const file=join(root,"q.json"),id="Q-OLD",title=id+": Update",brief=join(root,"brief.json");
  const doc={cwd:root,runner:"codex",model:"m",title,owned_paths:["page"]};
  const head="a".repeat(40),probe="probe-1",previous={status:"deferred",phase:"qa"};
  const entry={previous,reason:"admission_stale_head",preflight_id:probe,base_ref:head,
    admitted_at:"2026-12-01T00:00:01.000Z",revoked_at:"2026-12-01T00:00:02.000Z",
    approval_sha256:hash("a"),brief_sha256:hash("b"),batch_sha256:hash("c")};
  const task={id,...previous,cwd:root,runner:"codex",model:"m",owned_paths:["page"],
    read_paths:["shared"],brief,depends_on:["P"],admission_history:[entry],admission_error:entry.reason};
  const queue={tasks:[task,{id:"P",status:"deferred"}]};
  const pin=[id,hash(task),hash(doc)];
  mkdirSync(file+".approvals");
  mkdirSync(file+".qa");
  writeFileSync(brief,JSON.stringify(doc));
  db.exec(`CREATE TABLE tasks(id,title,worker,project_root,base_commit,session_id,status,exit_code,run_count,landed_head,guard_policy);
    CREATE TABLE runs(id,task_id,attempt,run_status,base_sha,finished_at);
    CREATE TABLE run_claims(task_id);`);
  db.prepare("INSERT INTO tasks VALUES(?,?,'codex',?,?,NULL,'completed',0,1,NULL,?)").run(
    probe,"Preflight: "+title,root,head,JSON.stringify({preflight:{contract:{base_commit:head}}}));
  db.prepare("INSERT INTO runs VALUES(?,?,1,'completed',?,?)").run("run-"+probe+"-1",probe,head,"2026-12-01T00:00:00.000Z");
  return {run:()=>archiveRevocations(file,queue,db,pin),queue,task,probe,db,file,entry,pin};
}

test("archive pre-journal stale probes without granting admission, rewriting neighbours or losing the old record",t=>{
  const f=fixture(t),before=structuredClone(f.queue);
  const next=f.run();
  assert.deepEqual(f.queue,before);
  assert.deepEqual(next.revoked_registrations[0].row,f.task);
  const {admission_error,admission_history,...original}=f.task;
  assert.deepEqual(next.tasks,[original,before.tasks[1]]);
  assert.equal(next.tasks[0].status,"deferred");
  assert.equal(next.tasks[0].admission,undefined);
  assert.equal(next.tasks[0].preflight_id,undefined);
  assert.throws(()=>archiveRevocations(f.file,next,f.db,f.pin));
});

for(const [reason,change] of Object.entries({
  "registration changed":f=>f.task.read_paths.push("secret"),
  "brief changed":f=>writeFileSync(f.task.brief,"{}"),
  "host active":f=>f.db.exec("INSERT INTO run_claims VALUES('probe-1')"),
  "probe failed":f=>f.db.exec("UPDATE tasks SET exit_code=1"),
  "unverifiable attempt":f=>f.db.exec("DELETE FROM runs"),
  "different base":f=>f.db.exec("UPDATE runs SET base_sha='wrong'"),
  "issued title":f=>f.db.exec("UPDATE tasks SET title='Q-OLD: Update'"),
  "probe consumed under another title":f=>f.db.prepare("INSERT INTO tasks(id,title,guard_policy) VALUES('other','Independent',?)").run(JSON.stringify({preflight_id:f.probe})),
  "live approval":f=>writeFileSync(join(f.file+".approvals",f.task.id+".json"),"{}"),
  "journal decision":f=>writeFileSync(join(f.file+".qa",f.entry.approval_sha256+".decision"),"{}"),
  "journal evidence":f=>writeFileSync(join(f.file+".qa",hash([f.file,f.task.id.toLowerCase()])+".1.sent"),"{}"),
  "busy":f=>f.queue.auto_reservations=[{id:f.task.id}],
  "hold":f=>f.queue.recovery_holds=[{id:f.task.id}],
  "new protocol":f=>{f.entry.probe_key=hash("modern");f.pin[1]=hash(f.task);},
  "wrong reason":f=>{f.entry.reason="cross_changed";f.pin[1]=hash(f.task);},
  "duplicate":f=>f.queue.tasks.push({...f.task,id:f.task.id.toLowerCase()}),
})){
  test("refuse legacy re-registration: "+reason,t=>{
    const f=fixture(t);change(f);const before=structuredClone(f.queue);
    assert.throws(()=>f.run());
    assert.deepEqual(f.queue,before);
  });
}
