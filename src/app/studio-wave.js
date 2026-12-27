import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

function normalizeQueuePath(path) {
  return String(path || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function normalizeOwnedQueuePath(cwd, path) {
  const text = String(path || "").replace(/\\/g, "/");
  const absolute = isAbsolute(text) ? resolve(text) : resolve(cwd || process.cwd(), text);
  return normalizeQueuePath(absolute);
}

function queuePathsOverlap(cwdA, pathsA, cwdB, pathsB) {
  if (normalizeQueuePath(cwdA) !== normalizeQueuePath(cwdB)) return false;
  const left = (Array.isArray(pathsA) && pathsA.length ? pathsA : ["."]).map((path) => normalizeOwnedQueuePath(cwdA, path));
  const right = (Array.isArray(pathsB) && pathsB.length ? pathsB : ["."]).map((path) => normalizeOwnedQueuePath(cwdB, path));
  return left.some((a) => right.some((b) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)));
}

export function dependencyIds(task) {
  if (Array.isArray(task.depends_on)) return task.depends_on;
  if (typeof task.depends_on === "string" && task.depends_on) return [task.depends_on];
  return [];
}

export function verifiedChecks(worker, brief) {
  const a = worker.acceptance;
  const input = brief.acceptance?.commands;
  const commands = typeof input === "string" ? [input] : input;
  return worker.status === "completed" && a?.configured === true && a.status === "passed" &&
    a.passed === true && Number.isInteger(a.run) && a.run > 0 && a.run === worker.run_count && !a.stale && Array.isArray(commands) && commands.length > 0 &&
    Array.isArray(a.checks) && a.checks.length === commands.length &&
    a.checks.every((c, i) => {
      const command = typeof commands[i] === "string" ? commands[i] : commands[i]?.command;
      return Boolean(command) && c?.command === command && c.exit_code === 0 &&
        !c.timed_out && !c.cancelled && !c.empty_test_run && !c.error && c.passed !== false;
    });
}

export function queueConflict(a, b) {
  if (a.lane && a.lane === b.lane) return true;
  const writerVsReader = (w, r) => Array.isArray(r.read_paths) && r.read_paths.length > 0 &&
    queuePathsOverlap(w.cwd, w.owned_paths, r.cwd, r.read_paths);
  return queuePathsOverlap(a.cwd, a.owned_paths, b.cwd, b.owned_paths) ||
    writerVsReader(a, b) || writerVsReader(b, a);
}

// Index one scheduling pass, not the queue on disk. Store prefixes separately
// from exact paths: two different files below src/ do not lock each other.
function prefixIndex() {
  const exact = new Set();
  const parents = new Set();
  function* ancestors(path) {
    for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) yield path.slice(0, i);
  }
  return {
    add(path) {
      if (exact.has(path)) return;
      exact.add(path);
      for (const parent of ancestors(path)) parents.add(parent);
    },
    overlaps(path) {
      if (exact.has(path) || parents.has(path)) return true;
      for (const parent of ancestors(path)) if (exact.has(parent)) return true;
      return false;
    },
  };
}

export function reservationIndex(initial = []) {
  const lanes = new Set();
  const roots = new Map();
  function visit(task, insert) {
    if (task.lane) {
      if (insert) lanes.add(task.lane);
      else if (lanes.has(task.lane)) return true;
    }
    const root = normalizeQueuePath(task.cwd);
    if (!roots.has(root)) {
      if (!insert) return false;
      roots.set(root, { writers: prefixIndex(), readers: prefixIndex() });
    }
    const { writers, readers } = roots.get(root);
    const writes = Array.isArray(task.owned_paths) && task.owned_paths.length ? task.owned_paths : ["."];
    for (const item of writes) {
      const path = normalizeOwnedQueuePath(task.cwd, item);
      if (insert) writers.add(path);
      else if (writers.overlaps(path) || readers.overlaps(path)) return true;
    }
    if (Array.isArray(task.read_paths)) {
      for (const item of task.read_paths) {
        const path = normalizeOwnedQueuePath(task.cwd, item);
        if (insert) readers.add(path);
        else if (writers.overlaps(path)) return true;
      }
    }
    return false;
  }
  for (const row of initial) visit(row, true);
  return { add: task => visit(task, true), conflicts: task => visit(task, false), hasLane: lane => lanes.has(lane) };
}

export function selectReadyQueueTasks(tasks, activeTasks, providerLimits = {}, poolOf = task => task.runner || "codex", index = reservationIndex) {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  if (byId.size !== tasks.length) throw Error("duplicate_task");
  const busy = index(activeTasks);
  const usage = new Map();
  for (const task of activeTasks) {
    const pool = poolOf(task);
    usage.set(pool, (usage.get(pool) ?? 0) + 1);
  }
  const ready = [];
  for (const task of tasks) {
    if (task.status !== "pending") continue;
    if (!dependencyIds(task).every((id) => {
      const parent = byId.get(id);
      return parent?.status === "landed" || (parent?.status === "done" &&
        !parent.owned_paths?.length && !parent.worker_id && !parent.result?.workerId);
    })) continue;
    const runner = poolOf(task);
    const limit = providerLimits[runner] ?? 1;
    if ((usage.get(runner) ?? 0) >= limit) continue;
    if (busy.conflicts(task)) continue;
    ready.push(task);
    usage.set(runner, (usage.get(runner) ?? 0) + 1);
    busy.add(task);
  }
  return ready;
}



// An admission snapshot, not a second scheduler. Never turn "done" into
// "landed": the coordinator supplies verified commits on the current base.
export function previewWave(plan, integrated, running = []) {
  const ids = new Set(plan.tasks.map(t => t.id));
  if (ids.size !== plan.tasks.length) throw Error("duplicate_task");
  const tasks = plan.tasks.map(t => {
    if (!Array.isArray(t.depends_on) || t.depends_on.some(id => !ids.has(id))) throw Error("invalid_dependency");
    const landed = Object.hasOwn(integrated, t.id) ? integrated[t.id] : undefined;
    if (landed !== undefined && (typeof landed !== "string" || !/^[a-f0-9]{40}$/.test(landed))) throw Error("invalid_commit");
    const status = landed ? "landed" : running.some(r => r.id === t.id) ? "running" : "pending";
    return { ...t, status };
  });
  const accepted = new Set(tasks.filter(t => t.status === "landed").map(t => t.id));
  if (tasks.some(t => accepted.has(t.id) && t.depends_on.some(id => !accepted.has(id)))) throw Error("incomplete_ledger");
  const ready = selectReadyQueueTasks(tasks, running, plan.provider_limits);
  return { gates: ready.filter(t => t.runner === "main"), workers: ready.filter(t => t.runner !== "main") };
}

// Only admit a single fresh independent batch. The core dispatcher checks
// each preflight_id against the database and the worker's runtime contract.
export function validateWave(queue, options) {
  if (queue.strict_wave !== true || queue.active !== true || options.land !== false ||
      (options.rounds ?? 3) > 3 || !queue.tasks.length) throw Error("wave_requires_active_no_land");
  if (!/^[a-f0-9]{40}$/.test(queue.base_commit)) throw Error("wave_missing_base");
  const briefs = new Map();
  const snapshot = structuredClone(queue.tasks);
  for (const task of snapshot) {
    if (!task.id || briefs.has(task.id) || task.status !== "pending" ||
        !Array.isArray(task.depends_on) || task.depends_on.length || !task.lane ||
        !isAbsolute(task.brief) || !isAbsolute(task.cwd)) throw Error("wave_not_ready");
    const b = JSON.parse(readFileSync(task.brief, "utf8"));
    if (!b.preflight_id?.trim() || b.workspace?.base_ref !== queue.base_commit ||
        b.workspace.kind !== "git_worktree" || b.sandbox?.network_access !== false ||
        b.sandbox.mode !== "workspace-write") throw Error("wave_invalid_preflight_or_workspace");
    if (!Number.isInteger(queue.provider_limits?.[task.runner]) || queue.provider_limits[task.runner] < 1) throw Error("wave_provider_limit");
    if (task.cwd !== b.cwd || task.runner !== b.runner || task.model !== b.model ||
        !Array.isArray(b.owned_paths) || !b.owned_paths.length ||
        !isDeepStrictEqual(task.owned_paths, b.owned_paths)) throw Error("wave_brief_mismatch");
    const commands = b.acceptance?.commands;
    if (!Array.isArray(commands) || !commands.length ||
        commands.some(c => typeof c !== "string" || !c.trim())) throw Error("wave_missing_acceptance");
    if (!Array.isArray(task.read_paths) || !Array.isArray(b.context?.files)) throw Error("wave_missing_reads");
    const reads = new Set(task.read_paths);
    for (const f of b.context.files) {
      const file = relative(b.cwd, resolve(b.cwd, f.path));
      if (!isAbsolute(file) && !file.startsWith("..")) reads.add(file);
    }
    task.read_paths = [...reads];
    briefs.set(task.id, b);
  }
  if (selectReadyQueueTasks(snapshot, [], queue.provider_limits).length !== briefs.size) {
    throw Error("wave_slot_or_path_conflict");
  }
  return briefs;
}
