// Read-only projection. Queue files cannot grant rights, mark a worker as
// running or manufacture a landing. No model output, local paths or tokens
// from private journals reach the HTTP response.
import { createHash } from "node:crypto";
import { join } from "node:path";

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const positive = v => Number.isSafeInteger(v) && v > 0;
const stages = new Set(["review", "prepare", "publish", "repair", "observing", "diagnose", "held", "escalated"]);
const leaf = name => typeof name === "string" && /^[\w.-]+$/.test(name) && !name.startsWith(".") && !name.endsWith(".");

export function cycleStage(record, policy, task, row, active, now = Date.now()) {
  if (!["done", "blocked", "failed"].includes(row.status) || !positive(row.run_count) ||
      record?.version !== 1 || record.id !== row.id || record.id !== task.id ||
      record.worker !== row.worker_id || record.worker !== task.worker_id || record.worker !== task.result?.workerId ||
      record.run !== row.run_count || record.run !== task.run || record.run !== task.result?.run ||
      !/^[a-f0-9]{64}$/.test(record.contract) || record.contract !== task.admission?.brief_sha256 ||
      record.policy !== policy || !stages.has(record.phase) ||
      !Number.isSafeInteger(record.returns) || record.returns < 0 ||
      !Number.isSafeInteger(record.errors) || record.errors < 0) return null;
  // A handoff is one queue-level event. Retain the pending action for
  // each run, but never present the previous owner's token as active.
  const stage = !active ? (["held", "escalated"].includes(record.phase) ? record.phase
    : record.phase === "observing" ? "pickup" : record.phase + "Queued") : record.after > now ? "retry"
    : record.phase === "review" && record.token && record.step === "checkpoint" ? "checkpoint"
    : ["held", "escalated", "observing"].includes(record.phase) || record.token ? record.phase
    : record.phase + "Queued";
  const first = String(record.reason ?? "").split(/[\s:]/, 1)[0];
  const problem = ["no_delivery", "integration_failed", "integration_conflict", "target_changed", "dirty_target",
    "transport_unconfirmed", "explicit_hold", "review_unavailable", "cycle_identity_changed", "context_changed"].includes(first)
    ? first : null;
  return { stage, next: record.phase, returns: record.returns, errors: record.errors, problem,
    retry_at: stage === "retry" && Number.isSafeInteger(record.after) && record.after < 8640000000000000
      ? new Date(record.after).toISOString() : null };
}

export function queueCycle(entry, dir, io) {
  if (!leaf(entry.file) || !entry.file.endsWith(".json")) return null;
  const base = join(dir, entry.file);
  const read = suffix => io.documentBytes(dir, entry.file + suffix);
  try {
    const bytes = read(".automation");
    const config = JSON.parse(bytes);
    if (config?.version !== 1 || config.mode !== "auto" || !io.sameRoot(config.queue, base) ||
        !Array.isArray(config.roots)) return null;
    const wake = read(".wake.json");
    const enabled = JSON.parse(wake)?.enabled;
    // The existing stop protocol flips only this bit during a handoff.
    // Recognize that exact delta for display; never grant launch authority.
    const paused = enabled === false && hash(wake.toString("utf8").replace(/("enabled"\s*:\s*)false/, "$1true")) === config.versionHash;
    if (!paused && (enabled !== true || config.versionHash !== hash(wake))) return null;
    const active = !paused && entry.dispatcher === true;
    const policy = hash(bytes);
    const folder = base + ".cycle";
    let exists = false;
    try { exists = io.plainDirectory(folder); } catch { /* first run */ }
    function project(task, row, worker) {
      if (!leaf(task.id) || !worker || !positive(row.run_count) || task.manual_check ||
          task.issuance_unknown || task.result?.issuance_unknown || worker.landed_at || worker.landed_head ||
          !["done", "blocked", "failed"].includes(row.status) || !["done", "blocked", "failed", "running"].includes(task.status) ||
          !/^[a-f0-9]{64}$/.test(task.admission?.brief_sha256) || worker.id !== row.worker_id ||
          row.worker_id !== task.worker_id || row.id !== task.id || worker.run_count !== row.run_count ||
          !config.roots.some(root => root.session_id === worker.session_id &&
            root.policy_revision === worker.session_policy_revision && io.sameRoot(root.cwd, task.cwd) &&
            io.sameRoot(root.cwd, worker.project_root))) return row;
      if (exists) try {
        const record = JSON.parse(io.documentBytes(folder, task.id + ".json"));
        const cycle = cycleStage(record, policy, task, row, active);
        if (cycle) return { ...row, cycle };
      } catch { /* no confirmed journal for this attempt */ }
      if (row.status === "done" && row.run_count >= task.run && !row.waived) {
        // SQL can settle a run before the owner observes its receipt. Never
        // attribute the previous round's review to a newer worker result.
        return { ...row, cycle: { stage: "pickup", next: "pickup",
          returns: null, errors: 0, retry_at: null, problem: null } };
      }
      return row;
    }
    project.paused = !active;
    return project;
  } catch { return null; }
}

export function liveCapacity(entry, dir, io) {
  if (!leaf(entry.file)) return;
  try {
    const setting = JSON.parse(io.documentBytes(dir, entry.file + ".capacity").toString("utf8").replace(/^\uFEFF/, ""));
    if (setting?.version !== 1 || !io.sameRoot(setting.queue, join(dir, entry.file)) ||
        setting.name !== (entry.queue.name ?? null)) return null;
    if (setting.override === null) return;
    const { workers, pools } = setting.override;
    if (!positive(workers) || !pools || typeof pools !== "object" || Array.isArray(pools) ||
        !Object.entries(pools).every(([name, value]) => /^[a-z][a-z0-9-]{0,31}$/.test(name) &&
          !Object.hasOwn(Object.prototype, name) && positive(value))) return null;
    return workers;
  } catch (error) { return error.code === "ENOENT" ? undefined : null; }
}
