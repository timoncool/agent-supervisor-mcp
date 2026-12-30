import { posix, sep } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { queueConflict, verifiedChecks } from "./studio-wave.js";

const present = value => typeof value === "string" && value.trim().length > 0;
const positive = value => Number.isSafeInteger(value) && value > 0;
const revision = value => Number.isSafeInteger(value) && value >= 0;
const sha = value => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
const single = rows => rows.length === 1 ? rows[0] : undefined;
// A snapshot is rebuilt at each admission boundary. Compare only possible
// duplicates, not every pair in the event log. A key is NOT a verdict:
// conflicting evidence with the same id must survive, in original order.
function unique(rows) {
  const buckets = new Map();
  return rows.filter(row => {
    const id = row.id ?? row.worker_id ?? row.cwd;
    const key = typeof id === "string" || typeof id === "number" ? id : null;
    const bucket = buckets.get(key);
    if (!bucket) buckets.set(key, [row]);
    else if (bucket.some(other => equal(row, other))) return false;
    else bucket.push(row);
    return true;
  });
}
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

export { present, positive, revision, single, unique, live, workerId, names, directory, scope,
  conflicts, worker, classify, signedChild, proven, quiet };
