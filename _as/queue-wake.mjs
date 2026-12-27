import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { openSync, closeSync, fstatSync, readSync, writeSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, writeFileSync, readdirSync, mkdirSync, renameSync, unlinkSync } from "node:fs";
import { basename, isAbsolute, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual as equal } from "node:util";
import { queueGate } from "./queue-state.mjs";
import { rollingRunner } from "./queue-capacity.mjs";
import { excluded, gitSucceeded, requireProof, requireRolling, validId } from "./deferred-admission.mjs";
import { verifiedChecks } from "../src/app/studio-wave.js";

export const digest=bytes=>createHash("sha256").update(bytes).digest("hex");
export const native=path=>typeof path==="string" && sep==="\\" ? path.replaceAll("/","\\") : path;
export const sha=value=>typeof value==="string" && /^(?!0{40})[0-9a-f]{40}$/.test(value);
export const present=path=>lstatSync(path,{throwIfNoEntry:false})!==undefined;
export const workerId=task=>task.worker_id ?? task.result?.workerId;
// Only automatic repeat/empty notices and rework are actionable. A
// superseded task or an explicit stop cannot resume, even after restart.
export function leadNotice(task,note) {
  if(note.actor!=="lead" || note.run_id!=="run-"+workerId(task)+"-"+task.run ||
    (note.task_id && note.task_id!==workerId(task)) ||
    !["lead.hold","lead.rework","lead.escalated","lead.rejected"].includes(note.event_type))return;
  const data=parse(note.payload),message=String(data.text??"");
  const actionable=note.event_type==="lead.rework" || (note.event_type==="lead.escalated" &&
    data.run===task.run && (task.result?.error==="no_delivery" &&
      message.startsWith("no_delivery:"+task.id+":"+task.run+":"+task.base_commit+":") ||
      message.startsWith("Rework returned an already reviewed tree. Inspect scope and findings: ") ||
      message.startsWith("Repeated review findings: ")));
  return {held:!actionable,message:message.slice(0,2200)};
}
const text=value=>typeof value==="string" && !!value.trim() && value.trim()===value;
const exact=(obj,fields)=>obj && equal(Object.keys(obj).sort(),fields.sort());

export function canonical(path,dir=false) {
  const value=native(path);
  requireProof(text(value) && isAbsolute(value) && resolve(value)===value &&
    !value.startsWith("\\\\") && !value.slice(2).includes(":") &&
    realpathSync.native(value)===value,"unsafe_path");
  const stat=lstatSync(value);
  requireProof(dir ? stat.isDirectory() : stat.isFile() && stat.nlink===1,"unsafe_path");
  return value;
}

export function privateDir(path) {
  if (!present(path)) mkdirSync(path,{recursive:true,mode:0o700});
  return canonical(path,true);
}

export function parse(bytes) {
  const source=bytes.toString("utf8");
  requireProof(typeof bytes==="string" || Buffer.from(source).equals(bytes),"invalid_utf8");
  const result=JSON.parse(source);
  const stack=[];
  for (const [token] of source.matchAll(/"(?:\\.|[^"\\])*"\s*:?|[{}]/g)) {
    if (token==="{") stack.push(new Set());
    else if (token==="}") stack.pop();
    else if (token.endsWith(":")) {
      const key=JSON.parse(token.slice(0,-1));
      requireProof(!stack.at(-1).has(key),"duplicate_field");
      stack.at(-1).add(key);
    }
  }
  return result;
}
export const read=path=>parse(readFileSync(canonical(path)));

export function permission(path) {
  const file=canonical(path);
  requireProof(validId(basename(file)) && file.endsWith(".json") && !file.endsWith(".wake.json"),"unsafe_queue");
  const bytes=readFileSync(canonical(file+".wake.json"));
  const doc=parse(bytes);
  const keys=["version","enabled","queue","epoch","bindings"];
  if (Object.hasOwn(doc,"independentFlow")) {
    requireProof(typeof doc.independentFlow==="boolean","wake_disabled");
    keys.push("independentFlow");
  }
  if (doc.independentFlow) {
    keys.push("primary_session_id");
    requireProof(validId(doc.primary_session_id),"invalid_binding");
    if (Object.hasOwn(doc,"linked_session_id")) {
      keys.push("linked_session_id");
      requireProof(validId(doc.linked_session_id) && doc.linked_session_id!==doc.primary_session_id,"invalid_binding");
    }
  }
  requireProof(exact(doc,keys) && doc.version===1 &&
    doc.enabled===true && native(doc.queue)===file && text(doc.epoch) &&
    Array.isArray(doc.bindings) && doc.bindings.length,"wake_disabled");
  const roots=new Set(),restricted=new Map();
  for (const item of doc.bindings) {
    const {session_id,cwd,policy_revision,task_ids}=item;
    const fields=["session_id","cwd","policy_revision"];
    if (task_ids!==undefined) fields.push("task_ids");
    requireProof(exact(item,fields) && validId(session_id) &&
      (text(policy_revision) || Number.isSafeInteger(policy_revision) && policy_revision>=0),"invalid_binding");
    const key=canonical(cwd,true).toLowerCase();
    requireProof(!roots.has(key),"duplicate_binding");
    roots.add(key);
    if (task_ids!==undefined) {
      requireProof(Array.isArray(task_ids) && task_ids.length===1 && validId(task_ids[0]) &&
        !restricted.has(task_ids[0].toLowerCase()),"invalid_binding");
      restricted.set(task_ids[0].toLowerCase(),item);
    }
  }
  if (doc.independentFlow) {
    const ids=new Set([doc.primary_session_id]);
    if (doc.linked_session_id) ids.add(doc.linked_session_id);
    for (const id of ids) {
      const revisions=new Set(doc.bindings.filter(b=>b.session_id===id).map(b=>b.policy_revision));
      requireProof(revisions.size===1 && Number.isSafeInteger([...revisions][0]),"invalid_binding");
    }
    requireProof(doc.bindings.every(b=>ids.has(b.session_id)),"invalid_binding");
  }
  const auth={file,...doc,restricted,versionHash:digest(bytes)};
  return auth;
}

// A second reviewed root for exactly two decisions. No generic extra path,
 // no session creation and no rekeying unrelated approvals. Scope is revocable
 // independently and checked at every prospective effect.
export function scopeAddendum(auth,bytes){
  const pin=digest(bytes);
  requireProof(pin==="05c4a971ad21df547a8d03cec35a1d08927b0f761bfd790e600a102ec9c74846","invalid_addendum");
  const grant=parse(bytes);
  const {binding:pair,reviews}=grant;
  requireProof(native(grant.queue)===auth.file && grant.versionHash===auth.versionHash &&
    grant.epoch===auth.epoch && !auth.independentFlow && auth.bindings.length===1 &&
    auth.bindings[0].session_id===pair.session_id && auth.bindings[0].policy_revision===pair.policy_revision &&
    native(auth.bindings[0].cwd)!==native(pair.cwd),"invalid_addendum");
  const item={...pair,task_ids:reviews.map(row=>row.id),supplement:pin};
  for(const row of reviews) {
    requireProof(!auth.restricted.has(row.id.toLowerCase()),"invalid_addendum");
    auth.restricted.set(row.id.toLowerCase(),item);
  }
  auth.bindings.push(item);
  auth.supplement=pin;
  auth.exactReviews=reviews;
}

// A second set of exact decisions may only extend the same, already reviewed
// checkout. Pin the bytes independently, and compare the combined epoch at
// each owner boundary. It does not mutate the original permission or sidecar.
export function extendExactScope(auth,bytes) {
  const pin=digest(bytes);
  const third=pin==="ee425f5e3347a84781fdc4ec70cada044523487e7873a23227c4eaa5a4d2bc3d";
  const vocoder=pin==="2e32d9a2d1dbf048b497ec4e35c956a3de6cac4c2ec409f5afa83c8bdf5ae439";
  const cuda=pin==="f6a48dadba4da1a70fcf1f4e99240e27940b09d9276d5cacee5fd4cbc9b52432";
  const backbone=pin==="d071787d581f7f3d1aadab39c1a833bad87c65fa3b211001429b2ee4d76f46fa";
  const fusion=pin==="3b80dc49195007393dc2d50297e896adb662a72ec5cd67b2acf69735c50a63a4";
  const ninja=pin==="f29ac7ed4745bdae862c69b1a4881d8131e05686e01808917b5ccaedd5998ce6";
  const session=pin==="63aadf6a192dc98729d67b53ffb3004f26648ebd088dd19a838e1feb4a3f8c2f";
  requireProof((third || vocoder || cuda || backbone || fusion || ninja || session) ? auth.bindings.length===3 &&
    (!session || auth.supplement==="9b6ef38bdf5c196847388693a329037ae5faa0ff30559842a7649900ea067455") &&
    (!ninja || auth.supplement==="01bdf8d76c76272060da5500a09dfc1968d1c99b705eb20d0f28501ed291e9ac") &&
    (!fusion || auth.supplement==="af1b48adbc491bfe8465e288bc81178bc88492316dd52eed9bf67475ceab6454") &&
    (!backbone || auth.supplement==="ca670b0dbb8ae08ab72622d425adc50bb57cb5ef7960180b36e2738fa58432e0") &&
    (!cuda || auth.supplement==="5aedd40fafe51ee7985a4644bf7fb70ead3bc4f1095d5e7a18b763f46de03757") &&
    (!vocoder || auth.supplement==="c9cb4eb9335846bd94c7db57520154e141cb7c96cb8e7594ce405acfd4dc1c91") &&
    auth.bindings[2].supplement===auth.supplement && auth.bindings[1].supplement===auth.supplement &&
    auth.exactReviews.some(r=>r.id==="APP-DUPLEX-TRANSPORT-CONTROL") :
    pin==="9cc783c30c3ef21795dd18cda24ca753902037deb1e41d9e5d0ec083ce837a05" && auth.bindings.length===2 &&
    auth.supplement==="05c4a971ad21df547a8d03cec35a1d08927b0f761bfd790e600a102ec9c74846","invalid_addendum");
  const {queue,versionHash,version,epoch,binding:pair,head,reviews}=parse(bytes);
  const item=auth.bindings[1];
  const {task_ids,supplement,...base}=item;
  requireProof(native(queue)===auth.file && versionHash===auth.versionHash && epoch===auth.epoch &&
    version===1 && sha(head) && equal(pair,base) && Array.isArray(reviews) && reviews.length &&
    new Set(reviews.map(r=>r.id)).size===reviews.length &&
    (!vocoder || head==="6a4e73a15994990f49b433ecdf3f33c2e78d1f73" && reviews.length===1) &&
    (!cuda || head==="7071887f579a2f2df8807b2c0d42f9e3e39432ea" && reviews.length===1) &&
    (!backbone || head==="1f470e553d950c6f5dcf74abd4e83ee0ea330464" && reviews.length===1) &&
    (!fusion || head==="fe2b8e0d9f3d10cb108bce7bead9f8ca540f3316" && reviews.length===1) &&
    (!ninja || head==="fe2b8e0d9f3d10cb108bce7bead9f8ca540f3316" && reviews.length===1) &&
    (!session || head==="f0242d01ce2be3b06c8b6591daa879775cced4b5" && reviews.length===1) &&
    reviews.every(r=>(session ? r.id==="APP-AMPH-SESSION" : ninja ? r.id==="APP-ACPP-NINJA" : fusion ? r.id==="APP-AMPH-FUSION" : backbone ? r.id==="APP-AMPH-BACKBONE" : cuda ? r.id==="APP-AMPH-FP8-CUDA" : vocoder ? r.id==="APP-AMPH-VOCODER" : /^APP-AMPH-(?:FP8|PERCEPTION|TALKER|TURNS)$/.test(r.id)) &&
      !auth.restricted.has(r.id.toLowerCase()) && validId(r.preflight_id) &&
      [r.decision,r.brief,r.graph].every(h=>/^[a-f0-9]{64}$/.test(h))),"invalid_addendum");
  for(const row of reviews){
    item.task_ids.push(row.id);
    auth.restricted.set(row.id.toLowerCase(),item);
    auth.exactReviews.push({...row,head});
  }
  auth.supplement=digest(supplement+":"+pin);
  for(const binding of auth.bindings.slice(1))binding.supplement=auth.supplement;
}

// Add the single reviewed Dub decision. Do not grant the rest of the
// checkout, the other IDs in the same session or the earlier ACPP roots.
export function addDubReview(auth,bytes) {
  const pin=digest(bytes);
  requireProof(pin==="3b55f7f329e6cf27856011ce5925de0df22f78f9b6b9e2e1f65a5e9b8ac06e16" && auth.bindings.length===2 && !auth.independentFlow &&
    auth.bindings[1].supplement===auth.supplement && auth.bindings[1].task_ids.includes("APP-AMPH-FP8"),"invalid_addendum");
  const {queue,versionHash,version,epoch,binding:pair,head,reviews}=parse(bytes);
  requireProof(native(queue)===auth.file && versionHash===auth.versionHash && epoch===auth.epoch &&
    version===1 && head==="f0f9ed11614f67ab2f368db68dff79f1dda1a931" &&
    native(pair.cwd)===native("D:/example/_rtest/sample-run-dub-7abecbd2") &&
    auth.bindings.every(b=>native(b.cwd)!==native(pair.cwd) &&
      pair.session_id===b.session_id && pair.policy_revision===b.policy_revision) &&
    Array.isArray(reviews) && reviews.length===1,"invalid_addendum");
  const [row]=reviews;
  requireProof(row.id==="APP-DUPLEX-TRANSPORT-CONTROL" && !auth.restricted.has(row.id.toLowerCase()) &&
    validId(row.preflight_id) && [row.decision,row.brief,row.graph].every(h=>/^[a-f0-9]{64}$/.test(h)),
    "invalid_addendum");
  const supplement=digest(auth.supplement+":"+pin);
  const item={...pair,task_ids:[row.id],supplement};
  auth.supplement=auth.bindings[1].supplement=supplement;
  auth.bindings.push(item);
  auth.restricted.set(row.id.toLowerCase(),item);
  auth.exactReviews.push({...row,head});
}

export function exactReview(auth,task){
  return auth.exactReviews?.find(row=>row.id===task.id &&
    auth.restricted.get(task.id.toLowerCase())?.supplement===auth.supplement &&
    native(auth.restricted.get(task.id.toLowerCase()).cwd)===native(task.cwd));
}

export function activeQueue(auth) {
  return validateActiveQueue(read(auth.file));
}

// One read-only view per delivery client. Reopen the canonical file every
// time, including before and after publication. No mtime, ID or hash shortcut:
// only exactly the bytes already parsed and validated can reuse the view.
// SQL, receipts, permissions, stages and the manifest are never cached here.
export function deliveryQueueReader() {
  let previous;
  return auth=>{
    const bytes=readFileSync(canonical(auth.file));
    if(previous?.file===auth.file && previous.bytes.equals(bytes))return previous.queue;
    const queue=validateActiveQueue(parse(bytes));
    const stack=[queue];
    while(stack.length){
      const obj=stack.pop();
      for(const value of Object.values(obj))if(value && typeof value==="object")stack.push(value);
      Object.freeze(obj);
    }
    previous={file:auth.file,bytes,queue};
    return queue;
  };
}

// A single recorded CLI schema rejection was kept inline, including
// prior.status=blocked. Only this byte-exact pair may use the archival
// projection before registerOnAcquire saves its compact receipts.
export function schemaArchiveView(queue) {
  const receipts=queue.non_delivery_receipts;
  if(!Array.isArray(receipts) || receipts.length!==2 ||
    digest(JSON.stringify(receipts))!=="f55bd456c2177cd68cb27cd7c92e6dedb2eda927a05c8a86e065144adfb0faab")
    return queue;
  const [previous,{prior:{id},sha256,incident}]=receipts;
  return {...queue,non_delivery_receipts:[previous,{id,sha256,incident}]};
}
function validateActiveQueue(queue) {
  requireProof(Array.isArray(queue.tasks) && queue.tasks.length &&
    new Set(queue.tasks.map(t=>t.id.toLowerCase())).size===queue.tasks.length &&
    !excluded({...schemaArchiveView(queue),tasks:undefined}),"invalid_queue");
  requireRolling(queue,{land:false});
  return queue;
}

export function binding(auth,task,sessions) {
  const item=auth.bindings.find(b=>native(b.cwd)===native(task.cwd));
  if (!item || !validId(task.id) || (item.task_ids && !item.task_ids.includes(task.id)) ||
      (auth.restricted.has(task.id.toLowerCase()) && auth.restricted.get(task.id.toLowerCase())!==item) ||
      task.manual_check || /^u320(?:\b|_)/i.test(task.id) ||
      /^(?:U320:|Удержание текущего пина Dub|Сверка updates · без выдачи кода)/iu.test(task.phase?.trim?.()) ||
      excluded({...task,status:undefined,result:undefined,history:undefined,admission:undefined,admission_history:undefined}) ||
      [task.session_id,task.session?.id].some(id=>id!==undefined && id!==item.session_id) ||
      [task.policy_revision,task.session_policy_revision,task.session?.policy_revision].some(rev=>
        rev!==undefined && rev!==item.policy_revision)) return;
  const session=sessions.find(s=>s.id===item.session_id);
  if (session?.approval_state==="approved" && session.policy_revision===item.policy_revision) return item;
}

// Unlike the scheduler's active set, a renewal must also find closed or
// unregistered attempts. Keep the scan outside the queue commit gate.
export function renewalSnapshot(task,ids,titles,io,observing) {
  requireProof(!io.snapshot || io.renewalDatabase,"renewal_sql_unavailable");
  const path=canonical(io.renewalDatabase ?? fileURLToPath(new URL("./data/supervisor.sqlite",import.meta.url)));
  function stamp() {
    return [path,path+"-wal",path+"-journal"].map(name=>{
      const stat=lstatSync(name,{bigint:true,throwIfNoEntry:false});
      if (!stat) return null;
      requireProof(stat.isFile() && stat.nlink===1n,"renewal_sql_unavailable");
      return [stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs];
    });
  }
  const db=new DatabaseSync(path,{readOnly:true,timeout:0});
  try {
    const before=stamp();
    db.exec("BEGIN");
    const targets=JSON.stringify([task.id,...ids]);
    const workers=db.prepare(`SELECT id,title,worker,project_root,session_id,session_policy_revision,model,
      reasoning_effort,status,run_count,base_commit,exit_code,attention_reason,guard_policy,owned_paths
      FROM tasks WHERE id COLLATE NOCASE IN (SELECT value FROM json_each(?))
        OR lower(replace(project_root,char(92),'/'))=lower(replace(?,char(92),'/'))
        OR json_extract(guard_policy,'$.preflight_id') IN (SELECT value FROM json_each(?))`)
      .all(targets,task.cwd,targets);
    const related=workers.filter(row=>{
      if (ids.includes(row.id)) return true;
      if (row.id===observing) {
        requireProof(row.worker===(task.runner??"codex") && row.model===task.model && row.title==="Preflight: "+titles.at(-1) &&
          row.session_id===null && row.session_policy_revision===null && row.reasoning_effort===task.reasoning_effort &&
          native(row.project_root)===native(task.cwd) && parse(row.guard_policy).preflight &&
          [0,1].includes(row.run_count),"renewal_probe_changed");
        return false;
      }
      const owned=parse(row.owned_paths);
      const policy=parse(row.guard_policy);
      requireProof(Array.isArray(owned) && !ids.includes(policy.preflight_id) &&
        ![task.id,...ids].some(id=>row.id.toLowerCase()===id.toLowerCase()) &&
        !titles.some(title=>row.title===title || row.title==="Preflight: "+title) &&
        !owned.some(path=>task.owned_paths.some(write=>
          resolve(task.cwd,path).toLowerCase()===resolve(task.cwd,write).toLowerCase())),"renewal_worker_conflict");
      return false;
    });
    const where="task_id COLLATE NOCASE IN (SELECT value FROM json_each(?))";
    const runs=db.prepare("SELECT id,task_id,attempt,base_sha,run_status,started_at,finished_at FROM runs WHERE "+
      where+" OR id IN (SELECT 'run-'||value||'-1' FROM json_each(?))").all(targets,targets);
    const claims=db.prepare("SELECT task_id FROM run_claims WHERE "+where).all(targets);
    const events=db.prepare("SELECT task_id,run_id,actor,event_type FROM task_events WHERE "+where+
      " OR run_id IN (SELECT 'run-'||value||'-1' FROM json_each(?))").all(targets,targets);
    requireProof(related.length===ids.length && runs.length===ids.length && !claims.length &&
      events.every(event=>ids.includes(event.task_id) && (!event.run_id || event.run_id==="run-"+event.task_id+"-1") &&
        event.actor!=="lead" && !/acceptance|landed|hold|reject|denied|cancel|rework|failed|escalat/i.test(event.event_type)),
      "renewal_attempt_conflict");
    function confirm() {
      requireProof(equal(before,stamp()),"renewal_sql_changed");
    }
    confirm();
    return {workers:related,runs,confirm};
  } finally { db.close(); }
}

const claimSalt=randomUUID();

export function snapshot(ids,sessionIds,roots=[],database=fileURLToPath(new URL("./data/supervisor.sqlite",import.meta.url)),timeout=5000) {
  const db=new DatabaseSync(database,{readOnly:true,timeout});
  try {
    db.exec("BEGIN");
    const sessions=db.prepare("SELECT id,approval_state,policy_revision FROM sessions WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id")
      .all(JSON.stringify(sessionIds));
    const portfolio=roots.length>0;
    if (!portfolio && !ids.length) return {sessions,workers:[],events:[]};
    const taskFields=["worktree_path","pid","run_host_pid","started_at"];
    const columns=db.prepare("PRAGMA table_info(tasks)").all().map(c=>c.name);
    const runColumns=db.prepare("PRAGMA table_info(runs)").all().map(c=>c.name);
    const hasToken=db.prepare("PRAGMA table_info(run_claims)").all().some(c=>c.name==="token");
    db.function("claim_stamp",token=>typeof token==="string" && token ? digest(claimSalt+token) : null);
    const extended=taskFields.filter(field=>columns.includes(field));
    const extra=(columns.includes("guard_policy") ?
      "CASE WHEN t.run_count>1 AND json_valid(t.guard_policy) THEN json_extract(t.guard_policy,'$.preflight_source_id') END preflight_source_id," : "")+
      ["followup_of","workspace_kind","cancel_requested_at",...extended].filter(field=>columns.includes(field)).map(field=>"t."+field+",").join("");
    const external=portfolio ? ` OR (lower(replace(t.project_root,char(92),'/')) IN (SELECT value FROM json_each(?))
      AND (t.status IN ('queued','starting','running')
        OR EXISTS(SELECT 1 FROM run_claims c WHERE c.task_id=t.id AND c.owner_pid IS NOT NULL)
        OR (t.status='completed' AND CASE WHEN json_valid(t.acceptance_results)
          THEN json_extract(t.acceptance_results,'$.status') IN ('running','pending') END)))` : "";
    const params=[JSON.stringify(ids)];
    if (portfolio) params.push(JSON.stringify(roots.map(path=>path.replaceAll("\\","/").toLowerCase())));
    const workers=db.prepare("SELECT "+extra+"t.id,t.worker,t.project_root,t.session_id,t.session_policy_revision,t.status,t.phase,"+
      "t.run_count,t.base_commit,t.exit_code,t.attention_reason,t.acceptance,t.acceptance_results,t.landed_at,t.landed_head,t.landed_branch,"+
      "(SELECT e.payload FROM task_events e WHERE e.task_id=t.id AND e.run_id='run-'||t.id||'-'||t.run_count "+
      "AND e.actor='land_cleanup' AND e.event_type='supervisor.branch_removed' ORDER BY e.seq DESC LIMIT 1) released_branch,"+
      "(SELECT count(*) FROM run_claims c WHERE c.task_id=t.id AND c.owner_pid IS NOT NULL) claim_count,"+
      (hasToken ? "(SELECT claim_stamp(c.token) FROM run_claims c WHERE c.task_id=t.id AND c.owner_pid IS NOT NULL LIMIT 1) claim_stamp," : "")+
      "EXISTS(SELECT 1 FROM run_claims c WHERE c.task_id=t.id AND c.owner_pid IS NOT NULL) claimed,"+
      "(SELECT c.owner_pid FROM run_claims c WHERE c.task_id=t.id AND c.owner_pid IS NOT NULL LIMIT 1) claim_owner_pid "+
      "FROM tasks t WHERE t.id IN (SELECT value FROM json_each(?))"+external+" ORDER BY t.id").all(...params);
    const events=db.prepare("SELECT id,seq,task_id,run_id,actor,event_type,payload FROM task_events "+
      "WHERE task_id IN (SELECT value FROM json_each(?)) AND event_type IN "+
      "('supervisor.acceptance','supervisor.integration_tested','supervisor.landed','lead.escalated','lead.rework','lead.hold','lead.rejected','lead.review_ok','lead.note') ORDER BY id").all(JSON.stringify(ids));
    if (extended.length || runColumns.length) {
      for (const row of workers) row.current_run=null;
      const fields=["id","task_id","attempt","worktree_path","branch","base_sha","run_status","started_at","finished_at"];
      if (extended.length===taskFields.length && fields.every(field=>runColumns.includes(field))) {
        const targets=workers.filter(row=>ids.includes(row.id) && row.status!=="queued");
        const keys=JSON.stringify(targets.map(row=>[row.id,row.run_count,"run-"+row.id+"-"+row.run_count]));
        // Include collisions and other open attempts, not just the first matching run.
        const selected="WITH selected AS (SELECT value->>0 worker,value->>1 attempt,value->>2 run_id FROM json_each(?)) ";
        const records=db.prepare(selected+`SELECT s.worker,${fields.map(field=>"r."+field).join(",")}
          FROM selected s JOIN runs r ON r.id=s.run_id OR
            (r.task_id=s.worker AND (r.attempt>=s.attempt OR r.run_status='running' OR r.finished_at IS NULL))`).all(keys);
        db.function("receipt_stamp",payload=>payload===null ? null : digest(payload));
        const receipts=db.prepare(selected+`SELECT e.id,e.seq,e.task_id,e.run_id,e.actor,e.event_type,receipt_stamp(e.payload) stamp
          FROM selected s JOIN task_events e ON e.run_id=s.run_id AND e.task_id=s.worker
          WHERE e.event_type IN ('supervisor.acceptance','supervisor.started','supervisor.resumed',
            'supervisor.cancelled','supervisor.failed','supervisor.completed','supervisor.lost')`).all(keys);
        const runs=Map.groupBy(records,r=>r.worker);
        const checks=Map.groupBy(receipts,e=>e.task_id);
        for (const row of targets) {
          const matches=runs.get(row.id);
          if (matches?.length===1) row.current_run=matches[0];
          const signals=checks.get(row.id);
          if (signals) row.attempt_stamp=digest(JSON.stringify(signals));
          const events=signals?.filter(e=>e.event_type==="supervisor.acceptance");
          row.acceptance_event_count=events ? events.length : 0;
          if (events?.length===1) row.acceptance_event=events[0];
        }
      }
    }
    if (portfolio) {
      // Observe revisions for queue IDs only, never approvals or other workers on those projects.
      const observedSessions=db.prepare(`SELECT id,policy_revision FROM sessions
        WHERE id NOT IN (SELECT value FROM json_each(?))
          AND id IN (SELECT session_id FROM tasks WHERE id IN (SELECT value FROM json_each(?))) ORDER BY id`)
        .all(JSON.stringify(sessionIds),JSON.stringify(ids));
      return {sessions,observedSessions,workers,events};
    }
    return {sessions,workers,events};
  } finally { db.close(); }
}

function checkoutEvidence(project,worktree) {
  const root=canonical(project,true);
  const path=canonical(worktree,true);
  requireProof(root!==path,"worktree_mismatch");
  const line=file=>readFileSync(canonical(file),"utf8").trim();
  function gitDir(cwd) {
    const pointer=line(join(cwd,".git"));
    requireProof(pointer.startsWith("gitdir: "),"worktree_mismatch");
    return canonical(resolve(cwd,pointer.slice(8)),true);
  }
  const dir=gitDir(path);
  const common=canonical(resolve(dir,line(join(dir,"commondir"))),true);
  const metadata=join(root,".git");
  const projectDir=lstatSync(metadata).isDirectory() ? canonical(metadata,true) : gitDir(root);
  const projectCommon=present(join(projectDir,"commondir"))
    ? canonical(resolve(projectDir,line(join(projectDir,"commondir"))),true) : projectDir;
  requireProof(common===projectCommon && resolve(dir,line(join(dir,"gitdir")))===join(path,".git"),
    "worktree_mismatch");
  const branch=/^ref: refs\/heads\/(.+)$/.exec(line(join(dir,"HEAD")))?.[1];
  const stamp=[common,dir,path].map(file=>{
    const {dev,ino}=lstatSync(file,{bigint:true});
    return [file,String(dev),String(ino)];
  });
  return {branch,checkout:digest(JSON.stringify(stamp))};
}

// kill(pid,0) answers "does *a* process exist?", not "is this still the
// writer?". Windows can reuse the PID while a long acceptance is running.
// Only prove a negative here. This cannot mark a check passed, signal a PID,
// authorize a new attempt or take over a lock.
function birthTime(pid) {
  const opts={windowsHide:true,encoding:"utf8",timeout:3000,stdio:["ignore","pipe","ignore"]};
  if(process.platform==="win32"){
    const exe=join(process.env.SystemRoot??"C:\\Windows","System32","WindowsPowerShell","v1.0","powershell.exe");
    const r=spawnSync(exe,["-NoProfile","-NonInteractive","-Command",
      "[DateTimeOffset]::new((Get-Process -Id "+pid+" -ErrorAction Stop).StartTime).ToUnixTimeMilliseconds()"],opts);
    if(r.status===0 && /^\d+$/.test(r.stdout?.trim()))return Number(r.stdout.trim());
  }else{
    const r=spawnSync("ps",["-p",String(pid),"-o","lstart="],{...opts,env:{...process.env,LC_ALL:"C"}});
    if(r.status===0)return Date.parse(r.stdout?.trim());
  }
}
const retired=new Map();
export function endedBy(pid,cutoff,io={}) {
  if(!Number.isSafeInteger(pid) || pid<=0)return false;
  const missing=(io.absent??absent)(pid);
  if(missing===true)return true;
  const end=typeof cutoff==="string" ? Date.parse(cutoff) : NaN;
  if(missing!==false || !Number.isFinite(end) || end>Date.now())return false;
  if(!io.absent && !io.birthTime && retired.get(pid)===end)return true;
  const start=(io.birthTime??(io.absent ? ()=>undefined : birthTime))(pid);
  if(!Number.isFinite(start) || start<=end || start>Date.now())return false;
  if(!io.absent && !io.birthTime)retired.set(pid,end);
  return true;
}
export function writerGone(row,io={}) {
  let a;
  try{a=typeof row.acceptance_results==="string" ? parse(row.acceptance_results) : row.acceptance_results;}
  catch{return false;}
  const issued=row.status==="completed" && a?.status==="running" && a.run===row.run_count &&
    a.supervisor_pid===row.run_host_pid && row.claim_count===0 && !row.claimed &&
    row.acceptance_event_count===0 && !row.acceptance_event && a.passed==null &&
    Date.parse(a.started_at)>=Date.parse(row.current_run?.started_at);
  return endedBy(row.pid,issued ? a.started_at : null,io);
}

export function facts(auth,ids,io,portfolio=false) {
  const data=(io.snapshot ?? snapshot)([...new Set(ids)],[...new Set(auth.bindings.map(b=>b.session_id))],
    portfolio ? auth.bindings.map(b=>b.cwd) : []);
  requireProof(Array.isArray(data.sessions) && Array.isArray(data.workers) && Array.isArray(data.events),"snapshot_unavailable");
  if (auth.independentFlow) {
    for (const pair of auth.bindings) {
      const rows=data.sessions.filter(s=>s.id===pair.session_id);
      requireProof(rows.length===1 && rows[0].approval_state==="approved" &&
        rows[0].policy_revision===pair.policy_revision,"session_unavailable");
    }
  }
  for (const row of data.workers) {
    const run=row.current_run;
    if (!run || run.run_status!=="running" || run.finished_at!==null ||
        run.id!=="run-"+row.id+"-"+row.run_count || run.task_id!==row.id ||
        run.attempt!==row.run_count || run.base_sha!==row.base_commit ||
        native(run.worktree_path)!==native(row.worktree_path)) continue;
    const {pid,run_host_pid}=row;
    const missing=io.absent ?? absent;
    try {
      requireProof(Number.isSafeInteger(pid) && pid>0 && Number.isSafeInteger(run_host_pid) &&
        run_host_pid>0 && pid!==run_host_pid && missing(run_host_pid)===false &&
        (row.status==="completed" ? writerGone(row,io) : missing(pid)===false),"process_unverified");
      const checkout=checkoutEvidence(row.project_root,row.worktree_path);
      row.runtime={pid,run_host_pid,...checkout,worktree_path:row.worktree_path,status:row.status};
    } catch { row.runtime=null; }
  }
  return data;
}

// A concurrent Windows reviewer can inherit the write side of another
// thread's synchronous pipe. Its lifetime must never be the dispatch clock.
// Keep input, binary output and diagnostics separate. A failed capture is
// not an empty diff or permission to repeat a launch.
export function fileReplySync(exe,args,options={},run=spawnSync) {
  const {input,encoding,maxBuffer=1024*1024,...rest}=options;
  const handles=[];
  function spool() {
    const path=join(tmpdir(),"supervisor-reply-"+randomUUID()+".tmp");
    const fd=openSync(path,"wx+",0o600);
    handles.push({fd,path});
    return fd;
  }
  function capture(fd) {
    const size=fstatSync(fd).size;
    if(size>maxBuffer)throw Object.assign(Error("reply_too_large"),{code:"ENOBUFS"});
    const bytes=Buffer.alloc(size);
    for(let off=0;off<size;) {
      const n=readSync(fd,bytes,off,size-off,off);
      if(!n)throw Error("incomplete_reply");
      off+=n;
    }
    return encoding && encoding!=="buffer" ? bytes.toString(encoding) : bytes;
  }
  try {
    let stdin="ignore";
    if(input!=null) {
      const bytes=Buffer.from(input);
      stdin=spool();
      for(let off=0;off<bytes.length;) {
        const n=writeSync(stdin,bytes,off,bytes.length-off,off);
        if(!n)throw Error("incomplete_input");
        off+=n;
      }
    }
    const out=spool(),err=spool();
    const reply=run(exe,args,{...rest,windowsHide:true,stdio:[stdin,out,err]});
    const stdout=capture(out),stderr=capture(err);
    return {...reply,stdout,stderr,output:[null,stdout,stderr]};
  } finally { dispose(); }
  function dispose() {
    let failure;
    for(const {fd,path} of handles) {
      try { closeSync(fd); } catch(error) { failure??=error; }
      try { unlinkSync(path); } catch(error) { failure??=error; }
    }
    if(failure)throw failure;
  }
}
export const ownerSpawnSync=process.platform==="win32" ? fileReplySync : spawnSync;

// Git for Windows normally launches a second process for each builtin.
// Avoid that trampoline only for local read-only plumbing. Never persist a
// query result; proofs still perform every Git read against the live tree.
const readPlumbing=new Set(["rev-parse","rev-list","symbolic-ref","merge-base","cat-file","ls-tree","diff","diff-tree","show","log","ls-files","for-each-ref","branch"]);
let verifiedBuiltin;
function builtinGit(){
  if(process.platform!=="win32" || process.env.GIT_EXEC_PATH) return "git";
  // Unlike the Windows main thread, a worker's copy of process.env is
  // case sensitive. An absent PATH must not hit an uninitialized cache.
  const path=process.env.PATH ?? process.env.Path;
  if(!path)return "git";
  if(verifiedBuiltin && verifiedBuiltin.path===path) return verifiedBuiltin.file;
  const cache=verifiedBuiltin={path,file:"git"};
  try{
    const root=realpathSync.native(join(process.env.ProgramFiles,"Git"));
    // The Codex launcher, PowerShell and developer tools normally prepend
    // their own paths. Resolve the FIRST Git that would actually be used,
    // never skip over a custom installation.
    const dir=path.split(";").find(folder=>folder && present(join(folder,"git.exe")));
    if(!dir || !isAbsolute(dir) || !["bin","cmd"].some(sub=>join(root,sub)===resolve(dir)))return "git";
    const launcher=join(dir,"git.exe");
    if(realpathSync.native(launcher)!==launcher)return "git";
    const read=(exe,args)=>{
      const result=ownerSpawnSync(exe,args,{windowsHide:true});
      if(result.status!==0 || result.error || result.signal || result.stderr?.length)throw Error("unverified_git");
      return result.stdout;
    };
    const execPath=read(launcher,["--exec-path"]).toString().trim();
    if(!["ucrt64","mingw64"].some(sub=>join(root,sub,"libexec","git-core")===resolve(execPath)))return "git";
    const native=resolve(execPath,"../../bin/git.exe");
    if(realpathSync.native(native)!==native)return "git";
    for(const args of [["--version"],["--exec-path"],["config","--list","--show-origin","--show-scope"]])
      if(!read(launcher,args).equals(read(native,args)))return "git";
    cache.file=native;
  }catch{}
  return cache.file;
}
function invokeGit(cwd,args,binary,input,prefix,env) {
  const op=args[0]==="--literal-pathspecs"?args[1]:args[0];
  const exe=readPlumbing.has(op) ? builtinGit() : "git";
  return ownerSpawnSync(exe,["-C",cwd,...prefix,...args],{encoding:binary ? null : "utf8",input,env,windowsHide:true,maxBuffer:8<<20});
}
export function git(cwd,args,binary=false,input) {
  return invokeGit(cwd,args,binary,input,[],process.env);
}
// A real Git reader can request several rev-parse fields atomically. Keep
// command-specific test doubles and custom integrations on the old contract.
export function scopedGit(env,prefix=[]) {
  const adapter=(cwd,args,binary=false,input)=>invokeGit(cwd,args,binary,input,prefix,env);
  adapter.combinedRevParse=true;
  return adapter;
}
git.combinedRevParse=true;

export function identity(auth,queue,task,data) {
  const id=workerId(task);
  const pair=binding(auth,task,data.sessions);
  const rows=data.workers.filter(row=>row.id===id);
  const row=rows[0];
  requireProof(pair && validId(id) && rows.length===1 && rollingRunner(row.worker) && row.worker===(task.runner??"codex") &&
    queue.tasks.filter(t=>t.worker_id===id || t.result?.workerId===id).length===1 &&
    (task.result?.workerId===undefined || task.result.workerId===id) &&
    native(row.project_root)===native(pair.cwd) && row.session_id===pair.session_id &&
    row.session_policy_revision===pair.policy_revision && sha(row.base_commit) &&
    Number.isSafeInteger(row.run_count) && row.run_count>0 &&
    [task.run,task.run_count,task.result?.run].every(n=>n===undefined ||
      Number.isSafeInteger(n) && n>0 && n<=row.run_count) &&
    (!task.base_commit || task.base_commit===row.base_commit || row.run_count>(task.run ?? task.result?.run ?? task.run_count)),
    "worker_identity_mismatch");
  return row;
}

const decoded=value=>typeof value==="string" ? parse(value) : value;

export function verdict(task,row,reported) {
  const commands=decoded(row.acceptance);
  const results=decoded(row.acceptance_results);
  requireProof(row.status==="completed" && row.exit_code===0 && !row.attention_reason &&
    Array.isArray(commands) && commands.length && commands.every(text) &&
    (results?.configured===undefined || results.configured===true) &&
    [task.acceptance?.commands,task.result?.acceptance?.commands,results?.commands].every(value=>
      value===undefined || equal(value,commands)),"checks_unverified");
  // SQL stores the contract separately. The CLI view must independently
  // prove the same run; it must not supply missing SQL checks or vice versa.
  const acceptance={...results,configured:true,commands};
  const contract={acceptance:{commands}};
  requireProof(verifiedChecks({...row,acceptance},contract),"checks_unverified");
  if (reported===undefined) return acceptance;
  requireProof(equal(reported?.commands,commands) &&
    verifiedChecks({...row,acceptance:reported},contract),"reported_checks_unverified");
  return reported;
}

export function projectTip(cwd,io) {
  const root=canonical(cwd,true);
  const call=(args,binary=false,input)=>{
    const result=(io.git ?? git)(root,args,binary,input);
    requireProof(gitSucceeded(result) && !result.truncated && !result.stderr?.length,"landing_git_unverified");
    if (binary) {
      requireProof(Buffer.isBuffer(result.stdout) || typeof result.stdout==="string","landing_git_unverified");
      return Buffer.from(result.stdout);
    }
    return result.stdout?.trim();
  };
  // Keep injected adapters on their original three-call contract. With the
  // stock reader every boundary still observes a fresh, attached local ref.
  if ((io.git ?? git).combinedRevParse===true) {
    const result=(io.git ?? git)(root,["rev-parse","--show-toplevel","HEAD","--symbolic-full-name","HEAD"]);
    requireProof(gitSucceeded(result) && !result.truncated && !result.stderr?.length &&
      typeof result.stdout==="string","landing_git_unverified");
    const match=/^([^\r\n\0]+)\r?\n([a-f0-9]{40})\r?\nrefs\/heads\/([^\r\n\x7f]+)\r?\n$/.exec(result.stdout);
    requireProof(match && match[0]===result.stdout && native(match[1])===root && sha(match[2]) &&
      text(match[3]) && [...match[3]].every(c=>c.charCodeAt(0)>32),"landing_branch_mismatch");
    return {head:match[2],branch:match[3],call};
  }
  const head=call(["rev-parse","HEAD"]);
  const branch=call(["branch","--show-current"]);
  requireProof(sha(head) && text(branch) && native(call(["rev-parse","--show-toplevel"]))===root,
    "landing_branch_mismatch");
  return {head,branch,call};
}

// One root per admission. Only content-addressed deltas survive a batch;
// references, reachability and the object store are checked again each time.
export function landingBatch(cwd,io,deltas,workers,rows=[]) {
  const tip=projectTip(cwd,io);
  const {call:read}=tip;
  const refs=new Map(),objects=new Set(),pending=new Map();
  const root=canonical(cwd,true);
  function repository() {
    const dir=canonical(read(["rev-parse","--path-format=absolute","--git-common-dir"]),true);
    const names=workers.filter(validId).map(id=>"refs/heads/worker/"+id);
    const rows=read(["for-each-ref","--format=%(refname) %(objectname)","refs/replace",...names]);
    const tips=new Map(rows.split(/\r?\n/).map(line=>line.split(" ")));
    requireProof(!present(join(dir,"info","grafts")) && !present(join(dir,"shallow")) &&
      !process.env.GIT_GRAFT_FILE && !process.env.GIT_SHALLOW_FILE &&
      !process.env.GIT_REPLACE_REF_BASE && ![...tips.keys()].some(ref=>ref.startsWith("refs/replace/")),
      "manual_history_unverified");
    const config=call(["config","--null","--get-regexp","^(core|diff|extensions|submodule|log)\\."],true);
    return {tips,key:digest(JSON.stringify([root,dir,digest(config)]))};
  }
  const batchHistory=workers.length>1 && present(join(root,".git"));
  let repo,parents,rawBatch;
  const trees=new Map();
  function call(args,binary=false,input) {
    // Never cache HEAD, a branch, a path, or a failed resolution. Resolve
    // only exact object names in this proof's guarded, already-read graph.
    if(parents && !binary && input===undefined && args.length===2 && args[0]==="rev-parse"){
      const ref=/^([0-9a-f]{40})\^(\{tree\})?$/.exec(args[1]);
      if(ref && ref[0]===args[1] && parents.has(ref[1])){
        const key=ref[1],first=parents.get(key)[0];
        if(ref[2]){
          objects.add(key+":");
          return trees.get(key);
        }
        if(parents.has(first))return first;
      }
    }
    if(batchHistory && !binary && input===undefined && args.length===4 &&
      args[0]==="merge-base" && args[1]==="--is-ancestor" && sha(args[2]) && sha(args[3])){
      if(!parents){
        repo ??= repository();
        const roots=new Set([tip.head]);
        for(const row of rows){
          if(!workers.includes(row.id) || !text(row.project_root) || native(row.project_root)!==root)continue;
          const checkpoint=row.released_branch ? releasedCheckpoint(row) : repo.tips.get("refs/heads/worker/"+row.id);
          if(sha(checkpoint))roots.add(checkpoint);
        }
        parents=commitEdges(read,[...roots],trees);
      }
      if(reaches(parents,args[3],args[2]))return "";
    }
    return read(args,binary,input);
  }
  function manual(id,m,row) {
    // An out-of-batch ref was not enumerated. Its absence from the map
    // cannot be used as proof that a retired branch is still absent.
    if (!workers.includes(id) || !present(join(root,".git"))) {
      requireProof(workerCheckpoint(call,row ?? {id})===m.worker,"manual_evidence_mismatch");
      return verifyManualDelta(call,m);
    }
    repo ??= repository();
    const ref="refs/heads/worker/"+id;
    const current=repo.tips.get(ref);
    if (row?.released_branch) {
      requireProof(releasedCheckpoint(row)===m.worker && (!current || current===m.worker),"manual_evidence_mismatch");
    } else requireProof(current===m.worker,"manual_evidence_mismatch");
    refs.set(ref,current);
    const key=JSON.stringify([repo.key,m.base,m.worker,m.head]);
    const known=pending.get(key) ?? deltas.get(key);
    if(!known && rawBatch===undefined && batchHistory){
      const pairs=new Set();
      for(const candidate of rows){
        if(!workers.includes(candidate.id) || !text(candidate.project_root) ||
          native(candidate.project_root)!==root)continue;
        const base=candidate.base_commit,head=candidate.landed_head;
        const worker=candidate.released_branch ? releasedCheckpoint(candidate) :
          repo.tips.get("refs/heads/worker/"+candidate.id);
        if(!sha(base) || !sha(worker) || !sha(head) ||
          deltas.has(JSON.stringify([repo.key,base,worker,head])))continue;
        pairs.add(worker+" "+base);
        pairs.add(head+" "+base);
      }
      try { rawBatch=readDeltas(read,pairs); } catch { rawBatch=null; }
    }
    const delta=known ?? manualDelta(call,m,rawBatch);
    pending.set(key,delta);
    for (const object of delta.objects) objects.add(object);
    return delta.paths;
  }
  function finish() {
    if (repo && objects.size) {
      const list=[...objects];
      const available=call(["cat-file","--batch-check=%(objectname) %(objecttype)"],false,list.join("\n")+"\n");
      const lines=available.split(/\r?\n/);
      requireProof(lines.length===list.length && lines.every((line,i)=>{
        const [id,type]=line.split(" ");
        const commit=list[i].endsWith(":") ? list[i].slice(0,-1) : null;
        if(trees.has(commit))requireProof(id===trees.get(commit),"manual_object_unavailable");
        return sha(id) && (list[i].includes(":") ? type==="tree" : id===list[i] && ["blob","commit"].includes(type));
      }),"manual_object_unavailable");
    }
    if(repo){
      const current=repository();
      requireProof(current.key===repo.key,"manual_history_changed");
      for (const [name,value] of refs) requireProof(current.tips.get(name)===value,"manual_evidence_mismatch");
    }
    const after=projectTip(root,io);
    requireProof(tip.head===after.head && tip.branch===after.branch,"landing_head_changed");
    for (const [key,delta] of pending) deltas.set(key,delta);
  }
  return {...tip,call,manual,finish};
}

// Local to a single proof. A bounded read is an accelerator, never a cutoff:
// if either commit or any connecting edge is outside it, ask Git directly.
function commitEdges(read,roots,trees) {
  const output=read(["rev-list","--no-commit-header","--format=%H%x20%T%x20%P","--max-count=4096","--stdin"],
    false,roots.join("\n")+"\n");
  const edges=new Map();
  for(const line of output.split(/\r?\n/)){
    const [id,tree,...parents]=line.trimEnd().split(" ");
    requireProof(sha(id) && sha(tree) && parents.every(sha) && !edges.has(id),"landing_git_unverified");
    edges.set(id,parents);
    trees.set(id,tree);
  }
  return edges;
}

function reaches(edges,tip,base) {
  if(!edges.has(base) || !edges.has(tip))return false;
  const pending=[tip],seen=new Set();
  while(pending.length){
    const id=pending.pop();
    if(id===base)return true;
    if(seen.has(id))continue;
    seen.add(id);
    for(const parent of edges.get(id)??[])pending.push(parent);
  }
  return false;
}

// Manual integration copies the checkpoint's net change, not its commit.
// Compare trees at the recorded landing, never the later tip or a worktree.
export function verifyManualDelta(call,{base,worker,head},objectsOnly=false) {
  const delta=manualDelta(call,{base,worker,head});
  return objectsOnly ? delta.objects : delta.paths;
}

// Ask Git for cold worker and landed deltas together. Keep the name-only
// check, exact path check, first-parent log, ref and object fences. A clipped
// stream, odd filename or missing pair falls back to the ordinary Git reads.
function readDeltas(read,pairs) {
  const result=new Map();
  if(pairs.size<2)return result;
  const data=read(["--literal-pathspecs","diff-tree","--stdin","--always","-r","-z",
    "--no-renames","--no-ext-diff","--ignore-submodules=none","--raw","--no-abbrev"],
    true,[...pairs].join("\n")+"\n");
  const raw=data.toString("utf8");
  if(!raw.endsWith("\0") || !Buffer.from(raw).equals(data))return null;
  const fields=raw.slice(0,-1).split("\0");
  let i=0;
  for(const pair of pairs){
    if(fields[i++]!==pair.slice(0,40))return null;
    const changes=new Map();
    while(fields[i]?.startsWith(":")){
      const record=fields[i++],path=fields[i++];
      if(!/^:\d{6} \d{6} [a-f0-9]{40} [a-f0-9]{40} [ADMT]$/.test(record) ||
        !path || changes.has(path))return null;
      changes.set(path,record+"\0"+path+"\0");
    }
    result.set(pair,changes);
  }
  return i===fields.length ? result : null;
}

function batchedRaw(changes,paths) {
  if(!changes)return null;
  if(!paths)return Buffer.from([...changes.values()].join(""));
  // Directory/file transitions and unusual pathspec semantics stay on
  // the ordinary path. Never ignore a descendant of a selected path.
  const wanted=new Set(paths),out=[];
  for(const [name,record] of changes){
    if(wanted.has(name))out.push(record);
    else if(paths.some(p=>name.startsWith(p+"/") || p.startsWith(name+"/")))return null;
  }
  return Buffer.from(out.join(""));
}

function manualDelta(call,{base,worker,head},rawBatch) {
  requireProof(base!==worker && base!==head,"empty_manual_delta");
  call(["merge-base","--is-ancestor",base,worker]);
  call(["merge-base","--is-ancestor",base,head]);
  const diff=["--literal-pathspecs","diff","--no-renames","--no-ext-diff","--ignore-submodules=none","-z"];
  const names=call([...diff,"--name-only",base,worker],true);
  const list=names.toString("utf8");
  requireProof(names.length>1 && names.at(-1)===0 && Buffer.from(list).equals(names),"invalid_manual_paths");
  const paths=list.slice(0,-1).split("\0");
  requireProof(new Set(paths.map(path=>path.toLowerCase())).size===paths.length &&
    paths.every(path=>[...path].every(c=>c.charCodeAt(0)>=32) && !/[\\:\x7f*"<>?|\ufffd]/.test(path) &&
      path.split("/").every(part=>part && !/[. ]$/.test(part) &&
        !/^(?:\.git|con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part))),"invalid_manual_paths");

  const raw=[...diff,"--raw","--no-abbrev",base];
  const delta=batchedRaw(rawBatch?.get(worker+" "+base)) ?? call([...raw,worker],true);
  const fields=delta.toString("utf8").split("\0");
  requireProof(fields.length===2*paths.length+1 && fields.at(-1)==="" &&
    Buffer.from(fields.join("\0")).equals(delta),"incomplete_manual_delta");
  const validSide=(mode,id,missing)=>missing ? mode==="000000" && /^0{40}$/.test(id) :
    /^(100644|100755|120000|160000)$/.test(mode) && sha(id);
  const objects=new Set([base,worker,head,base+":",worker+":",head+":"]);
  for (const [index,path] of paths.entries()) {
    const entry=/^:(\d{6}) (\d{6}) ([a-f0-9]{40}) ([a-f0-9]{40}) ([ADMT])$/.exec(fields[2*index]);
    requireProof(entry && fields[2*index+1]===path,"invalid_manual_delta");
    const [,oldMode,newMode,oldId,newId,status]=entry;
    requireProof(validSide(oldMode,oldId,status==="A") && validSide(newMode,newId,status==="D") &&
      (oldId!==newId || oldMode!==newMode),"invalid_manual_delta");
    if (oldMode!=="000000" && oldMode!=="160000") objects.add(oldId);
    if (newMode!=="000000" && newMode!=="160000") objects.add(newId);
    for (let end=path.indexOf("/");end!==-1;end=path.indexOf("/",end+1)) {
      const dir=path.slice(0,end);
      if (status!=="A") objects.add(base+":"+dir);
      if (status!=="D") {
        objects.add(worker+":"+dir);
        objects.add(head+":"+dir);
      }
    }
  }
  const landed=batchedRaw(rawBatch?.get(head+" "+base),paths) ?? call([...raw,head,"--",...paths],true);
  requireProof(delta.equals(landed),"manual_delta_mismatch");
  const last=call(["--literal-pathspecs","log","-1","--first-parent","--format=%H",base+".."+head,"--",...paths]);
  requireProof(last===head,"manual_head_mismatch");
  return {objects,paths:Object.freeze(paths)};
}

// A missing branch is not proof of cleanup. Only the supervisor's receipt for
// this exact delivery permits reading its immutable checkpoint instead.
function releasedCheckpoint(row) {
  const record=parse(row.released_branch);
  const tip=record?.worker_head;
  requireProof(record?.type==="supervisor.branch_removed" && record.run===row.run_count &&
    record.task_id===row.id && record.branch==="worker/"+row.id && record.head===row.landed_head &&
    record.landed_at===row.landed_at && record.target_branch===row.landed_branch &&
    record.base===row.base_commit && sha(tip) && tip!==row.base_commit,"checkpoint_receipt");
  return tip;
}

export function workerCheckpoint(call,row) {
  const ref="refs/heads/worker/"+row.id;
  if (!row.released_branch) return call(["rev-parse",ref]);
  const tip=releasedCheckpoint(row);
  const current=call(["for-each-ref","--format=%(objectname)",ref]);
  requireProof((!current || current===tip) && call(["rev-parse","--verify",tip+"^{commit}"])===tip,
    "checkpoint_changed");
  call(["merge-base","--is-ancestor",row.base_commit,tip]);
  return tip;
}

export function verifyPatch(call,row,p,paths) {
  const base=row.base_commit;
  const original=p.already_landed;
  const checkpoint=workerCheckpoint(call,row);
  requireProof(sha(checkpoint) && checkpoint!==base && Array.isArray(original) &&
    original.every(sha) && original.at(-1)===checkpoint && !p.uncommitted &&
    new Set(original).size===original.length && paths?.length,"patch_checkpoint");
  const diff=["--literal-pathspecs","diff","--no-renames","--no-ext-diff","--ignore-submodules=none",
    "-z","--raw","--no-abbrev"];
  const delta=(from,to)=>call([...diff,from,to],true);
  const scoped=(from,to)=>call([...diff,from,to,"--",...paths],true);
  const changes=[];
  let last=base;
  for (const commit of original) {
    requireProof(call(["show","-s","--format=%P",commit])===last,"patch_history");
    const change=delta(last,commit);
    requireProof(change.length && change.at(-1)===0 && change.equals(scoped(last,commit)),"patch_scope");
    changes.push(change);
    last=commit;
  }
  // Search only the ancestry interval. A second write in scope, even a
  // subsequent revert, is not evidence of a one-to-one mapping.
  const targets=call(["rev-list","--reverse","--topo-order","--ancestry-path",base+".."+p.head]).split("\n");
  last=base;
  let index=0;
  for (const target of targets) {
    requireProof(sha(target),"patch_target");
    const parent=call(["show","-s","--format=%P",target]);
    requireProof(sha(parent),"patch_ambiguous");
    if (!scoped(parent,target).length) continue;
    requireProof(index<changes.length && delta(parent,target).equals(changes[index++]),"patch_delta");
    call(["merge-base","--is-ancestor",last,parent]);
    last=target;
  }
  requireProof(index===changes.length && last===p.head &&
    scoped(base,checkpoint).equals(scoped(base,p.head)),"patch_incomplete");
  return checkpoint;
}

function recordedLanding(auth,queue,task,data,link) {
  const row=identity(auth,queue,task,data);
  const {id,landed_at,landed_head:head,landed_branch:branch,run_count:run}=row;
  const prior=Math.max(task.result?.run ?? 0,task.run ?? 0,task.run_count ?? 0);
  const stale=!auth.independentFlow && task.status==="blocked" && task.phase==="blocked" &&
    task.worker_id===id && task.run===run && prior===run && task.base_commit===row.base_commit &&
    task.result?.workerId===id && task.result.run===run && task.result.ok===false &&
    task.result.blocked===true && task.result.error==="acceptance_stale_base" &&
    task.result.acceptance?.stale===true && task.result.acceptance.run===run &&
    task.result.acceptance.status==="passed" && task.result.acceptance.passed===true &&
    // finish() mirrors the stale reason on the task; an inherited host
    // may only have the nested copy. Reject any disagreement or lost send.
    task.result.acceptance.configured===true && (!task.error || task.error===task.result.error) &&
    !task.issuance_unknown && !task.result.issuance_unknown;
  requireProof(["done","running","blocked","failed","landed"].includes(task.status) &&
    (!["blocked","failed"].includes(task.status) || prior>0 && prior<run || stale) &&
    [false,0].includes(row.claimed) && row.owner_pid==null && row.claim_owner_pid==null &&
    (row.claim_count===undefined || row.claim_count===0) && !/rework|hold|queued|running|retry|coding/i.test(row.phase) &&
    landed_at && sha(head) && text(branch) && (!task.landed_head || task.landed_head===head) &&
    (!task.landed_branch || task.landed_branch===branch),"landing_unverified");
  const acceptance=verdict(task,row);
  const events=data.events.filter(e=>e.task_id===id && e.run_id==="run-"+id+"-"+run);
  const records=events.filter(e=>e.actor==="supervisor" && e.event_type==="supervisor.landed");
  requireProof(records.length===1 && records[0].id && !events.some(e=>e.actor==="lead" &&
    (["lead.escalated","lead.hold"].includes(e.event_type) || (e.event_type==="lead.rework" &&
      !(auth.independentFlow && link?.worker_id===id && link.run===run && link.event_id===e.id)))),
    "landing_event_unverified");
  const event=records[0],p=decoded(event.payload);
  if (stale) {
    const host=events.filter(e=>e.actor==="supervisor" && e.event_type==="supervisor.acceptance");
    const envelope=decoded(host[0]?.payload ?? {});
    const {type,...receipt}=envelope;
    // Recovery of a lost process exit stores the original typed event.
    // Permit exactly that event or its ordinary body, never a different
    // event type, extra fields or an approximate match on checks.
    const stored=decoded(row.acceptance_results);
    const tested=p.integration;
    const automated=tested?.type==="supervisor.integration_tested" && tested.run===run &&
      tested.base===row.base_commit && tested.worker_head===p.worker_head && tested.candidate===head && tested.branch===branch &&
      sha(tested.tree) && sha(tested.parent) && sha(tested.worker_tree) && /^[0-9a-f]{64}$/.test(tested.report_sha256) &&
      /^[0-9a-f]{64}$/.test(tested.commands_sha256) && tested.checks===acceptance.checks.length &&
      events.some(e=>e.actor==="supervisor" && e.event_type==="supervisor.integration_tested" &&
        e.id>host[0]?.id && e.id<event.id && e.seq>host[0]?.seq && e.seq<event.seq && equal(decoded(e.payload),tested));
    requireProof(host.length===1 && type==="supervisor.acceptance" && (equal(receipt,stored) || equal(envelope,stored)) &&
      equal(acceptance.checks,task.result.acceptance.checks) && equal(acceptance.commands,task.result.acceptance.commands) &&
      (automated || events.some(e=>e.actor==="lead" && e.event_type==="lead.review_ok" && e.id>host[0].id && e.id<event.id &&
        e.seq>host[0].seq && e.seq<event.seq)),"stale_landing_unverified");
  }
  if (auth.independentFlow) requireProof(Number.isSafeInteger(event.id) && event.id>0 &&
    Number.isSafeInteger(event.seq) && event.seq>0 &&
    events.every(e=>e===event || e.seq!==event.seq && e.id!==event.id) &&
    (!link || ["git_land","patch_equivalent"].includes(p.source) && event.seq>link.seq),"landing_event_unverified");
  requireProof(["supervisor.landed","landed"].includes(p.type) && p.head===head && p.branch===branch &&
    p.landed_at===landed_at && native(p.target)===native(row.project_root) &&
    (["git_land","manual_integration"].includes(p.source) ||
      p.source==="patch_equivalent" && auth.independentFlow && link?.worker_id===id && link.run===run),
    "landing_payload_mismatch");
  return {row,p,proof:{id:task.id,worker_id:id,run,landed_head:head,landed_branch:branch,landed_at,
    event_id:event.id,base_commit:row.base_commit,acceptance}};
}

function verifyLandingTree(task,{row,p,proof},io,project) {
  const {worker_id:id,run,landed_head:head,landed_branch:branch}=proof;
  const tip=project ?? projectTip(task.cwd,io);
  requireProof(tip.branch===branch,"landing_branch_mismatch");
  const {call}=tip;
  if (p.source==="patch_equivalent") verifyPatch(call,row,p,task.owned_paths);
  if (p.source==="manual_integration") {
    const m=p.manual_integration;
    requireProof(m?.run===run && sha(m.worker) && m.base===row.base_commit && m.head===head &&
      typeof m.evidence==="string" && m.evidence.trim() && m.acceptance==="passed" && Array.isArray(p.already_landed) &&
      p.already_landed.every(sha) && p.already_landed.at(-1)===m.worker,"manual_evidence_mismatch");
    if (tip.manual) tip.manual(id,m,row);
    else {
      requireProof(workerCheckpoint(call,row)===m.worker,"manual_evidence_mismatch");
      verifyManualDelta(call,m);
    }
  }
  call(["merge-base","--is-ancestor",head,tip.head]);
  if (!tip.finish) requireProof(call(["rev-parse","HEAD"])===tip.head && call(["branch","--show-current"])===branch,
    "landing_head_changed");
  return proof;
}

export function landing(auth,queue,task,data,io,project,link) {
  return verifyLandingTree(task,recordedLanding(auth,queue,task,data,link),io,project);
}

export function absent(pid) {
  try { process.kill(pid,0); return false; }
  catch (error) { return error.code==="ESRCH" ? true : undefined; }
}

export function deadLock(lock,io) {
  const old=read(lock);
  requireProof(exact(old,["pid","token"]) && Number.isSafeInteger(old.pid) && old.pid>0 &&
    /^[\da-f-]{36}$/.test(old.token) && (io.absent ?? absent)(old.pid)===true &&
    equal(old,read(lock)),"dispatcher_lock_exists");
  return old;
}

function start(file,ticket,failed) {
  const child=spawn(process.execPath,[fileURLToPath(new URL("./queue-owner.mjs",import.meta.url)),
    "--queue",file,"--handoff",ticket],{detached:true,windowsHide:true,stdio:"ignore",shell:false});
  child.once("error",failed);
  child.unref();
  return child.pid;
}

export function signal(auth,event,io) {
  return dispatchSignal(auth,event,io);
}

export function resumeApproval(auth,event,io,recovery,confirm) {
  requireProof(event.kind==="approval" && recovery.id===event.id &&
    event.versionHash===auth.versionHash && typeof confirm==="function","invalid_handoff");
  return dispatchSignal(auth,event,io,{recovery,confirm});
}

function dispatchSignal(auth,event,io,resume) {
  const {file,versionHash}=auth;
  const dir=privateDir(file+".wake");
  const record={...event,versionHash};
  const key=digest(JSON.stringify(record));
  const pending=join(dir,key+".pending");
  const claim=file+".starting",lock=file+".dispatcher.lock";
  const ticket=randomUUID();
  const request={ticket,key,versionHash,pid:process.pid};
  if (resume) request.recovery=resume.recovery;
  const launch=queueGate(file,()=>{
    requireProof(permission(file).versionHash===versionHash,"wake_changed");
    if (resume) resume.confirm();
    else if (present(join(dir,key+".consumed"))) return false;
    else if (!present(pending)) {
      const tmp=join(dir,ticket+".tmp");
      writeFileSync(tmp,JSON.stringify(record),{flag:"wx",mode:0o600});
      renameSync(tmp,pending);
    }
    // The event belongs to the epoch, not either inbox. A committed
    // successor will scan it even if neither dispatcher has a lock yet.
    if (present(file+".dispatcher.transfer")) return false;
    if (present(lock)) {
      const owner=read(lock);
      requireProof(Number.isSafeInteger(owner.pid) && owner.pid>0 && /^[\da-f-]{36}$/.test(owner.token),"invalid_lock");
      if ((io.absent ?? absent)(owner.pid)!==true) {
        if (resume) return false;
        const inbox=file+".refill-"+owner.token;
        if (present(inbox)) writeFileSync(join(canonical(inbox,true),ticket+".landed"),"",{flag:"wx"});
        return false;
      }
      deadLock(lock,io);
    }
    if (present(claim)) {
      const current=read(claim);
      if (!Number.isSafeInteger(current.pid) || current.pid<=0 || (io.absent ?? absent)(current.pid)!==true) return false;
      if (resume) {
        resume.confirm();
        requireProof(equal(current,read(claim)),"dispatcher_changed");
      }
      renameSync(claim,join(dir,ticket+".abandoned"));
    }
    writeFileSync(claim,JSON.stringify(request),{flag:"wx",mode:0o600});
    return true;
  });
  if (!launch) return !resume && !present(join(dir,key+".consumed"));
  const failed=()=>clearStart(file,ticket);
  try {
    const pid=(io.start ?? start)(file,ticket,failed);
    if (pid===false) throw Error("start_failed");
    if (Number.isSafeInteger(pid) && pid>0) queueGate(file,()=>{
      if (present(claim) && equal(read(claim),request)) {
        const tmp=join(dir,ticket+".pid");
        writeFileSync(tmp,JSON.stringify({...request,pid}),{flag:"wx"});
        renameSync(tmp,claim);
      }
    });
    return true;
  } catch { failed(); return false; }
}

export function clearStart(file,ticket) {
  queueGate(file,()=>{
    const path=file+".starting";
    if (present(path) && read(path).ticket===ticket) unlinkSync(path);
  });
}

export function pendingEvents(auth) {
  const dir=privateDir(auth.file+".wake");
  const events=[];
  for (const name of readdirSync(dir)) {
    if (!/^[a-f0-9]{64}\.pending$/.test(name)) continue;
    const path=join(dir,name);
    const record=read(path);
    if (record.versionHash===auth.versionHash && name===digest(JSON.stringify(record))+".pending")
      events.push({path,record,key:name.slice(0,64)});
  }
  return events;
}

function landingRecord({worker_id,event_id,run,landed_head}) {
  return {kind:"land",worker_id,event_id,run,landed_head};
}

// Reconciliation can observe a land before the CLI hook, or without it.
// Both paths acknowledge the same durable identity after the owner saves.
export function consumeLanding(auth,proof,owner) {
  const bytes=JSON.stringify({...landingRecord(proof),versionHash:auth.versionHash});
  const prefix=join(auth.file+".wake",digest(bytes));
  const consumed=prefix+".consumed";
  if (present(consumed)) return;
  queueGate(auth.file,()=>{
    owner.check();
    if (present(prefix+".pending")) renameSync(prefix+".pending",consumed);
    else writeFileSync(consumed,bytes,{flag:"wx",mode:0o600});
  });
}

// Only suppress a repeated notification. A receipt is not proof for admitting a child
// or changing queue state: both continue to require a fresh verification of the tree.
function acknowledged(auth,proof) {
  const bytes=Buffer.from(JSON.stringify({...landingRecord(proof),versionHash:auth.versionHash}));
  const prefix=join(auth.file+".wake",digest(bytes));
  const path=prefix+".consumed";
  if (present(prefix+".pending") || !present(path)) return false;
  try {
    return readFileSync(canonical(path)).equals(bytes) && permission(auth.file).versionHash===auth.versionHash;
  } catch { return false; }
}

function landingNotice(auth,id,io,skipAcknowledged) {
  const queue=activeQueue(auth);
  const task=queue.tasks.find(t=>workerId(t)===id);
  requireProof(task,"worker_not_found");
  const recorded=recordedLanding(auth,queue,task,facts(auth,[id],io));
  if (skipAcknowledged && acknowledged(auth,recorded.proof)) return null;
  return landingRecord(verifyLandingTree(task,recorded,io));
}

export function landEvent(auth,id,io) {
  return landingNotice(auth,id,io,false);
}

export function notifyOptIn(dir,names,id,io) {
  const matches=[];
  const registrations=names.filter(name=>name.endsWith(".wake.json"));
  for (const name of registrations) {
    try {
      const auth=permission(join(dir,name.slice(0,-10)));
      const event=landingNotice(auth,id,io,registrations.length===1);
      if (!event) return 0;
      matches.push({auth,event});
    } catch { continue; } // Invalid or unavailable evidence is never a wakeup.
  }
  if (matches.length!==1) return 0;
  const {auth,event}=matches[0];
  try {
    requireProof(equal(event,landEvent(auth,id,io)),"landing_changed");
    return Number(signal(auth,event,io));
  } catch { return 0; }
}
