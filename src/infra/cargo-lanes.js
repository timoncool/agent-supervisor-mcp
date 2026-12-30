// Cargo serializes a shared artifact directory even with distinct
// build.build-dir values. By default do *compilation only* with two
// private directories, then run the unmodified check against its declared
// target with the same intermediates. A warm-up can never pass a test.
import { lstatSync, readFileSync, realpathSync, statfsSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { supervisorRoot } from "./paths.js";
import { sharedCargoTarget } from "../domain/prompt.js";

export const libraryTest = /^(cargo(?:\.exe)? test --locked --offline --target-dir [A-Za-z]:[\\/][\w.\\/-]+ -p [\w.-]+ --lib)(?: --(?: (?:[\w:.]+|--nocapture|--exact|--ignored|--test-threads=[1-9]\d*))+)?$/;
// Only compilation can be shared. Never turn nextest filters into cargo test filters.
export function prepareHead(command) {
  if (typeof command !== "string") return;
  const next = /^(cargo(?:\.exe)?) nextest run (--locked --offline --target-dir [A-Za-z]:[\\/][\w.\\/-]+ -p [\w.-]+ --lib)(?: [\w:.]+)*$/.exec(command);
  return next ? next[1] + " test " + next[2] : libraryTest.exec(command)?.[1];
}
const overridden = env => Object.keys(env).some(key =>
  /^CARGO_(?:BUILD_BUILD_DIR|(?:BUILD_)?INCREMENTAL|PROFILE_(?:TEST|DEV)_INCREMENTAL)$/i.test(key));

export function buildLanes(commands, worker, target, env = process.env, root = supervisorRoot, local = process.env.LOCALAPPDATA) {
  const session = worker?.session_id;
  if (!target || !local || !isAbsolute(local) || !/^[\w-][\w.-]*$/.test(session ?? "") ||
      session.endsWith(".") || overridden(env)) return;
  const checked = commands.filter(c => sharedCargoTarget(c, worker) === target);
  if (!checked.length || checked.some(c => !prepareHead(c))) return;
  try {
    const file = join(root, "queues", session + ".json.cargo-cache");
    const info = lstatSync(file);
    if (!info.isFile() || info.size > 4096) return;
    const policy = JSON.parse(readFileSync(file, "utf8"));
    if (policy.target !== target || !Array.isArray(policy.buildLanes) || !policy.buildLanes.length ||
        !policy.buildLanes.every(n => Number.isSafeInteger(n) && n > 0) ||
        new Set(policy.buildLanes).size !== policy.buildLanes.length ||
        !Number.isSafeInteger(policy.reserveBytes) || policy.reserveBytes <= 0) return;
    const base = join(local, "AgentSupervisor", "cargo-cache", session);
    const { bavail, bsize } = statfsSync(base);
    if (bavail * bsize <= policy.reserveBytes) return;
    // Only pre-provisioned, plain host directories are eligible. The policy
    // can select a numeric lane, never supply a new arbitrary writable path.
    const lanes = policy.buildLanes.map(n => join(base, "lane-" + n));
    for (const path of lanes) {
      for (const dir of [path, join(path, "prepare"), join(path, "intermediate")]) {
        if (!lstatSync(dir).isDirectory() || relative(dir, realpathSync.native(dir))) return;
      }
    }
    return lanes;
  } catch { return; }
}

// Called only after incrementalHostTest revalidated this exact private lane.
// No user-specified path is accepted. Never redirect arbitrary builds.
export function privateLibTarget(session, target, lane, root = supervisorRoot) {
  if (!lane || !/^[\w-][\w.-]*$/.test(session ?? "")) return false;
  try {
    const file = join(root, "queues", session + ".json.cargo-cache");
    const info = lstatSync(file);
    if (!info.isFile() || info.size > 4096) return false;
    const policy = JSON.parse(readFileSync(file, "utf8"));
    return policy.privateLibTarget === true && policy.target === target &&
      Array.isArray(policy.buildLanes) && policy.buildLanes.some(n =>
        Number.isSafeInteger(n) && n > 0 && lane === join(process.env.LOCALAPPDATA, "AgentSupervisor", "cargo-cache", session, "lane-" + n));
  } catch { return false; }
}

export async function runPrepared(command, lane, env, refreshed, execute, cancelled, privateTarget = false) {
  const head = prepareHead(command);
  if (!head || !lane) return execute(command, env);
  const vars = { ...env, CARGO_BUILD_BUILD_DIR: join(lane, "intermediate").replaceAll("\\", "/") };
  if (privateTarget) {
    const actual = command.replace(/--target-dir \S+ /, '--target-dir "$SUPERVISOR_CARGO_PREPARE" ');
    const dir = join(lane, "prepare").replaceAll("\\", "/");
    const result = await execute(actual, { ...vars, SUPERVISOR_CARGO_PREPARE: dir });
    return { ...result, command, cargo_executed_command: actual, cargo_private_target: dir,
      cargo_lane: Number(lane.slice(lane.lastIndexOf("-") + 1)), cargo_prepare_ms: 0 };
  }
  let warm;
  const key = lane + "\0" + head;
  if (!refreshed.has(key)) {
    const prefix = head.replace(/--target-dir \S+ /, '--target-dir "$SUPERVISOR_CARGO_PREPARE" ');
    warm = await execute(prefix + " --no-run", { ...vars,
      SUPERVISOR_CARGO_PREPARE: join(lane, "prepare").replaceAll("\\", "/") });
    if (warm.cancelled || warm.timed_out || cancelled()) {
      return { command, cancelled: !warm.timed_out, timed_out: !!warm.timed_out, exit_code: null,
        duration_ms: warm.duration_ms, error: "cargo_prepare_stopped", output_tail: warm.output_tail };
    }
    if (warm.exit_code === 0) refreshed.set(key, true);
  }
  // Even a failed preparation isn't a worker verdict. Preserve stderr,
  // exit status, counts and exact arguments of the actual contract.
  const result = await execute(command, vars);
  result.cargo_lane = Number(lane.slice(lane.lastIndexOf("-") + 1));
  result.cargo_prepare_ms = warm?.duration_ms ?? 0;
  result.cargo_prepare_exit_code = warm?.exit_code ?? null;
  result.duration_ms += result.cargo_prepare_ms;
  return result;
}
