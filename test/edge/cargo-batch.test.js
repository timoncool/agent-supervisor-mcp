import assert from "node:assert/strict";
import { after, test } from "node:test";
import { existsSync, mkdirSync, realpathSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

const home = mkdtempSync(join(realpathSync.native(tmpdir()), "cargo-cohort-"));
process.env.SUPERVISOR_HOME = home;
const { runGit } = await import("../../src/infra/git.js");
const { runSync } = await import("../../src/infra/process.js");
const { findBinaryPath } = await import("../../src/infra/bin-resolver.js");
const { acceptanceTree } = await import("../../src/app/acceptance-tree.js");
const { batchPlan, bisectBatch, validBatchResult } = await import("../../src/app/cargo-batch.js");
const { batchPatch, batchSources, disjointPatches } = await import("../../src/app/cargo-batch-tree.js");
const { takeCargoTurn } = await import("../../src/infra/cargo-turn.js");
const { runAcceptance } = await import("../../src/app/acceptance.js");
const { upsertTask } = await import("../../src/infra/store/tasks.js");
const { openDb } = await import("../../src/infra/store/db.js");
after(() => {
  if (existsSync(join(home,"data","supervisor.sqlite"))) openDb().close();
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const sample = { id: "id", session_id: "session", run_count: 1, base_commit: "a".repeat(40),
  owned_paths: ["src/lib.rs"], project_root: "D:/repo", worktree_path: "D:/workers/a",
  sandbox: "workspace-write", workspace_kind: "git_worktree", guard_policy: { writableRoots: ["F:/jobs"] } };
const base = "cargo test --locked --offline --target-dir F:/jobs -p sample --lib";
const tree = "0".repeat(40);
const first = base + " -- a::test";

test("batch eligibility is exact; tail calls never enter a package", () => {
  const read = (commands, overrides) => batchPlan({ ...sample, acceptance: commands, ...overrides }, tree, 10);
  const original = [first, base, "git diff --check", base];
  const plan = read(original);
  assert.deepEqual(plan.prefix, original.slice(0,2));
  assert.deepEqual(plan.tail, original.slice(2));
  for (const arg of ["--nocapture", "--exact", "--ignored", "--test-threads=12"]) {
    const command = first + " " + arg;
    const group = read([command]);
    assert.equal(group.offer.cohort, plan.offer.cohort);
    assert.deepEqual(group.prefix, [command]); // keep this worker's exact filters
  }
  for (const arg of ["--test-threads=0", "--logfile=x", "--list", "--nocapture;echo", "--format=json"]) {
    assert.equal(read([first + " " + arg]), undefined);
  }
  const pre = ["cargo tree --locked --offline -p sample --depth 0", "git diff --check"];
  assert.deepEqual(read([...pre,first]).before, pre);
  assert.ok(!read([pre[0]+"; other",first]));
  assert.ok(!read(["npm install",first]));
  for (const command of [base + " && bad", base + " -- --list", base + " -- x;echo", base + " --release",
    base.replace("F:", "G:"), "git diff", base.replace("--locked ", "")]) assert.ok(!read([command]));
  for (const arg of [{cancel_requested_at: "x"}, {workspace_metadata: {setup: {}}}, {owned_paths: []}]) assert.ok(!read([base], arg));
  assert.notEqual(plan.offer.cohort, read(original, { session_id: "another" }).offer.cohort);
  const a = { files: [{name: "src/A.rs"}] }, b = { files: [{name: "src/b.rs"}] };
  assert.deepEqual(disjointPatches([a, {files: [{name:"src/a.rs"}]}, b]), [a,b]);
});

test("bisect only the failing subset, keep the original singletons and abort on lost lease", async () => {
  const seen = [], solo = [];
  const split = xs => bisectBatch(xs, async group => {
    seen.push(group.join(""));
    return group.includes(4) ? "failed" : "passed";
  }, group => solo.push(...group), () => false);
  await split([1,2,3,4,5,6,7,8]);
  assert.deepEqual(seen, ["12345678","1234","12","34","5678"]);
  assert.deepEqual(solo, [3,4]);
  const reduced = [];
  await bisectBatch([1,2,3,4,5], async rows => {
    reduced.push(rows);
    return rows.includes(2) ? { failing: [2,4] } : "passed";
  }, rows => assert.deepEqual(rows, [2,4]), () => false);
  assert.deepEqual(reduced, [[1,2,3,4,5],[1,3,5]]);
  await bisectBatch([1,2], assert.fail, assert.fail, () => true);
  const fallback = [];
  await bisectBatch([1,2], async () => ({failing:[99]}), xs => fallback.push(...xs), () => false);
  assert.deepEqual(fallback, [1,2]);
});

const cargo = findBinaryPath("cargo");
test("four real workers, one compilation per clean group, failing marker isolated, every tail still checked",
  // Four real rounds with both shared and isolated targets; command timeouts stay unchanged.
  { skip: !cargo || process.platform !== "win32", timeout: 4 * 60000 }, async () => {
    const root = join(home, "main"), target = join(home,"jobs"), key = target.toLowerCase();
    const env = { ...process.env };
    for (const k in env) if (/^CARGO_(?:(?:BUILD_)?INCREMENTAL|PROFILE_(?:TEST|DEV)_INCREMENTAL)$/i.test(k)) delete env[k];
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(home, "queues"));
    mkdirSync(target);
    writeFileSync(join(home,"queues","session.json.cargo-cache"), JSON.stringify({target: key, reserveBytes: 1}));
    writeFileSync(join(root,"Cargo.toml"), '[package]\nname="sample"\nversion="0.1.0"\nedition="2021"\n');
    const names = ["red","blue","green","yellow"];
    writeFileSync(join(root,"src/lib.rs"), names.map(n => "mod " + n + ";").join("\n"));
    for (const n of names) writeFileSync(join(root,"src",n+".rs"), "// stub\n");
    runSync(cargo, ["generate-lockfile", "--offline"], { cwd: root, windowsHide: true });
    runGit(root, ["init"]);
    runGit(root, ["add","."]);
    runGit(root, ["-c","user.name=test","-c","user.email=test@example.org","commit","-m","base"]);
    const parent = runGit(root, ["rev-parse","HEAD"]);
    const tasks = names.map(n => {
      const cwd = join(home, n), name = "src/" + n + ".rs";
      runGit(root, ["worktree","add","--detach",cwd,parent]);
      writeFileSync(join(cwd,name), "#[test] fn marker_" + n + "(){ assert!(true); }\n");
      const cmd = base.replace("F:/jobs", target.replaceAll("\\","/")) + " -- marker_" + n + (n === "green" ? " --nocapture" : "");
      return { ...sample, id: n, cwd, project_root: root, worktree_path: cwd, base_commit: parent,
        owned_paths: [name], worker: "codex", title: n, prompt: n, run_log: join(home, n + ".log"), status: "completed", exit_code: null,
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
        acceptance: [...(n === "blue" ? ["cargo tree --locked --offline -p sample --depth 0"] : []), cmd, "git diff --check"], guard_policy: {writableRoots: [target]} };
    });
    const mixedTask = tasks[0];
    const baseTree = runGit(root, ["rev-parse", "HEAD^{tree}"]);
    const { blockedDelivery } = await import("../../src/run-host/empty-delivery.js");
    const delivery = { ...mixedTask, changed_files: [], last_message: "Blocked: missing API" };
    assert.equal(blockedDelivery(delivery, baseTree), false);
    writeFileSync(join(home,"queues","session.json.cargo-cache"),
      JSON.stringify({target: key, reserveBytes: 1, rejectBlockedDelivery: true}));
    assert.equal(blockedDelivery(delivery, baseTree), true);
    assert.equal(blockedDelivery(delivery, acceptanceTree(delivery)), false);
    assert.equal(blockedDelivery({...delivery,last_message:"Verified"}, baseTree), false);
    assert.equal(blockedDelivery({...delivery,changed_files:["file"]}, baseTree), false);
    assert.equal(await batchSources(mixedTask, baseTree), undefined);
    const mixedFile = join(mixedTask.cwd, "Cargo.lock");
    const original = readFileSync(mixedFile);
    writeFileSync(mixedFile, Buffer.concat([original, Buffer.from("\n# mixed\n")]));
    const both = { ...mixedTask, owned_paths: ["src/red.rs", "Cargo.lock"] };
    const mixedTree = acceptanceTree(both);
    assert.match(runGit(root, ["diff", "--name-only", parent, mixedTree]), /Cargo\.lock/);
    assert.equal(await batchSources(both, mixedTree), undefined);
    writeFileSync(mixedFile, original);
    const reported = { ...mixedTask, changed_files: [mixedFile] };
    assert.equal((await batchSources(reported, acceptanceTree(reported)))[0].name, "src/red.rs");
    const round = async run => {
      const unlock = await takeCargoTurn(key, () => false);
      const db = new DatabaseSync(join(home,"data","cargo-turns.sqlite"), {timeout: 2000});
      const jobs = [];
      try {
        for (const task of tasks) {
          task.run_count = run;
          task.acceptance_results = {status:"running", supervisor_pid: process.pid, run};
          await upsertTask(task);
          const tree = acceptanceTree(task);
          assert.ok((await batchPatch(task, tree, parent))?.length);
          jobs.push(runAcceptance(task.acceptance, { sharedWorker: task, batchTask: task, batchTree: tree,
            cwd: task.cwd, run, taskId: task.id, env, baseCommit: parent, control: { isCancelled: () => false } }));
          const deadline = Date.now()+5000;
          while (db.prepare("SELECT COUNT(*) n FROM turn_batch").get().n < jobs.length) {
            if (Date.now() > deadline) assert.fail("missing ticket");
            await delay(20);
          }
        }
      } finally { db.close(); unlock(); }
      return Promise.all(jobs);
    };
    const ok = await round(1);
    for (const [i, r] of ok.entries()) {
      assert.equal(r.passed, true, JSON.stringify(r));
      assert.equal(r.cargo_batch?.members.length, 4, JSON.stringify(r));
      assert.notEqual(r.cargo_batch.tree, acceptanceTree(tasks[i]));
      assert.equal(r.cargo_batch.tree, ok[0].cargo_batch.tree);
      assert.deepEqual(r.checks.map(c => c.command), tasks[i].acceptance);
      const check = r.checks.at(-2);
      assert.equal(check.cargo_tests_passed, 1);
      assert.ok(check.cargo_stable_path);
      assert.match(check.output_tail, new RegExp("marker_" + names[i] + " .*ok"));
      if (i > 0) assert.doesNotMatch(check.output_tail, /Compiling sample/);
      const plan = batchPlan(tasks[i], acceptanceTree(tasks[i]), process.pid, env);
      const receipt = {cargo_batch: r.cargo_batch, checks: [check]};
      assert.ok(validBatchResult(plan, receipt));
      assert.ok(!validBatchResult({...plan, attempt: 2}, receipt));
      assert.ok(!validBatchResult(plan, {...receipt, checks: [{...check,cargo_tests_passed:0}]}));
    }
    const bad = join(tasks[3].cwd, "src/yellow.rs");
    writeFileSync(bad, "#[test] fn marker_yellow(){ panic!(); }\n");
    const mixed = await round(2);
    assert.deepEqual(mixed.map(r => r.passed), [true,true,true,false]);
    assert.deepEqual(mixed.map(r => r.cargo_batch?.members.length), [3,3,3,undefined]);
    assert.match(mixed[3].checks[0].output_tail,/marker_yellow/);
    assert.equal(runGit(root, ["rev-parse","HEAD"]), parent);
    assert.equal(runGit(root, ["status","--porcelain"]), "");
    assert.match(readFileSync(bad,"utf8"), /panic/);

    // Split the expensive preparation, NOT the contract. Force two
    // overlapping compiles and verify no test observes the sibling tree.
    const oldLocal = process.env.LOCALAPPDATA;
    process.env.LOCALAPPDATA = home;
    try {
      for (const n of [1,2]) for (const role of ["prepare","intermediate"]) {
        mkdirSync(join(home, "AgentSupervisor", "cargo-cache", "session", "lane-" + n, role), {recursive:true});
      }
      writeFileSync(join(home,"queues","session.json.cargo-cache"),
        JSON.stringify({target: key, reserveBytes:1, buildLanes:[1,2]}));
      const results = await Promise.all([tasks[0], tasks[3]].map(t =>
        runAcceptance(t.acceptance, { sharedWorker:t, cwd:t.cwd, run:3, taskId:t.id, env, control:{} })));
      assert.deepEqual(results.map(r=>r.passed), [true,false]);
      assert.deepEqual(results.map(r=>r.checks[0].cargo_lane).sort(), [1,2]);
      for (const [i,r] of results.entries()) {
        assert.equal(r.checks[0].command, tasks[i === 0 ? 0 : 3].acceptance[0]);
        assert.equal(r.checks[0].cargo_prepare_exit_code, 0);
        assert.ok(r.checks[0].cargo_prepare_ms > 0);
        assert.doesNotMatch(r.checks[0].output_tail, /Compiling sample/);
      }
      assert.match(results[0].checks[0].output_tail,/marker_red .*ok/);
      assert.match(results[1].checks[0].output_tail,/marker_yellow .*FAILED/);
      writeFileSync(join(home,"queues","session.json.cargo-cache"),
        JSON.stringify({target: key, reserveBytes:1, buildLanes:[1,2], privateLibTarget:true}));
      const single = await Promise.all([tasks[0], tasks[3]].map(t =>
        runAcceptance(t.acceptance, { sharedWorker:t, cwd:t.cwd, run:4, taskId:t.id, env, control:{} })));
      assert.deepEqual(single.map(r=>r.passed), [true,false]);
      assert.deepEqual(single.map(r=>r.checks[0].cargo_lane).sort(), [1,2]);
      for (const [i,r] of single.entries()) {
        const check = r.checks[0];
        assert.equal(check.command, tasks[i === 0 ? 0 : 3].acceptance[0]);
        assert.equal(check.cargo_prepare_ms, 0);
        assert.ok(check.cargo_private_target.endsWith("/lane-" + check.cargo_lane + "/prepare"));
        assert.match(check.output_tail, i ? /marker_yellow .*FAILED/ : /marker_red .*ok/);
      }
    } finally {
      if (oldLocal == null) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = oldLocal;
    }
    assert.ok(!readdirSync(home).some(s => /^\.verify-|^\.cargo-seat-/.test(s)));
  });
