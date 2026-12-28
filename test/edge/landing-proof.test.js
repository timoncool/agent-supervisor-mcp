import { test } from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { landWorker } from "../../src/app/landing.js";
import { git, makeRepo, tempHome } from "./helpers.js";

test("normalization noise only permits a receipt for a commit already in history", async () => {
  const home = await tempHome("supervisor-eol-");
  const { dir } = await makeRepo(join(home, "repo"));
  git(dir, ["config", "core.autocrlf", "false"]);
  git(dir, ["config", "core.safecrlf", "false"]);
  await writeFile(join(dir, "vendor.sh"), "echo hello\r\n");
  await writeFile(join(dir, ".gitattributes"), "*.sh -text\n");
  git(dir, ["add", "vendor.sh", ".gitattributes"]);
  git(dir, ["commit", "-qm", "raw vendor file"]);
  await writeFile(join(dir, ".gitattributes"), "*.sh text eol=lf\n");
  git(dir, ["add", ".gitattributes"]);
  git(dir, ["commit", "-qm", "line ending policy"]);
  const base = git(dir, ["rev-parse", "HEAD"]);
  const worktree = join(home, "worker");
  git(dir, ["worktree", "add", "-b", "worker", worktree, base]);
  await writeFile(join(worktree, "own"), "own\n");
  git(worktree, ["add", "own"]);
  git(worktree, ["commit", "-qm", "accepted"]);
  const head = git(worktree, ["rev-parse", "HEAD"]);
  const task = { id:"eol", project_root:dir, worktree_path:worktree,
    base_commit:base, owned_paths:[join(dir,"own")], acceptance_results:{ status:"passed", passed:true } };
  // Keep the target clean while the worker exposes the checkout mismatch.
  await writeFile(join(dir, "vendor.sh"), "echo hello\n");
  git(dir, ["add", "--renormalize", "vendor.sh"]);
  git(dir, ["commit", "-qm", "normalize vendor file on target"]);
  await writeFile(join(worktree, "vendor.sh"), "echo hello\r\n");
  assert.match(git(worktree, ["status", "--porcelain"]), /M vendor.sh/);
  assert.equal(landWorker(task).error, "outside_owned_paths");
  git(dir, ["merge", "--no-edit", head]);
  const tip = git(dir, ["rev-parse", "HEAD"]);
  const receipt = landWorker(task);
  assert.equal(receipt.matched_head, head, JSON.stringify(receipt));
  assert.equal(receipt.error, "nothing_to_land");
  assert.equal(git(dir, ["rev-parse", "HEAD"]), tip);
  await writeFile(join(worktree, "vendor.sh"), "echo changed\r\n");
  assert.equal(landWorker(task).error, "outside_owned_paths");
});

test("an exact squash maps both rounds to the squash, never a later tip or a changed payload", async () => {
  const home = await tempHome("supervisor-squash-");
  const { dir } = await makeRepo(join(home, "repo"));
  const base = git(dir, ["rev-parse", "HEAD"]);
  const worktree = join(home, "worker");
  git(dir, ["worktree", "add", "-b", "worker", worktree, base]);
  async function commit(root, path, content) {
    await writeFile(join(root, path), content);
    git(root, ["add", "--", path]);
    git(root, ["commit", "-qm", "step"]);
    return git(root, ["rev-parse", "HEAD"]);
  }
  const file = "words [2].txt";
  const first = await commit(worktree, file, "draft\n");
  const second = await commit(worktree, file, "full text\n");
  await commit(dir, "before", "before\n");
  const squash = await commit(dir, file, "full text\n");
  const tip = await commit(dir, "after", "after\n");
  const task = {
    id: "squash", project_root: dir, worktree_path: worktree, base_commit: base,
    owned_paths: [join(dir, file)], acceptance: ["test"],
    acceptance_results: { status: "passed", passed: true, checks: [] }
  };
  const result = landWorker(task);
  assert.equal(result.matched_head, squash, JSON.stringify(result));
  assert.equal(result.match_complete, true);
  assert.deepEqual(result.already_landed_matches, [first, second].map(original => ({ original, target: squash })));
  assert.equal(git(dir, ["rev-parse", "HEAD"]), tip);
  assert.equal(landWorker({ ...task, acceptance_results: { passed: false } }).error, "acceptance_failed");
  await commit(dir, file, "full  text\n");
  assert.equal(landWorker(task).error, "acceptance_stale");
  await commit(dir, file, "full text\n");
  assert.equal(landWorker(task).error, "acceptance_stale", "same endpoint with a different starting blob");
});

test("patch mapping failure does not replay already integrated commits", async (context) => {
  const home = await tempHome("supervisor-landing-proof-");
  const { dir } = await makeRepo(join(home, "repo"));
  const base = git(dir, ["rev-parse", "HEAD"]);
  const worktree = join(home, "worker");
  git(dir, ["worktree", "add", "-b", "worker", worktree, base]);
  await writeFile(join(worktree, "parent.txt"), "parent\n");
  git(worktree, ["add", "parent.txt"]);
  git(worktree, ["commit", "-q", "-m", "parent"]);
  const parentHead = git(worktree, ["rev-parse", "HEAD"]);
  await writeFile(join(dir, "unrelated.txt"), "target\n");
  git(dir, ["add", "unrelated.txt"]);
  git(dir, ["commit", "-q", "-m", "move target"]);
  git(dir, ["cherry-pick", parentHead]);
  await writeFile(join(worktree, "child.txt"), "child\n");
  git(worktree, ["add", "child.txt"]);
  git(worktree, ["commit", "-q", "-m", "child"]);

  const originalExec = childProcess.execFileSync;
  context.mock.method(childProcess, "execFileSync", (command, args, options) => {
    if (args.includes("patch-id")) throw new Error("injected patch mapping failure");
    return originalExec(command, args, options);
  });
  syncBuiltinESMExports();
  context.after(() => {
    context.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const result = landWorker({
    id: "proof", project_root: dir, worktree_path: worktree, base_commit: base,
    owned_paths: [join(dir, "parent.txt"), join(dir, "child.txt")],
    acceptance_results: { status: "passed", passed: true, checks: [] }
  });
  assert.ok(!result.error, JSON.stringify(result));
  assert.equal(result.landed.length, 1);
  assert.deepEqual(result.already_landed, [parentHead]);
  assert.equal(result.match_complete, false);
  assert.match(result.match_error, /injected patch mapping failure/);
  assert.equal((await readFile(join(dir, "child.txt"), "utf8")).trim(), "child");
});
