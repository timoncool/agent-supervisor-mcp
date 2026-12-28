import { join } from "node:path";
import { lstatSync } from "node:fs";
import { findOutsideOwnedChanges } from "../domain/owned-changes.js";

// A repository may contain CRLF blobs under a newer "text eol=lf" rule.
// Git reports the untouched checkout as modified. This is a receipt ONLY:
// never let a failed ownership check through to commit or cherry-pick.
export function integratedEolReceipt(git, task, base, branch, refusal, commitMessage) {
  if (commitMessage || refusal.error !== "outside_owned_paths") return null;
  const cwd = task.worktree_path;
  const target = task.project_root;
  try {
    const head = git(cwd, ["rev-parse", "HEAD"]).trim();
    git(target, ["merge-base", "--is-ancestor", head, "HEAD"]);
    git(cwd, ["merge-base", "--is-ancestor", base, head]);
    const range = `${base}..${head}`;
    if (head === base || git(cwd, ["rev-list", "--merges", range])) return null;
    const changed = git(cwd, ["log", "--format=", "--no-renames", "--name-only", "-z", range]);
    const files = changed.split("\0").filter(Boolean).map(name => join(cwd, name));
    if (!files.length || changed.includes("\uFFFD") || findOutsideOwnedChanges(task, files).outside.length) return null;
    const dirty = git(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]).split("\0").filter(Boolean);
    if (!dirty.length || dirty.length !== refusal.outside_paths.length) return null;
    for (const entry of dirty) {
      if (!entry.startsWith(" M ") || entry.includes("\uFFFD")) return null;
      const name = entry.slice(3);
      const literal = ["--", name];
      const eol = git(cwd, ["--literal-pathspecs", "ls-files", "--eol", "-z", ...literal]);
      if (!/^i\/crlf\s+w\/crlf\s+attr\/text eol=lf\s*\t/.test(eol)) return null;
      if (!lstatSync(join(cwd, name)).isFile()) return null;
      const blob = git(cwd, ["hash-object", "--no-filters", ...literal]).trim();
      const raw = git(cwd, ["--literal-pathspecs", "diff", "--raw", "-z", "--no-abbrev", head, ...literal]);
      if (!raw.startsWith(`:100644 100644 ${blob} `) && !raw.startsWith(`:100755 100755 ${blob} `)) return null;
    }
    const commits = git(cwd, ["rev-list", "--reverse", range]).trim().split("\n");
    return { error:"nothing_to_land", reason:"worker HEAD already in target; unchanged CRLF files",
      already_landed:commits, already_landed_matches:commits.map(original => ({ original, target:original })),
      matched_head:head, match_complete:true, match_error:null, onto:branch, target, uncommitted:[], base_commit:base };
  } catch {
    return null;
  }
}
