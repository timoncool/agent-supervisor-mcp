// Build a disposable preflight tree. Patches may come from older bases,
// but every before-image must still match HEAD byte for byte. Do not run
// merge drivers, touch a worker index or move any ref in the project.
import { mkdtemp, rmdir, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { runGit, runGitAsync } from "../infra/git.js";
import { privateCheckout } from "../infra/private-checkout.js";
import { findOutsideOwnedChanges } from "../domain/owned-changes.js";
import { acceptanceTree } from "./acceptance-tree.js";
import { identityEnv, ownershipRefusal } from "./landing.js";
import { withWorktreeCreationLock } from "./worktree-setup.js";

const hash = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const rustSource = /^(?:[\w.-]+\/)*(?:src|tests)\/(?:[\w.-]+\/)*[\w.-]+\.rs$/;
const raw = { trim: false, maxBuffer: 16 << 20, noOptionalLocks: true };

// Never advertise a lockfile edit, deletion, mixed patch or empty tree
// as a source batch. Worker-reported changed_files includes reverted edits,
// so read the immutable Git objects, not UI activity or a path heuristic.
export async function batchSources(task, tree) {
  const { project_root: root, base_commit: base } = task;
  if (![tree, base].every(v => hash.test(v)) || !task.owned_paths?.length || task.workspace_metadata?.setup) return;
  const diff = await runGitAsync(root, ["diff", "--no-ext-diff", "--raw", "--no-renames",
    "--no-abbrev", "-z", base, tree, "--"], raw);
  const parts = diff.split("\0");
  if (parts.pop() !== "" || !parts.length || parts.length % 2) return;
  const files = [];
  for (let i = 0; i < parts.length; i += 2) {
    const [mode, next, prior, blob, status] = parts[i].split(" ");
    const name = parts[i + 1];
    if (!rustSource.test(name) || name.split("/").some(s => s === ".." || s === ".") ||
        !hash.test(prior) || !hash.test(blob) || next !== "100644" ||
        !(mode === ":100644" && status === "M" || mode === ":000000" && status === "A")) return;
    files.push({ name, prior: status === "A" ? undefined : prior, blob });
  }
  if (findOutsideOwnedChanges(task, files.map(f => f.name)).outside.length) return;
  return files;
}

// An offer is a hint. Recheck the checkout, the complete patch and its
// before-images against the actual integration parent at lease acquisition.
export async function batchPatch(task, tree, parent) {
  const { project_root: root, base_commit: base } = task;
  if (![tree, parent, base].every(v => hash.test(v)) || !task.owned_paths?.length || task.workspace_metadata?.setup) return;
  await privateCheckout(task.worktree_path, task, false);
  await runGitAsync(root, ["merge-base", "--is-ancestor", base, parent]);
  if (acceptanceTree(task) !== tree || ownershipRefusal(task)) return;
  const files = await batchSources(task, tree);
  if (!files) return;
  const current = new Map();
  const listing = await runGitAsync(root, ["--literal-pathspecs", "ls-tree", "-z", parent, "--", ...files.map(f => f.name)], raw);
  for (const line of listing.split("\0").filter(Boolean)) {
    const [info, path] = line.split("\t");
    if (!info.startsWith("100644 blob ")) return;
    current.set(path, info.slice("100644 blob ".length));
  }
  if (files.some(f => f.prior !== current.get(f.name))) return;
  return files;
}

export function disjointPatches(candidates) {
  const claimed = new Set();
  return candidates.filter(({ files }) => {
    const keys = files.map(f => f.name.toLowerCase());
    if (new Set(keys).size !== keys.length || keys.some(k => claimed.has(k))) return false;
    for (const k of keys) claimed.add(k);
    return true;
  });
}

export async function withBatchTree(parent, members, run) {
  const { project_root: root, worktree_path: worker } = members[0].task;
  const dir = await mkdtemp(join(dirname(worker), ".verify-"));
  const cwd = join(dir, "checkout");
  const index = join(dir, "index");
  const env = { ...process.env, GIT_INDEX_FILE: index, ...identityEnv(root) };
  let created = false;
  try {
    await runGitAsync(root, ["read-tree", parent], { env });
    const input = members.flatMap(m => m.files.map(f => "100644 " + f.blob + "\t" + f.name + "\0")).join("");
    runGit(root, ["update-index", "-z", "--index-info"], { env, input });
    const tree = await runGitAsync(root, ["write-tree"], { env });
    const candidate = await runGitAsync(root, ["commit-tree", tree, "-p", parent, "-m", "Cargo group preflight"], { env });
    await withWorktreeCreationLock(root, async () => {
      await runGitAsync(root, ["worktree", "add", "--detach", cwd, candidate], { timeout: 180000 });
      created = true;
    });
    const clean = async () => {
      if (await runGitAsync(cwd, ["rev-parse", "HEAD"]) !== candidate ||
          await runGitAsync(cwd, ["status", "--porcelain", "--untracked-files=all"], raw)) {
        throw new Error("cargo_batch_tree_changed");
      }
    };
    await clean();
    const result = await run({ cwd, tree });
    await clean();
    return result;
  } finally {
    if (created) await withWorktreeCreationLock(root, () =>
      runGitAsync(root, ["worktree", "remove", "--force", cwd], { timeout: 180000 }));
    await unlink(index).catch(() => {});
    await rmdir(dir).catch(() => {});
  }
}
