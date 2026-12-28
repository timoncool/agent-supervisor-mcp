import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync, readdirSync, writeSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setImmediate as yieldLoop } from "node:timers/promises";
import { startAttempt, advanceCycle, createLifecycle, reviewerOrder, inputProducer, reviewSeats, drainingReaders } from "../queue-lifecycle.mjs";
import { managedAttempt, cycleAction, cycleIdentity, openCycleJob, resumeInputs, cycleReply, repairHistory, repairPrompt } from "../queue-cycle-task.mjs";
import { modelSlots } from "../queue-slots.mjs";
import { digest, fileReplySync, writerGone, endedBy, git as projectGit } from "../queue-wake.mjs";
import { fork } from "node:child_process";
import { once, EventEmitter } from "node:events";
import { requiredRepairBase, inputReceipt, checkInputReceipt, reviewedRepairBase, runCycleHelper, checkScreen, recoverScreen, screenNegative, declaredBlocker, linkedBlocker, requiredInput } from "../queue-cycle-task.mjs";
import { reviewRoute } from "../routing.mjs";
import { assertOwner } from "../queue-automation.mjs";
import { investigateTurn } from "../structured-review.mjs";

const hash="a".repeat(40), head="b".repeat(40), tree="c".repeat(40), candidate="d".repeat(40);
function fixture(t,n=1){
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),"supervisor-cycle-")));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const project={session_id:"test",cwd:root,policy_revision:3,branch:"main"};
  const policy={root:()=>project,mode:"auto",digest:"1".repeat(64),retries:3};
  const tasks=Array.from({length:n},(_,i)=>({id:"pkg-"+i,run:1,worker_id:"test-"+i,cwd:root,
    status:"done",admission:{brief_sha256:"0".repeat(64)},result:{run:1,ok:true,workerId:"test-"+i},
    base_commit:hash,owned_paths:[i+".js"],acceptance:{commands:["verify"]}}));
  const file=join(root,"queue.json");
  const brief={cwd:root,title:"test",acceptance:tasks[0].acceptance,owned_paths:["0.js"],runner:"codex"};
  const row={id:"test-0",claimed:0,run_count:1,base_commit:hash,project_root:root,worker:"codex",session_id:"test",
    session_policy_revision:3,workspace_kind:"git_worktree",worktree_path:join(root,"worker"),title:brief.title,
    status:"completed",exit_code:0,owned_paths:JSON.stringify(brief.owned_paths),acceptance:JSON.stringify(brief.acceptance.commands)};
  const verdict={status:"passed",passed:true,run:1,checks:[{command:"verify",exit_code:0,passed:true}]};
  row.acceptance_results=JSON.stringify(verdict);
  const events=[{actor:"supervisor",event_type:"supervisor.acceptance",run_id:"run-test-0-1",
    payload:JSON.stringify({type:"supervisor.acceptance",...verdict})}];
  const owner={identity:"test",check(){}},wake={seats:0,bound:()=>true};
  const control={paused:()=>false,stopped:()=>false,canPublish:()=>true,canReturn:()=>true};
  const queue={tasks},budget={workers:n,limits:{codex:n}},slots=modelSlots(n);
  const init={owner,wake,file,policy,slots,control,notify(){}};
  return {file,project,policy,tasks,task:tasks[0],row,brief,events,init,queue,budget,slots};
}

test("closed setup errors match only the exact negative event in both live and recovered SQL formats",async t=>{
  const {runtimeAttempt}=await import("../../src/app/queue-attempt.js");
  const {task,row}=fixture(t);
  const start="2026-12-27T05:03:03.757Z",end="2026-12-27T05:50:36.663Z";
  const run="run-"+row.id+"-1";
  const message={type:"supervisor.acceptance",status:"failed",passed:false,run:1,
    started_at:start,finished_at:end,checks:[],error:"npm_setup: npm_mount_replaced"};
  const evidence=m=>{const payload=JSON.stringify(m);
    return {acceptance_results:payload,acceptance_event:{task_id:row.id,run_id:run,id:9,seq:3,
      actor:"supervisor",event_type:m.type,stamp:digest(payload)}};};
  Object.assign(row,{...evidence(message),started_at:start,claim_count:0,acceptance_event_count:1,phase:null,
    current_run:{id:run,task_id:row.id,attempt:1,branch:"worker/"+row.id,base_sha:hash,started_at:start,
      finished_at:end,run_status:"completed",worktree_path:row.worktree_path}});
  assert.equal(runtimeAttempt(task,row),"failed");
  const {type,...result}=message;
  const normal=error=>({...row,...evidence({...message,error}),acceptance_results:JSON.stringify({...result,error})});
  assert.equal(runtimeAttempt(task,normal(message.error)),"failed");
  assert.equal(runtimeAttempt(task,normal("cwd_missing")),"failed");
  for(const change of [
    {acceptance_results:JSON.stringify({...result,error:"different"})},
    {acceptance_event:{...row.acceptance_event,actor:"worker"}},
    {acceptance_event:{...row.acceptance_event,run_id:run+"-old"}},
    evidence({...message,type:"supervisor.started"}),
    evidence({...message,started_at:end,finished_at:start}),
    {landed_head:head},{claim_count:1},{acceptance_event_count:2},{cancel_requested_at:start},
    {acceptance_results:JSON.stringify({...message,error:"npm_setup: other"})},
    evidence({...message,status:"passed",passed:true}),evidence({...message,error:""}),
    evidence({...message,stale:true}),evidence({...message,run:2}),evidence({...message,finished_at:""})])
    assert.equal(runtimeAttempt(task,{...row,...change}),undefined);
});

test("a rejected author can pick up a clean sibling landing without another turn, not overlapping, dirty or pinned work",async t=>{
  const {row,project,brief,task,policy}=fixture(t);
  const main=join(project.cwd,"main"), work=row.worktree_path;
  const g=(cwd,...args)=>{
    const r=projectGit(cwd,["-c","user.name=Fixture","-c","user.email=test@example.org",...args]);
    assert.equal(r.status,0,r.stderr);
    return r.stdout.trim();
  };
  mkdirSync(main);
  project.cwd=brief.cwd=task.cwd=row.project_root=main;
  g(main,"init","-b","main");
  function commit(cwd,path,body){
    writeFileSync(join(cwd,path),body+"\n");
    g(cwd,"add","--",path);g(cwd,"commit","-m","fixture");
    return g(cwd,"rev-parse","HEAD");
  }
  const base=commit(main,"0.js","old");
  row.base_commit=task.base_commit=base;
  Object.assign(brief,{workspace:{kind:"git_worktree",base_ref:base},task:"repair",context:{files:[]},sandbox:{allowed_commands:[]}});
  g(main,"worktree","add","--detach",work,base);
  const workerHead=commit(work,"0.js","author");
  const pin={run:1,head:workerHead,tree:g(work,"rev-parse","HEAD^{tree}"),base,report_sha256:digest("review")};
  const job=advanceCycle(startAttempt(task,null,policy),{phase:"repair",reason:"recheck caller",reviewed:pin},policy);
  const select=()=>reviewedRepairBase(job,row,brief,project);
  assert.equal(select(),undefined);
  const sibling=commit(main,"sibling.js","fixed on target");
  assert.equal(select(),sibling);
  const calls=[];
  const result=await cycleAction(job,{context:()=>({row,brief,task,root:project}),cli:(tool,args)=>{
    calls.push(tool);
    assert.equal(args.task_id,row.id);assert.equal(args.expected_run,1);
    assert.equal(args.rebase_onto,sibling);assert.match(args.prompt,/recheck caller/);
    assert.equal(args.acceptance,undefined);assert.equal(args.context_files,undefined);
    return {id:row.id,run_count:2};
  }});
  assert.deepEqual(calls,["resume_worker"]);
  assert.equal(result.phase,"observing");
  assert.equal(g(work,"rev-parse","HEAD"),workerHead);
  assert.equal(reviewedRepairBase(job,row,{...brief,task:"must stay at "+base},project),undefined);
  assert.equal(reviewedRepairBase(job,row,brief,{...project,branch:"other"}),undefined);
  assert.equal(reviewedRepairBase({...job,reviewed:{...pin,tree:hash}},row,brief,project),undefined);
  const overlap=commit(main,"0.js","overlap");
  assert.equal(select(),undefined);
  const stale={...task,result:{...task.result,error:"acceptance_stale_base"}};
  const pending={...job,reviewed:undefined};
  writeFileSync(join(work,"0.js"),"author draft");
  const fromOld=await cycleAction(pending,{context:()=>({row,brief,task:stale,root:project}),cli:(tool,args)=>{
    assert.equal(tool,"resume_worker");assert.equal(args.expected_run,1);
    assert.equal(args.rebase_onto,overlap);assert.match(args.prompt,/older base/);
    assert.equal(args.return_conflict,undefined);
    return {error:"rebase_conflict"};
  }});
  assert.equal(fromOld.return_conflict,true);
  assert.equal(g(work,"diff","--name-only"),"0.js");
  await assert.rejects(cycleAction(pending,{context:()=>({row,brief:{...brief,task:"stay at "+base},task:stale,root:project}),
    cli:()=>assert.fail("pinned base")}),/brief_pinned_base/);
  const supplied={...job,reviewed:undefined,supplied_input:{id:"producer",head:sibling}};
  assert.equal(requiredRepairBase(supplied,row,brief,project),overlap);
  const issued=await cycleAction(supplied,{context:()=>({row,brief,task,root:project}),cli:(tool,args)=>{
    assert.equal(tool,"resume_worker");
    assert.equal(args.expected_run,1);
    assert.equal(args.rebase_onto,overlap);
    assert.match(args.prompt,/Prerequisite producer/);
    return {id:row.id,run_count:2};
  }});
  assert.equal(issued.phase,"observing");
  const conflict=await cycleAction(supplied,{context:()=>({row,brief,task,root:project}),cli:(_,args)=>{
    assert.equal(args.return_conflict,undefined);
    return {error:"rebase_conflict",reason:"replay failed"};
  }});
  const next=advanceCycle(supplied,conflict,policy);
  assert.equal(next.return_conflict,true);
  assert.equal(next.issue,"recheck caller");
  const returned=await cycleAction(next,{context:()=>({row,brief,task,root:project}),cli:(tool,args)=>{
    assert.equal(args.expected_run,1);assert.equal(args.return_conflict,true);
    assert.equal(args.rebase_onto,overlap);assert.equal(args.acceptance,undefined);
    assert.match(args.prompt,/recheck caller/);
    return {error:"rebase_conflict",reason:"unsafe"};
  }});
  assert.equal(returned.retry,true);
  assert.throws(()=>requiredRepairBase(supplied,row,{...brief,task:"stay at "+base},project),/brief_pinned_base/);
  assert.throws(()=>requiredRepairBase({...supplied,supplied_input:{head:workerHead}},row,brief,project),/input_history_changed/);
  assert.throws(()=>requiredRepairBase(supplied,row,brief,{...project,branch:"other"}),/target_changed/);
  assert.equal(requiredRepairBase(supplied,{...row,base_commit:overlap},brief,project),undefined);
  commit(main,"0.js","old");
  writeFileSync(join(work,"0.js"),"uncommitted\n");
  assert.equal(select(),undefined);
});

test("PID reuse after acceptance cannot consume a writer slot or confirm an ambiguous run",()=>{
  const cutoff="2026-01-01T01:00:00.000Z", at=Date.parse(cutoff);
  const a={run:2,supervisor_pid:741,status:"running",passed:null,started_at:cutoff};
  const row={pid:123,run_count:2,run_host_pid:741,claimed:0,claim_count:0,acceptance_event_count:0,
    status:"completed",acceptance_results:JSON.stringify(a),current_run:{started_at:"2026-01-01T00:59:59.000Z"}};
  const io={absent:()=>false,birthTime:p=>p===123?at+2000:at-2000};
  assert.equal(writerGone(row,io),true);
  for(const b of [at-1,at,NaN,null,Infinity,Date.now()+5000])
    assert.equal(writerGone(row,{...io,birthTime:()=>b}),false);
  for(const change of [{run_count:3},{status:"running"},{run_host_pid:3},{claimed:1},{claim_count:1},
      {acceptance_event_count:1},{current_run:null},{acceptance_results:"{}"}])
    assert.equal(writerGone({...row,...change},io),false);
  assert.equal(writerGone(row,{...io,absent:()=>undefined}),false);
  assert.equal(endedBy(123,null,io),false);
  assert.equal(endedBy(123,cutoff,{absent:()=>true,birthTime:()=>assert.fail()}),true);
});

test("pre-build review runs in the owner pool without an extra coder or a fake test",async t=>{
  const {init,policy,project,queue,task,budget,slots,file}=fixture(t);
  task.status="running";
  task.phase="acceptance";
  policy.roots=[project];
  init.owner.identity=digest("active");
  const request={worker:task.worker_id,run:task.run,tree,base:hash,pid:process.pid,
    nonce:"00000000-0000-4000-8000-000000000001",owner:init.owner.identity};
  const mailbox=join(project.cwd,"data");
  init.wake.buildReview=()=>request;
  const calls=[];
  const cycle=createLifecycle({...init,mailbox,open:async job=>{
    calls.push(job);
    return {screen:{verdict:"issues",reason:"bad destination",sha256:digest("early report")}};
  }});
  const root=join(mailbox,"review-before-build"),marker=join(root,digest("test")+".json");
  assert.equal(JSON.parse(readFileSync(marker)).identity,init.owner.identity);
  await cycle.tick(queue,budget);
  assert.equal(slots.free,1);
  await yieldLoop();
  cycle.collect();
  const reply=JSON.parse(readFileSync(join(root,request.nonce+".json")));
  assert.equal(reply.verdict,"issues");
  assert.deepEqual(reply.request,request);
  await cycle.tick(queue,budget);
  await cycle.drain();
  assert.equal(calls.length,1);
  assert.equal(calls[0].phase,"screen");
  assert.equal(task.status,"running");
  assert.equal(readdirSync(file+".cycle").length,0);
  assert.throws(()=>readFileSync(marker));
});

test("early diff is the submitted tree, not HEAD. Only this exact approved report survives host checks",async t=>{
  const {file,task,brief,row,project,policy}=fixture(t);
  const job={file,worker:row.id,run:1,phase:"screen",owner:digest("owner"),contract:task.admission.brief_sha256,
    policy:policy.digest,id:task.id};
  const req=job.request={worker:row.id,run:1,base:hash,tree,owner:job.owner,pid:33,
    nonce:"00000000-0000-4000-8000-000000000001"};
  task.status="running";
  task.phase="acceptance";
  row.run_host_pid=33;
  row.exit_code=null;
  row.acceptance_results=JSON.stringify({run:1,supervisor_pid:33,status:"running",review_request:req});
  const context=()=>({row,task,brief,root:project,...checkScreen(job,task,brief,row,project,[])});
  for(const change of [{claimed:1},{run_host_pid:92},{session_id:"not-us"},{run_count:2},{cancel_requested_at:"yes"}])
    assert.throws(()=>checkScreen(job,task,brief,{...row,...change},project,[]),/snapshot_changed/);
  let work;
  const clean=await cycleAction(job,{context,git:(_cwd,args)=>{
    assert.deepEqual(args.slice(-3),[hash,tree,"--"]);
    return {status:0,stdout:"changed lines"};},review:async (input,opts)=>{
      assert.equal(opts.snapshotDiff,"changed lines");
      assert.equal(opts.snapshotTree,tree);
      work=join(opts.outDir,"review-test-0-r1.txt");
      writeFileSync(work,"CLEAN");
      return {ok:true,findings:[],reviewFile:work,sha256:digest("CLEAN"),...reviewRoute(input)};
    }});
  assert.equal(clean.screen.verdict,"clean");
  const pin={base:hash,head,run:1,tree};
  const accepted={...row,exit_code:0,acceptance_results:JSON.stringify({run:1,status:"passed",
    passed:true,pre_review:{...clean.screen,request:req}})};
  const recover=(change={},r=accepted,route=reviewRoute(brief))=>recoverScreen(job,r,{...pin,...change},route);
  assert.ok(recover()?.reused);
  assert.equal(recover({},{...accepted,acceptance_results:JSON.stringify(
    {...JSON.parse(accepted.acceptance_results),status:"failed",passed:false})}),undefined);
  assert.equal(recover({tree:head}),undefined);
  assert.equal(recover({base:tree}),undefined);
  assert.equal(recover({run:2}),undefined);
  assert.equal(recover({},{...accepted,run_host_pid:34}),undefined);
  assert.equal(recover({},accepted,{...reviewRoute(brief),effort:"other"}),undefined);
  writeFileSync(work,"CLEAN\n");
  assert.equal(recover(),undefined);
});

test("a rejected screen is author feedback, never a test pass or a fabricated command failure",t=>{
  const {task,row,project,brief,events}=fixture(t);
  row.run_host_pid=33;
  const gate={verdict:"issues",reason:"reproduce the defect",sha256:digest("negative"),
    request:{worker:row.id,run:1,pid:33,base:hash,tree}};
  const result={status:"failed",passed:false,run:1,checks:[],pre_review:gate,error:"review_before_build: "+gate.reason};
  row.acceptance_results=JSON.stringify(result);
  events[0].payload=JSON.stringify({type:"supervisor.acceptance",...result});
  assert.deepEqual(cycleIdentity(task,brief,row,project,events),
    {repair:gate.reason,rejected_tree:tree,rejected_base:hash});
  assert.throws(()=>cycleIdentity(task,brief,row,project,[]),/cycle_receipt_changed/);
});

test("verified negative history follows the same author only, not authorization or unrelated attempts",t=>{
  const {task,policy,file}=fixture(t);
  const job={...startAttempt(task,null,policy),file,run:9,returns:7};
  function write(run,title,override={},tampered=false) {
    const key=job.worker+"-r"+run;
    const dir=join(file+".cycle","reports",key);
    mkdirSync(dir,{recursive:true});
    const output=join(dir,"review-"+key+".txt");
    const body=title==="CLEAN"?title:"- [P1] "+title+"\nscenario";
    writeFileSync(output,body);
    writeFileSync(output+".receipt",JSON.stringify({version:1,id:task.id,worker:job.worker,
      contract:job.contract,policy:job.policy,run,base:hash,head,tree,sha256:digest(tampered?"other":body),...override}));
  }
  write(1,"obsolete");
  write(2,"prior");
  write(3,"foreign",{worker:"unrelated"});
  write(4,"changed",{contract:"f".repeat(64)});
  write(5,"tampered",{},true);
  write(6,"CLEAN");
  write(7,"prior");
  write(8,"recent");
  write(9,"current");
  const history=repairHistory(job);
  assert.deepEqual(history.map(r=>r.run),[8,7]);
  const prompt=repairPrompt("now",history);
  assert.match(prompt,/recent/);
  assert.match(prompt,/prior/);
  assert.doesNotMatch(prompt,/obsolete|foreign|tampered|CLEAN/);
  assert.deepEqual(repairHistory({...job,policy:"f".repeat(64)}),[]);
});

test("same tree with reworded reviews uses existing retry policy, a different tree clears the streak",t=>{
  const {task,policy}=fixture(t);
  let current=startAttempt(task,null,policy);
  const report=(state,text,tip=tree)=>advanceCycle(state,{phase:"repair",reviewed:{base:hash,tree:tip},reason:text},policy,1000);
  const first=report(current,"initial");
  current=startAttempt({...task,run:2},{...first,phase:"observing"},policy);
  const second=report(current,"rephrased");
  assert.equal(second.fault_streak,2);
  current=startAttempt({...task,run:3},{...second,phase:"observing",diagnoses:2,diagnosed_at:2},policy);
  assert.ok(report(current,"again").after>1000);
  assert.equal(report(current,"different",candidate).fault_streak,1);
  assert.equal(report(current,"different",candidate).after,0);
  assert.equal(advanceCycle(current,{phase:"prepare"},policy).fault_streak,undefined);
});

test("diagnosis receives the current structured blocker, not just the worker summary or an old report",async t=>{
  const {task,policy,row,brief,project}=fixture(t);
  const job={...startAttempt(task,null,policy),phase:"diagnose",returns:3,issue:"same failed scenario"};
  const summary="Two defects still outside scope";
  const evidence={run:task.run,structured_report:{valid:true,report:{
    result:summary,verification:["checked jobs.rs"],not_done:["queue.rs:170 drops the render error"]}}};
  row.last_message=summary;
  async function diagnosis(input) {
    row.run_evidence=input;
    let received;
    const reply=await cycleAction(job,{context:()=>({task,brief,row,root:project}),
      cli:()=>assert.fail("no dispatch"),diagnose:async(_,details)=>{
        received=details.lastReport;
        return {advice:"verify the caller"};
      }});
    assert.equal(reply.phase,"repair");
    return received;
  }
  const report=await diagnosis(JSON.stringify(evidence));
  assert.match(report,/queue\.rs:170/);
  assert.match(report,/checked jobs\.rs/);
  assert.equal(await diagnosis(JSON.stringify({...evidence,run:task.run-1})),summary);
  assert.equal(await diagnosis("not json"),summary);
  evidence.structured_report.valid=false;
  assert.equal(await diagnosis(JSON.stringify(evidence)),summary);
});

test("escalation reads only, keeps the run pinned and returns advice to the author, never to land",async t=>{
  const {task,policy,row,brief,project}=fixture(t);
  const s={...startAttempt(task,null,policy),returns:policy.retries};
  const job=advanceCycle(s,{phase:"repair",reason:"test A fails"},policy);
  assert.equal(job.phase,"diagnose");
  const commands=[];
  const io={context:()=>({task,brief,row,root:project}),cli:(name,args)=>{
    commands.push(name);
    assert.equal(args.expected_run,task.run);
    assert.equal(args.task_id,task.worker_id);
    assert.match(args.prompt,/test A fails/);
    assert.match(args.prompt,/repair the boundary/);
    return {id:task.worker_id,run_count:task.run+1};
  },diagnose:async (_brief,details)=>investigateTurn({flags:[],details,execute:async(args,prompt)=>{
    assert.equal(args[args.indexOf("--sandbox")+1],"read-only");
    assert.match(prompt,/test A fails/);
    writeFileSync(args[args.indexOf("--output-last-message")+1],"repair the boundary");
    return {code:0};
  }})};
  const result=await cycleAction(job,io);
  assert.equal(commands.length,0);
  const repair=advanceCycle(job,result,policy);
  assert.equal(repair.phase,"repair");
  assert.equal(repair.diagnosed_at,policy.retries);
  assert.equal((await cycleAction(repair,io)).phase,"observing");
  assert.deepEqual(commands,["resume_worker"]);
  assert.deepEqual(await cycleAction(job,{...io,diagnose:async()=>({})}),{retry:true,reason:"diagnosis_unavailable"});
  let count=0;
  await assert.rejects(cycleAction(job,{...io,context:()=>({...io.context(),row:{...row,run_count:++count}})}),
    /cycle_attempt_changed/);
  assert.equal(advanceCycle(job,{retry:true,reason:"explicit_hold"},policy).phase,"held");
});

test("unchanged no_work and two_stall are diagnosed with the blocker, never auto-passed or blindly reissued",async t=>{
  const {task,policy,brief,row,project,events}=fixture(t);
  const output="d".repeat(64);
  const evidence={run:1,output_changed:false,output_before:output,output_after:output,
    structured_report:{valid:true,report:{result:"blocked",verification:[],not_done:["caller outside ownership"]}}};
  const read=(attention_reason,delta={})=>cycleIdentity(task,brief,{...row,attention_reason,
    run_evidence:JSON.stringify({...evidence,...delta})},project,events);
  const first=startAttempt(task,null,policy);
  const run=async verdict=>cycleAction(first,{context:()=>({row,...verdict}),cli:()=>assert.fail("no landing")});
  const empty=await run(read("no_work"));
  assert.match(empty.reason,/caller outside ownership/);
  assert.equal(advanceCycle(first,empty,policy,1).phase,"repair"); // diagnosis needs a prior return
  const job={...first,returns:1};
  const diagnose=advanceCycle(job,empty,policy,1000);
  assert.equal(diagnose.phase,"diagnose");
  const fix=advanceCycle(diagnose,{phase:"repair",reason:"apply advice",diagnoses:1,diagnosed_at:1},policy,2000);
  assert.equal(fix.after,0);
  const resume=(s,n)=>startAttempt({...task,run:n},advanceCycle(s,{phase:"observing"},policy),policy);
  const next=resume(fix,2);
  const again=advanceCycle(next,await run(read("two_stall")),policy,3000);
  assert.equal(again.phase,"repair");
  assert.equal(again.after,123000);
  assert.equal(startAttempt({...task,run:2},again,policy).after,123000);
  const changed=advanceCycle(next,await run(read("no_work",{output_changed:true})),policy,3000);
  assert.equal(changed.empty_streak,undefined);
  for(const delta of [{run:2},{output_before:"e".repeat(64)},{output_before:"bad",output_after:"bad"}])
    assert.equal((await run(read("two_stall",delta))).empty_output,undefined);
  const due={...next,returns:policy.retries+1};
  const delayed=advanceCycle(due,empty,policy,3000);
  assert.equal(delayed.phase,"diagnose");
  assert.equal(delayed.after,123000);
  const other=advanceCycle(next,{...empty,empty_output:"e".repeat(64)},policy,3000);
  assert.equal(other.empty_streak,1);
  assert.equal(other.after,0);
  assert.equal(advanceCycle(next,{phase:"prepare"},policy).empty_output,undefined);
});
test("a negative experiment avoids an empty-commit loop; real delivery resets only its own delay",t=>{
  const {task,policy}=fixture(t);
  const first=startAttempt(task,null,policy);
  const s={...first,diagnoses:1,returns:3,diagnosed_at:3};
  const empty=advanceCycle(s,{phase:"repair",reason:"no_delivery"},policy,1000);
  assert.equal(empty.after,61000);
  assert.equal(empty.phase,"repair");
  const next=startAttempt({...task,run:2},advanceCycle(empty,{phase:"observing"},policy),policy);
  assert.equal(next.empty_streak,1);
  assert.equal(advanceCycle(next,{phase:"repair",reason:"no_delivery"},policy,1000).after,121000);
  assert.equal(advanceCycle(next,{phase:"prepare"},policy).empty_streak,undefined);
  assert.equal(advanceCycle(next,{phase:"repair",reason:"test A failed"},policy).after,0);
  assert.equal(advanceCycle(first,{phase:"repair",reason:"no_delivery"},policy).after,0);
});
test("a superseded run is held before capacity checks; adjacent returns see each other's reservations",async t=>{
  const {init,file,queue,budget,tasks}=fixture(t,3);
  const started=[];
  init.wake.explicitHold=t=>t===tasks[0];
  init.control.canReturn=(_task,starting)=>!starting.length;
  const cycle=createLifecycle({...init,open:async job=>{
    if(job.phase==="review")return {phase:"repair",reason:"change"};
    started.push(job.id);
    return {phase:"observing",next_run:job.run+1};
  }});
  await cycle.tick(queue,budget);await yieldLoop();cycle.collect();
  assert.equal(JSON.parse(readFileSync(join(file+".cycle","pkg-0.json"))).phase,"held");
  await cycle.tick(queue,budget);await yieldLoop();cycle.collect();
  assert.deepEqual(started,["pkg-1"]);
  await cycle.tick(queue,budget);await cycle.drain();
  assert.deepEqual(started,["pkg-1","pkg-2"]);
});
test("repair upgrades only the same committed input on a descendant; the review survives CLI retries",async t=>{
  const {row,project,brief,task,policy}=fixture(t);
  const path=join(project.cwd,"input.txt"),old=Buffer.from("old"),current=Buffer.from("new");
  const ref={path,sha256:digest(old)};
  row.input_context=JSON.stringify({context:[ref]});
  Object.assign(brief,{workspace:{base_ref:hash},context:{files:[ref]},sandbox:{allowed_commands:[]}});
  writeFileSync(path,old);
  assert.deepEqual(resumeInputs(row,brief,()=>assert.fail()),{});
  writeFileSync(path,current);
  function git(cwd,args){
    assert.equal(cwd,project.cwd);
    if(args[0]==="rev-parse")return {status:0,stdout:head};
    if(args[0]==="merge-base")return {status:0};
    assert.equal(args[0],"cat-file");
    return {status:0,stdout:args[2]===hash+":input.txt"?old:current};
  }
  const previous=startAttempt(task,null,policy);
  const repair=advanceCycle(previous,{phase:"repair",reason:"Fix validation"},policy);
  const failed=advanceCycle(repair,{retry:true,reason:"target_changed:context"},policy);
  const result=await cycleAction(failed,{git,context:()=>({row,root:project,task,brief}),cli:(_,args)=>{
    assert.match(args.prompt,/Fix validation/);
    assert.equal(args.rebase_onto,head);
    assert.deepEqual(args.context_files,[{path,sha256:digest(current)}]);
    assert.equal(args.expected_run,1);
    return {id:task.worker_id,run_count:2};
  }});
  assert.equal(result.phase,"observing");
  assert.throws(()=>resumeInputs(row,brief,()=>({status:1})));
  writeFileSync(path,"not committed");
  assert.throws(()=>resumeInputs(row,brief,git),/context_changed/);
  assert.throws(()=>resumeInputs(row,{...brief,context:{files:[]}},git),/cycle_context_changed/);
});

test("recover only a pre-fix context failure, never a held worker or exhausted coding budget",t=>{
  const {task,policy}=fixture(t);
  const old={...startAttempt(task,null,policy),phase:"escalated",failed_stage:"repair",returns:2,errors:3,
    reason:"error\ncontext source changed: /source"};
  const fresh=startAttempt(task,old,policy);
  assert.equal(fresh.phase,"review");
  assert.equal(fresh.returns,2);
  assert.equal(fresh.recovered_context.reason,old.reason);
  for(const change of [{phase:"held"},{failed_stage:"review"},{reason:"explicit_hold"},{recovered_context:{}}]){
    const other={...old,...change};
    assert.equal(startAttempt(task,other,policy),other);
  }
});

test("receipt, scope, session, claim and hold are checked before any automatic continuation",t=>{
  const {task,row,brief,events,project,policy}=fixture(t);
  const inspect=(change={},input=events)=>cycleIdentity(task,brief,{...row,...change},project,input);
  assert.ok(managedAttempt(task,policy));
  assert.ok(!managedAttempt({...task,manual_check:true},policy));
  assert.ok(!managedAttempt({...task,result:{...task.result,issuance_unknown:true}},policy));
  assert.deepEqual(inspect(),{passed:true});
  for(const delta of [{claimed:1},{run_count:2},{base_commit:head},{title:"other"},{session_id:"other"},
    {exit_code:null},{owned_paths:'["x.js"]'},{acceptance:'["other"]'},{attention_reason:"human"}])
    assert.throws(()=>inspect(delta));
  assert.throws(()=>inspect({},[]),/receipt/);
  assert.throws(()=>inspect({},[...events,...events]),/receipt/);
  const hold={actor:"lead",event_type:"lead.escalated",run_id:"run-test-0-1",payload:JSON.stringify({text:"stop",run:1})};
  assert.throws(()=>inspect({},[...events,hold]),/explicit_hold/);
  task.status="failed";task.result.error="no_delivery";
  const automatic={...hold,payload:JSON.stringify({text:"no_delivery:pkg-0:1:"+hash+":empty",run:1})};
  assert.match(inspect({},[...events,automatic]).repair,/empty/);
  assert.throws(()=>inspect({},[...events,automatic,hold]),/explicit_hold/);
});

test("empty command output and pre-command setup failures keep their specific diagnosis",t=>{
  const {task,brief,row,project,events}=fixture(t);
  for(const result of [{error:"npm_setup: install mismatched",checks:[]},
    {checks:[{command:"verify",passed:false,output_tail:"",error:"cargo_target_changed"}]}]){
    const verdict={status:"failed",passed:false,run:1,...result};
    const payload=JSON.stringify({type:"supervisor.acceptance",...verdict});
    const state=cycleIdentity(task,brief,{...row,acceptance_results:JSON.stringify(verdict)},project,[{...events[0],payload}]);
    assert.ok(state.repair.includes(result.error??result.checks[0].error));
  }
});

test("exact review evidence survives preparation and only the tested candidate can publish",async t=>{
  const {project,brief,row,task,file,policy}=fixture(t);
  const sent=[];
  const cli=(tool,args)=>{
    sent.push({tool,args});
    if(args.checkpoint_run)return {checkpoint:{base:hash,head,tree,run:1}};
    const integration={candidate,parent:hash,report_sha256:args.reviewed.report_sha256};
    if(args.prepare_only)return {prepared:true,candidate,integration};
    return {head:args.prepared_head,integration};
  };
  const context=()=>({passed:true,root:project,brief,row,task});
  const review=(b,{outDir})=>{
    const reviewFile=join(outDir,"report");
    writeFileSync(reviewFile,"CLEAN");
    return {ok:true,findings:[],reviewFile};
  };
  const state={...startAttempt(task,null,policy),file};
  const io={cli,context,review};
  const accepted=await cycleAction(state,io);
  assert.equal(accepted.reviewed.report_sha256,digest("CLEAN"));
  const prepared=await cycleAction({...state,...accepted},io);
  assert.equal(prepared.phase,"publish");
  const done=await cycleAction({...state,...accepted,...prepared},io);
  assert.deepEqual(done,{phase:"landed",head:candidate});
  assert.equal(sent.length,3);
  assert.ok(sent.every(s=>s.tool==="land_worker" && s.args.task_id==="test-0" && !s.args.ignore_acceptance));
  assert.equal(sent[2].args.prepared_head,candidate);
  writeFileSync(accepted.review_file,"edited");
  await assert.rejects(cycleAction({...state,...accepted,...prepared},io),/review_changed/);
  assert.equal(sent.length,3);
});

test("replay binds accepted reports to exact code, contract, model and bytes",async t=>{
  const {project,brief,row,task,file,policy}=fixture(t);
  const job={...startAttempt(task,null,policy),file};
  const pin={base:hash,head,tree,run:1};
  let reviews=0;
  const io={context:()=>({passed:true,root:project,brief,row,task}),
    cli:()=>({checkpoint:pin}),review:(b,{outDir})=>{
      reviews++;
      const reviewFile=join(outDir,"review-"+row.id+"-r1.txt");
      writeFileSync(reviewFile,"CLEAN");
      return {ok:true,findings:[],reviewFile};
    }};
  const original=await cycleAction(job,io);
  assert.equal(original.phase,"prepare");
  assert.equal((await cycleAction(job,io)).phase,"prepare");
  assert.equal(reviews,1);
  pin.tree="f".repeat(40);
  await cycleAction(job,io);assert.equal(reviews,2);
  task.review_effort="high";
  await cycleAction(job,io);assert.equal(reviews,3);
  writeFileSync(original.review_file,"modified");
  await cycleAction(job,io);assert.equal(reviews,4);
  await cycleAction({...job,contract:"c".repeat(64)},io);assert.equal(reviews,5);
});

test("unchanged rejected repair goes to diagnosis, never to publication or redundant review",async t=>{
  const {project,brief,row,task,file,policy}=fixture(t);
  const {parseReviewFindings}=await import("../supervisor-autoreview.mjs");
  const first={...startAttempt(task,null,policy),file};
  let reviews=0;
  const pin={base:hash,head,tree,run:1};
  const io={context:()=>({passed:true,root:project,brief,row,task}),
    cli:(_name,args)=>{assert.equal(args.checkpoint_run,pin.run);return {checkpoint:pin};},
    review:(_b,{outDir,round})=>{
      reviews++;
      const reviewFile=join(outDir,"review-"+row.id+"-r"+round+".txt");
      const text=round===1?"- [P1] 0.js:1 - wrong cache key":"CLEAN";
      writeFileSync(reviewFile,text);
      return {ok:true,findings:parseReviewFindings(text),reviewFile};
    }};
  const prior=await cycleAction(first,io);
  assert.equal(prior.phase,"repair");
  const next={...first,run:2,returns:1};
  pin.run=row.run_count=2;
  const evidence={run:2,output_changed:false,output_before:"a".repeat(64),output_after:"a".repeat(64)};
  row.run_evidence=JSON.stringify(evidence);
  const result=await cycleAction(next,io);
  assert.equal(reviews,1);
  assert.equal(result.phase,"repair");
  assert.match(result.reason,/wrong cache key/);
  assert.equal(result.reviewed,undefined);
  assert.equal(result.unchanged_from,1);
  const diagnosed=advanceCycle(next,result,policy);
  assert.equal(diagnosed.phase,"diagnose");
  assert.match(diagnosed.issue,/wrong cache key/);
  assert.equal((await cycleAction(diagnosed,{...io,diagnose:()=>({advice:"fix key"})})).phase,"repair");
  // Even on byte-identical output the base, tree, policy, contract and
  // attested bytes must still match. Vary only one key per check.
  io.review=()=>{throw Error("independent review required");};
  for(const change of [{policy:"9".repeat(64)},{contract:"3".repeat(64)}]){
    await assert.rejects(cycleAction({...next,...change},io),/independent review required/);
  }
  pin.tree="d".repeat(40);
  await assert.rejects(cycleAction(next,io),/independent review required/);
  pin.tree=tree;
  row.run_evidence=JSON.stringify({...evidence,output_changed:true});
  await assert.rejects(cycleAction(next,io),/independent review required/);
  row.run_evidence=JSON.stringify(evidence);
  writeFileSync(prior.review_file,"- [P1] 0.js:1 - different message");
  await assert.rejects(cycleAction(next,io),/independent review required/);
  io.review=(_b,{outDir,round})=>{
    reviews++;
    const reviewFile=join(outDir,"review-"+row.id+"-r"+round+".txt");
    writeFileSync(reviewFile,"CLEAN");
    return {ok:true,findings:[],reviewFile};
  };
  // Do not use an earlier positive review even if every input still matches.
  row.run_evidence=JSON.stringify({...evidence,run:1});
  assert.equal((await cycleAction(next,io)).phase,"prepare");
  row.run_evidence=JSON.stringify({...evidence,run:3});
  const third={...next,run:3,returns:2};
  pin.run=row.run_count=3;
  assert.equal((await cycleAction(third,io)).phase,"prepare");
  assert.equal(reviews,3);
});

test("diagnostic advice must not evict the last findings in a long report",async t=>{
  const {task,row,brief,policy,project}=fixture(t);
  const issue="first finding\n"+"a".repeat(5600)+"\nlast finding";
  const job={...startAttempt(task,null,policy),phase:"diagnose",returns:3,issue};
  const result=await cycleAction(job,{context:()=>({task,brief,row,root:project}),
    diagnose:()=>({advice:"specific fix "+"b".repeat(4190)})});
  assert.ok(result.reason.startsWith(issue));
  assert.match(result.reason,/specific fix/);
  assert.ok(result.reason.length<=8000);
});

test("interrupted legacy report can supply authenticated negative feedback only",async t=>{
  const {recoverReview}=await import("../queue-cycle-task.mjs");
  const {row,file}=fixture(t);
  const at=new Date(10000).toISOString();
  row.completed_at=at;
  const job={interrupted_at:at},pin={head},git=()=>({status:0,stdout:head+" 9"});
  const recover=(previous=job)=>recoverReview(file,previous,pin,{},row,git);
  writeFileSync(file,JSON.stringify({findings:[],verdict:"clean"}));
  assert.equal(recover(),undefined);
  const findings=[{priority:1,title:"bad range",body:"reject zero",code_location:{absolute_file_path:"a"}}];
  writeFileSync(file,JSON.stringify({findings,verdict:"issues"}));
  assert.equal(recover({}),undefined);
  assert.equal(recover().findings.length,1);
  assert.equal(recover({interrupted_at:"bad"}),undefined);
  assert.equal(recoverReview(file,job,{head:hash},{},row,git),undefined);
  writeFileSync(file+".receipt","{}");
  assert.equal(recover(),undefined);
});

test("a failed check and a review finding return to the exact worker, never land on the last round",async t=>{
  const {project,brief,row,task,file,policy}=fixture(t);
  const state={...startAttempt(task,null,policy),file};
  const context=()=>({root:project,brief,row,task,repair:"missing regression test"});
  const repair=await cycleAction(state,{context});
  assert.equal(repair.phase,"repair");
  const next=await cycleAction({...state,...repair},{context,cli:(tool,args)=>{
    assert.equal(tool,"resume_worker");
    assert.equal(args.task_id,row.id);
    assert.equal(args.expected_run,1);
    assert.match(args.prompt,/missing regression test/);
    return {id:row.id,run_count:2};
  }});
  assert.equal(next.phase,"observing");
  const end=advanceCycle({...state,returns:3},repair,policy);
  assert.equal(end.phase,"diagnose");
  const at=advanceCycle({...state,errors:2},{retry:true,reason:"preparation_stale"},policy,500);
  assert.equal(at.phase,"review");
  assert.ok(at.after>500);
  assert.equal(advanceCycle(at,{retry:true,reason:"explicit_hold"},policy).phase,"held");
});

test("an explicit scope blocker needs a current report, matching diagnosis and a unique independent producer",t=>{
  const {row,task,queue,project,brief,events}=fixture(t);
  const file="src/book_import.rs";
  task.read_paths=[file];
  const report={result:"Заблокировано. Исправить только через lock-файлы невозможно.",
    verification:["reproduced"],not_done:["Отдельное исправление book_import.rs и тесты"]};
  row.run_evidence=JSON.stringify({run:1,structured_report:{valid:true,report}});
  const blocked=declaredBlocker(row,1);
  assert.match(blocked,/book_import/);
  assert.equal(declaredBlocker(row,2),undefined);
  assert.equal(declaredBlocker({...row,run_evidence:JSON.stringify({run:1,structured_report:{valid:true,
    report:{...report,result:"Ready, host tests pending"}}})},1),undefined);
  assert.equal(requiredInput(task,blocked,"try again"),undefined);
  const state={required_input:requiredInput(task,blocked,"fix src/book_import.rs before upgrading")};
  assert.equal(state.required_input,file);
  assert.match(cycleIdentity(task,brief,row,project,events).repair,/book_import/);
  const producer={id:"upstream",cwd:task.cwd,status:"pending",owned_paths:[file]};
  queue.tasks.push(producer);
  assert.equal(inputProducer(task,state,queue),producer);
  producer.depends_on=[task.id];
  assert.equal(inputProducer(task,state,queue),undefined);
  producer.depends_on=[];
  queue.tasks.push({...producer,id:"ambiguous"});
  assert.equal(inputProducer(task,state,queue),undefined);
  queue.tasks.pop();
  producer.status="landed";
  assert.equal(inputProducer(task,state,queue),undefined);
});

test("a repair waits without a slot for the independent prerequisite, then resumes without intervention",async t=>{
  const {task,init,queue,slots,budget}=fixture(t);
  task.read_paths=["src/import.rs"];
  const upstream={id:"fix",status:"running",cwd:task.cwd,owned_paths:task.read_paths};
  queue.tasks.push(upstream);
  const calls=[];
  const cycle=createLifecycle({...init,open:async job=>{
    calls.push(job.phase);
    if(job.phase==="review")return {phase:"repair",required_input:task.read_paths[0],reason:"broken input"};
    assert.deepEqual(job.supplied_input,{id:"fix",worker:"worker-fix",head,run:2});
    return {phase:"observing",next_run:2};
  }});
  await cycle.tick(queue,budget);await yieldLoop();cycle.collect();
  await cycle.tick(queue,budget);await yieldLoop();
  assert.deepEqual(calls,["review"]);
  assert.equal(slots.free,1);
  upstream.status="landed";
  await cycle.tick(queue,budget);await yieldLoop();
  assert.deepEqual(calls,["review"]);
  Object.assign(upstream,{worker_id:"worker-fix",run:2,landed_head:head});
  await cycle.tick(queue,budget);await cycle.drain();
  assert.deepEqual(calls,["review","repair"]);
});

test("a negative from a previous submission can save work only on exactly the rejected inputs",t=>{
  const {file,task,row,policy,brief}=fixture(t);
  const route=reviewRoute(brief);
  const job={...startAttempt(task,null,policy),run:2,returns:1,file,request:{tree,base:hash}};
  const path=join(file+".cycle","reports",row.id+"-r1");
  mkdirSync(path,{recursive:true});
  const output=join(path,"review-"+row.id+"-r1.txt");
  const txt="- [P1] silent data loss\nincorrect order";
  writeFileSync(output,txt);
  const receipt={version:1,worker:job.worker,id:job.id,policy:job.policy,contract:job.contract,
    run:1,head,tree,base:hash,route,sha256:digest(txt)};
  writeFileSync(output+".receipt",JSON.stringify(receipt));
  assert.equal(screenNegative(job,row,route).source,"unchanged");
  for(const diff of [{contract:digest("other")},{policy:digest("next")},{request:{tree:head,base:hash}},
      {request:{tree,base:head}},{returns:0}])
    assert.equal(screenNegative({...job,...diff},row,route),undefined);
  assert.equal(screenNegative(job,row,{...route,model:"different"}),undefined);
  writeFileSync(output,"CLEAN");
  assert.equal(screenNegative(job,row,route),undefined);
  writeFileSync(output+".receipt",JSON.stringify({...receipt,sha256:digest("CLEAN")}));
  assert.equal(screenNegative(job,row,route),undefined);
});

test("a busy model pool never delays routing an existing verified failure or starts another provider",async t=>{
  const {queue,init,policy,budget,tasks,slots,row,brief,project}=fixture(t,2);
  policy.reviewers=1;
  const slow=Promise.withResolvers(),calls=[];
  const cycle=createLifecycle({...init,open:async job=>{
    calls.push([job.id,job.phase,!!job.probe_only]);
    if(job.probe_only)return cycleAction(job,{context:()=>({row,brief,root:project,task:tasks[1],repair:"fix failing check"}),
      cli:()=>assert.fail("no checkpoint needed"),review:()=>assert.fail("no provider")});
    if(job.phase==="repair")return {phase:"observing",next_run:2};
    return slow.promise;
  }});
  await cycle.tick(queue,budget);await yieldLoop();cycle.collect();
  assert.deepEqual(calls,[["pkg-0","review",false],["pkg-1","review",true]]);
  await cycle.tick(queue,budget);await yieldLoop();
  assert.deepEqual(calls[2],["pkg-1","repair",false]);
  slow.resolve({phase:"repair",reason:"another issue"});
  await cycle.drain();
  assert.equal(slots.used,0);
});

test("continuous diagnoses cannot starve early submissions or post-check receipts",()=>{
  const jobs=["diagnose","diagnose","review","screen","screen"].map(phase=>({state:{phase}}));
  const order=last=>reviewerOrder(jobs,last).map(job=>job.state.phase);
  assert.deepEqual(order("diagnose"),["screen","review","diagnose","screen","diagnose"]);
  assert.deepEqual(order("screen").slice(0,3),["review","diagnose","screen"]);
  assert.deepEqual(order("review").slice(0,3),["diagnose","screen","review"]);
});

test("a burst interleaves first runs and repair rows at each receipt and borrows idle capacity",async t=>{
  const {queue,slots,init,budget,tasks}=fixture(t,8);
  const wait=Promise.withResolvers(),order=[];
  const cycle=createLifecycle({...init,open:async job=>{
    if(job.phase==="review")return {phase:"repair",reason:"broken code"};
    return wait.promise;
  }});
  await cycle.tick(queue,budget);await yieldLoop();cycle.collect();
  const offers=[];
  await cycle.tick(queue,budget,offers);
  assert.equal(offers.length,8);
  assert.equal(cycle.interleave(offers),false); // a probe is not a first run
  const pool=[];
  for(let i=0;i<4;i++){
    pool.push(slots.start("new-"+i));
    cycle.issued();
    order.push("new-"+i);
    assert.ok(cycle.interleave(offers));
    order.push(cycle.returning().at(-1).id);
    assert.equal(cycle.interleave(offers),false);
  }
  assert.deepEqual(order,["new-0","pkg-0","new-1","pkg-1","new-2","pkg-2","new-3","pkg-3"]);
  assert.equal(slots.free,0);
  for(const lease of pool)lease.finish();
  init.control.canReturn=task=>task!==tasks[4];
  for(const offer of offers)offer();
  assert.equal(slots.used,7);  // conflict does not block following repairs
  assert.equal(new Set(cycle.returning()).size,7);
  wait.resolve({phase:"observing",next_run:2});
  await cycle.drain();
  assert.equal(slots.used,0);
});

test("fresh issues and same-ID repairs share successive vacancies without a reserved slot",async t=>{
  const {queue,budget,slots,init}=fixture(t,4);
  const sent=[],gate=Promise.withResolvers();
  const cycle=createLifecycle({...init,open:async job=>{
    if(job.phase==="review")return {phase:"repair",reason:"test failed"};
    sent.push(job.id);
    return gate.promise;
  }});
  await cycle.tick(queue,budget);await yieldLoop();cycle.collect();
  slots.resize(1);
  async function vacancy(issue){
    const offers=[];
    await cycle.tick(queue,budget,offers);
    const lease=issue && slots.free ? slots.start("new") : null;
    if(lease)cycle.issued();
    for(const offer of offers)offer();
    await yieldLoop();
    return lease;
  }
  const first=await vacancy(true);
  assert.ok(first,"a repair backlog cannot take the first new assignment");
  assert.deepEqual(sent,[]);
  first.finish();
  assert.equal(await vacancy(true),null,"repairs cannot starve under fresh load");
  assert.deepEqual(sent,["pkg-0"]);
  slots.resize(2);
  const next=await vacancy(true);
  assert.ok(next);
  next.finish();
  slots.resize(4);
  await vacancy(false);
  assert.equal(slots.used,4,"no fresh work: backfill every seat with repairs in the same pass");
  assert.equal(new Set(sent).size,4);
  gate.resolve({phase:"observing",next_run:2});
  await cycle.drain();
  assert.equal(slots.used,0);
});

test("late repair offers respect a new checkout conflict, resize and a stop",async t=>{
  const {queue,budget,slots,init}=fixture(t,2);
  const sent=[];
  const cycle=createLifecycle({...init,open:async job=>{
    if(job.phase==="review")return {phase:"repair",reason:"review"};
    sent.push(job.id);
    return {phase:"observing",next_run:2};
  }});
  await cycle.tick(queue,budget);await yieldLoop();cycle.collect();
  for(const block of ["conflict","resize","stop"]){
    const offers=[];
    await cycle.tick(queue,budget,offers);
    assert.equal(offers.length,2);
    init.control.canReturn=()=>block!=="conflict";
    init.control.stopped=()=>block==="stop";
    if(block==="resize")slots.resize(0);
    for(const offer of offers)offer();
    await yieldLoop();
    assert.deepEqual(sent,[]);
    init.control.stopped=()=>false;
    init.control.canReturn=()=>true;
    slots.resize(2);
  }
  await cycle.drain();
});

test("parallel reviews, hot resize and same-ID returns all share a single real coder budget",async t=>{
  const {init,queue,budget,slots,file}=fixture(t,12);
  const sent=[],waiting=[];
  const cycle=createLifecycle({...init,open:async job=>{
    sent.push(job);
    if(job.phase==="review")return {phase:"repair",reason:"missing check"};
    const gate=Promise.withResolvers();
    waiting.push(gate);
    return gate.promise;
  }});
  await cycle.tick(queue,budget);await yieldLoop();cycle.collect();
  assert.equal(sent.length,12);
  assert.equal(slots.used,0);
  slots.resize(8);init.wake.seats=2;
  await cycle.tick(queue,budget);await yieldLoop();
  assert.equal(waiting.length,6);assert.equal(slots.used,6);
  slots.resize(3);
  await cycle.tick(queue,budget);await yieldLoop();
  assert.equal(waiting.length,6);
  slots.resize(12);init.wake.seats=0;
  await cycle.tick(queue,budget);await yieldLoop();
  assert.equal(waiting.length,12);
  for(const gate of waiting)gate.resolve({phase:"observing",next_run:2});
  await cycle.drain();
  assert.equal(slots.used,0);
  const state=JSON.parse(readFileSync(join(file+".cycle","pkg-0.json")));
  assert.equal(state.next_run,2);
  const next=startAttempt({...queue.tasks[0],run:2},state,init.policy);
  assert.equal(next.returns,1);
  assert.equal(next.phase,"review");
  const replay=createLifecycle({...init,open:()=>assert.fail("replayed an acknowledged return")});
  await replay.tick(queue,budget);
  assert.ok(!replay.working());
});

test("a pending return cannot starve isolated rehearsal; final branch write stays fenced",async t=>{
  const {queue,budget,slots,init}=fixture(t,3);
  const gate=Promise.withResolvers(),sent=[];
  const cycle=createLifecycle({...init,open:async job=>{
    sent.push([job.id,job.phase]);
    if(job.phase==="review")return job.id==="pkg-0" ? {phase:"repair",reason:"fix"} : {phase:"prepare"};
    if(job.phase==="repair")return gate.promise;
    if(job.phase==="prepare")return {phase:"publish",candidate:"e".repeat(40)};
    return {phase:"landed"};
  }});
  const tick=async()=>{await cycle.tick(queue,budget);await yieldLoop();cycle.collect();};
  await tick();await tick();
  assert.equal(slots.used,1);
  assert.equal(sent.filter(([,p])=>p==="prepare").length,1);
  await tick();
  assert.equal(sent.filter(([,p])=>p==="publish").length,0);
  gate.resolve({phase:"observing",next_run:2});
  await yieldLoop();cycle.collect();
  await tick();
  assert.equal(sent.filter(([,p])=>p==="publish").length,1);
  await cycle.drain();
});

test("a verified next run takes over the repair seat even if the CLI reply is late",async t=>{
  const {task,queue,budget,slots,file,init}=fixture(t);
  const reply=Promise.withResolvers();
  const path=join(file+".cycle",task.id+".json");
  let sends=0;
  const cycle=createLifecycle({...init,open:async job=>{
    if(job.phase==="review")return {phase:"repair",reason:"fix"};
    sends++;
    return reply.promise;
  }});
  await cycle.tick(queue,budget);await yieldLoop();cycle.collect();
  await cycle.tick(queue,budget);await yieldLoop();
  assert.equal(slots.used,1);
  assert.equal(cycle.ownsReturn(task),true);
  assert.equal(cycle.ownsReturn({...task}),false);
  const receipt={id:task.id,worker_id:task.worker_id,run:2};
  for(const bad of [{id:"other"},{worker_id:"other"},{run:1},{run:3}])
    cycle.adopt({...receipt,...bad});
  assert.equal(slots.used,1);
  assert.equal(cycle.working(),true);
  init.wake.seats=1;
  task.run=2;task.status="running";
  cycle.adopt(receipt);
  assert.equal(cycle.ownsReturn(task),false);
  assert.equal(slots.used+init.wake.seats,1);
  assert.equal(cycle.working(),false);
  const recorded=readFileSync(path,"utf8");
  assert.equal(JSON.parse(recorded).next_run,2);
  reply.resolve({retry:true,reason:"transport_unconfirmed"});
  await yieldLoop();cycle.collect();
  await cycle.tick(queue,budget);
  assert.equal(readFileSync(path,"utf8"),recorded);
  assert.equal(sends,1);
});

test("Windows owner transport preserves binary Git stdin, diagnostics, failure and output limits",()=>{
  const input=Buffer.from([0,10,13,127,128,255,0]);
  const child=["-e",'process.stdout.write(require("node:fs").readFileSync(0));process.stderr.write("note");process.exitCode=7'];
  const r=fileReplySync(process.execPath,child,{input});
  assert.equal(r.status,7);
  assert.deepEqual(r.stdout,input);
  assert.equal(r.stderr.toString(),"note");
  assert.equal(fileReplySync(process.execPath,child,{input:"данные",encoding:"utf8"}).stdout,"данные");
  assert.throws(()=>fileReplySync(process.execPath,child,{input,maxBuffer:3}),/reply_too_large/);
  let calls=0;
  assert.throws(()=>fileReplySync("test",[],{},(_,__,opts)=>{
    calls++;
    assert.equal(opts.windowsHide,true);
    assert.equal(opts.stdio[0],"ignore");
    assert.ok(opts.stdio.slice(1).every(Number.isInteger));
    throw Error("unconfirmed");
  }),/unconfirmed/);
  assert.equal(calls,1);
});

test("Windows CLI replies require neither inherited pipe EOF nor a shared output file",t=>{
  const {file}=fixture(t);
  const spool=file+".cycle";
  const fake=(value,status=0)=>cycleReply(file,["-e",""],(exe,argv,options)=>{
    assert.equal(options.windowsHide,true);
    const [input,output,err]=options.stdio;
    assert.equal(input,"ignore");
    assert.equal(err,"ignore");
    assert.equal(typeof output,"number");
    writeSync(output,value);
    if(value==='{"run_count":2}')assert.deepEqual(fake('{"error":"busy"}',1),{error:"busy"});
    return {status};
  });
  assert.deepEqual(fake('{"run_count":2}'),{run_count:2});
  for(const bad of [fake(''),fake('{"run_count":'),fake('{"run_count":3}',1)])
    assert.equal(bad.error,"transport_unconfirmed");
  assert.deepEqual(cycleReply(file,["-e",'process.stdout.write(JSON.stringify({ok:true}))']),{ok:true});
  assert.deepEqual(readdirSync(spool),[]);
});

test("old review intent is not counted; checkpoint, provider and receipt are distinct",async t=>{
  const {init,queue,budget,task,file}=fixture(t);
  const gate=Promise.withResolvers(),session=Promise.withResolvers();
  const cycle=createLifecycle({...init,open:async(job,progress)=>{
    await gate.promise;progress("review");
    return session.promise;
  }});
  const path=join(file+".cycle",task.id+".json");
  writeFileSync(path,JSON.stringify({...startAttempt(task,null,init.policy),token:"old",step:"review"}));
  const read=()=>JSON.parse(readFileSync(path,"utf8"));
  init.control.paused=()=>true;
  await cycle.tick(queue,budget);
  assert.equal(read().token,undefined);
  init.control.paused=()=>false;
  await cycle.tick(queue,budget);
  assert.equal(read().step,"checkpoint");
  gate.resolve();await yieldLoop();cycle.collect();
  assert.equal(read().step,"review");
  session.resolve({phase:"prepare"});await cycle.drain();
  assert.equal(read().step,undefined);
  assert.equal(read().phase,"prepare");
});

test("isolated actions must prove the IPC parent's PID, digest and absence of transfer",async t=>{
  const {file,project}=fixture(t);
  const lock=file+".dispatcher.lock";
  const script=join(project.cwd,"child.mjs");
  writeFileSync(script,`import {assertOwner} from ${JSON.stringify(new URL("../queue-automation.mjs",import.meta.url).href)};
    process.on("message",({file,identity})=>{
      try{assertOwner({file},{check(){}},identity,true);process.send(true);}
      catch{process.send(false);}
    });`);
  const child=fork(script,[],{windowsHide:true,execArgv:[],stdio:["ignore","ignore","ignore","ipc"]});
  t.after(()=>{if(child.connected)child.disconnect();});
  const send=async(pid,bad=false)=>{
    const bytes=JSON.stringify({pid,token:"only-this-lease"});
    writeFileSync(lock,bytes);
    const response=once(child,"message");
    child.send({file,identity:digest(bad ? "other" : bytes)});
    return (await response)[0];
  };
  assert.equal(await send(process.pid),true);
  assert.doesNotThrow(()=>assertOwner({file},{check(){}},digest(readFileSync(lock))));
  assert.equal(await send(child.pid),false);
  assert.equal(await send(process.pid,true),false);
  writeFileSync(file+".dispatcher.transfer","busy");
  assert.equal(await send(process.pid),false);
  child.disconnect();await once(child,"exit");
});

test("a fork exiting between progress and queued result still delivers its one receipt",async ()=>{
  const child=new EventEmitter(),events=[];
  child.channel={ref:()=>events.push("ref")};
  child.send=({job})=>events.push(job.id);
  const pending=runCycleHelper(child,{id:"exact"},step=>events.push(step),true);
  child.emit("message",{progress:"review"});
  child.emit("exit",0);
  await yieldLoop();
  child.emit("message",{phase:"repair",reason:"verified finding"});
  child.emit("close",0);
  assert.deepEqual(await pending,{phase:"repair",reason:"verified finding"});
  assert.deepEqual(events,["ref","exact","review"]);
});

test("progress without a result still fails closed on IPC close or thread exit",async ()=>{
  for(const isolate of [true,false]){
    const child=new EventEmitter();
    child.send=()=>{};
    const pending=runCycleHelper(child,{},()=>{},isolate);
    child.emit("message",{progress:"review"});
    child.emit("exit",0);
    if(isolate)child.emit("close",0);
    await assert.rejects(pending,/cycle_helper_closed/);
  }
});

test("Vitest footer timing does not reset the same host failure after diagnosis",t=>{
  const {task,policy}=fixture(t);
  let state=startAttempt(task,null,policy);
  const failure=(n,detail="expected 1, got 0")=>({phase:"repair",reason:
    "Acceptance: failed\nnpm.cmd --prefix frontend test -- tests/sourceNotes.test.ts\n"+detail+
    "\n Test Files  1 failed | 5 passed (6)\n      Tests  10 failed | 295 passed (305)\n"+
    "   Start at  15:0"+n+":14\n   Duration  23.0"+n+"s (tests 8"+n+"%, import 7%, environment 6%, transform 1%)"});
  for(let n=1;n<=5;n++){
    let next=advanceCycle(state,failure(n),policy,100);
    assert.equal(next.fault_streak,n);
    assert.equal(next.reason,failure(n).reason);
    if(next.phase==="diagnose")next=advanceCycle(next,{phase:"repair",reason:"advice",diagnosed_at:next.returns,diagnoses:1},policy,100);
    if(n===5){
      assert.ok(next.after>100);
      assert.equal(advanceCycle(state,failure(n,"expected 1, got 2"),policy,100).after,0);
      assert.equal(advanceCycle(state,failure(n,"Start at  15:01:11"),policy,100).fault_streak,1);
      assert.equal(advanceCycle(state,{...failure(n),reason:failure(n).reason.replace("10 failed","9 failed")},policy,100).fault_streak,1);
    }
    state=startAttempt({...task,run:n+1},advanceCycle(next,{phase:"observing"},policy),policy);
  }
});

test("a repeat after diagnosis releases the lease and a different failure has no inherited delay",t=>{
  const {task,policy}=fixture(t);
  let state=startAttempt(task,null,policy);
  const fail={phase:"repair",reason:"Acceptance: failed\nbuild\nno tool"};
  for(let n=1;n<=5;n++){
    const next=advanceCycle(state,fail,policy,100);
    assert.equal(next.fault_streak,n);
    if(n<4)assert.equal(next.after,0);
    if(n===4){
      assert.equal(next.phase,"diagnose");
      const advice=advanceCycle(next,{phase:"repair",reason:"advice",diagnosed_at:next.returns,diagnoses:1},policy,100);
      assert.equal(advice.after,0);
      Object.assign(next,advice);
    }
    if(n===5){
      assert.ok(next.after>100);
      assert.equal(advanceCycle(state,{...fail,reason:"Acceptance: failed\nbuild\nnew cause"},policy,100).after,0);
      assert.equal(advanceCycle(state,{phase:"prepare"},policy,100).fault,undefined);
    }
    state=startAttempt({...task,run:n+1},advanceCycle(next,{phase:"observing"},policy),policy);
  }
});

test("a critical repair can lead once without blocking the oldest or promoting a dependent",async t=>{
  const {init,queue,budget,slots}=fixture(t,3);
  // Simultaneous completions: FIFO order is the original order, not
  // whichever review happened to hit the disk a millisecond earlier.
  init.now=()=>1000;
  queue.tasks.push({id:"a",status:"deferred",depends_on:["pkg-2"]},
    {id:"b",status:"deferred",depends_on:["a"]},{id:"c",status:"deferred",depends_on:["pkg-1"]});
  const sent=[];
  const cycle=createLifecycle({...init,open:async job=>{
    if(job.phase==="review")return {phase:"repair",reason:"test failed"};
    sent.push(job.id);
    return {phase:"observing",next_run:job.run+1};
  }});
  await cycle.tick(queue,budget);await yieldLoop();cycle.collect();
  slots.resize(1);
  for(let i=0;i<3;i++){
    await cycle.tick(queue,budget);await yieldLoop();cycle.collect();
  }
  assert.deepEqual(sent,["pkg-2","pkg-0","pkg-1"]);
  await cycle.drain();
  assert.equal(slots.used,0);
});

test("a real helper rejects an unbound queue before starting a tool",async t=>{
  const {file}=fixture(t);
  for(const isolate of [true,false]){
    const reply=await openCycleJob({file,id:"absent",phase:"repair"},undefined,isolate);
    assert.equal(reply.retry,true);
    assert.ok(reply.reason);
  }
});

test("separate verdict, review and diagnosis pools refill on demand and preserve explicit aggregate caps",()=>{
  const running=(phase,probe=false)=>({state:{phase},probe});
  for(const workers of [1,8,100]){
    const take=reviewSeats({workers},{},[running("screen",true),running("repair")]);
    for(const stage of ["diagnose","review","screen"]){
      for(let i=0;i<workers;i++)assert.equal(take(stage),true);
      assert.equal(take(stage),false);
    }
  }
  const take=reviewSeats({workers:8,review:{screen:4,review:2,diagnose:1}},{reviewers:4},
    [running("diagnose"),running("review")]);
  assert(!take("diagnose"));
  assert(take("review"));
  assert(!take("review"));
  assert(take("screen"));
  assert(!take("screen"));
  const shrunk=reviewSeats({workers:1},{},[running("screen"),running("screen")]);
  assert(!shrunk("screen"));
  assert(shrunk("review"));
  assert(shrunk("diagnose"));
});

test("a SQL completion beats stale plan dates and a no-seat probe retains FIFO position across restart",async t=>{
  const {init,tasks,queue,policy,budget,file}=fixture(t,3);
  policy.reviewers=1;
  const dates=["01","03","02"].map(m=>"2026-01-01T00:"+m+":00.000Z");
  init.wake.reviewTime=task=>dates[tasks.indexOf(task)];
  tasks[1].updated_at="2020-01-01T00:00:00.000Z";
  const seen=[];
  init.open=async job=>{
    if(job.probe_only)return {phase:"review",needs_provider:true};
    seen.push(job.id);
    return {phase:"landed"};
  };
  const first=createLifecycle(init);
  await first.tick(queue,budget);await first.drain();
  assert.deepEqual(seen,["pkg-0"]);
  const saved=JSON.parse(readFileSync(join(file+".cycle","pkg-2.json")));
  assert.equal(saved.review_queued_at,dates[2]);
  delete init.wake.reviewTime;
  const next=createLifecycle(init);
  await next.tick(queue,budget);await next.drain();
  assert.deepEqual(seen,["pkg-0","pkg-2"]);
});

test("a named prerequisite needs both a structured refusal and an independent actual file edge",async t=>{
  const {task,queue,row,brief,project}=fixture(t);
  const report={result:"Заблокировано: исправление FIX-1 отсутствует в базе.",
    verification:["regression"],not_done:["Требуется новая базовая ревизия с принятым FIX-1."]};
  row.run_evidence=JSON.stringify({run:1,structured_report:{valid:true,report}});
  const state=await cycleAction({phase:"review",worker:row.id,run:1},
    {context:()=>({row,brief,task,root:project,repair:"tests failed"})});
  assert.match(state.blocker,/FIX-1/);
  const upstream={id:"FIX-1",cwd:task.cwd,owned_paths:["src/import.rs"],status:"done"};
  queue.tasks.push(upstream);
  assert.equal(inputProducer(task,state,queue),undefined);
  task.read_paths=upstream.owned_paths;
  assert.equal(inputProducer(task,state,queue),upstream);
  assert.equal(inputProducer(task,{blocker:"FIX-12"},queue),undefined);
  assert.equal(inputProducer(task,{reason:state.blocker},queue),undefined);
  assert.equal(inputProducer(task,state,queue,()=>task.id),undefined);
  upstream.integration_depends_on=[task.id];
  assert.equal(inputProducer(task,state,queue),undefined);
  upstream.integration_depends_on=[];
  upstream.manual_check=true;
  assert.equal(inputProducer(task,state,queue),undefined);
  upstream.manual_check=false;
  queue.tasks.push({...upstream,id:"FIX-2"});
  assert.equal(inputProducer(task,{blocker:"FIX-1 and FIX-2"},queue),undefined);
  assert.equal(inputProducer(task,state,queue),upstream);
  upstream.status="landed";
  assert.equal(inputProducer(task,state,queue),undefined);
});

test("a named input can land before the first wait; queue, SQL and the read edge must still agree",t=>{
  const {task,queue,project}=fixture(t);
  task.read_paths=["src/input.rs"];
  const other={id:"producer",run:3,worker_id:"author",status:"landed",cwd:task.cwd,landed_head:head,
    owned_paths:["src/input.rs"]};
  queue.tasks.push(other);
  const job={blocker:"missing prerequisite: producer."};
  const receipt=inputReceipt(task,job,queue);
  assert.deepEqual(receipt,{id:"producer",worker:"author",run:3,head});
  job.supplied_input=receipt;
  const prior={id:"author",session_id:project.session_id,project_root:task.cwd,run_count:3,landed_head:head,landed_at:"now"};
  const check=overrides=>checkInputReceipt(task,job,queue,project,()=>({...prior,...overrides}));
  check();
  for(const bad of [{id:"wrong"},{session_id:"different"},{run_count:4},{landed_at:null},{landed_head:hash}])
    assert.throws(()=>check(bad),/input_receipt_changed/);
  other.status="running";
  assert.throws(()=>check(),/input_receipt_changed/);
  other.status="landed";
  other.owned_paths=["0.js"];
  assert.equal(inputReceipt(task,job,queue),undefined);
});

test("a precise unmet out-of-scope file in a current blocked report is recognized after an unrelated first line",async t=>{
  const {row,brief,task,project}=fixture(t);
  const report={result:"Часть работы завершена",verification:["host checks pending"],
    not_done:["Для исправления нужен jobs/deps.rs:12. Файл вне разрешённых путей."]};
  const proof=(note=report.not_done[0])=>JSON.stringify({run:1,structured_report:{valid:true,report:{...report,not_done:[note]}}});
  row.run_evidence=proof();
  assert.equal(declaredBlocker(row,1),undefined);
  row.goal_status="blocked";
  const blocker=declaredBlocker(row,1);
  assert.match(blocker,/jobs\/deps/);
  assert.equal(screenNegative({run:1},row,{}).source,"author_blocked");
  assert.equal(declaredBlocker(row,2),undefined);
  for(const note of ["cargo.exe outside the allowed sandbox","host must verify jobs/deps.rs",
      "Не удалось выполнить проверку вне разрешённых путей","No modification needed"])
    assert.equal(declaredBlocker({...row,run_evidence:proof(note)},1),undefined);
  const job={run:1,phase:"repair",issue:"original P1"};
  const result=await cycleAction(job,{context:()=>({row,brief,task,root:project}),cli:()=>assert.fail("stale resume")});
  assert.deepEqual(result,{phase:"repair",reason:job.issue,blocker});
});

test("hot input registration parks a repair and supplies the landed head without restarting the owner",async t=>{
  const {file,task,policy,init,queue,budget,slots}=fixture(t);
  const path="src/app/hub.rs",calls=[];
  const cycle=createLifecycle({...init,open:async job=>{
    calls.push(job);
    if(job.phase==="review")return {phase:"repair",blocker:"outside scope: app/hub.rs:273",reason:"needs producer"};
    return {phase:"observing",next_run:2};
  }});
  await cycle.tick(queue,budget);await yieldLoop();cycle.collect();
  const provider={id:"upstream",cwd:task.cwd,status:"running",admission:{brief_sha256:"b".repeat(64)},owned_paths:[path]};
  queue.tasks.push(provider);
  writeFileSync(file+".inputs",JSON.stringify({version:1,policy:policy.digest,queue:file,links:[
    {consumer:task.id,producer:provider.id,contract:task.admission.brief_sha256,source:provider.admission.brief_sha256,path}
  ]}));
  await cycle.tick(queue,budget);await yieldLoop();cycle.collect();
  assert.equal(slots.free,1);
  assert.deepEqual(calls.map(j=>j.phase),["review"]);
  Object.assign(provider,{status:"landed",worker_id:"provider",run:3,landed_head:head});
  await cycle.tick(queue,budget);await cycle.drain();
  assert.deepEqual(calls.map(j=>j.phase),["review","repair"]);
  assert.deepEqual(calls[1].supplied_input,{id:provider.id,worker:"provider",run:3,head});
});

test("a contract-bound path parks only the dependent repair and survives owner replacement without widening the brief",async t=>{
  const {file,task,policy,init,queue,budget,slots,project}=fixture(t);
  const provider={id:"upstream",cwd:task.cwd,status:"running",admission:{brief_sha256:"b".repeat(64)},
    owned_paths:["src\\jobs\\deps.rs"]};
  queue.tasks.push(provider);
  const link={consumer:task.id,producer:provider.id,contract:task.admission.brief_sha256,
    source:provider.admission.brief_sha256,path:"src/jobs/deps.rs"};
  const doc={version:1,policy:policy.digest,queue:file,links:[link]};
  writeFileSync(file+".inputs",JSON.stringify(doc));
  const info={blocker:"jobs/deps.rs:77 outside the allowed paths"};
  const hint=(links=doc.links,state=info)=>inputProducer(task,state,queue,undefined,links);
  assert.equal(hint(),provider);
  assert.equal(hint([],info),undefined);
  for(const change of [{contract:"0"},{source:"c".repeat(64)},{path:"../jobs/deps.rs"},{producer:task.id}])
    assert.equal(hint([{...link,...change}]),undefined);
  for(const blocker of ["otherdeps.rs","jobs/back.rs","notjobs/deps.rs:2","../jobs/deps.rs","deps.rsx"])
    assert.equal(hint(doc.links,{blocker}),undefined);
  task.owned_paths.push(link.path);
  assert.equal(hint(),undefined);
  task.owned_paths.pop();
  provider.depends_on=[task.id];
  assert.equal(hint(),undefined);
  provider.depends_on=[];
  queue.tasks.push({...provider,id:"other"});
  assert.equal(hint([...doc.links,{...link,producer:"other"}]),undefined);
  queue.tasks.pop();
  const calls=[];
  async function open(job){
    calls.push(job);
    if(job.phase==="review")return {phase:"repair",...info,reason:"requires new input"};
    return {phase:"observing",next_run:2};
  }
  let cycle=createLifecycle({...init,open});
  await cycle.tick(queue,budget);await yieldLoop();cycle.collect();
  await cycle.tick(queue,budget);await cycle.drain();
  assert.equal(slots.free,1);
  assert.deepEqual(calls.map(j=>j.phase),["review"]);
  Object.assign(provider,{status:"landed",worker_id:"provider",run:3,landed_head:head});
  cycle=createLifecycle({...init,open});
  await cycle.tick(queue,budget);await cycle.drain();
  assert.deepEqual(calls.map(j=>j.phase),["review","repair"]);
  const job=calls[1];
  assert.deepEqual(job.supplied_input,{id:provider.id,worker:"provider",run:3,head});
  const load=()=>({id:"provider",run_count:3,landed_head:head,landed_at:"now",project_root:project.cwd,session_id:project.session_id});
  checkInputReceipt(task,job,queue,project,load);
  assert.equal(inputReceipt(task,{...info,seen_input:job.supplied_input},queue,doc.links),undefined);
  for(const mismatch of [{queue:file+".other"},{policy:"2".repeat(64)},{links:[]}]){
    writeFileSync(file+".inputs",JSON.stringify({...doc,...mismatch}));
    assert.throws(()=>checkInputReceipt(task,job,queue,project,load),/input_receipt_changed/);
  }
  assert.deepEqual(task.owned_paths,["0.js"]);
  assert.equal(task.read_paths,undefined);
});

test("an existing read dependency handles either separator but never turns an owned path into an input",t=>{
  const {task,queue}=fixture(t);
  task.read_paths=["src\\jobs\\deps.rs","src/jobs/deps.rs"];
  const other={id:"produce",cwd:task.cwd,status:"running",owned_paths:["src/jobs/deps.rs"]};
  queue.tasks.push(other);
  const state={required_input:"src\\jobs\\deps.rs"};
  assert.equal(inputProducer(task,state,queue),other);
  assert.equal(requiredInput(task,"jobs/deps.rs","fix deps.rs"),"src/jobs/deps.rs");
  task.owned_paths.push("src/jobs/deps.rs");
  assert.equal(inputProducer(task,state,queue),undefined);
  assert.equal(requiredInput(task,"jobs/deps.rs","fix deps.rs"),undefined);
});

test("a bound prerequisite needs no magic wording and does not treat a host command or stale producer as permission",async t=>{
  const {task,row,queue,policy,brief,project}=fixture(t);
  const provider={id:"lib",admission:{brief_sha256:"e".repeat(64)},owned_paths:["src/queue.rs"],status:"running",cwd:task.cwd};
  queue.tasks.push(provider);
  const job=startAttempt(task,null,policy);
  const links=[{producer:"lib",consumer:task.id,path:provider.owned_paths[0],
    source:provider.admission.brief_sha256,contract:task.admission.brief_sha256}];
  row.goal_status="blocked";
  function report(note) {
    row.run_evidence=JSON.stringify({run:1,structured_report:{valid:true,
      report:{result:"Implemented part of src/queue.rs",verification:["check src/queue.rs"],not_done:[note]}}});
    return linkedBlocker(task,job,queue,row,links);
  }
  assert.equal(report("Host verification pending."),undefined);
  const linked=report("Another owner has to update queue.rs:234 before retrying.");
  assert.match(linked,/queue.rs/);
  assert.equal(linkedBlocker(task,job,queue,row,[]),undefined);
  assert.equal(linkedBlocker(task,job,queue,{...row,goal_status:"complete"},links),undefined);
  assert.equal(linkedBlocker(task,{...job,run:2},queue,row,links),undefined);
  for(const phase of ["repair","review","diagnose"]){
    const res=await cycleAction({...job,phase,issue:"preserve P1"},{
      context:()=>({task,row,root:project,brief,passed:true,linked}),
      cli:()=>assert.fail("no CLI before the prerequisite")
    });
    assert.deepEqual(res,{phase:"repair",reason:"preserve P1",blocker:linked});
  }
  Object.assign(provider,{status:"landed",worker_id:"lib-1",run:1,landed_head:head});
  const supplied_input=inputReceipt(task,{...job,blocker:linked},queue,links);
  assert.equal(supplied_input.head,head);
  assert.equal(linkedBlocker(task,{...job,supplied_input},queue,row,links),undefined);
  const next=startAttempt({...task,run:2},{...job,phase:"observing",supplied_input},policy);
  assert.deepEqual(next.seen_input,supplied_input);
  assert.equal(linkedBlocker(task,{...job,seen_input:next.seen_input},queue,row,links),undefined);
  assert.equal(linkedBlocker(task,job,queue,{...row,base_commit:head},links),undefined);
});

test("retry refused private drafts once only against the exact supplied prerequisite",t=>{
  const {task,policy}=fixture(t);
  const old={...startAttempt(task,null,policy),phase:"escalated",failed_stage:"repair",
    errors:policy.retries,issue:"fix",blocker:"caller",return_conflict:true,supplied_input:{head:"a".repeat(40)},
    reason:"rebase_conflict\nreplaying the worker's commits onto aaaaaaaaaaaa hit a conflict; the worktree is back as it was\napi.ts"};
  const next=startAttempt(task,old,policy);
  assert.equal(next.phase,"repair");assert.equal(next.errors,policy.retries-1);
  assert.equal(next.recovered_draft.reason,old.reason);
  for(const change of [{recovered_draft:next.recovered_draft},{phase:"held"},{supplied_input:null},
    {supplied_input:{head:"f".repeat(40)}},{reason:old.reason.replace("was","was (stash could not be restored)")}]){
    const state={...old,...change};
    assert.equal(startAttempt(task,state,policy),state);
  }
});

test("only verified integration conflicts can retry the new draft mechanism once",t=>{
  const {task,policy}=fixture(t);
  task.base_commit="a".repeat(40);
  const old={...startAttempt(task,null,policy),phase:"escalated",failed_stage:"repair",
    errors:policy.retries,issue:"integration_conflict\n"+"c".repeat(40)+"\npaths",conflict:true,return_conflict:true,
    reviewed:{run:task.run,base:task.base_commit,head:"b".repeat(40),tree:"d".repeat(40),report_sha256:"a".repeat(64)},
    reason:"rebase_conflict\nreplaying the worker's commits onto aaaaaaaaaaaa hit a conflict; the worktree is back as it was\napi.ts"};
  const next=startAttempt(task,old,policy);
  assert.equal(next.phase,"repair");assert.equal(next.issue,old.issue);
  for(const change of [{recovered_draft:next.recovered_draft},{conflict:false},{issue:"unknown"},
    {reviewed:{...old.reviewed,run:task.run+1}},{reviewed:{...old.reviewed,base:"f".repeat(40)}},
    {reviewed:{...old.reviewed,report_sha256:null}},{reason:old.reason+"\nother"}]){
    const state={...old,...change};
    assert.equal(startAttempt(task,state,policy),state);
  }
});

test("migrate exhausted replay failures once without dropping the original issue",t=>{
  const {task,policy}=fixture(t);
  const old={...startAttempt(task,null,policy),phase:"escalated",failed_stage:"repair",
    errors:policy.retries,issue:"fix behaviour",reason:"rebase_conflict\nreplay"};
  const next=startAttempt(task,old,policy);
  assert.equal(next.phase,"repair");assert.equal(next.errors,0);
  assert.equal(next.return_conflict,true);assert.equal(next.issue,old.issue);
  for(const change of [{phase:"held"},{failed_stage:"prepare"},{return_conflict:true},{issue:""},{reason:"other"}]){
    const state={...old,...change};
    assert.equal(startAttempt(task,state,policy),state);
  }
});

test("a release drains only new model calls, preserves author returns and expires on its own",async t=>{
  const {file,queue,init,policy,budget}=fixture(t,2);
  const now=Date.now();
  const marker={version:1,pid:process.pid,policy:policy.digest,start:now,until:now+60_000};
  const write=delta=>writeFileSync(file+".review-drain",JSON.stringify({...marker,...delta}));
  for(const delta of [{pid:0},{policy:"other"},{until:now},{start:now+1},{until:now+1_000_000}]){
    write(delta);
    assert.equal(drainingReaders(file,policy,now),false);
  }
  write({});
  let clock=now;
  const calls=[];
  const cycle=createLifecycle({...init,now:()=>clock,open:async job=>{
    calls.push([job.id,job.phase,!!job.probe_only]);
    if(job.phase==="repair")return {phase:"observing",next_run:2};
    if(!job.probe_only)return {phase:"prepare"};
    return job.id==="pkg-0"?{phase:"repair",reason:"failed test"}:{phase:"review",needs_provider:true};
  }});
  for(let n=0;n<2;n++){await cycle.tick(queue,budget);await yieldLoop();cycle.collect();}
  assert.deepEqual(calls,[["pkg-0","review",true],["pkg-1","review",true],["pkg-0","repair",false]]);
  clock=marker.until;
  await cycle.tick(queue,budget);await yieldLoop();
  assert.deepEqual(calls.at(-1),["pkg-1","review",false]);
  await cycle.drain();
});

test("an older review helper drains only for the exact current parent lease and policy",async t=>{
  const {readerLeaseDraining}=await import("../standalone-codex-env.mjs");
  const {file,project}=fixture(t);
  const pid=process.pid,start=Date.now();
  const lease=JSON.stringify({pid,token:"example"}),policy="example";
  const request={version:1,pid,lease:digest(lease),policy:digest(policy),start,until:start+30000};
  writeFileSync(file+".dispatcher.lock",lease);
  writeFileSync(file+".automation",policy);
  const check=(n=pid,at=start)=>readerLeaseDraining(project.cwd,n,at);
  assert.equal(check(),false);
  writeFileSync(file+".review-drain",JSON.stringify(request));
  assert.equal(check(),true);
  assert.equal(check(pid+1),false);
  assert.equal(check(pid,start-1),false);
  assert.equal(check(pid,request.until),false);
  writeFileSync(file+".automation","other");
  assert.equal(check(),false);
  writeFileSync(file+".automation",policy);
  writeFileSync(file+".dispatcher.lock",JSON.stringify({pid,token:"other"}));
  assert.equal(check(),false);
});

test("third verified review carries P2/P3 to branch review without skipping host or candidate checks",async t=>{
  const {project,brief,row,task,file,policy}=fixture(t);
  const {parseReviewFindings}=await import("../supervisor-autoreview.mjs");
  const root=startAttempt(task,null,policy);
  let calls=0,prepares=0,publishes=0;
  const io={context:()=>({passed:true,root:project,brief,row,task}),cli:(_tool,args)=>{
    if(args.checkpoint_run)return {checkpoint:{base:hash,head,tree,run:row.run_count}};
    const integration={candidate,parent:hash,report_sha256:args.reviewed.report_sha256};
    if(args.prepare_only){prepares++;return {prepared:true,candidate,integration};}
    assert.equal(args.prepared_head,candidate);
    publishes++;return {head:candidate,integration};
  },git:()=>({status:0,stdout:"diff"}),review:(input,opts)=>{
    calls++;
    const reviewFile=join(opts.outDir,"review-test-0-r"+opts.round+".txt");
    const body="- [P2] warning\n- [P3] detail"+(opts.round===4?"\n- [P1] regression":"");
    writeFileSync(reviewFile,body);
    return {ok:true,reviewFile,sha256:digest(body),findings:parseReviewFindings(body),...reviewRoute(input)};
  }};
  const at=run=>({...root,file,run,returns:run-1});
  for(const run of [1,2]){
    row.run_count=run;
    assert.equal((await cycleAction(at(run),io)).phase,"repair");
  }
  row.run_count=3;
  row.goal_status="complete";
  const request={worker:row.id,run:3,base:hash,tree,owner:digest("owner"),pid:33,
    nonce:crypto.randomUUID()};
  const screen={...at(3),request,phase:"screen"};
  const early=await cycleAction(screen,{...io,context:()=>({...io.context(),screen:true})});
  assert.equal(early.screen.verdict,"advisory");
  row.run_host_pid=33;
  row.acceptance_results=JSON.stringify({run:3,status:"passed",passed:true,pre_review:{...early.screen,request}});
  assert.equal((await cycleAction(at(3),{...io,context:()=>({...io.context(),passed:false,repair:"Acceptance: failed"})})).phase,"repair");
  const accepted=await cycleAction(at(3),io);
  assert.equal(accepted.phase,"prepare");
  assert.equal(calls,3);
  assert.deepEqual(accepted.branch_review.findings.map(f=>f.level),[2,3]);
  assert.deepEqual(accepted.branch_review.rounds.map(r=>r.run),[1,2]);
  assert.equal(accepted.branch_review.report_sha256,accepted.reviewed.report_sha256);
  const prep={...at(3),...accepted};
  await assert.rejects(cycleAction({...prep,branch_review:undefined},io),/review_changed/);
  const publish=await cycleAction(prep,io);
  assert.equal(publish.phase,"publish");
  const done=await cycleAction({...prep,...publish},io);
  assert.deepEqual(done,{phase:"landed",head:candidate});
  assert.equal(prepares,1);assert.equal(publishes,1);
  row.goal_status="blocked";
  await assert.rejects(cycleAction(prep,io),/review_changed/);
  assert.equal((await cycleAction(at(3),io)).phase,"repair");
  row.goal_status="complete";
  assert.equal((await cycleAction(at(3),io)).phase,"prepare");
  row.run_count=4;
  assert.equal((await cycleAction(at(4),io)).phase,"repair");
  row.run_count=5;
  assert.equal((await cycleAction({...at(5),contract:digest("changed")},io)).phase,"repair");
  assert.equal(prepares,1);assert.equal(publishes,1);
});
test("a second input refresh needs the exact intermediate blob on the same first-parent chain",t=>{
  const {row,project,brief,task,policy}=fixture(t);
  const path=join(project.cwd,"input.txt"),old=Buffer.from("old"),middle=Buffer.from("middle"),tip=Buffer.from("tip");
  const ref={path,sha256:digest(old)};
  row.run_count=3;
  row.input_context=JSON.stringify({context:[{path,sha256:digest(middle)}]});
  Object.assign(brief,{workspace:{base_ref:hash},context:{files:[ref]},sandbox:{allowed_commands:[]}});
  writeFileSync(path,tip);
  const git=(cwd,args)=>{
    if(args[0]==="rev-parse")return {status:0,stdout:head};
    if(args[0]==="merge-base")return {status:0};
    if(args[0]==="--literal-pathspecs"){
      assert.deepEqual(args.slice(1),["log","--first-parent","--format=%H",hash+".."+head,"--","input.txt"]);
      return {status:0,stdout:head+"\n"+candidate+"\n"};
    }
    assert.equal(args[0],"cat-file");
    return {status:0,stdout:args[2]===hash+":input.txt"?old:args[2]===head+":input.txt"?tip:middle};
  };
  assert.equal(resumeInputs(row,brief,git).rebase_onto,head);
  assert.throws(()=>resumeInputs({...row,run_count:1},brief,git),/context_changed/);
  assert.throws(()=>resumeInputs(row,brief,(cwd,args)=>args[0]==="--literal-pathspecs"?{status:0,stdout:head}:git(cwd,args)),/context_changed/);
  assert.throws(()=>resumeInputs(row,{...brief,task:ref.sha256},git),/context_changed/);
  assert.throws(()=>resumeInputs(row,{...brief,context:{files:[{...ref,sha256:digest(tip)}]}},git),/context_changed/);
  writeFileSync(path,"dirty");
  assert.throws(()=>resumeInputs(row,brief,git),/context_changed/);
  const past={...startAttempt(task,null,policy),reason:"context_changed",phase:"escalated",failed_stage:"repair",errors:policy.retries,issue:"original"};
  const recovered=startAttempt(task,past,policy);
  assert.equal(recovered.phase,"repair");
  assert.equal(recovered.issue,past.issue);
  const refused=advanceCycle(recovered,{retry:true,reason:"context_changed"},policy);
  assert.equal(startAttempt(task,refused,policy).phase,"escalated");
});
test("host evidence in diagnosis and return requires an exact current acceptance",async t=>{
  const {task,policy,row,brief,project}=fixture(t);
  const saved=JSON.parse(row.acceptance_results);
  const job={...startAttempt(task,null,policy),phase:"diagnose",returns:3,issue:"npm launcher missing"};
  for(const [patch,valid] of [[{},true],[{stale:true},false],[{run:2},false],[{checks:[]},false],
    [{checks:[{command:"other",exit_code:0}]},false],[{checks:[{command:"verify",exit_code:1}]},false]]){
    row.acceptance_results=JSON.stringify({...saved,...patch});
    const messages=[];
    const io={context:()=>({task,brief,row,root:project}),diagnose:(_,d)=>{
      messages.push(d.reason);return {advice:"inspect the project"};
    },cli:(name,args)=>{
      assert.equal(name,"resume_worker");messages.push(args.prompt);
      return {id:row.id,run_count:2};
    }};
    const next=await cycleAction(job,io);
    assert.equal(next.phase,"repair");
    assert.equal((await cycleAction({...job,...next},io)).phase,"observing");
    assert.equal(messages.length,2);
    for(const m of messages){
      assert.match(m,/npm launcher missing/);
      assert.equal(m.includes("Host evidence for r1 on "+row.base_commit),valid);
    }
  }
});

test("alternating author rejection and no-work share backoff only on the same verified draft and base",async t=>{
  const {task,row,project,brief,events,policy}=fixture(t);
  const output="b".repeat(64);
  const evidence={run:1,output_before:output,output_after:output,output_changed:false};
  const inspect=(delta={},source="author_blocked")=>{
    const gate={source,verdict:"issues",reason:"requires upstream change",sha256:digest("negative"),
      request:{worker:row.id,run:1,pid:33,base:hash,tree}};
    const verdict={status:"failed",passed:false,run:1,checks:[],pre_review:gate,error:"review_before_build: "+gate.reason};
    const payload=JSON.stringify({type:"supervisor.acceptance",...verdict});
    return cycleIdentity(task,brief,{...row,run_host_pid:33,run_evidence:JSON.stringify({...evidence,...delta}),
      acceptance_results:JSON.stringify(verdict)},project,[{...events[0],payload}]);
  };
  const first=startAttempt(task,null,policy);
  const act=current=>cycleAction(first,{context:()=>({row,...current}),cli:()=>assert.fail("no landing")});
  const late=(base=hash,error)=>cycleIdentity({...task,base_commit:base,result:{...task.result,error}},brief,
    {...row,base_commit:base,attention_reason:"no_work",run_evidence:JSON.stringify(evidence)},project,events);
  const early=await act(inspect());
  assert.equal(early.rejected_tree,tree);
  assert.ok(early.empty_output);
  assert.equal(early.empty_output,late().empty_output);
  assert.notEqual(early.empty_output,late(head).empty_output);
  assert.equal(late(hash,"acceptance_stale_base").empty_output,undefined);
  for(const delta of [{run:0},{output_changed:true},{output_before:"a".repeat(64)},{output_before:"bad",output_after:"bad"}])
    assert.equal(inspect(delta).empty_output,undefined);
  assert.equal(inspect({},"reviewer").empty_output,undefined);
  const prior=advanceCycle(first,await act(late()),policy,1);
  const next=startAttempt({...task,run:2},{...prior,phase:"observing",diagnoses:1,diagnosed_at:1},policy);
  const again=advanceCycle(next,early,policy,3000);
  assert.equal(again.empty_streak,2);
  assert.equal(again.phase,"repair");
  assert.equal(again.after,123000);
});
