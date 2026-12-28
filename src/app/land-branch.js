import { branchOf } from "../domain/worker-branch.js";
import { runGit, runGitAsync } from "../infra/git.js";
import { managedWorktreeRoots } from "../infra/paths.js";
import { openDb, runIdFor } from "../infra/store/db.js";
import { appendTaskEvent } from "../infra/store/events.js";
import { claimIdleTask, getTask, readActiveTasks, releaseTaskRun } from "../infra/store/tasks.js";
import { landedReceipt } from "./cleanup-facts.js";
import { withWorktreeCreationLock } from "./worktree-setup.js";
import { lstat, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

const actor = "land_cleanup";
const sha = value => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
const git = (task, args) => runGitAsync(task.project_root, ["--no-replace-objects", ...args], { timeout: 15000 });
const run = task => runIdFor(task.id, task.run_count);

function retirement(task) {
  const entry = openDb().prepare(`SELECT payload FROM task_events WHERE task_id=? AND run_id=? AND actor=?
    AND event_type IN ('supervisor.branch_retiring','supervisor.branch_removed') ORDER BY seq DESC LIMIT 1`)
    .get(task.id, run(task), actor);
  return entry && JSON.parse(entry.payload);
}

function proof(task, tip) {
  return { task_id: task.id, branch: branchOf(task), run: task.run_count, base: task.base_commit,
    head: task.landed_head, target_branch: task.landed_branch, landed_at: task.landed_at, worker_head: tip };
}

function matches(task, saved) {
  return sha(saved?.worker_head) && Object.entries(proof(task, saved.worker_head)).every(([k, v]) => saved[k] === v);
}

export function retiredHead(task) {
  if (!task.landed_at) return null;
  const saved = retirement(task);
  return saved && matches(task, saved) && landedReceipt(task) ? saved.worker_head : null;
}

async function managedAbsent(task) {
  const path = resolve(task.worktree_path);
  const root = dirname(path);
  const registration = task.workspace_metadata?.worktree_registration;
  if (!/^[a-zA-Z0-9_-]+$/.test(task.id) || join(root, task.id) !== path ||
      (registration ? registration.root !== root || registration.project !== await realpath(task.project_root)
        : !managedWorktreeRoots.has(root))) return false;
  try { await lstat(path); return false; }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const entries = await git(task, ["worktree", "list", "--porcelain", "-z"]);
  return !entries.split("\0").some(s => s === "branch refs/heads/" + branchOf(task) ||
    (s.startsWith("worktree ") && resolve(s.slice(9)).toLowerCase() === path.toLowerCase()));
}

function eligible(task, expected) {
  if (!task || task.status !== "completed" || task.exit_code !== 0 || task.guard_policy?.preflight ||
      task.run_count !== expected.run_count || task.project_root !== expected.project_root ||
      task.worktree_path !== expected.worktree_path || task.landed_head !== expected.landed_head ||
      !sha(task.base_commit) || !sha(task.landed_head) || !task.worktree_path ||
      !["worker/" + task.id, "codex/" + task.id].includes(branchOf(task)) ||
      task.landed_branch === branchOf(task) || ["running", "pending"].includes(task.acceptance_results?.status)) return false;
  const lifecycle = openDb().prepare(`SELECT event_type FROM task_events WHERE task_id=? AND run_id=? AND
    event_type IN ('supervisor.worktree_restored','supervisor.landed','supervisor.cleanup_removed')
    ORDER BY seq DESC LIMIT 1`).get(task.id, run(task));
  const review = openDb().prepare(`SELECT event_type FROM task_events WHERE task_id=? AND run_id=? AND actor='lead'
    AND event_type IN ('lead.hold','lead.rework','lead.review_ok') ORDER BY seq DESC LIMIT 1`).get(task.id, run(task));
  return lifecycle && lifecycle.event_type !== "supervisor.worktree_restored" &&
    (!review || review.event_type === "lead.review_ok");
}

// Older git_land events recorded only the destination SHA. A cherry-pick
// onto the same parent may change just the committer. This is NOT a patch
// equivalence test: compare the complete tree, single parent and authorship.
export async function sameLegacyCommit(task, receipt, tip) {
  if (receipt.source !== "git_land" || receipt.match_complete === false ||
      receipt.worker_head !== undefined || receipt.matches !== undefined ||
      receipt.manual_integration !== undefined || (receipt.already_landed?.length ?? 0) !== 0 ||
      !sha(tip) || !sha(task.base_commit) || !sha(receipt.head) || receipt.head !== task.landed_head) return false;
  const describe = id => git(task, ["show", "--no-patch", "--no-notes", "--no-show-signature",
    "--format=%T%x00%P%x00%an%x00%ae%x00%aI%x00%B%x00", id, "--"]);
  const [worker, landed] = await Promise.all([describe(tip), describe(receipt.head)]);
  const [tree, parent] = worker.split("\0", 2);
  return sha(tree) && parent === task.base_commit && worker === landed;
}

async function inspect(task, receipt, saved) {
  const ref = "refs/heads/" + branchOf(task);
  const target = "refs/heads/" + task.landed_branch;
  await git(task, ["check-ref-format", target]);
  const info = await git(task, ["for-each-ref", "--format=%(refname)|%(objectname)|%(symref)|%(worktreepath)", ref, target]);
  const refs = new Map(info.split("\n").map(line => {
    const [name, tip, symref, checkout] = line.split("|");
    return [name, { tip, symref, checkout }];
  }));
  const worker = refs.get(ref);
  const dest = refs.get(target);
  const tip = worker?.tip ?? saved?.worker_head;
  if (!sha(tip) || !sha(dest?.tip) || dest.symref || worker?.symref || worker?.checkout ||
      (saved && (!matches(task, saved) || saved.worker_head !== tip)) || task.base_commit === tip) return;
  const expected = receipt.worker_head ?? receipt.manual_integration?.worker ??
    receipt.matches?.at(-1)?.original ?? receipt.already_landed?.at(-1);
  if (expected && expected !== tip) return;
  await git(task, ["merge-base", "--is-ancestor", receipt.head, dest.tip]);
  await git(task, ["merge-base", "--is-ancestor", task.base_commit, tip]);
  const ancestor = await git(task, ["merge-base", tip, receipt.head]) === tip;
  if (!expected && !ancestor && !await sameLegacyCommit(task, receipt, tip)) return;
  // An original commit copied by cherry-pick is otherwise collected by Git.
  // Preserve its objects for later diff/restore, not a branch or checkout.
  const archive = "refs/supervisor/checkpoints/" + task.id + "/" + task.run_count;
  if (!worker && !ancestor && await git(task, ["rev-parse", "--verify", archive]) !== tip) return;
  return { ref, target, tip, dest: dest.tip, archive: ancestor ? null : archive, present: !!worker };
}

async function retire(expected) {
  const task = await getTask(expected.id);
  if (!eligible(task, expected)) return "retained";
  const saved = retirement(task);
  if (saved?.type === "supervisor.branch_removed") return "already_removed";
  const receipt = landedReceipt(task);
  if (!receipt || receipt.match_complete === false || !await managedAbsent(task) ||
      (await readActiveTasks()).some(other => other.depends_on?.includes(task.id))) return "retained";
  const evidence = await inspect(task, receipt, saved);
  if (!evidence) return "retained";
  const { ref, target, tip, dest, archive, present } = evidence;
  const record = { ...proof(task, tip), archive };
  const opts = { actor, runId: run(task) };
  if (present) {
    if (!saved) await appendTaskEvent(task.id, { type: "supervisor.branch_retiring", ...record }, opts);
    if (!await managedAbsent(task)) return "retained";
    const transaction = ["start", "verify " + target + " " + dest];
    if (archive) transaction.push("create " + archive + " " + tip);
    transaction.push("delete " + ref + " " + tip, "prepare", "commit", "");
    runGit(task.project_root, ["update-ref", "--no-deref", "--stdin"], { input: transaction.join("\n") });
  }
  await appendTaskEvent(task.id, { type: "supervisor.branch_removed", ...record }, opts);
  return "removed";
}

export async function retireLandedBranch(task) {
  if (!task?.landed_at || !task.project_root || !task.worktree_path) return "retained";
  const claim = await claimIdleTask(task.id);
  if (!claim) return "busy";
  try { return await withWorktreeCreationLock(task.project_root, () => retire(task)); }
  finally { await releaseTaskRun(task.id, claim); }
}
