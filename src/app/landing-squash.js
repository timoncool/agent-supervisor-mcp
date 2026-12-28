// A lead can squash several reviewed rounds into one commit. Require the
// exact before/after blob IDs, modes and literal paths, not a whitespace-
// insensitive patch ID. Unrelated later commits must not become the receipt.
function exactSquash(git, target, base, workerHead, targetHead) {
  const diff = ["diff", "--no-renames", "--no-ext-diff", "--ignore-submodules=none", "-z"];
  const names = git(target, [...diff, "--name-only", base, workerHead]);
  if (!names || names.length > 16000 || names.includes("\uFFFD")) return null;
  const paths = names.split("\0").filter(Boolean);
  const range = `${base}..${targetHead}`;
  const sha = git(target, ["--literal-pathspecs", "log", "--first-parent", "-1", "--format=%H", range, "--", ...paths]).trim();
  if (!sha || git(target, ["rev-list", "-1", "--parents", sha]).trim().split(/\s+/).length !== 2) return null;
  const raw = (from, to, files = []) => git(target,
    ["--literal-pathspecs", ...diff, "--raw", "--no-abbrev", from, to, "--", ...files], { encoding: "buffer" });
  const net = raw(base, workerHead);
  if (!net.length || !net.equals(raw(sha + "^", sha)) || raw(sha, targetHead, paths).length) return null;
  return sha;
}

export function detectSquash(git, proof, commits, target, base, workerHead, targetHead) {
  if (commits.length < 2 || proof.pending.length !== commits.length || !proof.unseenOnTarget) return;
  const squash = exactSquash(git, target, base, workerHead, targetHead);
  if (!squash) return;
  proof.pending = [];
  proof.alreadyLanded = commits;
  proof.matchedHead = squash;
  proof.matches = commits.map(original => ({ original, target: squash }));
  return true;
}
