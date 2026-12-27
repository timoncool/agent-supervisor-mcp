import { createPublicKey, randomUUID, verify } from "node:crypto";
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { canonical, digest, native, parse, present, read, sha } from "../../_as/queue-wake.mjs";
import { requireProof, validId } from "../../_as/deferred-admission.mjs";
import { hex, exact, list, safeName, architecture, localPath, physical, bytesAt } from "./queue-input.js";
import { worktrees, gitState, applyFastForward } from "./queue-git.js";
import { intersects, targetScope, rowScope, linkSource } from "./queue-scope.js";
import { activity, verifyMembers, isolation } from "./queue-members.js";

export {applyFastForward,gitState} from "./queue-git.js";
export {intersects,commandScope} from "./queue-scope.js";

function signed(dir,name,hash,key) {
  const bytes=bytesAt(join(dir,name+".json"));
  const envelope=parse(bytes);
  requireProof(hex(hash) && digest(bytes)===hash && exact(envelope,"body signature") &&
    key.asymmetricKeyType==="ed25519" &&
    verify(null,Buffer.from(JSON.stringify(envelope.body)),key,Buffer.from(envelope.signature,"base64")),
    "control_unverified");
  return envelope.body;
}

function authorize(auth,entry) {
  const dir=canonical(auth.file+".integration-requests",true);
  const policy=bytesAt(join(dir,"control.json"));
  const authority=parse(policy);
  requireProof(exact(authority,"version queue policy_sha256 public_key") && authority.version===1 &&
    authority.queue===auth.file && authority.policy_sha256===auth.versionHash &&
    (!entry.authority || entry.authority===digest(policy)),"authority_changed");
  const key=createPublicKey(authority.public_key);
  const doc=signed(dir,entry.id,entry.hash,key);
  const pair=auth.bindings.find(b=>native(b.cwd)===doc.cwd);
  const docs=Object.hasOwn(doc,"documentation");
  requireProof(exact(doc,"version kind id queue epoch session_id policy_revision cwd branch old candidate members reads writes resources checks"+
      (docs ? " documentation" : "")) &&
    (!docs || equal(doc.documentation,["CHANGELOG.md"]) && doc.writes.includes("CHANGELOG.md")) &&
    doc.version===1 && doc.kind==="reserve" && doc.id===entry.id && doc.queue===auth.file &&
    doc.epoch===auth.epoch && pair && !pair.task_ids && pair.session_id===auth.primary_session_id &&
    pair.session_id===doc.session_id && pair.policy_revision===doc.policy_revision &&
    exact(doc.old,"head tree") && exact(doc.candidate,"head tree") &&
    [doc.old.head,doc.old.tree,doc.candidate.head,doc.candidate.tree].every(sha) &&
    safeName(doc.branch) && list(doc.reads) && list(doc.writes) && doc.writes.length &&
    doc.reads.concat(doc.writes).every(safeName) && list(doc.resources) &&
    Array.isArray(doc.members) && doc.members.length &&
    list(doc.members.map(m=>m.id)) && list(doc.members.map(m=>m.worker_id)) &&
    doc.members.every(m=>exact(m,"id worker_id run base_commit checkpoint approval_sha256 guard_sha256 read_paths owned_paths resources lane integration_depends_on") &&
      validId(m.id) && validId(m.worker_id) && sha(m.base_commit) && sha(m.checkpoint) &&
      hex(m.approval_sha256) && hex(m.guard_sha256) && Number.isSafeInteger(m.run) && m.run>0 &&
      [m.read_paths,m.owned_paths,m.resources,m.integration_depends_on].every(list) &&
      m.owned_paths.length && m.read_paths.concat(m.owned_paths).every(safeName)),"request_invalid");
  return {doc,authority:digest(policy),decision(hash) {
    const body=signed(dir,entry.id+".decision",hash,key);
    requireProof(["apply","cancel"].includes(body.kind) &&
      equal(body,{version:1,kind:body.kind,owner:entry.original_owner ?? entry.owner,lease:entry.original_lease ?? entry.lease,
        request_sha256:entry.hash,request:doc}),"decision_mismatch");
    return body.kind;
  }};
}

const terminal=entry=>["cancelled","finished"].includes(entry.phase);
const started=entry=>["intent","applied_waiting_receipts","uncertain"].includes(entry.phase);
const reason=error=>/^[a-z]+(?:_[a-z]+)+$/.test(error.message) ? error.message : "evidence_unavailable";

function openJournal(file,check) {
  const path=file+".integration-state";
  let bytes=present(path) ? bytesAt(path) : undefined;
  const entries=bytes ? parse(bytes) : [];
  const valid=id=>validId(id) && /^[a-z0-9_-]{1,80}$/.test(id) && id!=="control";
  requireProof(Array.isArray(entries) && list(entries.map(e=>e.id)) &&
    entries.every(e=>valid(e.id) && hex(e.hash) && hex(e.authority) && hex(e.owner) &&
      (terminal(e) || started(e) || e.phase==="reserved")),"integration_state_invalid");
  function current() {
    check();
    requireProof(bytes ? bytesAt(path).equals(bytes) : !present(path),"integration_state_changed");
  }
  function persist() {
    current();
    const next=Buffer.from(JSON.stringify(entries));
    const tmp=path+"."+randomUUID()+".tmp";
    writeFileSync(tmp,next,{flag:"wx",mode:0o600,flush:true});
    current();
    renameSync(tmp,path);
    bytes=next;
    current();
  }
  const pending=()=>entries.filter(e=>!terminal(e));
  const first=entry=>pending().find(e=>e.cwd===entry.cwd)===entry;
  const mutating=cwd=>pending().some(e=>e.cwd===cwd && started(e));
  return {entries,valid,current,persist,pending,first,mutating};
}

function dispatcherBlocks({pending,current,wake,file,assessments}) {
  function blocks(task) {
    if (!pending().length) return false;
    current();
    for (const entry of pending()) {
      try {
        const {doc}=authorize(wake.integrationView().auth,entry);
        const local=native(task.cwd)===doc.cwd;
        if (doc.members.some(m=>task.id===m.id || task.depends_on?.includes(m.id) ||
          task.integration_depends_on?.includes(m.id)) || local &&
          (doc.writes.some(architecture) || ["intent","uncertain"].includes(entry.phase) ||
           assessments.get(entry)?.wide)) return true;
        const candidate=rowScope(task);
        if (task.brief) {
          const plan=read(task.brief);
          for (const link of plan.workspace.setup?.links ?? []) {
            localPath(task.cwd,link.path);
            candidate.writes.push(physical(linkSource(task.cwd,link)));
          }
          for (const root of plan.sandbox.writable_roots ?? []) candidate.writes.push(physical(canonical(root,true)));
          for (const input of plan.context.files) candidate.reads.push(physical(localPath(native(task.cwd),input.path)));
          const approved=read(join(file+".approvals",task.id+".json"));
          for (const input of approved.refresh?.inputs ?? []) candidate.reads.push(physical(localPath(native(task.cwd),input.path)));
          for (const input of approved.read_paths ?? []) candidate.reads.push(physical(localPath(native(task.cwd),input)));
          for (const input of plan.read_paths ?? []) candidate.reads.push(physical(localPath(native(task.cwd),input)));
        }
        if (intersects(targetScope(doc),candidate)) return true;
      } catch { return true; }
    }
    return false;
  }
  return blocks;
}

function createAssessment({wake,current,first,paused,lookupActivity,baseHead,assessments}) {
  let lastEntry,objects;
  function assess(entry,after=false) {
    current();
    const view=wake.integrationView();
    const {doc}=authorize(view.auth,entry);
    requireProof(first(entry) && !paused(doc.cwd),"base_reserved");
    view.check();
    const rows=activity(view,lookupActivity);
    const state=gitState(doc,baseHead,after,lastEntry===entry ? objects : undefined);
    const {receipts,contracts}=verifyMembers(view,rows,doc,state,after,entry.contracts);
    const active=isolation(view,rows,doc,state);
    view.check();
    current();
    lastEntry=entry;
    objects=state.objects;
    return {doc,state,rows,active,receipts,contracts,view};
  }

  function evaluate(entry) {
    const previous=assessments.get(entry)?.active;
    try {
      const proof=assess(entry);
      for (const item of proof.active) {
        const prior=previous?.find(row=>row.id===item.id && row.run===item.run);
        if (prior) requireProof(prior.base===item.base && prior.tree===item.tree &&
          equal(prior.footprint,item.footprint) && (item.pid==null || prior.pid===item.pid && prior.host===item.host),
          "attempt_changed");
      }
      assessments.set(entry,{stage:"ready",evaluation:"verified",index:proof.state.index,active:proof.active});
      return proof;
    } catch (error) {
      const why=reason(error);
      assessments.set(entry,{stage:"draining",reason:why,evaluation:"held",active:previous,
        wide:!["resource_conflict","projection_conflict","shared_conflict","reservation_conflict","base_reserved"].includes(why)});
    }
  }

  function status(entry) {
    const info=assessments.get(entry);
    return {id:entry.id,owner:entry.owner,lease:entry.lease,request_sha256:entry.hash,
      stage:entry.phase==="reserved" ? info?.stage ?? "draining" : entry.phase,
      evaluation:info?.evaluation ?? entry.evaluation,reason:info?.reason,
      decision:entry.decision ? entry.phase==="cancelled" ? "cancel" : "apply" : "missing",
      receipts:info?.receipts,required:entry.ids.length};
  }
  return {evaluate,assess,status};
}

function applyRequest({current,paused,first,lookupActivity,persist,assessments,status,evaluate,markChanged,baseHead}) {
  return async function applyEntry(entry,view,authorization,sha256) {
    const action=authorization.decision(sha256);
    if (entry.phase!=="reserved") {
      requireProof(entry.decision===sha256,"decision_conflict");
      return status(entry);
    }
    view.check();
    if (action==="cancel") {
      requireProof(!entry.decision && authorize(view.auth,entry).decision(sha256)==="cancel","cancel_denied");
      entry.evaluation=assessments.get(entry)?.evaluation;
      Object.assign(entry,{phase:"cancelled",decision:sha256});
      persist();
      markChanged();
      return status(entry);
    }
    requireProof(assessments.get(entry)?.stage==="ready","not_ready");
    const proof=evaluate(entry);
    if (!proof) return status(entry);
    const {doc,state,rows,active,contracts}=proof;
    const guard=(after=false)=>{
      current();
      requireProof(!paused(doc.cwd) && first(entry) && authorize(view.auth,entry).decision(sha256)==="apply",
        "decision_changed");
      view.check();
      requireProof(equal(rows,activity(view,lookupActivity)),"activity_changed");
      const locked={...state,roots:worktrees(doc.cwd),guarded:true};
      verifyMembers(view,rows,doc,locked,after,contracts);
      requireProof(equal(active,isolation(view,rows,doc,locked)) &&
        equal(rows,activity(view,lookupActivity)),"activity_changed");
      view.check();
      requireProof(authorize(view.auth,entry).decision(sha256)==="apply","decision_changed");
      current();
    };
    guard();
    Object.assign(entry,{phase:"intent",decision:sha256,evaluation:"verified",index:state.index,
      old:doc.old,candidate:doc.candidate,branch:doc.branch,active,contracts});
    persist();
    markChanged();
    try {
      await applyFastForward(doc,state,guard);
      guard(true);
      const post=gitState(doc,baseHead,true,state.objects);
      requireProof(equal(active,isolation(view,rows,doc,post)),"active_changed");
      entry.phase="applied_waiting_receipts";
    } catch (error) {
      entry.phase="uncertain";
      assessments.set(entry,{reason:reason(error)});
    }
    persist();
    return status(entry);
  };
}

export function integrationControl({file,owner,check,wake,lookupActivity,paused,baseHead}) {
  const {entries,valid,current,persist,pending,first,mutating}=openJournal(file,check);
  const assessments=new Map();
  let changed=false;
  const blocks=dispatcherBlocks({pending,current,wake,file,assessments});
  const {evaluate,assess,status}=createAssessment({wake,current,first,paused,lookupActivity,baseHead,assessments});
  const applyEntry=applyRequest({current,paused,first,lookupActivity,persist,assessments,status,evaluate,baseHead,
    markChanged:()=>{changed=true;}});

  async function control(request) {
    try {
      current();
      const view=wake.integrationView();
      const {kind,id,lease,sha256}=request;
      const reserve=kind==="reserve-integration",apply=kind==="apply-integration";
      if (reserve || kind==="integration-status") {
        requireProof(valid(id) && exact(request,reserve ? "kind id sha256" : "kind id"),"invalid_request");
        let entry=entries.find(e=>e.id===id);
        if (!entry) {
          requireProof(reserve,"unknown_request");
          entry={id,hash:sha256,phase:"reserved",lease:randomUUID(),owner:owner.identity};
          const {doc,authority}=authorize(view.auth,entry);
          view.check();
          Object.assign(entry,{authority,cwd:doc.cwd,ids:doc.members.map(m=>m.id)});
          entries.push(entry);
          persist();
        }
        requireProof(!reserve || sha256===entry.hash,"request_reused");
        if (entry.phase==="reserved") evaluate(entry);
        return status(entry);
      }
      requireProof((apply || kind==="finish-integration") && exact(request,apply ? "kind lease sha256" : "kind lease") &&
        typeof lease==="string","invalid_request");
      const entry=entries.find(e=>e.lease===lease);
      requireProof(entry && entry.owner===owner.identity,"invalid_lease");
      const authorization=authorize(view.auth,entry);
      if (!apply) {
        requireProof(started(entry) || entry.phase==="finished","not_applied");
        if (entry.phase==="finished") return status(entry);
        const proof=assess(entry,true);
        requireProof(authorization.decision(entry.decision)==="apply","decision_changed");
        assessments.set(entry,{receipts:proof.receipts.length});
        if (proof.receipts.length===entry.ids.length) {
          proof.view.check();
          entry.phase="finished";
          persist();
          changed=true;
        }
        return status(entry);
      }
      return await applyEntry(entry,view,authorization,sha256);
    } catch (error) {
      current();
      return {error:"integration_"+reason(error)};
    }
  }

  return {
    control,blocks,mutating,
    reserved:id=>pending().some(e=>e.ids.includes(id)),
    pending:()=>pending().length>0,
    takeChange() { const result=changed; changed=false; return result; },
    refresh() {
      current();
      for (const entry of pending()) {
        if (entry.owner!==owner.identity) {
          if (started(entry)) {
            entry.original_owner=entry.original_owner ?? entry.owner;
            entry.original_lease=entry.original_lease ?? entry.lease;
          }
          entry.owner=owner.identity;
          entry.lease=randomUUID();
          persist();
        }
        if (entry.phase==="reserved" && assessments.get(entry)?.stage!=="ready") evaluate(entry);
      }
    }
  };
}
