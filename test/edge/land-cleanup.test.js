import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { dispatchArgs, git, makeRepo, openStore, repoRoot, tempHome, waitFor, waitForRunHostExit, withMcp } from "./helpers.js";

async function workerIn(home, dir, call, title, extra = {}) {
  const worker = await call("create_worker", dispatchArgs(title, dir, {
    sandbox: { mode: "workspace-write" }, owned_paths: ["committed.txt", "uncommitted.txt"], ...extra
  }));
  assert.ok(worker.id, JSON.stringify(worker));
  await waitFor(call, worker.id, task => task.status === "completed" && task.exit_code === 0);
  await waitForRunHostExit(home, worker.id);
  return worker;
}

test("land releases only its worker before returning; repeat and diff do not check it out", async () => {
  const home = await tempHome("land-release-");
  const { dir } = await makeRepo(join(home, "repo"));
  await withMcp({ SUPERVISOR_HOME: home, FAKE_CODEX_SCENARIO: "commit-in-worktree" }, async ({ call }) => {
    const other = await workerIn(home, dir, call, "unlanded");
    const worker = await workerIn(home, dir, call, "release");
    const args = { task_id: worker.id, commit_message: "include draft" };
    const result = await call("land_worker", args);
    assert.equal(result.head, git(dir, ["rev-parse", "main"]), JSON.stringify(result));
    assert.equal(existsSync(worker.worktree_path), false, "clean checkout must be gone when land returns");
    const branch = `worker/${worker.id}`;
    const original = result.landed.at(-1).original;
    assert.equal(git(dir, ["branch", "--list", branch]), "", JSON.stringify(result.cleanup));
    assert.equal(git(dir, ["show", original + ":uncommitted.txt"]), "draft");
    const again = await call("land_worker", args);
    assert.equal(again.matched_head, result.head, JSON.stringify(again));
    for (const options of [{ max_chars: 4096 }, { file: "uncommitted.txt" }]) {
      const diff = await call("get_worker_diff", { task_id: worker.id, ...options });
      assert.equal(diff.head, original, JSON.stringify(diff));
      assert.match(options.file ? diff.hunks[0].patch : diff.files.find(file => file.path === "uncommitted.txt").patch, /\+draft/);
    }
    const saved = await call("get_worker", { task_id: worker.id, include: ["result"] });
    assert.equal(saved.landed.head, result.head);
    assert.ok(saved.run_evidence);
    assert.ok(existsSync(join(home, "data", "runs", worker.id + ".jsonl")));
    const db = openStore(home);
    const count = db.prepare("SELECT count(*) AS n FROM task_events WHERE task_id=? AND event_type=?");
    for (const type of ["supervisor.landed", "supervisor.cleanup_removed", "supervisor.branch_removed"]) assert.equal(count.get(worker.id, type).n, 1);
    db.close();
    assert(!existsSync(worker.worktree_path));
    assert.equal((await readFile(join(other.worktree_path, "uncommitted.txt"), "utf8")).trim(), "draft");
  });
});

async function committedWorker(home, dir, call, title, extra) {
  const worker = await workerIn(home, dir, call, title, extra);
  await writeFile(join(worker.worktree_path, "committed.txt"), title + "\n");
  git(worker.worktree_path, ["add", "committed.txt"]);
  git(worker.worktree_path, ["commit", "-qm", title]);
  return worker;
}

for (const manual of [true, false]) {
  test(`${manual ? "manual receipt" : "patch equivalent"} releases a registered worker across roots`, async () => {
    const home = await tempHome("land-roots-");
    const { dir } = await makeRepo(join(home, "repo"));
    let worker;
    await withMcp({ SUPERVISOR_HOME: home, SUPERVISOR_WORKTREES_DIR: join(home, "second") }, async ({ call }) => {
      worker = await committedWorker(home, dir, call, "reviewed");
    });
    const branch = "worker/" + worker.id;
    const original = git(dir, ["rev-parse", branch]);
    const log = join(home, "data", "runs", worker.id + ".jsonl");
    const before = await readFile(log, "utf8");
    assert.match(before, /turn.completed/);
    git(dir, ["cherry-pick", original]);
    const head = git(dir, ["rev-parse", "HEAD"]);
    git(dir, ["commit", "--allow-empty", "-qm", "unrelated"]);
    await withMcp({ SUPERVISOR_HOME: home }, async ({ call }) => {
      const args = { task_id: worker.id, onto: "main" };
      const query = { task_id: worker.id, include: ["result"] };
      const evidence = (await call("get_worker", query)).run_evidence;
      assert.ok(evidence);
      if (manual) args.manual_integration = { head, run: 1, evidence: "reviewed and tested" };
      const receipt = await call("land_worker", args);
      assert.equal(receipt.matched_head, head, JSON.stringify(receipt));
      assert.equal(receipt.lifecycle_recorded, true);
      assert(!existsSync(worker.worktree_path), JSON.stringify(receipt));
      const again = await call("land_worker", args);
      assert.equal(again.matched_head, head);
      assert.equal(again.lifecycle_recorded, false);
      assert.equal(git(dir, ["branch", "--list", branch]), "");
      const diff = await call("get_worker_diff", { task_id: worker.id, file: "committed.txt" });
      assert.equal(diff.head, original, JSON.stringify(diff));
      assert.match(diff.hunks[0].patch, /^\+reviewed$/m);
      const saved = await call("get_worker", query);
      assert.equal(saved.landed.head, head);
      assert.deepEqual(saved.run_evidence, evidence);
      assert.equal(await readFile(log, "utf8"), before);
      const db = openStore(home);
      const events = db.prepare("SELECT payload FROM task_events WHERE task_id=? AND event_type='supervisor.landed'").all(worker.id);
      db.close();
      assert.equal(events.length, 1);
      const proof = JSON.parse(events[0].payload);
      assert.equal(proof.head, head);
      assert.equal(proof.source, manual ? "manual_integration" : "patch_equivalent");
      assert(!existsSync(worker.worktree_path));
      // A later user-created branch with the old name is not ours to delete.
      git(dir, ["branch", branch, "HEAD"]);
      const recreated = git(dir, ["rev-parse", branch]);
      assert.notEqual(recreated, original);
      assert.equal((await call("land_worker", args)).matched_head, head);
      assert.equal(git(dir, ["rev-parse", branch]), recreated);
      assert.equal((await call("get_worker_diff", { task_id: worker.id, file: "committed.txt" })).head, original);
    });
  });
}

test("CLI awaits release and unlinks only the verified setup junction", async () => {
  const home = await tempHome("land-cli-");
  const { dir } = await makeRepo(join(home, "repo"));
  const shared = join(home, "shared");
  await mkdir(shared);
  await writeFile(join(shared, "control"), "outside");
  let worker;
  await withMcp({ SUPERVISOR_HOME: home }, async ({ call }) => {
    worker = await committedWorker(home, dir, call, "links", {
      workspace: { setup: { links: [{ path: "modules", source: shared }] } }
    });
  });
  const output = execFileSync(process.execPath, [join(repoRoot, "src/interface/bin/cli.js"),
    "land_worker", "--args", JSON.stringify({ task_id: worker.id })], {
    encoding: "utf8", env: { ...process.env, SUPERVISOR_HOME: home }
  });
  assert.equal(JSON.parse(output).head, git(dir, ["rev-parse", "HEAD"]), output);
  assert(!existsSync(worker.worktree_path), output);
  assert.equal(await readFile(join(shared, "control"), "utf8"), "outside");
});

test("a busy checkout retries on service startup, without a poll or duplicate events", async () => {
  const home = await tempHome("land-retry-");
  const { dir } = await makeRepo(join(home, "repo"));
  let worker;
  await withMcp({ SUPERVISOR_HOME: home }, async ({ call }) => {
    worker = await committedWorker(home, dir, call, "busy");
    git(dir, ["worktree", "lock", worker.worktree_path]);
    const args = { task_id: worker.id };
    const landed = await call("land_worker", args);
    assert.equal(landed.head, git(dir, ["rev-parse", "HEAD"]));
    assert.equal(landed.cleanup.status, "retained");
    assert.equal((await call("land_worker", args)).matched_head, landed.head);
    assert(existsSync(worker.worktree_path));
  });
  git(dir, ["worktree", "unlock", worker.worktree_path]);
  await withMcp({ SUPERVISOR_HOME: home }, async () => {
    const deadline = Date.now() + 15000;
    const db = openStore(home);
    try {
      const count = db.prepare("SELECT count(*) AS n FROM task_events WHERE task_id=? AND event_type=?");
      while (!count.get(worker.id, "supervisor.cleanup_removed").n && Date.now() < deadline) await delay(50);
      assert(!existsSync(worker.worktree_path));
      assert.equal(count.get(worker.id, "supervisor.cleanup_deferred").n, 1);
      assert.equal(count.get(worker.id, "supervisor.cleanup_removed").n, 1);
      assert.equal(db.prepare("SELECT delivery_state FROM work_items WHERE task_id=?").get(worker.id).delivery_state, "landed");
    } finally {
      db.close();
    }
  });
});

test("unknown ignored input and an active dependent retain a landed checkout even with zero hold", async () => {
  const home = await tempHome("land-input-");
  const { dir } = await makeRepo(join(home, "repo"));
  await writeFile(join(dir, ".gitignore"), "*.private\n");
  git(dir, ["add", ".gitignore"]);
  git(dir, ["commit", "-qm", "ignore private input"]);
  await withMcp({ SUPERVISOR_HOME: home, AGENT_SUPERVISOR_CLEANUP_HOLD_DAYS: "0" }, async ({ call }) => {
    const worker = await committedWorker(home, dir, call, "input");
    const dependent = await workerIn(home, dir, call, "dependent");
    const db = openStore(home);
    db.prepare("UPDATE tasks SET status='running', depends_on=? WHERE id=?").run(JSON.stringify([worker.id]), dependent.id);
    const args = { task_id: worker.id };
    const landed = await call("land_worker", args);
    assert.match(landed.cleanup.reason, /dependent/);
    const secret = join(worker.worktree_path, "input.private");
    await writeFile(secret, "unique input");
    db.prepare("UPDATE tasks SET status='completed' WHERE id=?").run(dependent.id);
    db.close();
    const repeat = await call("land_worker", args);
    assert.match(repeat.cleanup.reason, /ignored/);
    assert.equal(await readFile(secret, "utf8"), "unique input");
    assert(existsSync(dependent.worktree_path));
  });
});

test("a moved checkout is not a managed root even with the right branch and id", async () => {
  const home = await tempHome("land-foreign-");
  const { dir } = await makeRepo(join(home, "repo"));
  await withMcp({ SUPERVISOR_HOME: home }, async ({ call }) => {
    const worker = await committedWorker(home, dir, call, "foreign");
    const foreign = join(home, worker.id);
    git(dir, ["worktree", "move", worker.worktree_path, foreign]);
    const db = openStore(home);
    db.prepare("UPDATE tasks SET worktree_path=?,cwd=? WHERE id=?").run(foreign, foreign, worker.id);
    db.close();
    const landed = await call("land_worker", { task_id: worker.id });
    assert.match(landed.cleanup.reason, /outside its managed/);
    assert.equal((await readFile(join(foreign, "committed.txt"), "utf8")).trim(), "foreign");
  });
});

test("a legacy worktree without a saved root requires an explicitly managed directory", async () => {
  const home = await tempHome("land-legacy-root-");
  const { dir } = await makeRepo(join(home, "repo"));
  const root = join(home, "former-root");
  let worker;
  await withMcp({ SUPERVISOR_HOME: home, SUPERVISOR_WORKTREES_DIR: root }, async ({ call }) => {
    worker = await committedWorker(home, dir, call, "legacy");
  });
  const db = openStore(home);
  db.prepare("UPDATE tasks SET workspace_metadata=json_remove(workspace_metadata,'$.worktree_registration') WHERE id=?").run(worker.id);
  db.close();
  await withMcp({ SUPERVISOR_HOME: home }, async ({ call }) => {
    const landed = await call("land_worker", { task_id: worker.id });
    assert.equal(landed.head, git(dir, ["rev-parse", "main"]));
    assert.match(landed.cleanup.reason, /outside its managed/);
    assert(existsSync(worker.worktree_path));
  });
  await withMcp({ SUPERVISOR_HOME: home, SUPERVISOR_MANAGED_WORKTREES_DIRS: root }, async () => {
    const deadline = Date.now() + 15000;
    while ((existsSync(worker.worktree_path) || git(dir, ["branch", "--list", "worker/" + worker.id])) && Date.now() < deadline) await delay(50);
    assert(!existsSync(worker.worktree_path));
    assert.equal(git(dir, ["branch", "--list", "worker/" + worker.id]), "");
    assert.equal(git(dir, ["show", "main:committed.txt"]), "legacy");
  });
});

for (const state of ["ready", "rework", "missing receipt", "changed tip", "restored", "manual cleanup"]) {
  test(`a deferred land survives a sweep unless still proved safe: ${state}`, async () => {
    const home = await tempHome("land-sweep-");
    const { dir } = await makeRepo(join(home, "repo"));
    await withMcp({ SUPERVISOR_HOME: home, AGENT_SUPERVISOR_CLEANUP_INTERVAL_MS: "0", AGENT_SUPERVISOR_CLEANUP_HOLD_DAYS: "0" }, async ({ call }) => {
      const worker = await committedWorker(home, dir, call, "sweep");
      const args = { task_id: worker.id };
      git(dir, ["worktree", "lock", worker.worktree_path]);
      const landed = await call("land_worker", args);
      assert.equal(landed.head, git(dir, ["rev-parse", "main"]));
      assert.equal(landed.cleanup.status, "retained");
      git(dir, ["worktree", "unlock", worker.worktree_path]);
      const db = openStore(home);
      try {
        if (state === "rework") {
          assert.equal((await call("note_worker", { ...args, kind: "rework", text: "needs revision" })).recorded, true);
          assert.match((await call("land_worker", args)).cleanup.reason, /rework/);
        }
        if (state === "missing receipt") {
          db.prepare("DELETE FROM task_events WHERE task_id=? AND event_type='supervisor.landed'").run(worker.id);
        }
        if (state === "changed tip") git(worker.worktree_path, ["commit", "--allow-empty", "-qm", "later work"]);
        if (state === "restored") {
          const again = await call("land_worker", args);
          assert.equal(again.cleanup.status, "removed");
          const answer = await call("ask_worker", { ...args, question: "inspect the result" });
          assert.ok(!answer.error, JSON.stringify(answer));
          assert(existsSync(worker.worktree_path));
        }
        if (state === "manual cleanup") {
          const plan = await call("cleanup", { action: "plan", task_ids: [worker.id] });
          const applied = await call("cleanup", { action: "apply", plan_id: plan.plan_id, item_ids: [plan.items[0].id] });
          assert.equal(applied.applied.length, 1, JSON.stringify(applied));
        }
        const shouldRemove = state === "ready" || state === "manual cleanup";
        for (const cursor of ["first", "second"]) {
          const poll = await call("poll_workers", { cursor });
          assert.ok(!poll.error, JSON.stringify(poll));
          assert.equal(existsSync(worker.worktree_path), !shouldRemove, JSON.stringify(poll));
        }
        const count = db.prepare("SELECT count(*) AS n FROM task_events WHERE task_id=? AND event_type=?");
        assert.equal(count.get(worker.id, "supervisor.cleanup_removed").n, shouldRemove || state === "restored" ? 1 : 0);
        assert.equal(count.get(worker.id, "supervisor.landed").n, state === "missing receipt" ? 0 : 1);
        assert.equal(db.prepare("SELECT delivery_state FROM work_items WHERE task_id=?").get(worker.id).delivery_state, "landed");
      } finally {
        db.close();
      }
    });
  });
}

test("the landing path never checkpoints an uncommitted draft, even when it has expired", async () => {
  const home = await tempHome("land-draft-");
  const { dir } = await makeRepo(join(home, "repo"));
  await withMcp({ SUPERVISOR_HOME: home, FAKE_CODEX_SCENARIO: "commit-in-worktree", AGENT_SUPERVISOR_CLEANUP_HOLD_DAYS: "0" }, async ({ call }) => {
    const worker = await workerIn(home, dir, call, "dirty");
    const head = git(worker.worktree_path, ["rev-parse", "HEAD"]);
    const landed = await call("land_worker", { task_id: worker.id });
    assert.equal(landed.head, git(dir, ["rev-parse", "HEAD"]), JSON.stringify(landed));
    assert.match(landed.cleanup.reason, /uncommitted/);
    await call("poll_workers", { cursor: "draft" });
    assert.equal(git(worker.worktree_path, ["rev-parse", "HEAD"]), head);
    assert.equal((await readFile(join(worker.worktree_path, "uncommitted.txt"), "utf8")).trim(), "draft");
  });
});

test("registered evidence inside an otherwise clean tree blocks release", async () => {
  const home = await tempHome("land-artifact-");
  const { dir } = await makeRepo(join(home, "repo"));
  await withMcp({ SUPERVISOR_HOME: home }, async ({ call }) => {
    const worker = await committedWorker(home, dir, call, "evidence");
    const path = join(worker.worktree_path, "committed.txt");
    const db = openStore(home);
    db.prepare(`
      INSERT INTO artifacts (id, run_id, type, uri, sha256, security_class, retention, created_at)
      SELECT 'test-proof', id, 'proof', ?, ?, 'internal', 'permanent', ? FROM runs WHERE task_id=?
    `).run(path, "0".repeat(64), new Date().toISOString(), worker.id);
    db.close();
    const result = await call("land_worker", { task_id: worker.id });
    assert.match(result.cleanup.reason, /registered artifact/);
    assert.equal((await readFile(path, "utf8")).trim(), "evidence");
  });
});

test("a follow-up chain releases each proven checkout and repeats from the receipts", async () => {
  const home = await tempHome("land-chain-");
  const { dir } = await makeRepo(join(home, "repo"));
  await withMcp({ SUPERVISOR_HOME: home }, async ({ call }) => {
    const parent = await committedWorker(home, dir, call, "parent");
    const child = await call("create_worker", { followup_of: parent.id, task: "continue", owned_paths: ["child.txt"] });
    await waitFor(call, child.id, task => task.status === "completed" && task.exit_code === 0);
    await waitForRunHostExit(home, child.id);
    await writeFile(join(child.worktree_path, "child.txt"), "child\n");
    const args = { task_id: child.id, include_followup_parents: true, commit_message: "child" };
    const result = await call("land_worker", args);
    assert.ok(!result.error, JSON.stringify(result));
    for (const worker of [parent, child]) assert(!existsSync(worker.worktree_path), JSON.stringify(result));
    const again = await call("land_worker", args);
    assert.deepEqual(again.chain.map(row => row.matched_head), result.chain.map(row => row.head));
    assert.equal(git(dir, ["show", "HEAD:child.txt"]), "child");
  });
});
