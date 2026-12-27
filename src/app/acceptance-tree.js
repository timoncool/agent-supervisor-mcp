// Derive the exact Git tree that a worker's declared output would produce,
// without touching its index or branch. An unavailable snapshot is NEVER
// evidence of a pass: landing will test the assembled checkout instead.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { createHash } from "node:crypto";
import { findOutsideOwnedChanges } from "../domain/owned-changes.js";
import { runGit } from "../infra/git.js";

export function commandDigest(task) {
  return createHash("sha256").update(JSON.stringify([task.acceptance, task.acceptance_timeout_ms ?? null,
    task.workspace_metadata?.setup ?? null])).digest("hex");
}

export function stageOwned(git, paths) {
  if (!paths.length) throw new Error("missing_owned_paths");
  const files = git(["--literal-pathspecs", "ls-files", "-co", "--exclude-standard", "-z", "--", ...paths],
    { encoding: "buffer", maxBuffer: 16 << 20 });
  if (files.length) git(["--literal-pathspecs", "add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: files });
}

export function acceptanceTree(task) {
  const cwd = task.worktree_path;
  if (!cwd || task.workspace_kind !== "git_worktree" || !task.owned_paths?.length) return null;
  let dir;
  try {
    const { mapping } = findOutsideOwnedChanges(task, []);
    if (mapping.length !== task.owned_paths.length) return null;
    const paths = mapping.map(entry => relative(cwd, entry.worker).replaceAll("\\", "/"));
    if (paths.some(p => !p || p.startsWith("../") || p.includes("\0"))) return null;
    dir = mkdtempSync(join(tmpdir(), "supervisor-index-"));
    const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index") };
    const git = (args, options) => runGit(cwd, args, { env, ...options });
    git(["read-tree", "HEAD"]);
    // Absent optional outputs should not trigger a Git pathspec failure.
    stageOwned(git, paths);
    return git(["write-tree"]);
  } catch {
    return null;
  } finally {
    if (dir) {
      try { rmSync(dir, { force: true, recursive: true }); } catch { /* disposable private index */ }
    }
  }
}
