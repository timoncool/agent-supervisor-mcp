// land_worker: the worker's commits arrive on the dispatch branch in
// order with their messages, a dirty or wrongly-named target is refused
// untouched, a conflict is reported and rolled back, and a worker without
// commits lands nothing but says what it left uncommitted.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dispatchArgs, git, makeRepo, tempHome, waitFor, waitForRunHostExit, withMcp } from "./helpers.js";

const home = await tempHome("supervisor-land-");
const { dir: repo } = await makeRepo(join(home, "repo"));
let worker;
let idle;

async function commitIn(wt, file, text, message) {
  await writeFile(join(wt, file), text);
  git(wt, ["add", "-A"]);
  git(wt, ["commit", "-q", "-m", message]);
  return git(wt, ["rev-parse", "HEAD"]);
}

before(async () => {
  await withMcp({ SUPERVISOR_HOME: home }, async ({ call }) => {
    const created = await call("create_worker", dispatchArgs("lander", repo, { owned_paths: ["step.txt", "first.txt", "scratch.txt"] }));
    worker = await waitFor(call, created.id, (t) => t.status === "completed" && t.exit_code === 0);
    const second = await call("create_worker", dispatchArgs("idle", repo, { owned_paths: ["left.txt"] }));
    idle = await waitFor(call, second.id, (t) => t.status === "completed" && t.exit_code === 0);
  });
  await commitIn(worker.worktree_path, "step.txt", "step one\n", "step 1: add step.txt");
  await commitIn(worker.worktree_path, "first.txt", "one\nand two\n", "step 2: extend first.txt");
  await writeFile(join(worker.worktree_path, "scratch.txt"), "not committed\n");
  await writeFile(join(idle.worktree_path, "left.txt"), "left behind\n");
});

test("a dirty target is refused and left alone", async () => {
  await writeFile(join(repo, "second.txt"), "two\nedited locally\n");
  try {
    await withMcp({ SUPERVISOR_HOME: home }, async ({ call }) => {
      const result = await call("land_worker", { task_id: worker.id });
      assert.equal(result.error, "dirty_target");
      assert.deepEqual(result.dirty_files, ["second.txt"]);
    });
  } finally {
    git(repo, ["checkout", "--", "second.txt"]);
  }
});

test("onto is a guard: a different branch name is refused, nothing is switched", async () => {
  await withMcp({ SUPERVISOR_HOME: home }, async ({ call }) => {
    const result = await call("land_worker", { task_id: worker.id, onto: "dev" });
    assert.equal(result.error, "wrong_branch");
    assert.equal(result.current_branch, "main");
    assert.equal(git(repo, ["symbolic-ref", "--short", "HEAD"]), "main");
  });
});

test("the worker's commits land in order with their messages; uncommitted edits are reported, not landed", async () => {
  const before = git(repo, ["rev-parse", "HEAD"]);
  await withMcp({ SUPERVISOR_HOME: home }, async ({ call }) => {
    const result = await call("land_worker", { task_id: worker.id, onto: "main" });
    assert.equal(result.error, undefined, JSON.stringify(result).slice(0, 400));
    assert.equal(result.onto, "main");
    assert.equal(result.landed.length, 2);
    assert.deepEqual(result.landed.map((c) => c.subject), ["step 1: add step.txt", "step 2: extend first.txt"]);
    assert.notEqual(result.landed[0].sha, result.landed[0].original, "a cherry-pick makes a new commit");
    assert.deepEqual(result.uncommitted, ["scratch.txt"]);
    assert.equal(result.head, git(repo, ["rev-parse", "HEAD"]));
  });
  assert.equal(git(repo, ["rev-list", "--count", `${before}..HEAD`]), "2");
  assert.equal(git(repo, ["show", "HEAD:first.txt"]), "one\nand two");
  assert.equal(git(repo, ["status", "--porcelain"]), "", "the target is clean afterwards");
  assert.throws(() => git(repo, ["cat-file", "-e", "HEAD:scratch.txt"]), "the uncommitted file did not land");
});

test("a conflict is reported with the files and the target is rolled back", async () => {
  await withMcp({ SUPERVISOR_HOME: home }, async ({ call }) => {
    const created = await call("create_worker", dispatchArgs("conflicting", repo, { workspace: { base_ref: "v-first" }, owned_paths: ["first.txt"] }));
    const other = await waitFor(call, created.id, (t) => t.status === "completed" && t.exit_code === 0);
    await commitIn(other.worktree_path, "first.txt", "one\nsomething else\n", "step 3: clash on first.txt");
    const before = git(repo, ["rev-parse", "HEAD"]);
    const result = await call("land_worker", { task_id: other.id });
    assert.equal(result.error, "conflict");
    assert.deepEqual(result.conflicts, ["first.txt"]);
    assert.equal(git(repo, ["rev-parse", "HEAD"]), before, "HEAD did not move");
    assert.equal(git(repo, ["status", "--porcelain"]), "", "no half-applied cherry-pick left behind");
  });
});

test("a worker that committed nothing lands nothing and says how to land its edits", async () => {
  await withMcp({ SUPERVISOR_HOME: home }, async ({ call }) => {
    const result = await call("land_worker", { task_id: idle.id });
    assert.equal(result.error, "nothing_to_land");
    assert.deepEqual(result.uncommitted, ["left.txt"]);
    assert.match(result.reason, /commit_message/);
    const missing = await call("land_worker", { task_id: "codex-none" });
    assert.equal(missing.error, "task_not_found");
  });
});

test("a machine where git has no identity still lands, with a stand-in committer", async () => {
  // git is told to use only configured identities (what a CI runner amounts
  // to), and the global config is pointed at a file that does not exist.
  const noIdentity = {
    SUPERVISOR_HOME: home,
    GIT_CONFIG_GLOBAL: join(home, "no-such-gitconfig"),
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "user.useConfigOnly",
    GIT_CONFIG_VALUE_0: "true",
    GIT_AUTHOR_NAME: "",
    GIT_AUTHOR_EMAIL: "",
    GIT_COMMITTER_NAME: "",
    GIT_COMMITTER_EMAIL: ""
  };
  await withMcp(noIdentity, async ({ call }) => {
    const created = await call("create_worker", dispatchArgs("anonymous", repo, { owned_paths: ["anon.txt"] }));
    const anon = await waitFor(call, created.id, (t) => t.status === "completed" && t.exit_code === 0);
    await writeFile(join(anon.worktree_path, "anon.txt"), "no identity here\n");
    const result = await call("land_worker", { task_id: anon.id, commit_message: "step 5: add anon.txt" });
    assert.equal(result.error, undefined, JSON.stringify(result).slice(0, 400));
    assert.equal(result.landed.length, 1);
  });
  const committer = git(repo, ["log", "-1", "--format=%cn <%ce>"]);
  assert.equal(committer, "agent-supervisor <agent-supervisor@localhost>");
});

test("commit_message commits a workspace-write worker's edits as one commit on its branch and lands it", async () => {
  const before = git(repo, ["rev-parse", "HEAD"]);
  await waitForRunHostExit(home, idle.id);
  const branch = `refs/heads/worker/${idle.id}`;
  let original;
  await withMcp({ SUPERVISOR_HOME: home }, async ({ call }) => {
    const result = await call("land_worker", { task_id: idle.id, commit_message: "step 4: add left.txt" });
    assert.equal(result.error, undefined, JSON.stringify(result).slice(0, 300));
    assert.equal(result.landed.length, 1);
    assert.equal(result.landed[0].subject, "step 4: add left.txt");
    assert.equal(result.landed[0].original, result.committed_for_worker);
    assert.deepEqual(result.uncommitted, []);
    assert.equal(existsSync(idle.worktree_path), false, JSON.stringify(result));
    original = result.committed_for_worker;
    assert.equal(git(repo, ["for-each-ref", "--format=%(objectname)", branch]), "");
  });
  assert.equal(git(repo, ["rev-list", "--count", `${before}..HEAD`]), "1");
  assert.equal(git(repo, ["show", "HEAD:left.txt"]), "left behind");
  assert.equal(git(repo, ["log", "-1", "--format=%s", original]), "step 4: add left.txt");
  assert.equal(git(repo, ["rev-parse", `${original}:left.txt`]), git(repo, ["rev-parse", "HEAD:left.txt"]));
  assert.equal(existsSync(idle.worktree_path), false);
});

test("stale acceptance blocks landing until rerun on the current base or explicitly ignored", async () => {
  const acceptanceHome = await tempHome("supervisor-land-stale-");
  const { dir } = await makeRepo(join(acceptanceHome, "repo"));
  const acceptance = { commands: 'node -e "process.exit(0)"' };
  await withMcp({ SUPERVISOR_HOME: acceptanceHome }, async ({ call }) => {
    const created = await call("create_worker", dispatchArgs("recheck", dir, { acceptance, owned_paths: ["rechecked.txt"] }));
    const worker = await waitFor(call, created.id, (t) => t.status === "completed" && t.exit_code === 0);
    assert.equal(worker.acceptance, "passed");
    await commitIn(worker.worktree_path, "rechecked.txt", "rechecked\n", "rechecked work");

    const bypass = await call("create_worker", dispatchArgs("bypass", dir, { acceptance, owned_paths: ["bypassed.txt"] }));
    const bypassWorker = await waitFor(call, bypass.id, (t) => t.status === "completed" && t.exit_code === 0);
    assert.equal(bypassWorker.acceptance, "passed");
    await commitIn(bypassWorker.worktree_path, "bypassed.txt", "bypassed\n", "bypassed work");

    const advancedHead = await commitIn(dir, "new-base.txt", "unrelated\n", "advance main");
    const refused = await call("land_worker", { task_id: worker.id });
    assert.equal(refused.error, "acceptance_stale");
    assert.equal(refused.behind, 1);
    assert.equal(refused.ref, "main");
    assert.match(refused.reason, /rebase_onto: "HEAD"/);
    assert.equal(git(dir, ["rev-parse", "HEAD"]), advancedHead, "refusal leaves main unchanged");

    const resumed = await call("resume_worker", { task_id: worker.id, prompt: "check the new base", rebase_onto: "HEAD" });
    assert.ok(!resumed.error, JSON.stringify(resumed).slice(0, 400));
    assert.equal(resumed.base_commit, advancedHead);
    const rerun = await waitFor(call, worker.id, (t) => t.run_count === 2 && t.status === "completed" && t.exit_code === 0);
    assert.equal(rerun.acceptance, "passed");
    const landed = await call("land_worker", { task_id: worker.id });
    assert.equal(landed.error, undefined, JSON.stringify(landed).slice(0, 400));
    assert.equal(git(dir, ["show", "HEAD:rechecked.txt"]), "rechecked");

    const stillStale = await call("land_worker", { task_id: bypassWorker.id });
    assert.equal(stillStale.error, "acceptance_stale");
    const ignored = await call("land_worker", { task_id: bypassWorker.id, ignore_acceptance: true });
    assert.equal(ignored.error, undefined, JSON.stringify(ignored).slice(0, 400));
    assert.equal(git(dir, ["show", "HEAD:bypassed.txt"]), "bypassed");
  });
});

test("a chain landing refuses a root whose acceptance passed on a stale base", async () => {
  const chainHome = await tempHome("supervisor-land-stale-chain-");
  const { dir } = await makeRepo(join(chainHome, "repo"));
  const acceptance = { commands: 'node -e "process.exit(0)"' };
  await withMcp({ SUPERVISOR_HOME: chainHome }, async ({ call }) => {
    const root = await call("create_worker", dispatchArgs("chain root", dir, { sandbox: { mode: "workspace-write" }, acceptance, owned_paths: ["root.txt"] }));
    await waitFor(call, root.id, (t) => t.status === "completed" && t.exit_code === 0 && t.acceptance === "passed");
    await waitForRunHostExit(chainHome, root.id);
    await commitIn(root.worktree_path, "root.txt", "root\n", "root work");

    const child = await call("create_worker", { followup_of: root.id, task: "child work", owned_paths: ["child.txt"], acceptance });
    assert.ok(!child.error, JSON.stringify(child));
    await waitFor(call, child.id, (t) => t.status === "completed" && t.exit_code === 0);
    await waitForRunHostExit(chainHome, child.id);
    await commitIn(child.worktree_path, "child.txt", "child\n", "child work");

    const advancedHead = await commitIn(dir, "new-base.txt", "unrelated\n", "advance main");
    const refused = await call("land_worker", { task_id: child.id, include_followup_parents: true });
    assert.equal(refused.error, "followup_chain_land_failed", JSON.stringify(refused).slice(0, 400));
    assert.equal(refused.failed_task_id, root.id);
    assert.equal(refused.chain[0].error, "acceptance_stale");
    assert.equal(refused.chain[0].behind, 1);
    assert.equal(git(dir, ["rev-parse", "HEAD"]), advancedHead, "refusal leaves main unchanged");
  });
});

test("a follow-up is checked too: its parent's cherry-picked commits do not count, a later commit does", async () => {
  const followHome = await tempHome("supervisor-land-stale-followup-");
  const { dir } = await makeRepo(join(followHome, "repo"));
  const acceptance = { commands: 'node -e "process.exit(0)"' };
  await withMcp({ SUPERVISOR_HOME: followHome }, async ({ call }) => {
    const root = await call("create_worker", dispatchArgs("parent", dir, { sandbox: { mode: "workspace-write" }, acceptance, owned_paths: ["root.txt"] }));
    await waitFor(call, root.id, (t) => t.status === "completed" && t.exit_code === 0 && t.acceptance === "passed");
    await waitForRunHostExit(followHome, root.id);
    await commitIn(root.worktree_path, "root.txt", "root\n", "root work");

    const child = await call("create_worker", { followup_of: root.id, task: "child work", owned_paths: ["child.txt"], acceptance });
    assert.ok(!child.error, JSON.stringify(child));
    await waitFor(call, child.id, (t) => t.status === "completed" && t.exit_code === 0);
    await waitForRunHostExit(followHome, child.id);
    await commitIn(child.worktree_path, "child.txt", "child\n", "child work");

    const parentLanded = await call("land_worker", { task_id: root.id });
    assert.equal(parentLanded.error, undefined, JSON.stringify(parentLanded).slice(0, 400));
    const advancedHead = await commitIn(dir, "new-base.txt", "unrelated\n", "advance main");

    const refused = await call("land_worker", { task_id: child.id });
    assert.equal(refused.error, "acceptance_stale", JSON.stringify(refused).slice(0, 400));
    assert.equal(refused.behind, 1, "only the unrelated commit counts, not the parent's cherry-pick");
    assert.equal(git(dir, ["rev-parse", "HEAD"]), advancedHead);
  });
});
