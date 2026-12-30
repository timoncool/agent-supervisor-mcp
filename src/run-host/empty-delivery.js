import { readFileSync } from "node:fs";
import { join } from "node:path";
import { supervisorRoot } from "../infra/paths.js";
import { runGit } from "../infra/git.js";

// A negative verdict, never a test pass. Missing evidence takes the original path.
export function blockedDelivery(task, tree, root = supervisorRoot) {
  if (!tree || task.workspace_kind !== "git_worktree" || !task.owned_paths?.length ||
      !Array.isArray(task.changed_files) || task.changed_files.length || task.followup_of ||
      !/^[a-f0-9]{40,64}$/.test(task.base_commit) || !/^[\w-][\w.-]*$/.test(task.session_id ?? "") ||
      !/^(?:(?:задача|приёмка|работа)\s+)?(?:заблокирован[ао]?|не выполнен[ао]?|blocked)(?:[\s.:;,—-]|$)/iu.test(task.last_message?.trim() ?? ""))
    return false;
  try {
    const file = join(root, "queues", task.session_id + ".json.cargo-cache");
    if (JSON.parse(readFileSync(file, "utf8")).rejectBlockedDelivery !== true) return false;
    return runGit(task.worktree_path, ["rev-parse", task.base_commit + "^{tree}"]) === tree;
  } catch { return false; }
}
