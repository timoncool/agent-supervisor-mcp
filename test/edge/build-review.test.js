import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, realpathSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const home = mkdtempSync(join(realpathSync.native(tmpdir()), "before-cargo-"));
process.env.SUPERVISOR_HOME = home;
const { buildReview, waitBuildReview, preflightRejection } = await import("../../src/run-host/build-review.js");
const { settleWithAcceptance } = await import("../../src/run-host/finalize.js");
const { getTask } = await import("../../src/infra/store/tasks.js");
const { openDb } = await import("../../src/infra/store/db.js");
const { runGit } = await import("../../src/infra/git.js");
const { registerRunnerReaders } = await import("../../src/infra/store/runner-readers.js");
registerRunnerReaders({nativeGoal: () => null,agentMessage: () => null});
const digest = s => createHash("sha256").update(s).digest("hex");
const dir = join(home, "data", "review-before-build");
mkdirSync(dir, { recursive: true });
const marker = join(dir, digest("project") + ".json");
const owner = { version: 1, pid: process.pid, session: "project", revision: 0, identity: digest("owner") };
const put = (path, data) => writeFileSync(path, JSON.stringify(data));
const commands = ["cargo test --offline"];
const stamp = new Date().toISOString();
const task = { status: "completed", exit_code: 0, id: "example", session_id: "project", run_count: 3,
  session_policy_revision: 0, base_commit: "b".repeat(40), worker: "codex", title: "change", prompt: "change",
  workspace_kind: "git_worktree", sandbox: "workspace-write", owned_paths: ["source.rs"], run_host_pid: process.pid,
  started_at: stamp, created_at: stamp, updated_at: stamp, completed_at: stamp, acceptance: commands };
const tree = "d".repeat(40);
after(() => {
  if (existsSync(join(home,"data","supervisor.sqlite"))) openDb().close();
  rmSync(home, { recursive: true, force: true });
});

test("only an active matching project owner gets an expensive check, never a cancelled or held run", () => {
  assert.equal(buildReview(task, tree, commands), undefined);
  put(marker, owner);
  for (const change of [{ status: "failed" }, { exit_code: 1 }, { session_policy_revision: 1 },
    { attention_reason: "no_work" }, { cancel_requested_at: stamp }, { landed_at: stamp }, { owned_paths: [] }])
    assert.equal(buildReview({ ...task, ...change }, tree, commands), undefined);
  assert.equal(buildReview(task, tree, ["cargo tree", "git diff --check"]), undefined);
  assert.equal(buildReview(task, null, commands), undefined);
  assert.ok(buildReview(task, tree, ["git diff --check", ...commands])?.valid());
});

test("a stale reply, owner replacement or cancellation cannot approve or reject", async () => {
  put(marker, owner);
  const make = () => buildReview(task, tree, commands);
  const gate = make();
  const review = { verdict: "issues", reason: "bad output", request: gate.request, sha256: digest("report") };
  const other = make();
  put(other.reply, review);
  assert.equal(await waitBuildReview(other, () => false), undefined);
  put(gate.reply, review);
  assert.equal(await waitBuildReview(gate, () => true), undefined);
  assert.equal(await waitBuildReview(gate, () => false, 0), undefined);
  assert.equal(preflightRejection(review, stamp, 4), undefined);
  assert.equal(preflightRejection({ ...review, verdict: "clean" }, stamp, 3), undefined);
  put(marker, { ...owner, identity: digest("new owner") });
  assert.equal(await waitBuildReview(gate, () => false), undefined);
});

test("SQL host returns the actual reviewed tree for repair, and still executes checks for clean and advisory reports", { timeout: 30000 }, async () => {
  put(marker, owner);
  const root = join(home, "base"), cwd = join(home, "candidate");
  mkdirSync(root);
  runGit(root, ["init"]);
  writeFileSync(join(root, "source.rs"), "// before\n");
  runGit(root, ["add", "."]);
  runGit(root, ["-c","user.name=test","-c","user.email=test@example.org","commit","-m","base"]);
  const base = runGit(root, ["rev-parse","HEAD"]);
  runGit(root, ["worktree","add","--detach",cwd,base]);
  writeFileSync(join(cwd, "source.rs"), "// after\n");
  for (const verdict of ["issues", "clean", "advisory"]) {
    const logPath = join(home, verdict + ".log");
    const next = { ...task, cwd, id: verdict, run_log: logPath, base_commit: base, project_root: root, worktree_path: cwd };
    const run = { record: next, live: next, runId: "run-" + verdict + "-3", logPath, writeChain: Promise.resolve() };
    const pending = settleWithAcceptance(run, next, commands, stamp);
    const ready = run.live.acceptance_results;
    assert.equal(ready?.status, "running");
    assert.equal(ready?.passed, null);
    const request = ready.review_request;
    assert.equal(request?.base, base);
    assert.notEqual(request?.tree, runGit(cwd, ["rev-parse", "HEAD^{tree}"]));
    put(join(dir, request.nonce + ".json"), { request, verdict, reason: "invalid input", sha256: digest(verdict) });
    await pending;
    const stored = (await getTask(verdict, { hydrateGoal: false })).acceptance_results;
    assert.equal(stored.pre_review.verdict, verdict);
    assert.equal(stored.status, "failed"); // no Cargo.toml: exact command cannot succeed
    assert.equal(stored.passed, false);
    assert.equal(stored.tested_tree, undefined);
    assert.equal(stored.checks.length, verdict === "issues" ? 0 : 1);
    if (verdict === "issues") assert.match(stored.error, /review_before_build: invalid input/);
    else assert.equal(stored.checks[0].command, commands[0]);
  }
});
