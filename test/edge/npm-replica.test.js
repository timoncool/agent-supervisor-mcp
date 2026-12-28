import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, symlinkSync, unlinkSync, realpathSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGit } from "../../src/infra/git.js";
import { installDigest, mountReplica, npmReplicaNeeded } from "../../src/infra/npm-replica.js";

const sha = data => createHash("sha256").update(data).digest("hex");
function fixture(t) {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), "offline-replica-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, "home"), queue = join(home, "queues", "test.json"), project = join(dir, "project");
  const pool = join(dir, "_rtest", "test.json.npm-pool"), modules = join(pool, "0", "node_modules");
  const cwd = join(dir, "worker"), dest = join(cwd, "frontend", "node_modules");
  for (const path of [join(home, "queues"), join(project, "frontend"), join(modules, ".bin"), join(modules, ".vite")]) {
    mkdirSync(path, { recursive: true });
  }
  for (const name of ["package.json", "package-lock.json"]) writeFileSync(join(project, "frontend", name), name);
  writeFileSync(join(project, ".gitignore"), "node_modules/\n");
  runGit(project, ["init"]);
  runGit(project, ["add", "."]);
  runGit(project, ["-c", "user.name=local", "-c", "user.email=test@example.org", "commit", "-m", "npm"]);
  runGit(project, ["worktree", "add", "--detach", cwd, "HEAD"]);
  writeFileSync(join(modules, ".vite", "cache"), "untrusted cache");
  const hash = createHash("sha256");
  for (const name of [join(".bin", "vitest.cmd"), ".package-lock.json"]) {
    writeFileSync(join(modules, name), name);
    hash.update(name).update("\0").update(sha(name));
  }
  const text = JSON.stringify({ version: 1, queue, cwd: project, width: 1,
    pins: ["package.json", "package-lock.json", ".package-lock.json"].map(sha), tree: hash.digest("hex") });
  writeFileSync(join(pool, "allocation.json"), text);
  writeFileSync(queue + ".npm-pool.sha256", sha(text));
  const sharedWorker = { session_id: "test", workspace_kind: "git_worktree", sandbox: "workspace-write",
    project_root: project, worktree_path: cwd };
  return { home, opts: { cwd, sharedWorker }, modules, dest };
}

test("legacy missing npm setup: mount a byte-pinned replica without changing the shared install", async t => {
  const { home, opts, modules, dest } = fixture(t);
  const commands = ["npm.cmd --prefix frontend test -- tests/demo.test.ts"];
  assert.equal(npmReplicaNeeded(commands, opts, home, "win32"), true);
  const lease = await mountReplica(opts, home);
  try {
    assert.equal(npmReplicaNeeded(commands, opts, home, "win32"), false);
    assert.equal(existsSync(join(dest, ".vite")), false);
    const exe = join(".bin", "vitest.cmd");
    assert.equal(readFileSync(join(dest, exe), "utf8"), exe);
    writeFileSync(join(dest, exe), "private");
    assert.equal(readFileSync(join(modules, exe), "utf8"), exe);
  } finally { await lease.cleanup(); }
  assert.equal(existsSync(dest), false);
  assert.equal(runGit(opts.cwd, ["status", "--porcelain"]), "");
});

test("an explicit frontend install owns node_modules even when later commands need it", t => {
  const { home, opts } = fixture(t);
  const build = "npm.cmd --prefix frontend run build";
  for (const install of ["npm.cmd --prefix frontend ci --offline --no-audit --no-fund",
    "npm --prefix=./frontend install", "npm ci --prefix frontend", "npm.cmd --prefix frontend clean-install"]) {
    assert.equal(npmReplicaNeeded([{command:install}, build], opts, home, "win32"), false, install);
  }
  assert.equal(npmReplicaNeeded(["npm.cmd --prefix desktop ci --offline", build], opts, home, "win32"), true);
});

test("no npm injection into a changed generation, missing pin or unrelated checkout", async t => {
  const { home, opts, modules, dest } = fixture(t);
  const commands = ["npm.cmd --prefix frontend test"];
  for (const session_id of ["unregistered", "../test"]) {
    assert.equal(npmReplicaNeeded(commands, { ...opts, sharedWorker: { ...opts.sharedWorker, session_id } }, home, "win32"), false);
  }
  assert.equal(npmReplicaNeeded(["npm install"], opts, home, "win32"), false);
  await assert.rejects(mountReplica({ ...opts, cwd: opts.sharedWorker.project_root }, home), /linked_checkout/);
  writeFileSync(join(modules, ".bin", "vitest.cmd"), "changed binary");
  await assert.rejects(mountReplica(opts, home), /pool_bytes_changed/);
  writeFileSync(join(opts.cwd, "frontend", "package-lock.json"), "changed generation");
  await assert.rejects(mountReplica(opts, home), /pool_install_changed/);
  assert.equal(existsSync(dest), false);
});

test("an aliased temp directory is canonicalized before creation, never after mounting", async t => {
  const { home, opts, dest } = fixture(t);
  const parent = join(home, "scratch"), alias = join(home, "alias");
  mkdirSync(parent);
  symlinkSync(parent, alias, "junction");
  const key = process.platform === "win32" ? "TEMP" : "TMPDIR";
  const prior = process.env[key];
  try {
    process.env[key] = alias;
    const lease = await mountReplica(opts, home);
    assert.equal(existsSync(dest), true);
    await lease.cleanup();
    assert.equal(existsSync(dest), false);
    assert.deepEqual(readdirSync(parent), []);
  } finally {
    if (prior === undefined) delete process.env[key];
    else process.env[key] = prior;
  }
});

test("replacing a mounted junction must leave the unrelated destination untouched", async t => {
  const { home, opts, dest } = fixture(t);
  const other = join(home, "other");
  mkdirSync(other);
  const lease = await mountReplica(opts, home);
  const original = realpathSync.native(dest);
  unlinkSync(dest);
  symlinkSync(other, dest, "junction");
  try {
    await assert.rejects(lease.cleanup(), /npm_mount_replaced/);
    assert.equal(realpathSync.native(dest), realpathSync.native(other));
  } finally {
    unlinkSync(dest);
    symlinkSync(original, dest, "junction");
    await lease.cleanup();
  }
});

test("an extended pool recovers the old cache boundary only with an exact install digest", () => {
  const files = [
    { path: "core", hash: sha("installed") },
    { path: "generated/old", hash: sha("old"), cache: true, created: 8 },
    { path: "generated/new", hash: sha("new"), cache: true, created: 18 },
  ];
  const pin = createHash("sha256");
  for (const f of files.slice(0, 2)) pin.update(f.path).update("\0").update(f.hash);
  const tree = pin.digest("hex");
  const generation = { created: 20, slotEnd: 12, tree };
  assert.equal(installDigest(files, generation), tree);
  for (const slotEnd of [undefined, 1, 18, 21]) {
    assert.notEqual(installDigest(files, { ...generation, slotEnd }), tree);
  }
  files[0].hash = sha("changed");
  assert.notEqual(installDigest(files, generation), tree);
});
