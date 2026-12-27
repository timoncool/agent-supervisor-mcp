import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { makeRepo, tempHome, git, gitEnv } from "./helpers.js";
import { sameLegacyCommit } from "../../src/app/land-branch.js";

test("old git_land: a changed committer is safe; tree, base, author, message and receipt are not interchangeable", async t => {
  const home = await tempHome("legacy-land-");
  t.after(() => rm(home, { recursive: true, force: true }));
  const { dir, first, second } = await makeRepo(join(home, "repo"));
  const tree = git(dir, ["rev-parse", second + "^{tree}"]);
  const local = (args, env = {}) => execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8", windowsHide: true, env: { ...gitEnv, GIT_AUTHOR_DATE: "2026-03-01T00:00:00Z", ...env }
  }).trim();
  const commit = (parent, root = tree, message = "same", email = "test@example.org") =>
    local(["commit-tree", root, "-p", parent, "-m", message], { GIT_AUTHOR_EMAIL: email });
  const tip = commit(first);
  git(dir, ["switch", "-q", "--detach", tip]);
  local(["commit", "--amend", "--no-edit", "--allow-empty", "-q"], { GIT_COMMITTER_NAME: "Integrator" });
  const head = git(dir, ["rev-parse", "HEAD"]);
  assert.notEqual(tip, head);
  const task = { project_root: dir, base_commit: first, landed_head: head };
  const receipt = { source: "git_land", head, already_landed: [] };
  assert.equal(await sameLegacyCommit(task, receipt, tip), true);
  for (const variant of [commit(second), commit(first, first + "^{tree}"), commit(first, tree, "other"),
    commit(first, tree, "same", "other@example.org")]) {
    assert.equal(await sameLegacyCommit(task, receipt, variant), false);
  }
  assert.equal(await sameLegacyCommit({ ...task, base_commit: second }, receipt, tip), false);
  for (const variant of [{ worker_head: second }, { source: "manual_integration" },
    { match_complete: false }, { matches: [] }, { already_landed: [first] }, { head: first }]) {
    assert.equal(await sameLegacyCommit(task, { ...receipt, ...variant }, tip), false);
  }
});
