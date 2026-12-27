// A reviewer can reject a submission before the expensive compiler phase.
// Neither a verdict file nor time spent waiting can count as a passing test.
// The owner has its own reviewer pool. No provider is launched in this host.
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual as equal } from "node:util";
import { dataDir } from "../infra/paths.js";

const signature = value => createHash("sha256").update(value).digest("hex");
const oid = value => /^[a-f0-9]{40}$/.test(value ?? "");
function read(file) {
  const st = lstatSync(file);
  if (!st.isFile() || st.nlink !== 1 || st.size > 65536 || relative(file, realpathSync.native(file))) throw Error("review_mailbox");
  return JSON.parse(readFileSync(file, "utf8"));
}

export function buildReview(task, tree, commands, dir = dataDir) {
  if (task?.status !== "completed" || task.exit_code !== 0 || task.attention_reason || task.landed_at ||
      task.cancel_requested_at || !task.session_id || !task.id || !Number.isSafeInteger(task.run_count) ||
      !oid(tree) || !oid(task.base_commit) || task.workspace_kind !== "git_worktree" ||
      !task.owned_paths?.length || !Array.isArray(commands) || !commands.some(item =>
        /^cargo(?:\.exe)? (?:test|build|bench)(?:\s|$)/i.test(typeof item === "string" ? item : item?.command))) return;
  try {
    const folder = join(dir, "review-before-build");
    const marker = join(folder, signature(task.session_id) + ".json");
    const owner = read(marker);
    if (owner.version !== 1 || owner.session !== task.session_id || owner.revision !== task.session_policy_revision ||
        !Number.isSafeInteger(owner.pid) || owner.pid < 1 || !/^[a-f0-9]{64}$/.test(owner.identity)) return;
    process.kill(owner.pid, 0);
    const request = { nonce: randomUUID(), owner: owner.identity, worker: task.id, run: task.run_count,
      tree, base: task.base_commit, pid: process.pid };
    const reply = join(folder, request.nonce + ".json");
    return { request, reply, valid() {
      try { process.kill(owner.pid, 0); return equal(read(marker), owner); } catch { return false; }
    } };
  } catch { return; } // no registered autonomous owner: original path
}

// A lost owner, cancellation or missing reply must not turn into an
// approval. Unavailable preflight falls through to the normal review.
export async function waitBuildReview(gate, cancelled, timeoutMs = 12 * 60000 + 30000) {
  const until = Date.now() + timeoutMs;
  while (!cancelled() && Date.now() < until && gate.valid()) {
    try {
      const result = read(gate.reply);
      if (!equal(result.request, gate.request)) return;
      try { unlinkSync(gate.reply); } catch { /* nonce cannot be reused */ }
      if (result.verdict === "fallback") return;
      if (!["issues", "clean", "advisory"].includes(result.verdict) || !/^[a-f0-9]{64}$/.test(result.sha256) ||
          (result.verdict !== "clean" && !result.reason?.trim())) return;
      return result;
    } catch (error) {
      if (error.code !== "ENOENT") return;
    }
    await delay(300);
  }
}

export function preflightRejection(review, started, run) {
  if (!review || review.verdict !== "issues" || review.request.run !== run || !review.reason?.trim()) return;
  return { status: "failed", passed: false, started_at: started, finished_at: new Date().toISOString(),
    run, checks: [], pre_review: review, error: "review_before_build: " + review.reason.slice(0, 6000) };
}
