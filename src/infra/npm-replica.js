// Older registered npm tasks sometimes omit workspace.setup. When there is
// a pinned offline pool, reproduce that *same* install for host tests only.
// No network, npm install, mutation of the shared tree or worker-time grant.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { privateCheckout } from "./private-checkout.js";
import { supervisorRoot } from "./paths.js";
import { runGitAsync } from "./git.js";

const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const excluded = new Set([".vite", ".vite-temp", ".cache"]);
async function regular(path) {
  if (!(await lstat(path)).isFile() || relative(path, await realpath(path))) throw new Error("npm_pool_file_redirected");
  return readFile(path);
}

// Same sorted relative names, separators and content digests as the pool
// generator. Files are copied to a fresh private root, never hardlinked.
export async function cloneInstall(source, dest, cancelled = () => false, generation = {}) {
  const files = [];
  async function walk(folder, generated = false) {
    const entries = await readdir(join(source, folder), { withFileTypes: true });
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const e of entries) {
      if (!folder && excluded.has(e.name)) continue;
      const path = join(folder, e.name);
      const cache = generated || (!folder && [".vitest-cache", ".tmp"].includes(e.name));
      if (e.isDirectory()) {
        if (!cache) await mkdir(join(dest, path));
        await walk(path, cache);
      } else if (e.isFile()) files.push({ path, cache });
      else throw new Error("npm_pool_unexpected_link");
    }
  }
  await walk("");
  let cursor = 0;
  let failure;
  const copy = async () => {
    try {
      while (!failure && cursor < files.length) {
        if (cancelled()) throw new Error("cancelled");
        const item = files[cursor++];
        // Some v1 pool manifests included build caches. The timestamp
        // only reconstructs the candidate file set. The entire old hash
        // must still match. Neither old nor new cache files are mounted.
        if (item.cache && (await lstat(join(source, item.path))).birthtimeMs > generation.created) continue;
        const bytes = await readFile(join(source, item.path));
        item.hash = digest(bytes);
        if (!item.cache) await writeFile(join(dest, item.path), bytes, { flag: "wx" });
      }
    } catch (error) { failure ??= error; }
  };
  await Promise.all(Array.from({ length: Math.min(files.length, availableParallelism()) }, copy));
  if (failure) throw failure;
  const legacy = createHash("sha256"), clean = createHash("sha256");
  for (const file of files) if (file.hash) {
    legacy.update(file.path).update("\0").update(file.hash);
    if (!file.cache) clean.update(file.path).update("\0").update(file.hash);
  }
  const current = clean.digest("hex");
  return current === generation.tree ? current : legacy.digest("hex");
}

export function npmReplicaNeeded(commands, options, home = supervisorRoot, platform = process.platform) {
  const worker = options.sharedWorker;
  // npm ci replaces the installation. A private junction mounted for a
  // later build would be destroyed and cleanup would discard the verdict.
  const installsFrontend = item => {
    const cmd = typeof item === "string" ? item : item.command;
    return /^npm(?:\.cmd)?\s/i.test(cmd) &&
      /\s--prefix(?:=|\s+)["']?(?:\.[\\/])?frontend[\\/]?["']?(?:\s|$)/i.test(cmd) &&
      /\s(?:ci|clean-install|install|i)(?:\s|$)/i.test(cmd);
  };
  if (platform !== "win32" || worker?.workspace_kind !== "git_worktree" ||
      worker.sandbox !== "workspace-write" || worker.workspace_metadata?.setup ||
      commands.some(installsFrontend) ||
      !/^[\w-][\w.-]*$/.test(worker.session_id ?? "") || !options.cwd ||
      !commands.some(c => /^npm(?:\.cmd)? --prefix frontend (?:test|run)(?: |$)/.test(typeof c === "string" ? c : c.command))) return false;
  const queue = join(home, "queues", worker.session_id + ".json");
  return existsSync(queue + ".npm-pool.sha256") && !existsSync(join(options.cwd, "frontend", "node_modules"));
}

export async function withReplica(options, run) {
  const started_at = new Date().toISOString();
  try {
    const lease = await mountReplica(options);
    try {
      const result = await run();
      return { ...result, npm_install_sha256: lease.hash };
    } finally { await lease.cleanup(); }
  } catch (error) {
    const cancelled = options.control?.isCancelled?.();
    return { status: cancelled ? "cancelled" : "failed", passed: cancelled ? null : false,
      run: options.run, started_at, finished_at: new Date().toISOString(), checks: [],
      error: "npm_setup: " + String(error.message).slice(0, 600) };
  }
}

export async function mountReplica(options, home = supervisorRoot) {
  const { sharedWorker: worker, cwd, control } = options;
  const dir = await privateCheckout(cwd, worker, options.integration);
  const queue = join(home, "queues", worker.session_id + ".json");
  const pool = join(dirname(home), "_rtest", basename(queue) + ".npm-pool");
  const allocation = await regular(join(pool, "allocation.json"));
  const pin = async () => (await regular(queue + ".npm-pool.sha256")).toString().trim();
  const doc = JSON.parse(allocation);
  if (digest(allocation) !== await pin() || doc.version !== 1 || doc.queue !== queue || doc.cwd !== resolve(worker.project_root) ||
      !Number.isSafeInteger(doc.width) || doc.width <= 0 || !/^[a-f0-9]{64}$/.test(doc.tree)) throw new Error("npm_pool_unverified");
  const dest = join(dir, "frontend"), link = join(dest, "node_modules");
  const source = join(pool, "0", "node_modules");
  const validate = async () => {
    if (relative(dest, await realpath(dest)) || relative(source, await realpath(source)) ||
        digest(await regular(join(dest, "package.json"))) !== doc.pins[0] ||
        digest(await regular(join(dest, "package-lock.json"))) !== doc.pins[1] ||
        digest(await regular(join(source, ".package-lock.json"))) !== doc.pins[2] ||
        digest(allocation) !== await pin()) throw new Error("npm_pool_install_changed");
  };
  await validate();
  await runGitAsync(dir, ["check-ignore", "--quiet", "--", "frontend/node_modules/.bin/vitest.cmd"]);
  const tmp = await mkdtemp(join(tmpdir(), "supervisor-npm-"));
  const install = join(tmp, "node_modules");
  let mounted = false;
  const cleanup = async () => {
    if (mounted) {
      if (relative(dest, await realpath(dest)) || !(await lstat(link)).isSymbolicLink() ||
          relative(install, await realpath(link))) throw new Error("npm_mount_replaced");
      await unlink(link);
      mounted = false;
    }
    if (relative(tmp, await realpath(tmp))) throw new Error("npm_scratch_replaced");
    await rm(tmp, { recursive: true, force: true, maxRetries: 3 });
  };
  try {
    await mkdir(install);
    const created = (await lstat(join(pool, "allocation.json"))).birthtimeMs;
    const hash = await cloneInstall(source, install, () => !!control?.isCancelled?.(), { created, tree: doc.tree });
    if (hash !== doc.tree) throw new Error("npm_pool_bytes_changed");
    await validate();
    await symlink(install, link, "junction");
    mounted = true;
    return { cleanup, hash };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
