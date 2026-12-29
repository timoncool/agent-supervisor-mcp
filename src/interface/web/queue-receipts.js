import { liveCapacity, queueCycle } from "./queue-cycle.js";
import { readIntegrations, verifiedIntegration } from "./verified-integrations.js";
import { supervisorRoot } from "../../infra/paths.js";
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { TASK_STATUSES } from "../../domain/status.js";
import { checks, confirmedTime, parseRecord, readSnapshot, readBuildTurns, sameRoot, localBrief, identifier,
  localPath, board, stringList, consistentSource, readPairs, documentBytes, plainDirectory } from "./queue-sources.js";

function matches(worker, task, queue, name, landed, isolated, scope) {
  if (!worker || !Number.isSafeInteger(worker.run_count) || worker.run_count < 1) return false;
  const result = task.result;
  if (result?.workerId != null && result.workerId !== worker.id) return false;
  for (const run of [task.run, result?.run]) {
    if (run != null && (!Number.isSafeInteger(run) || run < 1 || run > worker.run_count)) return false;
  }
  if (worker.known_session == null || typeof task.id !== "string" || !task.id || (!isolated && !worker.title?.trim())) return false;
  if (!isolated && !sameRoot(task.cwd, worker.project_root)) return false;
  if ((task.runner ?? queue.runner) !== worker.worker) return false;
  if (scope.length && (!scope.includes(worker.session_id) || (task.model != null && task.model !== worker.model) ||
      worker.session_policy_revision !== worker.policy_revision)) return false;
  const named = scope.length ? scope.includes(worker.session_id) : worker.session_id === name || worker.session_id === name + "-service";
  const historical = !isolated && (!named ||
    !(worker.title.startsWith(task.id + ": ") || worker.title.startsWith(task.id + " · ")));
  const currentResult = (result?.run ?? task.run ?? worker.run_count) === worker.run_count;
  if (landed && currentResult && result?.head != null && result.head !== worker.landed_head) return false;
  const fullResult = result?.workerId === worker.id && result.run === worker.run_count && result.head === worker.landed_head;
  let brief = task.brief;
  if (historical) {
    if (!landed || !["git_land", "patch_equivalent"].includes(worker.delivery.payload.source)) return false;
    if (typeof brief === "string") brief = localBrief(brief);
    if (brief?.cwd != null && !sameRoot(brief.cwd, worker.project_root)) return false;
    if (brief?.title != null && brief.title !== worker.title) return false;
  }
  const parents = [task.followup_of, brief?.followup_of];
  if (parents.some(id => id != null && id !== worker.followup_of)) return false;
  const sessions = [task.session_id, task.session?.id, queue.session_id, queue.session?.id,
    brief?.session_id, brief?.session?.id, task.result?.session_id];
  if (sessions.some(id => id != null && id !== worker.session_id)) return false;
  const revisions = [worker.session_policy_revision, task.session_policy_revision, task.policy_revision,
    task.session?.policy_revision, queue.session_policy_revision, queue.policy_revision, queue.session?.policy_revision,
    brief?.session_policy_revision, brief?.session?.policy_revision];
  if (revisions.some(revision => revision != null && revision !== worker.policy_revision)) return false;

  if (!historical || fullResult) return true;
  return (named || sessions.includes(worker.session_id)) && brief?.title === worker.title;
}

function contract(text, id, worker) {
  if (typeof text !== "string" || text.length > 2000) return null;
  const note = parseRecord(text);
  if (note?.schema !== "board.contract.v1" || note.task !== id || note.worker !== worker.id ||
      note.run !== worker.run_count || Object.keys(note).length !== 6 || !Array.isArray(note.requires)) return null;
  if (note.state === "cleared") return note.requires.length === 0 ? [] : null;
  if (note.state !== "waiting" || !note.requires.length) return null;
  const seen = new Set();
  for (const item of note.requires) {
    if (!identifier(item?.id) || !/^[a-z0-9]+(?:[-_.][a-z0-9]+)*$/i.test(item.id) ||
        item.id === id || seen.has(item.id) || !["typecheck", "integration"].includes(item.purpose) ||
        Object.keys(item).some(key => !["id", "purpose", "keys"].includes(key))) return null;
    seen.add(item.id);
    if (item.keys !== undefined) {
      if (item.purpose !== "typecheck" || !stringList(item.keys) || !item.keys.length ||
          new Set(item.keys).size !== item.keys.length ||
          !item.keys.every(key => /^[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)+$/.test(key) &&
            !/\.(?:tsx?|jsx?|json|md|html|css|txt|yaml|yml|xml|svg|png|py|exe)$/i.test(key))) return null;
      item.keys.sort();
    }
  }
  return note.requires.sort((a, b) => a.id < b.id ? -1 : 1);
}

function decisionFor(worker, id, acceptance) {
  const result = worker.result;
  const finished = acceptance && confirmedTime(result.finished_at);
  const passed = acceptance === "passed" && result.passed === true;
  let transition_at = finished;
  let requires = [];
  for (const { payload, at } of worker.decisions) {
    // Rerunning the host check need not increment the worker attempt.
    if (finished && Date.parse(at) < Date.parse(finished)) continue;
    if (acceptance && result.finished_at != null && !finished) continue;
    if (payload.type === "lead.review_ok") {
      const reason = payload.acceptance_waived;
      const waived = typeof reason === "string" && reason.trim().length >= 10 && reason.length <= 500;
      if (reason !== undefined && !waived) continue;
      if (passed || waived) return { decision: "accepted", transition_at: at, waived };
    } else if (acceptance === "passed") {
      const next = contract(payload.text, id, worker);
      if (next && !isDeepStrictEqual(next, requires)) {
        requires = next;
        transition_at = at;
      }
    }
  }
  return requires.length ? { decision: "contract", transition_at, requires } : { decision: "needed", transition_at };
}

function project(row, task, entry, worker, scope, isolated = false) {
  const plan = { ...row, projection: true };
  if (row.status === "manual" || row.status === "excluded") return plan;
  const unknown = { ...plan, status: "unknown", phase: "unknown", finished_at: null, error: null,
    run_count: null, acceptance: null, landed_head: null };
  const landed = (worker?.status === "completed" || worker?.status === "failed") && worker.delivery?.confirmed;
  if (!matches(worker, task, entry.queue, entry.name, landed, isolated, scope)) {
    return ["landed", "running"].includes(row.status) || (row.status === "done" && row.worker_id) ? unknown : plan;
  }

  const run = worker.run_count;
  const result = worker.result;
  const acceptance = result?.run === run && checks.has(result.status) ? result.status : null;
  const current = { ...unknown, run_count: run, acceptance };
  if (worker.status === "queued") return { ...current, status: "running", phase: "queued" };
  if (worker.status === "running") {
    if (scope.length && !isCoder(worker)) {
      return { ...current, status: "running", phase: liveKind(worker), resumed: run > 1 };
    }
    return { ...current, status: "running", phase: run > 1 ? "rework" : "coding", resumed: run > 1 };
  }
  if (worker.status === "completed" && (acceptance === "pending" || acceptance === "running")) {
    return { ...current, status: "running", phase: "acceptance", resumed: row.status !== "running" || run > 1 };
  }
  if (worker.status !== "completed" && worker.status !== "failed") {
    return ["cancelled", "lost", "timed_out"].includes(worker.status)
      ? { ...current, status: "failed", phase: worker.status } : current;
  }
  if (worker.rework && !(landed && worker.delivery.seq > worker.rework.seq)) {
    return { ...current, status: "blocked", phase: "lead.rework", transition_at: worker.rework.at };
  }
  if (landed) {
    return { ...current, status: "landed", phase: "landed", landed_head: worker.landed_head,
      transition_at: worker.delivery.at };
  }
  // A successful baseline is not a delivery. Only project the owner's
  // verified terminal result for this exact attempt, never a newer rework.
  if (task.status === "failed" && task.error === "no_delivery" && task.result?.error === "no_delivery" &&
      task.result.workerId === task.worker_id && task.result.run === run && task.no_delivery?.run === run) {
    return { ...current, status: "failed", phase: "no_delivery", error: "no_delivery" };
  }
  const decision = decisionFor(worker, task.id, acceptance);
  if (decision.waived) {
    current.waived = true;
    current.transition_at = decision.transition_at;
  }
  // Очередь уже перезапустила задачу (deferred/gate-retry после ошибки) — не показывать старую ошибку воркера.
  if (["deferred", "pending", "issuing"].includes(row.status)) return plan;
  if (["failed", "cancelled", "interrupted"].includes(acceptance)) {
    return { ...current, status: "failed", phase: "acceptance " + acceptance };
  }
  if (worker.status === "failed") return { ...current, status: "failed", phase: "failed" };
  if (worker.delivery || worker.landed_at || worker.landed_head || worker.landed_branch || row.status === "landed") return current;
  if (row.status === "running" && typeof row.phase === "string" && row.phase.startsWith("reviewing") && entry.dispatcher !== false &&
      (task.run ?? task.result?.run ?? 1) === run) {
    return { ...current, status: "running", phase: row.phase };
  }
  if (acceptance === "passed" && (result.passed === true || result.passed === undefined) && confirmedTime(result.finished_at) &&
      worker.guard?.preflight == null) {
    return { ...current, status: "done", phase: "done", finished_at: result.finished_at, ...decision };
  }
  return current;
}

function isCoder(worker) {
  return worker.guard && typeof worker.guard === "object" && !Array.isArray(worker.guard) &&
    worker.guard.preflight == null && ["workspace-write", "danger-full-access"].includes(worker.sandbox) &&
    stringList(worker.owned) && worker.owned.length > 0;
}

function liveKind(worker) {
  if (worker.status === "queued") return "queued";
  if (worker.status === "running") {
    if (worker.guard?.preflight != null) return "probe";
    return isCoder(worker) && Number.isSafeInteger(worker.run_count) && worker.run_count > 0 ? "coding" : "other";
  }
  if (worker.status === "completed" && worker.run_count > 0 && worker.result?.run === worker.run_count &&
      ["pending", "running"].includes(worker.result.status)) return "testing";
  return null;
}

function verifiedPair({ reserved, receipt, brief }, worker) {
  const { sql } = receipt;
  if (!worker || !TASK_STATUSES.includes(worker.status) || !isCoder(worker) ||
      worker.id !== sql.id || worker.session_id !== sql.session_id ||
      !Number.isSafeInteger(worker.policy_revision) || worker.policy_revision < 0 ||
      worker.session_policy_revision !== worker.policy_revision || worker.followup_of !== sql.followup_of ||
      !Number.isSafeInteger(worker.run_count) || worker.run_count < sql.run_count ||
      worker.worker !== receipt.runner || worker.model !== receipt.model ||
      !sameRoot(worker.project_root, receipt.cwd) || worker.base_commit !== receipt.base_ref ||
      worker.guard.preflight_source_id !== receipt.preflight_id) return false;
  return [reserved, receipt, brief, sql].every(source =>
    consistentSource(source, worker.session_id, worker.policy_revision, worker.followup_of));
}

function sameAssignment(task, receipt, worker) {
  return task.id === receipt.id && localPath(task.cwd) && localPath(task.brief) &&
    basename(task.brief) === receipt.id + ".json" && sameRoot(task.brief, receipt.brief) &&
    task.runner === receipt.runner && task.model === receipt.model &&
    ["owned_paths", "read_paths", "depends_on"].every(key => isDeepStrictEqual(task[key], receipt[key])) &&
    consistentSource(task, worker.session_id, worker.policy_revision, worker.followup_of);
}

function sharedActivity(entry, tasks, pairs, workers, scope) {
  const activity = { primary: board.primary, service: board.service, runs: null };
  if (!workers) return activity;
  const limits = entry.queue.provider_limits;
  if (limits && typeof limits === "object" && !Array.isArray(limits)) {
    const providers = Object.keys(limits);
    const limit = limits[providers[0]];
    if (providers.length && providers.every(key => identifier(key) && limits[key] === limit) &&
        Number.isSafeInteger(limit) && limit > 0 &&
        (!entry.queue.runner || providers.includes(entry.queue.runner)) &&
        tasks.every(task => !task.runner || providers.includes(task.runner)) &&
        [...workers.values()].every(worker => !scope.includes(worker.session_id) ||
          liveKind(worker) !== "coding" || providers.includes(worker.worker))) {
      activity.provider_limit = limit;
    }
  }
  const planned = new Map();
  const outside = new Map();
  const positions = new Map();
  const claimed = new Map();
  for (const [index, row] of tasks.entries()) {
    positions.set(row.id, positions.has(row.id) ? null : index);
    if (row.worker_id) claimed.set(row.worker_id, claimed.has(row.worker_id) ? null : row.id);
    if (row.run_count) planned.set(row.worker_id, row.id);
  }

  // A second claimant on either axis invalidates inference, not a direct binding.
  const byTask = new Map();
  const byWorker = new Map();
  for (const pair of pairs) {
    const { receipt } = pair;
    if (!verifiedPair(pair, workers.get(receipt.worker_id))) continue;
    for (const [index, key] of [[byTask, receipt.id], [byWorker, receipt.worker_id]]) {
      const prior = index.get(key);
      if (prior === undefined) index.set(key, receipt);
      else if (!prior || prior.id !== receipt.id || prior.worker_id !== receipt.worker_id ||
          prior.sql.run_count !== receipt.sql.run_count || prior.brief_sha256 !== receipt.brief_sha256 ||
          !isDeepStrictEqual(prior.depends_on, receipt.depends_on) || !isDeepStrictEqual(prior.read_paths, receipt.read_paths)) {
        index.set(key, null);
      }
    }
  }
  for (const [id, receipt] of byTask) {
    if (!receipt) continue;
    const workerId = receipt.worker_id;
    if (!byWorker.get(workerId) || planned.has(workerId) ||
        (claimed.has(workerId) && claimed.get(workerId) !== id)) continue;
    if (!positions.has(id)) {
      outside.set(workerId, id);
      continue;
    }
    const index = positions.get(id);
    if (index === null) continue;
    const row = tasks[index];
    const task = entry.queue.tasks[index];
    const worker = workers.get(workerId);
    if (row.run_count || (row.worker_id ? row.worker_id !== workerId : !["pending", "deferred"].includes(row.status)) ||
        !sameAssignment(task, receipt, worker)) continue;
    const projected = project({ ...entry.tasks[index], worker_id: workerId }, task, entry, worker, scope, true);
    if (!projected.run_count) continue;
    tasks[index] = projected;
    planned.set(workerId, id);
  }

  activity.runs = [];
  for (const worker of workers.values()) {
    if (!scope.includes(worker.session_id)) continue;
    const kind = liveKind(worker);
    if (!kind) continue;
    activity.runs.push({
      worker_id: worker.id, run_count: worker.run_count, session_id: worker.session_id, kind,
      relation: planned.has(worker.id) ? "planned" : outside.has(worker.id) ? "outside" : "unlinked",
      task_id: planned.get(worker.id) ?? outside.get(worker.id) ?? null
    });
  }
  return activity;
}

export function projectQueues(entries) {
  const verified = readIntegrations(join(supervisorRoot, "data", "verified-integrations.json"));
  const shared = board && entries.find(entry => entry.file === board.file && entry.queue.name === board.name);
  const scope = shared ? [board.primary, board.service] : [];
  const pairs = shared ? readPairs() : [];
  const ids = new Set(entries.flatMap(entry => entry.tasks.map(row => row.worker_id)).filter(Boolean));
  for (const { receipt } of pairs) ids.add(receipt.worker_id);
  const workers = readSnapshot(ids, scope);
  const tickets = readBuildTurns();
  return entries.map(entry => {
    const { queue, ...summary } = entry;
    const dir = join(supervisorRoot, "queues");
    const io = { sameRoot, documentBytes, plainDirectory };
    const cycle = queueCycle(entry, dir, io);
    if (cycle) {
      summary.autonomous = true;
      summary.paused = cycle.paused;
      summary.lead_limit = null;
    }
    const tasks = entry.tasks.map((row, index) => {
      const worker = workers?.get(row.worker_id);
      const task = queue.tasks[index];
      const current = verifiedIntegration(verified, entry.name, row, task) ??
        project(row, task, entry, worker, entry === shared ? scope : []);
      return cycle ? cycle(task, current, worker) : current;
    });
    if (entry === shared) {
      summary.activity = sharedActivity(entry, tasks, pairs, workers, scope);
      const limit = liveCapacity(entry, dir, io);
      if (limit === null) {
        summary.capacity_error = true;
        delete summary.activity.provider_limit;
      } else if (limit && workers) summary.activity.provider_limit = limit;
    }
    for (const task of tasks) {
      const turn = tickets.get(task.worker_id + ":" + task.run_count);
      if (turn && (turn.kind === "acceptance"
        ? task.status === "running" && task.phase === "acceptance" : task.cycle?.stage === "prepare")) task.build = turn;
    }
    const sources = new Map();
    const bindings = new Set();
    const ambiguous = new Set();
    for (const task of tasks) {
      sources.set(task.id, sources.has(task.id) ? null : task);
      if (bindings.has(task.worker_id)) ambiguous.add(task.worker_id);
      bindings.add(task.worker_id);
    }
    for (const task of tasks) {
      if (!task.requires) continue;
      for (const item of task.requires) {
        const source = sources.get(item.id);
        if (!source?.run_count || ambiguous.has(source.worker_id) || source.status === "unknown") continue;
        item.source_status = source.status;
        if (source.status === "done") item.source_decision = source.decision;
        if (source.status === "running" && !source.phase.startsWith("reviewing")) item.source_phase = source.phase;
      }
    }
    const counts = {};
    for (const { status } of tasks) counts[status] = (counts[status] ?? 0) + 1;
    return { ...summary, tasks, counts, active_count: (counts.running ?? 0) + (counts.pending ?? 0) };
  });
}
