import { randomUUID } from "node:crypto";
import { rollingRunner, routePool } from "./queue-capacity.mjs";
import { readdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual as equal } from "node:util";
import { privateDir, canonical, digest, parse, present, permission, binding, exactReview, facts, schemaArchiveView, git } from "./queue-wake.mjs";
import { validId, executionEvidence, excluded, requireProof, pollProbe, probeRecords, unknownCreatePlan, gitSucceeded } from "./deferred-admission.mjs";
import { queueGate, saveQueue, withQueueCommitCheck } from "./queue-state.mjs";

// No one-off migration or queue-specific authority ships in this build.
const version=null;
const plans=[];
const unique=items=>[...new Set(items)];
const hash=row=>digest(JSON.stringify(row));
const guard=(condition,reason)=>requireProof(condition,"registration_"+reason);

// A failed assignment is never a successful dependency. A reviewed request
// may redirect an unissued child to a registered continuation. Do NOT rewrite
// either producer or any worker receipt. Require full coverage of the original
// task, including reads promoted to writes and integration prerequisites.
function registeredProducer(row){
  // A failed host check marks result.blocked; neither that nor older
  // attempts is a user hold. Explicit restrictions stay on the registration.
  const {status,result,history,acceptance,error,phase,...record}=row;
  return !excluded(record) && !result?.issuance_unknown && validId(record.worker_id);
}

function replacementParent(rows,target,plan,attest) {
  const spec=plan.replaceParent;
  const from=rows.get(spec?.from),to=rows.get(spec?.to);
  guard(from && to && from!==to && from!==target && to!==target &&
    !plan.insert && !plan.relocate && !plan.sources.length &&
    Object.keys(plan.inputs).length===1 && !plan.extraReads?.length &&
    !plan.extraWrites?.length && !plan.extraParents?.length &&
    target.depends_on.includes(from.id) && !target.depends_on.includes(to.id) &&
    !target.integration_depends_on?.includes(from.id) &&
    from.status==="failed" && from.result?.error==="no_delivery" &&
    from.no_delivery?.run===from.run && from.no_delivery.event_id===spec.event &&
    Number.isSafeInteger(spec.event) && spec.event>0 && !from.landed_head &&
    from.worker_id!==to.worker_id && ["running","blocked","done","landed"].includes(to.status) &&
    [from,to].every(row=>row.cwd===target.cwd && !row.manual_check && !row.issuance_unknown &&
      registeredProducer(row) && row.run>0 && /^[a-f0-9]{64}$/.test(row.admission?.brief_sha256)) &&
    spec.source===from.admission.brief_sha256 && spec.successor===to.admission.brief_sha256,"successor");
  const covers=(have,need)=>Array.isArray(have) && Array.isArray(need) && need.every(value=>have.includes(value));
  guard(from.owned_paths?.length && from.acceptance?.commands?.length &&
    covers(to.owned_paths,from.owned_paths) && covers([...to.read_paths,...to.owned_paths],from.read_paths) &&
    covers(to.acceptance?.commands,from.acceptance.commands) && covers(to.depends_on,from.depends_on) &&
    covers(to.integration_depends_on??[],from.integration_depends_on??[]),"successor_scope");
  const seen=new Set(),stack=[to.id];
  while(stack.length){
    const id=stack.pop(),row=rows.get(id);
    guard(row && row!==from && row!==target,"successor_cycle");
    if(seen.has(id))continue;
    seen.add(id);
    stack.push(...row.depends_on??[],...row.integration_depends_on??[]);
  }
  guard(attest?.(from,to)===true,"successor_receipt");
  return target.depends_on.map(id=>id===from.id?to.id:id);
}

// Check the original lead's refusal and both immutable contracts inside
// commitHot's compare-and-swap boundary, not from a free-form worker reply.
export function continuationProof(db,from,to,load) {
  const receipt=from.no_delivery;
  const event=db.prepare("SELECT actor,event_type,task_id,run_id,payload FROM task_events WHERE id=?").get(receipt.event_id);
  guard(event?.actor==="lead" && event.event_type==="lead.escalated" && event.task_id===from.worker_id &&
    event.run_id==="run-"+from.worker_id+"-"+from.run && equal(parse(event.payload),{type:"lead.escalated",
      text:"no_delivery:"+from.id+":"+from.run+":"+from.base_commit+":"+receipt.reason,run:from.run}),"successor_refusal");
  let session;
  for(const item of [from,to]){
    const bytes=load(item),brief=parse(bytes);
    const row=db.prepare("SELECT id,session_id,run_count,project_root,landed_at,cancel_requested_at,acceptance,owned_paths FROM tasks WHERE id=?").get(item.worker_id);
    guard(row?.id===item.worker_id && row.run_count===item.run && !row.cancel_requested_at &&
      row.session_id && row.session_id===brief.session?.id && (!session || session===row.session_id) &&
      resolve(row.project_root)===resolve(item.cwd) && digest(bytes)===item.admission.brief_sha256 &&
      equal(brief.acceptance?.commands,item.acceptance.commands) && equal(parse(row.acceptance),item.acceptance.commands) &&
      equal(brief.owned_paths,item.owned_paths) && equal(new Set(parse(row.owned_paths).map(p=>resolve(item.cwd,p))),
        new Set(item.owned_paths.map(p=>resolve(item.cwd,p)))) &&
      (item===from?!row.landed_at:brief.task?.includes(from.id) && brief.task.includes(from.worker_id)),"successor_identity");
    session=row.session_id;
  }
  return true;
}

export function aggregate(queue,plan,load,attest) {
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
    // A relocation is a singleton registration, never a merge or a grant.
    // Check the previous registration first, then authorize the destination.
    if(plan.relocate) {
      const {from,to}=plan.relocate;
      guard(!insert && !sources.length && key===id && Object.keys(inputs).length===1 &&
        from===row.cwd && resolve(from)!==resolve(to) && !row.admission_history &&
        !row.registration_digest && !row.merged_into && !row.followup_of,"relocation");
      row.cwd=to;
    }
    const bytes=load(row);
    guard(digest(bytes)===sha,"brief");
    const doc=parse(bytes);
    // This separately pinned insert is registered only on acquisition. It is
    // not an admission: the approval, actual probe and parent are rechecked.
    const ninja=id==="APP-ACPP-NINJA";
    const reviewedInsert=insert && key===id && (id==="APP-AMPH-FP8-CUDA" || ninja) && !sources.length &&
      !plan.relocate && Object.keys(inputs).length===1 && validId(plan.preflight_id) &&
      equal(row.depends_on,[ninja ? "APP-ACPP-MERGE" : "APP-AMPH-FP8"]) && !extraParents.length &&
      doc.reasoning_effort==="medium" && doc.runner==="codex" && doc.model==="gpt-6.3-astra" &&
      doc.preflight_id===plan.preflight_id;
    guard(doc.cwd===row.cwd && doc.model===row.model && doc.runner===row.runner &&
      (reviewedInsert || !doc.preflight_id || plan.relocate && plan.relocate.preflight_id===doc.preflight_id ||
        !plan.relocate && !sources.length && !insert && key===id && plan.preflight_id===doc.preflight_id) && !doc.followup_of && !excluded(doc),"mismatch");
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
  target.depends_on=plan.replaceParent ? replacementParent(rows,target,plan,attest) :
    unique([...group.flatMap(t=>t.depends_on).filter(p=>p!==id && !sources.includes(p)),...extraParents]);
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

// Older successful rows stored the attempt only in their signed-off result.
// This check proves another ID owns the prefix; it never grants admission.
function siblingAttempt(other,row){
  if(Object.hasOwn(other,"run"))return other.run===row.run_count;
  const r=other.result,a=r?.acceptance;
  if(row.run_count!==1 || row.exit_code!==0 || other.history?.length || other.attention_reason ||
      r?.workerId!==row.id || r.run!==1 || r.ok!==true || r.error || r.blocked || r.issuance_unknown ||
      a?.run!==1 || a.status!=="passed" || a.passed!==true || a.stale!==false || a.error ||
      !Array.isArray(a.commands) || !a.commands.length || a.checks?.length!==a.commands.length)return false;
  try{
    const result=parse(row.acceptance_results);
    return result.run===1 && result.status==="passed" && result.passed===true &&
      !result.stale && !result.error && equal(result.checks,a.checks) && equal(parse(row.acceptance),a.commands);
  }catch{return false;}
}

export function noWorker(db,id,queue){
  // A landed sibling may own a longer ID with the same prefix. Never
  // discard an ambiguous text match, a live task or an unregistered worker.
  // Old unattached completed environment probes are not coding assignments.
  return db.prepare(`SELECT t.* FROM tasks t WHERE instr(t.title,?)>0
    AND NOT (t.session_id IS NULL AND t.status='completed' AND t.title LIKE 'Preflight: %'
      AND t.landed_head IS NULL AND NOT EXISTS(SELECT 1 FROM run_claims c WHERE c.task_id=t.id))`).all(id).every(row=>{
      if (!queue || row.status!=="completed" || !row.session_id || !row.landed_head) return false;
      const matches=queue.tasks.filter(t=>t.worker_id===row.id);
      if (matches.length!==1) return false;
      const other=matches[0];
      return other.id.startsWith(id+"-") && other.status==="landed" &&
        other.landed_head===row.landed_head && siblingAttempt(other,row) &&
        other.base_commit===row.base_commit && resolve(other.cwd)===resolve(row.project_root) &&
        row.title.startsWith(other.id+": ") && !row.title.slice(other.id.length).includes(id);
    });
}

// Both receipts were stranded between submission and local acknowledgement
// by the same owner exit. Only recover an exact, independently checked claim.
// Leave its reservation and ordinary poll/admission path intact.
const repairBase="ac17caf89bd7faae89f5f1330f5be3ae718b3908";
const repairs=[
  ["APP-PR-034-MEDIA","12a41a912dd745f071348566ff4246177a28f5c507197ae311914682bc37c9a1",
    "codex-fixture-8559abfc7e","9a300d2167e856156ace0ac6530e839929f051e9a4cbd152a728f876eefc752a",
    "48df2e4df3c869ab7a63398248e79ff32e4cb208"],
  ["APP-PR-027-C","f79063727bd41f265ebbe3450bfee872c6da432a68d999b62a9b5ffef3fcb9a4",
    "codex-fixture-b4bbfd94c5","0e4f626c86bff6ccac69f91191c459ba6a7ba05d02910a633834dcc36a4fbc3a",
    "48df2e4df3c869ab7a63398248e79ff32e4cb208"],
  ["APP-PR-027-C","e9b445ac279a9a5a770e28aae4e5c46e9b3ad57c08c4797aba17228d0d064217",
    "codex-fixture-dd8058e475","0e4f626c86bff6ccac69f91191c459ba6a7ba05d02910a633834dcc36a4fbc3a"],
  ["APP-HUB-PRIVACY","ecaeb3ac2e81b98ce4bbc18e72da899c382ead942c88e3eaa58e4a2fbc4d3556",
    "codex-fixture-c75360c6a9","d39b9e928b8977a7663018d534f283adb898c5f4e5b137408da4ba38adaddae5"],
  ["APP-FK-003-EDITOR","d5b604b679eb136d1d9718059df0d13896ab2dbfeb149bee6df1f618e8b8b22d",
    "codex-fixture-d140d2ca8b","55b87447d2557c607a04646b5b6c59ca159e610be996a5a4ace9df901616f4b2"]
];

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

function repairReceipt(auth,queue,task,db,io,record,probeId,approval,base=repairBase){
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
    .all("Preflight: "+brief.title,base);
  const [row]=rows;
  guard(rows.length===1 && row.id===probeId && row.worker==="codex" && row.session_id===null &&
    row.status==="completed" && row.exit_code===0 && !row.landed_head && row.claims===0 &&
    resolve(row.project_root)===resolve(task.cwd) && row.run_count===1 && row.attempt===1 &&
    row.run_id==="run-"+probeId+"-1" && row.run_status==="completed" && row.finished_at,"receipt_sql");
  return bindReceipt(queue,record,probeId,{readAdmissionWorker:args=>io.cli("get_worker",args)});
}

// One specific pre-send exit. The old process and transport were observed
// absent, and every durable reservation through that observation is pinned.
// Never infer non-delivery from a missing tasks row or a timeout alone.
const undelivered="045086168a2838d527c103665c8e888c0c36e363044f6e4155c37f679c0e090b";
function recoverHttp(auth,queue,row,db,io){
  const load=(path,key)=>{
    const bytes=readFileSync(canonical(path));
    guard(digest(bytes)===key,"proof_changed");
    return parse(bytes);
  };
  const root=resolve(auth.file,"../../..");
  const dir=join(root,"superpowers/sample-studio/2026-12-26-evidence");
  const audit=load(join(dir,"owner-011-durable.json"),"61a8bc51c4689778af99f708e3494e08641d197fe595197224797b3d462fc0d4");
  const windows=load(join(dir,"owner-011-windows.json"),"663fbce7943fc61e0aeedb03eb4dc40ef729d900f2d691e9a2b66a9fa16eed59");
  const fault=load(join(auth.file+".wake","owner.fault"),"00310d9c1d9cacc555fe664f6b57297a9ce161a155af2c581cc84407d080a0e0");
  for(const [name,key] of Object.entries(audit.implementation))
    guard(digest(readFileSync(canonical(join(root,"agent-supervisor-mcp/src",name))))===key,"implementation_changed");
  guard(windows.pending.length===0 && windows.orphanNodeCommands.length===0 &&
    fault.fault.id===row.id && equal(audit.original_fault,row.result) &&
    row.admission.preflight_id===audit.preflight && row.admission.approval_sha256===audit.approval &&
    !queue.non_delivery_receipts && !queue.auto_bases?.length,"incident");
  const doc=load(join(auth.file+".approvals",row.id+".json"),audit.approval);
  const brief=load(row.brief,row.admission.brief_sha256);
  const ledger=db.prepare("SELECT task_id,created_at FROM work_items WHERE created_at BETWEEN ? AND ? ORDER BY created_at")
    .all(audit.start,audit.end).map(r=>({...r}));
  const events=db.prepare("SELECT count(*) n FROM task_events WHERE id BETWEEN 575281 AND 575484").get();
  guard(equal(ledger,audit.worker.map(({task_id,created_at})=>({task_id,created_at}))) && events.n===204 &&
    !db.prepare("SELECT 1 FROM tasks WHERE instr(title,?)>0 AND id<>?").get(row.id,audit.preflight) &&
    !db.prepare("SELECT 1 FROM work_items WHERE objective=? AND created_at>=? AND task_id<>?").get(brief.goal.objective,audit.start,audit.preflight) &&
    doc.id===row.id && doc.approved===true && doc.brief_sha256===row.admission.brief_sha256,"delivery_changed");
  const record=probeRecords(queue).find(r=>r.key===row.admission.probe_key);
  guard(record?.state==="passed" && record.probe_id===audit.preflight &&
    pollProbe({readAdmissionWorker:args=>io.cli("get_worker",args)},record)==="passed","probe_changed");
  const {result,finished_at,error,updated_at,...task}=row;
  const next={...task,status:"pending",phase:task.admission.previous.phase};
  guard(!executionEvidence(next) && !excluded(next),"execution");
  return {...queue,tasks:queue.tasks.map(t=>t===row ? next : t),
    non_delivery_receipts:[{prior:row,sha256:undelivered,incident:fault.checksum}]};
}

// These four unissued registrations had already been delivered by the
// separate service session. Never synthesize local worker or landed fields.
// The release builder checks their original Git ancestry; recheck exact
// registration, immutable brief, run and SQL witnesses at queue commit.
const retainedServices=[
  {
    "id": "AS-QUEUE-CROSS",
    "worker": "codex-fixture-75a5c5dda9",
    "run": 5,
    "head": "3279f0b5bfb3101430b09f71715d51af8a10ee17",
    "project": "D:\\example\\_rtest\\sample-run-as-cross",
    "event": 573095,
    "source": "git_land",
    "task_hash": "5e3c3c10319f16a5e9b90275de2ba1f58d4519fcb3fdc16717e2046fa96ed40a",
    "brief_hash": "a5cebd617f6ea807d87bf836efb7367f151087ffe9c464ff4627a8588ce3e030",
    "host": "b424268b4c6fd0936b491779a375b9d3d0fb76eb003dd69b05f3334e59749040",
    "proof": "36353a1ebf590a3bf1c0d52aca8d259382edb49a3b649a2ed9441c27c5fb70cb"
  },
  {
    "id": "AS-QUEUE-OWNER-HANDOFF",
    "worker": "codex-fixture-16e85ec634",
    "run": 4,
    "head": "12273346c82078a27df447f0e761d98d75ffd215",
    "project": "D:\\example\\_rtest\\sample-run-owner-handoff",
    "event": 574993,
    "source": "git_land",
    "task_hash": "69fc384ff454f5864f8cb8955f82c61113644a1916b2d79b0a6c03b124fe412c",
    "brief_hash": "d2a08f4e033b386e5b5e8cc1a09d26d49ac76edcedc3d74855c2458a6e9ef957",
    "host": "8fc01b2c57cdafcb636d4e5a505d33a81f9e485923b9b1d63ffdce321c1cdcc3",
    "proof": "c45a4cec761efb49c5b4b690bf438fd99c1b83558471ea0e38464b01dae34c03"
  },
  {
    "id": "AS-QUEUE-FLOW-OBSERVE",
    "worker": "codex-fixture-f52348c3ff",
    "run": 2,
    "head": "223cea81c7b794c763c76805cef47a2d0f4b8041",
    "project": "D:\\example\\_rtest\\sample-run-flow-observe",
    "event": 573277,
    "source": "git_land",
    "task_hash": "63cec93e2fe4ab78415f158ceee2f1cb41769863791074a2c27670e31379b2a1",
    "brief_hash": "c6143a5f99fbd361c9c58d76cd89aa7d3bf9249026cf0d356306252c2f4f4f3b",
    "host": "a3c03efdc67f9745e712d332c3e7aa2a0154e9624fc543908ec13bfebe44059d",
    "proof": "1ed722f77570af4c9d6203112573ba94b17329cf227df65778e680154f5b8dff"
  },
  {
    "id": "AS-QUEUE-PUBLISH-SNAPSHOT",
    "worker": "codex-fixture-f111698e72",
    "run": 2,
    "head": "aff17a0b1d0a3d1b92b1011220e86d7551436735",
    "project": "D:\\example\\_rtest\\sample-run-publish-snapshot",
    "event": 572267,
    "source": "manual_integration",
    "task_hash": "a79db429b787b459f55422c96cc1f8aff2752fbdee5f4922bf0746239c73861f",
    "brief_hash": "10e2f3a1f7a4c42dc0165ed466553e83162884963db0efcf97fdd72048dac641",
    "host": "b6122ac88a7b7eb84373e0d3b84e392736644f6d9bf62e50c1ea75f482bfbf7d",
    "proof": "8c846747e43a4037619f41e2aadd677202a72790e3850bb59a0543ca8ad7c59a"
  }
];
export function retainService(queue,record,db){
  const {id,worker,run,head,project,event,source}=record;
  const row=queue.tasks.find(t=>t.id===id);
  guard(row?.status==="deferred" && hash(row)===record.task_hash && !executionEvidence(row) &&
    !row.admission && !queue.tasks.some(t=>t.depends_on?.includes(id) || t.worker_id===worker) &&
    ![...queue.auto_reservations??[],...queue.recovery_holds??[],...queue.claims??[],...probeRecords(queue)]
      .some(t=>t.id===id),"service_registration");
  const bytes=readFileSync(canonical(row.brief)),brief=parse(bytes);
  guard(digest(bytes)===record.brief_hash,"service_brief");
  const task=db.prepare(`SELECT t.*,e.payload,e.actor,e.event_type,r.run_status,r.base_sha
    FROM task_events e JOIN tasks t ON t.id=e.task_id JOIN runs r ON r.id=e.run_id AND r.task_id=t.id
    WHERE e.id=? AND e.run_id=? AND t.id=? AND r.attempt=? AND r.finished_at IS NOT NULL
    AND NOT EXISTS(SELECT 1 FROM run_claims c WHERE c.task_id=t.id)`).get(event,"run-"+worker+"-"+run,worker,run);
  guard(task?.actor==="supervisor" && task.event_type==="supervisor.landed" && task.title===brief.title &&
    task.worker==="codex" && task.project_root===project && task.session_id==="sample-queue-service" &&
    task.run_count===run && task.run_status==="completed" && task.status==="completed" &&
    task.exit_code===0 && !task.attention_reason && task.base_sha===task.base_commit &&
    task.landed_head===head && task.landed_branch==="main" &&
    digest(task.payload)===record.proof && digest(task.acceptance_results)===record.host &&
    equal(brief.acceptance.commands,parse(task.acceptance)) &&
    equal(new Set(row.owned_paths.map(p=>resolve(project,p))),new Set(parse(task.owned_paths))),"service_worker");
  const host=parse(task.acceptance_results),land=parse(task.payload);
  guard(host.run===run && host.passed===true && host.status==="passed" &&
    host.checks.length===brief.acceptance.commands.length && host.checks.every(c=>c.exit_code===0) &&
    land.source===source && land.target===project && land.head===head && land.landed_at===task.landed_at,"service_result");
  return {...queue,tasks:queue.tasks.map(t=>t!==row ? t : {...t,status:"excluded",no_dispatch:true,
    phase:"Выполнено в sample-queue-service: "+head.slice(0,9),
    service_receipt:{session:"sample-queue-service",worker,run,head,project,event,source,proof:record.proof}})};
}

// Before WAKE existed, revoke() wrote only the stale receipt in the queue.
// Such receipts can never prove a WAKE renewal. Only the reviewed snapshots
// below may start a new review, with no inherited decision or authority.
const legacyRevocations=[
  ["APP-UX-DANGER","8035adc8dd0bbe90de0e8a985e1fd56e808a2409e036d1a0100cc3cc12de60c9",
    "68f312df85ae515be60694457d538b8e327af0a5207ee7a288b10280c86b794e"],
  ["APP-DEP-MP3-CHECK","dd12ee9b686050e18a905170868ea06eb76b09df0b50b1e6deadeccf8194d278",
    "a0d0c74f6276a321368031cfbfa484b5daba379d074551fb89874fada6af2a7d"],
  ["APP-DEP-MINISIGN-VERIFY","0a52d61aa7dd3fdc948e88c69bda2c1333aa6f657f92d3eb6578a24194edb5f8",
    "831603cf897f689c3d045bfbcee9c88046f3aa8b73675b0aaa0ec1cfd587f914"],
  ["APP-DEP-WASM","9a2cc5c95c617e74c0e2c355533887292234e26608af74a9554b74e4580768e6",
    "56e0f5ee9200b99e7db326827684456be76d7aff98ab3dfa20f3d8d0024b074e"],
  ["APP-FK-053-CORE","d509f741f18a819ea9c937fd422a77b1396a2723d7df60b710c1d0b0dc64bbfb",
    "6477a52c0895e1125b1bceb4eb93590e6560b7b0f76ba410643d19e703abfd62"]
];

export function archiveRevocations(file,queue,db,[id,stamp,brief]) {
  const rows=queue.tasks.filter(row=>row.id.toLowerCase()===id.toLowerCase());
  const [row]=rows, prior=queue.revoked_registrations??[];
  guard(rows.length===1 && row.id===id && hash(row)===stamp && row.status==="deferred" &&
    !prior.some(x=>x.row.id===id) && !executionEvidence(row) && !excluded(row) &&
    !row.admission && !row.run && !row.preflight_id && !row.manual_check &&
    row.admission_error==="admission_stale_head" && Array.isArray(row.admission_history) &&
    row.admission_history.length>0,"legacy_registration");
  const {admission_history:history,admission_error,...registration}=row;
  const ids=history.map(item=>item.preflight_id);
  const reserved=[...probeRecords(queue),...queue.auto_reservations??[],...queue.claims??[],...queue.recovery_holds??[]];
  guard(new Set(ids).size===ids.length && !reserved.some(x=>x.id===id || ids.includes(x.probe_id)) &&
    !queue.tasks.some(t=>t!==row && (ids.includes(t.preflight_id) || ids.includes(t.admission?.preflight_id) ||
      t.admission_history?.some(h=>ids.includes(h.preflight_id)))),"legacy_busy");
  const bytes=readFileSync(canonical(row.brief)),doc=parse(bytes);
  guard(digest(bytes)===brief && doc.title.startsWith(id+": ") && doc.cwd===row.cwd &&
    doc.runner===row.runner && doc.model===row.model && equal(doc.owned_paths,row.owned_paths) &&
    !excluded(doc) && !doc.followup_of,"legacy_brief");
  const qa=canonical(file+".qa",true),approvals=canonical(file+".approvals",true);
  const prefix=hash([file,id.toLowerCase()])+".";
  guard(!readdirSync(approvals).some(name=>name.toLowerCase()===id.toLowerCase()+".json" ||
    name.toLowerCase().startsWith(id.toLowerCase()+"-qa")) &&
    !readdirSync(qa).some(name=>name.startsWith(prefix) || history.some(h=>name.startsWith(h.approval_sha256+"."))),
    "legacy_journal");
  const runs=db.prepare(`SELECT t.id,t.title,t.project_root,t.base_commit,t.status,t.session_id,t.exit_code,
    t.worker,t.landed_head,t.run_count,t.guard_policy,r.id run_id,r.attempt,r.run_status,r.base_sha,r.finished_at,
    EXISTS(SELECT 1 FROM run_claims c WHERE c.task_id=t.id) claimed
    FROM tasks t LEFT JOIN runs r ON t.id=r.task_id WHERE instr(lower(t.title),lower(?))>0`).all(id);
  guard(runs.length && runs.every(r=>r.title==="Preflight: "+doc.title && r.worker===row.runner &&
    resolve(r.project_root)===resolve(row.cwd) && r.session_id===null && !r.landed_head && r.exit_code===0 &&
    !r.claimed && r.status==="completed" && r.run_count===1 && r.attempt===1 && r.run_id==="run-"+r.id+"-1" &&
    r.run_status==="completed" && r.finished_at && r.base_sha===r.base_commit &&
    parse(r.guard_policy).preflight?.contract?.base_commit===r.base_commit),"legacy_worker");
  guard(!db.prepare(`SELECT 1 FROM tasks WHERE guard_policy LIKE '%preflight_id%' AND
    json_extract(guard_policy,'$.preflight_id') IN (SELECT value FROM json_each(?)) LIMIT 1`)
    .get(JSON.stringify(runs.map(r=>r.id))),"legacy_consumed");
  for(const item of history) {
    const run=runs.find(r=>r.id===item.preflight_id);
    guard(run && !item.probe_key && item.reason===admission_error && item.previous.status==="deferred" &&
      run.base_commit===item.base_ref && run.finished_at<=item.admitted_at &&
      item.admitted_at<=item.revoked_at,"legacy_receipt");
  }
  // Same atomic owner commit as registration. The full row stays available
  // for audit; a deferred row must still pass graph, QA and preflight.
  return {...queue,tasks:queue.tasks.map(t=>t===row?registration:t),
    revoked_registrations:[...prior,{row,stamp,brief}]};
}

// The 2026-12-27 01:00:18 CLI rejected these exact input bytes during
// strict schema validation, before entering the create handler. Missing SQL
// records alone are never a reason to retry. Keep the original .sent intact.
const rejectedId="APP-IDEA-09-UI";
const rejectedRow="fcb3dbaccad0bbfb03090951869a83cf4daf3d1bb28e47d5f7eb2ed6912d553a";
const rejectedReceipt="95e64b7a5ed7f15b99bd55387bc25e190b41036178a3d64a74d4640b7762c377";
const rejectedSent="f5475b1ac45e18766229329085f12aa38498b83654b86b50b801a84fec4a5bdd";
const rejectedWitness="4930726c079123716da1afb757d16854deefa55542dbae94477c1d946a35f75a.0";
// The former CLI rejected this exact 11-command list in input validation,
// before calling createCodexWorker. A missing worker alone is NOT a proof.
const archiveRow="a5eb87af8458576b26980621e68a0ac236a2beb726e80cc071004b3f4adbf7db";
const archiveIncident="02bbb89e79a74c12e6ec85090839cdf5836e13ed8ab4c682be87f5ef6118f989";
const archiveStamp="04fbe4d52329c35cbf5abba43843ca00522704e2d67f1b60582f7f7bf8c019e0.0";
const archiveSent="4b25d2e7c8817f4335c02448dfae75e38323452be79446214183a5a23dfb8961";
const archiveProof={id:"APP-DEP-ARCHIVE",sha256:archiveRow,incident:archiveIncident};
const archiveAdmission="1645eb4f03a686cbeaf53e6de7e4b2bd3d0d233930b24c46117da7198f724fba";
const archiveStale="951635f3c2f373c1c43c1ac9ebe635fe54af658b6e2ff7fecc1d247778561fe3";
const archiveWitnesses=[[".admitted","89a6831456810fe03c9b1fda0f018237e17d45e0a58a5d6ae9df1a2178b76808"],[".sent",archiveSent]];

// A landing can win the race against the first legitimate retry. Retain
// both original witnesses, but never let them authorize the new checkout.
// Resume a partial rename only if every byte still matches the old record.
export function retireUnsentRetry(auth,queue,db,io,owner){
  const id=archiveProof.id,row=queue.tasks.find(t=>t.id===id);
  if(!row?.admission_history || hash(row)!==archiveStale)return;
  const {admission_error,admission_history,...registration}=row;
  const {reason,revoked_at,...receipt}=admission_history[0];
  const path=join(auth.file+".qa",archiveStamp);
  const files=archiveWitnesses;
  const brief=readFileSync(canonical(row.brief));
  const check=()=>{
    guard(auth.versionHash===version && hash(receipt)===archiveAdmission &&
      digest(brief)===receipt.brief_sha256 && readFileSync(canonical(row.brief)).equals(brief) &&
      row.status==="deferred" && reason===admission_error && reason==="admission_stale_head" &&
      equal(queue.non_delivery_receipts?.filter(r=>r.id===id),[archiveProof]) &&
      !queue.revoked_registrations?.some(item=>item.row.id===id) && !queue.auto_bases?.length &&
      ![...queue.claims??[],...queue.recovery_holds??[],...queue.auto_reservations??[]].some(r=>!r.id||r.id===id) &&
      !present(path+".sent.schema-retry") && !present(path+".revoked") && !present(path+".approved") &&
      !executionEvidence(row) && !excluded(row),"retry_retirement");
    const approval=readFileSync(canonical(join(auth.file+".approvals",id+".json")));
    guard(digest(approval)===receipt.approval_sha256 && parse(approval).refresh?.allow_descendant===true &&
      binding(auth,row,facts(auth,[],io).sessions),"retry_approval");
    for(const [suffix,sha] of files){
      const old=path+suffix, dst=old+"."+archiveStale;
      guard(present(old)!==present(dst) && digest(readFileSync(canonical(present(old)?old:dst)))===sha,"retry_witness");
    }
    verifyUnissued(db,queue,id,parse(brief).goal.objective,receipt.preflight_id);
  };
  check();
  const updated={...queue,tasks:queue.tasks.map(t=>t!==row?t:{...registration,read_paths:receipt.previous.registered_reads}),
    revoked_registrations:[...(queue.revoked_registrations??[]),{row,stamp:archiveStale,brief:receipt.brief_sha256}]};
  if(owner)withQueueCommitCheck(auth.file,()=>{
    owner.check();
    check();
    for(const [suffix] of files)if(present(path+suffix))renameSync(path+suffix,path+suffix+"."+archiveStale);
    check();
  },()=>saveQueue(auth.file,updated,owner));
  return updated;
}

export function verifyUnissued(db,queue,id,objective,probe){
  guard(noWorker(db,id,queue) &&
    !db.prepare("SELECT 1 FROM tasks WHERE goal_objective=? OR json_extract(guard_policy,'$.preflight_source_id')=?").get(objective,probe) &&
    !db.prepare("SELECT 1 FROM work_items WHERE objective=?").get(objective) &&
    !db.prepare("SELECT 1 FROM run_claims WHERE task_id=?").get(probe),"undelivered_worker");
}

function recoverArchive(auth,queue,row,db,io){
  const id=row.id,path=join(auth.file+".qa",archiveStamp);
  const fault=readFileSync(canonical(join(auth.file+".wake","owner.fault")));
  const holds=queue.recovery_holds??[];
  guard(hash(row)===archiveRow && id===archiveProof.id &&
    digest(fault)==="fb69147e3ea57c054a96077677808428058703716eb76e429cae1f80cca98da3" &&
    parse(fault).checksum===archiveIncident && digest(readFileSync(canonical(path+".sent")))===archiveSent &&
    digest(readFileSync(canonical(path+".admitted")))==="89a6831456810fe03c9b1fda0f018237e17d45e0a58a5d6ae9df1a2178b76808" &&
    !present(path+".revoked") && !present(path+".sent.schema-retry") && !queue.auto_bases?.length &&
    equal(holds.filter(h=>h.id===id),[{id,reason:"issuance_unknown"}]) &&
    !queue.non_delivery_receipts?.some(r=>r.id===id) &&
    ![...queue.auto_reservations??[],...queue.claims??[]].some(r=>r.id===id),"archive_incident");
  const {plan}=unknownCreatePlan(auth.file,queue,row,{admissionGit:io.git??git,readAdmissionWorker:args=>io.cli("get_worker",args)});
  guard(plan.acceptance.commands.length===11,"archive_commands");
  verifyUnissued(db,queue,id,plan.goal.objective,row.admission.preflight_id);
  const {result,finished_at,error,updated_at,...task}=row;
  const next={...task,status:"pending",phase:task.admission.previous.phase};
  guard(!executionEvidence(next) && !excluded(next),"archive_execution");
  return {...queue,tasks:queue.tasks.map(t=>t===row?next:t),recovery_holds:holds.filter(h=>h.id!==id),
    non_delivery_receipts:[...(queue.non_delivery_receipts??[]),archiveProof]};
}

// A fresh registration starts again at witness zero. The first call is
// pre-admission, so the receipt does not yet exist. Do not reuse the old
// receipt, preflight or retry marker when sending the newly admitted one.
export function retiredDispatchPath(task,path,previous,stamp,witnesses){
  guard(!present(path+".sent.schema-retry") &&
    witnesses.every(([suffix,sha])=>digest(readFileSync(canonical(path+suffix+"."+stamp)))===sha) &&
    (task.admission ? task.admission.preflight_id && task.admission.preflight_id!==previous.preflight_id :
      task.status==="deferred"),"archive_retry");
  return path+".sent";
}

export function replayDispatchPath(queue,task,path){
  const sent=path+".sent";
  if(task.id===archiveProof.id && !task.admission_history && queue.non_delivery_receipts?.some(r=>r.sha256===archiveRow)){
    const retired=queue.revoked_registrations?.find(item=>item.stamp===archiveStale);
    if(retired && hash(retired.row)===archiveStale && path.endsWith(sep+archiveStamp) &&
      equal(queue.non_delivery_receipts.filter(r=>r.sha256===archiveRow),[archiveProof]))
      return retiredDispatchPath(task,path,retired.row.admission_history[0],archiveStale,archiveWitnesses);
    guard(equal(queue.non_delivery_receipts.filter(r=>r.sha256===archiveRow),[archiveProof]) &&
      hash(task.admission??null)===archiveAdmission &&
      path.endsWith(sep+archiveStamp) && digest(readFileSync(canonical(sent)))===archiveSent,"archive_retry");
    return sent+".schema-retry";
  }
  if(task.id!==rejectedId || task.admission_history!==undefined || !task.admission) return sent;
  const proof=queue.non_delivery_receipts?.find(r=>r.sha256===rejectedRow);
  if(!proof) return sent;
  const archived=hash(proof)==="6fb00bfa30310e80d4ef2eaa3ed92aab2d5b27b34df5fe2cddf8eed8dc45ef36" &&
    hash(task.admission)==="25187669ea74d045801c1dc7a2dfc8ea78bf67999f794b57f1693b39457b2bd8";
  guard((archived || hash(proof)===rejectedReceipt && equal(proof.prior.admission,task.admission)) &&
    path.endsWith(sep+rejectedWitness) && digest(readFileSync(canonical(sent)))===rejectedSent,"schema_retry");
  return sent+".schema-retry";
}

export function verifyNoSchemaWorker(db,id,objective,probe){
  guard(!db.prepare("SELECT 1 FROM tasks WHERE (instr(title,?)>0 OR goal_objective=?) AND id<>?").get(id,objective,probe) &&
    !db.prepare("SELECT 1 FROM work_items WHERE objective=? AND task_id<>?").get(objective,probe) &&
    !db.prepare("SELECT 1 FROM run_claims WHERE task_id=?").get(probe),"schema_worker");
}

function recoverSchemaRejection(auth,queue,row,db,io){
  const load=(path,key)=>{
    const bytes=readFileSync(canonical(path));
    guard(digest(bytes)===key,"schema_changed");
    return parse(bytes);
  };
  const id=row.id, a=row.admission;
  const path=join(auth.file+".qa",rejectedWitness);
  const sent=load(path+".sent",rejectedSent);
  const admitted=load(path+".admitted","911938afac31c0b1d96b7056235c498fcde680afe2f7a66dbfe5f0e8ce1d5445");
  const fault=load(join(auth.file+".wake","owner.fault"),"4fd4f395dd9c17dfdc54fde9c9b88894b1aec2151a4db07b19286c85049a3871");
  const brief=load(row.brief,a.brief_sha256);
  const doc=load(join(auth.file+".approvals",id+".json"),a.approval_sha256);
  const review=parse(readFileSync(canonical(join(auth.file+".qa",a.approval_sha256+".decision"))));
  const input={...brief,preflight_id:a.preflight_id,workspace:{...brief.workspace,base_ref:a.base_ref}};
  const {review_effort,review_model,...worker}=input;
  guard(hash(row)===rejectedRow && fault.fault.id===id && sent.id===id && sent.approval===a.approval_sha256 &&
    equal(admitted.receipt,a) && admitted.versionHash===auth.versionHash && doc.approved===true &&
    doc.qa_key===review.key && admitted.event.key===review.key && !present(path+".revoked") &&
    !present(path+".sent.schema-retry") && !queue.auto_bases?.length &&
    equal(queue.recovery_holds,[{id,reason:"issuance_unknown"}]) &&
    queue.tasks.filter(t=>t.id===id).length===1 && !queue.non_delivery_receipts?.some(r=>r.prior?.id===id) &&
    review_effort===row.review_effort && review_model===row.review_model &&
    hash(input)==="7b4b48c0baceb5cc27b6dd675475383ecb5115092676cce2f5dac0301aea065a" &&
    hash(worker)==="abaf1fd7e8c0446f083790ed0cb73aa62ace004fa3f5e80007fc5dfecf70822e","schema_incident");
  verifyNoSchemaWorker(db,id,brief.goal.objective,a.preflight_id);
  const records=probeRecords(queue).filter(r=>r.id===id);
  guard(records.length===1 && hash(records[0])==="cf5c2a10a0a296a9264fd04138f7301388a4c0b2666d619938cf9548b41fd4a7" &&
    records[0].probe_id===a.preflight_id && records[0].state==="passed" &&
    pollProbe({readAdmissionWorker:args=>io.cli("get_worker",args)},records[0])==="passed","schema_probe");
  const receipt={prior:row,sha256:rejectedRow,incident:fault.checksum,rejection:"unrecognized_keys:review_effort,review_model"};
  const {result,finished_at,error,updated_at,...task}=row;
  const next={...task,status:"pending",phase:a.previous.phase};
  guard(hash(receipt)===rejectedReceipt && !executionEvidence(next) && !excluded(next),"schema_execution");
  return {...queue,tasks:queue.tasks.map(t=>t===row?next:t),recovery_holds:[],
    non_delivery_receipts:[...(queue.non_delivery_receipts??[]),receipt]};
}

export function archiveSchemaReceipt(file,queue,write=false){
  const view=schemaArchiveView(queue);
  if(view===queue)return queue;
  const receipt=queue.non_delivery_receipts[1];
  const path=join(file+".qa",rejectedReceipt+".non-delivery");
  guard(hash(receipt)===rejectedReceipt && hash(receipt.prior)===rejectedRow,"schema_archive");
  if(write && !present(path))
    writeFileSync(path,JSON.stringify(receipt),{flag:"wx",flush:true,mode:0o600});
  guard(digest(readFileSync(canonical(path)))===rejectedReceipt,"schema_archive");
  return view;
}

export function registrationPreview(auth,queue,db,io={}){
  const changes=[],held=[];
  if(auth.versionHash!==version) return {queue,changes,held};
  const sessions=facts(auth,[],io).sessions;
  const archived=archiveSchemaReceipt(auth.file,queue);
  if(archived!==queue){
    queue=archived;
    changes.push("archive_schema:"+rejectedId);
  }
  for(const pin of legacyRevocations){
    const [id]=pin;
    const row=queue.tasks.find(task=>task.id===id);
    if(!row?.admission_history || queue.revoked_registrations?.some(x=>x.row.id===id))continue;
    try {
      guard(binding(auth,row,sessions),"legacy_session");
      queue=archiveRevocations(auth.file,queue,db,pin);
      changes.push("legacy_review:"+id);
    }catch(error){held.push({id,reason:error.message});}
  }
  const record89=queue.deferred_probes?.find(r=>r.id==="APP-89-CUSTOM"&&r.state==="claimed");
  if(record89 && !queue.before_send_receipt && hash(record89)==="505ac5d331793e5dafb50e178264d97c545b7c91d33f1e7502f39d4af99dd803"){
    try {
      const fault=readFileSync(canonical(join(auth.file+".wake","owner.fault")));
      const id=record89.id,task=queue.tasks.find(t=>t.id===id);
      const lease=queue.auto_reservations.filter(r=>r.id===id);
      guard(digest(fault)==="7b1689f7ccf5d195221203e41e6e9303ae49f8c5f94d121abce9f6533d47581c" &&
        parse(fault).fault.phase==="probe_claim" && parse(fault).fault.commit==="before_send" &&
        parse(fault).fault.id===id && binding(auth,task,sessions) && !executionEvidence(task) &&
        hash(task)==="8e2cb3e4ccef95cb9e6d591dc936b5405e438d5131f8e82c434990cc3fd84948" &&
        lease.length===1 && hash(lease[0])==="d49a7a3bc06a5d5f1af278b15dc27de3623cfee984ece9f84992555559e78484" &&
        !db.prepare("SELECT 1 FROM tasks WHERE instr(title,?)>0 AND (session_id IS NOT NULL OR created_at>=?)").get(id,"2026-12-26T09:56:00.000Z"),
        "before_send_unverified");
      // 6e82 sets commit=possible before calling the probe transport. Keep
      // this exact pre-send incident, release only its own unissued lease.
      queue={...queue,before_send_receipt:{fault:digest(fault),entry:record89,lease:lease[0]},
        deferred_probes:queue.deferred_probes.filter(r=>r!==record89),
        auto_reservations:queue.auto_reservations.filter(r=>r!==lease[0])};
      changes.push("before_send:"+id);
    } catch(e){held.push({id:record89.id,reason:e.message});}
  }
  for(const record of retainedServices){
    const {id}=record;
    const task=queue.tasks.find(t=>t.id===id);
    if(!task || task.status==="excluded" && task.service_receipt?.proof===record.proof)continue;
    try {
      guard(!present(join(auth.file+".approvals",id+".json")),"service_reserved");
      queue=retainService(queue,record,db);
      changes.push("service:"+id);
    }catch(error){held.push({id,reason:error.message});}
  }
  for(const plan of plans){
    if(queue.tasks.some(t=>t.id===plan.id && t.registration_digest===hash(plan)) &&
       plan.sources.every(id=>queue.tasks.some(t=>t.id===id && t.merged_into===plan.id && excluded(t)))) continue;
    try {
      queue=aggregate(queue,plan,row=>{
        guard(binding(auth,row,sessions) && noWorker(db,row.id,queue) &&
          !present(join(auth.file+".approvals",row.id+".json")),"reserved");
        const bytes=readFileSync(canonical(row.brief));
        if(plan.relocate || plan.insert && ["APP-AMPH-FP8-CUDA","APP-ACPP-NINJA"].includes(plan.id)) {
          const scope=exactReview(auth,row);
          guard(scope && scope.brief===digest(bytes) && scope.preflight_id===parse(bytes).preflight_id &&
            scope.preflight_id===(plan.relocate??plan).preflight_id && scope.preflight_id,"relocation_proof");
        }
        return bytes;
      });
      changes.push(plan.id);
    } catch(error) { held.push({id:plan.id,reason:error.message}); }
  }
  for (const [id,claim,probe,approval,base] of repairs) {
    const record=queue.deferred_probes?.find(r=>r.id===id && r.state==="claimed");
    if (!record || hash(record)!==claim) continue;
    try {
      const task=queue.tasks.find(t=>t.id===id);
      guard(binding(auth,task,sessions),"receipt_session");
      queue=repairReceipt(auth,queue,task,db,io,record,probe,approval,base);
      changes.push("receipt:"+id);
    } catch(error) { held.push({id,reason:error.message}); }
  }
  const archive=queue.tasks.find(t=>t.id===archiveProof.id);
  if(archive && hash(archive)===archiveRow){
    try {
      guard(binding(auth,archive,sessions),"receipt_session");
      queue=recoverArchive(auth,queue,archive,db,io);
      changes.push("non_delivery:"+archive.id);
    }catch(error){held.push({id:archive.id,reason:error.message});}
  }
  const rejected=queue.tasks.find(t=>t.id===rejectedId);
  if(rejected && hash(rejected)===rejectedRow){
    try {
      guard(binding(auth,rejected,sessions),"receipt_session");
      queue=recoverSchemaRejection(auth,queue,rejected,db,io);
      changes.push("schema_rejected:"+rejectedId);
    } catch(error) { held.push({id:rejectedId,reason:error.message}); }
  }
  const row=queue.tasks.find(t=>t.id==="APP-PR-011-HTTP");
  if(row && hash(row)===undelivered){
    try {
      guard(binding(auth,row,sessions),"receipt_session");
      queue=recoverHttp(auth,queue,row,db,io);
      changes.push("non_delivery:"+row.id);
    } catch(error) { held.push({id:row.id,reason:error.message}); }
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

export function registerOnAcquire(auth,owner,io={},check){
  if(auth.versionHash!==version) return;
  owner.check();
  archiveSchemaReceipt(auth.file,parse(owner.contents),true);
  const db=new DatabaseSync(new URL("./data/supervisor.sqlite",import.meta.url),{readOnly:true,timeout:5000});
  try {
    const inspect=()=>registrationPreview(permission(auth.file),parse(owner.contents),db,io);
    commitRegistration(auth.file,owner,inspect);
    const current=parse(owner.contents);
    const archive=current.tasks.find(t=>t.id===archiveProof.id);
    if(archive?.admission_history && hash(archive)===archiveStale && !current.auto_bases?.length){
      try { retireUnsentRetry(auth,current,db,io,owner); }
      catch(error){
        if(owner.faults?.primary)throw error;
        console.error(JSON.stringify({registration_held:[{id:archive.id,reason:error.message}]}));
      }
    }
    if(check){
      const results=requalify(auth,parse(owner.contents),db,io,check,owner);
      if(results.length)console.error(JSON.stringify({requalified:results}));
    }
  } finally { db.close(); }
}


// A frozen, independently reviewed requalification on 48df. No implicit
// signature, no replay of refused work, no use of a stale admission for code.
const reviews=[
  [
    "APP-PR-011-HTTP",
    "QA702EEB7E",
    "967b0f3874a863551a0e0b15e272dc2ce753f5eccbd3d9b1d5ce250b20b6d4ce",
    "c73bb8865782d02ed8d41ec1a2e6c464c21180012133e7e2e7883aca7047dd8d",
    "e104a0f431b7c66c8c035c3f2c7c7cc2224db15eb98ddd6083b20be9c8a88a5f"
  ],
  [
    "APP-PR-034-MEDIA",
    "QA0D62149F",
    "e8ae2856a5dc8e41a67cce27add8283ea64f612d1ed88c11b4e3619487f42c28",
    "9a300d2167e856156ace0ac6530e839929f051e9a4cbd152a728f876eefc752a",
    "6e1e31aadfefabc0393533350a66b3a0941a5ac5058689c16aa51b57d042d3a4"
  ],
  [
    "APP-FK-003-EDITOR",
    "QAACE3C4C1",
    "0487cc5be5c5de7eabb765c102c16466b56db5a6497dea716efa373b4aad84b4",
    "55b87447d2557c607a04646b5b6c59ca159e610be996a5a4ace9df901616f4b2",
    "8d6bce2917cb440489e5ca611a83c7e88810dfb536a86f8541da08566f21c32a"
  ],
  [
    "APP-90-TOOLS",
    "QA478A95FC",
    "273b8ec6c3677e43dd1bc1038cbc6836ecf306e6dcb9e44bfb5f5b951d365a2c",
    "dd6824535c4c384828aefd3a45204e5fd95f4b06f8d0240ba8e0957fbc9e5df6",
    "31eb13e881e6e8f4fe1a6793227888a7c77c8ae4c91f3608bdbe9f1867e30875"
  ],
  [
    "APP-FK-064",
    "QA7D388BFE",
    "8944a87b51fbfe48c07c9d7092b1b473a5c472e3dc58ee9f1c8382762c544ff8",
    "a7bafbb1ce63a1993ec3adbc9684e7b986a0a465749c3dcb046d71d62ddfde0a",
    "b9a4018103927b606da3a8e138201d2e0b7a389d8a83a0b679b6e3ee7e98baae"
  ]
];
export function requalify(auth,queue,db,io,check,owner) {
  const results=[];
  if(auth.versionHash!==version)return results;
  for(const [id,stage,sha,old,stamp] of reviews) {
    const task=queue.tasks.find(t=>t.id===id);
    const src=join(auth.file+".approvals",id+"-"+stage+".tmp");
    const dst=join(auth.file+".approvals",id+".json");
    const qa=join(auth.file+".qa",sha);
    const witness=join(auth.file+".qa",hash([auth.file,id.toLowerCase()])+".0");
    const media=id==="APP-PR-034-MEDIA";
    if(!present(src))continue;
    let writing=false;
    try {
      const bytes=readFileSync(canonical(src)),prior=readFileSync(canonical(dst));
      const doc=parse(bytes);
      guard(hash(task)===stamp && digest(prior)===old && digest(bytes)===sha &&
        doc.id===id && doc.approved===true && equal(doc,{...parse(prior),qa_key:doc.qa_key}) &&
        stage==="QA"+doc.qa_key.slice(0,8).toUpperCase() && !executionEvidence(task) && !excluded(task),"rekey");
      const next={...task,status:"deferred"};
      const record=task.admission??task.admission_history?.[0];
      const rows=probeRecords(queue).filter(r=>r.id===id);
      guard(![...queue.auto_reservations??[],...queue.recovery_holds??[],...queue.claims??[]].some(r=>r.id===id) &&
        !queue.auto_bases?.length && rows.every(r=>r.state==="passed" &&
         pollProbe({readAdmissionWorker:args=>io.cli("get_worker",args)},r)==="passed"),"busy");
      if(record)guard(record.approval_sha256===old && rows.some(r=>r.key===record.probe_key &&
        r.probe_id===record.preflight_id),"probe");
      if(task.admission) {
        guard(id==="APP-PR-011-HTTP" && queue.non_delivery_receipts?.some(r=>r.id===id &&
          r.sha256===undelivered && r.incident==="f758da1f0416578326a3a75c2a3833781b58b6db782c0ccf3865ac5ed84f12b8"),"incident");
        next.read_paths=record.previous.registered_reads;
        delete next.admission;
      }
      let evidence;
      if(media) {
        evidence=readFileSync(canonical(witness+".admitted"));
        const proof=parse(evidence),{reason,revoked_at,...receipt}=record;
        guard(reason==="cross_changed" && proof.id===id && proof.versionHash===version &&
          equal(proof.receipt,receipt) && equal(proof.probe,rows.find(r=>r.key===record.probe_key)),"witness");
        delete next.admission_history;
        delete next.admission_error;
      }
      const updated={...queue,tasks:queue.tasks.map(t=>t===task?next:t)};
      const confirm=check(updated,next,bytes);
      function fence(){
        owner?.check();
        guard(noWorker(db,id) && !present(witness+".sent") && !present(witness+".revoked") &&
          (media ? readFileSync(canonical(witness+".admitted")).equals(evidence) : !present(witness+".admitted")) &&
          readFileSync(canonical(src)).equals(bytes) && readFileSync(canonical(dst)).equals(prior),"changed");
        confirm();
      }
      fence();
      if(owner) {
        writing=true;
        withQueueCommitCheck(auth.file,()=>{
          fence();
          // Preserve exact original evidence under the replacement digest.
          const archive=(suffix,body)=>{
            const path=qa+suffix;
            if(!present(path))writeFileSync(path,body,{flag:"wx",flush:true});
            guard(readFileSync(canonical(path)).equals(Buffer.from(body)),"archive");
          };
          archive(".previous",prior);
          archive(".registration",JSON.stringify(task));
          archive(".decision",JSON.stringify({key:doc.qa_key}));
          if(media){
            guard(!present(qa+".previous-admitted"),"archive");
            renameSync(witness+".admitted",qa+".previous-admitted");
          }
          renameSync(src,dst);
          guard(readFileSync(canonical(dst)).equals(bytes),"publication");
        },()=>saveQueue(auth.file,updated,owner));
      }
      queue=updated;
      results.push({id,sha});
    } catch(e) {
      if(writing)throw e;
      results.push({id,held:e.message});
    }
  }
  return results;
}

// A request identifies an independently reviewed registration manifest,
// never an approval, command or new project grant. Re-read the immutable
// manifest at the same CAS boundary as the task, brief and SQL witnesses.
function sourcePlans(auth,name,sha) {
  guard(auth.versionHash===version && /^20\d{2}-\d\d-\d\d-spec-registration-[a-zA-Z0-9_-]+\.json$/.test(name) &&
    /^[a-f0-9]{64}$/.test(sha),"request");
  const dir=canonical(resolve(auth.file,"../../..","superpowers","sample-studio"),true);
  const bytes=readFileSync(canonical(join(dir,name)));
  guard(digest(bytes)===sha,"digest");
  const rows=parse(bytes);
  guard(Array.isArray(rows) && rows.length && new Set(rows.map(r=>r.id)).size===rows.length,"batch");
  return rows;
}

export function requestRegistration(auth,args) {
  const [name,sha]=args;
  guard(args.length===2,"request");
  const rows=sourcePlans(auth,name,sha);
  const dir=privateDir(auth.file+".registrations");
  const request={version,name,sha},key=hash(request),base=join(dir,key);
  return queueGate(auth.file,()=>{
    guard(permission(auth.file).versionHash===version,"permission");
    if(present(base+".result"))return parse(readFileSync(canonical(base+".result")));
    if(!present(base+".ready")){
      const tmp=base+"."+randomUUID()+".tmp";
      writeFileSync(tmp,JSON.stringify(request),{flag:"wx",flush:true});
      renameSync(tmp,base+".ready");
    }
    guard(equal(parse(readFileSync(canonical(base+".ready"))),request),"changed");
    return {ok:true,pending:true,key,ids:rows.map(r=>r.id)};
  });
}

export function hotPreview(queue,plans,load,validate=()=>{},attest){
  let next=queue;
  const applied=[];
  for(const plan of plans){
    const {id,sources,inputs,insert}=plan;
    guard(validId(id) && id.startsWith("APP-") && Array.isArray(sources) &&
      new Set([id,...sources]).size===sources.length+1 &&
      [id,...sources].every(k=>Object.hasOwn(inputs,k)) &&
      Object.keys(inputs).every(k=>validId(k) && k.startsWith("APP-")) &&
      Object.keys(plan).every(k=>["id","sources","inputs","size","extraReads","extraWrites","extraParents",
        "insert","preflight_id","replaceParent"].includes(k)),"plan");
    if(insert)guard(!["APP-AMPH-FP8-CUDA","APP-ACPP-NINJA"].includes(id),"plan");
    if(insert)guard(Object.keys(insert).every(k=>["id","brief","cwd","owned_paths","read_paths","depends_on",
      "runner","model","phase","status","resources"].includes(k)) && insert.status==="deferred" &&
      (!Object.hasOwn(insert,"resources") || Array.isArray(insert.resources) &&
        new Set(insert.resources).size===insert.resources.length &&
        insert.resources.every(key=>typeof key==="string" && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(key))) &&
      rollingRunner(insert.runner) && queue.provider_limits?.[routePool(insert,queue.provider_limits??{})]>0 &&
      typeof insert.model==="string" && !!insert.model.trim(),"insert");
    const stamp=hash(plan),target=next.tasks.find(t=>t.id===id);
    if(target?.registration_digest!==stamp){
      next=aggregate(next,plan,row=>{
        guard(!row.admission_history && !row.merged_into && !row.followup_of && !row.manual_check &&
          !row.control_landing && !row.pre_registration && (!row.merged_from?.length || !sources.length || (id!==row.id && !sources.includes(row.id))),"history");
        return load(row);
      },attest);
      // The brief already carries the new footprint. Comparing it with the
      // old target drops every legitimate scope expansion. Validate the
      // projected target and all retargeted children, never the retired IDs.
      for(const row of next.tasks)
        if(Object.hasOwn(inputs,row.id) && !sources.includes(row.id))validate(row);
    }
    guard(sources.every(key=>next.tasks.some(t=>t.id===key && t.merged_into===id && excluded(t))),"source");
    applied.push({id,stamp});
  }
  return {next,applied};
}

// Save the new graph first. Only splice changed deferred rows back into the
// scheduler: observers and in-flight receipt callbacks hold object references.
export function commitHot(auth,owner,queue,inspect){
  owner.check();
  const {next,applied}=inspect();
  if(next===queue)return applied;
  const before=structuredClone(queue);
  const changed=next.tasks.flatMap((row,i)=>equal(row,before.tasks[i])?[]:[[i,row]]);
  // A failed validation inside the gate is a proven pre-rename refusal,
  // not a lost queue write. Never downgrade an actual save or token error.
  let refusal;
  const guarded={check:stage=>owner.check(stage),saved:bytes=>owner.saved(bytes),
    faults:{fail(error,reason,stage){
      if(error===refusal && stage==="before_rename")return error;
      return owner.faults?.fail(error,reason,stage) ?? error;
    }}};
  withQueueCommitCheck(auth.file,()=>{
    owner.check();
    try { guard(equal(queue,before) && equal(inspect(),{next,applied}),"changed"); }
    catch(error){refusal=error;throw error;}
  },()=>saveQueue(auth.file,next,guarded));
  for(const [i,row] of changed){queue.tasks[i]=row;owner.faults?.registrations.add(row.id);}
  return applied;
}

// An owner-prepared approval has no external WAKE delivery to consume.
// If HEAD advances before sending it, keep its evidence, not its authority.
// The normal graph, QA, current-input and preflight gates run again.
function pendingGraph(row) {
  return row.status==="pending" && row.admission_history===undefined && row.admission_error===undefined &&
    !!row.admission?.probe_key && !!row.admission.graph_sha256 && /^[0-9a-f]{40}$/.test(row.admission.base_ref);
}

export function retryUnsentAuto(auth,queue,row,db,io,owner) {
  const root=io.automation?.root(row);
  const pending=pendingGraph(row);
  if(!root || row.auto_legacy || !pending && (row.status!=="deferred" || row.admission_error!=="admission_stale_head" ||
      row.admission_history?.length!==1 || row.admission))return;
  const {id}=row;
  const {admission_history,admission_error,admission,...registered}=row;
  const {reason,revoked_at,...receipt}=pending ? admission : admission_history[0];
  // A neighbour can land AFTER our last pre-send deferral. The journal now
  // rejects the old graph before selection, so recheckAdmission cannot run.
  // Retire only an unsent internal receipt on a proved descendant. Never
  // infer non-delivery from queue status or the graph error alone.
  const gitRead=io.git??git;
  function descendant(){
    const tip=gitRead(row.cwd,["rev-parse","HEAD"]);
    const head=tip?.stdout?.trim();
    if(gitSucceeded(tip) && /^[0-9a-f]{40}$/.test(head) && head!==receipt.base_ref &&
      gitSucceeded(gitRead(row.cwd,["merge-base","--is-ancestor",receipt.base_ref,head])))return head;
  }
  const head=pending && descendant();
  if(pending && !head)return;
  const {status,updated_at,revision,package_version,project_version,...fields}=registered;
  const stamp=hash(row),base=join(auth.file+".qa",hash([auth.file,id.toLowerCase()])+".0");
  const src=base+".admitted",dst=src+"."+stamp;
  if(present(base+".revoked") || present(base+".approved") || present(base+".sent") ||
    !present(src) && !present(dst))return;
  const proof=readFileSync(canonical(present(src)?src:dst));
  const {event,authority,probe,...w}=parse(proof);
  const wake=join(auth.file+".wake",hash({kind:"approval",id,sha256:receipt.approval_sha256,key:event.key,versionHash:auth.versionHash}));
  const read=path=>readFileSync(canonical(path));
  const check=()=>{
    io.automation.check();
    guard(validId(id) && queue.tasks.includes(row) && queue.tasks.filter(t=>t.id===id).length===1 &&
      !row.manual_check && !executionEvidence(row) && !excluded(row) &&
      reason===admission_error && receipt.previous.status==="deferred" && receipt.previous.phase===row.phase &&
      Array.isArray(receipt.previous.registered_reads) && (pending ?
        pendingGraph(row) && hash(row)===stamp && descendant()===head : receipt.admitted_at<=revoked_at) &&
      w.versionHash===auth.versionHash && w.registration===hash(fields) && w.id===id && equal(w.receipt,receipt) &&
      authority.epoch===auth.epoch && authority.session_id===root.session_id && authority.policy_revision===root.policy_revision &&
      authority.runner===row.runner && authority.model===row.model && authority.effort===row.reasoning_effort &&
      probe?.state==="passed" && probe.id===id && probe.key===receipt.probe_key && probe.probe_id===receipt.preflight_id &&
      equal(probeRecords(queue).filter(p=>p.key===probe.key),[probe]),"unsent_receipt");
    guard(![...queue.claims??[],...queue.recovery_holds??[],...queue.auto_reservations??[],
      ...queue.non_delivery_receipts??[]].some(r=>!r.id || r.id===id) &&
      !queue.auto_bases?.some(b=>resolve(b.cwd)===resolve(row.cwd)) &&
      !queue.revoked_registrations?.some(item=>item.stamp===stamp) &&
      ![".sent",".sent.schema-retry",".revoked",".approved"].some(s=>present(base+s)) &&
      !present(wake+".pending") && !present(wake+".consumed") &&
      present(src)!==present(dst) && read(present(src)?src:dst).equals(proof),"unsent_changed");
    const bytes=read(join(auth.file+".approvals",id+".json")),doc=parse(bytes),brief=read(row.brief);
    guard(digest(brief)===receipt.brief_sha256 && digest(bytes)===receipt.approval_sha256 &&
      doc.id===id && doc.approved===true && !doc.delivery_hold && doc.brief_sha256===receipt.brief_sha256 &&
      doc.refresh?.allow_descendant===true && doc.refresh.current_inputs===true &&
      event.type==="QA_READY" && event.id===id && event.key===doc.qa_key &&
      equal(parse(read(join(auth.file+".qa",receipt.approval_sha256+".decision"))),{key:event.key}),"unsent_approval");
    verifyUnissued(db,queue,id,parse(brief).goal.objective,receipt.preflight_id);
  };
  check();
  const fresh={...registered,status:"deferred",read_paths:receipt.previous.registered_reads};
  const next={...queue,tasks:queue.tasks.map(t=>t===row?fresh:t),revoked_registrations:[
    ...(queue.revoked_registrations??[]),{row,stamp,brief:receipt.brief_sha256}]};
  if(!owner)return next;
  // A concurrent SQL claim detected before moving the witness is a
  // refusal for this ID only, not a failure of the entire queue.
  let refusal;
  const guarded={check:stage=>owner.check(stage),saved:bytes=>owner.saved(bytes),
    faults:{fail(error,reason,stage){
      if(error===refusal && stage==="before_rename")return error;
      return owner.faults?.fail(error,reason,stage) ?? error;
    }}};
  withQueueCommitCheck(auth.file,()=>{
    owner.check();
    try { check(); }catch(error){refusal=error;throw error;}
    if(present(src))renameSync(src,dst);
    check();
  },()=>saveQueue(auth.file,next,guarded));
  queue.tasks[queue.tasks.indexOf(row)]=fresh;
  queue.revoked_registrations=next.revoked_registrations;
  owner.faults?.registrations.add(id);
  return next;
}

function refreshUnsent(auth,queue,owner,io){
  if(!io.automation || queue.auto_bases?.length)return;
  for(const row of queue.tasks){
    if(!pendingGraph(row) && (row.admission_error!=="admission_stale_head" ||
      row.admission_history?.length!==1 || row.status!=="deferred") || !io.automation.root(row))continue;
    let db;
    try {
      db=io.registrationDb ?? new DatabaseSync(new URL("./data/supervisor.sqlite",import.meta.url),{readOnly:true,timeout:0});
      if(retryUnsentAuto(auth,queue,row,db,io,owner))io.announce?.({auto_readmission:row.id});
    }catch(error){
      if(owner.faults?.primary)throw error;
      io.announce?.({auto_readmission_held:row.id,reason:error.message});
    }finally{if(db && !io.registrationDb)db.close();}
  }
}

export function drainRegistrations(auth,queue,owner,io,validate){
  refreshUnsent(auth,queue,owner,io);
  const dir=auth.file+".registrations";
  if(auth.versionHash!==version || !present(dir))return;
  for(const name of readdirSync(canonical(dir,true)).sort()){
    if(!/^[a-f0-9]{64}\.ready$/.test(name))continue;
    const path=join(dir,name),key=name.slice(0,-6),out=join(dir,key+".result");
    if(present(out))continue;
    let db,result;
    try {
      db=io.registrationDb ?? new DatabaseSync(new URL("./data/supervisor.sqlite",import.meta.url),{readOnly:true,timeout:0});
      const inspect=()=>{
        const req=parse(readFileSync(canonical(path)));
        guard(req.version===version && hash(req)===key && permission(auth.file).versionHash===version,"permission");
        const rows=sourcePlans(auth,req.name,req.sha);
        const sessions=facts(auth,[],io).sessions;
        return hotPreview(queue,rows,row=>{
          if(queue.auto_bases?.some(b=>resolve(b.cwd)===resolve(row.cwd)))throw Error("base_busy");
          const pair=binding(auth,row,sessions);
          guard(pair && noWorker(db,row.id,queue) && !present(join(auth.file+".approvals",row.id+".json")) &&
            resolve(row.brief)===resolve(auth.file,"../..","briefs",row.id+".json"),"reserved");
          return readFileSync(canonical(row.brief));
        },row=>validate(auth,row,binding(auth,row,sessions)),(from,to)=>continuationProof(db,from,to,item=>{
          guard(binding(auth,item,sessions) && resolve(item.brief)===resolve(auth.file,"../..","briefs",item.id+".json"),"successor_binding");
          return readFileSync(canonical(item.brief));
        }));
      };
      const applied=commitHot(auth,owner,queue,inspect);
      result={ok:true,key,applied};
    } catch(error) {
      // Never absorb a lost writer or ambiguous save as a rejected plan.
      owner.check();
      if(owner.faults?.lostReply || owner.faults?.primary)throw error;
      if(error.message==="base_busy" || [5,6].includes(error.errcode))continue;
      result={ok:false,key,error:/^registration_[a-z_]+$/.test(error.message)?error.message:"registration_unverified"};
    } finally {if(db && !io.registrationDb)db.close();}
    const tmp=out+"."+randomUUID()+".tmp";
    writeFileSync(tmp,JSON.stringify(result),{flag:"wx",flush:true});
    renameSync(tmp,out);
    io.announce?.({registration:result});
  }
}
