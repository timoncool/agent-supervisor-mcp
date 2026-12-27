import { branchOf } from "../domain/worker-branch.js";
import { ensureTaskWorktree } from "./restore-worktree.js";
import "./compose.js";
import { runGit } from "../infra/git.js";
import { commitLandedEvent } from "../infra/store/events.js";
import { getSession } from "../infra/store/sessions.js";
import { claimIdleTask, getTask, releaseTaskRun } from "../infra/store/tasks.js";
import { proveManualIntegration } from "./manual-landing.js";
import { getWorkItemForTask, recordFact } from "../infra/store/facts.js";
import { checkpointReview, landReviewed } from "./reviewed-landing.js";
import { isSettled } from "./settled.js";
import { landWorker } from "./landing.js";
import { landedReceipt } from "./cleanup-facts.js";
import { cleanupLandedWorker } from "./land-cleanup.js";
import { notifyQueueLanding } from "./queue-land-event.js";
import { existsSync } from "node:fs";

export const git = (cwd, args) => runGit(cwd, args, { timeout: 60000 });

async function recordWorkerLanded(task, { head, branch, target, source = "git_land", alreadyLanded = [], manual, outcome }) {
  const now = new Date().toISOString();
  const landed = { ...task, landed_at: now, landed_head: head ?? null, landed_branch: branch ?? null, updated_at: now };
  const event = await commitLandedEvent(task, {
    type: "supervisor.landed",
    head: head ?? null,
    branch: branch ?? null,
    target: target ?? null,
    source,
    already_landed: alreadyLanded,
    worker_head: manual?.worker ?? outcome?.landed?.at(-1)?.original ?? alreadyLanded.at(-1),
    match_complete: outcome?.match_complete ?? true,
    matches: outcome?.landed
      ? [...outcome.already_landed_matches, ...outcome.landed.map(({ sha, original }) => ({ original, target: sha }))]
      : outcome?.already_landed_matches,
    ...(manual && { manual_integration: manual }),
    ...(outcome?.integration && { integration: outcome.integration }),
    landed_at: now
  });
  const workItem = await getWorkItemForTask(task.id);
  if (workItem && head) {
    await recordFact({
      workItemId: workItem.id,
      scopeType: "work_item",
      scopeId: workItem.id,
      key: "landed",
      value: { head, branch: branch ?? null, source },
      state: "verified",
      sourceEventId: event.id,
      validForSha: head,
      watchedPaths: task.owned_paths ?? [],
      verifiedBy: `supervisor.${source}`
    });
    await recordFact({
      workItemId: workItem.id,
      scopeType: "dependency",
      scopeId: workItem.id,
      key: "landed_delivery_summary",
      value: { task_id: task.id, landed_head: head, branch: branch ?? null, acceptance: task.acceptance_results?.passed === true ? "passed" : "not_configured_or_not_passed", source },
      state: "verified",
      sourceEventId: event.id,
      validForSha: head,
      watchedPaths: task.owned_paths ?? [],
      verifiedBy: `supervisor.${source}`
    });
  }
  return { landed, event };
}

export async function landOneWorkerTask(taskId, options = {}) {
  const claim = await claimIdleTask(taskId);
  if (!claim) return { task_id: taskId, error: (await getTask(taskId)) ? "worker_active" : "task_not_found" };
  let result;
  try { result = await landSettledTask(taskId, options); }
  finally { await releaseTaskRun(taskId, claim); }
  const head = result.head ?? result.matched_head;
  if (head && !result.prepared && (!result.error || result.skipped === "already_in_target")) {
    result.cleanup = await cleanupLandedWorker(taskId, head);
    await notifyQueueLanding(taskId, head);
  }
  return result;
}

async function landSettledTask(taskId, options) {
  const { onto = null, commitMessage = null, ignoreAcceptance = false, allowOutsideOwned = false, skipAlreadyLanded = false } = options;
  const task = await getTask(taskId);
  if (!task) return { error: "task_not_found", task_id: taskId };
  if (options.checkpointRun && (task.run_count !== options.checkpointRun || task.landed_at || options.manualIntegration ||
      ignoreAcceptance || allowOutsideOwned || options.reviewed || commitMessage)) return { error: "review_mismatch", task_id: taskId };
  if (options.reviewed && (options.manualIntegration || !onto || ignoreAcceptance || allowOutsideOwned ||
      commitMessage || task.run_count !== options.reviewed.run || task.base_commit !== options.reviewed.base)) {
    return { error: "review_mismatch", task_id: taskId };
  }
  if (options.reviewed && task.landed_at) {
    return { task_id: taskId, error: "delivery_already_recorded", landed_head: task.landed_head };
  }
  if (task.workspace_kind && task.workspace_kind !== "legacy" && task.workspace_kind !== "git_worktree") {
    return { error: "workspace_kind_not_landable", task_id: taskId, workspace_kind: task.workspace_kind, reason: `${task.workspace_kind} does not create a Git worktree and cannot be landed` };
  }
  const session = task.session_id ? await getSession(task.session_id) : null;
  if (!isSettled(task)) return { error: "worker_active", task_id: taskId, reason: "wait for this run and acceptance to settle before landing" };
  if (session?.approval_state === "waiting_user") return { error: "session_waiting_user", task_id: taskId, reason: "session requires user approval before landing" };
  if (session && task.session_policy_revision !== session.policy_revision) return { error: "session_policy_stale", task_id: taskId, current_revision: session.policy_revision, checked_revision: task.session_policy_revision, reason: "requirements changed; resume with the current objective and rerun acceptance before landing" };
  if (options.manualIntegration) {
    const proof = proveManualIntegration(task, options.manualIntegration, onto);
    if (proof.error) return { task_id: taskId, ...proof };
    if (!task.landed_at) await recordWorkerLanded(task, proof);
    return {
      task_id: taskId, source: proof.source, matched_head: proof.head, match_complete: true,
      lifecycle_recorded: !task.landed_at, skipped: "already_in_target", onto: proof.branch,
      acceptance: task.acceptance_results?.status ?? null
    };
  }
  // Cleanup may have removed the worktree of work that never landed; its branch brings it back.
  if (!task.landed_at) {
    try {
      await ensureTaskWorktree(task);
    } catch (error) {
      return { error: error.code ?? "worktree_restore_failed", task_id: taskId, reason: error.message.split("\n")[0] };
    }
  }
  if (task.landed_at && (!task.worktree_path || !existsSync(task.worktree_path))) {
    try {
      const targetBranch = git(task.project_root, ["symbolic-ref", "--short", "HEAD"]);
      if (onto && onto !== targetBranch) return { error: "wrong_branch", task_id: taskId, current_branch: targetBranch };
      if (!ignoreAcceptance && task.acceptance?.length && task.acceptance_results?.passed !== true) {
        return { error: "acceptance_not_run", task_id: taskId };
      }
      const receipt = landedReceipt(task);
      if (!receipt || receipt.branch !== targetBranch) return { error: "landed_commit_unreachable", task_id: taskId };
      git(task.project_root, ["merge-base", "--is-ancestor", receipt.head, "HEAD"]);
      const matches = receipt.matches;
      return {
        task_id: taskId, title: task.title, status: task.status, branch: branchOf(task),
        landed_at: task.landed_at, landed_head: receipt.head, matched_head: receipt.head, onto: receipt.branch,
        lifecycle_recorded: false, match_complete: receipt.match_complete,
        already_landed: matches ? matches.map(match => match.original) : receipt.already_landed,
        already_landed_matches: matches, uncommitted: [],
        ...(skipAlreadyLanded ? { skipped: "already_landed" } : {
          error: "nothing_to_land", skipped: "already_in_target", reason: `worker commits already on ${targetBranch}`
        })
      };
    } catch {
      return { error: "landed_commit_unreachable", task_id: taskId, reason: "the removed ancestor worktree cannot be skipped without proving its landed commit is on the current target" };
    }
  }
  return landFromCheckout(task, { ...options, onto, commitMessage, ignoreAcceptance, allowOutsideOwned });
}

async function landFromCheckout(task, options) {
  const taskId = task.id;
  if (options.checkpointRun) return { task_id: taskId, ...checkpointReview(task, options.checkpointRun) };
  const outcome = options.reviewed ? await landReviewed(task, options) : landWorker(task, options);
  if (outcome.prepared) return { task_id: taskId, ...outcome };
  if (outcome.error === "nothing_to_land" && outcome.already_landed?.length > 0
    && (outcome.uncommitted ?? []).length === 0) {
    const alreadyRecorded = task.landed_at && task.landed_head === outcome.matched_head;
    if (!alreadyRecorded && outcome.matched_head) {
      await recordWorkerLanded(task, {
        head: outcome.matched_head,
        branch: outcome.onto,
        target: outcome.target,
        source: "patch_equivalent",
        alreadyLanded: outcome.already_landed, outcome
      });
    }
    return {
      task_id: taskId,
      title: task.title,
      status: task.status,
      branch: branchOf(task),
      ...outcome,
      skipped: "already_in_target",
      lifecycle_recorded: !alreadyRecorded && Boolean(outcome.matched_head)
    };
  }
  if (outcome.error) return { task_id: taskId, title: task.title, status: task.status, branch: branchOf(task), ...outcome };
  await recordWorkerLanded(task, { head: outcome.head, branch: outcome.onto, target: outcome.target, alreadyLanded: outcome.already_landed, outcome });
  return { task_id: taskId, title: task.title, status: task.status, branch: branchOf(task), ...outcome };
}

export async function followupChainIds(taskId) {
  const ids = [];
  const seen = new Set();
  let current = taskId;
  for (;;) {
    if (seen.has(current)) throw new Error(`followup cycle detected at ${current}`);
    seen.add(current);
    const task = await getTask(current);
    if (!task) throw new Error(`task not found: ${current}`);
    ids.unshift(current);
    if (!task.followup_of) return ids;
    current = task.followup_of;
  }
}
