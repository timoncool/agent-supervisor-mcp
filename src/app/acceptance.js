// The supervisor's own run of a worker's acceptance commands.
//
// A worker's report says what it did; its command history says what it ran.
// Neither says whether the work is right. The one thing a harness can check
// is a criterion the dispatcher wrote down: run these commands in the
// worktree once the worker has exited, every one must exit 0. The worker
// never grades its own homework here: the commands run after it is gone,
// in a process it did not start, and the verdict is recorded next to its
// report so a reviewer sees both.
//
// The commands are shell lines written by the main thread, so they run with
// the supervisor's own privileges, exactly as if the main thread had run
// them itself. That is the trust model and it is stated in the tool text.
import { runOne } from "./acceptance-command.js";
export { acceptanceScript } from "./acceptance-command.js";
import { existsSync } from "node:fs";
import { lstat, readFile, realpath } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { isAbsolute, relative, resolve } from "node:path";
import { compareFailureBaseline } from "../domain/acceptance-baseline.js";
import { MAX_ACCEPTANCE_COMMANDS, normalizeAcceptance } from "../domain/acceptance-spec.js";
import { uiGroups, runUiGroups } from "./ui-checks.js";
import { sharedCargoTarget } from "../domain/prompt.js";
import { takeCargoTurn } from "../infra/cargo-turn.js";
import { withCargoSeat } from "../infra/cargo-seat.js";
import { buildLanes, privateLibTarget, runPrepared } from "../infra/cargo-lanes.js";
import { npmReplicaNeeded, withReplica } from "../infra/npm-replica.js";
import { incrementalHostTest, refreshSharedCargo } from "../infra/cargo-freshness.js";

export { MAX_ACCEPTANCE_COMMANDS, normalizeAcceptance };

export const DEFAULT_ACCEPTANCE_TIMEOUT_MS = 10 * 60 * 1000;

const ARTIFACT_ONLY = /^(?:test\s+-[efsd]\s+[^;&|]+|\[\[?\s+-[efsd]\s+[^\]]+\]\]?)$/;
const TEST_COMMAND = /(?:^|\s)(?:go\s+test|node\s+--test|npm\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|yarn\s+test|vitest|jest|pytest|python(?:3)?\s+-m\s+pytest|mvn\s+(?:test|verify)|gradle(?:w)?\s+(?:test|check))(?:\s|$)/i;
const EMPTY_TEST_OUTPUT = /(?:no\s+tests?\s+to\s+run|no\s+test\s+files|\[no\s+test\s+files\]|0\s+tests?\s+(?:found|collected|run))/i;

export function isArtifactOnlyAcceptance(check) {
  const command = typeof check === "string" ? check : check?.command;
  return typeof command === "string" && ARTIFACT_ONLY.test(command.trim());
}

export function isTestCommand(command) {
  return typeof command === "string" && TEST_COMMAND.test(command);
}

async function readCheckEvidence(check, cwd, checkId, baseCommit) {
  try {
    const root = await realpath(cwd);
    const path = resolve(cwd, check.reportPath);
    const canonical = await realpath(path);
    const outside = relative(root, canonical);
    if (outside === ".." || outside.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(outside)) throw new Error("report_path escapes the worktree");
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 1024 * 1024) throw new Error("report must be a regular file of at most 1 MiB");
    const report = JSON.parse(await readFile(path, "utf8"));
    if (report.check_id !== checkId) throw new Error("report check_id does not belong to this check; reused evidence is invalid");
    if (baseCommit && check.baseline.identity.base_commit !== baseCommit) throw new Error("approved baseline base_commit differs from the current run base");
    const baseline = compareFailureBaseline(check.baseline, report);
    return { passed: baseline.passed, baseline };
  } catch (error) {
    return { passed: false, error: `acceptance evidence: ${error.message}` };
  }
}

async function executeCheck({ command, target, cwd, options, control, checkEnv, context,
  refreshed, lane, timeoutMs, waitMs, checkId }) {
  let localRoots;
  if (target) {
    const manifest = /(?:^|\s)--manifest-path(?:=|\s+)([^\s]+)/.exec(command.split(/\s+--\s+/)[0])?.[1] ?? "";
    try {
      if (!refreshed.has(manifest)) refreshed.set(manifest,
        await refreshSharedCargo(cwd, options.sharedWorker, command, checkEnv, context.integration));
      localRoots = refreshed.get(manifest);
    } catch (error) {
      // A locked checkout can still contain the previous checkout's binary.
      // No fallback to that binary when freshness couldn't be established.
      const why = "cargo_freshness: " + String(error.message).slice(0, 1000);
      return { command, error: why, output_tail: why, exit_code: null, passed: false };
    }
    if (control.isCancelled?.()) {
      return { command, cancelled: true, exit_code: null };
    }
  }
  const incremental = localRoots && await incrementalHostTest({
    target, sessionId: context.sessionId, command, env: checkEnv, lane, worker: options.sharedWorker
  });
  if (localRoots && control.isCancelled?.()) {
    return { command, cancelled: true, exit_code: null };
  }
  const activeLane = incremental && lane;
  const execute = dir => runPrepared(command, activeLane,
    { ...checkEnv, ...(incremental ? { CARGO_INCREMENTAL: "1" } : {}), AGENT_SUPERVISOR_CHECK_ID: checkId },
    refreshed, (line, vars) => runOne(line, {
      cwd: dir, env: vars, timeoutMs,
      onSpawn: kill => { control.kill = kill; }
    }), () => control.isCancelled?.(), privateLibTarget(context.sessionId, target, activeLane));
  let result;
  try {
    result = incremental
      ? await withCargoSeat({ cwd, worker: options.sharedWorker, target: activeLane || target, integration: context.integration },
        async (path, stable) => {
          if (control.isCancelled?.()) return { command, cancelled: true, exit_code: null };
          const value = await execute(path);
          if (stable) value.cargo_stable_path = true;
          return value;
        })
      : await execute(cwd);
  } catch (error) {
    if (!incremental) throw error;
    const why = "cargo_seat: " + String(error.message).slice(0, 1000);
    return { command, error: why, output_tail: why, exit_code: null, passed: false };
  } finally { control.kill = null; }
  if (localRoots) {
    result.cargo_local_roots = localRoots;
    result.cargo_wait_ms = waitMs;
    if (incremental) result.cargo_incremental = true;
  }
  return result;
}

// A short, explicitly targeted JS suite can separate two filters on the
// same Rust executable. Dropping the lease then costs another full relink
// AND a second trip through the shared queue. Never hold through a slow
// suite, an arbitrary shell command or a switch to a different target.
const SHORT_FRONTEND_SUITE = /^npm(?:\.cmd)? --prefix frontend test -- --pool=threads(?: tests\/(?:[\w-]+\/)*[\w.-]+\.test\.[jt]sx?)+$/;
const BRIDGE_MS = 5000;
export function* hostChecks(checks, worker, control, platform = process.platform, acquire = takeCargoTurn, context) {
  // Host-only scheduling for older briefs. Never add permissions to the worker.
  const hostTarget = context?.hostCargoTarget;
  const lookup = check => sharedCargoTarget(check, worker) || (hostTarget
    ? sharedCargoTarget(check, { ...worker, guard_policy: { writableRoots: [hostTarget] } })
    : undefined);
  let current, release;
  try {
    const drop = () => {
      current = undefined;
      const end = release;
      release = undefined;
      end?.();
    };
    for (const [i, check] of checks.entries()) {
      const target = platform === "win32" && worker ? lookup(check) : undefined;
      if (!target && current && release && i + 1 < checks.length &&
          SHORT_FRONTEND_SUITE.test(typeof check === "string" ? check : check.command) &&
          lookup(checks[i + 1]) === current) {
        const timer = setTimeout(drop, BRIDGE_MS);
        timer.unref();
        try { yield { check }; } finally { clearTimeout(timer); }
        continue;
      }
      if (target !== current) {
        drop();
        current = target;
        if (target) {
          let cancelled = false;
          control.kill = () => { cancelled = true; };
          const wait = Promise.resolve(acquire(target, () => cancelled || control.isCancelled?.(), undefined, context)).then(end => {
            release = end;
            control.kill = null;
            return cancelled;
          });
          yield { check, wait, target };
          continue;
        }
      }
      yield { check, target };
    }
  } finally {
    release?.();
  }
}

// Runs every command in order and returns the verdict. `control.kill` is
// filled in so a cancel can stop the command that is running; `control.isCancelled`
// is consulted between commands.
export async function runAcceptance(commands, options = {}) {
  if (npmReplicaNeeded(normalizeAcceptance(commands) ?? [], options)) {
    return withReplica(options, () => runHostCommands(commands, options));
  }
  return runHostCommands(commands, options);
}

function runHostCommands(commands, options) {
  if (process.platform === "win32" && options.batchTask && options.sharedWorker && !options.integration) {
    return import("./cargo-batch.js").then(({ runCargoBatch }) => runCargoBatch(commands, options, runCommands));
  }
  return runCommands(commands, options);
}

async function runCommands(commands, options, lease) {
  if (options.uiParallel ?? ((options.env ?? process.env).SUPERVISOR_UI_CHECKS === "parallel")) {
    const groups = uiGroups(commands);
    if (groups) return runUiGroups(commands, groups, options, runAcceptance);
  }
  const { cwd, env = process.env, timeoutMs = DEFAULT_ACCEPTANCE_TIMEOUT_MS, run = null, taskId = null, baseCommit = null, control = {} } = options;
  const startedAt = new Date().toISOString();
  if (!cwd || !existsSync(cwd)) {
    return { status: "failed", passed: false, run, started_at: startedAt, finished_at: new Date().toISOString(), error: "cwd_missing", cwd, checks: [] };
  }
  const checks = [];
  let passed = true;
  const checkEnv = {
    ...env,
    NO_COLOR: "1",
    CI: env.CI ?? "1",
    AGENT_SUPERVISOR_TASK_ID: taskId ?? "",
    AGENT_SUPERVISOR_BASE_COMMIT: baseCommit ?? "",
    AGENT_SUPERVISOR_RUN: run == null ? "" : String(run)
  };
  // Preserve synchronous installation of control.kill on the normal path.
  const context = { taskId, run, integration: options.integration === true, sessionId: options.sharedWorker?.session_id };
  if (process.env.SUPERVISOR_HOST_CARGO_TARGET) context.hostCargoTarget = process.env.SUPERVISOR_HOST_CARGO_TARGET;
  const refreshed = lease?.refreshed ?? new Map();
  let granted = false, lane, admission;
  const list = normalizeAcceptance(commands) ?? [];
  const acquire = (target, cancelled, dir, details) => {
    if (!granted && lease && lease.target === target) {
      granted = true;
      admission = lease.release;
      lane = lease.lane ?? lease.release.lane;
      return lease.release;
    }
    const lanes = buildLanes(list, options.sharedWorker, target, env);
    return takeCargoTurn(target, cancelled, dir, { ...details, lanes }).then(release => {
      admission = release;
      lane = release.lane;
      return release;
    });
  };
  for (const { check, wait, target } of hostChecks(list, options.sharedWorker, control,
    process.platform, acquire, context)) {
    const command = typeof check === "string" ? check : check.command;
    const queuedAt = wait ? Date.now() : undefined;
    if ((wait && await wait) || control.isCancelled?.()) {
      return { status: "cancelled", passed: null, run, started_at: startedAt, finished_at: new Date().toISOString(), checks };
    }
    const waitMs = wait ? Date.now() - queuedAt + (checks.length ? 0 : lease?.wait ?? 0) : 0;
    if (wait && !(granted && lease?.refreshed && !checks.length)) refreshed.clear();
    const checkId = randomUUID();
    const result = await executeCheck({ command, target, cwd, options, control, checkEnv, context,
      refreshed, lane, timeoutMs, waitMs, checkId });
    if (wait && admission?.fallback) result.cargo_scheduler_fallback = admission.fallback;
    if (wait && admission?.busyRetries) result.cargo_busy_retries = admission.busyRetries;
    result.empty_test_run = result.cargo_tests_passed === 0 ||
      (isTestCommand(command) && EMPTY_TEST_OUTPUT.test(result.output_tail ?? ""));
    result.passed = result.exit_code === 0 && !result.timed_out && !result.cancelled && !result.empty_test_run;
    if (typeof check !== "string" && result.passed) Object.assign(result, await readCheckEvidence(check, cwd, checkId, baseCommit));
    checks.push(result);
    if (result.cancelled) {
      return { status: "cancelled", passed: null, run, started_at: startedAt, finished_at: new Date().toISOString(), checks };
    }
    if (!result.passed) {
      passed = false;
      break;
    }
  }
  return { status: passed ? "passed" : "failed", passed, run, started_at: startedAt, finished_at: new Date().toISOString(), checks };
}

// The one-word view for a status row: what the last run concluded.
export function acceptanceVerdict(task) {
  const results = task?.acceptance_results;
  if (!results) return null;
  return results.status ?? null;
}
