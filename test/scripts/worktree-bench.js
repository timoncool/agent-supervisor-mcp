// Manual benchmark: run this same file against both revisions, without live workers.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { git, makeRepo } from "../edge/helpers.js";

const home = await mkdtemp(join(tmpdir(), "supervisor-bench-"));
process.env.SUPERVISOR_HOME = home;
const { ownershipRefusal } = await import("../../src/app/landing.js");
const { readWorktreeDiff } = await import("../../src/infra/worktree.js");
const original = childProcess.execFileSync;
let calls = 0;
function measure(label, fn) {
  const times = [];
  for (let i = 0; i < 6; i++) {
    calls = 0;
    const then = performance.now();
    fn();
    if (i) times.push(performance.now() - then);
  }
  console.log(label, { calls, median_ms: Math.round(times.sort((a, b) => a - b)[2]) });
}

try {
  const { dir, second: baseCommit } = await makeRepo(join(home, "repo"));
  const wt = join(home, "worker");
  git(dir, ["worktree", "add", "-b", "worker/demo", wt, baseCommit]);
  const files = Array.from({ length: 40 }, (_, i) => "example-" + i + ".txt");
  await Promise.all(files.map(name => writeFile(join(wt, name), name + "\n")));
  git(wt, ["add", "-A"]);
  git(wt, ["commit", "-qm", "fixture"]);
  const task = { id: "demo", base_commit: baseCommit, project_root: dir, worktree_path: wt, owned_paths: files };
  childProcess.execFileSync = (...args) => { calls++; return original(...args); };
  syncBuiltinESMExports();
  measure("diff", () => {
    const diff = readWorktreeDiff(wt, { baseCommit });
    assert.equal(diff.files.length, files.length);
    for (const file of diff.files) assert.ok(file.patch.includes("+" + file.path + "\n"));
  });
  measure("ownership", () => assert.equal(ownershipRefusal(task), null));
} finally {
  childProcess.execFileSync = original;
  syncBuiltinESMExports();
  await rm(home, { recursive: true, force: true });
}
