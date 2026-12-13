// Combine an already necessary review fix with the base refresh. The normal
// resume path still performs the rebase, checks and subsequent review.
export function reworkBase(brief, worker, git) {
  const {base_commit: base, worktree_path: tree} = worker;
  const tip = git(brief.cwd, ["rev-parse", "HEAD"]);
  const head = tip.stdout?.trim();
  const sha = /^[a-f0-9]{40}$/;
  if (tip.status !== 0 || !sha.test(head) || !sha.test(base) || !tree)
    throw Error("unsafe_rework_ref");
  if (head === base) return {};
  if (git(brief.cwd, ["merge-base","--is-ancestor",base,head]).status !== 0)
    throw Error("unsafe_rework_history");
  for (const cwd of [tree, brief.cwd]) {
    const status = git(cwd, ["status","--porcelain"]);
    if (status.status !== 0 || status.stdout?.trim() !== "")
      throw Error("unsafe_rework_tree");
  }
  return {rebase_onto:head, context_files:brief.context.files.map(({path}) => ({path}))};
}
