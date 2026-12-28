import { branchOf } from "../domain/worker-branch.js";
import { git, gitTail, lines, ownershipRefusal, targetState } from "./landing.js";

// A receipt describes Git history, not a successful acceptance. No cherry-pick,
// checkout, commit, or fallback to automatic landing on any of these paths.
export function proveManualIntegration(task, receipt, onto) {
  const { head, run } = receipt;
  if (run !== task.run_count || (task.acceptance_results?.run != null && task.acceptance_results.run !== run)) {
    return { error: "manual_run_changed", current_run: task.run_count, acceptance_run: task.acceptance_results?.run };
  }
  if (task.status !== "completed" || task.exit_code !== 0 || task.guard_policy?.preflight ||
      ["pending", "running"].includes(task.acceptance_results?.status)) return { error: "manual_worker_not_ready" };
  const target = task.project_root;
  try {
    if (task.landed_at || task.landed_head) {
      if (!task.landed_at || task.landed_head !== head || !task.landed_branch ||
          (onto && onto !== task.landed_branch) ||
          git(target, ["symbolic-ref", "--short", "HEAD"]).trim() !== task.landed_branch) {
        return { error: "delivery_already_recorded", landed_head: task.landed_head };
      }
      git(target, ["merge-base", "--is-ancestor", head, "HEAD"]);
      return { head, branch: task.landed_branch, source: "existing_receipt" };
    }
    const state = targetState(task, onto);
    if (state.error) return state;
    const cwd = task.worktree_path;
    if (git(cwd, ["symbolic-ref", "--short", "HEAD"]).trim() !== branchOf(task)) return { error: "wrong_worker_branch" };
    const base = task.base_commit;
    if (!base) return { error: "no_base_commit" };
    const worker = git(cwd, ["rev-parse", "HEAD"]).trim();
    const tip = git(target, ["rev-parse", "HEAD"]).trim();
    git(target, ["merge-base", "--is-ancestor", head, tip]);
    git(target, ["merge-base", "--is-ancestor", base, head]);
    git(target, ["merge-base", "--is-ancestor", base, worker]);
    const range = base + ".." + worker;
    if (git(cwd, ["rev-list", "--merges", range])) return { error: "manual_worker_merge" };
    const outside = ownershipRefusal(task);
    if (outside) return outside;
    if (git(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"])) {
      return { error: "manual_uncommitted", reason: "review and checkpoint worker edits first" };
    }
    if (!exactScope(target, base, worker, head, tip)) return { error: "manual_patch_mismatch" };
    if (git(target, ["rev-parse", "HEAD"]).trim() !== tip || git(cwd, ["rev-parse", "HEAD"]).trim() !== worker) {
      return { error: "manual_head_changed" };
    }
    return { head, branch: state.branch, target, source: "manual_integration",
      alreadyLanded: lines(git(cwd, ["rev-list", "--reverse", range])),
      manual: { ...receipt, base, worker, acceptance: task.acceptance_results?.status ?? null } };
  } catch (error) {
    return { error: "manual_proof_failed", reason: gitTail(error) };
  }
}

// Compare the whole net delta, including deletions and modes, while allowing
// unrelated changes in a batch. A later unrelated HEAD is never the receipt.
function exactScope(target, base, worker, head, tip) {
  const diff = ["--literal-pathspecs", "diff", "--no-renames", "--no-ext-diff", "--ignore-submodules=none", "-z"];
  const names = git(target, [...diff, "--name-only", base, worker]);
  if (!names || names.length > 16000 || names.includes("\uFFFD")) return false;
  const paths = names.split("\0").filter(Boolean);
  const raw = (from, to, files = []) => git(target,
    [...diff, "--raw", "--no-abbrev", from, to, "--", ...files], { encoding: "buffer" });
  const last = git(target, ["--literal-pathspecs", "log", "-1", "--first-parent", "--format=%H",
    base + ".." + tip, "--", ...paths]).trim();
  return last === head && raw(base, worker).equals(raw(base, head, paths)) &&
    raw(head, tip, paths).length === 0;
}
