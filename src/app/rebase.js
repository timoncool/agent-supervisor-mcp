// Moving a worker's worktree onto a newer base before it continues: stash its
// uncommitted edits, replay only the commits that are not on the new base yet,
// put the edits back. Any failure leaves the worktree as it was.
import { resolveWorktreeBase, worktreeRef } from "../infra/worktree.js";
import { git, gitTail, lines } from "./landing.js";
import { runGit } from "../infra/git.js";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

function conflictFiles(cwd) {
  try {
    return lines(git(cwd, ["diff", "--name-only", "--diff-filter=U"]));
  } catch {
    return [];
  }
}

// refs/stash is shared by *all* linked worktrees. Even an immediate pop can
// apply a sibling's changes. Pin a normal two-parent stash object privately
// and address it by its immutable object ID on both success and rollback.
const draftRef = "refs/worktree/supervisor-rebase";

function operationInProgress(cwd) {
  for (const marker of ["rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "MERGE_HEAD"]) {
    try {
      const path = git(cwd, ["rev-parse", "--git-path", marker]).trim();
      if (path && existsSync(path.startsWith("/") || /^[A-Za-z]:/.test(path) ? path : join(cwd, path))) return marker;
    } catch {
      // not a repo; the caller reports that
    }
  }
  return null;
}

// Moves a worker's worktree onto a newer commit of the project before the
// worker is resumed. The worktree was cut from base_commit when the worker
// was dispatched; by the time it is sent back for a fix the project's branch
// has often moved on, and a worker that keeps editing the old base does
// work that cannot land.
//
// Exactly the worker's own commits are replayed: `git rebase --onto <onto>
// <base>`, never a plain rebase, whose merge-base start would also replay
// the project's own commits when the base was rewritten. Edits the worker
// left uncommitted (every workspace-write worker: the sandbox keeps .git
// read-only) are stashed around the rebase, untracked files included.
//
// Nothing is left half done. A conflict in the replay aborts the rebase; a
// conflict when the stash comes back resets the branch to where it was and
// pops the stash there, which cannot conflict. Either way the worktree is as
// it was and the caller gets the file list.
//
// Returns { ok: true, noop: true, base_commit, head } when onto is already in
// the branch's history, { ok: true, base_commit: onto, head, replayed,
// stashed } after a real rebase, or { error, reason, files?, git?,
// base_commit, head } with nothing changed.
function applyDraft(cwd, draft, rollback) {
  git(cwd, ["stash", "apply", "-q", draft.oid]);
  if (rollback) {
    git(cwd, ["read-tree", draft.index]);
  } else if (draft.untracked.length) {
    git(cwd, ["--literal-pathspecs", "restore", "--staged", "--pathspec-from-file=-", "--pathspec-file-nul"],
      { input: draft.untracked });
  }
  // A cleanup failure must not cause another reset after a successful apply.
  try { git(cwd, ["update-ref", "-d", draftRef, draft.oid]); } catch { /* retain the recovery ref */ }
}

// Null when the stash is back (or there was none), otherwise git's complaint.
function restoreStash(cwd, stashed) {
  if (!stashed) return null;
  try {
    applyDraft(cwd, stashed, true);
    return null;
  } catch (error) {
    return gitTail(error);
  }
}

// Where the worktree stands, or the reason it cannot be rebased, or a no-op
// when the new base is already behind it.
function rebaseStart(task, ontoCommit) {
  const cwd = task.worktree_path;
  if (!cwd || !existsSync(cwd)) {
    return { error: "no_worktree", reason: "this worker has no worktree (it ran in place), so there is nothing to rebase" };
  }
  const base = resolveWorktreeBase(cwd, worktreeRef(task));
  if (!base) return { error: "no_base_commit", reason: "the commit this worker started from is unknown, so its own commits cannot be told apart for the replay" };
  const inProgress = operationInProgress(cwd);
  if (inProgress) {
    return { error: "rebase_in_progress", reason: `${cwd} has a ${inProgress} in progress; finish or abort it first`, base_commit: base };
  }
  let head;
  try {
    head = git(cwd, ["rev-parse", "HEAD"]).trim();
    if (git(cwd, ["for-each-ref", "--format=%(objectname)", draftRef]).trim()) {
      return { error: "rebase_in_progress", reason: `Unresolved private draft in ${draftRef} at ${cwd}; recover it before resuming`, base_commit: base, head };
    }
  } catch (error) {
    return { error: "no_worktree", reason: `${cwd} has no resolvable HEAD: ${gitTail(error)}`, base_commit: base };
  }
  try {
    git(cwd, ["merge-base", "--is-ancestor", ontoCommit, "HEAD"]);
    // onto is already behind or at this branch: a rebase would move the
    // worker's commits backwards. Nothing to do and base stays.
    return { ok: true, noop: true, base_commit: base, head };
  } catch (error) {
    if (error.status !== 1) {
      return { error: "rebase_failed", reason: `could not compare ${ontoCommit} with HEAD: ${gitTail(error)}`, git: gitTail(error), base_commit: base, head };
    }
  }
  return { cwd, base, head };
}

function splitByPatch(cwd, base, ontoCommit, head) {
  try {
    const commits = lines(git(cwd, ["rev-list", "--reverse", `${base}..HEAD`]));
    const newPatches = new Set(lines(git(cwd, ["cherry", ontoCommit, "HEAD", base]))
      .filter((line) => line.startsWith("+ ")).map((line) => line.slice(2)));
    return { pending: commits.filter((sha) => newPatches.has(sha)), alreadyLanded: commits.filter((sha) => !newPatches.has(sha)) };
  } catch (error) {
    return { error: "rebase_failed", reason: `could not prove which worker patches are already integrated: ${gitTail(error)}`, base_commit: base, head };
  }
}

function stashEdits(cwd, base, head) {
  let dir;
  try {
    const index = git(cwd, ["write-tree"]).trim();
    const untracked = git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"],
      { encoding: "buffer", maxBuffer: 16 << 20 });
    dir = mkdtempSync(join(tmpdir(), "supervisor-rebase-"));
    const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index") };
    const local = args => runGit(cwd, args, { env });
    local(["read-tree", index]);
    local(["add", "-A"]);
    const tree = local(["write-tree"]);
    if (tree === git(cwd, ["rev-parse", head + "^{tree}"]).trim() && tree === index) return { stashed:false };
    const staged = git(cwd, ["commit-tree", index, "-p", head, "-m", "supervisor: worker index"]).trim();
    const oid = git(cwd, ["commit-tree", tree, "-p", head, "-p", staged, "-m", "supervisor: worker draft"]).trim();
    git(cwd, ["update-ref", draftRef, oid, "0".repeat(oid.length)]);
    // Only remove files captured in this worktree. Unlike a clean, a
    // two-tree checkout checks for edits made since the private snapshot.
    local(["read-tree", "-m", "-u", tree, head]);
    return { stashed: { oid, index, untracked } };
  } catch (error) {
    return { error: "rebase_failed", reason: `could not stash the worker's uncommitted edits: ${gitTail(error)}`, git: gitTail(error), base_commit: base, head };
  } finally {
    if (dir) {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* disposable private index */ }
    }
  }
}

// Rebase --onto can replay a patch previously cherry-picked to main and
// conflict with main's later edits. Rebuild only the proven new patches.
function replayPending({ cwd, base, head }, ontoCommit, pending, stashed) {
  try {
    git(cwd, ["reset", "-q", "--hard", ontoCommit]);
    if (pending.length) git(cwd, ["cherry-pick", ...pending], { timeout: 10 * 60 * 1000 });
    return null;
  } catch (error) {
    const files = conflictFiles(cwd);
    try {
      git(cwd, ["cherry-pick", "--abort"]);
    } catch {
      // nothing in progress to abort
    }
    git(cwd, ["reset", "-q", "--hard", head]);
    const popError = restoreStash(cwd, stashed);
    return {
      error: files.length > 0 ? "rebase_conflict" : "rebase_failed",
      reason: files.length > 0
        ? `replaying the worker's commits onto ${ontoCommit.slice(0, 12)} hit a conflict; the worktree is back as it was${popError ? " (but its stash could not be restored: recover refs/worktree/supervisor-rebase in this worktree)" : ""}`
        : `the rebase failed; the worktree is back as it was${popError ? " (but its stash could not be restored: recover refs/worktree/supervisor-rebase in this worktree)" : ""}`,
      files,
      git: gitTail(error),
      base_commit: base,
      head
    };
  }
}

// The replay succeeded; put the uncommitted edits back. If they do not fit the
// new base, go back to the old base, where the same stash pops clean.
function popOntoNewBase({ cwd, base, head }, ontoCommit, draft) {
  try {
    applyDraft(cwd, draft, false);
    return null;
  } catch (error) {
    const files = conflictFiles(cwd);
    const tail = gitTail(error);
    try {
      git(cwd, ["reset", "-q", "--hard", head]);
    } catch {
      // fall through; the stash is still there
    }
    const popError = restoreStash(cwd, draft);
    return {
      error: "stash_conflict",
      reason: `the worker's uncommitted edits conflict with ${ontoCommit.slice(0, 12)}; the worktree is back as it was${popError ? " (but its stash could not be restored: recover refs/worktree/supervisor-rebase in this worktree)" : ""}. Commit them first (land_worker with commit_message) so the conflict is in a commit that can be resolved, or redispatch from the new commit with workspace.base_ref`,
      files,
      git: tail,
      base_commit: base,
      head
    };
  }
}

// This is an opt-in return to the same author, not a merge or an approval.
// Use the private snapshot for unstaged edits. New owned regular files
// may accompany an ordinary text conflict only if their blobs are intact.
// A private safety ref survives process failure. Never create a commit with
// conflict markers and never apply a patch to the integration branch.
function conflictDraft(task, start, target, source = start.head) {
  const { cwd, base, head } = start;
  const read = args => git(cwd, args).trim();
  const branch = "refs/heads/worker/" + task.id;
  const clean = () => read(["symbolic-ref", "HEAD"]) === branch &&
    read(["rev-parse", "HEAD"]) === head && !read(["status", "--porcelain=v1", "--untracked-files=all"]);
  if (task.workspace_kind !== "git_worktree" || !task.project_root || !task.owned_paths?.length ||
      !Array.isArray(task.acceptance) || !task.acceptance.includes("git diff --check") || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(target) ||
      base !== task.base_commit || !clean() || read(["merge-base", "--all", target, head]) !== base ||
      read(["rev-parse", "--absolute-git-dir"]) === read(["rev-parse", "--path-format=absolute", "--git-common-dir"])) return null;
  const owned = new Set(task.owned_paths.map(p => relative(task.project_root, resolve(task.project_root, p)).replaceAll("\\", "/")));
  let parts;
  try {
    git(cwd, ["merge-tree", "--write-tree", "--name-only", "-z", "--no-messages", target, source]);
    return null; // normal replay is still the default
  } catch (failure) {
    if (failure.status !== 1 || failure.signal || !failure.stdout) return null;
    parts = String(failure.stdout).split("\0");
  }
  const tree = parts.shift();
  if (parts.pop() !== "" || !parts.length || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(tree)) return null;
  const edits = (a, b) => git(cwd, ["diff", "--no-ext-diff", "--no-renames", "--raw", "--no-abbrev", "-z", a, b]).split("\0");
  const files = (a, b) => {
    const items = edits(a, b);
    if (items.pop() !== "" || !items.length || items.length % 2) return null;
    const names = new Map();
    for (let i = 0; i < items.length; i += 2) {
      const add = /^:000000 100644 0+ ([0-9a-f]+) A$/.exec(items[i]);
      if ((!add && !/^:100644 100644 [0-9a-f]+ [0-9a-f]+ M$/.test(items[i])) || !owned.has(items[i + 1])) return null;
      names.set(items[i + 1], add?.[1] ?? null);
    }
    return names;
  };
  const original = files(base, source), draft = files(target, tree);
  if (!original || !draft || [...draft].some(([path,blob]) => original.get(path)!==blob)) return null;
  for (const path of parts) {
    if (draft.get(path)!==null) return null;
    const bytes = git(cwd, ["cat-file", "blob", tree + ":" + path], { encoding: "buffer", maxBuffer: 16 << 20 });
    if (bytes.includes(0) || !bytes.includes("<<<<<<< " + target) || !bytes.includes(">>>>>>> " + source)) return null;
  }
  const backup = "refs/worktree/supervisor-return/" + source;
  if (read(["for-each-ref", "--format=%(objectname)", backup]) !== source)
    git(cwd, ["update-ref", backup, source, "0".repeat(source.length)]);
  if (!clean()) throw new Error("worker changed before conflict return");
  // A two-tree checkout refuses intervening local edits. CAS the branch only
  // after a successful checkout. Restore the previous index on any failure.
  git(cwd, ["read-tree", "-m", "-u", head, tree]);
  try {
    git(cwd, ["read-tree", target]);
    git(cwd, ["update-ref", branch, target, head]);
  } catch (error) {
    git(cwd, ["read-tree", tree]);
    git(cwd, ["read-tree", "-m", "-u", tree, head]);
    throw error;
  }
  return { ok: true, base_commit: target, head: target, previous_head: head, replayed: 0,
    conflict_draft: parts, backup, draft_tree: tree };
}

export function rebaseWorktree(task, ontoCommit, { returnConflict = false } = {}) {
  const start = rebaseStart(task, ontoCommit);
  if (start.error || start.noop) return start;
  const { cwd, base, head } = start;
  if (returnConflict) {
    try {
      const draft = conflictDraft(task, start, ontoCommit);
      if (draft) return draft;
    } catch (error) {
      return { error: "rebase_failed", reason: "could not prepare a private conflict draft: " + gitTail(error), base_commit: base, head };
    }
  }
  const split = splitByPatch(cwd, base, ontoCommit, head);
  if (split.error) return split;
  const stash = stashEdits(cwd, base, head);
  if (stash.error) return stash;
  const { stashed } = stash;
  if (returnConflict && stashed && !stashed.untracked.length) {
    try {
      // The snapshot checkout updated a temporary index, not the stat cache
      // of the worker index (notably on a CRLF checkout).
      const unstaged = stashed.index === git(cwd, ["rev-parse", head + "^{tree}"]).trim();
      if (unstaged) {
        if (git(cwd, ["write-tree"]).trim() !== stashed.index ||
            git(cwd, ["rev-parse", "HEAD"]).trim() !== head)
          return { error: "rebase_failed", reason: "worker moved after private snapshot; recover " + draftRef, base_commit: base, head };
        git(cwd, ["read-tree", stashed.index]);
      }
      const draft = unstaged && conflictDraft(task, start, ontoCommit, stashed.oid);
      if (draft) {
        // The private return ref now protects both the draft and its parent.
        try { git(cwd, ["update-ref", "-d", draftRef, stashed.oid]); } catch { /* keep both refs */ }
        return draft;
      }
    } catch (error) {
      const restored = restoreStash(cwd, stashed);
      return { error: "rebase_failed", reason: gitTail(error), restore_error: restored, base_commit: base, head };
    }
  }

  const failed = replayPending(start, ontoCommit, split.pending, stashed);
  if (failed) return failed;
  const newHead = git(cwd, ["rev-parse", "HEAD"]).trim();
  let replayed = 0;
  try {
    replayed = lines(git(cwd, ["rev-list", `${ontoCommit}..HEAD`])).length;
  } catch {
    // reported as 0
  }
  const stashConflict = stashed ? popOntoNewBase(start, ontoCommit, stashed) : null;
  if (stashConflict) return stashConflict;
  return { ok: true, base_commit: ontoCommit, head: newHead, previous_head: head, replayed, already_landed: split.alreadyLanded, stashed: !!stashed };
}
