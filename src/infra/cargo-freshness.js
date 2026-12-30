// A Cargo target lock does NOT isolate different git checkouts. A later
// build can reuse the previous checkout's executable when all the current
// sources predate that executable. Refresh the local compilation roots on
// acquisition, not before waiting. Keep external crates and the build cache.
import { lstat, open, readFile, realpath, statfs } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { buildLanes, prepareHead } from "./cargo-lanes.js";
import { supervisorRoot } from "./paths.js";
import { promisify } from "node:util";
import { findBinaryPath } from "./bin-resolver.js";
import { privateCheckout, within } from "./private-checkout.js";
import { runFile } from "./process.js";

// CI can disable incremental compilation even for a local debug build.
// This is an opt-in performance hint, not a source of writable roots.
// The caller has already acquired the exact target and refreshed its inputs.
export async function incrementalHostTest({ target, sessionId, command, env, lane, worker },
  dir = join(supervisorRoot, "queues"), space = statfs, local = process.env.LOCALAPPDATA) {
  if (!target || !/^[\w-][\w.-]*$/.test(sessionId ?? "") ||
      Object.keys(env).some(k => /^CARGO_(?:(?:BUILD_)?INCREMENTAL|PROFILE_(?:TEST|DEV)_INCREMENTAL)$/i.test(k))) return false;
  const flags = command.split(/\s+--\s+/)[0];
  if (!(lane && prepareHead(command)) && !/^cargo(?:\.exe)? test --locked --offline --target-dir \S+ -p [\w.-]+ --lib$/i.test(flags)) return false;
  // A leased build uses CARGO_BUILD_BUILD_DIR on the cache volume for
  // *both* commands. Revalidate the exact lane, path and space there.
  // Falling back based on free space at --target-dir would put all the
  // intermediates back on the depleted drive. Never redirect artifacts.
  if (lane) return worker?.session_id === sessionId &&
    buildLanes([command], worker, target, env, dirname(dir), local)?.includes(lane) === true;
  try {
    const path = join(dir, sessionId + ".json.cargo-cache");
    const info = await lstat(path);
    if (!info.isFile() || info.size > 4096) return false;
    const policy = JSON.parse(await readFile(path, "utf8"));
    if (policy.target !== target || !Number.isSafeInteger(policy.reserveBytes) || policy.reserveBytes <= 0) return false;
    const { bavail, bsize } = await space(target);
    return bavail * bsize > policy.reserveBytes;
  } catch { return false; }
}

// libtest can print several summaries (unit, integration, doctests).
// Count across the entire stdout stream: an empty final suite does not
// cancel the previous ones, and the diagnostic tail can truncate them.
export function cargoTestSummary(command) {
  if (!/^\s*cargo(?:\.exe)?\s+test(?:\s|$)/i.test(command) ||
      /(?:^|\s)--(?:no-run|list)(?:\s|$)/.test(command)) return;
  let tail = "", passed = null;
  return {
    add(chunk) {
      const text = tail + chunk.toString("utf8");
      const re = /(?:^|\n)test result: ok\. (\d+) passed;/g;
      let from = 0;
      for (const match of text.matchAll(re)) {
        passed = (passed ?? 0) + Number(match[1]);
        from = match.index + match[0].length;
      }
      tail = text.slice(Math.max(from, text.length - 80));
    },
    result: () => passed == null ? {} : { cargo_tests_passed: passed }
  };
}

const exec = promisify(runFile);
// Target source paths are supplied by the checked-out package. Only change
// metadata on private, regular, unaliased files of this linked checkout.
// Never touch the user's branch, the registry, or a shared source file.
export async function refreshLocalRoots(cwd, paths) {
  const root = await realpath(cwd);
  const files = new Map();
  for (const name of paths) {
    const file = resolve(name);
    if (files.has(file)) continue;
    if (!within(root, file) || relative(file, await realpath(file))) throw new Error("cargo_target_outside_checkout");
    const info = await lstat(file, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n) throw new Error("cargo_target_not_private");
    files.set(file, info);
  }
  if (!files.size) throw new Error("cargo_targets_missing");
  for (const [file, before] of files) {
    const fd = await open(file, "r+");
    try {
      const current = await fd.stat({ bigint: true });
      if (current.ino !== before.ino || current.dev !== before.dev || current.nlink !== 1n ||
          !current.isFile() || current.mtimeNs !== before.mtimeNs) throw new Error("cargo_target_changed");
      await fd.utimes(current.atime, new Date());
    } finally {
      await fd.close();
    }
  }
  return files.size;
}

export async function refreshSharedCargo(cwd, worker, command, env, integration) {
  const dir = await privateCheckout(cwd, worker, integration);
  const bin = findBinaryPath("cargo", { env });
  if (!bin || !isAbsolute(bin)) throw new Error("cargo_not_found");
  const args = ["metadata", "--offline", "--locked", "--no-deps", "--format-version", "1"];
  const flags = command.split(/\s+--\s+/)[0];
  const manifest = /(?:^|\s)--manifest-path(?:=|\s+)([^\s]+)(?:\s|$)/.exec(flags);
  if (manifest) {
    const path = resolve(dir, manifest[1]);
    if (!within(dir, await realpath(path))) throw new Error("cargo_manifest_outside_checkout");
    args.push("--manifest-path", path);
  }
  const { stdout } = await exec(bin, args, { cwd: dir, env, timeout: 15000, windowsHide: true, maxBuffer: 16 << 20 });
  const metadata = JSON.parse(stdout);
  return refreshLocalRoots(dir, metadata.packages.flatMap(pkg => pkg.targets.map(target => target.src_path)));
}
