import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { dispatchArgs, git, makeRepo, openStore, tempHome, waitFor, waitForRunHostExit, withMcp } from "./helpers.js";

test("a follow-up starts from the parent worker branch and sees its commits", async () => {
  const home = await tempHome("supervisor-followup-base-");
  const { dir } = await makeRepo(join(home, "repo"));
  await withMcp({ SUPERVISOR_HOME: home }, async ({ call }) => {
    const parent = await call("create_worker", dispatchArgs("parent chain", dir, {
      sandbox: { mode: "workspace-write" },
      owned_paths: ["parent.txt"],
      acceptance: { commands: ['node -e "process.exit(0)"'] }
    }));
    await waitFor(call, parent.id, (task) => task.status === "completed" && task.exit_code === 0);
    await waitForRunHostExit(home, parent.id);
    await writeFile(join(parent.worktree_path, "parent.txt"), "parent checkpoint\n");
    git(parent.worktree_path, ["add", "parent.txt"]);
    git(parent.worktree_path, ["commit", "-q", "-m", "parent checkpoint"]);
    const parentHead = git(parent.worktree_path, ["rev-parse", "HEAD"]);
    await writeFile(join(parent.worktree_path, "draft.txt"), "uncommitted parent draft\n");

    const child = await call("create_worker", {
      followup_of: parent.id,
      task: "continue from the committed parent state",
      owned_paths: ["child.txt"],
      acceptance: { commands: ['node -e "process.exit(0)"'] }
    });
    assert.ok(!child.error, JSON.stringify(child));
    assert.equal(child.base_commit, parentHead, JSON.stringify(child));
    assert.equal((await readFile(join(child.worktree_path, "parent.txt"), "utf8")).trim(), "parent checkpoint");
    assert.equal(existsSync(join(child.worktree_path, "draft.txt")), false);
    await waitFor(call, child.id, (task) => task.status === "completed" && task.exit_code === 0);
    await waitForRunHostExit(home, child.id);
    git(dir, ["worktree", "remove", child.worktree_path]);
    git(dir, ["branch", "-D", `worker/${child.id}`]);
    const missing = await call("create_worker", {
      followup_of: child.id,
      task: "must keep parent checkpoint"
    });
    assert.equal(missing.error, "followup_checkpoint_missing", JSON.stringify(missing));
  });
});

test("land_worker can land an unlanded follow-up chain root first", async () => {
  const home = await tempHome("supervisor-followup-land-");
  const { dir } = await makeRepo(join(home, "repo"));
  await withMcp({ SUPERVISOR_HOME: home }, async ({ call }) => {
    const parent = await call("create_worker", dispatchArgs("chain parent", dir, {
      sandbox: { mode: "workspace-write" },
      owned_paths: ["parent.txt"],
      acceptance: { commands: ['node -e "process.exit(0)"'] }
    }));
    await waitFor(call, parent.id, (task) => task.status === "completed" && task.exit_code === 0);
    await waitForRunHostExit(home, parent.id);
    await writeFile(join(parent.worktree_path, "parent.txt"), "parent\n");
    git(parent.worktree_path, ["add", "parent.txt"]);
    git(parent.worktree_path, ["commit", "-q", "-m", "parent"]);
    const parentOriginal = git(parent.worktree_path, ["rev-parse", "HEAD"]);

    const child = await call("create_worker", {
      followup_of: parent.id,
      task: "add the child file",
      owned_paths: ["child.txt"],
      acceptance: { commands: ['node -e "process.exit(0)"'] }
    });
    assert.ok(!child.error, JSON.stringify(child));
    await waitFor(call, child.id, (task) => task.status === "completed" && task.exit_code === 0);
    await waitForRunHostExit(home, child.id);
    await writeFile(join(child.worktree_path, "child.txt"), "child\n");
    git(child.worktree_path, ["add", "child.txt"]);
    git(child.worktree_path, ["commit", "-q", "-m", "child"]);
    const childOriginal = git(child.worktree_path, ["rev-parse", "HEAD"]);

    const before = git(dir, ["rev-parse", "HEAD"]);
    const partial = await call("land_worker", { task_id: child.id });
    assert.equal(partial.error, "followup_parents_not_landed", JSON.stringify(partial));
    assert.equal(git(dir, ["rev-parse", "HEAD"]), before);
    assert.equal(git(parent.worktree_path, ["rev-parse", "HEAD"]), parentOriginal);
    assert.equal(git(child.worktree_path, ["rev-parse", "HEAD"]), childOriginal);
    assert.equal((await readFile(join(child.worktree_path, "child.txt"), "utf8")).trim(), "child");

    const landed = await call("land_worker", { task_id: child.id, include_followup_parents: true });
    assert.ok(!landed.error, JSON.stringify(landed));
    assert.equal(landed.chain.length, 2, JSON.stringify(landed));
    const parentTarget = git(dir, ["rev-parse", "HEAD^"]);
    const childTarget = git(dir, ["rev-parse", "HEAD"]);
    assert.equal(git(dir, ["rev-parse", "HEAD^^"]), before);
    assert.deepEqual(landed.chain.map(entry => entry.head), [parentTarget, childTarget]);
    assert.equal((await readFile(join(dir, "parent.txt"), "utf8")).trim(), "parent");
    assert.equal((await readFile(join(dir, "child.txt"), "utf8")).trim(), "child");
    assert.equal(existsSync(parent.worktree_path), false, JSON.stringify(landed));
    assert.equal(existsSync(child.worktree_path), false, JSON.stringify(landed));

    const again = await call("land_worker", { task_id: child.id, include_followup_parents: true });
    assert.ok(!again.error, JSON.stringify(again));
    assert.deepEqual(again.chain.map(entry => entry.skipped), ["already_landed", "already_landed"], JSON.stringify(again));
    assert.deepEqual(again.chain.map(entry => entry.matched_head), [parentTarget, childTarget]);
    assert.equal(git(dir, ["rev-parse", "HEAD"]), childTarget);
    const db = openStore(home);
    const receipts = db.prepare("SELECT payload FROM task_events WHERE task_id=? AND event_type='supervisor.landed'");
    for (const [worker, original, target, name] of [
      [parent, parentOriginal, parentTarget, "parent"],
      [child, childOriginal, childTarget, "child"]
    ]) {
      assert.equal(git(dir, ["branch", "--list", "worker/" + worker.id]), "");
      const diff = await call("get_worker_diff", { task_id: worker.id, max_chars: 4096 });
      assert.equal(diff.head, original, JSON.stringify(diff));
      assert.equal(git(dir, ["show", `${original}:${name}.txt`]), name);
      if (original !== target) {
        assert.equal(git(dir, ["rev-parse", `refs/supervisor/checkpoints/${worker.id}/1`]), original);
      }
      const saved = await call("get_worker", { task_id: worker.id, include: ["result"] });
      assert.equal(saved.landed.head, target);
      const events = receipts.all(worker.id);
      assert.equal(events.length, 1);
      const proof = JSON.parse(events[0].payload);
      assert.equal(proof.head, target);
      assert.deepEqual(proof.matches, [{ original, target }]);
      assert.equal(existsSync(worker.worktree_path), false);
    }
    db.close();
    git(dir, ["switch", "-c", "unrelated-target", "v-first"]);
    const wrongTarget = await call("land_worker", { task_id: child.id, include_followup_parents: true });
    assert.equal(wrongTarget.error, "followup_chain_land_failed", JSON.stringify(wrongTarget));
    assert.equal(wrongTarget.chain[0].error, "landed_commit_unreachable", JSON.stringify(wrongTarget));
  });
});

test("chain landing skips an ancestor already applied to the target by patch", async () => {
  const home = await tempHome("supervisor-followup-already-in-target-");
  const { dir } = await makeRepo(join(home, "repo"));
  await withMcp({ SUPERVISOR_HOME: home }, async ({ call }) => {
    const parent = await call("create_worker", dispatchArgs("manual parent", dir, {
      sandbox: { mode: "workspace-write" },
      owned_paths: ["parent.txt", "large.bin"],
      acceptance: { commands: ['node -e "process.exit(0)"'] }
    }));
    await waitFor(call, parent.id, (task) => task.status === "completed" && task.exit_code === 0);
    await waitForRunHostExit(home, parent.id);
    await writeFile(join(parent.worktree_path, "parent.txt"), "manual parent\n");
    await writeFile(join(parent.worktree_path, "large.bin"), "x".repeat(1_200_000));
    git(parent.worktree_path, ["add", "parent.txt", "large.bin"]);
    git(parent.worktree_path, ["commit", "-q", "-m", "manual parent"]);
    git(dir, ["cherry-pick", git(parent.worktree_path, ["rev-parse", "HEAD"])]);
    const parentTargetHead = git(dir, ["rev-parse", "HEAD"]);

    const child = await call("create_worker", {
      followup_of: parent.id,
      task: "add only the child file",
      owned_paths: ["child.txt"],
      acceptance: { commands: ['node -e "process.exit(0)"'] }
    });
    await waitFor(call, child.id, (task) => task.status === "completed" && task.exit_code === 0);
    await waitForRunHostExit(home, child.id);
    await writeFile(join(child.worktree_path, "child.txt"), "child\n");
    git(child.worktree_path, ["add", "child.txt"]);
    git(child.worktree_path, ["commit", "-q", "-m", "child"]);

    const landed = await call("land_worker", { task_id: child.id, include_followup_parents: true });
    assert.ok(!landed.error, JSON.stringify(landed));
    assert.equal(landed.chain[0].skipped, "already_in_target", JSON.stringify(landed));
    const parentResult = await call("get_worker", { task_id: parent.id, include: ["result"] });
    assert.equal(parentResult.landed.at != null, true, JSON.stringify(parentResult));
    assert.equal(parentResult.landed.head, parentTargetHead, JSON.stringify(parentResult));
    assert.equal((await readFile(join(dir, "child.txt"), "utf8")).trim(), "child");
  });
});

test("a follow-up from an already landed parent starts at the current target, not the old worker branch", async () => {
  const home = await tempHome("supervisor-followup-landed-parent-");
  const { dir } = await makeRepo(join(home, "repo"));
  await withMcp({ SUPERVISOR_HOME: home }, async ({ call }) => {
    const parent = await call("create_worker", dispatchArgs("landed parent", dir, {
      sandbox: { mode: "workspace-write" },
      owned_paths: ["parent.txt"],
      acceptance: { commands: ['node -e "process.exit(0)"'] }
    }));
    await waitFor(call, parent.id, (task) => task.status === "completed" && task.exit_code === 0);
    await waitForRunHostExit(home, parent.id);
    await writeFile(join(parent.worktree_path, "parent.txt"), "parent\n");
    git(parent.worktree_path, ["add", "parent.txt"]);
    git(parent.worktree_path, ["commit", "-q", "-m", "parent"]);

    const landed = await call("land_worker", { task_id: parent.id });
    assert.ok(!landed.error, JSON.stringify(landed));
    await writeFile(join(dir, "later.txt"), "later target work\n");
    git(dir, ["add", "later.txt"]);
    git(dir, ["commit", "-q", "-m", "target moved after parent landed"]);
    const targetHead = git(dir, ["rev-parse", "HEAD"]);

    const child = await call("create_worker", {
      followup_of: parent.id,
      task: "continue from the current target",
      owned_paths: ["child.txt"],
      acceptance: { commands: ['node -e "process.exit(0)"'] }
    });
    assert.ok(!child.error, JSON.stringify(child));
    assert.equal(child.base_commit, targetHead, JSON.stringify(child));
    assert.equal((await readFile(join(child.worktree_path, "later.txt"), "utf8")).trim(), "later target work");
  });
});

test("an empty parent does not prevent its follow-up from landing", async () => {
  const home = await tempHome("supervisor-followup-empty-parent-");
  const { dir } = await makeRepo(join(home, "repo"));
  await withMcp({ SUPERVISOR_HOME: home }, async ({ call }) => {
    const parent = await call("create_worker", dispatchArgs("empty parent", dir, {
      sandbox: { mode: "read-only" },
      owned_paths: []
    }));
    await waitFor(call, parent.id, (task) => task.status === "completed" && task.exit_code === 0);
    await waitForRunHostExit(home, parent.id);
    const child = await call("create_worker", {
      followup_of: parent.id,
      task: "write child.txt",
      sandbox: { mode: "workspace-write" },
      owned_paths: ["child.txt"],
      acceptance: { commands: ['node -e "process.exit(0)"'] }
    });
    assert.ok(child.id, JSON.stringify(child));
    await waitFor(call, child.id, (task) => task.status === "completed" && task.exit_code === 0);
    await waitForRunHostExit(home, child.id);
    await writeFile(join(child.worktree_path, "child.txt"), "child\n");
    const landed = await call("land_worker", {
      task_id: child.id,
      include_followup_parents: true,
      commit_message: "land child of empty parent"
    });
    assert.ok(!landed.error, JSON.stringify(landed));
    assert.equal(landed.chain[0].skipped, "no_changes", JSON.stringify(landed));
    assert.equal((await readFile(join(dir, "child.txt"), "utf8")).trim(), "child");
  });
});
