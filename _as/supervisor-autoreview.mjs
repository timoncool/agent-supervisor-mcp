import { prepareBrief } from "./brief-tools.mjs";
import { standaloneCodexEnv } from "./standalone-codex-env.mjs";
import { createLifecycle } from "./queue-lifecycle.mjs";
import { openRefill } from "./queue-refill.mjs";
import { deferredAuto, documentary } from "./deferred-auto.mjs";
import { probeStarter } from "./deferred-reprobe.mjs";
import { admissionError, promoteBatch, promoteRequest, recheckAdmission, requireRolling, validReceiptId } from "./deferred-admission.mjs";
import { inDetachedAcceptance, leadHold, modelSlots } from "./queue-slots.mjs";
import { capacityVersion, readCapacity, routePool, waitForCapacity } from "./queue-capacity.mjs";
import { digest, permission, workerId } from "./queue-wake.mjs";
import { reworkFlow } from "../src/app/queue-rework-flow.js";
import { investigateTurn, runCodexReview } from "./structured-review.mjs";
import { acceptanceBlocker, briefBlocker } from "./acceptance-routing.mjs";
import { repeatGuard, reviewTreeGuard, routeBrief, reviewRoute, policy } from "./routing.mjs";
import { exclusiveQueue, proofReason, reconcile, saveQueue as persistQueue, queueSummary, QueueFaults, queueStep } from "./queue-state.mjs";
import { dependencyIds, queueConflict, selectReadyQueueTasks, verifiedChecks } from "../src/app/studio-wave.js";
import { waitForReworkBase, sharedFormatFailure, verifyRefresh } from "../src/app/rework-base.js";
export { queueConflict, selectReadyQueueTasks, verifiedChecks } from "../src/app/studio-wave.js";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setImmediate as yieldToEvents, setTimeout as sleep } from "node:timers/promises";
import { MAX_LANDING_REBASES, readLandingWorker, waitForTerminalRebase } from "./landing-rebase.mjs";

const ROOT = resolve(process.env.SUPERVISOR_HOME || fileURLToPath(new URL(".",import.meta.url)));
const CODEX_JS = process.env.SUPERVISOR_CODEX_JS || join(process.env.APPDATA ?? join(process.env.HOME??".",".local"),"npm/node_modules/@openai/codex/bin/codex.js");
const DEFAULT_CODEX_HOME = `${ROOT}/codex-home`;
const SUPERVISOR_CLI = `${ROOT}/supervisor-cli.mjs`;
const DEFAULT_OUT_DIR = `${ROOT}/waves/autoreview`;
const DB_PATH = `${ROOT}/data/supervisor.sqlite`;
const DEVIN_BIN = process.env.DEVIN_BIN || (process.platform==="win32" ? join(process.env.LOCALAPPDATA ?? ".", "Programs/Devin/resources/app/extensions/windsurf/devin/bin/devin.exe") : "devin");

const settledStatuses = new Set(["completed", "failed", "cancelled", "lost", "timed_out"]);
const terminalAcceptance = ["passed", "failed", "cancelled", "interrupted"];
const repoLocks = new Map();
const independentModules=Object.freeze({
  "_as/supervisor-autoreview.mjs":digest(readFileSync(new URL(import.meta.url))),
  "agent-supervisor-mcp/src/app/queue-rework-flow.js":digest(readFileSync(
    new URL("../src/app/queue-rework-flow.js",import.meta.url)))
});

async function withRepoLock(repo, fn) {
  const key = repo || "<unknown>";
  const previous = repoLocks.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolvePromise) => { release = resolvePromise; });
  const tail = previous.then(() => current);
  repoLocks.set(key, tail);
  await previous.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
  }
}

export function reviewArgs(model, codexHome, base, reasoningEffort) {
  if (typeof model !== "string" || !model) throw new Error("model must be a non-empty string");
  if (typeof base !== "string" || !base) throw new Error("base must be a non-empty string");
  // Custom providers retain their native review command (not all support schemas).
  const args = model.includes("/") ? ["review", "--base", base] : [];
  if (model.includes("/")) {
    const slash = model.indexOf("/");
    const provider = model.slice(0, slash);
    const modelName = model.slice(slash + 1);
    const catalogPath = join(codexHome, "catalogs", `${provider}.json`);
    if (!existsSync(catalogPath)) {
      throw new Error(`Missing model catalog for provider "${provider}": ${catalogPath}`);
    }
    args.push(
      "-c", `model_provider="${provider}"`,
      "-c", `model_catalog_json="${catalogPath.replace(/\\/g, "/")}"`,
      "-c", `model="${modelName}"`,
    );
  } else {
    args.push("-c", `model="${model}"`);
  }
  if (reasoningEffort) args.push("-c", `model_reasoning_effort="${reasoningEffort}"`);
  args.push("-c", 'sandbox_mode="read-only"');
  return args;
}

import { parseReviewFindings } from '../src/app/review-output.js';
export { parseReviewFindings };

function cargoTargetFor() {
  return process.env.SUPERVISOR_CARGO_TARGET || null;
}

function cli(tool, args, extraEnv = {}) {
  const result = spawnSync(process.execPath, [SUPERVISOR_CLI, tool, "--args", JSON.stringify(args || {})], {
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 64 << 20,
    env: {
      ...process.env,
      AGENT_SUPERVISOR_RUNNER_DEVIN: join(ROOT, "devin-runner.mjs"),
      AGENT_SUPERVISOR_RUNNER_QWEN: join(ROOT, "qwen-runner.mjs"),
      ...extraEnv,
    },
  });
  if (result.error || !result.stdout?.trim()) {
    return {error:"cli_no_result",message:result.error?.message ?? `exit=${result.status} signal=${result.signal}`};
  }
  try { return JSON.parse(result.stdout); }
  catch { return { error: "unparsable", message: (result.stdout || result.stderr || "").slice(0, 500) }; }
}

function git(cwd, args) {
  return spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true });
}

function authorFor(repo) {
  const name = git(repo, ["config", "user.name"]).stdout.trim() || "Devin";
  const email = git(repo, ["config", "user.email"]).stdout.trim() || "devin@local";
  return { name, email };
}

function commitTree(worktree, briefCwd, base, message, round, ownedPaths) {
  if (!existsSync(worktree)) throw Error("missing_review_worktree");
  const stage = git(worktree, ["add", "-A", ...(ownedPaths?.length ? ["--", ...ownedPaths] : [])]);
  if (stage.status !== 0) throw Error("review_stage_failed:" + stage.stderr.slice(-400));
  if (git(worktree, ["diff", "--cached", "--quiet"]).status === 0) return;
  const author = authorFor(briefCwd);
  const ahead = base ? Number(git(worktree, ["rev-list", "--count", `${base}..HEAD`]).stdout.trim()) || 0 : 0;
  const amend = round >= 2 && ahead >= 1;
  const commit = git(worktree, [
    "-c", `user.name=${author.name}`,
    "-c", `user.email=${author.email}`,
    "commit", ...(amend ? ["--amend"] : []), "-q", "-m", message,
  ]);
  if (commit.status !== 0) throw Error("review_commit_failed:" + commit.stderr.slice(-400));
}

function runAsync(cmd, args, options = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(cmd, args, { windowsHide: true, ...options });
    let out = "";
    let timedOut = false;
    if (child.stdout) child.stdout.on("data", (chunk) => { out += chunk; });
    if (child.stderr) child.stderr.on("data", (chunk) => { out += chunk; });
    let timer = null;
    if (options.timeoutMs) {
      timer = setTimeout(() => {
        timedOut = true;
        try { spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }); } catch {}
      }, options.timeoutMs);
    }
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolvePromise({ code, out, timedOut });
    });
    child.on("error", (error) => {
      if (timer) clearTimeout(timer);
      resolvePromise({ code: -1, out: out + "\n" + error.message, timedOut });
    });
    if (options.input !== undefined && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(options.input);
    }
  });
}

async function waitForAcceptance(workerId, pollMs, minRunCount = 0, onPhase = null, activeLabel = "coding", slot = null) {
  let misses = 0, pendingSince = 0;
  let reconcileAt = Date.now() + 30000;
  for (;;) {
    // A read-only snapshot is sufficient to wait, never to approve. Reconcile
    // periodically even while a detached process is still marked running.
    if (Date.now() < reconcileAt) {
      let snapshot;
      try { snapshot = readLandingWorker(DB_PATH, workerId); } catch {}
      if (snapshot && snapshot.run_count === minRunCount) {
        const accepting = snapshot.acceptance?.run === minRunCount &&
          ["pending", "running"].includes(snapshot.acceptance.status);
        if (accepting || ["running", "queued", "starting"].includes(snapshot.status)) {
          onPhase?.(accepting ? "acceptance" : activeLabel);
          if (accepting) slot?.park(snapshot, minRunCount);
          await sleep(Math.min(pollMs, accepting ? 700 : 1500));
          continue;
        }
      }
    }
    reconcileAt = Date.now() + 30000;
    const worker = cli("get_worker", { task_id: workerId, include: ["result"] });
    if (!worker.status && ++misses >= 3) throw Error("worker_status_unavailable:" + workerId);
    if (worker.status) {
      misses = 0;
      if (worker.run_count == null) {
        try { worker.run_count = readLandingWorker(DB_PATH, workerId)?.run_count ?? 0; } catch { worker.run_count = 0; }
      }
      if (minRunCount && worker.run_count > minRunCount) throw Error("worker_run_changed:" + workerId);
      const status = worker.status;
      const acceptance = worker.acceptance;
      if ((worker.run_count ?? 0) >= minRunCount && settledStatuses.has(status)) {
        const acceptancePending = acceptance?.configured !== false &&
          !terminalAcceptance.includes(acceptance?.status) && status === "completed";
        if (acceptancePending && !acceptance?.status) {
          pendingSince ||= Date.now();
          if (Date.now()-pendingSince > 60000) throw Error("missing_acceptance:" + workerId);
        }
        if (acceptance?.status === "running" || acceptancePending) {
          onPhase?.("acceptance");
          slot?.park(worker, minRunCount);
        }
        if (acceptance?.status !== "running" && !acceptancePending) return worker;
      } else {
        onPhase?.(activeLabel);
      }
    }
    await sleep(pollMs);
  }
}

function acceptanceTail(worker) {
  return (worker?.acceptance?.checks || [])
    .map((check) => `${check.command} -> ${check.exit_code}\n${check.output_tail || ""}`)
    .join("\n")
    .slice(-5000);
}

function reviewDiff(worktree, base) {
  const result=spawnSync("git",["-C",worktree,"diff","--no-ext-diff","--no-textconv",base+"..HEAD","--"],
    {encoding:"utf8",windowsHide:true,maxBuffer:64<<20});
  if(result.status!==0 || !result.stdout?.trim())throw Error("review_diff_unavailable");
  return result.stdout;
}

async function runSeppiaReview(prompt, timeoutMs = 90_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, 120_000));
  try {
    const res = await fetch(process.env.SUPERVISOR_REVIEW_URL || "http://127.0.0.1:8181/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "qwen4-35b-a3b",
        temperature: 0.1,
        max_tokens: 2048,
        messages: [{ role: "user", content: prompt }],
      }),
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) return { code: 1, out: `seppia HTTP ${res.status}: ${text.slice(0, 1000)}`, timedOut: false };
    const data = JSON.parse(text);
    const content = data?.choices?.[0]?.message?.content ?? "";
    return { code: content.trim() ? 0 : 1, out: content.trim(), timedOut: false };
  } catch (error) {
    return { code: 1, out: `seppia review error: ${error.message}`, timedOut: error.name === "AbortError" };
  } finally {
    clearTimeout(timer);
  }
}

function devinReviewPrompt(brief, base, diff) {
  return `You are a read-only code reviewer. Do NOT call any tools (do not read files, do not run commands, do not search, do not spawn subagents). Respond in a single text message based ONLY on the diff below.\n\nReview this diff against the worker task. Report only real defects, regressions, missing required behavior or missing test coverage within the task scope. Print every finding as one block starting with exactly:\n- [P0|P1|P2|P3] path:line - description\nUse P0 for critical data loss/security, P1 for incorrect required behavior, P2 for a real but smaller defect, P3 for a minor concern. If there are no problems, print exactly CLEAN.\n\nTask title: ${brief.title}\n\nWorker task:\n${brief.task}\n\nDiff relative to ${base}:\n${diff || "(empty diff)"}\n`;
}

async function landWorker(workerId, brief, reviewFile, findings) {
  const read = (id) => readLandingWorker(DB_PATH, id);
  let landed = null;
  for (let rebase = 0; rebase <= MAX_LANDING_REBASES; rebase++) {
    landed = cli("land_worker", { task_id: workerId, commit_message: brief.title });
    if (!landed.error) break;
    if (landed.error !== "acceptance_stale" || rebase === MAX_LANDING_REBASES) {
      return { ok: false, error: `land_failed: ${landed.error} ${landed.reason ?? landed.message ?? ""}`.trim(), workerId, reviewFile };
    }
    const before = read(workerId);
    if (!before || before.landed_at || before.landed_head || before.push_verified_at) {
      return { ok: false, error: `land_failed: ${before ? "delivery_already_recorded" : "worker_not_found"}`, workerId, reviewFile };
    }
    const resumed = cli("resume_worker", {
      task_id: workerId,
      rebase_onto: "HEAD",
      prompt: "Your change was accepted. The base moved; rebase only re-runs acceptance. Make no further edits; report complete.",
    });
    if (resumed.error) {
      return { ok: false, error: `land_failed: resume_failed: ${resumed.error} ${resumed.message ?? ""}`.trim(), workerId, reviewFile };
    }
    const receipt = { id: resumed.id, run: resumed.run_count, base: resumed.base_commit };
    if (receipt.id !== workerId || receipt.run !== before.run_count + 1 || !receipt.base) {
      return { ok: false, error: "land_failed: resume_identity_unverified", workerId, reviewFile };
    }
    const verdict = await waitForTerminalRebase(read, receipt);
    if (verdict !== "passed") {
      return { ok: false, error: `land_failed: ${verdict} after rebase`, workerId, reviewFile };
    }
  }
  if (!landed || landed.error) {
    return { ok: false, error: `land_failed: ${landed?.error ?? "landing_rebase_limit"} ${landed?.reason ?? landed?.message ?? ""}`.trim(), workerId, reviewFile };
  }
  const suffix = findings?.length ? `; P2/P3 kept for branch review: ${reviewFile}` : `: acceptance passed, review clean (${reviewFile})`;
  cli("note_worker", {
    task_id: workerId,
    kind: "review_ok",
    text: `Landed by supervisor-autoreview${suffix}`,
  });
  const wt = read(workerId)?.worktree_path || join(ROOT, "worktrees", workerId);
  if (wt && existsSync(wt)) {
    git(brief.cwd, ["worktree", "remove", wt]);
  }
  return { ok: true, landed };
}

// A sibling can land while the repair waits for a provider seat. Never
// replay an ambiguous launch or charge a non-launch as a failed test run.
export function retryUnstartedAcceptance(reply, attempts, seen, proposedHead) {
  if (attempts >= 3 || reply?.error !== "pixoo_recheck_base" || reply.notStarted !== true) return false;
  if (proposedHead) seen.delete(proposedHead);
  return true;
}

// Review routing belongs to the queue, not the strict create_worker schema.
// Preserve the signed input for review, recovery and preflight attestation.
export function workerPayload(brief) {
  const { review_runner, review_model, review_profile, review_effort, ...payload } = brief;
  return payload;
}

// Both the compatibility command and the autonomous owner use the same
// reader. The autonomous path never silently switches review providers.
export function diagnoseSnapshot(brief,{worktree,base,reason,returns,run,lastReport,history}) {
  const role=policy.roles.critical;
  return investigateTurn({cli:CODEX_JS,cwd:worktree,home:DEFAULT_CODEX_HOME,
    flags:reviewArgs(role.model,DEFAULT_CODEX_HOME,base,role.effort),
    details:{task:brief.task,title:brief.title,owned_paths:brief.owned_paths,
      acceptance:brief.acceptance?.commands,base,run,returns,reason:String(reason).slice(-6800),
      last_report:String(lastReport??"").slice(-4800),previous_failures:history}});
}

export async function reviewSnapshot(brief,options) {
  const {base,workerId,worktree,round,codexHome=DEFAULT_CODEX_HOME,outDir=DEFAULT_OUT_DIR,
    reviewTimeoutMs=12*60*1000,reportPhase=()=>{}}=options;
  const {effort:reviewEffort,runner:reviewRunner,model:reviewModel}=reviewRoute(brief,options);
  if (!["devin","seppia","codex"].includes(reviewRunner)) throw Error("unknown_review_provider");
  mkdirSync(outDir,{recursive:true});
  let review,reviewFile;
  const changes=()=>options.snapshotDiff??reviewDiff(worktree,base);
  if (reviewRunner === "seppia") {
    review = await runSeppiaReview(devinReviewPrompt(brief, base, changes()), reviewTimeoutMs);
  } else if (reviewRunner === "devin") {
    const promptText = devinReviewPrompt(brief, base, changes());
    const promptFile = join(outDir, `review-prompt-${workerId}-r${round}.txt`);
    writeFileSync(promptFile, promptText);
    review = await runAsync(
      DEVIN_BIN,
      [
        "-p",
        "--config", join(ROOT, "devin-worker-config.json"),
        "--respect-workspace-trust", "false",
        "--permission-mode", "normal",
        "--model", reviewModel || "swe-2-flash-high",
        "--verbosity", "1",
        "--prompt-file", promptFile,
      ],
      {
        cwd: worktree,
        env: { ...process.env },
        timeoutMs: Math.min(reviewTimeoutMs, 300_000),
      },
    );
    if (review.code !== 0 && options.legacyFallback) {
      const backup = await runSeppiaReview(promptText, 120_000);
      if (backup.code === 0) {
        reportPhase("reviewing (fallback)", {review_model:"qwen4-35b-a3b",review_runner:"seppia"});
        review = backup;
      }
    }
  } else if (!reviewModel.includes("/")) {
    review = await runCodexReview({
      cli:CODEX_JS, cwd:worktree, home:codexHome, base, timeoutMs:reviewTimeoutMs,
      flags:reviewArgs(reviewModel, codexHome, base, reviewEffort),
      goal:brief.goal?.objective || brief.goal || brief.title,
      task:brief.task, ownedPaths:brief.owned_paths,diff:options.snapshotDiff,snapshotTree:options.snapshotTree,
      lastReport:options.lastReport,history:options.history
    });
  } else {
    review = await runAsync(
      process.execPath,
      [CODEX_JS, ...reviewArgs(reviewModel, codexHome, base, reviewEffort)],
      { cwd: worktree, env: standaloneCodexEnv({ ...process.env, CODEX_HOME: codexHome }, CODEX_JS), timeoutMs: reviewTimeoutMs },
    );
  }
  reviewFile = join(outDir, `review-${workerId}-r${round}.txt`);
  writeFileSync(reviewFile, review.out);
  if (review.code !== 0 || review.timedOut) {
    return { ok: false, error: review.error || `review_provider_failed (exit ${review.code})`, workerId, reviewFile, round };
  }
  let findings;
  try { findings = parseReviewFindings(review.out); }
  catch (err) { return {ok:false,error:err.message,workerId,reviewFile,round}; }
  return {ok:true,findings,reviewFile,model:reviewModel,runner:reviewRunner,sha256:digest(review.out)};
}

export async function runTask(briefPath, options = {}) {
  const {
    rounds = 3,
    land = true,
    codexHome = DEFAULT_CODEX_HOME,
    outDir = DEFAULT_OUT_DIR,
    pollMs = 5000,
    reviewTimeoutMs = 12 * 60 * 1000,
  } = options;

  let brief;
  try { brief = options.waveBrief ?? options.snapshotBrief ?? JSON.parse(readFileSync(briefPath, "utf8")); }
  catch (error) { return { ok: false, error: `brief_read_failed: ${error.message}` }; }
  brief = routeBrief(brief);
  if (!brief.cwd || !brief.model || !brief.title) {
    return { ok: false, error: "brief_missing_required_fields (cwd, model, title)" };
  }
  const {effort: reviewEffort, runner: reviewRunner, model: reviewModel} = reviewRoute(brief, options);
  if (!Number.isInteger(rounds) || rounds<1 || rounds>3) return {ok:false,error:"invalid_review_rounds"};
  if (reviewRunner === "devin") {
    if (!existsSync(DEVIN_BIN)) return { ok: false, error: `devin CLI not found: ${DEVIN_BIN}` };
  } else {
    try { reviewArgs(reviewModel, codexHome, "HEAD", reviewEffort); }
    catch (error) { return { ok: false, error: error.message }; }
  }

  const workerBrief = workerPayload(brief);
  const cargoTarget = cargoTargetFor(brief.cwd);
  const cargoEnv = cargoTarget ? { CARGO_TARGET_DIR: cargoTarget } : {};
  if (!options.existingWorker && !options.waveBrief) {
    const checkHead = options.snapshotBrief && options.land === false && brief.workspace?.kind === "git_worktree";
    const head = checkHead ? git(brief.cwd, ["rev-parse","HEAD"]) : null;
    if (head && head.status !== 0) return {ok:false,error:"base_lookup_failed"};
    const blocker = briefBlocker(brief, head?.stdout.trim());
    if (blocker) return {ok:false,error:blocker,notStarted:true,blocked:true};
  }
  const created = options.existingWorker
    ? cli("get_worker", {task_id: options.existingWorker, include: ["result"]})
    : cli("create_worker", workerBrief, cargoEnv);
  if (options.existingWorker && (options.land !== false || !options.waveBrief ||
      created.task_id !== options.existingWorker || created.base_commit !== brief.workspace.base_ref ||
      created.title !== brief.title)) throw Error("recovery_identity_mismatch");
  if (options.existingWorker) {
    created.id = created.task_id;
    created.run_count = readLandingWorker(DB_PATH, created.id).run_count;
  }
  if (created.error || !created.id) {
    return { ok: false, error: `create_worker_failed: ${created.error ?? "missing_worker_id"} ${created.message ?? ""}`.trim() };
  }
  const workerId = created.id;
  const reportPhase = (phase, extra) => {
    options.onPhase?.(phase, extra);
  };
  reportPhase("coding", { worker_id: workerId, model:brief.model, reasoning_effort:brief.reasoning_effort, review_model: reviewModel, review_effort:reviewEffort });
  let expectedRun = created.run_count ?? 0;
  let lastFindings = [];
  let reviewFile = null;
  let roundsUsed = 0;
  const refreshes = new Set();
  const repeated = repeatGuard();
  const alreadyReviewed = reviewTreeGuard();

  for (let round = 1; round <= rounds; round++) {
    roundsUsed = round;
    let passed = false;
    let admissionRetries = 0;
    for (let accTry = 0; accTry < 2; accTry++) {
      const worker = await waitForAcceptance(workerId, pollMs, expectedRun, reportPhase, round > 1 ? "rework" : "coding", options.slot);
      if (options.slot) {
        await options.slot.reacquire(() => reportPhase("waiting for model"));
        const held = leadHold(DB_PATH,workerId,worker.run_count);
        if (held) return {ok:false,blocked:true,error:held,workerId,round};
      }
      const acceptance = worker.acceptance;
      // Only Pixoo's continuous queue advances its own base while sibling
      // reviews run. A stale pass is never a successful acceptance.
      const repair = acceptance?.status === "failed" && accTry === 0;
      const move = options.waveBrief && brief.session?.id === "pixoo-studio-20261213" &&
          worker.status === "completed" &&
          ((acceptance?.status === "passed" && acceptance.stale === true) || repair);
      const current = move ? git(brief.cwd, ["rev-parse", "HEAD"]) : null;
      if (move && (current.status !== 0 || !current.stdout.trim()))
        return {ok:false,error:"base_lookup_failed",workerId};
      if (move && current.stdout.trim() !== worker.base_commit) {
        const head = current.stdout.trim();
        const wt = worker.worktree_path;
        if (!wt) return {ok:false,error:"base_refresh_unsafe",workerId};
        try {
          verifyRefresh(refreshes, worker.base_commit, head, (base,tip) =>
            git(brief.cwd, ["merge-base", "--is-ancestor", base, tip]).status === 0);
        } catch (err) { return {ok:false,error:err.message,workerId}; }
        reportPhase("refreshing base");
        commitTree(wt, brief.cwd, worker.base_commit, brief.title, 1, brief.owned_paths);
        const clean = git(wt, ["status","--porcelain"]);
        if(clean.status || clean.stdout.trim()) return {ok:false,error:"base_refresh_dirty",workerId};
        const resumed = cli("resume_worker", {
          task_id:workerId, rebase_onto: head,
          context_files:brief.context.files.map(({path})=>({path})),
          prompt: repair ? "Fix failing checks on the updated base within owned files only. No GUI or hardware.\n" + acceptanceTail(worker)
            : "Base refresh only. Make NO edits, do not run tools or tests. Return immediately. Supervisor automatically runs all acceptance checks on this commit."
        }, {PIXOO_REVIEW_BASE:head});
        if (retryUnstartedAcceptance(resumed, admissionRetries, refreshes, head)) {
          admissionRetries++;
          accTry--;
          continue;
        }
        if(resumed.id !== workerId || resumed.base_commit !== head || resumed.run_count !== worker.run_count+1)
          return {ok:false,error:resumed.message || "base_refresh_unverified",workerId};
        expectedRun=resumed.run_count;
        if (!repair) accTry--;
        continue;
      }
      const blocker = acceptanceBlocker(acceptance);
      if (blocker) return {ok:false,error:blocker,workerId,blocked:true};
      if ((options.waveBrief || brief.owned_paths?.length) && acceptance?.status !== "failed" && !verifiedChecks(worker, brief)) {
        return { ok: false, error: "wave_acceptance_unverified", workerId };
      }
      if (
        acceptance?.status === "passed" ||
        (worker.status === "completed" && acceptance?.configured === false)
      ) {
        passed = true;
        break;
      }
      if (accTry === 1) break;
      if (repair && options.waveBrief && brief.session?.id === "pixoo-studio-20261213") {
        const shared = sharedFormatFailure(brief, worker, git);
        if (shared) return {ok:false,error:"shared_rustfmt_failure: " + shared,workerId};
      }
      const tail = acceptanceTail(worker);
      const state = acceptance?.status ?? worker.status ?? "unknown";
      const resumed = cli("resume_worker", {
        task_id: workerId,
        prompt: `Acceptance failed (${state}). Fix every error within the brief scope and keep all tests green.\n\n${tail}`,
      }, move ? {PIXOO_REVIEW_BASE:worker.base_commit} : {});
      if (move && retryUnstartedAcceptance(resumed, admissionRetries, refreshes)) {
        admissionRetries++;
        accTry--;
        continue;
      }
      if (resumed.error) {
        return { ok: false, error: `acceptance_resume_failed: ${resumed.error} ${resumed.message ?? ""}`.trim(), workerId };
      }
      expectedRun = resumed.run_count ?? (expectedRun + 1);
    }
    if (!passed) return { ok: false, error: `acceptance_failed (${workerId})`, workerId };

    const worker = cli("get_worker", { task_id: workerId, include: ["result"] });
    if (worker.run_count == null) worker.run_count = readLandingWorker(DB_PATH,workerId)?.run_count;
    if (brief.owned_paths?.length && (!verifiedChecks(worker,brief) || (expectedRun && worker.run_count!==expectedRun)))
      return {ok:false, error:"worker_changed_before_review",workerId};
    const worktree = worker.worktree_path || join(ROOT, "worktrees", workerId);
    const base = worker.base_commit;
    commitTree(worktree, brief.cwd, base, brief.title, round, brief.owned_paths);
    const tree = git(worktree, ["rev-parse", "HEAD^{tree}"]);
    if (tree.status !== 0) return {ok:false,error:"review_tree_unverified",workerId,reviewFile,round};
    if (alreadyReviewed(base,tree.stdout.trim())) {
      cli("note_worker",{task_id:workerId,kind:"escalated",text:"Rework returned an already reviewed tree. Inspect scope and findings: " + reviewFile});
      return {ok:false,error:"unchanged_rework_needs_lead",workerId,reviewFile,findings:lastFindings,round};
    }

    mkdirSync(outDir, { recursive: true });
    reportPhase(`reviewing (r${round})`);
    const verdict = await reviewSnapshot(brief,{...options,worktree,base,workerId,round,codexHome,outDir,
      reviewTimeoutMs,reportPhase,legacyFallback:true});
    if (!verdict.ok) return verdict;
    const {findings}=verdict;
    reviewFile=verdict.reviewFile;
    const current = readLandingWorker(DB_PATH,workerId);
    if (!current || current.run_count!==worker.run_count || current.base_commit!==base || current.landed_at)
      return {ok:false,error:"worker_changed_during_review",workerId,reviewFile};
    lastFindings = findings;
    if (options.slot) {
      const held = leadHold(DB_PATH,workerId,worker.run_count);
      if (held) return {ok:false,blocked:true,error:held,workerId,round,reviewFile,findings};
    }
    if (findings.length === 0) break;
    if (repeated(findings)) {
      cli("note_worker",{task_id:workerId,kind:"escalated",text:"Repeated review findings: " + reviewFile});
      return {ok:false,error:"repeated_findings_need_lead",workerId,reviewFile,findings,round};
    }
    if (round >= rounds) {
      if (findings.some((finding) => finding.level <= 1)) {
        return { ok: false, error: `P0/P1 review findings left after ${round} rounds`, workerId, reviewFile, findings, round };
      }
      break;
    }
    let resumed;
    // A base recheck is not a new job. Retain FIFO age across retries of
    // this review round only, never the earlier run's seat or base.
    cli("note_worker",{task_id:workerId,kind:"rework",text:"Review round " + round + ": " + reviewFile});
    const reviewQueuedAt = String(Date.now());
    for (let admission = 0; admission < 4; admission++) {
      let refresh = {};
      let priorRun;
      if (options.waveBrief && brief.session?.id === "pixoo-studio-20261213") {
        try {
          refresh = await waitForReworkBase(brief, worker, git, async () => {
            reportPhase("refreshing base");
            await sleep(2000);
          });
        }
        catch (err) { return {ok:false, error:err.message, workerId, reviewFile, findings, round}; }
        const before = readLandingWorker(DB_PATH, workerId);
        if (!before || before.status !== "completed" || before.base_commit !== base ||
            before.acceptance?.run !== before.run_count || !before.acceptance.passed || before.landed_at)
          return {ok:false, error:"review_worker_changed", workerId, reviewFile, findings, round};
        priorRun = before.run_count;
      }
      resumed = cli("resume_worker", {
        task_id: workerId,
        ...refresh,
        prompt: `Code review (${reviewModel}, round ${round}). Verify each finding against the original brief. Fix confirmed in-scope issues and add regression tests. Do not bypass contracts or implement a deferred step. Report scope conflicts with evidence to the lead.\n\n${findings.map((finding) => finding.text).join("\n\n")}`,
      }, priorRun === undefined ? {} : {PIXOO_REVIEW_BASE:refresh.rebase_onto ?? base, PIXOO_REVIEW_QUEUED_AT:reviewQueuedAt});
      if (priorRun !== undefined && resumed.error === "pixoo_recheck_base" && resumed.notStarted === true) continue;
      if (!resumed.error && refresh.rebase_onto && (resumed.id !== workerId ||
          resumed.base_commit !== refresh.rebase_onto || resumed.run_count !== priorRun + 1))
        return {ok:false, error:"review_refresh_unverified", workerId, reviewFile, findings, round};
      break;
    }
    if (resumed.error) {
      return { ok: false, error: `review_resume_failed: ${resumed.error} ${resumed.message ?? ""}`.trim(), workerId, reviewFile, round };
    }
    expectedRun = resumed.run_count ?? (expectedRun + 1);
  }

  if (!land) {
    return { ok: true, landed: false, workerId, reviewFile, findings: lastFindings, rounds: roundsUsed };
  }
  reportPhase("landing");
  const landing = await withRepoLock(brief.cwd, () => landWorker(workerId, brief, reviewFile, lastFindings));
  if (!landing.ok) return landing;
  return { ok: true, landed: true, head: landing.landed.head, workerId, reviewFile, findings: lastFindings, rounds: roundsUsed };
}

export async function runQueue(queuePath, options = {}) {
  const auto=options.autoPromote===true;
  const faults=auto ? new QueueFaults() : null;
  const independent=options.independentFlow===true;
  if (independent && (!auto || options.land!==false || options.executeTask===runTask ||
      options.reviewRunner || options.reviewModel || options.autoReview || options.promote!==undefined))
    return {ok:false,error:"independent_requires_rolling_auto"};
  if (auto && typeof options.executeTask!=="function") return {ok:false,error:"auto_executor_required"};
  if (auto && options.signal?.aborted) return {ok:false,error:"auto_stopped"};
  if (!existsSync(queuePath)) return auto ? {ok:false,error:"queue_missing",fault:faults.capture(null,"queue_missing")}
    : {ok:false,error:"queue_missing",queue:queuePath};
  if (independent && !options.wake) {
    try {
      const auth=permission(queuePath);
      if (!auth.independentFlow || typeof options.readAdmissionWorker!=="function" ||
          typeof options.admissionGit!=="function" || typeof options.snapshot!=="function")
        return {ok:false,error:"independent_transport_required"};
      const {transport}=await import("./queue-owner.mjs");
      const wake=transport(auth,undefined,{...options,git:options.admissionGit,cli(tool,args) {
        if (tool!=="get_worker") throw Error("invalid_tool");
        return options.readAdmissionWorker(args);
      }});
      options={...options,wake};
    } catch (error) { return faults.result(error); }
  }
  if (independent!==!!options.wake?.independent || independent && options.wake.file!==queuePath)
    return {ok:false,error:"independent_permission_mismatch"};
  try {
    return await exclusiveQueue(queuePath, async (path,owner) => {
      if (auto) return dispatchQueue(path,options,owner);
      try { return await dispatchQueue(path, options, owner); }
      catch (error) {
        if (options.promote===undefined && !error.message.endsWith("_check_queue")) throw error;
        return {ok:false,error:admissionError(error),queue:path};
      }
    },options.wake,faults);
  } catch (error) {
    if (auto) return faults.result(error);
    throw error;
  }
}

async function dispatchQueue(queuePath, options, owner) {
  const independent=options.independentFlow===true;
  let queue;
  try { queue = JSON.parse(owner.contents); }
  catch (error) {
    if (owner.faults) throw owner.faults.fail(error,"queue_read_failed");
    return { ok: false, error: `queue_read_failed: ${error.message}`, queue: queuePath };
  }
  if (!Array.isArray(queue.tasks)) return { ok: false, error: "queue_missing_tasks", queue: queuePath };
  if (queue.active === false) return { ok: false, error: "inactive_plan", queue: queuePath };
  const leadLimit = queue.maxAwaitingLead ?? policy.maxAwaitingLead;
  if (!Number.isSafeInteger(leadLimit) || leadLimit < 1 || (!options.wake?.automation && leadLimit > policy.maxWorkers))
    return {ok:false,error:"invalid_max_awaiting_lead",queue:queuePath};
  if (!queue.tasks.length || queue.tasks.some(t=>!t.id) || new Set(queue.tasks.map(t=>t.id)).size!==queue.tasks.length)
    return {ok:false,error:"invalid_queue_ids"};
  if (owner.faults) owner.faults.registrations=new Set(queue.tasks.map(t=>t.id));
  const admissionOptions = {
    land:options.land,
    authorize:options.wake?.authorize,
    startAdmissionProbe:independent ? options.startAdmissionProbe : options.startAdmissionProbe ?? probeStarter(cli),
    readAdmissionWorker:options.readAdmissionWorker ?? (args=>cli("get_worker",args)),
    admissionGit:options.admissionGit ?? git
  };
  if (independent) {
    // The verifier translates adapter exceptions to temporary proof failures.
    // A thrown transport error is not evidence that a retry is safe.
    for (const field of ["readAdmissionWorker","admissionGit"]) {
      const call=admissionOptions[field];
      admissionOptions[field]=(...args)=>queueStep(owner,owner.faults.scope,()=>call(...args));
    }
  }
  const saveQueue = () => persistQueue(queuePath,queue,owner);
  const snapshots = new Map();
  const auto=options.autoPromote===true ? deferredAuto(queuePath,queue,owner,admissionOptions,options,saveQueue) : null;
  const promote = request => {
    auto?.guardRequest(request);
    promoteBatch(queuePath,queue,snapshots,request,admissionOptions,owner);
  };
  const cold = options.promote!==undefined;
  if (cold || auto) requireRolling(queue,admissionOptions);
  const was = queue.tasks.map(t=>t.status);
  const wake=options.wake;
  const holds = wake ? [] : auto ? auto.reconcile(queue.tasks,true) : reconcile(queue,options.lookupLanding);
  for (const task of queue.tasks) {
    if (wake) continue;
    if (auto && documentary(task)) continue;
    if ((auto && task.status==="issuing") ||
        (task.status==="pending" && (task.worker_id || task.result?.workerId || task.started_at || task.result)))
      holds.push({id:task.id,worker_id:task.worker_id ?? task.result?.workerId,action:"recover_by_id"});
  }
  const reconciled = !auto && queue.tasks.some((t,i)=>t.status!==was[i]);
  if (reconciled && (!cold || holds.length)) saveQueue();
  if (holds.length) return {ok:false,error:"reconciliation_required",holds,summary:queueSummary(queue)};
  if (cold) {
    promote(promoteRequest(queuePath,options.promote));
    if (reconciled && !snapshots.size) saveQueue();
  }
  if (!auto && queue.tasks.every(t=>["done","landed"].includes(t.status))) return {ok:true,summary:queueSummary(queue),queue:queuePath};
  let wave;
  if (queue.strict_wave) {
    const { validateWave } = await import("./strict-wave.mjs");
    try {
      if (queue.tasks.length > policy.maxWorkers) throw Error("strict_wave_exceeds_worker_cap");
      wave = validateWave(queue, options);
      options = { ...options, reviewRunner: "codex" };
    } catch (error) {
      return { ok: false, error: error.message, queue: queuePath };
    }
  }
  let budget=readCapacity(queuePath,queue);
  let capacityStamp;
  let providerLimits=budget.limits;
  if (budget.error) return {ok:false,error:budget.error,queue:queuePath};
  // Keep admission documents unchanged. The operator's live ceiling applies
  // to this scheduling pass, never to a proof or a task contract.
  function resize() {
    capacityStamp=capacityVersion(queuePath);
    budget=readCapacity(queuePath,queue);
    providerLimits=budget.limits;
    resizeSlots();
  }
  function resizeSlots() {
    // FLOW charges its own observed claims. In rolling mode the slot ledger
    // also counts inherited processes, exactly once, against their own pool.
    slots?.resize(budget.error ? 0 : budget.workers,providerLimits,
      independent ? 0 : wake?.seats ?? 0,independent ? undefined : wake?.seatTasks);
  }
  const updateTask = (task, patch) => {
    Object.assign(task, patch, { updated_at: new Date().toISOString() });
    saveQueue();
  };
  for (const task of queue.tasks) {
    if (auto || task.status!=="pending") continue;
    if (Object.hasOwn(task,"admission")) {
      if (!snapshots.has(task.id)) recheckAdmission(queuePath,queue,task,snapshots,admissionOptions,owner,false);
      continue;
    }
    try {
      const raw=wave?.get(task.id) ?? JSON.parse(readFileSync(task.brief,"utf8"));
      snapshots.set(task.id,prepareBrief(task,raw));
    } catch(err) {
      return {ok:false,error:err.message,task:task.id,queue:queuePath};
    }
  }
  const activeRuns = new Map();
  const refill = options.land === false && !wave && queue.maxAwaitingLead != null &&
    budget.workers > 0 ? openRefill(queuePath,owner,!!auto) : null;
  if(refill)wake?.onProgress?.(refill.wake);
  const slots = refill ? modelSlots(budget.workers, () => refill.wake(),providerLimits) : null;
  const leases = new Map();
  const completed=new Map();
  const localHolds=new Map();
  const transferable=auto && refill && wake && options.executeTask===wake.executeTask;
  const cycle=transferable && !independent ? createLifecycle({file:queuePath,policy:wake.automation,owner,
    slots,wake,control:auto,notify:refill.wake,open:options.openCycleJob}) : null;
  if(cycle)wake.bindCycle?.(cycle);
  const handoff=()=>transferable && !queue.auto_bases?.length && wake.requested?.();
  const requested=()=>!cycle?.working() && handoff();
  let flow,decide,report;
  function evaluate(tasks,input,uncertain) {
    const claims=auto.probeClaims();
    for (const claim of claims) {
      const sql=input.workers.find(row=>row.id===claim.worker_id);
      if (sql) claim.run=sql.run_count;
    }
    for (const [id,lease] of leases) {
      const task=tasks.find(t=>t.id===id);
      claims.push({id,worker_id:workerId(task),run:task.run,kind:lease.kind});
    }
    const facts={...input,claims,slots:{free:uncertain ? 0 : slots.free,parkedLimit:leadLimit},
      bases:input.bases.map(base=>({...base,held:auto.paused(base.cwd)}))};
    const view={...queue,tasks,provider_limits:providerLimits};
    flow=reworkFlow(view,facts);
    // Admission adds context reads and sometimes the entire footprint. Never
    // ask FLOW about the thinner registration in place of that candidate.
    decide=candidate=>{
      const held=[...localHolds.values()].filter(row=>row.id!==candidate.id);
      return reworkFlow({...view,tasks:tasks.map(t=>t.id===candidate.id ? candidate : t)},
        held.length ? {...facts,resources:facts.resources.concat(held)} : facts).decide(candidate);
    };
    const groups=["coding","testing","awaiting","returned","integrating","held"];
    report={mode:"independent",modules:independentModules,free:flow.free,parked:flow.parked,
      pressure:flow.pressure,reservations:flow.reservations.length,
      counts:Object.fromEntries(groups.map(name=>[name,flow[name].length])),
      ...Object.fromEntries(groups.map(name=>[name,flow[name]]))};
    return {flow,report,facts};
  }
  function boundary(candidate,probe,launch) {
    auto.check();
    // A hold can arrive during SELECT or the final approval checks. Drain
    // under the same lock before committing a claim or calling create.
    const requests=[];
    refill.drain(queue,snapshots,[],requests,true);
    if (requests.length) auto.boundaryControls(requests);
    auto.integrationBoundary(candidate);
    const decision=decide(candidate);
    if (!(probe ? decision.canLaunchProbe : decision.canStart) || auto.paused(candidate.cwd)) {
      auto.check();
      if (probe && launch || !decision.canProbe && !["reservation","base_unavailable"].includes(decision.reason))
        throw owner.faults.fail(null,"independent_issuance_held");
      localHolds.set(candidate.id,candidate);
      auto.defer(candidate.id);
      return false;
    }
    if (launch) wake.verifyPortfolio(candidate);
    auto.check();
    localHolds.delete(candidate.id);
    return true;
  }
  function startLease(task) {
    const slot=slots.start(task.id,slots.pool(task));
    if (!independent) return slot;
    return {
      kind:"active",
      park(row,run) {
        if (task.run!==run || !inDetachedAcceptance(row,run) || this.kind!=="active") return;
        this.kind="parked";
        slot.park(row,run);
      },
      async reacquire(wait) {
        this.kind="returning";
        await slot.reacquire(wait);
        this.kind="active";
      },
      finish:slot.finish
    };
  }
  function finish({task,result,attempt,lost}) {
    activeRuns.delete(task.id);
    leases.get(task.id)?.finish();
    leases.delete(task.id);
    if (lost) owner.faults.lostReply ??= lost;
    if (wake && result.detached) return;
    if (auto && result.ok) {
      const brief=snapshots.get(task.id);
      if (!task.worker_id || task.worker_id!==result.workerId || task.worker_id===brief.preflight_id ||
          (task.base_commit!==undefined && task.base_commit!==brief.workspace?.base_ref) ||
          queue.tasks.some(other=>other!==task && (other.worker_id ?? other.result?.workerId)===task.worker_id) ||
          (result.acceptance && !verifiedChecks({status:"completed",run_count:result.run,acceptance:result.acceptance},brief)))
        result={ok:false,blocked:true,error:"worker_issuance_unverified",workerId:task.worker_id,issuance_unknown:true};
    }
    const state=result.ok ? (!auto && result.landed ? "landed" : "done") : (result.blocked ? "blocked" : "failed");
    queueStep(owner,attempt ?? {phase:"finish",id:task.id},()=>updateTask(task,{
      status:state,phase:state,finished_at:new Date().toISOString(),
      ...(result.ok ? {} : {error:result.error || "run_failed"}),result
    }));
  }

  try {
  if (independent && !slots) return {ok:false,error:"independent_slots_required"};
  queueStep(owner,{phase:"restore"},()=>auto?.restore(slots));
  if (transferable) wake.advertise?.();
  for (;;) {
    resize();
    cycle?.collect();
    const promotions=[],controls=[];
    // A pending filesystem wake may resolve wait() without polling I/O.
    // Let child-process receipt callbacks run even under a stream of wakes.
    if (auto?.submissions.size) await yieldToEvents();
    if (auto?.stopped() && !activeRuns.size && !auto.submissions.size && !owner.faults.lostReply) break;
    if (auto) owner.check();
    if (!auto?.stopped() && !owner.faults?.lostReply && requested()) {
      // create is serialized through onPhase below. Only probe submissions
      // can still be crossing the receipt boundary, not observed workers.
      const committed=await wake.transfer(async ()=>{
        for (const result of await Promise.all(auto.submissions.values())) auto.submitted(result);
        for (const result of completed.values()) finish(result);
        completed.clear();
        if (owner.faults.lostReply) throw owner.faults.fail(null);
        owner.check();
      });
      if (committed) return {ok:true};
      continue;
    }
    const landingSignal=!auto?.stopped() && refill?.drain(queue,snapshots,promotions,auto ? controls : undefined);
    if (auto) {
      if (auto.stopped()) wake?.stopObserving();
      else if (!independent) {
        // A rolling owner can settle a lease without traversing the dependency
        // graph. Answer first, then read the new base for admission.
        if (wake && controls.length) {
          await queueStep(owner,{phase:"base_control"},()=>auto.controls(controls.splice(0)));
        }
        queueStep(owner,{phase:"refresh"},()=>wake?.refresh(queue,activeRuns,saveQueue));
        resizeSlots();
        if (wake && !auto.stopped()) refill?.drain(queue,snapshots,promotions,controls,true);
      }
      await auto.poll();
      // A parked model slot and a terminal verdict can arrive together.
      // Charge all settled verdicts before making a new capacity decision.
      for (const result of completed.values()) finish(result);
      completed.clear();
      if (independent && !auto.stopped()) queueStep(owner,{phase:"refresh"},()=>wake.refresh(queue,activeRuns,saveQueue,evaluate));
      if (owner.faults.lostReply) throw owner.faults.fail(null);
    }
    const byId = new Map(queue.tasks.map((task) => [task.id, task]));
    for (const task of queue.tasks) {
      if (auto || task.status !== "pending" || task.admission) continue;
      const missing = dependencyIds(task).filter((id) => !byId.has(id));
      const failed = dependencyIds(task).filter((id) => ["failed", "blocked"].includes(byId.get(id)?.status));
      if (missing.length || failed.length) {
        updateTask(task, {
          status: "blocked",
          phase: "blocked",
          error: `dependency_unsuccessful: ${[...missing, ...failed].join(", ")}`,
        });
      }
    }

    const activeTasks = queue.tasks.filter(task=>task.status==="running" || (auto && task.status==="issuing") ||
      wake?.occupied(task));
    const manual = options.land === false && !wave;
    const rolling = manual && queue.maxAwaitingLead != null;
    let awaiting = queue.tasks.filter(t=>t.status==="done" && (t.worker_id || t.result?.workerId));
    // The lead can land a reviewed result while another task is running.
    // Refresh just the finished rows on a queue event, before counting slots.
    // Never reconcile in-flight handles or treat a passed check as a landing.
    if (auto && !auto.stopped()) {
      if (!wake) auto.reconcile(awaiting);
      if (await queueStep(owner,{phase:"base_control"},()=>auto.controls(controls))) continue;
      awaiting=awaiting.filter(t=>t.status==="done");
    } else if (!auto && rolling && awaiting.length && (landingSignal || queue.tasks.some(t=>t.status==="pending"))) {
      try {
        reconcile({tasks:awaiting},options.lookupLanding);
      } catch (error) {
        // A transient read failure must not drop the lock on live workers.
        // Unconfirmed rows continue to occupy their slots and paths.
        console.warn("queue_landing_refresh_failed:",error.message);
      }
      if (awaiting.some(t=>t.status==="landed")) {
        saveQueue();
        awaiting = awaiting.filter(t=>t.status==="done");
      }
    }
    for (const submit of promotions) submit(promote);
    if (auto) owner.check();
    if (!auto?.stopped() && requested()) continue;
    const afterAdmissions=[];
    if(cycle && !handoff() && !auto.stopped() && await cycle.tick(queue,budget,afterAdmissions))continue;
    // The supervised rolling owner accounts for real model leases separately.
    // Finished results keep their footprints in auto.candidates(), not a
    // blanket veto on unrelated writers. Retain legacy manual backpressure.
    const rollingOwner=rolling && auto && wake && slots && !independent;
    const capacity = budget.error ? 0 : !manual || rollingOwner ? budget.workers : rolling
      ? (awaiting.length >= leadLimit ? 0 : budget.workers)
      : leadLimit - awaiting.length;
    // Pass every active task for ownership/lane conflicts. Only the provider
    // count excludes parked jobs. Bound the extra tests to one lead backlog.
    const used=activeTasks.length+(auto ? auto.count : 0);
    const free=slots?.free;
    const room = slots ? (wake?.automation ? free : Math.min(free, budget.workers + leadLimit - used)) : capacity;
    // A rolling model lease already charges live writers. Counting active
    // tasks again would subtract every parked acceptance from the budget.
    const available=independent ? (auto.stopped() ? 0 : flow.free)
      : Math.max(0,rolling && slots && capacity>0 ? room : Math.min(room,capacity-used));
    const actions=new Map();
    const poolOf=task=>routePool(task,providerLimits);
    // The selector still sees every file reservation, including tests.
    // Compensate its generic per-runner count with the actual pool headroom.
    const limits = slots ? Object.fromEntries(Object.keys(providerLimits).map(p=>[p,slots.room(p)])) : providerLimits;
    if (slots) for (const task of activeTasks) {
      const p=poolOf(task);
      limits[p]=(limits[p]??0)+1;
    }
    function* readyTasks() {
      if (auto && !independent) {
        for (const view of auto.candidates(awaiting,actions,available,activeTasks,undefined,true,
          slots ? task=>slots.room(poolOf(task))>0 : undefined))
          yield* selectReadyQueueTasks(view,activeTasks,limits,poolOf,wake?.placement?.index);
        return;
      }
      const candidates = independent ? queueStep(owner,{phase:"candidate"},
        ()=>auto.candidates([],actions,Math.min(1,available),[],decide))
        : rolling && awaiting.length
        ? queue.tasks.filter(t => t.status !== "pending" ||
            !awaiting.some(done => queueConflict({...done, lane:undefined},t)))
        : queue.tasks;
      yield* selectReadyQueueTasks(candidates, independent ? [] : activeTasks, independent ? {codex:available} : limits,
        independent ? undefined : poolOf)
        .slice(0,available);
    }
    let progress=false;
    let transferring=false;
    let selectedAny=false;
    let afterProbe=false;
    for (const selected of readyTasks()) {
      selectedAny=true;
      // Yield between submissions, never between the sole submission and
      // its normal receipt race. This also preserves synchronous completion.
      if (afterProbe) {
        await yieldToEvents();
        afterProbe=false;
      }
      if (auto?.stopped() || requested()) break;
      if (capacityVersion(queuePath)!==capacityStamp) {
        progress=true;
        break;
      }
      let task=selected;
      const attempt={phase:"candidate",id:task.id,commit:"before_send"};
      if (auto) {
        auto.check();
        const action=actions.get(task.id);
        if (action) {
          if (!auto.admit(byId.get(task.id),action,slots,promote,(candidate,launch)=>{
            // Once claimed, the probe must finish submission and persist
            // its receipt before the owner can recognize a barrier.
            if (!launch && requested()) return false;
            return !independent || boundary(candidate,true,launch);
          })) { progress=true; continue; }
          if (action.state==="needs_probe") {
            transferring=true;
            afterProbe=!independent;
            continue;
          }
          task=queue.tasks.find(row=>row.id===task.id);
        }
        if (!auto.allow(task)) continue;
      }
      const legacy=auto && (task.auto_legacy===true || !!wake);
      if (auto || task.admission) {
        // An interrupted create must not be replayed, but only the executor
        // can prove that a legacy task has actually started.
        if (legacy && !independent) {
          attempt.phase="issuing";
          queueStep(owner,attempt,()=>updateTask(task,{status:"issuing"}));
        }
        if (!queueStep(owner,attempt,()=>recheckAdmission(queuePath,queue,task,snapshots,admissionOptions,owner,!legacy))) {
          progress=true;
          continue;
        }
        if (independent) {
          if (!queueStep(owner,attempt,()=>boundary(task,false,options.executeTask!==wake.executeTask))) {
            progress=true;
            continue;
          }
          attempt.phase="issuing";
          queueStep(owner,attempt,()=>updateTask(task,{status:"issuing"}));
        }
      } else {
        updateTask(task, { status: "running", phase: "coding", started_at: new Date().toISOString() });
      }
      if (auto) queueStep(owner,attempt,auto.check);
      progress=true;
      if (slots) leases.set(task.id,startLease(task));
      const receipt=wake && options.executeTask===wake.executeTask ? Promise.withResolvers() : null;
      const taskOptions = {
        ...(auto ? {} : options),
        ...(wake ? {task} : {}),
        ...(receipt ? {
          beforeCreate(validate) {
            if (!independent) auto.check();
            if (independent && !boundary({...task,status:"pending"},false,true) || requested()) {
              // Only this synchronous pre-call branch proves non-delivery.
              queueStep(owner,attempt,()=>updateTask(task,{status:"pending"}));
              return false;
            }
            try {
              validate();
            } catch (error) {
              // A prior worker may finish or change its reservation during the
              // last read. No create request has left this process yet.
              if (!["reservation_changed","landing_changed"].includes(proofReason(error))) throw error;
              queueStep(owner,attempt,()=>updateTask(task,{status:"pending"}));
              return false;
            }
            attempt.phase="create";
            attempt.commit="possible";
            return true;
          }
        } : {}),
        slot: leases.get(task.id),
        ...(wave ? { waveBrief: wave.get(task.id) } : {snapshotBrief:snapshots.get(task.id)}),
        onPhase: (phase, extra = {}) => {
          if (legacy && task.status==="issuing") {
            const id=extra.worker_id;
            if (phase!=="coding" || typeof id!=="string" || !id.trim() || id===task.admission.preflight_id ||
                independent && (!validReceiptId(id) || queue.deferred_probes?.some(row=>row.probe_id===id)) ||
                extra.base_commit!==task.admission.base_ref ||
                queue.tasks.some(row=>(row.worker_id ?? row.result?.workerId)===id))
              throw Error("worker_issuance_unverified");
            Object.assign(attempt,{phase:"create_receipt",worker_id:id,run:extra.run===1 ? 1 : null,commit:"id_received"});
            queueStep(owner,attempt,()=>updateTask(task,{status:"running",started_at:new Date().toISOString(),phase,worker_id:id,base_commit:extra.base_commit,
              ...(wake ? {run:independent || receipt ? 1 : extra.run,acceptance:{commands:snapshots.get(task.id).acceptance.commands}} : {})}));
            Object.assign(attempt,{phase:"worker",commit:"confirmed"});
            cycle?.issued();
            receipt?.resolve();
            refill.wake();
            return;
          }
          if (task.phase !== phase || Object.keys(extra).length > 0) {
            queueStep(owner,attempt,()=>updateTask(task,independent ? {phase} : {phase,...extra}));
            if (auto) refill.wake();
          }
        },
      };
      const execute=auto ? options.executeTask : options.executeTask ?? runTask;
      if (auto && !taskOptions.beforeCreate) Object.assign(attempt,{phase:"create",commit:"possible"});
      const promise = (async ()=>{
        try {
          const result=await (taskOptions.beforeCreate ? queueStep(owner,attempt,()=>execute(task.brief,taskOptions))
            : execute(task.brief,taskOptions));
          if ((independent || receipt) && attempt.commit==="possible") throw Error("missing_receipt");
          return {task,result,attempt};
        } catch (error) {
          if (!auto) return {task,result:{ok:false,error:error.message}};
          let lost;
          if (independent || receipt) {
            if (attempt.commit==="possible") lost=owner.faults.capture(error,"issuance_unknown",null,attempt);
            else owner.faults.fail(error,undefined,null,attempt);
          }
          return {task,attempt,lost,result:{ok:false,blocked:true,error:"executor_failed",issuance_unknown:true}};
        }
      })();
      // The owner can reject before create without an onPhase callback.
      // Settle that attempt before another check can claim its failure.
      if (receipt) {
        const finished=await Promise.race([receipt.promise,promise]);
        if (finished) {
          if (owner.faults.primary) throw Error("issuance_failed");
          finish(finished);
          transferring=true;
          break;
        }
      }
      if (independent && attempt.commit!=="confirmed") transferring=true;
      activeRuns.set(task.id, promise);
      if (auto) promise.then(finished=>{
        completed.set(task.id,finished);
        refill.wake();
      });
      // A coder has started. Drain receipts before probing another potentially
      // expensive graph; an unanswered probe never stalls an unrelated start.
      if (auto && !independent && auto.receiptReady) break;
      // Recheck both the limit and the reservation after a confirmed
      // create. The next streamed candidate sees this in-flight return,
      // even if its process has not yet acquired the SQL run claim.
      if(cycle && receipt && attempt.commit==="confirmed" && afterAdmissions.length &&
        !auto.stopped() && !handoff() && !owner.faults.lostReply && capacityVersion(queuePath)===capacityStamp) {
        cycle.interleave(afterAdmissions);
        if(!slots.free)break;
      }
    }
    if (!auto?.stopped() && !owner.faults?.lostReply && requested()) continue;
    // Re-evaluate leases and conflicts against the just-issued rows. A
    // missing or blocked fresh candidate must not cost a polling interval.
    if(afterAdmissions.length && !handoff() && !auto.stopped() && !owner.faults.lostReply &&
        capacityVersion(queuePath)===capacityStamp) {
      for(const offer of afterAdmissions)offer();
    }
    if (!auto?.stopped() && !transferring && !owner.faults?.lostReply) queueStep(owner,{phase:"events"},()=>wake?.processed());
    if (progress) {
      // A rejected pre-send reservation can keep this branch hot without I/O.
      // Deliver stop signals and filesystem events before selecting the next batch.
      if (auto && !independent) await yieldToEvents();
      continue;
    }

    if ((cycle?.waiting() && !auto?.stopped()) || activeRuns.size || (auto && (auto.submissions.size || (!auto.stopped() && auto.keepWaiting(awaiting))))) {
      const runs=auto ? auto.submissions.values() : activeRuns.values();
      if (auto?.stopped()) {
        for (const result of await Promise.all([...runs,...activeRuns.values()])) {
          if (result.submission) auto.submitted(result);
        }
        continue;
      }
      const finished = refill ? await refill.wait(runs,auto?.backoff(landingSignal),auto ? options.signal : undefined)
        : await waitForCapacity(queuePath,capacityStamp,runs);
      if (!finished) continue;
      if (finished.submission) { auto.submitted(finished); continue; }
      finish(finished);
      continue;
    }

    if (!queue.tasks.some((task) => task.status === "pending" || task.status === "running")) break;
    if (!selectedAny) break;
  }

  } catch (error) {
    if (auto) throw owner.faults.fail(error);
    throw error;
  } finally {
    // A final review may finish just after WAKE is disabled. Its receipt
    // must still fail owner.check(), but that must not strand either watcher
    // or release the lock before any in-flight submissions have settled.
    try {
      wake?.stopObserving();
      if(cycle)await cycle.drain();
    } finally {
      try {
        if (auto) await Promise.allSettled([...activeRuns.values(),...auto.submissions.values()]);
      } finally {
        queueStep(owner,{phase:"release"},()=>{
          try { wake?.closeTransfer?.(); }
          finally { refill?.close(); }
        });
      }
    }
  }
  const summary = queueSummary(queue);
  if (report) {
    summary.flow=report;
    summary.awaiting_lead=report.counts.awaiting;
  }
  if (auto?.stopped()) return {ok:false,error:"auto_stopped",summary};
  if (summary.pending && !summary.running) return {ok:false, error:summary.awaiting_lead ? "lead_acceptance_required" : "no_ready_tasks",queue:queuePath,summary};
  const ok = queue.tasks.every((task) => ["landed", "done"].includes(task.status));
  return { ok, queue: queuePath, summary };
}

async function main() {
  const argv = process.argv.slice(2);
  const briefPaths = [];
  let rounds;
  let land = true;
  let concurrency = 1;
  let reviewRunner;
  let reviewModel, reviewEffort;
  let queuePath;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--rounds") {
      rounds = Number(argv[++index]);
    } else if (arg === "--concurrency") {
      concurrency = Number(argv[++index]);
    } else if (arg === "--review-runner") {
      reviewRunner = argv[++index];
    } else if (arg === "--review-model") {
      reviewModel = argv[++index];
    } else if (arg === "--review-effort") {
      reviewEffort = argv[++index];
    } else if (arg === "--queue") {
      queuePath = argv[++index];
    } else if (arg === "--no-land") {
      land = false;
    } else if (!arg.startsWith("--")) {
      briefPaths.push(arg);
    } else throw Error("unknown_option:" + arg);
  }
  if ((!queuePath && !briefPaths.length) || !Number.isInteger(concurrency) || concurrency < 1) {
    console.error("usage: node _as/supervisor-autoreview.mjs (<brief1.json> [<brief2.json> ...] | --queue queue.json) [--rounds N] [--concurrency N] [--review-runner codex|devin] [--review-model model] [--review-effort effort] [--no-land]");
    process.exitCode = 2;
    return;
  }
  const options = {
    ...(Number.isInteger(rounds) && rounds > 0 ? { rounds } : {}),
    land,
    ...(reviewRunner ? { reviewRunner } : {}),
    ...(reviewModel ? { reviewModel } : {}),
    ...(reviewEffort ? { reviewEffort } : {}),
  };
  if (queuePath) {
    const output = await runQueue(queuePath, options);
    console.log(JSON.stringify(output, null, 2));
    process.exitCode = output.ok ? 0 : 1;
    return;
  }
  const results = new Array(briefPaths.length).fill(null);
  concurrency = Math.min(concurrency, policy.maxWorkers);
  if (concurrency === 1) {
    for (let index = 0; index < briefPaths.length; index++) {
      const result = await runTask(briefPaths[index], options);
      results[index] = result;
      if (!result.ok) break;
    }
  } else {
    let nextIndex = 0;
    async function worker() {
      for (;;) {
        const index = nextIndex;
        nextIndex += 1;
        if (index >= briefPaths.length) return;
        results[index] = await runTask(briefPaths[index], options);
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, briefPaths.length) }, () => worker()));
  }
  const output = briefPaths.length === 1
    ? results[0]
    : {
      ok: results.length === briefPaths.length && results.every((result) => result?.ok),
      results: results.filter(Boolean),
    };
  console.log(JSON.stringify(output, null, 2));
  process.exitCode = output.ok ? 0 : 1;
}

if (resolve(process.argv[1] || "") === resolve(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    console.log(JSON.stringify({ ok: false, error: error.message }, null, 2));
    process.exitCode = 1;
  });
}
