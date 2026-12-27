import { existsSync } from "node:fs";
import { join } from "node:path";
import { runSync, spawnProcess } from "../src/infra/process.js";
import { applyCodexEvent } from "../src/runners/codex/event-parser.js";

import { codexJs, stateRoot } from "./runtime-env.mjs";
const CODEX_JS=process.env.SUPERVISOR_CODEX_JS || codexJs;
const CODEX_HOME=process.env.QWEN_CODEX_HOME || join(stateRoot,"codex-home");
const DEFAULT_MODEL = "qwen-local/qwen4";

function catalogModelArgs(model) {
  const selected = model || DEFAULT_MODEL;
  const match = String(selected).match(/^([a-z0-9_-]+)\/(.+)$/i);
  if (!match) return ["-c", `model=${JSON.stringify(selected)}`];
  const [, provider, modelName] = match;
  const catalogPath = join(CODEX_HOME, "catalogs", `${provider}.json`).replace(/\\/g, "/");
  return [
    "-c", `model_provider="${provider}"`,
    "-c", `model_catalog_json="${catalogPath}"`,
    "-c", `model=${JSON.stringify(modelName)}`,
  ];
}

function sandboxArg(sandbox) {
  if (!["read-only", "workspace-write", "danger-full-access"].includes(sandbox)) {
    throw new Error("Missing or unsupported Qwen sandbox mode");
  }
  return sandbox;
}

class QwenRunnerAdapter {
  constructor() {
    this.name = "qwen";
    this.capabilities = {
      os_sandbox: false,
      resume: true,
      side_chat: false,
      tool_guard: false,
      structured_report: false,
      native_goal: false,
    };
  }

  resolveTarget() {
    return { cmd: process.execPath, prefixArgs: [CODEX_JS] };
  }

  capabilityPreflight(target = this.resolveTarget()) {
    if (target.error) return { ok: false, error: target.error };
    if (!existsSync(CODEX_JS)) return { ok: false, error: `codex CLI not found: ${CODEX_JS}` };
    const catalog = join(CODEX_HOME, "catalogs", "qwen-local.json");
    if (!existsSync(catalog)) return { ok: false, error: `qwen model catalog not found: ${catalog}` };
    return { ok: true, target };
  }

  startArgs({ sandbox, model, reasoningEffort }) {
    return [
      "exec", "--json", "--skip-git-repo-check",
      "-s", sandboxArg(sandbox),
      ...catalogModelArgs(model),
      "-c", `model_reasoning_effort="${reasoningEffort || "low"}"`,
      "-",
    ];
  }

  resumeArgs(task) {
    // Keep the Supervisor run, worktree and acceptance, not an exhausted CLI thread.
    if (task.id && Number.isSafeInteger(task.run_count) &&
        process.env.SUPERVISOR_QWEN_FRESH_RUN === task.id + ":" + task.run_count) {
      return this.startArgs({sandbox:task.sandbox, model:task.model, reasoningEffort:task.reasoning_effort});
    }
    return [
      "exec", "resume", "--json", "--skip-git-repo-check",
      "-c", `sandbox_mode="${sandboxArg(task.sandbox)}"`,
      ...catalogModelArgs(task.model),
      "-c", `model_reasoning_effort="${task.reasoning_effort || "low"}"`,
      task.thread_id,
      "-",
    ];
  }

  launchArgs({ args, record, writableRoots = [] }) {
    if (record?.sandbox !== "workspace-write") return args;
    const config = ["-c", `sandbox_workspace_write.network_access=${record.guard_policy?.networkAccess === true}`];
    if (writableRoots.length) config.push("-c", `sandbox_workspace_write.writable_roots=${JSON.stringify(writableRoots)}`);
    const end = args[1] === "resume" ? -2 : -1;
    return [...args.slice(0, end), ...config, ...args.slice(end)];
  }

  start(target, args, options = {}) {
    const cargoTarget = process.env.SUPERVISOR_CARGO_TARGET;
    return spawnProcess(target.cmd, [...target.prefixArgs, ...args], {
      ...options,
      env: { ...process.env, ...(options.env || {}), CODEX_HOME, ...(cargoTarget ? { CARGO_TARGET_DIR: cargoTarget } : {}) },
    });
  }

  toEvents(line) {
    const parsed = JSON.parse(line);
    if (!parsed || typeof parsed !== "object" || typeof parsed.type !== "string") {
      throw new Error("invalid qwen event");
    }
    return [parsed];
  }

  parseEvent(task, event) {
    return applyCodexEvent(task, event);
  }

  cancelChild(child) {
    if (process.platform === "win32" && child.pid) {
      try {
        runSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", timeout: 5000, windowsHide: true });
        return;
      } catch {}
    }
    child.kill("SIGTERM");
  }

  cancelPid(pid) {
    if (process.platform === "win32") {
      runSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", timeout: 5000, windowsHide: true });
      return;
    }
    process.kill(pid, "SIGTERM");
  }

  ownsPid(pid, describeProcess) {
    const command = describeProcess(pid).toLowerCase();
    return command.includes("codex") && command.includes("qwen-local");
  }
}

export const runner = new QwenRunnerAdapter();
export default runner;
