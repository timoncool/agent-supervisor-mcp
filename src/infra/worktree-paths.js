import { existsSync } from "node:fs";
import { join } from "node:path";
import { runGit, runGitAsync } from "./git.js";

// Without the pointer Git can walk up into a completely different checkout.
export const hasCheckout = cwd => Boolean(cwd && existsSync(join(cwd, ".git")));
const options = { timeout: 15000, noOptionalLocks: true, rawPaths: true, trim: false, maxBuffer: 16 << 20 };
const status = ["status", "--porcelain=v1", "-z", "--untracked-files=all"];
const committed = base => ["diff", "--name-only", "-z", base, "HEAD", "--"];
const reflog = branch => ["reflog", "show", "--format=%H", branch];
const creation = output => output.trim().split("\n").at(-1) || null;

export function resolveWorktreeBase(cwd, { baseCommit = null, branch = null } = {}) {
  if (baseCommit || !branch) return baseCommit;
  try { return creation(runGit(cwd, reflog(branch), options)); }
  catch { return null; }
}

// Porcelain -z names the destination first, then the source without XY.
// Preserve the board's destination-only view. The ownership path below
// disables rename detection to require authorization for BOTH endpoints.
function paths(cwd, dirty, history) {
  const names = new Set();
  const records = dirty.split("\0");
  for (let i = 0; i < records.length; i++) {
    const row = records[i];
    if (!row) continue;
    names.add(row.slice(3));
    if (/[RC]/.test(row.slice(0, 2))) i++;
  }
  for (const name of history.split("\0")) if (name) names.add(name);
  return Array.from(names, name => join(cwd, name));
}

// Do not collapse this to one base-to-disk diff: an uncommitted reversal
// must not conceal a committed change. No patch, numstat or HEAD lookup.
export function ownershipPaths(cwd, ref) {
  if (!hasCheckout(cwd)) return { error: "no_worktree" };
  const base = resolveWorktreeBase(cwd, ref);
  if (!base) return { error: "no_base_commit" };
  try {
    const dirty = runGit(cwd, [...status, "--no-renames"], options);
    const history = runGit(cwd, ["diff", "--no-renames", "--name-only", "-z", base, "HEAD", "--"], options);
    if (dirty.includes("\uFFFD") || history.includes("\uFFFD")) return { error: "diff_failed" };
    return { paths: paths(cwd, dirty, history) };
  } catch {
    // Unlike the UI, never accept partial evidence (including a buffer overflow).
    return { error: "diff_failed" };
  }
}

export function readWorktreeChanges(cwd, ref = {}) {
  if (!hasCheckout(cwd)) return [];
  let dirty;
  try { dirty = runGit(cwd, status, options); }
  catch { return []; }
  const base = resolveWorktreeBase(cwd, ref);
  try { return paths(cwd, dirty, base ? runGit(cwd, committed(base), options) : ""); }
  catch { return paths(cwd, dirty, ""); }
}

export async function readWorktreeChangesAsync(cwd, { baseCommit, branch }) {
  if (!hasCheckout(cwd)) return [];
  const git = args => runGitAsync(cwd, args, options);
  try {
    const dirty = await git(status);
    const base = baseCommit || (branch && creation(await git(reflog(branch)).catch(() => "")));
    return paths(cwd, dirty, base ? await git(committed(base)).catch(() => "") : "");
  } catch { return []; }
}
