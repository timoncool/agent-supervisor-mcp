import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { writeFile, unlink } from "node:fs/promises";
import { dispatchArgs, git, makeRepo, openStore, startWebServer, tempHome, waitFor, waitForRunHostExit, withMcp } from "./helpers.js";

async function commit(dir, paths) {
  for (const [name, value] of Object.entries(paths)) {
    if (value === null) await unlink(join(dir, name));
    else await writeFile(join(dir, name), value);
  }
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "stage"]);
  return git(dir, ["rev-parse", "HEAD"]);
}

async function setup(home, dir, call, exit = 0) {
  const { id } = await call("create_worker", dispatchArgs("batch", dir, {
    owned_paths: ["music [2].txt", "first.txt"], acceptance: { commands: 'node -e "process.exit(' + exit + ')"' }
  }));
  const worker = await waitFor(call, id, row => row.exit_code === 0 && ["failed", "passed"].includes(row.acceptance));
  assert.equal(worker.acceptance, exit ? "failed" : "passed", JSON.stringify(worker).slice(0, 600));
  await waitForRunHostExit(home, id);
  const record = (head, run = 1, extra = {}) => call("land_worker", {
    task_id: id, onto: "main", manual_integration: { head, run, evidence: "reviewed both files; integrated test 2/2 (group.log)" }, ...extra
  });
  return { id, cwd: worker.worktree_path, record };
}

test("a split manual integration has one real receipt, keeps failed checks and feeds cleanup and stats", async () => {
  const home = await tempHome("manual-receipt-");
  const { dir } = await makeRepo(join(home, "repo"));
  await withMcp({ SUPERVISOR_HOME: home }, async ({ call }) => {
    const { id, cwd, record } = await setup(home, dir, call, 1);
    await commit(cwd, { "music [2].txt": "draft\n" });
    const original = await commit(cwd, { "music [2].txt": "final\n", "first.txt": null });
    const partial = await commit(dir, { "first.txt": null });
    const incomplete = await record(partial);
    assert.equal(incomplete.error, "manual_patch_mismatch", JSON.stringify(incomplete));
    const head = await commit(dir, { "music [2].txt": "final\n", "other.txt": "another job\n" });
    const tip = await commit(dir, { "later.txt": "not this job\n" });
    await call("note_worker", { task_id: id, kind: "manual_fix", text: "Integration " + head });
    assert.equal((await call("land_worker", { task_id: id })).error, "acceptance_failed");
    assert.equal((await record(tip)).error, "manual_patch_mismatch");
    assert.equal((await record(head, 2)).error, "manual_run_changed");
    assert.equal((await record(head, 1, { include_followup_parents: true })).error, "invalid_arguments");
    const db = openStore(home);
    assert.equal(db.prepare("SELECT landed_at FROM tasks WHERE id=?").get(id).landed_at, null);
    const setCheckRun = db.prepare("UPDATE tasks SET acceptance_results=json_set(acceptance_results,'$.run',?) WHERE id=?");
    setCheckRun.run(0, id);
    assert.equal((await record(head)).error, "manual_run_changed");
    setCheckRun.run(1, id);
    const diffArgs = { task_id: id, max_chars: 4096 };
    const before = await call("get_worker_diff", diffArgs);
    assert.equal(before.head, original);
    assert.deepEqual(before.files.map(file => file.path).sort(), ["first.txt", "music [2].txt"]);
    const result = await record(head);
    assert.equal(result.matched_head, head, JSON.stringify(result));
    assert.equal(result.lifecycle_recorded, true);
    assert.equal(existsSync(cwd), false, JSON.stringify(result));
    const again = await record(head);
    assert.equal(again.matched_head, head);
    assert.equal(again.lifecycle_recorded, false);
    assert.equal((await record(tip)).error, "delivery_already_recorded");
    assert.equal(git(dir, ["rev-parse", "HEAD"]), tip);
    assert.equal(git(dir, ["branch", "--list", "worker/" + id]), "");
    assert.equal(git(dir, ["rev-parse", `refs/supervisor/checkpoints/${id}/1`]), original);
    assert.equal(git(dir, ["show", `${head}:music [2].txt`]), "final");
    const row = db.prepare("SELECT landed_head, acceptance_results FROM tasks WHERE id=?").get(id);
    assert.equal(row.landed_head, head);
    assert.equal(JSON.parse(row.acceptance_results).passed, false);
    const events = db.prepare("SELECT payload FROM task_events WHERE task_id=? AND event_type='supervisor.landed'").all(id);
    assert.equal(events.length, 1);
    const proof = JSON.parse(events[0].payload);
    assert.equal(proof.head, head);
    assert.equal(proof.manual_integration.worker, original);
    db.close();
    const plan = await call("cleanup", { task_ids: [id], action: "plan" });
    assert.equal(plan.summary.safe, 0, JSON.stringify(plan));
    const after = await call("get_worker_diff", diffArgs);
    assert.equal(after.head, original);
    assert.deepEqual(after.files, before.files);
    assert.match(after.files.find(file => file.path === "music [2].txt").patch, /^\+final$/m);
    assert.match(after.files.find(file => file.path === "first.txt").patch, /^-one$/m);
    assert.equal(existsSync(cwd), false);
  });
  const web = await startWebServer({ SUPERVISOR_HOME: home });
  try {
    const { body } = await web.get("/api/stats?days=7");
    assert.equal(body.total.landed, 1);
    assert.equal(body.total.manual_landings, 1);
    assert.equal(body.total.accepted, 0);
    assert.equal(body.total.acceptance_failed, 1);
  } finally { await web.close(); }
});

test("receipt-only mode never picks pending changes or blesses a changed, dirty or reverted result", async () => {
  const home = await tempHome("manual-refusal-");
  const { dir } = await makeRepo(join(home, "repo"));
  await withMcp({ SUPERVISOR_HOME: home }, async ({ call }) => {
    const { id, cwd, record } = await setup(home, dir, call);
    const original = await commit(cwd, { "first.txt": "one two\n" });
    assert.equal((await record(original)).error, "manual_proof_failed");
    const altered = await commit(dir, { "first.txt": "one  two\n" });
    assert.equal((await record(altered)).error, "manual_patch_mismatch");
    const correct = await commit(dir, { "first.txt": "one two\n" });
    await writeFile(join(cwd, "music [2].txt"), "pending\n");
    assert.equal((await record(correct)).error, "manual_uncommitted");
    await unlink(join(cwd, "music [2].txt"));
    const reverted = await commit(dir, { "first.txt": "gone\n" });
    assert.equal((await record(correct)).error, "manual_patch_mismatch");
    await commit(cwd, { "foreign.txt": "not owned\n" });
    assert.equal((await record(reverted)).error, "outside_owned_paths");
    assert.equal(git(dir, ["rev-parse", "HEAD"]), reverted);
    const db = openStore(home);
    assert.equal(db.prepare("SELECT landed_head FROM tasks WHERE id=?").get(id).landed_head, null);
    db.close();
  });
});
