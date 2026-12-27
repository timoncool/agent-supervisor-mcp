import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { cp, mkdir, readdir, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { dispatchArgs, fakeCodex, git, makeRepo, openStore, repoRoot, tempHome, waitFor, waitForRunHostExit } from "./helpers.js";

const receiver = `
import { appendFileSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";

export function notifyOptIn(dir, names, id, io) {
  const db = new DatabaseSync(join(dir, "..", "data", "supervisor.sqlite"), { readOnly: true });
  try {
    const row = db.prepare("SELECT * FROM tasks WHERE id=?").get(id);
    const claim = db.prepare("SELECT * FROM run_claims WHERE task_id=?").get(id);
    const event = db.prepare("SELECT * FROM task_events WHERE task_id=? AND event_type='supervisor.landed'").get(id);
    const receipt = JSON.parse(event.payload);
    const mode = readFileSync(join(dir, "mode"), "utf8");
    const call = { id, names, mode, io, event: event.id, source: receipt.source, claimed: !!claim,
      committed: row.landed_head === receipt.head, checkout: existsSync(row.worktree_path) };
    appendFileSync(join(dir, "calls"), JSON.stringify(call) + "\\n");
    if (claim || !call.committed) throw new Error("uncommitted or claimed");
    if (mode === "throw") throw new Error("private receiver details");
    if (receipt.source === "patch_equivalent" && mode !== "cross") return 0;
    const native = path => path.replaceAll("/", sep);
    const matches = names.flatMap(name => {
      const bytes = readFileSync(join(dir, name));
      const permission = JSON.parse(bytes);
      if (!permission.enabled || native(permission.queue) + ".wake.json" !== join(dir, name)) return [];
      const { tasks } = JSON.parse(readFileSync(permission.queue));
      return tasks.filter(task => (task.worker_id ?? task.result?.workerId) === id &&
        native(task.cwd) === row.project_root && permission.bindings.some(b =>
          b.session_id === row.session_id && native(b.cwd) === row.project_root &&
          b.policy_revision === row.session_policy_revision && (!b.task_ids || b.task_ids.includes(task.id))))
        .map(() => bytes);
    });
    if (matches.length !== 1) return 0;
    const versionHash = createHash("sha256").update(matches[0]).digest("hex");
    const key = ["land", id, event.id, row.run_count, row.landed_head, versionHash].join("-");
    if (mode === "lost") {
      writeFileSync(join(dir, key + ".pending"), id);
      return 1;
    }
    try {
      writeFileSync(join(dir, key + ".consumed"), id, { flag: "wx" });
    } catch (error) {
      if (error.code === "EEXIST") return 0;
      throw error;
    }
    appendFileSync(join(dir, "effects"), id + "\\n");
    return 1;
  } finally { db.close(); }
}
`;

async function installation(t) {
  const root = realpathSync.native(await tempHome("queue-land-"));
  const runtime = join(root, "agent-supervisor-mcp");
  const home = join(runtime, "_as");
  const dir = join(home, "queues");
  const wake = join(home, "queue-wake.mjs");
  const { dir: repo } = await makeRepo(join(root, "repo"));
  await mkdir(dir, { recursive: true });
  await cp(join(repoRoot, "src"), join(runtime, "src"), { recursive: true });
  await cp(join(repoRoot, "package.json"), join(runtime, "package.json"));
  await cp(join(repoRoot, "test/edge/helpers.js"), join(runtime, "test/edge/helpers.js"));
  const modules = join(runtime, "node_modules");
  await symlink(realpathSync.native(join(repoRoot, "node_modules")), modules, "junction");
  t.after(async () => {
    await unlink(modules);
    await rm(root, { recursive: true, force: true });
  });
  const { withMcp } = await import(pathToFileURL(join(runtime, "test/edge/helpers.js")));
  await writeFile(wake, receiver);
  await writeFile(join(home, "queue-refill.mjs"),
    "export function notifyLanding() { throw new Error('legacy broadcast is forbidden'); }");
  const slash = path => path.replaceAll("\\", "/");
  const env = { SUPERVISOR_HOME: slash(home), CODEX_BIN: fakeCodex, AGENT_SUPERVISOR_NO_UPDATE_CHECK: "1" };
  const mcp = fn => withMcp(env, fn);
  const mode = value => writeFile(join(dir, "mode"), value);
  await mode("ready");
  const binding = { session_id: "edge-session", cwd: slash(repo), policy_revision: 0 };
  const tasks = [];
  async function queueTasks(name, entries) {
    await writeFile(join(dir, name + ".json"), JSON.stringify({ tasks: entries }));
  }
  async function permit(name, fields = {}) {
    const queue = join(dir, name + ".json");
    if (!existsSync(queue)) await queueTasks(name, []);
    await writeFile(queue + ".wake.json", JSON.stringify({
      version: 1, enabled: true, queue: slash(queue), epoch: randomUUID(), bindings: [binding], ...fields
    }));
  }
  await permit("blue");
  await permit("green", { bindings: [{ ...binding, session_id: "different" }] });

  async function worker(call, title, extra = {}) {
    const path = title + ".txt";
    const session = { id: binding.session_id, title: "edge" };
    const args = extra.followup_of ? { task: title, owned_paths: [path], session, ...extra }
      : dispatchArgs(title, repo, { session, owned_paths: [path], ...extra });
    const created = await call("create_worker", args);
    assert.ok(created.id, JSON.stringify(created));
    await waitFor(call, created.id, row => row.status === "completed" && row.exit_code === 0);
    await waitForRunHostExit(home, created.id);
    await writeFile(join(created.worktree_path, path), title + "\n");
    git(created.worktree_path, ["add", path]);
    git(created.worktree_path, ["commit", "-qm", title]);
    const assignment = tasks.length % 2 ? { result: { workerId: created.id } } : { worker_id: created.id };
    tasks.push({ id: "CASE-" + title, cwd: binding.cwd, ...assignment });
    await queueTasks("blue", tasks);
    return created;
  }

  function cli(tool, args, options = {}) {
    const result = spawnSync(process.execPath, [join(runtime, "src/interface/bin/cli.js"), tool,
      ...(typeof args === "string" ? ["--args-file", args] : ["--args", JSON.stringify(args)])], {
      env: { ...process.env, ...env, ...options }, encoding: "utf8", windowsHide: true
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.doesNotMatch(result.stderr, /private receiver details/);
    return JSON.parse(result.stdout);
  }
  const restart = options => cli("cleanup", { action: "history" }, options);
  const lines = file => existsSync(join(dir, file)) ? readFileSync(join(dir, file), "utf8").trim().split("\n") : [];
  const calls = () => lines("calls").map(line => JSON.parse(line));
  const effects = () => lines("effects");
  return { root, home, dir, wake, repo, mcp, mode, binding, permit, tasks, queueTasks, worker, cli, restart, calls, effects };
}

test("CLI args and args-file and session MCP deliver committed events after cleanup; WAKE owns dedup", async t => {
  const f = await installation(t);
  await f.permit("blue", {
    bindings: ["args", "file", "direct"].map(title => ({ ...f.binding, task_ids: ["CASE-" + title] }))
  });
  await f.mcp(async ({ call }) => {
    const first = await f.worker(call, "args");
    const result = f.cli("land_worker", { task_id: first.id });
    assert.equal(result.cleanup.status, "removed");
    assert.deepEqual(f.effects(), [first.id]);
    const file = await f.worker(call, "file");
    const argsFile = join(f.root, "input args.json");
    await writeFile(argsFile, JSON.stringify({ task_id: file.id }));
    assert.equal(f.cli("land_worker", argsFile).cleanup.status, "removed");
    assert.deepEqual(f.effects(), [first.id, file.id]);
    const direct = await f.worker(call, "direct");
    const args = { task_id: direct.id };
    const landed = await call("land_worker", args);
    assert.equal(landed.head, git(f.repo, ["rev-parse", "HEAD"]));
    assert.equal(landed.cleanup.status, "removed");
    const ids = [first.id, file.id, direct.id];
    assert.deepEqual(f.effects(), ids);
    assert.equal((await call("land_worker", args)).matched_head, landed.head);
    const { notifyOptIn } = await import(pathToFileURL(f.wake));
    assert.equal(notifyOptIn(f.dir, ["blue.json.wake.json", "green.json.wake.json"], direct.id, {}), 0);
    const beforeRead = f.calls();
    f.cli("get_worker", { task_id: direct.id, include: ["status"] });
    assert.deepEqual(f.calls(), beforeRead);
    assert.deepEqual(f.effects(), ids);
    for (const entry of f.calls()) {
      assert.ok(entry.committed && !entry.claimed && !entry.checkout, JSON.stringify(entry));
      assert.deepEqual(entry.names.sort(), ["blue.json.wake.json", "green.json.wake.json"]);
      assert.deepEqual(entry.io, {});
    }
  });
});

test("a chain signals each committed member and never a refused suffix", async t => {
  const f = await installation(t);
  await f.mcp(async ({ call }) => {
    const parent = await f.worker(call, "parent");
    const child = await f.worker(call, "child", { followup_of: parent.id });
    const args = { task_id: child.id, include_followup_parents: true };
    const landed = await call("land_worker", args);
    assert.ok(!landed.error, JSON.stringify(landed));
    assert.deepEqual(f.effects(), [parent.id, child.id]);
    await call("land_worker", args);
    const root = await f.worker(call, "prefix");
    const leaf = await f.worker(call, "suffix", { followup_of: root.id });
    await writeFile(join(leaf.worktree_path, "foreign"), "unowned");
    git(leaf.worktree_path, ["add", "foreign"]);
    git(leaf.worktree_path, ["commit", "-qm", "outside scope"]);
    const partial = await call("land_worker", { ...args, task_id: leaf.id });
    assert.equal(partial.failed_task_id, leaf.id, JSON.stringify(partial));
    assert.deepEqual(f.effects(), [parent.id, child.id, root.id]);
    assert.ok(f.calls().every(entry => entry.id !== leaf.id && !entry.claimed));
  });
});

test("manual receipt retains failed acceptance; distinct patch originals retry across receiver upgrade", async t => {
  const f = await installation(t);
  await f.mcp(async ({ call }) => {
    const manual = await f.worker(call, "manual", { acceptance: { commands: 'node -e "process.exit(1)"' } });
    git(f.repo, ["cherry-pick", "worker/" + manual.id]);
    const head = git(f.repo, ["rev-parse", "HEAD"]);
    await f.mode("throw");
    const result = await call("land_worker", {
      task_id: manual.id, manual_integration: { run: 1, head, evidence: "reviewed and independently verified" }
    });
    assert.equal(result.acceptance, "failed", JSON.stringify(result));
    assert.equal(result.cleanup.status, "removed");
    assert.equal(f.calls()[0].source, "manual_integration");
    assert.equal(f.calls()[0].claimed, false);
    assert.deepEqual(f.effects(), []);
    const patch = await f.worker(call, "patch");
    const original = git(patch.worktree_path, ["rev-parse", "HEAD"]);
    git(f.repo, ["commit", "--allow-empty", "-qm", "advance"]);
    git(f.repo, ["cherry-pick", original]);
    const target = git(f.repo, ["rev-parse", "HEAD"]);
    assert.notEqual(target, original);
    await f.mode("ready");
    const receipt = await call("land_worker", { task_id: patch.id });
    assert.equal(receipt.matched_head, target, JSON.stringify(receipt));
    assert.equal(receipt.cleanup.status, "removed");
    assert.equal(f.calls().at(-1).source, "patch_equivalent");
    assert.deepEqual(f.effects(), []);
    f.restart();
    assert.deepEqual(f.effects(), [manual.id]);
    const db = openStore(f.home);
    try {
      const event = db.prepare("SELECT id,payload FROM task_events WHERE task_id=? AND event_type='supervisor.landed'").get(patch.id);
      const proof = JSON.parse(event.payload);
      assert.deepEqual(proof.matches, [{ original, target }]);
      assert.deepEqual(proof.already_landed, [original]);
      delete proof.matches;
      delete proof.worker_head;
      delete proof.match_complete;
      const payload = JSON.stringify(proof);
      db.prepare("UPDATE task_events SET payload=?,payload_sha256=? WHERE id=?")
        .run(payload, createHash("sha256").update(payload).digest("hex"), event.id);
      await f.mode("cross");
      f.restart();
      f.restart();
      assert.deepEqual(f.effects(), [manual.id, patch.id]);
      assert.ok(f.calls().filter(entry => entry.id === patch.id).every(entry => entry.event === event.id));
      const saved = db.prepare("SELECT acceptance_results FROM tasks WHERE id=?").get(manual.id);
      assert.equal(JSON.parse(saved.acceptance_results).passed, false);
    } finally { db.close(); }
  });
});

test("startup recovers a missing receiver, retained cleanup, and three pending signals after owner exit", async t => {
  const f = await installation(t);
  await rename(f.wake, f.wake + ".offline");
  const workers = [];
  await f.mcp(async ({ call }) => {
    for (const title of ["busy", "gone", "disabled"]) {
      const worker = await f.worker(call, title);
      workers.push(worker);
      if (title === "busy") git(f.repo, ["worktree", "lock", worker.worktree_path]);
      const args = { task_id: worker.id };
      const result = title === "disabled"
        ? f.cli("land_worker", args, { AGENT_SUPERVISOR_NO_AUTO_CLEANUP: "1" })
        : await call("land_worker", args);
      assert.equal(result.cleanup.status, { busy: "retained", gone: "removed", disabled: "disabled" }[title]);
      if (title === "busy") {
        assert.equal((await call("land_worker", args)).cleanup.status, "retained");
        git(f.repo, ["worktree", "unlock", worker.worktree_path]);
      }
    }
  });
  assert.deepEqual(f.calls(), []);
  await rename(f.wake + ".offline", f.wake);
  await f.mode("lost");
  f.restart();
  assert.equal(f.calls().length, 3);
  assert.equal((await readdir(f.dir)).filter(name => name.endsWith(".pending")).length, 3);
  assert.deepEqual(f.effects(), []);
  await f.mode("ready");
  await f.mcp(async () => {
    const deadline = Date.now() + 15000;
    while ((f.effects().length !== 3 || workers.some(worker => existsSync(worker.worktree_path))) &&
           Date.now() < deadline) await delay(50);
    assert.deepEqual(f.effects().sort(), workers.map(worker => worker.id).sort());
    assert.ok(workers.every(worker => !existsSync(worker.worktree_path)));
    assert.equal(f.calls().length, 6);
  });
  f.restart();
  assert.equal(f.effects().length, 3);
  assert.equal(new Set(f.calls().map(entry => entry.event)).size, 3);
  assert.ok(f.calls().every(entry => !entry.claimed && entry.committed));
});

test("replay rejects ambiguous permissions, aliases, claims and stale or corrupt receipts", async t => {
  const f = await installation(t);
  let worker;
  const exact = { ...f.binding, task_ids: ["CASE-isolated"] };
  await f.permit("blue", { bindings: [exact] });
  await f.permit("other");
  await f.mcp(async ({ call }) => {
    worker = await f.worker(call, "isolated");
    await f.queueTasks("other", f.tasks);
    const result = await call("land_worker", { task_id: worker.id });
    assert.equal(result.cleanup.status, "removed");
  });
  const { id } = worker;
  f.restart();
  await f.permit("other", { enabled: false });
  const task = f.tasks[0];
  for (const entries of [
    [], [{ ...task, id }], [{ ...task, cwd: f.root }], [{ ...task, worker_id: "unconfirmed" }],
    [{ ...task, result: { workerId: "conflict" } }], [task, { ...task, id: "CASE-copy" }],
    [task, { ...task, worker_id: "conflict" }]
  ]) {
    await f.queueTasks("blue", entries);
    f.restart();
  }
  await f.queueTasks("blue", f.tasks);
  await f.queueTasks("green", [{ ...task, result: { workerId: "conflict" } }]);
  f.restart();
  await f.queueTasks("green", f.tasks);
  const permission = join(f.dir, "blue.json.wake.json");
  await rename(permission, permission + ".saved");
  await f.permit("blue", { bindings: [exact] });
  f.restart();
  await unlink(permission);
  await rename(permission + ".saved", permission);
  f.restart({ SUPERVISOR_HOME: f.home + "/queues/.." });
  const alias = join(f.root, "alias");
  await symlink(f.home, alias, "junction");
  f.restart({ SUPERVISOR_HOME: alias });
  await unlink(alias);
  const moved = join(f.root, "elsewhere");
  await rename(f.dir, moved);
  await symlink(moved, f.dir, "junction");
  f.restart();
  await unlink(f.dir);
  await rename(moved, f.dir);
  assert.deepEqual(f.calls(), []);
  const db = openStore(f.home);
  try {
    db.prepare("INSERT INTO run_claims VALUES (?,?,?)").run(id, "busy", process.pid);
    f.restart();
    assert.equal(db.prepare("SELECT token FROM run_claims WHERE task_id=?").get(id).token, "busy");
    db.prepare("DELETE FROM run_claims WHERE task_id=?").run(id);
    db.prepare("UPDATE tasks SET run_count=2 WHERE id=?").run(id);
    f.restart();
    db.prepare("UPDATE tasks SET run_count=1 WHERE id=?").run(id);
    db.prepare("UPDATE sessions SET policy_revision=1 WHERE id=?").run(f.binding.session_id);
    f.restart();
    db.prepare("UPDATE sessions SET policy_revision=0 WHERE id=?").run(f.binding.session_id);
    const event = db.prepare("SELECT * FROM task_events WHERE task_id=? AND event_type='supervisor.landed'").get(id);
    const proof = JSON.parse(event.payload);
    const update = db.prepare("UPDATE task_events SET payload=?,payload_sha256=? WHERE id=?");
    for (const payload of ["{", JSON.stringify({ ...proof, match_complete: false }),
      JSON.stringify({ ...proof, target: f.root }), JSON.stringify({ ...proof, matches: [] })]) {
      update.run(payload, createHash("sha256").update(payload).digest("hex"), event.id);
      f.restart();
    }
    update.run(event.payload, event.payload_sha256, event.id);
    db.prepare(`INSERT INTO task_events(task_id,run_id,seq,created_at,actor,event_type,payload,payload_sha256)
      SELECT task_id,run_id,seq+10,created_at,actor,event_type,payload,payload_sha256 FROM task_events WHERE id=?`).run(event.id);
    f.restart();
    db.prepare("DELETE FROM task_events WHERE task_id=? AND event_type='supervisor.landed' AND id<>?").run(id, event.id);
    assert.deepEqual(f.calls(), []);
    await Promise.all([f.mcp(async () => {
      const deadline = Date.now() + 10000;
      while (f.calls().length < 2 && Date.now() < deadline) await delay(50);
    }), Promise.resolve().then(() => f.restart())]);
    assert.deepEqual(f.effects(), [id]);
    assert.equal(f.calls().length, 2);
    assert.equal(f.calls()[0].event, event.id);
  } finally { db.close(); }
});

test("logical task restrictions exclude unrelated workers at land and replay", async t => {
  const f = await installation(t);
  await f.mcp(async ({ call }) => {
    const wrong = await f.worker(call, "wrong");
    const foreign = await f.worker(call, "foreign", { session: { id: "unrelated", title: "foreign" } });
    const missing = await f.worker(call, "missing");
    const disabled = await f.worker(call, "disabled");
    const allowed = await f.worker(call, "allowed");
    await f.permit("blue", {
      bindings: [wrong.id, "CASE-foreign", "CASE-missing", "CASE-allowed"].map(id => ({ ...f.binding, task_ids: [id] }))
    });
    await f.queueTasks("blue", f.tasks.filter(task => task.id !== "CASE-missing"));
    await f.permit("alias", { bindings: [{ ...f.binding, cwd: f.binding.cwd + "/../repo" }] });
    await f.queueTasks("alias", f.tasks);
    await f.permit("wrong-repo", { bindings: [{ ...f.binding, cwd: f.root }] });
    await f.queueTasks("wrong-repo", f.tasks.map(task => ({ ...task, cwd: f.root })));
    await f.permit("off", { enabled: false });
    await f.queueTasks("off", f.tasks);
    const argsFile = join(f.root, "excluded.json");
    await writeFile(argsFile, JSON.stringify({ task_id: foreign.id }));
    assert.equal(f.cli("land_worker", { task_id: wrong.id }).cleanup.status, "removed");
    assert.equal(f.cli("land_worker", argsFile).cleanup.status, "removed");
    for (const worker of [missing, disabled]) {
      assert.equal((await call("land_worker", { task_id: worker.id })).cleanup.status, "removed");
    }
    f.restart();
    assert.deepEqual(f.calls(), []);
    await f.mode("throw");
    const result = await call("land_worker", { task_id: allowed.id });
    assert.equal(result.cleanup.status, "removed");
    assert.deepEqual(f.calls().map(entry => entry.id), [allowed.id]);
    await f.mode("ready");
    f.restart();
    f.restart();
    assert.deepEqual(f.effects(), [allowed.id]);
    assert.ok(f.calls().every(entry => entry.id === allowed.id && !entry.claimed && entry.committed));
  });
});
