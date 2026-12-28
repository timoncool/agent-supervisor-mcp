import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, symlink } from "node:fs/promises";
import { realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, sep, win32 } from "node:path";
import { EXPLICIT_ONLY_DIRS, cacheRoots, resolveWritableRoot, symlinkComponents } from "../../src/infra/sandbox-roots.js";
import { dispatchArgs, makeRepo, tempHome, waitFor, withMcp } from "./helpers.js";

// Creating a symlink needs privileges on Windows; the platform still exercises
// the resolution path through cacheRoots, which takes an injected resolver.
const isWindows = process.platform === "win32";
const asGiven = (candidate) => ({ path: candidate });
const platformJoin = (platform, ...parts) => (platform === "win32" ? win32 : posix).join(...parts);

test("the platform cache directory is offered to the sandbox on every platform", () => {
  assert.deepEqual(cacheRoots({ platform: "darwin", home: "/Users/example", env: {}, resolveRoot: asGiven, includeToolchain: false }),
    [platformJoin("darwin", "/Users/example", "Library", "Caches"), platformJoin("darwin", "/Users/example", ".cache"), platformJoin("darwin", "/Users/example", "Library", "Caches", "go-build")]);
  assert.deepEqual(cacheRoots({ platform: "linux", home: "/home/example", env: {}, resolveRoot: asGiven, includeToolchain: false }),
    [platformJoin("linux", "/home/example", ".cache"), platformJoin("linux", "/home/example", ".cache", "go-build")]);
  assert.deepEqual(cacheRoots({ platform: "win32", home: "C:\\Users\\example", env: { LOCALAPPDATA: "C:\\Users\\example\\AppData\\Local" }, resolveRoot: asGiven, includeToolchain: false }),
    ["C:\\Users\\example\\AppData\\Local", "C:\\Users\\example\\AppData\\Local\\go-build"]);
});

test("a symlinked Go build cache grants its resolved target", () => {
  const home = "/Users/example";
  const goBuild = platformJoin("darwin", home, "Library", "Caches", "go-build");
  const roots = cacheRoots({
    platform: "darwin",
    home,
    env: {},
    includeToolchain: false,
    resolveRoot: (candidate) => candidate === goBuild ? { path: "/Volumes/dev-cache/go-build" } : { path: candidate }
  });
  assert.ok(roots.includes("/Volumes/dev-cache/go-build"));
});

test("an explicit GOCACHE takes precedence and is resolved before the sandbox sees it", () => {
  const roots = cacheRoots({
    platform: "darwin",
    home: "/Users/example",
    env: { GOCACHE: "/aliases/go-build" },
    includeToolchain: false,
    resolveRoot: (candidate) => candidate === "/aliases/go-build" ? { path: "/Volumes/dev-cache/go-build" } : { path: candidate }
  });
  assert.ok(roots.includes("/Volumes/dev-cache/go-build"));
  assert.equal(roots.includes("/Users/example/Library/Caches/go-build"), false);
});

test("a candidate that cannot be resolved to a symlink-free path is dropped", () => {
  // This is the bug 0.9.2 shipped: a symlinked ~/.cache was handed to Codex,
  // which refuses such a writable root and then fails every worker command.
  // The separator is platform-specific: the win32 runner builds \\Users\\...\\\.cache.
  const dropLink = (candidate) => /(^|[\\/])\.cache$/.test(candidate) ? { error: "resolved path still contains a symlink component" } : { path: candidate };
  assert.deepEqual(cacheRoots({ platform: "darwin", home: "/Users/example", env: {}, resolveRoot: dropLink, includeToolchain: false }),
    [platformJoin("darwin", "/Users/example", "Library", "Caches"), platformJoin("darwin", "/Users/example", "Library", "Caches", "go-build")]);
  assert.deepEqual(cacheRoots({ platform: "linux", home: "/home/example", env: {}, resolveRoot: () => ({ error: "does not exist" }), includeToolchain: false }), []);
  assert.deepEqual(cacheRoots({ platform: "linux", home: "/home/example", env: { XDG_CACHE_HOME: "/vol/cache" },
    resolveRoot: (candidate) => ({ path: candidate === "/vol/cache" ? "/Volumes/data/cache" : candidate === "/vol/cache/go-build" ? "/Volumes/data/cache/go-build" : candidate }), includeToolchain: false }),
    ["/Volumes/data/cache", platformJoin("linux", "/home/example", ".cache"), "/Volumes/data/cache/go-build"], "an alias is replaced by its target");
  assert.deepEqual(cacheRoots({ platform: "linux", home: "/home/example", env: { XDG_CACHE_HOME: "/vol/cache" },
    resolveRoot: () => ({ path: "/Volumes/data/cache" }), includeToolchain: false }), ["/Volumes/data/cache"], "duplicates collapse");
});

test("a writable root is resolved, and a symlinked one is reported through its target", async () => {
  const root = await mkdtemp(join(tmpdir(), "supervisor-root-"));
  const real = join(root, "real");
  await mkdir(real);
  assert.equal(resolveWritableRoot(real).path, realpathSync(real));
  assert.match(resolveWritableRoot(join(root, "missing")).error, /does not exist/);
  assert.match(resolveWritableRoot("relative/dir").error, /not an absolute path/);
  assert.match(resolveWritableRoot("").error, /empty path/);
  if (isWindows) return;
  const link = join(root, "linked");
  await symlink(real, link, "dir");
  assert.ok(symlinkComponents(link).includes(link), "the alias itself is a symlink component");
  const resolved = resolveWritableRoot(link);
  assert.equal(resolved.path, realpathSync(real), "Codex gets the target, never the alias");
  assert.deepEqual(symlinkComponents(resolved.path), [], "what Codex receives has no symlink component");
});

test("toolchain caches are granted automatically and credentials never are", () => {
  const home = "/Users/example";
  const asGiven = (candidate) => ({ path: candidate });
  const roots = cacheRoots({ platform: "darwin", home, env: {}, resolveRoot: asGiven });
  for (const dir of [".cargo", ".npm", ".m2", ".gradle", ".nuget", ".bundle", ".composer", ".pub-cache", ".deno", "go/pkg"]) {
    assert.ok(roots.includes(platformJoin("darwin", home, dir)), dir + " must be granted");
  }
  for (const dir of EXPLICIT_ONLY_DIRS) {
    assert.ok(!roots.includes(platformJoin("darwin", home, dir)), dir + " must never be granted automatically");
  }
});

test("the credential stores stay on an explicit list so a future edit cannot move one", () => {
  for (const dir of [".ssh", ".gnupg", ".config", ".aws", ".docker", ".kube", ".netrc", ".git-credentials", "Library/Keychains"]) {
    assert.ok(EXPLICIT_ONLY_DIRS.includes(dir), dir + " must be explicit-only");
  }
});

test("the automatic roots can be switched off", () => {
  const asGiven = (candidate) => ({ path: candidate });
  assert.deepEqual(cacheRoots({ platform: "linux", home: "/Users/example", env: { SUPERVISOR_NO_AUTO_CACHE_ROOTS: "1" }, resolveRoot: asGiven }), []);
  assert.deepEqual(cacheRoots({ platform: "linux", home: "/Users/example", env: { SUPERVISOR_NO_AUTO_CACHE_ROOTS: "true" }, resolveRoot: asGiven }), []);
  assert.ok(cacheRoots({ platform: "linux", home: "/Users/example", env: { SUPERVISOR_NO_AUTO_CACHE_ROOTS: "0" }, resolveRoot: asGiven }).length > 0);
});


async function rootsFixture(policy) {
  const home = await tempHome("supervisor-cache-");
  const dirs = {
    SUPERVISOR_HOME: join(home, "supervisor"),
    SUPERVISOR_WORKTREES_DIR: join(home, "worktrees"),
    HOME: join(home, "user"),
    USERPROFILE: join(home, "profile"),
    TEMP: join(home, "temp"),
    TMP: join(home, "tmp"),
    TMPDIR: join(home, "tmpdir"),
    LOCALAPPDATA: join(home, "local"),
    APPDATA: join(home, "roaming"),
    XDG_CACHE_HOME: join(home, "xdg-cache"),
    GOCACHE: join(home, "go-cache"),
    CODEX_HOME: join(home, "codex"),
    npm_config_cache: join(home, "npm-cache")
  };
  dirs.CARGO_HOME = join(isWindows ? dirs.USERPROFILE : dirs.HOME, ".cargo");
  for (const dir of Object.values(dirs)) await mkdir(dir, { recursive: true });
  const { dir: repo } = await makeRepo(join(home, "repo"));
  const env = { ...dirs, ...policy, FAKE_CODEX_SCENARIO: "happy", FAKE_CODEX_ARGS_LOG: join(home, "codex-args.jsonl") };
  return { home, repo, env };
}

async function waitForSuccess(call, worker) {
  assert.ok(worker.id, "worker must be created");
  const task = await waitFor(call, worker.id, (task) => task.status === "completed" && task.exit_code != null);
  assert.equal(task.exit_code, 0);
}

async function assertWorkerRoots({ home, env }, expected, runCount) {
  const log = await readFile(env.FAKE_CODEX_ARGS_LOG, "utf8");
  const runs = log.trim().split("\n").map((line) => JSON.parse(line).args)
    .filter((args) => args.includes("--output-schema"));
  assert.equal(runs.length, runCount, "each worker must reach the fake CLI with --output-schema");
  const prefix = "sandbox_workspace_write.writable_roots=";
  const boundary = realpathSync(home) + sep;
  const allowed = new Set(expected.map((dir) => realpathSync(dir)));
  for (const args of runs) {
    const flags = args.filter((arg) => arg.startsWith(prefix));
    if (!expected.length) {
      assert.equal(flags.length, 0, "an empty grant must omit writable_roots");
      continue;
    }
    assert.equal(flags.length, 1, "expected one writable_roots argument");
    const roots = JSON.parse(flags[0].slice(prefix.length));
    assert.ok(Array.isArray(roots));
    assert.equal(roots.length, expected.length);
    assert.equal(new Set(roots).size, roots.length, "writable roots must be unique");
    for (const entry of roots) {
      assert.equal(typeof entry, "string");
      assert.ok(entry.startsWith(boundary), "root must be inside the fixture");
      assert.ok(allowed.has(entry), "root must match a pre-created fixture directory");
      assert.ok(statSync(entry).isDirectory());
      assert.equal(entry, realpathSync(entry));
      assert.deepEqual(symlinkComponents(entry), [], "each writable root must be symlink-free");
    }
  }
}

async function runCacheWorker(policy) {
  const fixture = await rootsFixture(policy);
  const { repo, env } = fixture;
  await withMcp(env, async ({ call }) => {
    const worker = await call("create_worker", dispatchArgs("cache-roots", repo, { owned_paths: [repo] }));
    await waitForSuccess(call, worker);
  });
  return fixture;
}

test("disabled automatic caches omit writable_roots", async () => {
  const fixture = await runCacheWorker({ SUPERVISOR_NO_AUTO_CACHE_ROOTS: "1" });
  await assertWorkerRoots(fixture, [], 1);
});

test("enabled automatic caches grant only symlink-free fixture roots", async () => {
  const fixture = await runCacheWorker({ SUPERVISOR_NO_AUTO_CACHE_ROOTS: "0" });
  const { env } = fixture;
  await assertWorkerRoots(fixture, [isWindows ? env.LOCALAPPDATA : env.XDG_CACHE_HOME, env.GOCACHE, env.CARGO_HOME], 1);
});

test("a declared root is stored and passed resolved, and unusable ones are refused", async () => {
  const fixture = await rootsFixture({ SUPERVISOR_NO_AUTO_CACHE_ROOTS: "1" });
  const { home, repo, env } = fixture;
  const custom = join(home, "m2-repository");
  await mkdir(custom, { recursive: true });
  await withMcp(env, async ({ call }) => {
    const worker = await call("create_worker", dispatchArgs("extra-root", repo, {
      sandbox: { mode: "workspace-write", writable_roots: [custom] },
      owned_paths: [repo]
    }));
    await waitForSuccess(call, worker);
    const relative = await call("create_worker", dispatchArgs("bad-root", repo, {
      sandbox: { mode: "workspace-write", writable_roots: ["relative/cache"] },
      owned_paths: [repo]
    }));
    assert.match(relative.message ?? "", /absolute paths/, "a relative root is refused");
    const missing = await call("create_worker", dispatchArgs("missing-root", repo, {
      sandbox: { mode: "workspace-write", writable_roots: [join(home, "nope")] },
      owned_paths: [repo]
    }));
    assert.match(missing.message ?? "", /unusable/, "a root that does not exist is refused before dispatch");
    if (!isWindows) {
      const link = join(home, "linked-root");
      await symlink(custom, link, "dir");
      const viaLink = await call("create_worker", dispatchArgs("link-root", repo, {
        sandbox: { mode: "workspace-write", writable_roots: [link] },
        owned_paths: [repo]
      }));
      await waitForSuccess(call, viaLink);
    }
  });
  await assertWorkerRoots(fixture, [custom], isWindows ? 1 : 2);
});

