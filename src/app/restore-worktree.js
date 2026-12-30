// Only landed branches may have been retired. Restore their original tip,
// never the project's newer HEAD or another worker's landing.
import { retiredHead } from "./land-branch.js";
import { branchOf } from "../domain/worker-branch.js";
import "./compose.js";
import { gitBin, gitSucceeds, runGit } from "../infra/git.js";
import { runToExit } from "../infra/process.js";
import { runIdFor } from "../infra/store/db.js";
import { appendTaskEvent } from "../infra/store/events.js";
import { updateWorkItemDelivery } from "../infra/store/records.js";
import { prepareWorktreeWorkspace, withWorktreeCreationLock } from "./worktree-setup.js";
import { existsSync } from "node:fs";
import { hasCheckout } from "../infra/worktree-paths.js";

function deliveryStepOf(task) {
  if (task.push_verified_at) return "push_verified";
  return task.landed_at ? "landed" : "draft";
}

// True when a worktree was restored, false when there was nothing to do
// (already present, or the task never had one). Throws when the worktree is
// gone and cannot be brought back, so no caller carries on somewhere else.
export async function ensureTaskWorktree(task) {
  if (!task.worktree_path || !task.project_root) return false;
  function presentCheckout() {
    if (!existsSync(task.worktree_path)) return false;
    if (hasCheckout(task.worktree_path)) return true;
    const error = new Error("worker directory lost its .git; preserve its files and repair the checkout before continuing");
    error.code = "worktree_unrecoverable";
    throw error;
  }
  if (presentCheckout()) return false;
  const branch = branchOf(task);
  const tip = retiredHead(task);
  if (!tip && !gitSucceeds(task.project_root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])) {
    const error = new Error(`the worktree of ${task.id} is gone and its branch ${branch} does not exist, so it cannot be restored`);
    error.code = "worktree_unrecoverable";
    throw error;
  }
  const restored = await withWorktreeCreationLock(task.project_root, async () => {
    if (presentCheckout()) return false;
    await runToExit(gitBin(), ["-C", task.project_root, "worktree", "prune"]).catch(() => {});
    const present = tip && gitSucceeds(task.project_root, ["show-ref", "--verify", "--quiet", "refs/heads/" + branch]);
    if (present && runGit(task.project_root, ["rev-parse", "--verify", "refs/heads/" + branch]) !== tip)
      throw new Error("retired worker branch was recreated at a different commit");
    const args = tip && !present
      ? ["-b", branch, task.worktree_path, tip] : [task.worktree_path, branch];
    await runToExit(gitBin(), ["-C", task.project_root, "worktree", "add", ...args]);
    return true;
  });
  if (!restored) return false;
  const setup = task.workspace_metadata?.setup ?? null;
  if (setup) {
    try {
      await prepareWorktreeWorkspace(setup, task.project_root, task.worktree_path, task.id);
    } catch (error) {
      // A worktree without its setup would look restored and fail at the first command.
      await runToExit(gitBin(), ["-C", task.project_root, "worktree", "remove", "--force", task.worktree_path]).catch(() => {});
      throw error;
    }
  }
  await updateWorkItemDelivery(task.id, deliveryStepOf(task)).catch(() => null);
  await appendTaskEvent(task.id, { type: "supervisor.worktree_restored", branch, restored_at: new Date().toISOString() },
    { runId: runIdFor(task.id, task.run_count ?? 1), actor: "supervisor" }).catch(() => null);
  return true;
}
