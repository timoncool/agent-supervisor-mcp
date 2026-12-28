// The long operation is an isolated rehearsal. The short publishing operation
// consumes an exact receipt, never runs tests or resolves a conflict in place.
import { mkdtemp, rmdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { branchOf } from "../domain/worker-branch.js";
import { runGit } from "../infra/git.js";
import { runIdFor } from "../infra/store/db.js";
import { appendTaskEvent, readTaskEventRecords } from "../infra/store/events.js";
import { getSession } from "../infra/store/sessions.js";
import { getTask, overlapAllowed } from "../infra/store/tasks.js";
import { filterWorkspaceSetupChanges } from "../infra/worktree.js";
import { DEFAULT_ACCEPTANCE_TIMEOUT_MS, runAcceptance } from "./acceptance.js";
import { commandDigest } from "./acceptance-tree.js";
import { sharedCargoTarget } from "../domain/prompt.js";
import { commitForWorker, identityEnv, ownershipRefusal, targetState } from "./landing.js";
import { verifiedChecks } from "./studio-wave.js";
import { prepareWorktreeWorkspace, withWorktreeCreationLock } from "./worktree-setup.js";

const hash = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const head = cwd => runGit(cwd, ["rev-parse", "HEAD"]);
const tree = (cwd, ref) => runGit(cwd, ["rev-parse", ref + "^{tree}"]);
const failed = (error, detail) => ({ error, ...(detail && { reason: String(detail.message ?? detail).slice(0, 1500) }) });

function ancestor(root, a, b) {
  try { runGit(root, ["merge-base", "--is-ancestor", a, b]); return true; }
  catch { return false; }
}

function clean(task, cwd, expected) {
  const files = runGit(cwd, ["ls-files", "--others", "--exclude-standard", "-z"], { trim: false, maxBuffer: 16 << 20 });
  if (filterWorkspaceSetupChanges({ ...task, worktree_path: cwd }, files.split("\0").filter(Boolean)).length) return false;
  try {
    runGit(cwd, ["diff", "--quiet", "HEAD", "--"]);
    runGit(cwd, ["diff", "--cached", "--quiet", "HEAD", "--"]);
    return head(cwd) === expected;
  } catch { return false; }
}

function validateWorker(task, review) {
  const { worktree_path: cwd, acceptance_results: result } = task;
  if (!cwd || task.workspace_kind !== "git_worktree" || !task.owned_paths?.length ||
      task.landed_at || task.cancel_requested_at || task.attention_reason || task.exit_code !== 0 ||
      task.run_count !== review.run || task.base_commit !== review.base ||
      ![review.head, review.base, review.tree].every(v => hash.test(v)) ||
      !/^[a-f0-9]{64}$/.test(review.report_sha256)) return failed("review_mismatch");
  if (!verifiedChecks({ status: task.status, run_count: task.run_count, acceptance: { ...result, configured: true } },
    { acceptance: { commands: task.acceptance } })) return failed("acceptance_not_run");
  if (runGit(cwd, ["symbolic-ref", "--short", "HEAD"]) !== branchOf(task) ||
      head(cwd) !== review.head || tree(cwd, review.head) !== review.tree ||
      !ancestor(cwd, review.base, review.head)) return failed("review_mismatch");
  if (!clean(task, cwd, review.head)) return failed("dirty_worker");
  if (tree(cwd, review.base) === review.tree) return failed("no_delivery");
  return ownershipRefusal(task);
}

// Commit only a finished worker's declared output while claimIdleTask is
// held. This operation never updates the integration checkout or delivery.
export function checkpointReview(task, run) {
  try {
    const cwd = task.worktree_path;
    if (task.run_count !== run || !cwd || task.workspace_kind !== "git_worktree" ||
        !task.owned_paths?.length || task.exit_code !== 0 || task.landed_at || task.cancel_requested_at ||
        task.attention_reason || !hash.test(task.base_commit) ||
        runGit(cwd, ["symbolic-ref", "--short", "HEAD"]) !== branchOf(task) ||
        !ancestor(cwd, task.base_commit, head(cwd))) return failed("review_mismatch");
    if (!verifiedChecks({ status: task.status, run_count: run, acceptance: { ...task.acceptance_results, configured: true } },
      { acceptance: { commands: task.acceptance } })) return failed("acceptance_not_run");
    const refusal = ownershipRefusal(task);
    if (refusal) return refusal;
    const checkpoint = commitForWorker(task, [], { commitMessage: task.title || task.id, allowOutsideOwned: false });
    if (checkpoint.error) return checkpoint;
    const tip = head(cwd);
    if (tip === task.base_commit || tree(cwd, task.base_commit) === tree(cwd, tip)) return failed("no_delivery");
    if (!clean(task, cwd, tip)) return failed("dirty_worker");
    return ownershipRefusal(task) ?? { checkpoint: { run, base: task.base_commit, head: tip, tree: tree(cwd, tip) } };
  } catch (error) { return failed("checkpoint_unavailable", error); }
}

function assemble(task, review, parent) {
  const root = task.project_root;
  if (!ancestor(root, review.base, parent)) return failed("target_diverged");
  let merged = review.tree;
  if (review.base !== parent) {
    try { merged = runGit(root, ["merge-tree", "--write-tree", parent, review.head]); }
    catch (error) {
      return error.status === 1 ? { error: "integration_conflict", files: String(error.stdout ?? "").slice(0, 1600) }
        : failed("integration_unavailable", error);
    }
  }
  if (!hash.test(merged)) return failed("integration_unverified");
  if (tree(root, parent) === merged) return failed("no_delivery");
  // A merge driver or rename must not expand the reviewed write set.
  const changed = (base, next) => new Set(runGit(root, ["diff", "--no-renames", "--name-only", "-z", base, next, "--"],
    { trim: false, maxBuffer: 16 << 20 }).split("\0").filter(Boolean));
  const allowed = changed(review.base, review.head);
  if ([...changed(parent, merged)].some(file => !allowed.has(file))) return failed("outside_owned_paths");
  const direct = parent === review.base && runGit(root, ["show", "-s", "--format=%P", review.head]) === parent;
  const candidate = direct ? review.head : runGit(root, ["commit-tree", merged, "-p", parent, "-F", "-"],
    { env: { ...process.env, ...identityEnv(root) }, input: (task.title || task.id) + "\n" });
  return { parent, candidate, tree: merged };
}

export function requiresCargoRefresh(task, platform = process.platform) {
  return platform === "win32" && task.acceptance.some(check => sharedCargoTarget(check, task));
}

function freshReceipt(task, result) {
  return !requiresCargoRefresh(task) || task.acceptance.every((command, i) =>
    !sharedCargoTarget(command, task) || result.checks[i]?.cargo_local_roots > 0);
}

async function rehearse(task, integration) {
  const { project_root: root, acceptance_results: a } = task;
  const { parent, candidate, tree: merged } = integration;
  if (!a.cargo_batch && task.base_commit === parent && a.tested_tree === merged && a.commands_sha256 === commandDigest(task) && freshReceipt(task, a)) {
    return { method: "worker_tree", finished_at: a.finished_at, checks: a.checks.length };
  }
  // Never run mutating test commands in the source checkout or the worker's
  // reviewed directory. mkdtemp owns this particular path and no other.
  const dir = await mkdtemp(join(dirname(task.worktree_path), ".verify-"));
  const cwd = join(dir, "checkout");
  let created = false;
  try {
    await withWorktreeCreationLock(root, async () => {
      runGit(root, ["worktree", "add", "--detach", cwd, candidate], { timeout: 180000 });
      created = true;
    });
    await prepareWorktreeWorkspace(task.workspace_metadata?.setup, root, cwd, task.id);
    if (!clean(task, cwd, candidate)) return failed("integration_setup_changed_tree");
    const result = await runAcceptance(task.acceptance, {
      sharedWorker: overlapAllowed() || requiresCargoRefresh(task) ? task : undefined, integration: true,
      cwd, run: task.run_count, taskId: task.id, baseCommit: parent,
      timeoutMs: task.acceptance_timeout_ms ?? DEFAULT_ACCEPTANCE_TIMEOUT_MS
    });
    if (!result.passed || result.checks.length !== task.acceptance.length || !freshReceipt(task, result)) {
      const check = result.checks.find(x => !x.passed);
      return { error: "integration_failed", command: check?.command, reason: check?.output_tail?.slice(-4000) ?? result.error };
    }
    if (!clean(task, cwd, candidate)) return failed("integration_result_changed_tree");
    return { method: "integration_tree", finished_at: result.finished_at, checks: result.checks.length };
  } finally {
    if (created) await withWorktreeCreationLock(root, async () => {
      runGit(root, ["worktree", "remove", "--force", cwd], { timeout: 180000 });
    });
    await rmdir(dir).catch(() => {});
  }
}

const receiptKind = "supervisor.integration_tested";
const invalidated = new Set(["lead.escalated", "lead.rework", "supervisor.landed", "lead.rejected"]);

async function prior(task, identity) {
  const run = runIdFor(task.id, task.run_count);
  const records = await readTaskEventRecords(task.id, 200);
  for (const row of records.reverse()) {
    if (invalidated.has(row.event_type) && (!row.run_id || row.run_id === run)) return { blocked: true };
    if (row.actor !== "supervisor" || row.run_id !== run || row.event_type !== receiptKind) continue;
    const e = row.event;
    if (Object.entries(identity).every(([key, value]) => value === e[key])) return e;
    // A newer review supersedes the previous one, even on the same tree.
    return null;
  }
  return null;
}

function intact(root, proof) {
  try {
    return [proof.parent, proof.candidate, proof.tree].every(v => hash.test(v)) &&
      tree(root, proof.candidate) === proof.tree &&
      runGit(root, ["show", "-s", "--format=%P", proof.candidate]) === proof.parent;
  } catch { return false; }
}

async function current(task, onto, review, identity) {
  const row = await getTask(task.id);
  if (!row || row.project_root !== task.project_root || row.worktree_path !== task.worktree_path ||
      row.session_id !== task.session_id || commandDigest(row) !== identity.commands_sha256 ||
      JSON.stringify(row.owned_paths) !== JSON.stringify(task.owned_paths)) return failed("review_mismatch");
  const session = row.session_id && await getSession(row.session_id);
  if (session && (session.approval_state === "waiting_user" || session.policy_revision !== row.session_policy_revision)) {
    return failed("session_policy_stale");
  }
  return validateWorker(row, review) ?? targetState(row, onto);
}

async function publish(task, onto, review, identity, proof) {
  const root = task.project_root;
  return withWorktreeCreationLock(root, async () => {
    const state = await current(task, onto, review, identity);
    if (state.error) return state;
    const latest = await prior(task, identity);
    if (latest?.candidate !== proof.candidate || !intact(root, proof)) return failed("preparation_stale");
    const tip = head(root);
    const recovered = tip === proof.candidate || ancestor(root, proof.candidate, tip);
    if (!recovered) {
      if (tip !== proof.parent) return failed("preparation_stale");
      // No --force, branch switch, reset, generated merge commit or overwrite
      // of ignored user files. If a concurrent writer won, re-prepare instead.
      runGit(root, ["merge", "--ff-only", "--no-overwrite-ignore", proof.candidate]);
      if (head(root) !== proof.candidate) return failed("integration_not_published");
    }
    const after = targetState(task, onto);
    if (after.error) return after;
    return {
      onto, target: root, head: proof.candidate, integration: proof, recovered,
      landed: [{ sha: proof.candidate, original: review.head, subject: task.title }],
      already_landed: [], already_landed_matches: [], match_complete: true, uncommitted: []
    };
  });
}

export async function landReviewed(task, { onto, reviewed: review, prepareOnly = false, preparedHead }) {
  try {
    if (!onto || !review || Boolean(prepareOnly) === Boolean(preparedHead)) return failed("review_mismatch");
    const root = task.project_root;
    const identity = {
      branch: onto, run: review.run, base: review.base, worker_head: review.head, worker_tree: review.tree,
      report_sha256: review.report_sha256, commands_sha256: commandDigest(task),
      ...(requiresCargoRefresh(task) ? { cargo_checkout_refresh: 1 } : {})
    };
    const old = await prior(task, identity);
    if (old?.blocked) return failed("review_invalidated");
    if (!prepareOnly) {
      if (!old || old.candidate !== preparedHead) return failed("preparation_stale");
      return await publish(task, onto, review, identity, old);
    }
    const state = await current(task, onto, review, identity);
    if (state.error) return state;
    const parent = head(root);
    if (old && intact(root, old) && (parent === old.parent || ancestor(root, old.candidate, parent))) {
      return { prepared: true, candidate: old.candidate, integration: old, reused: true };
    }
    const integration = assemble(task, review, parent);
    if (integration.error) return integration;
    const result = await rehearse(task, integration);
    if (result.error) return result;
    const checked = await current(task, onto, review, identity);
    if (checked.error) return checked;
    if (head(root) !== parent) return failed("preparation_stale");
    if ((await prior(task, identity))?.blocked) return failed("review_invalidated");
    const receipt = { type: receiptKind, ...identity, ...integration, ...result };
    await appendTaskEvent(task.id, receipt, { runId: runIdFor(task.id, task.run_count), actor: "supervisor" });
    return { prepared: true, candidate: receipt.candidate, integration: receipt };
  } catch (error) {
    return failed("integration_unavailable", error);
  }
}
