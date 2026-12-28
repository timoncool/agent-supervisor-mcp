import { readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { canonical, native, parse, present, verdict, workerId } from "../../_as/queue-wake.mjs";
import { requireProof, validId } from "../../_as/deferred-admission.mjs";
import { verifiedChecks } from "./studio-wave.js";
import { hex, sorted, list, fold, overlaps, inside, architecture } from "./queue-input.js";
import { git, delta, worktrees } from "./queue-git.js";
import { intersects, targetScope, rowScope, commandScope, packageScope } from "./queue-scope.js";

export function activity(view,lookupActivity) {
  const rows=new Map();
  const projects=new Set(view.auth.bindings.map(pair=>native(pair.cwd)));
  for (const row of view.portfolio.workers) projects.add(native(row.project_root));
  for (const cwd of projects) {
    requireProof(isAbsolute(cwd) && resolve(cwd)===cwd,"activity_unknown");
    for (const sql of lookupActivity(cwd,true)) {
      requireProof(validId(sql.id) && native(sql.project_root)===cwd && !rows.has(sql.id),"activity_unknown");
      const row=view.portfolio.workers.find(w=>w.id===sql.id);
      const running=["running","queued","starting"].includes(sql.status) || sql.claim_count!==0 ||
        sql.claimed || sql.claim_owner_pid!=null || ["pending","running"].includes(sql.check_status);
      if (row) {
        requireProof(native(row.project_root)===cwd && ["session_id","session_policy_revision","run_count","base_commit","status",
          "phase","exit_code","claimed","acceptance","acceptance_results"].every(k=>sql[k]===row[k]) &&
          sql.claim_count===Number(Boolean(row.claimed)) &&
          sql.claim_owner_pid===row.claim_owner_pid && (!row.claimed || hex(sql.claim_key)),"activity_changed");
        rows.set(row.id,sql);
      } else requireProof(!running,"unknown_writer");
    }
  }
  requireProof(view.portfolio.workers.every(row=>rows.has(row.id)),"activity_missing");
  return rows;
}

function dependenciesOf(view,members) {
  const {tasks,flow}=view;
  const visited=new Set(),visiting=new Set();
  function dependencies(task) {
    requireProof(task && !visiting.has(task.id),"dependency_cycle");
    if (visited.has(task.id)) return;
    visiting.add(task.id);
    if (!members.has(task.id)) {
      const proof=view.receipt(task);
      requireProof(task.status==="landed" && proof.landed_head===task.landed_head &&
        !flow.reservations.some(r=>r.id===task.id),"dependency_unverified");
    }
    for (const id of [...(task.depends_on ?? []),...(task.integration_depends_on ?? [])])
      dependencies(tasks.find(t=>t.id===id));
    visiting.delete(task.id);
    visited.add(task.id);
  }
  return dependencies;
}

export function verifyMembers(view,rows,doc,state,after,expected) {
  const {tasks,flow,portfolio}=view;
  const commands=[],reads=[],included=new Set(),members=new Set(doc.members.map(m=>m.id));
  const roots=new Set();
  const receipts=[],contracts=[];
  const dependencies=dependenciesOf(view,members);
  for (const member of doc.members) {
    const task=tasks.find(t=>t.id===member.id);
    requireProof(task && task.status==="done" && native(task.cwd)===doc.cwd && !task.followup_of &&
      !task.error && task.result?.ok===true && task.result.run===member.run &&
      workerId(task)===member.worker_id && !portfolio.invalid.includes(task.id) &&
      !portfolio.excluded.includes(task.id),"candidate_unverified");
    dependencies(task);
    const {row,result}=view.inspect(task);
    const sql=rows.get(row.id);
    requireProof(row.base_commit===member.base_commit && row.run_count===member.run &&
      row.session_id===doc.session_id && row.session_policy_revision===doc.policy_revision &&
      !row.claimed && !sql.claim_count && !row.claim_owner_pid && !row.attention_reason &&
      result.exit_code===0 && result.acceptance && (!result.base_commit || result.base_commit===member.base_commit) &&
      !portfolio.claims.some(c=>c.worker_id===row.id || c.id===task.id),"candidate_busy");
    const acceptance=verdict(task,row,result.acceptance);
    requireProof(verifiedChecks({status:"completed",run_count:member.run,acceptance:task.result.acceptance},
      {acceptance}) && !portfolio.events.some(event=>event.task_id===row.id &&
      event.run_id==="run-"+row.id+"-"+member.run && ["lead.rework","lead.hold","lead.escalated"].includes(event.event_type)),
      "review_unverified");
    commands.push(...acceptance.commands);
    if (row.landed_at || row.landed_head) {
      requireProof(after && view.receipt(task).landed_head===doc.candidate.head,"receipt_mismatch");
      receipts.push(task.id);
    } else requireProof(!result.landed && [...flow.awaiting,...flow.integrating].some(r=>r.id===task.id &&
      r.worker_id===row.id && r.run===member.run && ["review_ok","awaiting_lead"].includes(r.reason)),
      "review_unverified");
    const tree=native(sql.worktree_path);
    const cleaned=after && row.landed_at && !present(tree);
    if (!cleaned) {
      const checkout=state.roots.get(tree);
      requireProof(canonical(tree,true)===tree && checkout?.head===member.checkpoint &&
        checkout.branch==="refs/heads/worker/"+row.id && !checkout.unavailable &&
        native(result.worktree_path)===tree,"member_checkout_changed");
    } else requireProof(expected && !state.roots.has(tree),"cleanup_unverified");
    const footprint=packageScope(view,task,row,sql,state,member,after ? state.changes : undefined,cleaned);
    for (const path of parse(sql.guard_policy).writableRoots) roots.add(native(path));
    contracts.push(footprint.contract);
    reads.push(...member.read_paths);
    if (!state.guarded || cleaned) {
      const ref="refs/heads/worker/"+row.id;
      requireProof(git(doc.cwd,["rev-parse","--verify",ref]).trim()===member.checkpoint,"checkpoint_changed");
      git(doc.cwd,["merge-base","--is-ancestor",member.base_commit,member.checkpoint]);
      if (member.base_commit!==doc.old.head) {
        git(doc.cwd,["merge-base","--is-ancestor",member.base_commit,doc.old.head]);
        git(doc.cwd,["diff","--quiet","--no-ext-diff",member.base_commit,doc.old.head,"--",
          ...member.owned_paths,...member.read_paths]);
      }
      const patch=delta(doc.cwd,member.base_commit,member.checkpoint,state.objects);
      for (const [path,change] of patch) {
        requireProof(!included.has(path) && member.owned_paths.some(p=>path===p || path.startsWith(p+"/")) &&
          equal(state.changes.get(path),change),"inclusion_mismatch");
        included.add(path);
      }
    }
  }
  requireProof(!expected || equal(contracts,expected),"contract_changed");
  const checks=doc.checks;
  for (const name of doc.documentation ?? []) {
    const change=state.changes.get(name);
    requireProof(!included.has(name) && change?.newMode==="100644" &&
      ["000000","100644"].includes(change.oldMode) && change.oldId!==change.newId,"documentation_mismatch");
    included.add(name);
  }
  requireProof((state.guarded || equal(sorted(included),doc.writes)) && equal(sorted(reads),doc.reads) &&
    checks.head===doc.candidate.head && checks.tree===doc.candidate.tree &&
    checks.independent===true && checks.final===true && list(checks.commands) &&
    commands.every(c=>checks.commands.includes(c)) &&
    verifiedChecks({status:"completed",run_count:checks.run,acceptance:checks},{acceptance:checks}),
    "control_checks_unverified");
  commandScope(checks.commands,new Set([...doc.reads,...doc.writes]),[...roots],doc.cwd);
  return {receipts,contracts};
}

export function isolation(view,rows,doc,state) {
  const target=targetScope(doc);
  const {flow,tasks,portfolio}=view;
  const active=[];
  const seen=new Set();
  for (const reservation of flow.reservations) {
    const task=tasks.find(t=>t.id===reservation.id);
    requireProof(task && reservation.known && !["claim","unmatched_spec","portfolio","unresolved_execution",
      "unmatched_worker","unverified_worker","excluded","unverified_followup"].includes(reservation.reason),
      "isolation_unknown");
    if (doc.members.some(m=>m.id===task.id)) continue;
    if (task.status==="landed" && reservation.reason!=="external_active") {
      if (intersects(target,rowScope(task))) view.receipt(task);
      continue;
    }
    if (reservation.reason==="followup_projection") {
      const parent=tasks.find(t=>workerId(t)===task.followup_of);
      requireProof(parent && !intersects(target,rowScope({...task,cwd:parent.cwd,
        owned_paths:reservation.owned_paths,read_paths:reservation.read_paths})),"projection_conflict");
      continue;
    }
    const live=["active_run","detached_checks","external_active"].includes(reservation.reason);
    if (!live) {
      requireProof(!intersects(target,rowScope(task)) &&
        ["awaiting_lead","review_ok","rework_requested","signed_followup","unverified_checks"].includes(reservation.reason) &&
        !portfolio.claims.some(c=>c.id===task.id),"reservation_conflict");
      continue;
    }
    requireProof(!intersects(target,rowScope(task)),"resource_conflict");
    if (native(task.cwd)===doc.cwd)
      requireProof(!doc.writes.some(architecture),"build_drain");
    requireProof(reservation.reason!=="external_active","external_unverified");
    const {row,result}=view.inspect(task);
    const sql=rows.get(row.id);
    const tree=canonical(native(sql.worktree_path),true);
    const cwd=native(task.cwd);
    requireProof(native(result.worktree_path)===tree && !inside(doc.cwd,tree) &&
      tree!==doc.cwd && !inside(tree,doc.cwd) && !seen.has(tree) &&
      !row.landed_head && !row.landed_at && !result.landed && !result.acceptance.stale &&
      (result.base_commit===undefined || result.base_commit===row.base_commit) &&
      (result.acceptance.run===undefined || result.acceptance.run===row.run_count) &&
      equal(result.acceptance.commands,parse(row.acceptance)) &&
      (reservation.reason==="active_run" ? row.status==="running" &&
        (row.claimed ? view.livePid(row.claim_owner_pid) : view.runningHost(sql,result)) :
        !row.claimed && result.acceptance.run===row.run_count &&
          (result.acceptance.status==="pending" || result.acceptance.status==="running" &&
            view.livePid(parse(sql.acceptance_results).supervisor_pid))),
      "checkout_unknown");
    seen.add(tree);
    const roots=cwd===doc.cwd ? state.roots : worktrees(cwd);
    const registered=roots.get(tree);
    const ref="refs/heads/worker/"+row.id;
    requireProof(registered && registered.head===row.base_commit && registered.branch===ref &&
      !registered.unavailable && [...roots.values()].filter(r=>r.branch===ref).length===1,
      "active_base_changed");
    const metadata=readFileSync(canonical(join(tree,".git")),"utf8").trim();
    const workerDir=native(metadata.slice(8));
    requireProof(metadata.startsWith("gitdir: ") && inside(join(cwd,".git","worktrees"),workerDir) &&
      canonical(workerDir,true)===workerDir &&
      native(readFileSync(canonical(join(workerDir,"gitdir")),"utf8").trim())===join(tree,".git") &&
      readFileSync(canonical(join(workerDir,"HEAD")),"utf8").trim()==="ref: "+ref,"checkout_unknown");
    const footprint=packageScope(view,task,row,sql,state);
    requireProof(!footprint.writes.some(path=>path===fold(doc.cwd) || fold(doc.cwd).startsWith(path+"/") ||
      overlaps(path,fold(join(doc.cwd,".git")))),"unsafe_writer");
    requireProof(!intersects(target,footprint),"shared_conflict");
    active.push({id:row.id,run:row.run_count,tree,base:row.base_commit,ref,footprint,
      ...(reservation.reason==="active_run" ? {pid:sql.pid,host:sql.run_host_pid} : {})});
  }
  return active;
}
