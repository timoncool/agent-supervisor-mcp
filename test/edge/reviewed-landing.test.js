import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { dispatchArgs, git, makeRepo, openStore, tempHome, waitFor, waitForRunHostExit, withMcp } from "./helpers.js";

const ref = (cwd, rev = "HEAD") => git(cwd, ["rev-parse", rev]);
async function commit(cwd, name, contents) {
  if (name) await writeFile(join(cwd, name), contents);
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-qm", "delivery"]);
  return ref(cwd);
}

async function fixture(fn, { committed = false, command = 'node -e "process.exit(0)"' } = {}) {
  const home = await tempHome("reviewed-");
  const { dir, second: base } = await makeRepo(join(home, "repo"));
  await withMcp({ SUPERVISOR_HOME: home, FAKE_CODEX_SCENARIO: committed ? "commit-in-worktree" : "happy" }, async ({ call }) => {
    const { id } = await call("create_worker", dispatchArgs("delivery", dir, {
      owned_paths: ["first.txt", "committed.txt", "uncommitted.txt", "optional [1].txt"], acceptance: { commands: command }
    }));
    const row = await waitFor(call, id, worker => worker.exit_code === 0 && worker.acceptance === "passed");
    await waitForRunHostExit(home, id);
    const cwd = row.worktree_path;
    if (!committed) await writeFile(join(cwd, "first.txt"), "verified\n");
    const checkpoint = run => call("land_worker", { task_id: id, checkpoint_run: run });
    assert.equal((await checkpoint(2)).error, "review_mismatch");
    const snap = await checkpoint(1);
    assert.ok(snap.checkpoint, JSON.stringify(snap));
    assert.equal(ref(dir), base);
    const head = snap.checkpoint.head;
    assert.equal(head, ref(cwd));
    const reviewed = { run: 1, base, head, tree: ref(cwd, "HEAD^{tree}"), report_sha256: "f".repeat(64) };
    const land = extra => call("land_worker", { task_id: id, onto: "main", reviewed, ...extra });
    const prepare = (extra = {}) => land({ prepare_only: true, ...extra });
    const publish = prepared_head => land({ prepared_head });
    const db = openStore(home);
    try { await fn({ call, dir, cwd, db, id, reviewed, base, prepare, publish, head }); }
    finally { db.close(); }
  });
}

test("publication consumes the exact worker tree and receipt once; a stale retry cannot resume the next run", async () => {
  await fixture(async ({ call, dir, cwd, db, id, reviewed, base, prepare, publish, head }) => {
    const row = db.prepare("SELECT acceptance_results, attention_reason FROM tasks WHERE id=?").get(id);
    assert.equal(JSON.parse(row.acceptance_results).tested_tree, reviewed.tree, JSON.stringify(row));
    const resume = expected_run => call("resume_worker", { task_id: id, prompt: "repair", expected_run });
    assert.equal((await resume(2)).error, "attempt_changed");
    assert.equal((await prepare({ reviewed: { ...reviewed, run: 2 } })).error, "review_mismatch");
    assert.equal((await prepare({ reviewed: { ...reviewed, tree: base } })).error, "review_mismatch");
    assert.equal((await prepare({ ignore_acceptance: true })).error, "invalid_arguments");
    assert.equal((await publish(head)).error, "preparation_stale");
    const a = await prepare();
    assert.equal(a.integration?.method, "worker_tree", JSON.stringify(a));
    assert.equal(ref(dir), base);
    assert.equal((await prepare()).reused, true);
    assert.equal((await publish(base)).error, "preparation_stale");
    await writeFile(join(cwd, "other.txt"), "forbidden");
    assert.equal((await publish(a.candidate)).error, "dirty_worker");
    assert.equal(ref(dir), base);
    assert.equal(db.prepare("SELECT landed_at FROM tasks WHERE id=?").get(id).landed_at, null);
  }, { committed: true });
});

test("a grouped preflight never authorizes the solo tree, even if an old writer copied its digest", async () => {
  await fixture(async ({ db, id, prepare }) => {
    db.prepare("UPDATE tasks SET acceptance_results=json_set(acceptance_results,'$.cargo_batch',json('{}')) WHERE id=?").run(id);
    const a = await prepare();
    assert.equal(a.integration?.method, "integration_tree", JSON.stringify(a));
  }, { committed: true });
});

test("the target advances: reject stale publication, integrate and test a new candidate, then fast-forward", async () => {
  await fixture(async ({ call, dir, db, id, base, prepare, publish }) => {
    const a = await prepare();
    assert.equal(a.integration?.method, "integration_tree", JSON.stringify(a));
    const parent = await commit(dir, "independent.txt", "parallel\n");
    assert.equal((await publish(a.candidate)).error, "preparation_stale");
    assert.equal(ref(dir), parent);
    const b = await prepare();
    assert.equal(b.integration?.parent, parent, JSON.stringify(b));
    assert.notEqual(b.candidate, a.candidate);
    const result = await publish(b.candidate);
    assert.equal(result.head, b.candidate, JSON.stringify(result));
    assert.equal(ref(dir), b.candidate);
    assert.equal(ref(dir, "HEAD^"), parent);
    assert.notEqual(parent, base);
    assert.equal(git(dir, ["show", "HEAD:first.txt"]), "verified");
    assert.equal(git(dir, ["show", "HEAD:independent.txt"]), "parallel");
    assert.equal((await publish(b.candidate)).error, "delivery_already_recorded");
    assert.equal((await call("resume_worker", { task_id: id, prompt: "again", expected_run: 1 })).error, "attempt_changed");
    const sql = "SELECT payload FROM task_events WHERE task_id=? AND event_type='supervisor.landed'";
    const events = db.prepare(sql).all(id);
    assert.equal(events.length, 1);
    assert.equal(JSON.parse(events[0].payload).integration.candidate, b.candidate);
    assert.equal(db.prepare("SELECT landed_head FROM tasks WHERE id=?").get(id).landed_head, b.candidate);
    assert.equal(db.prepare("SELECT delivery_state FROM work_items WHERE task_id=?").get(id).delivery_state, "landed");
  });
});

test("an interrupted publish after Git and before SQLite consumes the original proof without rewriting the branch", async () => {
  await fixture(async ({ dir, db, id, prepare, publish }) => {
    const a = await prepare();
    assert.ok(a.candidate, JSON.stringify(a));
    git(dir, ["merge", "--ff-only", a.candidate]);
    const later = await commit(dir, "new.txt", "new\n");
    const receipt = await publish(a.candidate);
    assert.equal(receipt.recovered, true, JSON.stringify(receipt));
    assert.equal(ref(dir), later);
    assert.equal(db.prepare("SELECT landed_head FROM tasks WHERE id=?").get(id).landed_head, a.candidate);
  });
});

test("integration failures and conflicts never move or dirty the target", async () => {
  await fixture(async ({ dir, prepare }) => {
    const parent = await commit(dir, "incompatible", "breaking\n");
    const rejected = await prepare();
    assert.equal(rejected.error, "integration_failed", JSON.stringify(rejected));
    assert.equal(ref(dir), parent);
    const conflict = await commit(dir, "first.txt", "collision\n");
    assert.equal((await prepare()).error, "integration_conflict");
    assert.equal(ref(dir), conflict);
    assert.equal(git(dir, ["status", "--porcelain"]), "");
  }, { command: 'node -e "process.exit(require(\'fs\').existsSync(\'incompatible\')?1:0)"' });
});
