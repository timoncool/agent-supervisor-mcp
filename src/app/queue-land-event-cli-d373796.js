import { dbPath, supervisorRoot } from "../infra/paths.js";
import { runIdFor } from "../infra/store/db.js";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

const modulePath = fileURLToPath(import.meta.url);
const runtime = resolve(dirname(modulePath), "../..");
const home = join(dirname(runtime), "_as");
const queueDir = join(home, "queues");
const wakeModule = join(home, "queue-wake.mjs");
const manifest = join(runtime, "package.json");
const permissionFields = new Set(["version", "enabled", "queue", "epoch", "bindings",
  "independentFlow", "primary_session_id", "linked_session_id"]);
const nonempty = value => typeof value === "string" && value.trim().length > 0;
const workerId = value => typeof value === "string" && /^[\w-][\w.-]*$/.test(value);
const sha = value => typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
const nativePath = path => process.platform === "win32" && typeof path === "string" ? path.replaceAll("/", "\\") : path;

function physical(path, directory = false) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) return null;
  return realpathSync.native(path) === path ? stat : null;
}

// Pin the physical module pair and database across import and later MCP calls.
const release = join(home, "queue-wake-cli-d373796.mjs");
let installation;
function installed() {
  if (basename(runtime) !== "agent-supervisor-mcp" || nativePath(process.env.SUPERVISOR_HOME) !== home ||
      supervisorRoot !== home || dbPath !== join(home, "data", "supervisor.sqlite") ||
      !physical(runtime, true) || !physical(home, true)) return false;
  const paths = [modulePath, join(dirname(modulePath), "queue-land-event.js"), manifest, wakeModule, release, join(home, "queue-refill.mjs"), dbPath];
  const stats = paths.map(path => physical(path));
  if (!stats.every(Boolean) || createHash("sha256").update(readFileSync(release)).digest("hex") !== "0be26bcb7d59c3f08c5f4e287fe7623a9e19c5608d0fb4c318f3fc27e084ca79") return false;
  const pkg = JSON.parse(readFileSync(manifest, "utf8"));
  if (pkg.name !== "agent-supervisor-mcp" || pkg.version !== "2.1.1" || pkg.type !== "module") return false;
  const identity = JSON.stringify(stats.map((stat, index) => [
    stat.dev, stat.ino, stat.birthtimeMs, ...(paths[index] === dbPath ? [] : [stat.ctimeMs, stat.size])
  ]));
  installation ??= identity;
  return installation === identity;
}

function validBinding(binding) {
  const cwd = nativePath(binding?.cwd);
  return nonempty(binding?.session_id) && nonempty(cwd) && isAbsolute(cwd) && resolve(cwd) === cwd &&
    Object.keys(binding).every(key => ["session_id", "cwd", "policy_revision", "task_ids"].includes(key)) &&
    Number.isSafeInteger(binding.policy_revision) && binding.policy_revision >= 0 &&
    (binding.task_ids === undefined || (Array.isArray(binding.task_ids) &&
      binding.task_ids.length === 1 && nonempty(binding.task_ids[0])));
}

function permission(name) {
  const path = join(queueDir, name);
  const queue = join(queueDir, name.slice(0, -".wake.json".length));
  const stat = physical(path);
  if (!stat || !physical(queue)) return null;
  const bytes = readFileSync(path);
  const doc = JSON.parse(bytes);
  if (doc?.version !== 1 || doc.enabled !== true || nativePath(doc.queue) !== queue ||
      !Object.keys(doc).every(key => permissionFields.has(key)) ||
      !Array.isArray(doc.bindings) || !doc.bindings.length || !doc.bindings.every(validBinding)) return null;
  // An opaque epoch cannot date a receipt earlier than the permission itself.
  const epoch = doc.epoch;
  let since;
  if (Number.isSafeInteger(epoch) && epoch > 0) since = epoch;
  else if (nonempty(epoch)) since = /^\d{4}-\d\d-\d\dT/.test(epoch) ? Date.parse(epoch) : Math.floor(stat.mtimeMs);
  if (!Number.isFinite(since) || since > Date.now()) return null;
  const { tasks } = JSON.parse(readFileSync(queue, "utf8"));
  if (!Array.isArray(tasks)) return null;
  const assignments = [];
  const logicalIds = new Map();
  const workers = new Set();
  const conflicts = new Set();
  for (const task of tasks) {
    if (!nonempty(task?.id)) return null;
    const direct = task.worker_id;
    const result = task.result?.workerId;
    const id = direct ?? result;
    if (logicalIds.has(task.id)) {
      conflicts.add(logicalIds.get(task.id));
      conflicts.add(id);
    }
    logicalIds.set(task.id, id);
    if (id == null) continue;
    if ((result != null && result !== id) || workers.has(id)) {
      conflicts.add(id);
      conflicts.add(result);
    }
    if (!workerId(id)) continue;
    workers.add(id);
    const cwd = nativePath(task.cwd);
    const bindings = doc.bindings.filter(binding => nativePath(binding.cwd) === cwd &&
      (binding.task_ids === undefined || binding.task_ids[0] === task.id));
    if (bindings.length) assignments.push({ id, cwd, bindings });
  }
  return { name, since: new Date(since).toISOString(), assignments, conflicts: [...conflicts].filter(workerId),
    versionHash: createHash("sha256").update(bytes).digest("hex") };
}

function registrations() {
  const permissions = [];
  if (!physical(queueDir, true)) return permissions;
  for (const name of readdirSync(queueDir)) {
    if (!name.endsWith(".json.wake.json") || name === ".json.wake.json") continue;
    try {
      const entry = permission(name);
      if (entry) permissions.push(entry);
    } catch {
      process.stderr.write("[agent-supervisor] invalid queue permission\n");
    }
  }
  return permissions;
}

function completeReceipt(row) {
  if (row.payload_sha256 !== null && createHash("sha256").update(row.payload).digest("hex") !== row.payload_sha256) return false;
  const receipt = JSON.parse(row.payload);
  const { head, branch, target, landed_at, source, already_landed: originals, manual_integration: manual,
    worker_head: tip, matches, match_complete: complete } = receipt;
  if (receipt.type !== "supervisor.landed" || !sha(head) || head !== row.landed_head ||
      !nonempty(branch) || branch !== row.landed_branch || nativePath(target) !== nativePath(row.project_root) ||
      !physical(nativePath(target), true) || landed_at !== row.landed_at || !Number.isFinite(Date.parse(landed_at)) ||
      !Array.isArray(originals) || !originals.every(sha) || new Set(originals).size !== originals.length ||
      (complete !== undefined && complete !== true) || (tip !== undefined && !sha(tip))) return false;
  if (source === "manual_integration") {
    return manual?.head === head && manual.run === row.run_count && nonempty(manual.evidence) &&
      sha(manual.base) && manual.base === row.base_commit && sha(manual.worker) &&
      manual.worker === originals.at(-1) && (tip === undefined || tip === manual.worker) && matches === undefined;
  }
  if (manual !== undefined || !["git_land", "patch_equivalent"].includes(source)) return false;
  const patch = source === "patch_equivalent";
  if (patch && (!originals.length || (tip !== undefined && tip !== originals.at(-1)))) return false;
  if (matches === undefined) return true;
  if (!Array.isArray(matches) || !matches.length || !matches.every(pair => sha(pair?.original) && sha(pair.target)) ||
      new Set(matches.map(pair => pair.original)).size !== matches.length ||
      !originals.every((original, index) => matches[index]?.original === original)) return false;
  // A squash can map several originals to one target, which need not be an original.
  return patch
    ? matches.length === originals.length && matches.some(pair => pair.target === head)
    : matches.length > originals.length && matches.at(-1).target === head &&
      (tip === undefined || matches.at(-1).original === tip);
}

function candidates(db, permissions, taskId) {
  const select = db.prepare(`
    SELECT t.id, t.session_id, t.project_root, t.session_policy_revision, t.landed_at
    FROM tasks t JOIN sessions s ON s.id=t.session_id AND s.policy_revision=t.session_policy_revision
    WHERE t.id=? AND s.approval_state='approved' AND t.landed_at IS NOT NULL
  `);
  const addresses = new Map();
  for (const { since, assignments, conflicts } of permissions) {
    for (const id of conflicts) addresses.set(id, null);
    for (const { id, cwd, bindings } of assignments) {
      if (taskId && id !== taskId) continue;
      const row = select.get(id);
      if (!row || nativePath(row.project_root) !== cwd ||
          !bindings.some(binding => binding.session_id === row.session_id &&
            binding.policy_revision === row.session_policy_revision)) continue;
      // Count competing registrations before applying the replay cutoff.
      if (addresses.has(id) || row.landed_at < since) addresses.set(id, null);
      else addresses.set(id, row);
    }
  }
  return [...addresses.values()].filter(Boolean);
}

async function deliver(taskId, head) {
  if (!installed()) return;
  const permissions = registrations();
  if (!permissions.length) return;
  const names = permissions.map(entry => entry.name);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const addresses = candidates(db, permissions, taskId);
    if (!addresses.length) return;
    const { notifyOptIn } = await import(pathToFileURL(release));
    if (!installed() || JSON.stringify(registrations()) !== JSON.stringify(permissions)) return;
    const proof = db.prepare(`
      SELECT t.run_count, t.base_commit, t.project_root, t.landed_at, t.landed_head, t.landed_branch,
             e.id, e.actor, e.run_id, e.payload, e.payload_sha256
      FROM tasks t JOIN sessions s ON s.id=t.session_id AND s.policy_revision=t.session_policy_revision
      JOIN runs r ON r.task_id=t.id AND r.attempt=t.run_count
      JOIN task_events e ON e.task_id=t.id AND e.run_id=r.id AND e.event_type='supervisor.landed'
      WHERE t.id=? AND t.session_id=? AND t.project_root=? AND t.session_policy_revision=? AND t.landed_at=?
        AND s.approval_state='approved' AND t.status='completed' AND t.exit_code=0
        AND r.run_status='completed' AND t.run_count>0
        AND NOT EXISTS (SELECT 1 FROM run_claims WHERE task_id=t.id)
      LIMIT 2
    `);
    for (const row of addresses) {
      try {
        const events = proof.all(row.id, row.session_id, row.project_root, row.session_policy_revision, row.landed_at);
        const event = events[0];
        if (events.length !== 1 || event.actor !== "supervisor" || !Number.isSafeInteger(event.id) || event.id < 1 ||
            event.run_id !== runIdFor(row.id, event.run_count) || (head && head !== event.landed_head) ||
            !completeReceipt(event)) continue;
        // Only WAKE knows the versioned .consumed key. A callback count,
        // lock or pending handoff is never a reason to advance past a receipt.
        notifyOptIn(queueDir, names, row.id, {});
      } catch {
        process.stderr.write("[agent-supervisor] queue landing deferred\n");
      }
    }
  } finally {
    db.close();
  }
}

export function notifyQueueLanding(taskId, head) {
  if (!workerId(taskId) || !sha(head)) return;
  return deliver(taskId, head).catch(warn);
}

export function replayQueueLandings() {
  return deliver(null, null).catch(warn);
}

function warn() {
  process.stderr.write("[agent-supervisor] queue landing replay deferred\n");
}
