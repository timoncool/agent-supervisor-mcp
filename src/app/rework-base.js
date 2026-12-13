// Deduplicate actual commits rather than spending a fixed retry count on
// unrelated integrations. The caller must still verify every run receipt.
export function verifyRefresh(seen, base, target, isAncestor) {
  const sha = /^[0-9a-f]{40}$/;
  if (!sha.test(base) || !sha.test(target) || target === base ||
      seen.has(target) || !isAncestor(base, target)) throw Error("base_refresh_unsafe");
  seen.add(base);
  seen.add(target);
  return target;
}

// A worker cannot repair formatting in a sibling's unchanged, tracked file.
// Return a diagnostic only; this never makes a failing check successful.
export function sharedFormatFailure(brief, worker, git) {
  const norm = s => s.replaceAll("\\", "/").replace(/^\/\/\?\//, "").replace(/\/+$/, "");
  const {base_commit:base,worktree_path:tree} = worker;
  if (!tree || !/^[a-f0-9]{40}$/.test(base) || !brief.owned_paths?.length) return null;
  const owned = brief.owned_paths.map(p => norm(p).toLowerCase());
  if (owned.some(p => !p || /[*?[\]]/.test(p))) return null;
  const prefix = norm(tree) + "/";
  for (const c of worker.acceptance?.checks ?? []) {
    if (c.exit_code !== 1 || !/^cargo fmt\b.* --check$/.test(c.command)) continue;
    for (const [,raw] of String(c.output_tail).matchAll(/^Diff in (.+\.rs):\d+:\s*$/gm)) {
      const path = norm(raw);
      if (!path.startsWith(prefix)) continue;
      const file = path.slice(prefix.length);
      if (!/^src-tauri\/(?:[\w-]+\/)*[\w-]+\.rs$/.test(file)) continue;
      const key = file.toLowerCase();
      if (owned.some(p => key === p || key.startsWith(p + "/"))) continue;
      if (git(tree,["ls-files","--error-unmatch","--",file]).status === 0 &&
          git(tree,["diff","--quiet",base,"--",file]).status === 0) return file;
    }
  }
  return null;
}

// Combine an already necessary review fix with the base refresh. The normal
// resume path still performs the rebase, checks and subsequent review.
export function reworkBase(brief, worker, git) {
  const {base_commit: base, worktree_path: tree} = worker;
  const tip = git(brief.cwd, ["rev-parse", "HEAD"]);
  const head = tip.stdout?.trim();
  const sha = /^[a-f0-9]{40}$/;
  if (tip.status !== 0 || !sha.test(head) || !sha.test(base) || !tree)
    throw Error("unsafe_rework_ref");
  if (head !== base && git(brief.cwd, ["merge-base","--is-ancestor",base,head]).status !== 0)
    throw Error("unsafe_rework_history");
  for (const cwd of [tree, brief.cwd]) {
    const status = git(cwd, ["status","--porcelain"]);
    if (status.status !== 0 || typeof status.stdout !== "string")
      throw Error("unsafe_rework_tree");
    if (status.stdout.trim() !== "")
      throw Error(cwd === tree ? "unsafe_rework_tree" : "unsafe_rework_main_busy");
  }
  if (head === base) return {};
  return {rebase_onto:head, context_files:brief.context.files.map(({path}) => ({path}))};
}

// Only a transient integration edit is retryable. The caller has not yet
// requested a writer slot; repeat the entire probe, including HEAD and ancestry.
export async function waitForReworkBase(brief, worker, git, pause, retries = 90) {
  for (let attempt = 0; ; attempt++) {
    try {
      return reworkBase(brief, worker, git);
    } catch (error) {
      if (error.message !== "unsafe_rework_main_busy" || attempt >= retries) throw error;
      await pause();
    }
  }
}
