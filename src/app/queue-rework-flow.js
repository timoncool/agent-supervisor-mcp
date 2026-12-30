import { isDeepStrictEqual as equal } from "node:util";
import { dependencyIds } from "./studio-wave.js";
import { present, positive, revision, single, unique, live, workerId, names, directory, scope,
  conflicts, worker, externalAttempt, classify, signedChild, proven, quiet } from "./queue-rework-evidence.js";
export { runtimeAttempt, externalAttempt } from "./queue-rework-evidence.js";

// Map each key to its only row, or to undefined when it is ambiguous.
// Register both worker aliases once per task, even when they agree.
function singleIndex(rows, keys) {
  const index = new Map();
  for (const row of rows) {
    for (const key of new Set(keys(row))) index.set(key, index.has(key) ? undefined : row);
  }
  return index;
}

function indexTasks(queue, facts) {
  const sessions = unique(facts.sessions);
  const primary = single(sessions.filter(s => s.id === facts.session_id));
  const primaryValid = present(primary?.id) && revision(primary.policy_revision) &&
    (queue.session_id === undefined || queue.session_id === primary.id) &&
    (queue.session_policy_revision === undefined || queue.session_policy_revision === primary.policy_revision);
  const linked = present(facts.linked_session_id) && facts.linked_session_id !== facts.session_id
    ? single(sessions.filter(s => s.id === facts.linked_session_id)) : undefined;
  const workers = unique(facts.workers).map(worker);
  const workerRows = singleIndex(workers, row => [row.id]);
  const registrations = singleIndex(queue.tasks, task => [task.id]);
  const assignments = singleIndex(queue.tasks, task => [workerId(task), task.result?.workerId]);
  const events = unique(facts.events);
  const claims = unique(facts.claims);
  const bases = unique(facts.bases);
  const approvals = unique(facts.followups);
  const proofs = unique(facts.integrations);
  const baseFor = cwd => single(bases.filter(base => directory(base.cwd) === cwd));
  const byId = new Map();
  const used = new Set();
  const parked = new Set();
  const seat = (id, worker_id, run) => JSON.stringify(worker_id ? [worker_id, run] : [null, id]);
  const entries = queue.tasks.map(task => {
    const { id } = task;
    const linkedTask = sessions.some(s => s.id === facts.linked_session_id &&
      Array.isArray(s.task_ids) && s.task_ids.includes(id));
    const session = linkedTask ? linked : primary;
    const sessionValid = primaryValid && revision(session?.policy_revision) &&
      (!linkedTask || names(session.task_ids));
    const worker_id = workerId(task);
    const row = worker_id && workerRows.get(worker_id);
    const run = row?.run_count ?? task.run ?? task.result?.run ?? null;
    const footprint = scope(task);
    const related = claims.filter(c => c.id === id || (worker_id && c.worker_id === worker_id));
    const duplicate = registrations.get(id) !== task || (worker_id && assignments.get(worker_id) !== task);
    const excluded = task.manual_check === true || task.excluded === true || facts.excluded.includes(id);
    const fresh = ["deferred", "pending"].includes(task.status) && worker_id == null && !task.result &&
      !task.started_at && task.run == null && !related.length;
    const external = excluded && sessionValid && !linkedTask && !duplicate && !facts.invalid?.includes(id) &&
      externalAttempt(queue, task, facts);
    const retired = external === "external_landed" && !related.length;
    let state;
    if (external && !related.length) state = { reason: external, occupied: external === "external_active",
      parked: external === "external_testing" };
    else if (worker_id) state = classify(task, row, session, events, related);
    else if (fresh) state = { reason: "candidate" };
    else state = { reason: "unresolved_execution", occupied: !related.length &&
      (["running", "issuing"].includes(task.status) || task.result?.issuance_unknown === true ||
       (!excluded && (task.started_at || task.status === "done"))) };
    if (state.occupied) used.add(seat(id, worker_id, run));
    if (state.parked) parked.add(seat(id, worker_id, run));
    if (!present(id) || duplicate || excluded || !sessionValid || !footprint.known ||
        (task.session_id !== undefined && task.session_id !== session?.id) ||
        (task.session_policy_revision !== undefined && task.session_policy_revision !== session?.policy_revision))
      state = { reason: external && (!related.length || external === "external_active") ? external :
        excluded ? "excluded" : "unverified_registration" };
    const reserve = !fresh && (!excluded || worker_id || related.length || task.started_at ||
      task.result?.issuance_unknown || ["running", "issuing"].includes(task.status));
    const entry = { task, id, worker_id: worker_id ?? null, run, row, scope: footprint, state, fresh, reserve, retired };
    if (!duplicate) byId.set(id, entry);
    return entry;
  });
  return { byId, entries, used, parked, seat, workers, claims, approvals, proofs, baseFor };
}

function reserveResources(queue, facts, groups, index) {
  const { byId, entries, used, parked, seat, workers, claims, approvals, proofs, baseFor } = index;
  const reservations = [];
  const byWorker = new Map(entries.filter(entry => entry.worker_id && byId.get(entry.id) === entry)
    .map(entry => [entry.worker_id, entry]));
  const roots = new Map();
  for (const entry of entries) {
    if (!roots.has(entry.worker_id)) roots.set(entry.worker_id, new Set());
    roots.get(entry.worker_id).add(entry.scope.cwd);
  }
  for (const row of workers) {
    if (live(row.status) || row.claimed || row.owner_pid != null || row.claim_owner_pid != null)
      used.add(seat(null, row.id, row.run_count));
    if (!roots.get(row.id)?.has(directory(row.project_root))) {
      const orphan = { id: null, worker_id: row.id, run: row.run_count, reason: "unmatched_worker" };
      groups.held.push(orphan);
      reservations.push({ ...orphan, ...scope({ ...row, cwd: row.project_root }) });
    }
  }
  for (const claim of claims) {
    const entry = byId.get(claim.id);
    const key = seat(claim.id, claim.worker_id, claim.run);
    if (claim.kind !== "parked" || !parked.has(key)) used.add(key);
    if (!entry || claim.cwd !== undefined || claim.owned_paths || claim.read_paths || claim.lane || claim.resources) {
      const footprint = entry && (claim.cwd === undefined || directory(claim.cwd) === entry.scope.cwd)
        ? scope({ ...entry.task, ...claim }) : scope(claim);
      reservations.push({ id: claim.id, worker_id: claim.worker_id ?? null, run: claim.run ?? null,
        reason: "claim", ...footprint });
    }
  }
  for (const resource of unique(facts.resources)) {
    const entry = byId.get(resource.id);
    if (entry?.retired && equal(entry.task, resource)) continue;
    reservations.push({ id: resource.id, worker_id: resource.worker_id ?? null, run: resource.run ?? null,
      reason: "portfolio", ...scope(resource) });
  }

  for (const child of entries) {
    const parentId = child.task.followup_of;
    const links = approvals.filter(a => a.child?.id === child.id);
    if (parentId === undefined && !links.length && child.task.execution_checkpoint === undefined) continue;
    const parent = byWorker.get(parentId);
    const approval = single(links);
    child.parent = parent;
    if (parent) {
      child.projection = { ...child.scope, cwd: parent.scope.cwd };
      parent.hasChildren = true;
    }
    if (child.state.reason.startsWith("external_")) continue;
    if (!parent || parent === child || !approval || byId.get(child.id) !== child ||
        entries.some(other => other !== child && other.task.followup_of === parentId) ||
        approvals.some(a => a !== approval && (a.worker_id === parent.worker_id || a.child?.followup_of === parentId ||
          a.child?.preflight_id === approval.child.preflight_id)) ||
        !signedChild(parent, child, approval, baseFor(child.scope.cwd), queue.tasks, proofs)) {
      child.state = { reason: "unverified_followup" };
      continue;
    }
    child.signed = true;
    child.checkpoint = approval.child.execution_checkpoint;
    child.integrationDeps = approval.child.integration_depends_on;
    parent.child = child;
    parent.state.reason = "signed_followup";
  }

  // A missing or edited registration cannot erase the signed footprint.
  for (const approval of approvals) {
    const spec = approval.child;
    if (approval.verified !== true || !spec || byId.get(spec.id)?.signed) continue;
    const parent = byWorker.get(approval.worker_id);
    const footprint = { id: spec.id, worker_id: null, run: null, reason: "unmatched_spec", ...scope(spec) };
    reservations.push(footprint);
    if (parent) {
      parent.hasChildren = true;
      reservations.push({ ...footprint, cwd: parent.scope.cwd });
    }
  }
  return reservations;
}

function resolveIntegration(groups, reservations, { entries, byId, proofs, baseFor }) {
  const record = (entry, reason) => ({ id: entry.id, worker_id: entry.worker_id, run: entry.run, reason,
    ...(entry.state.event_id ? { event_id: entry.state.event_id } : {}) });
  for (const entry of entries) {
    const { task } = entry;
    entry.deps = dependencyIds(task);
    const integrationDeps = entry.signed ? entry.integrationDeps : task.integration_depends_on;
    const after = integrationDeps === undefined ? [] : integrationDeps;
    entry.validDeps = (task.depends_on === undefined || Array.isArray(task.depends_on) || present(task.depends_on)) &&
      names(entry.deps) && names(after);
    entry.allDeps = entry.validDeps ? [...entry.deps, ...after] : [];
    entry.proof = proven(entry, proofs, baseFor);
  }
  const visiting = new Set();
  function validGraph(entry) {
    if (!entry || !entry.validDeps || visiting.has(entry)) return false;
    if (entry.validGraph !== undefined) return entry.validGraph;
    visiting.add(entry);
    entry.validGraph = entry.allDeps.every(id => validGraph(byId.get(id)));
    visiting.delete(entry);
    return entry.validGraph;
  }
  function integrated(entry) {
    if (!entry || !entry.proof || visiting.has(entry) || !validGraph(entry)) return false;
    if (entry.integrated !== undefined) return entry.integrated;
    const parent = entry.parent ?? entry;
    const child = parent.child;
    if (parent.hasChildren && (!child || !validGraph(parent) || !validGraph(child))) return false;
    visiting.add(entry);
    entry.integrated = Boolean(parent.proof && (!child || child.proof) &&
      parent.allDeps.every(id => integrated(byId.get(id))) &&
      (!child || child.allDeps.every(id => integrated(byId.get(id)))));
    visiting.delete(entry);
    return entry.integrated;
  }
  for (const entry of entries) {
    if (integrated(entry)) continue;
    const { task, state } = entry;
    if (state.group === "awaiting" && (task.status === "landed" || entry.row.landed_at || entry.row.landed_head))
      entry.state = { reason: "unverified_landing" };
    const item = record(entry, entry.state.reason);
    if (entry.state.reason !== "candidate") groups[entry.state.group ?? "held"].push(item);
    if (entry.retired) continue;
    if (entry.reserve || entry.parent) reservations.push({ ...item, ...entry.scope });
    if (entry.projection) reservations.push({ ...item, ...entry.projection, reason: "followup_projection" });
  }
  return { validGraph, integrated };
}

/**
 * Pure snapshot for the rolling Codex owner. Pass plain data, not a DB handle.
 * queue.tasks are registrations (id, status, cwd, runner, model, owned_paths,
 * read_paths, lane, optional exclusive resources:string[], depends_on, worker_id
 * or result.workerId, optional run/result.run). Paths are relative to cwd or
 * absolute inside it. The owner supplies canonical roots (no symlink aliases).
 *
 * facts is ONE complete owner snapshot. All lists below are required, even
 * when empty. Rebuild after every claim, release, run, receipt or base change.
 * - session_id selects the primary sessions:[{id,policy_revision}] row.
 *   Optional linked_session_id selects ONE authorized service session whose
 *   task_ids list binds those queue ids exclusively to it. All other tasks
 *   belong to the primary. Both revisions are safe integers including zero.
 *   excluded:[queue id] includes documentary/retired rows. Other observed
 *   sessions attest revision only. invalid IDs failed owner verification.
 * - workers: current SQL task rows with claimed (0/1), or get_worker
 *   {status,result} extended by owner evidence:{verified:true,task_id,run,
 *   session_id,session_policy_revision,claimed}. Bind to tasks.id/run_count;
 *   claimed is EXISTS(run_claims WHERE task_id=tasks.id AND owner_pid IS NOT
 *   NULL) in the same snapshot, not a run_id join. Never include tokens.
 *   events: durable task_events rows, including original JSON payload strings.
 * - slots:{free,parkedLimit}: observed free seats (upper bound, not additional
 *   seats) and detached test budget. claims:[{id,worker_id,run,kind}] where id
 *   is the queue id; active/returning/parked identify a worker attempt;
 *   starting/uncertain/probe can precede its ID. Include cwd/paths/lane for
 *   external claims. resources: extra occupied portfolio footprints (same
 *   shape as registrations), not additional seats.
 * - bases:[{cwd,head,branch,clean,stable,held}]. integrations: owner verified
 *   {worker_id,run,source:"land_worker",head,cwd,branch,target_head,verified:true}
 *   or source:"patch_equivalent" with verified adjacent commits parent and
 *   child (=head), reachable:true on that target. For linked corrections the
 *   cwd, branch and target_head of BOTH proofs identify the original target.
 *   Both require reachable:true (owner checked each head is an ancestor of
 *   target_head). Child checkpoint_ancestor is the verified execution checkpoint
 *   ancestor of proof.head. Supply a separate stable, verified bases row for child.cwd:
 *   its branch must match the child's SQL landed_branch, and its head must
 *   match both landed_head and proof.head. Never pass a note as a verdict.
 * - followups:[{verified:true,fresh:true,worker_id,run,event_id,child}] from
 *   signed spec verification only. child copies the immutable registration:
 *   id, followup_of (parent WORKER id), cwd, execution_checkpoint=base_ref,
 *   owned_paths/read_paths, inputs, package_hash (SHA256 hex), preflight_id,
 *   runner/model, lane/resources, depends_on, integration_depends_on. Owner
 *   must enrich child with execution_checkpoint, base_ref, inputs, package_hash
 *   and preflight_id from the verified approval even if omitted in the queue.
 *   Include integration_depends_on (queue ids) when specified in the signed
 *   package; it alone supplies the child's integration edges. Inline values
 *   must agree. Paths map checkout-relative to the original.
 *
 * Returns disjoint diagnostics plus reservations, free, parked, canPark and
 * pressure. decide(exactQueueTask) is advisory, never a lease: canProbe means
 * inspect the package without a seat; canLaunchProbe requires a seat too.
 * canStart is for normal issuance ONLY. Signed continuations are spec-only
 * (canStartSpec); integration_depends_on gates integration, not execution.
 * The owner must still recheck lock, approvals, inputs, preflight and slots.
 */
export function reworkFlow(queue, facts) {
  const groups = { coding: [], testing: [], awaiting: [], returned: [], integrating: [], held: [] };
  const lists = ["sessions", "workers", "events", "claims", "resources", "bases", "followups", "integrations", "excluded"];
  const denied = reason => ({ canProbe: false, canLaunchProbe: false, canStart: false, canStartSpec: false, reason });
  if (!lists.every(key => Array.isArray(facts?.[key]) && facts[key].every(item =>
    key === "excluded" ? present(item) : item && typeof item === "object" && !Array.isArray(item)))) {
    const reservations = queue.tasks.map(task => {
      const item = { id: task.id, worker_id: workerId(task) ?? null, run: null, reason: "incomplete_snapshot" };
      groups.held.push(item);
      return { ...item, ...scope(task) };
    });
    return { ...groups, reservations,
      free: 0, parked: 0, canPark: false, pressure: null, decide: () => denied("incomplete_snapshot") };
  }
  const index = indexTasks(queue, facts);
  const { byId, claims, used, parked, baseFor } = index;
  const reservations = reserveResources(queue, facts, groups, index);
  const { validGraph, integrated } = resolveIntegration(groups, reservations, index);

  const limit = queue.provider_limits?.codex;
  const slots = facts.slots;
  const capacityKnown = positive(limit) && claims.every(c => present(c.id)) &&
    Number.isSafeInteger(slots?.free) && slots.free >= 0 &&
    Number.isSafeInteger(slots.parkedLimit) && slots.parkedLimit >= 0;
  const free = !capacityKnown || parked.size > slots.parkedLimit ? 0 :
    Math.max(0, Math.min(slots.free, limit - used.size));
  const pressure = { count: groups.awaiting.length, limit: queue.maxAwaitingLead,
    reached: groups.awaiting.length >= queue.maxAwaitingLead };

  function decide(candidate) {
    const entry = byId.get(candidate?.id);
    if (!entry || !equal(entry.task, candidate) || (candidate.runner ?? "codex") !== "codex")
      return denied("unverified_candidate");
    if (!entry.fresh || entry.state.reason !== "candidate") return denied(entry.state.reason);
    if (!validGraph(entry) || !entry.deps.every(id => integrated(byId.get(id)))) return denied("dependency");
    const base = baseFor(entry.scope.cwd);
    if (!quiet(base) || (candidate.base_ref !== undefined && candidate.base_ref !== base.head) ||
        (entry.parent && !quiet(baseFor(entry.parent.scope.cwd)))) return denied("base_unavailable");
    if (reservations.some(row => {
      if (entry.signed && (row.id === entry.id || row.id === entry.parent.id) &&
          row.reason !== "portfolio" && row.reason !== "claim") return false;
      return conflicts(row, entry.scope) || (entry.projection && conflicts(row, entry.projection));
    })) return denied("reservation");
    if (!capacityKnown) return denied("capacity_unknown");
    if (entry.signed) return { ...denied(free ? "spec_only" : "slots_full"), canStartSpec: free > 0 };
    return { canProbe: true, canLaunchProbe: free > 0, canStart: free > 0, canStartSpec: false,
      reason: free ? "independent" : "slots_full" };
  }
  return { ...groups, reservations, free, parked: parked.size,
    canPark: capacityKnown && parked.size < slots.parkedLimit, pressure, decide };
}
