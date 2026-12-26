import { posix, sep } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { dependencyIds, queueConflict, verifiedChecks } from "../../src/app/studio-wave.js";

const present = value => typeof value === "string" && value.trim().length > 0;
const positive = value => Number.isSafeInteger(value) && value > 0;
const revision = value => Number.isSafeInteger(value) && value >= 0;
const sha = value => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
const single = rows => rows.length === 1 ? rows[0] : undefined;
const unique = rows => rows.filter((row, i) => !rows.slice(0, i).some(other => equal(row, other)));
const live = status => ["queued", "starting", "running"].includes(status);
const workerId = task => task.worker_id ?? task.result?.workerId;
const names = values => Array.isArray(values) && values.every(present) && new Set(values).size === values.length;

function directory(value) {
  if (!present(value)) return null;
  const path = value.replaceAll("\\", "/").toLowerCase();
  if (!/^(?:[a-z]:)?\/(?!\/)/.test(path) || path.split("/").includes("..")) return null;
  const normalized = posix.normalize(path);
  return normalized.endsWith(":/") ? normalized : normalized.replace(/\/$/, "") || "/";
}

function relativePaths(cwd, paths) {
  if (!cwd || !Array.isArray(paths)) return null;
  const result = [];
  for (const path of paths) {
    if (!present(path)) return null;
    const text = path.replaceAll("\\", "/").toLowerCase();
    const absolute = directory(text);
    if (!absolute && /^(?:\/|[a-z]:)/.test(text)) return null;
    const prefix = cwd.endsWith("/") ? cwd : cwd + "/";
    if (absolute && absolute !== cwd && !absolute.startsWith(prefix)) return null;
    const relative = absolute ? absolute.slice(prefix.length) : posix.normalize(text);
    if (relative === ".." || relative.startsWith("../")) return null;
    result.push(relative || ".");
  }
  return result;
}

function scope(row) {
  const cwd = directory(row.cwd);
  const writes = relativePaths(cwd, row.owned_paths);
  const reads = relativePaths(cwd, row.read_paths === undefined ? [] : row.read_paths);
  const resources = row.resources === undefined ? [] : row.resources;
  const known = Boolean(writes?.length && reads && names(resources) &&
    (row.lane == null || present(row.lane)));
  return { cwd, known, owned_paths: known ? writes : ["."], read_paths: known ? reads : [],
    lane: row.lane, resources: names(resources) ? resources : [] };
}

// Use one absolute namespace for queueConflict, even for nested checkouts
// and Windows paths in a snapshot inspected on a POSIX host.
function portfolio(row) {
  const root = row.cwd.startsWith("/") ? "posix" + row.cwd : "drive/" + row.cwd.replace(":", "");
  const absolute = path => posix.join(root, path);
  return { cwd: sep === "\\" ? "C:/" : "/", lane: row.lane,
    owned_paths: row.owned_paths.map(absolute), read_paths: row.read_paths.map(absolute) };
}

function conflicts(a, b) {
  return !a.cwd || !b.cwd || a.resources.some(name => b.resources.includes(name)) ||
    queueConflict(portfolio(a), portfolio(b));
}

function decode(value) {
  if (typeof value !== "string") return null;
  try { return JSON.parse(value); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  }
}

function worker(row) {
  if (typeof row.status === "object" && row.status !== null) {
    const { status, result, evidence } = row;
    return { ...status, claimed: evidence?.claimed, session_policy_revision: evidence?.session_policy_revision,
      valid: evidence?.verified === true && evidence.task_id === status.id && evidence.run === status.run_count &&
        evidence.session_id === status.session_id && revision(evidence.session_policy_revision) &&
        [0, 1, false, true].includes(evidence.claimed) &&
        (status.session_policy_revision === undefined || status.session_policy_revision === evidence.session_policy_revision) &&
        (evidence.claimed || (!row.claimed && !status.claimed && row.owner_pid == null)) &&
        present(status.id) && !row.error && (row.task_id === undefined || row.task_id === status.id) &&
        result?.task_id === status.id && (result.run_count === undefined || result.run_count === status.run_count) &&
        (result.base_commit === undefined || result.base_commit === status.base_commit) &&
        (result.status === undefined || result.status === status.status),
      exit_code: result?.exit_code, attention_reason: result?.attention_reason,
      acceptance: result?.acceptance, landed_at: result?.landed?.at, landed_head: result?.landed?.head,
      landed_branch: result?.landed?.branch };
  }
  const commands = decode(row.acceptance);
  const check = decode(row.acceptance_results);
  const configured = Array.isArray(commands) && commands.length > 0 &&
    (check?.commands === undefined || equal(check.commands, commands)) &&
    (check?.configured === undefined || check.configured === true);
  return { ...row, valid: true, acceptance: { ...check, commands, configured } };
}

function decision(events, id, run) {
  const runId = "run-" + id + "-" + run;
  const relevant = events.filter(event => event.task_id === id || event.run_id === runId);
  let latest;
  for (const event of relevant) {
    if (!["lead.rework", "lead.review_ok", "lead.hold", "lead.escalated"].includes(event.event_type)) continue;
    if (event.run_id !== runId) {
      const prior = Number(event.run_id?.slice?.(("run-" + id + "-").length));
      if (positive(prior) && prior < run && event.run_id === "run-" + id + "-" + prior) continue;
      return { reason: "invalid_event_run" };
    }
    const payload = decode(event.payload);
    if (event.actor !== "lead" || event.task_id !== id || !positive(event.id) || !positive(event.seq) ||
        payload?.type !== event.event_type || typeof payload.text !== "string" ||
        (Object.hasOwn(payload, "run") && payload.run !== run) ||
        events.some(other => other !== event && (other.id === event.id ||
          (other.task_id === id && other.seq === event.seq)))) return { reason: "invalid_event" };
    if (latest && latest.event_type !== event.event_type) return { reason: "conflicting_decisions" };
    if (!latest || event.seq > latest.seq) latest = event;
  }
  if (!latest) return {};
  const { id: event_id, event_type: type } = latest;
  if (type === "lead.hold" || type === "lead.escalated") return { event_id, reason: "lead_hold" };
  return { event_id, type };
}

const commit = value => sha(value) && !/^0{40}$/.test(value);

// The owner observes processes and the linked checkout independently of SQL.
// Neither a registration nor a lease can supply these observations.
export function runtimeAttempt(task, row) {
  const { id, run_count: run, current_run: record, runtime, pid, run_host_pid: host } = row;
  const previous = task.run ?? task.result?.run ?? task.run_count;
  if (!record || !positive(run) || !positive(previous) || (previous !== run && previous + 1 !== run) ||
      [task.run_count, task.result?.run].some(n => n !== undefined && n !== previous) ||
      !scope(task).known || workerId(task) !== id || row.worker !== "codex" || row.attention_reason ||
      ![false, 0].includes(row.claimed) || row.claim_owner_pid != null || row.owner_pid != null ||
      record.id !== "run-" + id + "-" + run || record.task_id !== id || record.attempt !== run ||
      !commit(row.base_commit) || record.base_sha !== row.base_commit ||
      (previous === run && task.base_commit !== row.base_commit) ||
      !directory(row.worktree_path) || directory(row.worktree_path) === directory(row.project_root) ||
      record.worktree_path !== row.worktree_path || record.branch !== "worker/" + id ||
      (task.worktree_path !== undefined && directory(task.worktree_path) !== directory(row.worktree_path)) ||
      !present(row.started_at) || !present(record.started_at)) return;
  const check = worker(row).acceptance;
  const expected = task.acceptance?.commands ?? task.result?.acceptance?.commands;
  if (!check.configured || !check.commands.every(present) || !equal(check.commands, expected) ||
      (task.result?.acceptance?.commands !== undefined && !equal(task.result.acceptance.commands, expected))) return;
  if (record.run_status === "running" && record.finished_at === null) {
    if (row.exit_code !== null || row.landed_at != null || row.landed_head != null || row.landed_branch != null ||
        !positive(pid) || !positive(host) || pid === host || runtime?.pid !== pid || runtime.run_host_pid !== host ||
        runtime.worktree_path !== row.worktree_path || runtime.branch !== record.branch || runtime.status !== row.status) return;
    if (row.status === "running" && present(row.phase) && !/^(acceptance|completed|landed|failed|lost)$/i.test(row.phase) &&
        row.acceptance_results === null && !row.acceptance_event) return "coding";
    if (row.status === "completed" && row.phase === null && check.run === run && !check.stale &&
        check.status === "running" && check.passed == null && check.supervisor_pid === host) return "testing";
    return;
  }
  // Closed records retain the old PID numbers. They no longer identify a
  // process: the verdict, its supervisor receipt and the run must all agree.
  const receipt = row.acceptance_event;
  if (record.run_status !== "completed" || !present(record.finished_at) || row.status !== "completed" ||
      row.phase !== null || !Number.isInteger(row.exit_code) || check.run !== run || check.stale ||
      receipt?.actor !== "supervisor" || receipt.task_id !== id || receipt.run_id !== record.id ||
      !positive(receipt.id) || !positive(receipt.seq)) return;
  if (row.exit_code === 0 && verifiedChecks({ ...row, acceptance: check }, { acceptance: check })) return "passed";
  if (check.status === "failed" && check.passed === false && Array.isArray(check.checks) &&
      check.checks.every((item, i) => item?.command === check.commands[i]) &&
      check.checks.some(item => Number.isInteger(item.exit_code) && item.exit_code !== 0 ||
        item.error || item.timed_out || item.empty_test_run || item.passed === false)) return "failed";
}

function externalDelivery(task, row, events) {
  const { id, run_count: run, landed_head: head, landed_branch: branch, landed_at: at } = row;
  const runId = "run-" + id + "-" + run;
  const receipt = single(events.filter(e => e.event_type === "supervisor.landed" &&
    (e.task_id === id || e.run_id === runId)));
  if (!receipt || receipt.task_id !== id || receipt.run_id !== runId || receipt.actor !== "supervisor" ||
      !positive(receipt.id) || !positive(receipt.seq) ||
      events.some(e => e !== receipt && (e.id === receipt.id || (e.task_id === id && e.seq === receipt.seq))) ||
      (task.event_id !== undefined && task.event_id !== receipt.id) ||
      (row.acceptance_event && (row.acceptance_event.seq >= receipt.seq || row.acceptance_event.id === receipt.id))) return false;
  const lead = decision(events, id, run);
  if (lead.reason || events.some(e => e.task_id === id && e.seq > receipt.seq &&
      (e.event_type === "lead.rework" || (e.event_type === "lead.review_ok" && e.run_id !== runId)))) return false;
  const payload = decode(receipt.payload);
  if (payload?.type !== "supervisor.landed" || payload.head !== head || payload.branch !== branch ||
      payload.landed_at !== at || directory(payload.target) !== directory(row.project_root) ||
      (payload.run !== undefined && payload.run !== run) ||
      (payload.task_id !== undefined && payload.task_id !== id) ||
      (payload.worker_id !== undefined && payload.worker_id !== id)) return false;

  const check = worker(row).acceptance;
  if (!check.configured || check.run !== run || check.stale || !check.commands.every(present) ||
      (task.acceptance?.commands !== undefined && !equal(task.acceptance.commands, check.commands))) return false;
  const reported = task.result?.acceptance;
  if (task.result?.run === run && reported !== undefined) {
    if (typeof reported === "string" ? reported !== check.status :
      !reported || reported.stale || ["run", "status", "passed", "commands"].some(key =>
        reported[key] !== undefined && !equal(reported[key], check[key]))) return false;
  }
  if (payload.already_landed !== undefined &&
      (!Array.isArray(payload.already_landed) || !payload.already_landed.every(commit))) return false;
  const manual = payload.manual_integration;
  if (payload.source === "manual_integration") {
    if (manual?.run !== run || manual.base !== row.base_commit || manual.head !== head ||
        !commit(manual.worker) || manual.worker === manual.base || manual.base === head ||
        payload.already_landed?.at(-1) !== manual.worker || !present(manual.evidence) ||
        manual.acceptance !== check.status) return false;
    // A separate manual delivery can close a failed attempt, never turn it into a pass.
    if (check.status === "failed") return check.passed === false && Array.isArray(check.checks) &&
      check.checks.every((item, i) => item?.command === check.commands[i]) &&
      check.checks.some(item => Number.isInteger(item.exit_code) && item.exit_code !== 0 ||
        item.error || item.timed_out || item.empty_test_run || item.passed === false);
  } else if (payload.source !== "git_land" || manual != null) return false;
  return verifiedChecks({ ...row, acceptance: check }, { acceptance: check });
}

// This classification is for accounting only. It supplies neither a session
// binding nor an integration proof, even with a complete SQL landing receipt.
export function externalAttempt(queue, task, facts) {
  const id = task.worker_id;
  if (!present(id) || !present(task.id) || !facts.excluded.includes(task.id) ||
      task.excluded || task.manual_check || task.hold || task.on_hold || task.attention_reason ||
      task.issuance_unknown || task.result?.issuance_unknown || task.result?.attention_reason ||
      (task.result?.workerId !== undefined && task.result.workerId !== id) ||
      queue.tasks.some(t => t !== task && (t.id === task.id || t.worker_id === id || t.result?.workerId === id)) ||
      !scope(task).known) return;
  const row = single(facts.workers.filter(w => w.id === id));
  if (!row || row.worker !== "codex" || (task.runner ?? "codex") !== row.worker ||
      directory(row.project_root) !== directory(task.cwd) || !commit(row.base_commit) ||
      (row.followup_of ?? undefined) !== task.followup_of || row.attention_reason ||
      !present(row.session_id) || row.session_id === facts.session_id || row.session_id === facts.linked_session_id ||
      !revision(row.session_policy_revision)) return;
  const session = single(facts.sessions.filter(s => s.id === row.session_id));
  if (session?.policy_revision !== row.session_policy_revision ||
      [task.session_id, task.session?.id].some(value => value !== undefined && value !== row.session_id) ||
      [task.policy_revision, task.session_policy_revision, task.session?.policy_revision].some(value =>
        value !== undefined && value !== row.session_policy_revision)) return;
  if (task.followup_of !== undefined) {
    const parent = single(queue.tasks.filter(t => workerId(t) === task.followup_of));
    if (!present(task.followup_of) || !parent || parent === task || !directory(parent.cwd)) return;
  }
  const run = row.run_count;
  const previous = task.run ?? task.result?.run ?? task.run_count;
  if (!positive(run) || !positive(previous) || previous > run ||
      [task.run_count, task.result?.run].some(value => value !== undefined && value !== previous) ||
      (previous === run && [task.base_commit, task.base_ref, task.execution_checkpoint].some(value =>
        value !== undefined && value !== row.base_commit))) return;
  if (live(row.status) && ["running", "done", "blocked", "failed", "landed"].includes(task.status) &&
      !row.landed_at && !row.landed_head && row.exit_code == null &&
      (row.claimed === 1 || row.claimed === true || (row.status === "queued" &&
        [0, false].includes(row.claimed) && row.claim_owner_pid == null))) return "external_active";
  const observed = task.status === "running" || (["done", "blocked", "failed"].includes(task.status) && previous < run);
  const attempt = observed ? runtimeAttempt(task, row) : undefined;
  if (attempt === "coding") return "external_active";
  if (attempt === "testing") return "external_testing";
  const finished = attempt === "passed" || attempt === "failed";
  if (!finished && (task.status !== "landed" || task.result?.workerId !== id || !positive(task.result.run) ||
      (task.phase != null && !["landed", "done"].includes(task.phase)) ||
      row.landed_head !== task.landed_head)) return;
  if (finished && (task.landed_head !== undefined && task.landed_head !== row.landed_head ||
      !row.landed_at || !row.landed_head)) return "external_finished";
  if (
      row.status !== "completed" || row.exit_code !== 0 || row.phase != null ||
      ![0, false].includes(row.claimed) || row.owner_pid != null || row.claim_owner_pid != null ||
      !commit(row.landed_head) ||
      !present(row.landed_at) || !present(row.landed_branch) ||
      (task.landed_at !== undefined && task.landed_at !== row.landed_at) ||
      (task.landed_branch !== undefined && task.landed_branch !== row.landed_branch))
    return finished ? "external_finished" : undefined;
  if (externalDelivery(task, row, facts.events)) return "external_landed";
  if (finished) return "external_finished";
}

function classify(task, row, session, events, claims) {
  const id = workerId(task);
  const run = row?.run_count;
  const claimed = row && (![0, false].includes(row.claimed) || row.owner_pid != null || row.claim_owner_pid != null);
  const occupied = claimed || live(row?.status);
  if (!row?.valid || !present(id) || row.id !== id || !positive(run) ||
      (task.result?.workerId !== undefined && task.result.workerId !== id) ||
      [task.run, task.result?.run].some(n => n !== undefined && (!positive(n) || n > run)) ||
      (task.run !== undefined && task.result?.run !== undefined && task.run !== task.result.run) ||
      !session || row.session_id !== session.id || row.session_policy_revision !== session.policy_revision ||
      directory(row.project_root) !== directory(task.cwd) || !sha(row.base_commit) ||
      (row.worker !== undefined && row.worker !== (task.runner ?? "codex")) ||
      !["running", "done", "blocked", "failed", "manual", "landed", "issuing"].includes(task.status))
    return { reason: "unverified_worker", occupied: true };
  if (claims.some(c => c.worker_id !== id || c.run !== run || c.id !== task.id ||
      !["active", "returning", "parked", "starting", "uncertain"].includes(c.kind)))
    return { reason: "claim_mismatch", occupied: true };
  if (live(row.status) || claims.some(c => c.kind === "returning"))
    return { group: "coding", reason: live(row.status) ? "active_run" : "returning", occupied: true };
  if (row.status !== "completed" || row.attention_reason || claimed)
    return { reason: "worker_not_settled", occupied };
  const check = row.acceptance;
  if ((row.exit_code === null || row.exit_code === 0) && check?.configured === true &&
      Array.isArray(check.commands) && check.commands.length && check.run === run &&
      ["pending", "running"].includes(check.status) &&
      !check.stale && claims.every(c => c.kind === "parked") && !row.landed_at && !row.landed_head)
    return { group: "testing", reason: "detached_checks", parked: true };
  if (claims.length) return { reason: "active_claim", occupied: true };
  if (row.exit_code !== 0) return { reason: "worker_not_settled" };
  const registeredRun = task.run ?? task.result?.run;
  if ((registeredRun === undefined || registeredRun === run) &&
      ((task.error ?? task.result?.error) === "acceptance_stale_base" ||
       (task.base_commit !== undefined && task.base_commit !== row.base_commit) ||
       (task.base_ref !== undefined && task.base_ref !== row.base_commit)))
    return { reason: "unverified_base" };
  if (!verifiedChecks(row, { acceptance: check }) ||
      (task.acceptance?.commands !== undefined && !equal(task.acceptance.commands, check.commands)) ||
      (task.result?.acceptance?.commands !== undefined && !equal(task.result.acceptance.commands, check.commands)))
    return { reason: "unverified_checks", occupied: check?.run !== run };
  const lead = decision(events, id, run);
  if (lead.reason) return lead;
  if (lead.type === "lead.rework") return { ...lead, group: "returned", reason: "rework_requested" };
  if (lead.type === "lead.review_ok") return { ...lead, group: "integrating", reason: "review_ok" };
  return { group: "awaiting", reason: "awaiting_lead" };
}

function signedChild(parent, child, approval, base, tasks, proofs) {
  const task = child.task;
  const spec = approval?.child;
  if (!spec || approval.verified !== true || approval.fresh !== true ||
      (!child.state.group && child.state.reason !== "candidate") ||
      parent.state.group !== "returned" || approval.worker_id !== parent.worker_id ||
      approval.run !== parent.run || approval.event_id !== parent.state.event_id ||
      !child.scope.known || !sha(spec.execution_checkpoint) || spec.base_ref !== spec.execution_checkpoint ||
      !present(spec.preflight_id) || tasks.some(t => t !== task && t.preflight_id === spec.preflight_id) ||
      !present(spec.package_hash) || !/^[a-f0-9]{64}$/.test(spec.package_hash) ||
      !spec.inputs || typeof spec.inputs !== "object" || !Array.isArray(task.read_paths)) return false;
  if (child.worker_id && child.row?.base_commit !== spec.execution_checkpoint) return false;
  if (base?.head !== spec.execution_checkpoint) {
    const proof = single(proofs.filter(item => item.worker_id === child.worker_id));
    if (!child.worker_id || proof?.verified !== true || proof.run !== child.run || !sha(proof.head) ||
        proof.head !== base?.head || proof.checkpoint_ancestor !== spec.execution_checkpoint) return false;
  }
  const enrichment = ["execution_checkpoint", "base_ref", "inputs", "package_hash", "preflight_id",
    "integration_depends_on"];
  if (enrichment.some(key => Object.hasOwn(task, key) && !equal(task[key], spec[key]))) return false;
  return ["id", "followup_of", "cwd", "owned_paths", "read_paths", "depends_on", "lane", "resources",
    "runner", "model"].every(key => equal(task[key], spec[key]));
}

function proven(entry, proofs, baseFor) {
  const { row, worker_id, run, task } = entry;
  const target = baseFor((entry.parent ?? entry).scope.cwd);
  const proof = single(proofs.filter(item => item.worker_id === worker_id));
  if (!entry.state.group || entry.state.occupied || entry.state.parked || !target ||
      proof?.verified !== true || proof.run !== run || !sha(proof.head) ||
      ((entry.parent || entry.hasChildren) && proof.reachable !== true) ||
      directory(proof.cwd) !== directory(target.cwd) || proof.branch !== target.branch ||
      !present(target.branch) || !sha(target.head) || proof.target_head !== target.head ||
      (task.landed_head !== undefined && task.landed_head !== proof.head)) return false;

  // The child lands in its checkout; reachability is proved on the original branch.
  const checkout = entry.parent ? baseFor(entry.scope.cwd) : target;
  if (entry.parent && (!present(checkout?.branch) || checkout.stable !== true || checkout.moving ||
      directory(row.project_root) !== directory(checkout.cwd) || checkout.head !== proof.head ||
      proof.checkpoint_ancestor !== entry.checkpoint)) return false;
  const landed = Boolean(row.landed_at && row.landed_head === proof.head && row.landed_branch === checkout.branch);
  if (proof.source === "land_worker") return landed;
  return proof.source === "patch_equivalent" && proof.reachable === true &&
    sha(proof.parent) && proof.child === proof.head && proof.parent !== proof.child &&
    (!entry.parent || landed) && (!row.landed_branch || row.landed_branch === checkout.branch) &&
    (!row.landed_head || row.landed_head === proof.head);
}

function quiet(base) {
  return base?.clean === true && base.stable === true && base.held === false &&
    !base.conflict && !base.moving && sha(base.head);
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
  const sessions = unique(facts.sessions);
  const primary = single(sessions.filter(s => s.id === facts.session_id));
  const primaryValid = present(primary?.id) && revision(primary.policy_revision) &&
    (queue.session_id === undefined || queue.session_id === primary.id) &&
    (queue.session_policy_revision === undefined || queue.session_policy_revision === primary.policy_revision);
  const linked = present(facts.linked_session_id) && facts.linked_session_id !== facts.session_id
    ? single(sessions.filter(s => s.id === facts.linked_session_id)) : undefined;
  const workers = unique(facts.workers).map(worker);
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
  const entries = queue.tasks.map((task, index) => {
    const { id } = task;
    const linkedTask = sessions.some(s => s.id === facts.linked_session_id &&
      Array.isArray(s.task_ids) && s.task_ids.includes(id));
    const session = linkedTask ? linked : primary;
    const sessionValid = primaryValid && revision(session?.policy_revision) &&
      (!linkedTask || names(session.task_ids));
    const worker_id = workerId(task);
    const row = worker_id && single(workers.filter(w => w.id === worker_id));
    const run = row?.run_count ?? task.run ?? task.result?.run ?? null;
    const footprint = scope(task);
    const related = claims.filter(c => c.id === id || (worker_id && c.worker_id === worker_id));
    const duplicate = queue.tasks.some((t, i) => i !== index && (t.id === id ||
      (worker_id && (workerId(t) === worker_id || t.result?.workerId === worker_id))));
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

  const reservations = [];
  const byWorker = new Map(entries.filter(entry => entry.worker_id && byId.get(entry.id) === entry)
    .map(entry => [entry.worker_id, entry]));
  const record = (entry, reason) => ({ id: entry.id, worker_id: entry.worker_id, run: entry.run, reason,
    ...(entry.state.event_id ? { event_id: entry.state.event_id } : {}) });
  for (const row of workers) {
    if (live(row.status) || row.claimed || row.owner_pid != null || row.claim_owner_pid != null)
      used.add(seat(null, row.id, row.run_count));
    if (!entries.some(entry => entry.worker_id === row.id && entry.scope.cwd === directory(row.project_root))) {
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

  const limit = queue.provider_limits?.codex;
  const slots = facts.slots;
  const capacityKnown = positive(limit) && claims.every(c => present(c.id)) &&
    Number.isSafeInteger(slots?.free) && slots.free >= 0 &&
    Number.isSafeInteger(slots.parkedLimit) && slots.parkedLimit >= 0;
  const free = !capacityKnown || parked.size > slots.parkedLimit ? 0 :
    Math.max(0, Math.min(slots.free, Math.min(8, limit) - used.size));
  const pressure = { count: groups.awaiting.length, limit: queue.maxAwaitingLead,
    reached: groups.awaiting.length >= queue.maxAwaitingLead };

  function decide(candidate) {
    const entry = byId.get(candidate?.id);
    if (!entry || !equal(entry.task, candidate) || (candidate.runner ?? "codex") !== "codex")
      return denied("unverified_candidate");
    if (!entry.fresh || entry.state.reason !== "candidate") return denied(entry.state.reason);
    // Only the owner of this snapshot can supply the live edge verifier.
    // Its result never changes classification, seat accounting or reservations.
    const edges = !entry.signed && typeof facts.crossFor === "function"
      ? facts.crossFor(candidate, queue, facts) : undefined;
    const accepted = id => {
      const parent = byId.get(id);
      return edges instanceof Set && edges.has(id) && parent && !parent.hasChildren && !parent.parent &&
        !parent.signed && !parent.state.parked && !parent.state.occupied &&
        (parent.task.manual_check === true || parent.scope.known);
    };
    if (!validGraph(entry) || !entry.deps.every(id => integrated(byId.get(id)) || accepted(id)))
      return denied("dependency");
    const base = baseFor(entry.scope.cwd);
    if (!quiet(base) || (candidate.base_ref !== undefined && candidate.base_ref !== base.head) ||
        (entry.parent && !quiet(baseFor(entry.parent.scope.cwd)))) return denied("base_unavailable");
    if (reservations.some(row => {
      if (accepted(row.id) && row.reason === byId.get(row.id).state.reason &&
          row.worker_id === byId.get(row.id).worker_id && row.run === byId.get(row.id).run) return false;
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
