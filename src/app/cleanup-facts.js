// Reads what the cleanup policy needs to know about one worker's worktree.
import { branchOf, newWorkerBranch } from "../domain/worker-branch.js";
import "./compose.js";
import { ACTIVE_STATUSES, TERMINAL_STATUSES, runIsOver } from "../domain/status.js";
import { gitSucceedsAsync, runGitAsync } from "../infra/git.js";
import { managedWorktreeRoots } from "../infra/paths.js";
import { openDb, runIdFor } from "../infra/store/db.js";
import { listArtifactsForTask } from "../infra/store/records.js";
import { isGroupAlive, isPidAlive } from "../infra/store/tasks.js";
import { resolveWorktreeBase, workspaceSetupIgnorePaths, worktreeRef } from "../infra/worktree.js";
import { checkJunctions, ignoredSetupDigest, verifiedSetupLinks } from "./worktree-setup.js";
import { lstat, realpath, readFile, readdir } from "node:fs/promises";
import { resolve, dirname, join, relative, isAbsolute, sep } from "node:path";
import { fileURLToPath } from "node:url";

// Raw output: porcelain status lines start with a significant space, and a
// quoted path would never match a setup path. Callers trim single values.
const git = (cwd, args) => runGitAsync(cwd, args, { timeout: 15000, noOptionalLocks: true, rawPaths: true, trim: false, maxBuffer: 64 * 1024 * 1024 });
const lines = (text) => text.split("\n").filter(Boolean);

function activeReason(task) {
  // Once the run is over its pids may belong to anyone.
  const settled = runIsOver(task);
  if (!settled && task.pid && isPidAlive(task.pid)) return "worker process is still active";
  if (!settled && task.run_host_pid && isPidAlive(task.run_host_pid)) return "run host process is still active";
  // A lost run can leave a process behind that still writes in the worktree; only a recorded exit rules that out.
  if (task.exit_code == null && isGroupAlive(task.run_host_pid)) return "a process of the worker's run is still active";
  const acceptance = task.acceptance_results;
  if (acceptance?.status === "running" || (acceptance?.supervisor_pid && isPidAlive(acceptance.supervisor_pid))) return "acceptance process is still active";
  return null;
}

// Null when the path is this task's managed worktree on its own branch.
async function identityProblem(task) {
  if (!task.worktree_path || !task.project_root) return "no registered isolated worktree";
  if (task.workspace_kind !== "git_worktree" && task.workspace_kind !== "legacy") return "not an isolated Git workspace";
  const path = resolve(task.worktree_path);
  const root = dirname(path);
  const registration = task.workspace_metadata?.worktree_registration;
  if (!/^[\w.-]+$/.test(task.id) || task.id === "." || task.id === ".." || join(root, task.id) !== path ||
      (registration ? registration.root !== root : !managedWorktreeRoots.has(root))) {
    return "worktree is outside its managed task directory";
  }
  if (task.workspace_metadata?.source_root && resolve(task.workspace_metadata.source_root) !== resolve(task.project_root)) {
    return "project root changed";
  }
  try {
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink()) return "worktree is not a physical directory";
    const physical = await realpath(path);
    if (physical !== join(registration ? registration.physical_root : root, task.id)) return "worktree realpath is unexpected";
    const project = await realpath(task.project_root);
    if (physical === project || (registration && project !== registration.project)) return "unexpected project directory";
    if (!(await lstat(join(path, ".git"))).isFile()) return "missing worktree gitfile";
    const branch = branchOf(task);
    if (![newWorkerBranch(task.id), `codex/${task.id}`].includes(branch) ||
        (await git(path, ["symbolic-ref", "HEAD"])).trim() !== `refs/heads/${branch}`) return "worktree branch ownership is unexpected";
    // Verify this registration directly. Listing every worktree is quadratic
    // across cleanup batches and can exceed both timeout and output limits.
    const admin = await realpath((await git(path, ["rev-parse", "--absolute-git-dir"])).trim());
    const common = await realpath((await git(task.project_root, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim());
    const workerCommon = await realpath((await git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim());
    if (common !== workerCommon || (registration && registration.common !== common)) return "git common directory changed";
    if (dirname(admin) === join(common, "worktrees")) {
      const files = await readdir(admin);
      if (files.includes("locked") || files.some(file => file.endsWith(".lock"))) return "git worktree is locked";
      const backlink = (await readFile(join(admin, "gitdir"), "utf8")).trim();
      if (await realpath(resolve(admin, backlink)) === join(physical, ".git")) return null;
    }
    return "git worktree registration is missing";
  } catch (error) {
    return `cleanup proof failed: ${error.message.split("\n")[0]}`;
  }
}

// Paths the dispatcher linked into the worktree (node_modules and the like)
// are setup, not the worker's output.
function setupFilter(task) {
  const setup = workspaceSetupIgnorePaths(task);
  return (path) => !setup.some((entry) => path === entry || path.startsWith(`${entry}/`));
}

function isLanded(task) {
  if (!task.landed_at || !task.landed_branch || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(task.landed_head)) return false;
  const target = `refs/heads/${task.landed_branch}`;
  return gitSucceedsAsync(task.project_root, ["merge-base", "--is-ancestor", task.landed_head, target]);
}

async function worktreeState(task) {
  const path = resolve(task.worktree_path);
  const keep = setupFilter(task);
  const setup = task.workspace_metadata?.setup;
  const artifacts = await listArtifactsForTask(task.id, -1);
  if (task.run_log) artifacts.push({ uri: task.run_log });
  for (const { uri } of artifacts) {
    const file = uri.startsWith("file:") ? fileURLToPath(uri) : resolve(path, uri);
    const item = relative(path, file);
    if (!isAbsolute(item) && item !== ".." && !item.startsWith(`..${sep}`)) throw new Error("registered artifact inside worktree");
  }
  const links = await verifiedSetupLinks(path, setup);
  if (process.platform === "win32") await checkJunctions(path, links);
  const ignored = await ignoredSetupDigest(path, setup);
  if (ignored && ignored !== task.workspace_metadata?.worktree_registration?.ignored_digest) {
    throw new Error("unknown or changed ignored files");
  }
  const status = await git(path, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignore-submodules=none"]);
  const uncommittedPaths = status.split("\0").filter(Boolean)
    .filter(entry => !entry.startsWith("?? ") || keep(entry.slice(3))).map(entry => entry.slice(3));
  const index = await git(path, ["ls-files", "-v", "-z"]);
  if (index.split("\0").some(entry => /^[a-zS] /.test(entry))) throw new Error("index hides local changes");
  // Without the base the worker's own commits cannot be counted, and "nothing
  // to keep" could not be told from "cannot tell".
  const base = resolveWorktreeBase(path, worktreeRef(task));
  if (!base) throw new Error("the commit this worker started from is unknown");
  const unlandedCommits = lines(await git(path, ["rev-list", `${base}..HEAD`])).length;
  return { uncommittedPaths, unlandedCommits, head: (await git(path, ["rev-parse", "HEAD"])).trim() };
}

export function landedReceipt(task) {
  if (!task.landed_at || !task.landed_branch || !task.landed_head) return null;
  const row = openDb().prepare(`
    SELECT payload FROM task_events WHERE task_id=? AND run_id=? AND actor='supervisor'
      AND event_type='supervisor.landed' ORDER BY seq DESC LIMIT 1
  `).get(task.id, runIdFor(task.id, task.run_count));
  if (!row) return null;
  const receipt = JSON.parse(row.payload);
  if (!["git_land", "manual_integration", "patch_equivalent"].includes(receipt.source) ||
      receipt.head !== task.landed_head || receipt.branch !== task.landed_branch ||
      receipt.landed_at !== task.landed_at || receipt.target !== task.project_root) return null;
  return receipt;
}

async function landProblem(task, facts) {
  if (task.status !== "completed" || task.exit_code !== 0 || task.guard_policy?.preflight) return "not a successful worker run";
  if (!facts.landed) return "landed commit is not reachable on the target branch";
  if (facts.uncommitted) return "uncommitted changes after landing";
  const receipt = landedReceipt(task);
  if (!receipt || receipt.match_complete === false) return "missing or incomplete landing proof for this run";
  const lifecycle = openDb().prepare(`
    SELECT event_type FROM task_events WHERE task_id=?
      AND event_type IN ('supervisor.landed','supervisor.cleanup_removed','supervisor.worktree_restored')
      ORDER BY seq DESC LIMIT 1
  `).get(task.id);
  if (lifecycle?.event_type !== "supervisor.landed") return "worktree restored or replaced after landing";
  const decision = openDb().prepare(`
    SELECT event_type FROM task_events WHERE task_id=? AND run_id=? AND actor='lead'
      AND event_type IN ('lead.rework','lead.review_ok') ORDER BY seq DESC LIMIT 1
  `).get(task.id, runIdFor(task.id, task.run_count));
  if (decision?.event_type === "lead.rework") return "worker returned for rework";
  const tip = receipt.worker_head ?? receipt.manual_integration?.worker;
  if (tip) return tip === facts.head ? null : "worker branch changed after landing";
  // Older receipts did not store the worker tip. Prove its patches against
  // the recorded commit, not whatever has since reached the target.
  const pending = await git(task.project_root, ["rev-list", "--cherry-pick", "--right-only", `${receipt.head}...${facts.head}`]);
  return pending ? "worker commits not covered by the landing proof" : null;
}

export async function cleanupFacts(task, tasks, { landOnly = false } = {}) {
  const facts = {
    active: activeReason(task),
    dependent: tasks.some((other) => ACTIVE_STATUSES.has(other.status) && (other.depends_on ?? []).includes(task.id)),
    terminal: TERMINAL_STATUSES.has(task.status),
    identity: null, landed: false, uncommitted: 0, unlandedCommits: 0, uncommittedPaths: [], head: null,
    finishedAt: Date.parse(task.completed_at ?? task.updated_at ?? "") || null
  };
  if (facts.active || facts.dependent || !facts.terminal) return facts;
  facts.identity = await identityProblem(task);
  if (facts.identity) return facts;
  try {
    const state = await worktreeState(task);
    facts.landed = await isLanded(task);
    facts.uncommittedPaths = state.uncommittedPaths;
    facts.uncommitted = state.uncommittedPaths.length;
    facts.unlandedCommits = state.unlandedCommits;
    facts.head = state.head;
    if (landOnly) facts.identity = await landProblem(task, facts);
  } catch (error) {
    facts.identity = `cleanup proof failed: ${error.message.split("\n")[0]}`;
  }
  return facts;
}
