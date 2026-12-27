import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";

export const REBASE_WAIT_EXIT = 75;
export const MAX_LANDING_REBASES = 5;
export const REBASE_BEGIN = "[REBASE_BEGIN] ";
export const REBASE_WAIT = "[REBASE_WAIT] ";

const active = new Set(["queued", "running"]);
const stopped = new Set(["cancelled", "lost", "timed_out"]);
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export function readLandingWorker(database, id) {
  const db = new DatabaseSync(database, { readOnly: true, timeout: 5000 });
  try {
    const row = db.prepare(
      "SELECT id, status, run_count, base_commit, exit_code, signal, attention_reason, " +
      "acceptance_results, landed_at, landed_head, push_verified_at FROM tasks WHERE id = ?"
    ).get(id);
    if (!row) return null;
    return { ...row, acceptance: JSON.parse(row.acceptance_results ?? "null") };
  } finally {
    db.close();
  }
}

export function rebaseVerdict(row, receipt) {
  if (!row || row.id !== receipt.id || row.run_count > receipt.run) return "worker_identity_changed";
  if (row.run_count < receipt.run) return "waiting";
  if (row.landed_at || row.landed_head || row.push_verified_at) return "delivery_already_recorded";
  if (row.base_commit !== receipt.base) return "worker_identity_changed";
  if (stopped.has(row.status)) return "worker_" + row.status;
  const acceptance = row.acceptance?.run === receipt.run ? row.acceptance : null;
  if (active.has(row.status) || ["pending", "running"].includes(acceptance?.status)) return "waiting";
  if (row.status !== "completed" && row.status !== "failed") return "worker_state_unknown";
  if (row.exit_code == null && row.signal == null && row.attention_reason !== "start_failed") return "waiting";
  if (acceptance?.status === "passed" && acceptance.passed === true) return "passed";
  if (acceptance?.status === "failed" && acceptance.passed === false) return "acceptance_failed";
  if (["cancelled", "interrupted"].includes(acceptance?.status)) return "acceptance_" + acceptance.status;
  return "worker_" + row.status + "_without_acceptance";
}

export async function waitForRebasedWorker(read, receipt, {
  waitMs = 60_000, pollMs = 5_000, now = Date.now, pause = sleep,
} = {}) {
  const deadline = now() + waitMs;
  for (;;) {
    const verdict = rebaseVerdict(read(receipt.id), receipt);
    if (verdict !== "waiting") return verdict;
    const timeLeft = deadline - now();
    if (timeLeft <= 0) return "in_flight";
    await pause(Math.min(pollMs, timeLeft));
  }
}

export async function waitForTerminalRebase(read, receipt, {
  observe = waitForRebasedWorker, onWaiting = () => {},
} = {}) {
  for (;;) {
    const verdict = await observe(read, receipt);
    if (verdict !== "in_flight") return verdict;
    onWaiting(receipt);
  }
}

function readMarker(out, marker) {
  const lines = out.split(/\r?\n/).filter((line) => line.startsWith(marker));
  if (lines.length !== 1) return null;
  try { return JSON.parse(lines[0].slice(marker.length)); } catch { return null; }
}

export function receiptForLandingWait(result, before, read) {
  if (!before) return null;
  if (result.code === REBASE_WAIT_EXIT && !result.timedOut) {
    const receipt = readMarker(result.out, REBASE_WAIT);
    if (receipt?.id === before.id && receipt.run === before.run_count + 1 && sha.test(receipt.base ?? "")) return receipt;
    return null;
  }
  // A killed client may have received acceptance_stale and started the native
  // rebase before it wrote the final marker. Require both the preceding marker
  // (which is before any canonical write) and the next native run of the same ID.
  const begin = result.timedOut && readMarker(result.out, REBASE_BEGIN);
  if (begin?.id !== before.id || begin.run !== before.run_count) return null;
  const row = read(before.id);
  if (row?.id !== before.id || row.run_count !== before.run_count + 1 || row.base_commit === before.base_commit ||
      !sha.test(row.base_commit ?? "") || row.landed_at || row.landed_head || row.push_verified_at) return null;
  return { id: row.id, run: row.run_count, base: row.base_commit };
}

export function landingSucceeded(result) {
  return result.code === 0 && !result.timedOut && /^\[OK\] pushed\s*$/m.test(result.out);
}

export async function driveLanding({ id, invoke, read, observe = waitForRebasedWorker, onWaiting = () => {} }) {
  for (let count = 0; count <= MAX_LANDING_REBASES; count++) {
    const before = read(id);
    if (!before) return { ok: false, reason: "landing_worker_not_found (" + id + ")" };
    if (before.landed_at || before.landed_head || before.push_verified_at) {
      return { ok: false, reason: "delivery_already_recorded (" + id + ")" };
    }
    const result = await invoke(MAX_LANDING_REBASES - count);
    if (landingSucceeded(result)) return { ok: true, reason: "" };
    const receipt = receiptForLandingWait(result, before, read);
    if (!receipt) {
      if (result.timedOut) return { ok: false, reason: "land_delivery_uncertain_after_timeout (" + id + ")" };
      const reason = /rebase_conflict/.test(result.out) ? "rebase_conflict" : result.out.trim().replace(/\r?\n/g, " | ").slice(-260);
      return { ok: false, reason: reason || "land_wave_failed (" + id + ")" };
    }
    if (count === MAX_LANDING_REBASES) return { ok: false, reason: "landing_rebase_limit (" + id + ")" };
    const verdict = await waitForTerminalRebase(read, receipt, { observe, onWaiting });
    if (verdict !== "passed") return { ok: false, reason: verdict + " after rebase (" + id + ")" };
  }
}
