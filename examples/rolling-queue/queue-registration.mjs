import { dbPath } from "../../src/infra/paths.js";
import { readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual as equal } from "node:util";
import { canonical, digest, parse, present, permission, binding, facts } from "./queue-wake.mjs";
import { executionEvidence, excluded, requireProof, pollProbe, probeRecords } from "./deferred-admission.mjs";
import { saveQueue, withQueueCommitCheck } from "./queue-state.mjs";

// Owner-only one-time migration. The release pins the reviewed inputs, never
// an approval. Other queues, revisions, attempts and projects are not eligible.
// Pin any site-specific migration in a reviewed release, never in queue input.
const migration = Object.freeze({version: null, plans: [], repairs: []});
const {version,plans,repairs}=migration;

const unique=items=>[...new Set(items)];
const hash=row=>digest(JSON.stringify(row));
const guard=(condition,reason)=>requireProof(condition,"registration_"+reason);

export function aggregate(queue,plan,load) {
  const {id,sources,inputs,size,extraReads=[],extraWrites=[],extraParents=[],insert}=plan;
  const result=structuredClone(queue);
  if(insert){
    guard(insert.id===id && inputs[id][0]===null && !queue.tasks.some(t=>t.id.toLowerCase()===id.toLowerCase()),"exists");
    result.tasks.push(structuredClone(insert));
  }
  const rows=new Map(result.tasks.map(t=>[t.id,t]));
  guard(rows.size===result.tasks.length,"duplicate");
  const target=rows.get(id);
  const group=[target,...sources.map(key=>rows.get(key))];
  const reservations=[...probeRecords(queue),...queue.auto_reservations??[],...queue.claims??[],...queue.recovery_holds??[]];
  const docs=new Map();
  for(const [key,[stamp,sha]] of Object.entries(inputs)){
    const row=rows.get(key);
    guard(row && (hash(row)===stamp || insert && key===id && stamp===null) && row.status==="deferred" && !row.admission &&
      !row.preflight_id && !row.run && !executionEvidence(row) && !excluded(row) &&
      row.cwd===target.cwd && !reservations.some(r=>r.id===key),"stale");
    const bytes=load(row);
    guard(digest(bytes)===sha,"brief");
    const doc=parse(bytes);
    guard(doc.cwd===row.cwd && doc.model===row.model && doc.runner===row.runner &&
      !doc.preflight_id && !doc.followup_of && !excluded(doc),"mismatch");
    docs.set(key,doc);
  }
  const doc=docs.get(id);
  const writes=doc.owned_paths;
  guard(equal(new Set([...group.flatMap(t=>t.owned_paths),...extraWrites]),new Set(writes)),"writes");
  const commands=doc.acceptance.commands;
  guard(group.every(t=>docs.get(t.id).acceptance.commands.every(c=>commands.includes(c))) &&
    commands.every(c=>doc.task.includes(c)),"checks");
  const reads=unique([...group.flatMap(t=>t.read_paths),...extraReads,
    ...doc.context.files.map(f=>relative(target.cwd,resolve(target.cwd,f.path)).split(sep).join("/")),
    ...doc.sandbox.allowed_commands.filter(c=>c.startsWith("Get-Content -Raw -LiteralPath ")).map(c=>c.slice("Get-Content -Raw -LiteralPath ".length))
  ]).filter(p=>!writes.includes(p));
  guard(equal([writes.length,reads.length],size),"scope");
  target.owned_paths=writes;
  target.read_paths=reads;
  target.depends_on=unique([...group.flatMap(t=>t.depends_on).filter(p=>p!==id && !sources.includes(p)),...extraParents]);
  target.phase="ТЗ зарегистрировано: проверка условий допуска";
  if(sources.length) target.merged_from=sources;
  target.registration_digest=hash(plan);
  for(const row of result.tasks){
    if(sources.includes(row.id)){
      Object.assign(row,{status:"excluded",no_dispatch:true,merged_into:id,merged_dependencies:row.depends_on,depends_on:[],phase:"В составе "+id});
    } else if(row.depends_on?.some(p=>sources.includes(p))){
      guard(docs.has(row.id),"child");
      row.depends_on=unique(row.depends_on.map(p=>sources.includes(p)?id:p));
    }
  }
  const seen=new Set(),stack=new Set();
  function visit(key){
    guard(!stack.has(key) && rows.has(key),"graph");
    if(seen.has(key)) return;
    stack.add(key);
    for(const parent of rows.get(key).depends_on??[]) visit(parent);
    stack.delete(key); seen.add(key);
  }
  for(const key of docs.keys()) visit(key);
  return result;
}

function noWorker(db,id){
  // Old unattached completed environment probes are not coding assignments.
  return !db.prepare(`SELECT 1 FROM tasks t WHERE instr(t.title,?)>0
    AND NOT (t.session_id IS NULL AND t.status='completed' AND t.title LIKE 'Preflight: %'
      AND t.landed_head IS NULL AND NOT EXISTS(SELECT 1 FROM run_claims c WHERE c.task_id=t.id)) LIMIT 1`).get(id);
}

export function bindReceipt(queue,record,probe_id,proof){
  guard(record?.state==="claimed" && probeRecords(queue).includes(record) &&
    queue.tasks.every(t=>t.worker_id!==probe_id && t.result?.workerId!==probe_id &&
      t.admission?.preflight_id!==probe_id) &&
    queue.auto_reservations?.filter(r=>r.key===record.key && r.id===record.id).length===1,"receipt");
  const next={...record,state:"probing",probe_id};
  const result={...queue,deferred_probes:queue.deferred_probes.map(r=>r===record ? next : r)};
  probeRecords(result);
  guard(pollProbe(proof,next)==="passed","receipt_verdict");
  return result;
}

function repairReceipt(auth,queue,task,db,io,record,probeId,approval,repairBase){
  const bytes=readFileSync(canonical(join(auth.file+".approvals",task.id+".json")));
  const doc=parse(bytes);
  const raw=readFileSync(canonical(task.brief));
  const brief=parse(raw);
  guard(task.status==="deferred" && !executionEvidence(task) && digest(bytes)===approval &&
    digest(raw)===doc.brief_sha256 && doc.id===task.id && doc.approved===true &&
    resolve(brief.cwd)===resolve(task.cwd),"receipt_binding");
  const rows=db.prepare(`SELECT t.id,t.status,t.run_count,t.exit_code,t.project_root,t.session_id,
    t.worker,t.landed_head,r.id run_id,r.attempt,r.run_status,r.finished_at,
    (SELECT count(*) FROM run_claims c WHERE c.task_id=t.id) claims
    FROM tasks t LEFT JOIN runs r ON t.id=r.task_id WHERE t.title=? AND t.base_commit=?`)
    .all("Preflight: "+brief.title,repairBase);
  const [row]=rows;
  guard(rows.length===1 && row.id===probeId && row.worker==="codex" && row.session_id===null &&
    row.status==="completed" && row.exit_code===0 && !row.landed_head && row.claims===0 &&
    resolve(row.project_root)===resolve(task.cwd) && row.run_count===1 && row.attempt===1 &&
    row.run_id==="run-"+probeId+"-1" && row.run_status==="completed" && row.finished_at,"receipt_sql");
  return bindReceipt(queue,record,probeId,{readAdmissionWorker:args=>io.cli("get_worker",args)});
}

export function registrationPreview(auth,queue,db,io={}){
  const changes=[],held=[];
  if(!version || auth.versionHash!==version) return {queue,changes,held};
  const sessions=facts(auth,[],io).sessions;
  for(const plan of plans){
    if(queue.tasks.some(t=>t.id===plan.id && t.registration_digest===hash(plan)) &&
       plan.sources.every(id=>queue.tasks.some(t=>t.id===id && t.merged_into===plan.id && excluded(t)))) continue;
    try {
      queue=aggregate(queue,plan,row=>{
        guard(binding(auth,row,sessions) && noWorker(db,row.id) &&
          !present(join(auth.file+".approvals",row.id+".json")),"reserved");
        return readFileSync(canonical(row.brief));
      });
      changes.push(plan.id);
    } catch(error) { held.push({id:plan.id,reason:error.message}); }
  }
  for (const [id,claim,probe,approval,repairBase] of repairs) {
    const record=queue.deferred_probes?.find(r=>r.id===id && r.state==="claimed");
    if (!record || hash(record)!==claim) continue;
    try {
      const task=queue.tasks.find(t=>t.id===id);
      guard(binding(auth,task,sessions),"receipt_session");
      queue=repairReceipt(auth,queue,task,db,io,record,probe,approval,repairBase);
      changes.push("receipt:"+id);
    } catch(error) { held.push({id,reason:error.message}); }
  }
  return {queue,changes,held};
}

export function commitRegistration(file,owner,inspect){
  owner.check();
  const next=inspect();
  if(next.held.length) console.error(JSON.stringify({registration_held:next.held}));
  if(next.changes.length) withQueueCommitCheck(file,()=>{
    owner.check();
    guard(equal(next,inspect()),"changed");
  },()=>saveQueue(file,next.queue,owner));
}

export function registerOnAcquire(auth,owner,io={}){
  if(!version || auth.versionHash!==version) return;
  const db=new DatabaseSync(dbPath,{readOnly:true,timeout:5000});
  try {
    const inspect=()=>registrationPreview(permission(auth.file),parse(owner.contents),db,io);
    commitRegistration(auth.file,owner,inspect);
  } finally { db.close(); }
}
