import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync,writeFileSync} from "node:fs";
import {runCodexReview} from "./structured-review.mjs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {leadSnapshot} from "./snapshot.mjs";
import {leadHold,modelSlots} from "./queue-slots.mjs";
import {DatabaseSync} from "node:sqlite";

test("an external retry resets lead age only for current passed checks; warn on last spare",()=>{
  const task={id:"a",worker_id:"w",status:"done",finished_at:"2026-12-20T10:00:00Z"};
  const q={tasks:[task,{id:"b",status:"pending"}]};
  const snapshot = patch=>leadSnapshot(q,id=>({id,status:"completed",run_count:4,check_run:4,
    check_status:"passed",check_finished:"2026-12-20T10:13:00Z",...patch}),true,Date.parse("2026-12-20T10:26:00Z"));
  assert.equal(snapshot({}).lead[0].minutes,13);
  assert.equal(snapshot({check_run:3}).lead[0].minutes,26);
  assert.equal(snapshot({check_status:"failed"}).lead[0].minutes,26);
  assert.equal(snapshot({check_finished:"2026-12-20T09:00:00Z"}).lead[0].minutes,26);
  assert.ok(snapshot({}).next.includes("prepare_independent_briefs_if_work_remains"));
});

test("review uses the final file, not CLI chatter, and fails closed", async () => {
  const review = execute => runCodexReview({base:"main", diff:"+new", task:"scope", execute});
  const clean = {verdict:"clean",findings:[],summary:"checked"};
  const result = await review((args,prompt) => {
    assert.equal(args[args.indexOf("--sandbox")+1],"read-only");
    assert.match(prompt,/scope/);
    writeFileSync(args[args.indexOf("--output-last-message")+1],JSON.stringify(clean));
    return {code:0,out:"unrelated log"};
  });
  assert.equal(result.code,0);
  assert.deepEqual(JSON.parse(result.out),clean);
  assert.equal((await review(()=>({code:0,out:JSON.stringify(clean)}))).error,"review_missing_final_message");
  assert.equal((await review(()=>({code:0,timedOut:true}))).error,"review_timeout");
});
test("manual, failed and blocked rows reflect a confirmed landing without rewriting the queue", () => {
  const tasks = ["manual", "failed", "blocked", "blocked", "manual"].map((status, i) =>
    ({id: "task-" + i, worker_id: "w" + i, status}));
  const before = JSON.stringify(tasks);
  const report = leadSnapshot({tasks}, id => ({
    id: id === "w4" ? "different-worker" : id,
    status: "completed", run_count: 3, check_run: 3, check_status: "passed",
    landed_at: "now", landed_head: id === "w3" ? null : "sha"
  }), true);
  assert.equal(report.counts.landed, 3);
  assert.deepEqual(report.exceptions, ["task-3", "task-4"]);
  assert.deepEqual(report.missing, ["task-4"]);
  assert.equal(JSON.stringify(tasks), before);
});

test("lead handoff separates a test pass from landing and ignores a stale check",()=>{
  const q={maxAwaitingLead:2,tasks:[
    {id:"a",worker_id:"a",status:"done",finished_at:"2026-12-20T16:59Z"},
    {id:"b",worker_id:"b",status:"done",finished_at:"2026-12-20T15:00Z"},
    {id:"c",worker_id:"c",status:"running",phase:"acceptance"},
    {id:"d",status:"pending"}]};
  const get=id=>({id,status:"completed",run_count:2,check_run:id==="c"?1:2,check_status:"passed"});
  const s=leadSnapshot(q,get,true,Date.parse("2026-12-20T17:00Z"));
  assert.equal(s.paused_for_lead,true);
  assert.deepEqual(s.lead.map(x=>x.minutes),[120,1]);
  assert.equal(s.active[0].check,undefined);
  assert.equal(s.counts.landed,undefined);
  const after=leadSnapshot(q,id=>id==="a"?{...get(id),landed_at:"now",landed_head:"hash"}:get(id),false);
  assert.equal(after.paused_for_lead,false);
  assert.equal(after.counts.landed,1);
  assert.equal(q.tasks[0].status,"done");
  assert.equal(after.next[0],"verify_existing_worker_ids");
});

test("lead sees missing worker, empty reserve and stopped queue without starting anything",()=>{
  const absent=leadSnapshot({tasks:[{id:"a",worker_id:"id",status:"running"}]},()=>null,false);
  assert.deepEqual(absent.missing,["a"]);
  assert.ok(absent.next.includes("prepare_independent_briefs_if_work_remains"));
  const idle=leadSnapshot({tasks:[{id:"b",status:"pending"}]},()=>null,false);
  assert.ok(idle.next.includes("check_base_preflight_and_restart_queue"));
});

test("a manually resumed attempt in SQLite is not an empty queue",()=>{
  const q={tasks:[{id:"a",worker_id:"w",status:"manual"},{id:"b",status:"pending"}]};
  const s=leadSnapshot(q,id=>({id,status:"completed",run_count:2,check_run:2,check_status:"running"}),false);
  assert.equal(s.active[0].phase,"acceptance");
  assert.ok(!s.next.includes("check_base_preflight_and_restart_queue"));
});
test("only an explicit lead escalation for this run holds automatic continuation",t=>{
  const folder=mkdtempSync(join(tmpdir(),"queue-escalation-"));
  t.after(()=>rmSync(folder,{recursive:true,force:true}));
  const file=join(folder,"test.sqlite");
  const db=new DatabaseSync(file);
  try {
    db.exec(`CREATE TABLE tasks(id TEXT,run_count INTEGER,landed_at TEXT);
      CREATE TABLE task_events(task_id TEXT,run_id TEXT,actor TEXT,event_type TEXT,payload TEXT);
      INSERT INTO tasks VALUES ('w',2,NULL);`);
    const insert=db.prepare("INSERT INTO task_events VALUES (?,?,?,?,?)");
    insert.run("w","run-w-1","lead","lead.escalated",'{"run":1}');
    insert.run("w","run-w-2","worker","lead.escalated",'{"run":2}');
    insert.run("w","run-w-2","lead","lead.note",'{"run":2}');
    assert.equal(leadHold(file,"w",2),null);
    assert.equal(leadHold(file,"w",1),"worker_changed_before_continuation");
    insert.run("w","run-w-2","lead","lead.escalated",'{"run":2}');
    assert.equal(leadHold(file,"w",2),"lead_escalated");
    db.exec("UPDATE tasks SET run_count=3");
    assert.equal(leadHold(file,"w",3),null);
  } finally {db.close();}
});
test("returning reviews reacquire a model before new work",async()=>{
  const pool=modelSlots(1,()=>{});
  const a=pool.start("a");
  const row={status:"completed",run_count:2,acceptance:{run:2,status:"running"}};
  a.park(row,1);
  assert.equal(pool.free,0);
  a.park(row,2);
  const b=pool.start("b");
  const resumed=a.reacquire(()=>{});
  b.finish();
  assert.throws(()=>pool.start("c"),/model_slot_full/);
  await resumed;
  a.finish();
  assert.equal(pool.free,1);
});
