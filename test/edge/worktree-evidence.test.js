import { test, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { readFile, rm, unlink, writeFile } from "node:fs/promises";
import { git, makeRepo, tempHome } from "./helpers.js";

const home = await tempHome("supervisor-evidence-");
process.env.SUPERVISOR_HOME = home;
const { readWorktreeDiff, readTaskChanges, snapshotTaskOutput, worktreeRef } = await import("../../src/infra/worktree.js");
const { ownershipRefusal, targetState } = await import("../../src/app/landing.js");
const { ensureTaskWorktree } = await import("../../src/app/restore-worktree.js");
const { observedChanges, changeCount } = await import("../../src/interface/web/worktree-reads.js");
after(() => rm(home, { recursive: true, force: true }));

async function fixture(id) {
  const { dir, second } = await makeRepo(join(home, id));
  const wt = join(dir, "checkout");
  git(dir, ["worktree", "add", "-b", "worker/" + id, wt, second]);
  return { id, project_root: dir, worktree_path: wt, base_commit: second, workspace_metadata: { branch: "worker/" + id },
    status: "running", owned_paths: ["first.txt"] };
}

test("an orphan inside another repo is readable by ref but never landing or resume evidence", async () => {
  const task = await fixture("orphan");
  const { worktree_path: wt, project_root: root } = task;
  await writeFile(join(wt, "first.txt"), "committed\n");
  git(wt, ["commit", "-am", "worker"]);
  const checkpoint = git(wt, ["rev-parse", "HEAD"]);
  await writeFile(join(wt, "first.txt"), "private\n");
  await writeFile(join(root, "decoy"), "parent\n");
  await unlink(join(wt, ".git"));
  const read = options => readWorktreeDiff(wt, worktreeRef(task), { projectRoot: root, ...options });
  const diff = read();
  assert.equal(diff.head, checkpoint);
  assert.deepEqual(diff.files.map(f => f.path), ["first.txt"]);
  assert.match(diff.files[0].patch, /\+committed/);
  assert.deepEqual(readTaskChanges(task), []);
  assert.deepEqual(await observedChanges(task), []);
  assert.equal(snapshotTaskOutput(task), null);
  assert.equal(ownershipRefusal(task).error, "ownership_unverified");
  assert.equal(targetState(task).error, "no_worktree");
  await assert.rejects(ensureTaskWorktree(task), { code: "worktree_unrecoverable" });
  assert.equal(await readFile(join(wt, "first.txt"), "utf8"), "private\n");
  task.workspace_metadata.branch = "worker/missing";
  assert.equal(read().error, "worktree_unrecoverable");
  assert.equal(read({ checkpoint }).head, checkpoint);
});

test("ownership checks committed and dirty changes separately, including both sides of a rename", async () => {
  const task = await fixture("paths");
  const wt = task.worktree_path;
  git(wt, ["mv", "second.txt", "allowed.txt"]);
  task.owned_paths.push("allowed.txt");
  assert.deepEqual(ownershipRefusal(task).outside_paths, ["second.txt"]);
  git(wt, ["commit", "-qm", "rename"]);
  assert.deepEqual(ownershipRefusal(task).outside_paths, ["second.txt"]);
  git(wt, ["restore", "--staged", "--worktree", "--source", task.base_commit, "."]);
  assert.deepEqual(ownershipRefusal(task).outside_paths, ["second.txt"]);
  task.owned_paths.push("second.txt");
  await writeFile(join(wt, "setup"), "link placeholder");
  task.workspace_metadata.setup = { links: [{ path: "setup" }] };
  assert.equal(ownershipRefusal(task), null);
  await writeFile(join(wt, "outside file"), "untracked");
  assert.deepEqual(ownershipRefusal(task).outside_paths, ["outside file"]);
  assert.equal(ownershipRefusal({ ...task, base_commit: "0".repeat(40) }).error, "ownership_unverified");
});

test("multi-file patches, rename counts, binary, literal names, paths and shared budget agree with Git", async () => {
  const task = await fixture("diffs");
  const wt = task.worktree_path;
  git(wt, ["mv", "second.txt", "renamed.txt"]);
  for (const name of ["first.txt", "draft[1].txt", "draft1.txt", "中文 文件.txt"]) await writeFile(join(wt, name), name + "\n");
  await writeFile(join(wt, "binary"), Buffer.from([0, 1, 2]));
  git(wt, ["add", "-A"]);
  const read = options => readWorktreeDiff(wt, worktreeRef(task), options);
  const diff = read();
  assert.equal(diff.files.length, 6);
  for (const file of diff.files) {
    const expected = git(wt, ["-c", "core.quotePath=false", "--literal-pathspecs", "diff", "-M", task.base_commit, "--", file.path]);
    assert.equal(file.patch.trim(), expected);
  }
  assert.equal(diff.files.find(file => file.path === "binary").additions, null);
  const renamed = diff.files.find(file => file.path === "renamed.txt");
  assert.equal(renamed.from, "second.txt");
  assert.equal(renamed.additions, 0);
  assert.equal(read({ maxChars: 0 }).truncated_files, 6);
  assert.equal(read({ maxChars: 20 }).truncated_files, 6);
  assert.deepEqual(read({ paths: ["first.txt"] }).files.map(f => f.path), ["first.txt"]);
});

test("concurrent board reads share one observation but never cache a running checkout", async () => {
  const task = await fixture("board");
  git(task.worktree_path, ["mv", "second.txt", "new name.txt"]);
  const one = observedChanges(task);
  assert.equal(one, observedChanges({ ...task }));
  assert.deepEqual(await one, readTaskChanges(task));
  assert.equal(await changeCount(task), 1);
  await writeFile(join(task.worktree_path, "added"), "new");
  assert.equal(await changeCount(task), 2);
});
