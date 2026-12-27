// A group result advances a worker to review only. It is NEVER proof that a
// single branch or a different combination can be published. Each exact
// integration candidate still runs the full contract on its actual parent.
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { sharedCargoTarget } from "../domain/prompt.js";
import { normalizeAcceptance } from "../domain/acceptance-spec.js";
import { takeCargoTurn } from "../infra/cargo-turn.js";
import { incrementalHostTest } from "../infra/cargo-freshness.js";
import { runGitAsync } from "../infra/git.js";
import { acceptanceTree, commandDigest } from "./acceptance-tree.js";
import { batchPatch, batchSources, disjointPatches, withBatchTree } from "./cargo-batch-tree.js";

const sha = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const gitId = v => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v);
// No shell syntax, structured checks, build scripts, manifests, setup,
// alternative profiles or arbitrary flags in a shared preflight.
import { buildLanes, libraryTest } from "../infra/cargo-lanes.js";
function compileEnv(env) {
  return sha(Object.keys(env).filter(k => /^(?:CARGO|RUST|PATH$|TEMP$|TMP$|LIB$|INCLUDE$|CC$|CXX$|CI$)/i.test(k))
    .sort().map(k => [k, env[k]]));
}

export function batchPlan(task, tree, pid, env = process.env) {
  if (!task?.id || !gitId(tree) || !gitId(task.base_commit) || !task.project_root || !task.worktree_path ||
      !task.owned_paths?.length || task.workspace_metadata?.setup || task.attention_reason ||
      task.cancel_requested_at || task.landed_at || !Number.isSafeInteger(task.run_count) || !Number.isSafeInteger(pid)) return;
  const commands = normalizeAcceptance(task.acceptance);
  if (!commands) return;
  const start = commands.findIndex(c => sharedCargoTarget(c, task));
  if (start < 0 || typeof commands[start] !== "string") return;
  // Keep read-only metadata checks on their individual checkouts, in the
  // original order. Never move a build ahead of a setup or shell script.
  const before = commands.slice(0, start);
  if (before.some(c => typeof c !== "string" ||
      !(c === "git diff --check" || /^cargo(?:\.exe)? tree --locked --offline(?: [\w@.:=,+/-]+)*$/.test(c)))) return;
  const head = libraryTest.exec(commands[start])?.[1];
  const target = head && sharedCargoTarget(commands[start], task);
  if (!target) return;
  const prefix = [];
  for (const command of commands.slice(start)) {
    if (typeof command !== "string" || libraryTest.exec(command)?.[1] !== head) break;
    prefix.push(command);
  }
  const cohort = sha(["cargo-preflight-v1", task.session_id, task.session_policy_revision ?? null,
    task.project_root, dirname(task.worktree_path), target, head, compileEnv(env)]);
  const offer = { cohort, pid, tree, base: task.base_commit, digest: commandDigest(task),
    paths: sha([task.worktree_path, task.owned_paths]) };
  return { target, before, prefix, tail: commands.slice(start + prefix.length), offer, task_id: task.id, attempt: task.run_count };
}

function matches(plan, row, env) {
  if (!row || row.id !== plan.task_id || row.run_count !== plan.attempt || row.status !== "completed" ||
      row.exit_code !== null || row.acceptance_results?.status !== "running" ||
      row.acceptance_results.run !== plan.attempt || row.acceptance_results.supervisor_pid !== plan.offer.pid) return;
  const fresh = batchPlan(row, plan.offer.tree, plan.offer.pid, env);
  return fresh && sha(fresh.offer) === sha(plan.offer) && fresh;
}

function proofOf(plan) {
  const { task_id: id, attempt: run, offer: { tree, digest, base } } = plan;
  return { id, run, tree, digest, base };
}

function checksPass(plan, checks) {
  return checks?.length === plan.prefix.length && plan.prefix.every((command, i) => {
    const c = checks[i];
    return c?.command === command && c.passed === true && c.exit_code === 0 && !c.timed_out && !c.cancelled &&
      !c.empty_test_run && c.cargo_local_roots > 0 && c.cargo_tests_passed > 0;
  });
}

export function validBatchResult(plan, receipt) {
  const proof = receipt?.cargo_batch;
  return proof?.cohort === plan.offer.cohort && gitId(proof.parent) && gitId(proof.tree) &&
    Array.isArray(proof.members) && proof.members.length >= 2 &&
    new Set(proof.members.map(m => m.id)).size === proof.members.length &&
    proof.members.some(member => sha(member) === sha(proofOf(plan))) && checksPass(plan, receipt.checks);
}

// A bad aggregate is not a finding against any of its members. Only split
// actual build/test failures. Lost leases or infrastructure errors fall back
// immediately. Singletons keep the original slot and run on their own tree.
export async function bisectBatch(group, tryGroup, solo, stopped) {
  if (stopped()) return;
  if (group.length < 2) return solo(group);
  const result = await tryGroup(group);
  const failures = new Set(Array.isArray(result?.failing) ? result.failing : []);
  const isolated = group.filter(m => failures.has(m));
  if (isolated.length > 0 && isolated.length < group.length && isolated.length === failures.size) {
    // A filter with an actual libtest failure is a *hint*, not proof.
    // Rebuild the reduced set once. Suspects keep their own slots and
    // can only fail on their own checkout. No cross-task blame.
    await solo(isolated);
    return bisectBatch(group.filter(m => !failures.has(m)), tryGroup, solo, stopped);
  }
  if (result !== "failed" && !result?.failing?.length) return;
  const mid = Math.ceil(group.length / 2);
  await bisectBatch(group.slice(0, mid), tryGroup, solo, stopped);
  await bisectBatch(group.slice(mid), tryGroup, solo, stopped);
}

async function lead(plan, batch, load, options, execute) {
  const { control, env = process.env } = options;
  const stopped = () => control.isCancelled?.() || !batch.active();
  const parent = await runGitAsync(options.batchTask.project_root, ["rev-parse", "HEAD"]);
  const candidates = [];
  const seen = new Set();
  for (const peer of [plan, ...batch.others]) {
    if (stopped()) return;
    if (seen.has(peer.task_id) || peer.offer.cohort !== plan.offer.cohort || !batch.active(peer.token)) continue;
    try {
      const task = await load(peer.task_id);
      const current = matches(peer, task, env);
      const files = current && await batchPatch(task, current.offer.tree, parent);
      if (files) {
        candidates.push({ ...current, task, files, token: peer.token });
        seen.add(peer.task_id);
      }
    } catch (error) { options.onBatchSkip?.("peer", error); }
    if (!seen.has(plan.task_id)) { options.onBatchSkip?.("leader", peer.task_id); return; }
  }
  const group = disjointPatches(candidates);
  if (group.length < 2) { options.onBatchSkip?.("members", group.length); return; }
  let own;
  const live = async members => {
    for (const member of members) {
      if (stopped() || !batch.active(member.token) || !matches(member, await load(member.task_id), env)) return false;
    }
    return true;
  };
  const attempt = async members => {
    if (!await live(members)) return;
    const started = batch.begin(members.map(m => m.token));
    if (!started) return;
    const result = await withBatchTree(parent, members, async ({ cwd, tree }) => {
      const shared = new Map();
      const proof = { cohort: plan.offer.cohort, parent, tree, members: members.map(proofOf),
        started_at: new Date(started).toISOString() };
      const receipts = [], failing = [];
      for (const m of members) {
        if (stopped() || !batch.active(m.token)) return;
        const verdict = await execute(m.prefix, {
          cwd, env, sharedWorker: m.task, integration: true, control, uiParallel: false,
          taskId: m.task_id, run: m.attempt, baseCommit: m.task.base_commit,
          timeoutMs: m.task.acceptance_timeout_ms ?? undefined
        }, { target: plan.target, release: () => {}, refreshed: shared, lane: batch.lane });
        if (verdict.status === "cancelled" || stopped()) return;
        if (!checksPass(m, verdict.checks)) {
          const last = verdict.checks.at(-1);
          if (last && !last.timed_out && !last.error &&
              (last.cargo_tests_passed === 0 || /(?:^|\n)test result: FAILED\./.test(last.output_tail ?? ""))) {
            failing.push(m);
            continue;
          }
          return "failed"; // no usable binary: bisect the source set
        }
        receipts.push([m.token, { checks: verdict.checks, cargo_batch: proof }]);
      }
      return failing.length ? { failing } : receipts;
    }).finally(() => batch.end());
    if (!result || result === "failed" || result.failing) return result;
    if (!await live(members) || members.some(m => acceptanceTree(m.task) !== m.offer.tree)) return;
    if (!batch.deliver(result.filter(([id]) => id))) return;
    own ??= result.find(([id]) => !id)?.[1];
    return "passed";
  };
  await bisectBatch(group, attempt, members => batch.exclude(members.map(m => m.token).filter(Boolean)), stopped);
  return own;
}

const readTask = async id => (await import("../infra/store/tasks.js")).getTask(id, { hydrateGoal: false });

export async function runCargoBatch(commands, options, execute, load = readTask) {
  const { batchTask: task, batchTree, control, env = process.env } = options;
  const plan = batchPlan(task, batchTree, process.pid, env);
  if (!plan || task.id !== options.taskId || task.run_count !== options.run || task.worktree_path !== options.cwd ||
      sha(commands) !== sha(task.acceptance) || options.integration || !control ||
      !await incrementalHostTest({ target: plan.target, sessionId: task.session_id, command: plan.prefix[0], env })) {
    return execute(commands, options);
  }
  // Admission has no authority over a verdict. A missing object, stale
  // tree or ineligible diff just runs on the original individual checkout.
  if (!await batchSources(task, batchTree).catch(() => undefined)) return execute(commands, options);
  let early;
  if (plan.before.length) {
    early = await execute(plan.before, options);
    if (!early.passed) return early;
  }
  const remaining = [...plan.prefix, ...plan.tail];
  const result = await runOffered(remaining, plan, options, execute, load);
  if (!early) return result;
  return { ...result, started_at: early.started_at, checks: [...early.checks, ...result.checks] };
}

async function runOffered(commands, plan, options, execute, load) {
  const { batchTask: task, batchTree, control, env = process.env } = options;
  const since = Date.now();
  let cancelled = false;
  const stop = () => cancelled || control.isCancelled?.();
  control.kill = () => { cancelled = true; };
  const release = await takeCargoTurn(plan.target, stop, undefined,
    { taskId: task.id, run: task.run_count, sessionId: task.session_id, offer: plan.offer,
      lanes: buildLanes(commands, task, plan.target, env) });
  control.kill = null;
  const wait = Date.now() - since;
  const started_at = new Date(since).toISOString();
  let receipt = release.receipt, valid = false;
  try {
    if (!stop() && release.batch?.others.length) receipt = await lead(plan, release.batch, load, options, execute);
    valid = !stop() && validBatchResult(plan, receipt) &&
      matches(plan, await load(task.id), env) && acceptanceTree(task) === batchTree;
  } catch (error) { options.onBatchSkip?.("fallback", error); }
  if (stop()) {
    release();
    return { status: "cancelled", passed: null, run: options.run, started_at, finished_at: new Date().toISOString(), checks: [] };
  }
  if (!valid) {
    // Do not enqueue a second time when we already own the build lane.
    options.onBatchSkip?.("unauthorized", [plan.task_id, !!receipt, release.batch?.others.length]);
    if (release.receipt) return execute(commands, options);
    try { return await execute(commands, options, { target: plan.target, release, wait }); }
    finally { release(); }
  }
  release();
  const tail = await execute(plan.tail, options);
  // A follower waited for the receipt, not for a second compilation.
  // Record only queue time, excluding execution of this group.
  const started = Date.parse(receipt.cargo_batch.started_at);
  receipt.checks[0].cargo_wait_ms = Number.isFinite(started) ? Math.max(0, started - since) : wait;
  return { ...tail, started_at, cargo_batch: receipt.cargo_batch, checks: [...receipt.checks, ...tail.checks] };
}
