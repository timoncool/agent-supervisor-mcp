import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fork } from "node:child_process";
import { generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { ownerRelease, queueOwner } from "../queue-owner.mjs";
import { digest, snapshot } from "../queue-wake.mjs";
import { exclusiveQueue, queueGate, lookupBaseActivity } from "../queue-state.mjs";
import { holdBase, notifyLanding, releaseBase } from "../queue-refill.mjs";
import { policy } from "../routing.mjs";
import { buildRuntimeContract, runtimeContractHash } from "../../src/domain/worker-preflight.js";

const read=path=>JSON.parse(fs.readFileSync(path));
const write=(path,data)=>fs.writeFileSync(path,JSON.stringify(data),{mode:0o600});
const sha=path=>digest(fs.readFileSync(path));
const head="a".repeat(40);
const {model,effort}=policy.roles.standard;
const timeout={timeout:20000};
const service=file=>join(file+".wake","owner-v1");
const request=file=>join(service(file),"request.json");
const inbox=file=>file+".refill-"+read(file+".dispatcher.lock").token;
const entry=(file,io,...args)=>queueOwner(["--queue",file,...args],io);
const keys=()=>generateKeyPairSync("ed25519");
const pids=new Map([["old",810001],["park",810003],["finishing",810005]]);

function consumed(file,approvals,lands=[]) {
  return queueGate(file,()=>{
    const versionHash=sha(file+".wake.json");
    const records=lands.map(id=>({kind:"land",worker_id:"worker-"+id,event_id:Number(id.at(-1))+1,
      run:1,landed_head:head,versionHash}));
    for (const id of approvals) {
      const sha256=sha(join(file+".approvals",id+".json"));
      const {key}=read(join(file+".qa",sha256+".decision"));
      records.push({kind:"approval",id,sha256,key,versionHash});
    }
    return records.every(record=>{
      const key=digest(JSON.stringify(record));
      const prefix=join(file+".wake",key);
      if (!fs.existsSync(prefix+".consumed")) return false;
      assert.equal(sha(prefix+".consumed"),key);
      assert.deepEqual(read(prefix+".consumed"),record);
      assert.equal(fs.existsSync(prefix+".pending"),false);
      return true;
    });
  });
}

function runtime(file,report) {
  const root=dirname(file);
  const database=join(root,"worker.sqlite");
  const finished=()=>fs.existsSync(join(root,"passed"));
  const controller=new AbortController();
  const lock=file+".dispatcher.lock";
  const transfer=file+".dispatcher.transfer";
  const landed=id=>fs.existsSync(join(root,id+".land"));
  const task=id=>read(file).tasks.find(t=>t.id===id);
  const commands=id=>["verify "+id];
  function worker(id) {
    const row=task(id);
    const testing=id==="park";
    const completed=testing || id.startsWith("done") || id==="finishing" && finished();
    const acceptance=commands(id);
    const run=row.run;
    const results=testing ? {run,status:"running",supervisor_pid:pids.get(id)+1} : completed ?
      {status:"passed",passed:true,run,checks:acceptance.map(command=>({command,exit_code:0}))} : null;
    return {id:"worker-"+id,worker:"codex",project_root:row.cwd,session_id:"one",session_policy_revision:0,
      base_commit:head,run_count:run,status:completed ? "completed" : "running",phase:testing ? "acceptance" : completed ? null : "coding",
      attention_reason:null,claimed:completed ? 0 : 1,claim_owner_pid:completed ? null : 123,
      followup_of:null,exit_code:completed && !testing ? 0 : null,
      acceptance:JSON.stringify(acceptance),acceptance_results:JSON.stringify(results),
      ...(landed(id) ? {landed_at:"2026-11-01",landed_head:head,landed_branch:"main"} : {})};
  }
  function proof(id) {
    const plan=read(task(id.slice(6)).brief);
    const contract=buildRuntimeContract({projectRoot:plan.cwd,baseCommit:head,sandbox:"workspace-write",
      ownedPaths:plan.owned_paths.map(p=>join(plan.cwd,p)),allowedCommands:["node --version"],
      networkAccess:false,writableRoots:[],context:plan.context.files,contracts:[],workspaceSetup:null,runner:"codex"});
    const running=id.startsWith("fresh-");
    return {task_id:id,status:{id,status:running ? "running" : "completed",worker:"codex",project_root:plan.cwd,
      base_commit:head,model,reasoning_effort:effort,run_count:1},preflight:{task_id:id,terminal:!running,
      status:running ? "running" : "passed",contract,contract_hash:runtimeContractHash(contract),failed_commands:[],
      probes:[{command:"node --version",executed:true,passed:true,exit_code:0,status:"completed"}]}};
  }
  const io={
    signal:controller.signal,announce:report,
    absent:pid=>pid===pids.get("park") || finished() && [810005,810006].includes(pid),
    start() { report({unexpected:"cold"}); return false; },
    lookupBaseActivity:(cwd,portfolio)=>lookupBaseActivity(cwd,portfolio,database),
    git(cwd,args,binary,input) {
      if (args[0]==="branch") return {status:0,stdout:"main"};
      // done0 and done1 share one root commit. Model the batch history
      // reader as well as the individual merge-base path during handoff.
      if (args.join(" ")==="rev-parse --path-format=absolute --git-common-dir")
        return {status:0,stdout:join(cwd,".git")};
      if (args[0]==="for-each-ref" && args[2]==="refs/replace")
        return {status:0,stdout:""};
      if (args[0]==="config" && args[2]==="--get-regexp" && binary)
        return {status:0,stdout:Buffer.from("core.bare\nfalse\0")};
      if (args[0]==="rev-list" && args.at(-1)==="--stdin") {
        assert.equal(input,head+"\n");
        return {status:0,stdout:head+" "+"b".repeat(40)+"\n"};
      }
      if (args[0]==="rev-parse") return {status:0,stdout:args[1]==="HEAD" ? head :
        args[1]==="--absolute-git-dir" ? join(root,"git") : cwd};
      if (["ls-files","merge-base","--literal-pathspecs"].includes(args[0])) return {status:0,stdout:""};
      throw Error("unexpected_git");
    },
    snapshot(ids,sessionIds,roots) {
      if (fs.existsSync(transfer) && !fs.existsSync(lock)) {
        if (io.gap) {
          const gap=io.gap;
          delete io.gap;
          gap();
        }
      }
      const data=snapshot(ids,sessionIds,roots,database);
      const workers=ids.filter(id=>!pids.has(id.slice(7))).map(id=>worker(id.slice(7)));
      const events=workers.filter(w=>w.landed_at).map(w=>({id:Number(w.id.at(-1))+1,seq:1,actor:"supervisor",
        task_id:w.id,event_type:"supervisor.landed",run_id:"run-"+w.id+"-"+w.run_count,
        payload:JSON.stringify({type:"supervisor.landed",source:"git_land",head,branch:"main",target:w.project_root,
          landed_at:w.landed_at})}));
      data.workers.push(...workers);
      data.events.push(...events);
      return data;
    },
    cli(tool,args) {
      if (tool==="get_worker") {
        if (args.include[1]==="preflight") return proof(args.task_id);
        const row=worker(args.task_id.slice(7));
        const {id,project_root,session_id,base_commit,status,run_count}=row;
        const pid=pids.get(id.slice(7));
        const runtime=pid ? {pid,run_host_pid:pid+1,run_id:"run-"+id+"-"+run_count} : {};
        return {task_id:id,status:{id,project_root,session_id,base_commit,status,run_count,...runtime},
          result:{task_id:id,status,exit_code:row.exit_code,worktree_path:join(root,id),
            acceptance:{...JSON.parse(row.acceptance_results),configured:true,commands:JSON.parse(row.acceptance)},
            landed:row.landed_at ? {at:row.landed_at,head,branch:"main"} : undefined}};
      }
      const probe=tool==="preflight_worker";
      assert.ok(probe || tool==="create_worker");
      // The sender can still be reading the ACK under the gate. Prove the
      // caller isn't holding it, not that another PID isn't using it.
      queueGate(file,()=>{
        assert.equal(read(lock).pid,process.pid);
        assert.equal(fs.existsSync(transfer),false);
      });
      report({call:probe ? "probe:"+args.title : args.id});
      const result=probe ? {id:"fresh-"+args.title} : {id:"worker-"+args.id,run_count:1,base_commit:head};
      return io.submit ? io.submit(result) : result;
    }
  };
  return {io,controller};
}

function publish(file,id,io) {
  const path=join(file+".approvals",id+"-stage.tmp");
  return entry(file,io,"--publish-approval",id,"stage",sha(path));
}

function land(file,id,io) {
  write(join(dirname(file),id+".land"),true);
  return notifyLanding("worker-"+id,dirname(file),io);
}

async function childMain() {
  const [file,pid,mode]=process.argv.slice(3);
  const sends=[],operations=[];
  function report(value) {
    sends.push(new Promise(resolve=>process.send(value,error=>{
      if (error) controller.abort();
      resolve(error);
    })));
  }
  const {io,controller}=runtime(file,report);
  let timedOut=false;
  const timer=setTimeout(()=>{ timedOut=true; controller.abort(); },15000);
  process.once("message",msg=>{
    assert.equal(msg,"finish");
    controller.abort();
  });
  process.on("disconnect",()=>controller.abort());
  let marker,accepted=false;
  const absent=io.absent;
  io.absent=observed=>{
    if (observed===Number(pid) && marker && fs.existsSync(marker)) {
      report({offered:true});
      marker=undefined;
    }
    return absent(observed);
  };
  const inspect=io.snapshot;
  io.snapshot=(ids,sessions,roots)=>{
    const data=inspect(ids,sessions,roots);
    // A refresh rechecks durable state even if the FS coalesced the rename
    // notifications. IPC isn't proof of the state; the parent reads it.
    if (accepted && ids.length && roots.length) report({refresh:true});
    return data;
  };
  io.announce=message=>{
    if (message.recipient) marker=join(inbox(file),"owner.request");
    report(message);
    if (message.handoff==="accepted") {
      accepted=true;
      if (mode==="publish") operations.push(publish(file,"new",io).then(r=>report({published:r})));
    }
  };
  if (mode==="gap") io.gap=()=>{
    report({gap:true,queue:sha(file)});
    operations.push(exclusiveQueue(file,()=>report({unexpected:"plain"})).then(r=>report({plain:r.error})));
    operations.push(entry(file,io).then(r=>report({cold:r.ok})));
    report({land:land(file,"done1",io)});
    operations.push(publish(file,"new",io).then(r=>report({published:r})));
  };
  if (mode==="no-ack") io.gap=()=>controller.abort();
  if (mode.startsWith("wrong-")) {
    const get=io.snapshot;
    io.snapshot=(...args)=>{
      const data=get(...args);
      const row=data.workers.find(row=>row.id==="worker-old");
      if (row && fs.readdirSync(service(file)).some(name=>name.endsWith(".challenge"))) {
        if (mode==="wrong-run") row.current_run.id="run-worker-old-1";
        if (mode==="wrong-pid") row.pid=row.run_host_pid;
        if (mode==="wrong-path") row.worktree_path=join(dirname(file),"worker-park");
        if (mode==="wrong-missing") delete row.current_run;
      }
      return data;
    };
  }
  if (mode==="crash" || mode==="crash-offer") {
    const snapshot=io.snapshot;
    io.snapshot=(...args)=>{
      if (fs.existsSync(file+".dispatcher.lock") && fs.existsSync(join(inbox(file),"owner.v1"))) {
        if (mode==="crash-offer") {
          const dir=inbox(file);
          write(join(dir,"owner.request"),randomBytes(32).toString("hex"));
        }
        process.exit(23);
      }
      return snapshot(...args);
    };
  }
  if (mode==="cancel") {
    const snapshot=io.snapshot;
    io.snapshot=(...args)=>{
      if (fs.readdirSync(service(file)).some(name=>name.endsWith(".challenge"))) controller.abort();
      return snapshot(...args);
    };
  }
  const result=mode.startsWith("crash") ? await entry(file,io) :
    await entry(file,io,"--handoff-owner",pid,request(file));
  clearTimeout(timer);
  await Promise.all(operations);
  report({result,timedOut});
  for (const error of await Promise.all(sends)) if (error) throw error;
  process.disconnect();
}

function fixture(t,independent=false) {
  const root=fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(),"owner-")));
  const file=join(root,"queue.json");
  const cwd=join(root,"project");
  const published=file+".approvals";
  const lock=file+".dispatcher.lock";
  const transfer=file+".dispatcher.transfer";
  const dir=service(file);
  for (const path of [cwd,published,dir,join(root,"git"),join(root,"linked")])
    fs.mkdirSync(path,{recursive:true,mode:0o700});
  const operator=keys();
  write(join(dir,"authority.json"),{key:operator.publicKey.export({type:"spki",format:"der"}).toString("base64")});
  const config=file+".wake.json";
  const auth={version:1,queue:file,enabled:true,epoch:randomUUID(),bindings:[{session_id:"one",cwd,policy_revision:0}]};
  if (independent) {
    Object.assign(auth,{independentFlow:true,primary_session_id:"one",linked_session_id:"linked"});
    auth.bindings.push({session_id:"linked",cwd:join(root,"linked"),policy_revision:0,task_ids:["linked-only"]});
  }
  write(config,auth);
  const db=new DatabaseSync(join(root,"worker.sqlite"));
  db.exec(`CREATE TABLE sessions(id,approval_state,policy_revision);
    INSERT INTO sessions VALUES('one','approved',0),('linked','approved',0);
    CREATE TABLE tasks(id,worker,project_root,session_id,session_policy_revision,status,phase,run_count,
      base_commit,exit_code,attention_reason,acceptance,acceptance_results,landed_at,landed_head,landed_branch,
      followup_of,worktree_path,pid,run_host_pid,started_at);
    CREATE TABLE runs(id,task_id,attempt,worktree_path,branch,base_sha,run_status,started_at,finished_at);
    CREATE TABLE run_claims(task_id,owner_pid,token);
    ALTER TABLE tasks ADD COLUMN guard_policy;
    ALTER TABLE tasks ADD COLUMN owned_paths;
    ALTER TABLE tasks ADD COLUMN input_context;
    CREATE TABLE task_events(id,seq,task_id,run_id,actor,event_type,payload);`);
  const queue={active:true,provider_limits:{codex:8},maxAwaitingLead:3,tasks:[]};
  function existing(id) {
    const done=id.startsWith("done");
    const status=done ? "done" : "running";
    const worker_id="worker-"+id,run=id==="old" ? 2 : 1;
    const acceptance={commands:["verify "+id]};
    if (pids.has(id)) {
      const pid=pids.get(id),host=pid+1,testing=id==="park";
      const started="2026-11-02T01:02:03Z";
      const path=join(root,worker_id);
      const branch="worker/"+worker_id;
      const dir=join(cwd,".git","worktrees",worker_id);
      fs.mkdirSync(path);
      fs.mkdirSync(dir,{recursive:true});
      fs.writeFileSync(join(path,".git"),"gitdir: "+dir);
      fs.writeFileSync(join(dir,"commondir"),"../..");
      fs.writeFileSync(join(dir,"gitdir"),join(path,".git"));
      fs.writeFileSync(join(dir,"HEAD"),"ref: refs/heads/"+branch);
      db.prepare(`INSERT INTO tasks VALUES(?,'codex',?,'one',0,?,?,?,?,NULL,NULL,?,?,NULL,NULL,NULL,
        NULL,?,?,?,?,NULL,NULL,NULL)`).run(worker_id,cwd,testing ? "completed" : "running",testing ? null : "coding",
          run,head,JSON.stringify(acceptance.commands),
          testing ? JSON.stringify({run,status:"running",supervisor_pid:host}) : null,path,pid,host,started);
      db.prepare("INSERT INTO runs VALUES(?,?,?,?,?,?,'running',?,NULL)")
        .run("run-"+worker_id+"-"+run,worker_id,run,path,branch,head,started);
    }
    queue.tasks.push({id,worker_id,run,status,phase:done ? status : id==="park" ? "acceptance" : "coding",
      runner:"codex",owned_paths:[id+".txt"],read_paths:[id+".input"],cwd,base_commit:head,acceptance,
      ...(done ? {result:{workerId:worker_id,run,ok:true,acceptance:{...acceptance,configured:true,status:"passed",passed:true,
        run,checks:[{command:acceptance.commands[0],exit_code:0}]}}} : {worktree_path:join(root,worker_id)})});
  }
  function finishHost() {
    const check={run:1,status:"passed",passed:true,checks:[{command:"verify finishing",exit_code:0}]};
    db.prepare("UPDATE tasks SET status='completed',phase=NULL,exit_code=0,acceptance_results=? WHERE id='worker-finishing'")
      .run(JSON.stringify(check));
    db.exec(`UPDATE runs SET run_status='completed',finished_at='2026-11-02T01:03:04Z' WHERE task_id='worker-finishing';
      INSERT INTO task_events VALUES(100,1,'worker-finishing','run-worker-finishing-1','supervisor','supervisor.acceptance','{}');`);
    write(join(root,"passed"),true);
  }
  function job(id,mode,owned=id+".txt") {
    const brief=join(cwd,id+".json");
    const probe=mode==="probe";
    const plan={id,cwd,session:{id:"one"},runner:"codex",model,reasoning_effort:effort,worker_profile:"standard",
      goal:{objective:"complete "+id},title:id,task:"Implement "+id+"\nverify "+id,owned_paths:[owned],
      workspace:{kind:"git_worktree",base_ref:head},sandbox:{mode:"workspace-write",allowed_commands:["node --version"],
        network_access:false},acceptance:{commands:["verify "+id]},context:{files:[],contracts:[]}};
    if (!probe) plan.preflight_id="probe-"+id;
    write(brief,plan);
    const doc={approved:true,id,queue:file,cwd,brief,brief_sha256:sha(brief),runner:"codex",model,
      owned_paths:plan.owned_paths,depends_on:[],base_ref:head,acceptance:plan.acceptance,
      context_sha256:[],preflight_id:plan.preflight_id};
    if (probe) doc.refresh={allow_descendant:true,probe_commands:["node --version"],inputs:[]};
    if (mode!=="unsigned") write(join(published,id+(mode==="stage" ? "-stage.tmp" : ".json")),doc);
    queue.tasks.push({id,cwd,brief,runner:"codex",model,status:"deferred",phase:"pending",owned_paths:[owned],depends_on:[]});
  }
  const calls=[],children=[],runs=[];
  const {io,controller}=runtime(file,value=>calls.push(value));
  function subscribe(...args) {
    const waiting=entry(file,io,"--wait-qa",...args);
    runs.push(waiting);
    return waiting;
  }
  function start() {
    write(file,queue);
    const run=entry(file,io);
    runs.push(run);
    return run;
  }
  function approve({pid,recipient},change) {
    const {lease,sender}=read(join(inbox(file),"owner.v1"));
    const body={version:1,queue:file,epoch:auth.epoch,versionHash:sha(config),owner:process.pid,lease,sender,
      pid,recipient,release:ownerRelease(),nonce:randomBytes(32).toString("hex"),expires:Date.now()+60000};
    change?.(body);
    const signature=sign(null,Buffer.from(JSON.stringify(["owner/1","request",body])),operator.privateKey).toString("base64");
    write(request(file)+".tmp",{body,signature});
    fs.renameSync(request(file)+".tmp",request(file));
    return body;
  }
  function launch(mode="normal",change) {
    const child=fork(new URL(import.meta.url),["recipient",file,String(process.pid),mode],
      {env:{},execArgv:[],windowsHide:true});
    const messages=[];
    const crash=mode==="crash" || mode==="crash-offer";
    let terminal,closed,failure,send;
    const pending=new Set();
    function notify() {
      for (const check of pending) check();
    }
    child.on("error",error=>{
      failure=error;
      notify();
    });
    const exit=new Promise(resolve=>child.once("close",(code,signal)=>{
      closed={code,signal};
      notify();
      resolve(code);
    }));
    function finish() {
      if (!send && !crash && !terminal && !closed && child.connected &&
          child.exitCode===null && child.signalCode===null) {
        send=new Promise(resolve=>child.send("finish",error=>resolve(error)));
      }
      return exit;
    }
    children.push(async ()=>{
      const code=await finish();
      const error=await send;
      if (failure) throw failure;
      assert.equal(closed.signal,null);
      assert.equal(code,crash ? 23 : 0,mode);
      if (!crash) {
        assert.ok(terminal,"missing IPC result: "+mode);
        assert.equal(terminal.timedOut,false,"child deadline: "+mode);
        if (terminal.result.handoff==="accepted") assert.equal(terminal.result.error,"auto_stopped");
      }
      if (error && !(terminal && !child.connected && ["EPIPE","ERR_IPC_CHANNEL_CLOSED"].includes(error.code)))
        throw error;
    });
    child.on("message",message=>{
      if (!message.refresh) messages.push(message);
      if (message.result) terminal=message;
      if (message.recipient && mode!=="replay") {
        try { approve(message,change); }
        catch (error) { failure=error; finish(); }
      }
      notify();
    });
    function until(stage,predicate) {
      return new Promise((resolve,reject)=>{
        function check() {
          try {
            if (failure) throw failure;
            if (predicate()) resolve();
            else if (terminal || closed)
              reject(Error(JSON.stringify({mode,stage,closed,error:terminal?.result.error,fault:terminal?.result.fault})));
            else return;
          } catch (error) { reject(error); }
          pending.delete(check);
        }
        pending.add(check);
        check();
      });
    }
    async function waitFor(key) {
      const match=()=>messages.find(msg=>Object.hasOwn(msg,key));
      await until(key,match);
      return match()[key];
    }
    async function offered(dir) {
      await waitFor("offered");
      assert.ok(fs.existsSync(join(dir,"owner.request")));
    }
    return {messages,exit,finish,waitFor,offered,until,pid:child.pid};
  }
  t.after(async ()=>{
    controller.abort();
    const settled=await Promise.allSettled([...children.map(close=>close()),...runs]);
    db.close();
    fs.rmSync(root,{recursive:true,force:true});
    for (const job of settled) if (job.status==="rejected") throw job.reason;
  });
  return {root,file,cwd,lock,config,auth,dir,transfer,queue,io,controller,calls,job,existing,start,launch,subscribe,db,finishHost};
}

if (process.argv[2]==="recipient") {
  await childMain();
} else {
  test("legacy: delayed create, inbox land, publication in the gap, QA lease and exclusive ACK",timeout,async t=>{
    const f=fixture(t);
    f.existing("old");
    f.existing("done0");
    f.existing("done1");
    f.job("first");
    f.job("new","stage");
    f.job("unsigned","unsigned");
    const version=sha(f.config);
    const sent=Promise.withResolvers(),reply=Promise.withResolvers();
    f.io.submit=result=>{ sent.resolve(result); return reply.promise; };
    const owner=f.start();
    const result=await sent.promise;
    const previous=read(f.lock);
    const dir=inbox(f.file);
    const qa=await f.subscribe();
    assert.ok(qa.events.some(event=>event.id==="unsigned"));
    const waiting=f.subscribe("--after",qa.cursor);
    const reader=join(f.file+".qa",version+".reader");
    const originalReader=read(reader);
    const next=f.launch("gap");
    try {
      await next.offered(dir);
      assert.equal(land(f.file,"done0",f.io),1);
      assert.ok(fs.readdirSync(dir).some(name=>name.endsWith(".landed")));
      assert.equal((await entry(f.file,f.io)).ok,false);
      const rival=f.launch("replay");
      assert.equal((await rival.waitFor("result")).ok,false);
      assert.deepEqual(read(f.lock),previous);
      assert.equal(read(f.file).tasks.find(t=>t.id==="first").status,"issuing");
      assert.ok(!fs.readdirSync(f.dir).some(n=>n.endsWith(".ready")));
    } finally { reply.resolve(result); }
    assert.equal(await next.waitFor("handoff"),"accepted");
    assert.deepEqual(await owner,{ok:true,handoff:"accepted",pid:next.pid});
    assert.equal(await next.waitFor("plain"),"dispatcher_lock_exists");
    assert.equal(await next.waitFor("cold"),false);
    assert.equal(await next.waitFor("land"),1);
    assert.equal((await next.waitFor("published")).delivered,true);
    assert.equal(await next.waitFor("call"),"new");
    await next.until("legacy create receipt",()=>read(f.file).tasks.some(t=>t.worker_id==="worker-new"));
    await next.until("legacy approval and both lands consumed",()=>consumed(f.file,["new"],["done0","done1"]));
    const state=read(f.file);
    assert.deepEqual(state.tasks.slice(1,3).map(t=>t.status),["landed","landed"]);
    assert.deepEqual(f.calls,[{call:"first"}]);
    assert.deepEqual(next.messages.filter(m=>m.call || m.unexpected),[{call:"new"}]);
    assert.deepEqual(state.tasks.filter(t=>t.status==="running").map(t=>[t.worker_id,t.run]),
      [["worker-old",2],["worker-first",1],["worker-new",1]]);
    assert.deepEqual(read(reader),originalReader);
    assert.equal(sha(f.config),version);
    assert.equal(read(f.lock).pid,next.pid);
    assert.notEqual(read(f.lock).token,previous.token);
    assert.equal(fs.existsSync(f.transfer),false);
    assert.equal(fs.readdirSync(f.dir).filter(name=>name.endsWith(".ack")).length,1);
    f.controller.abort();
    assert.equal((await waiting).error,"qa_stopped");
    assert.equal(await next.finish(),0);
    assert.equal(fs.existsSync(f.lock),false);
  });

  for (const paired of [false,true]) test("closed base replies survive handoff, paired="+paired,timeout,async t=>{
    const f=fixture(t,true);
    f.existing("old");
    f.job("conflict",undefined,"old.input");
    const owner=f.start();
    const dir=inbox(f.file);
    const receipts=new Map();
    const released={cwd:f.cwd,lease:randomUUID(),head,phase:"released",active:[],awaiting:[]};
    function reply(value) {
      const path=join(dir,randomUUID()+".base.reply");
      write(path,value);
      receipts.set(path,sha(path));
    }
    if (paired) {
      reply({...released,phase:"draining",head:null,active:["worker-old"]});
      reply({...released,phase:"draining",active:["worker-old"]});
      reply({...released,phase:"held"});
      reply({...released,lease:randomUUID()});
    }
    reply(released);
    const next=f.launch();
    assert.equal(await next.waitFor("handoff"),"accepted");
    assert.deepEqual(await owner,{ok:true,handoff:"accepted",pid:next.pid});
    assert.equal(read(f.lock).pid,next.pid);
    assert.equal(read(f.file).auto_bases,undefined);
    for (const [path,hash] of receipts) assert.equal(sha(path),hash);
    assert.equal(await next.finish(),0);
    assert.deepEqual(next.messages.filter(m=>m.call),[]);
    assert.deepEqual(f.calls,[]);
  });

  for (const state of ["ready","tmp","waiting","unpaired","invalid","duplicate","active"]) {
    test("base control is not proven closed: "+state,timeout,async t=>{
      const f=fixture(t,true);
      f.existing("old");
      const sent=Promise.withResolvers(),reply=Promise.withResolvers();
      if (state==="ready") {
        f.job("first");
        f.io.submit=result=>{ sent.resolve(result); return reply.promise; };
      }
      const owner=f.start();
      const original=read(f.lock);
      const dir=inbox(f.file);
      const key=join(dir,randomUUID()+".base");
      const result=state==="ready" ? await sent.promise : undefined;
      try {
        let lease=randomUUID();
        if (state==="active") {
          const hold=holdBase(f.file,f.cwd);
          assert.ok(fs.readdirSync(dir).some(name=>name.endsWith(".base.waiting")));
          const held=await hold;
          assert.equal(held.phase,"draining");
          lease=held.lease;
          assert.ok(!fs.readdirSync(dir).some(name=>name.endsWith(".base.waiting")));
        }
        const released={cwd:f.cwd,lease,head,phase:"released",active:[],awaiting:[]};
        if (state==="ready" || state==="tmp") write(key+"."+state,{kind:"hold",cwd:f.cwd});
        else {
          if (state==="waiting") fs.writeFileSync(key+".waiting","");
          if (state==="invalid") released.active.push("worker-old");
          if (state==="unpaired" || state==="duplicate")
            write(join(dir,randomUUID()+".base.reply"),state==="duplicate" ? released :
              {...released,lease:randomUUID(),phase:"draining",active:["worker-old"]});
          write(key+".reply",released);
        }
        const next=f.launch();
        assert.equal((await next.waitFor("result")).error,"invalid_handoff");
        assert.equal(await next.exit,0);
        assert.deepEqual(read(f.lock),original);
        assert.equal(fs.existsSync(f.transfer),false);
        assert.equal(fs.existsSync(join(dir,"owner.request")),false);
        assert.equal(fs.readdirSync(f.dir).some(name=>/\.(offer|ready|ack)$/.test(name)),false);
        assert.deepEqual(next.messages.filter(m=>m.call || m.handoff),[]);
        if (state==="active") {
          await assert.rejects(releaseBase(f.file,f.cwd,lease),/base_not_quiet/);
          assert.equal(read(f.file).auto_bases[0].lease,lease);
        }
      } finally {
        f.controller.abort();
        reply.resolve(result);
        await owner;
      }
    });
  }

  test("LINK keeps 5 reviews, parked paths, claims and r2; only the eighth coder starts",timeout,async t=>{
    const f=fixture(t,true);
    for (let i=0;i<5;i++) f.existing("done"+i);
    f.existing("old");
    for (let i=0;i<6;i++) f.existing("active"+i);
    f.existing("park");
    f.job("conflict",undefined,"park.input");
    f.job("new","stage");
    f.job("reserve","stage");
    f.job("unsigned","unsigned");
    const version=sha(f.config);
    const owner=f.start();
    const qa=await Promise.race([f.subscribe(),owner]);
    assert.ok(qa.events?.some(event=>event.id==="unsigned"),"LINK initial QA journal");
    const waiting=f.subscribe("--after",qa.cursor);
    const before=read(f.file).tasks.slice(0,13);
    const next=f.launch("publish");
    assert.equal(await next.waitFor("handoff"),"accepted");
    assert.equal((await owner).handoff,"accepted");
    assert.equal((await next.waitFor("published")).delivered,true);
    assert.equal(await next.waitFor("call"),"new");
    await next.until("LINK eighth coding receipt and free=0",()=>{
      const {tasks,independent_flow:flow}=read(f.file);
      return tasks.some(t=>t.worker_id==="worker-new" && t.status==="running") &&
        flow.free===0 && flow.counts.coding===8;
    });
    await next.until("LINK new consumed",()=>consumed(f.file,["new"]));
    assert.equal((await publish(f.file,"reserve",f.io)).published,true);
    await next.until("LINK new and reserve consumed",()=>consumed(f.file,["new","reserve"]));
    const state=read(f.file);
    assert.deepEqual(state.tasks.slice(0,13),before);
    assert.equal(state.independent_flow.counts.awaiting,5);
    assert.equal(state.independent_flow.counts.coding,8);
    assert.equal(state.independent_flow.parked,1);
    assert.equal(sha(f.config),version);
    assert.deepEqual(f.calls,[]);
    assert.deepEqual(next.messages.filter(m=>m.call || m.unexpected),[{call:"new"}]);
    f.controller.abort();
    assert.equal((await waiting).error,"qa_stopped");
    assert.equal(await next.finish(),0);
  });

  for (const independent of [false,true]) {
    test("SQL without claims: coding, detached and a passed host at the barrier, LINK="+independent,timeout,async t=>{
      const f=fixture(t,independent);
      for (const id of ["old","park","finishing"]) f.existing(id);
      f.job("conflict",undefined,"old.input");
      f.job("parked",undefined,"park.txt");
      f.job("first");
      const sent=Promise.withResolvers(),reply=Promise.withResolvers();
      f.io.submit=result=>{ sent.resolve(result); return reply.promise; };
      const owner=f.start();
      const result=await sent.promise;
      const next=f.launch();
      try {
        await next.offered(inbox(f.file));
        f.finishHost();
        assert.equal(f.db.prepare("SELECT count(*) n FROM run_claims").get().n,0);
        assert.equal(read(f.file).tasks[2].status,"running");
      } finally { reply.resolve(result); }
      assert.equal(await next.waitFor("handoff"),"accepted");
      assert.equal((await owner).handoff,"accepted");
      await next.until("closed host receipt",()=>read(f.file).tasks[2].status==="done");
      const state=read(f.file);
      assert.deepEqual(state.tasks.slice(0,3).map(t=>[t.worker_id,t.run,t.phase]),[
        ["worker-old",2,"coding"],["worker-park",1,"acceptance"],["worker-finishing",1,"done"]
      ]);
      assert.equal(state.tasks[2].result.acceptance.status,"passed");
      assert.equal(state.recovery_holds,undefined);
      assert.deepEqual(f.calls,[{call:"first"}]);
      assert.equal(await next.finish(),0);
      assert.deepEqual(next.messages.filter(m=>m.call),[]);
    });

    test("unverified claimless recipient refuses readiness, LINK="+independent,timeout,async t=>{
      const f=fixture(t,independent);
      f.existing("old");
      f.existing("park");
      f.job("conflict",undefined,"old.input");
      const owner=f.start();
      const original=read(f.lock);
      for (const mode of ["wrong-run","wrong-pid","wrong-path","wrong-missing"]) {
        const next=f.launch(mode);
        assert.equal((await next.waitFor("result")).ok,false,mode);
        assert.equal(await next.exit,0);
        assert.deepEqual(next.messages.filter(m=>m.handoff || m.call),[]);
        const {nonce}=read(request(f.file)).body;
        assert.ok(fs.existsSync(join(f.dir,nonce+".challenge")));
        assert.equal(fs.existsSync(join(f.dir,nonce+".ready")),false);
        assert.equal(fs.existsSync(join(f.dir,nonce+".ack")),false);
        assert.equal(fs.existsSync(f.transfer),false);
        assert.deepEqual(read(f.lock),original);
        fs.unlinkSync(request(f.file));
      }
      assert.deepEqual(f.calls,[]);
      f.controller.abort();
      await owner;
    });
  }

  test("probe claim is not a barrier until its exact late receipt is durable",timeout,async t=>{
    const f=fixture(t);
    f.job("probe","probe");
    const sent=Promise.withResolvers(),reply=Promise.withResolvers();
    f.io.submit=result=>{ sent.resolve(result); return reply.promise; };
    const owner=f.start();
    const result=await sent.promise;
    const next=f.launch();
    const dir=inbox(f.file);
    try {
      await next.offered(dir);
      assert.equal(read(f.file).deferred_probes[0].state,"claimed");
      assert.ok(!fs.readdirSync(f.dir).some(n=>n.endsWith(".challenge")));
    } finally { reply.resolve(result); }
    assert.equal(await next.waitFor("handoff"),"accepted");
    assert.equal((await owner).handoff,"accepted");
    const state=read(f.file);
    assert.equal(state.deferred_probes[0].probe_id,"fresh-probe");
    assert.equal(state.deferred_probes[0].state,"probing");
    assert.equal(state.auto_reservations[0].id,"probe");
    assert.deepEqual(f.calls,[{call:"probe:probe"}]);
    assert.equal(await next.finish(),0);
    assert.deepEqual(next.messages.filter(m=>m.call),[]);
  });

  for (const probe of [true,false]) test("unknown "+(probe ? "probe" : "create")+" cannot cross a barrier",timeout,async t=>{
    const f=fixture(t);
    f.job("lost",probe ? "probe" : undefined);
    const sent=Promise.withResolvers(),reply=Promise.withResolvers();
    f.io.submit=()=>{ sent.resolve(); return reply.promise; };
    const owner=f.start();
    await sent.promise;
    const dir=inbox(f.file);
    const next=f.launch();
    try { await next.offered(dir); }
    finally { reply.resolve({}); }
    const failure=await owner;
    assert.equal(failure.fault.reason,probe ? "probe_submission_unknown" : "issuance_unknown");
    assert.equal((await next.waitFor("result")).ok,false);
    assert.equal(fs.existsSync(f.transfer),false);
    const state=read(f.file);
    if (probe) {
      assert.equal(state.deferred_probes[0].state,"claimed");
      assert.equal(state.tasks[0].status,"deferred");
      assert.ok(fs.existsSync(join(f.file+".approvals","lost.json")));
      const snapshot=f.io.snapshot;
      f.io.snapshot=(...args)=>({...snapshot(...args),workers:[{id:"same-title",title:"lost",status:"completed"}]});
      const again=entry(f.file,f.io);
      const previous=read(f.lock);
      fs.unlinkSync(request(f.file));
      const retry=f.launch();
      assert.equal((await retry.waitFor("result")).ok,false);
      assert.deepEqual(read(f.lock),previous);
      assert.deepEqual(read(f.file).auto_reservations,state.auto_reservations);
      assert.deepEqual(read(f.file).deferred_probes,state.deferred_probes);
      f.controller.abort();
      await again;
    } else assert.equal(state.tasks[0].result.issuance_unknown,true);
    // Recovery telemetry shares the fixture's transport recorder. There must
    // be exactly one external invocation, never a second one on recovery.
    assert.deepEqual(f.calls.filter(row=>row.event!=="recovery_hold"),[{call:probe ? "probe:lost" : "lost"}]);
    for (const row of f.calls.filter(row=>row.event==="recovery_hold")) {
      assert.equal(row.id,"lost");
      assert.equal(row.reason,"issuance_unknown");
    }
  });

  for (const legacy of [true,false]) test("unsupported live "+(legacy ? "WAKE" : "merged")+" has no side effects",timeout,async t=>{
    const f=fixture(t);
    f.existing("old");
    write(f.file,f.queue);
    const old={pid:123,token:randomUUID()};
    write(f.lock,old);
    if (!legacy) fs.mkdirSync(inbox(f.file));
    const before=fs.readdirSync(f.root),version=sha(f.config);
    const result=await entry(f.file,f.io,"--handoff-owner","123",request(f.file));
    assert.equal(result.error,"unsupported");
    assert.deepEqual(fs.readdirSync(f.root),before);
    assert.deepEqual(fs.readdirSync(f.dir),["authority.json"]);
    assert.deepEqual(read(f.lock),old);
    assert.equal(sha(f.config),version);
    assert.equal((await entry(f.file,f.io)).ok,false);
  });

  test("invalid grant, path, changed release, PID/lease or epoch, replay and withdrawal leave the owner live",timeout,async t=>{
    const f=fixture(t);
    f.existing("old");
    const owner=f.start();
    const previous=read(f.lock);
    for (const change of [
      body=>body.epoch="other",body=>body.lease="0".repeat(64),body=>body.pid++,
      body=>body.versionHash="1".repeat(64),body=>body.release["_as/queue-state.mjs"]="f".repeat(64),
      body=>body.approved=true
    ]) {
      const candidate=f.launch("normal",change);
      assert.equal((await candidate.waitFor("result")).ok,false);
      fs.unlinkSync(request(f.file));
    }
    const wrong=await entry(f.file,f.io,"--handoff-owner",String(process.pid),join(f.root,"request.json"));
    assert.equal(wrong.ok,false);
    const cancel=f.launch("cancel");
    assert.equal((await cancel.waitFor("result")).ok,false);
    const nonce=read(request(f.file)).body.nonce;
    fs.unlinkSync(request(f.file));
    const replay=f.launch("normal",body=>body.nonce=nonce);
    assert.equal((await replay.waitFor("result")).ok,false);
    assert.deepEqual(read(f.lock),previous);
    assert.equal(fs.existsSync(f.transfer),false);
    assert.equal(fs.readdirSync(f.dir).filter(n=>n.endsWith(".ack")).length,0);
    f.controller.abort();
    await owner;
  });

  test("committed reservation survives missing ACK and cannot restart until absence is proven",timeout,async t=>{
    const f=fixture(t);
    f.existing("old");
    const owner=f.start();
    const next=f.launch("no-ack");
    assert.equal((await next.waitFor("result")).ok,false);
    assert.equal(await next.exit,0);
    assert.equal(fs.existsSync(f.lock),false);
    assert.ok(fs.existsSync(f.transfer));
    const cold=runtime(f.file,()=>assert.fail("unexpected call"));
    for (const absence of [false,undefined]) {
      cold.io.absent=()=>absence;
      assert.equal((await entry(f.file,cold.io)).ok,false);
      assert.ok(fs.existsSync(f.transfer));
    }
    f.controller.abort();
    assert.equal((await owner).error,"handoff_unconfirmed");
    cold.io.absent=pid=>pid===next.pid;
    const recovered=entry(f.file,cold.io);
    assert.equal(read(f.lock).pid,process.pid);
    assert.equal(fs.existsSync(f.transfer),false);
    assert.equal(read(f.file).tasks[0].run,2);
    cold.controller.abort();
    await recovered;
  });

  for (const mode of ["crash","crash-offer"]) test("cold recovery needs genuine exit: "+mode,timeout,async t=>{
    const f=fixture(t);
    f.existing("old");
    write(f.file,f.queue);
    const child=f.launch(mode);
    assert.equal(await child.exit,23);
    const old=read(f.lock);
    assert.equal(old.pid,child.pid);
    f.io.absent=()=>undefined;
    assert.equal((await entry(f.file,f.io)).ok,false);
    assert.deepEqual(read(f.lock),old);
    f.io.absent=pid=>pid===child.pid;
    f.db.exec("UPDATE runs SET branch='worker/foreign'");
    assert.equal((await entry(f.file,f.io)).ok,false);
    assert.deepEqual(read(f.lock),old);
    f.db.exec("UPDATE runs SET branch='worker/worker-old'");
    f.io.absent=pid=>pid===child.pid || pid===pids.get("old")+1;
    assert.equal((await entry(f.file,f.io)).ok,false);
    assert.deepEqual(read(f.lock),old);
    f.io.absent=pid=>pid===child.pid;
    const recovered=entry(f.file,f.io);
    assert.notEqual(read(f.lock).token,old.token);
    assert.equal(read(f.file).tasks[0].worker_id,"worker-old");
    assert.equal(read(f.file).tasks[0].run,2);
    f.controller.abort();
    await recovered;
    assert.equal(fs.existsSync(f.lock),false);
    assert.deepEqual(f.calls,[]);
  });
}
