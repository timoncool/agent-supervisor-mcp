import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,writeFileSync,rmSync,readFileSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {verifyNoSchemaWorker,replayDispatchPath,verifyUnissued} from '../queue-registration.mjs';
import {archiveSchemaReceipt,retireUnsentRetry,retiredDispatchPath,retryUnsentAuto} from '../queue-registration.mjs';
import {createHash} from 'node:crypto';
import {activeQueue,deliveryQueueReader} from '../queue-wake.mjs';
import {mkdirSync} from 'node:fs';

for(const pending of [false,true])test('stale internal approval is rechecked without a WAKE message, pending='+pending,t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'auto-unsent-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec("CREATE TABLE tasks(id,title,goal_objective,session_id,status,landed_head,guard_policy); CREATE TABLE work_items(task_id,objective); CREATE TABLE run_claims(task_id)");
  const file=join(dir,'queue.json'),auth={file,epoch:'epoch',versionHash:'v'},id='TEST-RECHECK';
  const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
  const put=(p,x)=>writeFileSync(p,JSON.stringify(x));
  const brief=join(dir,'test.json'),briefDoc={goal:{objective:'fix'}};
  const root={session_id:'local',policy_revision:0},io={automation:{root:()=>root,check(){}}};
  const authority={...root,epoch:auth.epoch,runner:'codex',model:'astra',effort:'medium'};
  const fields={id,cwd:dir,brief,runner:'codex',model:'astra',reasoning_effort:'medium',phase:'check',read_paths:['original','extra']};
  const doc={id,approved:true,brief_sha256:hash(briefDoc),refresh:{allow_descendant:true,current_inputs:true},qa_key:hash('qa')};
  const event={id,key:doc.qa_key,type:'QA_READY'},probe={id,state:'passed',key:hash('probe'),probe_id:'codex-fixture-90b8197832',
    commands:hash('commands'),profile:hash('profile'),identity:hash('identity'),contract_hash:hash('contract')};
  const previous={phase:'check',status:'deferred',registered_reads:['original']};
  const receipt={previous,approval_sha256:hash(doc),brief_sha256:hash(briefDoc),admitted_at:'2026-12-27T00:00:00.000Z',
    preflight_id:probe.probe_id,probe_key:probe.key,base_ref:'a'.repeat(40),graph_sha256:hash('graph')};
  const reason='admission_stale_head',row=pending?{...fields,status:'pending',admission:receipt}:{...fields,status:'deferred',admission_error:reason,
    admission_history:[{...receipt,reason,revoked_at:'2026-12-27T00:01:00.000Z'}]};
  const q={tasks:[row],deferred_probes:[probe]},base=join(file+'.qa',hash([file,id.toLowerCase()])+'.0');
  for(const suffix of ['.qa','.approvals','.wake'])mkdirSync(file+suffix);
  put(file,q);put(brief,briefDoc);put(join(file+'.approvals',id+'.json'),doc);
  put(join(file+'.qa',hash(doc)+'.decision'),{key:event.key});
  put(base+'.admitted',{versionHash:auth.versionHash,id,receipt,registration:hash(fields),authority,probe,event});
  const inspect=owner=>retryUnsentAuto(auth,q,row,db,io,owner);
  if(pending){
    let head=receipt.base_ref,descendant=false;
    io.git=(cwd,args)=>{
      assert.equal(cwd,dir);
      if(args[0]==='rev-parse')return {status:0,stdout:head};
      assert.deepEqual(args,['merge-base','--is-ancestor',receipt.base_ref,head]);
      return {status:descendant?0:1};
    };
    assert.equal(inspect(),undefined);
    head='b'.repeat(40);
    assert.equal(inspect(),undefined);
    descendant=true;
    row.status='issuing';
    assert.equal(inspect(),undefined);
    row.status='pending';
    q.recovery_holds=[{id,reason:'issuance_unknown'}];
    assert.throws(()=>inspect(),/unsent_changed/);
    delete q.recovery_holds;
  }
  assert.equal(inspect().tasks[0].status,'deferred');
  db.exec("INSERT INTO run_claims VALUES('"+probe.probe_id+"')");
  assert.throws(()=>inspect(),/undelivered_worker/);
  db.exec('DELETE FROM run_claims');
  put(base+'.sent',{id});
  assert.equal(inspect(),undefined);
  rmSync(base+'.sent');
  put(brief,{changed:true});
  assert.throws(()=>inspect(),/unsent_approval/);
  put(brief,briefDoc);
  let bytes;
  inspect({check(){},saved(b){bytes=b;}});
  assert.deepEqual(JSON.parse(bytes),q);
  assert.deepEqual(q.tasks[0].read_paths,['original']);
  assert.equal(q.tasks[0].admission,undefined);
  assert.equal(q.tasks[0].admission_history,undefined);
  assert.equal(q.tasks[0].status,'deferred');
  assert.deepEqual(q.revoked_registrations[0].row,row);
  assert.equal(JSON.parse(readFileSync(base+'.admitted.'+hash(row))).id,id);
  assert.throws(()=>inspect(),/unsent_receipt/);
  assert.equal(retryUnsentAuto(auth,q,q.tasks[0],db,io),undefined);
});

test('fresh registration uses original witness zero, not the retired receipt or preflight',t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'retired-proof-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const base=join(dir,'proof.0'),old={preflight_id:'probe1'};
  const files=['.admitted','.sent'].map(suffix=>{
    writeFileSync(base+suffix+'.saved',suffix);
    return [suffix,createHash('sha256').update(suffix).digest('hex')];
  });
  const read=task=>retiredDispatchPath(task,base,old,'saved',files);
  assert.equal(read({status:'deferred'}),base+'.sent');
  assert.throws(()=>read({status:'pending'}),/archive_retry/);
  assert.throws(()=>read({admission:old}),/archive_retry/);
  const task={admission:{preflight_id:'probe2'}};
  assert.equal(read(task),base+'.sent');
  writeFileSync(base+'.sent.saved','tampered');
  assert.throws(()=>read(task),/archive_retry/);
});

test('a stale schema retry never authorizes a different revision via a forged retirement',()=>{
  const id='APP-DEP-ARCHIVE',row={id,status:'deferred',admission_history:[{}]};
  const queue={tasks:[row],non_delivery_receipts:[{id,
    sha256:'a5eb87af8458576b26980621e68a0ac236a2beb726e80cc071004b3f4adbf7db',
    incident:'02bbb89e79a74c12e6ec85090839cdf5836e13ed8ab4c682be87f5ef6118f989'}],
    revoked_registrations:[{row,stamp:'951635f3c2f373c1c43c1ac9ebe635fe54af658b6e2ff7fecc1d247778561fe3'}]};
  assert.equal(retireUnsentRetry({},queue),undefined);
  assert.throws(()=>replayDispatchPath(queue,{id,admission:{revision:2}},'next'),/archive_retry/);
  assert.equal(replayDispatchPath(queue,{id:'other'},'next'),'next.sent');
});

test('an old preflight is not delivery; any coding identity, goal, claim or preflight consumer blocks recovery',()=>{
  const db=new DatabaseSync(':memory:');
  try {
    db.exec("CREATE TABLE tasks(id,title,goal_objective,session_id,status,landed_head,guard_policy); CREATE TABLE work_items(task_id,objective); CREATE TABLE run_claims(task_id);"+
      "INSERT INTO tasks VALUES('p','Preflight: release','probe',NULL,'completed',NULL,'{}')");
    const check=()=>verifyUnissued(db,{tasks:[]},'release','full release','p');
    check();
    for(const query of [
      "INSERT INTO tasks VALUES('w','release','other','s','completed',NULL,'{}')",
      "INSERT INTO tasks VALUES('w','other','full release','s','running',NULL,'{}')",
      "INSERT INTO tasks VALUES('w','other','other','s','completed',NULL,json_object('preflight_source_id','p'))",
      "INSERT INTO work_items VALUES('w','full release')","INSERT INTO run_claims VALUES('p')"]){
      db.exec("BEGIN;"+query);
      assert.throws(check,/undelivered_worker/);
      db.exec("ROLLBACK");
    }
    check();
  } finally { db.close(); }
});

test('schema rejection never replays a dispatched worker or a claimed probe',()=>{
  const db=new DatabaseSync(':memory:');
  try {
    db.exec("CREATE TABLE tasks(id,title,goal_objective); CREATE TABLE work_items(task_id,objective); CREATE TABLE run_claims(task_id);"+
      "INSERT INTO tasks VALUES('probe','Preflight: APP-IDEA-09-UI','objective'); INSERT INTO work_items VALUES('probe','objective')");
    const check=()=>verifyNoSchemaWorker(db,'APP-IDEA-09-UI','objective','probe');
    check();
    for(const sql of ["INSERT INTO tasks VALUES('new','APP-IDEA-09-UI: other',NULL)",
      "INSERT INTO tasks VALUES('new','other','objective')","INSERT INTO work_items VALUES('new','objective')",
      "INSERT INTO run_claims VALUES('probe')"]){
      db.exec("BEGIN;"+sql);
      assert.throws(check);
      db.exec("ROLLBACK");
    }
  } finally {db.close();}
});

// Only the queue metadata of this failed attempt, not the user brief.
const prior={
  "id": "APP-IDEA-09-UI",
  "brief": "D:/example/_as/briefs/APP-IDEA-09-UI.json",
  "runner": "codex",
  "model": "gpt-6.3-astra",
  "cwd": "D:/example/music-studios/sample-studio",
  "owned_paths": [
    "frontend/src/components/listening/ListenEditor.tsx",
    "frontend/src/components/listening/Transcript.tsx",
    "frontend/src/components/listening/SpeakerBoundary.tsx",
    "frontend/src/lib/listen.ts",
    "frontend/src/lib/speakerBoundary.ts",
    "frontend/tests/speakerBoundary.test.ts",
    "frontend/src/locales/additions/idea09.json",
    "frontend/src/locales/additions/idea09.d.ts"
  ],
  "read_paths": [
    "frontend/src/lib/useSpeechProject.ts",
    "frontend/tests/listen.test.ts",
    "frontend/tests/transcriptCjk.test.ts",
    "frontend/tests/support/fakeStudio.ts",
    "frontend/src/locales/additions.ts",
    "frontend/src/locales/additions/pr065.json",
    "frontend/src/locales/additions/pr065.d.ts",
    "frontend/tests/setup.ts",
    "frontend/tests/support/mounted.tsx",
    "frontend/tests/mounted.test.tsx",
    "frontend/vitest.config.ts",
    "frontend/tsconfig.node.json",
    "frontend/package.json",
    "frontend/tests/uiScale.test.ts",
    "frontend/tests/compareAsr.test.ts",
    "frontend/tests/listenRecovery.test.ts",
    "frontend/tests/localeAdditions.test.ts",
    "frontend/tests/noHardcodedText.test.ts",
    "frontend\\src\\components\\listening\\ListenEditor.tsx",
    "frontend\\src\\components\\listening\\Transcript.tsx",
    "frontend\\src\\lib\\listen.ts",
    "frontend\\src\\lib\\useSpeechProject.ts",
    "frontend\\tests\\listen.test.ts",
    "frontend\\tests\\transcriptCjk.test.ts",
    "frontend\\tests\\support\\fakeStudio.ts",
    "frontend\\src\\locales\\additions.ts",
    "frontend\\src\\locales\\additions\\pr065.json",
    "frontend\\src\\locales\\additions\\pr065.d.ts",
    "frontend\\tests\\setup.ts",
    "frontend\\tests\\support\\mounted.tsx",
    "frontend\\tests\\mounted.test.tsx",
    "frontend\\vitest.config.ts",
    "frontend\\tsconfig.node.json",
    "frontend\\package.json",
    "frontend\\tests\\uiScale.test.ts",
    "frontend\\tests\\compareAsr.test.ts",
    "frontend\\tests\\listenRecovery.test.ts",
    "frontend\\tests\\localeAdditions.test.ts",
    "frontend\\tests\\noHardcodedText.test.ts"
  ],
  "depends_on": [
    "APP-IDEA-09",
    "APP-IDEA-07-UI",
    "APP-PR-017-C",
    "APP-SEAM-I18N",
    "APP-PR-082"
  ],
  "status": "blocked",
  "phase": "blocked",
  "registration_digest": "a1eb0cf9f9f0a90f1e438b6cc7e16dfdc406586b7c053769bb7dc3338baeeca8",
  "reasoning_effort": "medium",
  "review_model": "gpt-6.3-astra",
  "review_effort": "medium",
  "admission": {
    "previous": {
      "status": "deferred",
      "phase": "ТЗ зарегистрировано: проверка условий допуска",
      "registered_reads": [
        "frontend/src/lib/useSpeechProject.ts",
        "frontend/tests/listen.test.ts",
        "frontend/tests/transcriptCjk.test.ts",
        "frontend/tests/support/fakeStudio.ts",
        "frontend/src/locales/additions.ts",
        "frontend/src/locales/additions/pr065.json",
        "frontend/src/locales/additions/pr065.d.ts",
        "frontend/tests/setup.ts",
        "frontend/tests/support/mounted.tsx",
        "frontend/tests/mounted.test.tsx",
        "frontend/vitest.config.ts",
        "frontend/tsconfig.node.json",
        "frontend/package.json",
        "frontend/tests/uiScale.test.ts",
        "frontend/tests/compareAsr.test.ts",
        "frontend/tests/listenRecovery.test.ts",
        "frontend/tests/localeAdditions.test.ts",
        "frontend/tests/noHardcodedText.test.ts"
      ]
    },
    "batch_sha256": "5ff0fc2d85210dbab1558eeb1d69f9c76faf5e6bc27fd100ec510f41db22241c",
    "approval_sha256": "f02b61238e91c9216281e1caa6a237628438aaaf7a4b6e7e2d3d01eeae78cd7a",
    "brief_sha256": "8a1b3084c6133a6511ee13d13505bc019c32d25893c7e76ae653ed8950c11484",
    "graph_sha256": "376c8e97cf2c013bf35db56e8ab53dd27787d4878af38e89dae1b4a7444cab80",
    "base_ref": "8d26babf38113024c4b3ee070b249d8348557004",
    "preflight_id": "codex-fixture-0f45e01433",
    "probe_key": "4278e3d2adb8d0c2fff9e6405c5252f8aaea2c53eb5d0b5f7d203806ac736264",
    "admitted_at": "2026-12-27T01:00:07.319Z"
  },
  "updated_at": "2026-12-27T01:00:18.233Z",
  "finished_at": "2026-12-27T01:00:18.233Z",
  "error": "executor_failed",
  "result": {
    "ok": false,
    "blocked": true,
    "error": "executor_failed",
    "issuance_unknown": true
  }
};
test('separate write-once retry requires the precise incident and untouched prior evidence',t=>{
  const dir=realpathSync.native(mkdtempSync(join(tmpdir(),'queue-schema-rejection-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'4930726c079123716da1afb757d16854deefa55542dbae94477c1d946a35f75a.0');
  const sent=path+'.sent';
  const original=JSON.stringify({id:prior.id,approval:prior.admission.approval_sha256});
  writeFileSync(sent,original,{flag:'wx'});
  const receipt={prior,sha256:'fcb3dbaccad0bbfb03090951869a83cf4daf3d1bb28e47d5f7eb2ed6912d553a',
    incident:'79dc9963b0d6a0b7b32bfaf632535a948939fb5b850b086932ff60cc733a4b26',
    rejection:'unrecognized_keys:review_effort,review_model'};
  const q={non_delivery_receipts:[receipt]},task={id:prior.id,admission:prior.admission,status:'issuing'};
  assert.equal(replayDispatchPath({},task,path),sent);
  assert.equal(replayDispatchPath(q,{...task,id:'other'},path),sent);
  assert.equal(replayDispatchPath(q,{...task,admission_history:[]},path),sent);
  const retry=replayDispatchPath(q,task,path);
  assert.equal(retry,sent+'.schema-retry');
  writeFileSync(retry,original,{flag:'wx'});
  assert.throws(()=>writeFileSync(replayDispatchPath(q,task,path),original,{flag:'wx'}),{code:'EEXIST'});
  assert.equal(readFileSync(sent,'utf8'),original);
  assert.throws(()=>replayDispatchPath(q,{...task,admission:{...task.admission,preflight_id:'changed'}},path));
  assert.throws(()=>replayDispatchPath({non_delivery_receipts:[{...receipt,incident:'altered'}]},task,path));
  writeFileSync(sent,'{}');
  assert.throws(()=>replayDispatchPath(q,task,path));
});

test('only the exact inline incident can reach acquisition and be archived once; altered or unrelated blocks stay blocked',t=>{
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'archive-schema-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const file=join(root,'queue.json'),auth={file};
  mkdirSync(file+'.qa');
  const receipt={prior,sha256:'fcb3dbaccad0bbfb03090951869a83cf4daf3d1bb28e47d5f7eb2ed6912d553a',
    incident:'79dc9963b0d6a0b7b32bfaf632535a948939fb5b850b086932ff60cc733a4b26',
    rejection:'unrecognized_keys:review_effort,review_model'};
  const previous={id:'APP-PR-011-HTTP',sha256:'045086168a2838d527c103665c8e888c0c36e363044f6e4155c37f679c0e090b',
    incident:'f758da1f0416578326a3a75c2a3833781b58b6db782c0ccf3865ac5ed84f12b8'};
  const q={active:true,provider_limits:{codex:8},maxAwaitingLead:3,tasks:[{id:prior.id,admission:prior.admission}],
    non_delivery_receipts:[previous,receipt]};
  writeFileSync(file,JSON.stringify(q));
  assert.deepEqual(activeQueue(auth),q);
  assert.throws(()=>archiveSchemaReceipt(file,q));
  const next=archiveSchemaReceipt(file,q,true);
  const archive=join(file+'.qa','95e64b7a5ed7f15b99bd55387bc25e190b41036178a3d64a74d4640b7762c377.non-delivery');
  assert.equal(readFileSync(archive,'utf8'),JSON.stringify(receipt));
  assert.deepEqual(archiveSchemaReceipt(file,q),next);
  assert.equal(archiveSchemaReceipt(file,next,true),next);
  assert.deepEqual(next.non_delivery_receipts,[previous,{id:prior.id,sha256:receipt.sha256,incident:receipt.incident}]);
  writeFileSync(file,JSON.stringify(next));
  assert.deepEqual(deliveryQueueReader()(auth),next);
  const witness=join(file+'.qa','4930726c079123716da1afb757d16854deefa55542dbae94477c1d946a35f75a.0');
  writeFileSync(witness+'.sent',JSON.stringify({id:prior.id,approval:prior.admission.approval_sha256}));
  assert.equal(replayDispatchPath(next,next.tasks[0],witness),witness+'.sent.schema-retry');
  writeFileSync(archive,'{}');
  assert.throws(()=>archiveSchemaReceipt(file,q,true));
  for(const bad of [{...q,blocked:true},{...q,non_delivery_receipts:[previous,{...receipt,incident:'changed'}]},
    {...q,non_delivery_receipts:[previous,receipt,{hold:true}]}]){
    writeFileSync(file,JSON.stringify(bad));
    assert.throws(()=>activeQueue(auth),/invalid_queue/);
  }
});
