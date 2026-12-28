import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dbPath, supervisorRoot } from "../../infra/paths.js";
import { runIdFor } from "../../infra/store/db.js";

const checks = new Set(["pending", "running", "passed", "failed", "interrupted", "cancelled"]);

function isSha(value) {
  return typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value);
}

function isTimestamp(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function parseRecord(text) {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

function readSnapshot(ids) {
  if (!ids.size || !existsSync(dbPath)) return new Map();
  let db;
  let workers, events;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec("BEGIN");
    workers = db.prepare(`
      SELECT t.id, t.title, t.worker, t.project_root, t.followup_of, t.session_id,
             t.session_policy_revision, s.policy_revision, t.status, t.run_count,
             t.acceptance_results, t.landed_at, t.landed_head, t.landed_branch
      FROM tasks t JOIN sessions s ON s.id = t.session_id
      WHERE t.id IN (SELECT value FROM json_each(?))`).all(JSON.stringify([...ids]));
    const runs = workers.filter(w => w.run_count > 0).map(w => [w.id, runIdFor(w.id, w.run_count)]);
    events = db.prepare(`
      SELECT e.task_id, e.seq, e.event_type, e.payload
      FROM json_each(?) r CROSS JOIN task_events e ON e.task_id = json_extract(r.value, '$[0]')
        AND e.run_id = json_extract(r.value, '$[1]')
      WHERE (e.event_type = 'supervisor.landed' AND e.actor = 'supervisor')
         OR (e.event_type = 'lead.rework' AND e.actor = 'lead')
      ORDER BY e.task_id, e.seq`).all(JSON.stringify(runs));
    db.exec("COMMIT");
  } catch (error) {
    // A locked or not-yet-initialized store cannot attest to any delivery.
    if (error.code === "ERR_SQLITE_ERROR" &&
        /database (?:table )?is (?:busy|locked)|unable to open database file|no such (?:table|column)/i.test(error.message)) {
      return new Map();
    }
    throw error;
  } finally {
    db?.close();
  }
  const byId = new Map(workers.map(worker => [worker.id, worker]));
  for (const event of events) {
    const worker = byId.get(event.task_id);
    const payload = parseRecord(event.payload);
    if (payload?.type !== event.event_type || !Number.isSafeInteger(event.seq) || event.seq < 1) continue;
    if (event.event_type === "lead.rework") {
      if (payload.run === worker.run_count) worker.rework = event.seq;
    } else {
      worker.delivery = { seq: event.seq, payload };
    }
  }
  return byId;
}

function sameRoot(left, right) {
  if (typeof left !== "string" || typeof right !== "string" || !isAbsolute(left) || !isAbsolute(right)) return false;
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

const briefsDir = join(supervisorRoot, "briefs");
const briefCache = new Map();

function fileVersion(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

function localBrief(path) {
  if (!isAbsolute(path) || !path.endsWith(".json") || path.includes("\0")) return null;
  const child = relative(briefsDir, path);
  if (isAbsolute(child) || child.includes(":") || child.split(sep).includes("..")) return null;
  const file = join(briefsDir, child);
  try {
    let dir = briefsDir;
    if (!lstatSync(dir).isDirectory()) return null;
    for (const part of child.split(sep).slice(0, -1)) {
      dir = join(dir, part);
      if (!lstatSync(dir).isDirectory()) return null;
    }
    const stat = lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n) return null;
    const version = fileVersion(stat);
    const cached = briefCache.get(file);
    if (cached?.version === version) return cached.binding;
    if (!sameRoot(realpathSync.native(file), join(realpathSync.native(supervisorRoot), "briefs", child))) return null;
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    let brief;
    try {
      if (fileVersion(fstatSync(fd, { bigint: true })) !== version) return null;
      brief = parseRecord(readFileSync(fd, "utf8"));
      if (fileVersion(fstatSync(fd, { bigint: true })) !== version) return null;
    } finally {
      closeSync(fd);
    }
    if (!brief?.title) return null;
    const binding = {
      title: brief.title, cwd: brief.cwd, followup_of: brief.followup_of, session_id: brief.session_id,
      session_policy_revision: brief.session_policy_revision,
      session: { id: brief.session?.id, policy_revision: brief.session?.policy_revision }
    };
    briefCache.set(file, { version, binding });
    if (briefCache.size > 2048) briefCache.delete(briefCache.keys().next().value);
    return binding;
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EACCES", "EPERM", "EBUSY", "ELOOP", "ENAMETOOLONG", "EINVAL"].includes(error.code)) return null;
    throw error;
  }
}

function matches(worker, task, queue, name, landed) {
  if (!worker || !Number.isSafeInteger(worker.run_count) || worker.run_count < 1) return false;
  const result = task.result;
  if (result?.workerId != null && result.workerId !== worker.id) return false;
  for (const run of [task.run, result?.run]) {
    if (run != null && (!Number.isSafeInteger(run) || run < 1 || run > worker.run_count)) return false;
  }
  if (typeof task.id !== "string" || !task.id || !worker.title?.trim()) return false;
  if (!sameRoot(task.cwd, worker.project_root)) return false;
  if ((task.runner ?? queue.runner) !== worker.worker) return false;
  const named = worker.session_id === name || worker.session_id === name + "-service";
  const labelled = worker.title.startsWith(task.id + ": ") || worker.title.startsWith(task.id + " · ");
  const historical = !named || !labelled;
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

function confirmedLand(worker) {
  const event = worker.delivery?.payload;
  if (!event || (event.run != null && event.run !== worker.run_count) ||
      !isSha(worker.landed_head) || event.head !== worker.landed_head ||
      !worker.landed_branch?.trim() || event.branch !== worker.landed_branch ||
      !isTimestamp(worker.landed_at) || event.landed_at !== worker.landed_at ||
      !sameRoot(event.target, worker.project_root)) return false;
  const manual = event.manual_integration;
  if (event.source === "manual_integration") {
    return manual?.run === worker.run_count && manual.head === event.head &&
      isSha(manual.base) && isSha(manual.worker) && manual.acceptance != null &&
      typeof manual.evidence === "string" && !!manual.evidence.trim();
  }
  if (manual != null) return false;
  if (event.source === "patch_equivalent") {
    // The list holds worker commits; head is their equivalent on the target branch.
    return Array.isArray(event.already_landed) && event.already_landed.length > 0 && event.already_landed.every(isSha);
  }
  return event.source === "git_land";
}

function project(row, task, entry, worker) {
  const plan = { ...row, projection: true };
  if (row.status === "manual" || row.status === "excluded") return plan;
  const unknown = { ...plan, status: "unknown", phase: "unknown", finished_at: null, error: null,
    run_count: null, acceptance: null, landed_head: null };
  const landed = (worker?.status === "completed" || worker?.status === "failed") && confirmedLand(worker);
  if (!matches(worker, task, entry.queue, entry.name, landed)) {
    return ["landed", "running"].includes(row.status) || (row.status === "done" && row.worker_id) ? unknown : plan;
  }

  const run = worker.run_count;
  const result = parseRecord(worker.acceptance_results);
  const acceptance = result?.run === run && checks.has(result.status) ? result.status : null;
  const current = { ...unknown, run_count: run, acceptance };
  if (worker.status === "queued") return { ...current, status: "running", phase: "queued" };
  if (worker.status === "running") {
    return { ...current, status: "running", phase: run > 1 ? "rework" : "coding", resumed: run > 1 };
  }
  if (worker.status === "completed" && (acceptance === "pending" || acceptance === "running")) {
    return { ...current, status: "running", phase: "acceptance", resumed: row.status !== "running" || run > 1 };
  }
  if (worker.status !== "completed" && worker.status !== "failed") {
    return ["cancelled", "lost", "timed_out"].includes(worker.status)
      ? { ...current, status: "failed", phase: worker.status } : current;
  }
  if (worker.rework && !(landed && worker.delivery.seq > worker.rework)) {
    return { ...current, status: "blocked", phase: "lead.rework" };
  }
  if (landed) {
    return { ...current, status: "landed", phase: "landed", landed_head: worker.landed_head };
  }
  if (["failed", "cancelled", "interrupted"].includes(acceptance)) {
    return { ...current, status: "failed", phase: "acceptance " + acceptance };
  }
  if (worker.status === "failed") return { ...current, status: "failed", phase: "failed" };
  if (worker.delivery || worker.landed_at || worker.landed_head || worker.landed_branch || row.status === "landed") return current;
  if (row.status === "running" && typeof row.phase === "string" && row.phase.startsWith("reviewing") && entry.dispatcher !== false &&
      (task.run ?? task.result?.run ?? 1) === run) {
    return { ...current, status: "running", phase: row.phase };
  }
  if (acceptance === "passed" && (result.passed === true || result.passed === undefined) && isTimestamp(result.finished_at)) {
    return { ...current, status: "done", phase: "done", finished_at: result.finished_at };
  }
  return current;
}

export function projectQueues(entries) {
  const ids = new Set(entries.flatMap(entry => entry.tasks.map(row => row.worker_id)).filter(Boolean));
  const workers = readSnapshot(ids);
  return entries.map(entry => {
    const { queue, ...summary } = entry;
    const tasks = entry.tasks.map((row, index) => project(row, queue.tasks[index], entry, workers.get(row.worker_id)));
    const counts = {};
    for (const { status } of tasks) counts[status] = (counts[status] ?? 0) + 1;
    return { ...summary, tasks, counts, active_count: (counts.running ?? 0) + (counts.pending ?? 0) };
  });
}
