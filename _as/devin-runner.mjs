import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { spawnProcess, runSync } from "../src/infra/process.js";
import { applyCodexEvent } from "../src/runners/codex/event-parser.js";

import { defaultDevin } from "./runtime-env.mjs";
const DEFAULT_DEVIN_BIN=defaultDevin;

class DevinRunnerAdapter {
  constructor() {
    this.name = "devin";
    this.capabilities = {
      os_sandbox: false,
      resume: true,
      side_chat: false,
      tool_guard: false,
      structured_report: false,
      native_goal: false,
    };
  }

  devinBin() {
    return process.env.DEVIN_BIN || DEFAULT_DEVIN_BIN;
  }

  resolveTarget() {
    const devinBin = this.devinBin();
    if (!existsSync(devinBin)) {
      return { error: `devin CLI not found: ${devinBin}; set DEVIN_BIN to devin.exe` };
    }
    return {
      cmd: process.execPath,
      prefixArgs: [fileURLToPath(new URL("./devin-exec-shim.mjs", import.meta.url))],
    };
  }

  capabilityPreflight(target = this.resolveTarget()) {
    if (target.error) return { ok: false, error: target.error };
    try {
      runSync(this.devinBin(), ["--version"], {
        encoding: "utf8",
        timeout: 15000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return { ok: true, target };
    } catch (error) {
      return { ok: false, error: `devin capability preflight failed: ${error.message}` };
    }
  }

  startArgs({ cwd, sandbox, model }) {
    return [
      "--model", model || "swe-2-1-medium",
      "--permission-mode", sandbox === "workspace-write" ? "workspace-write" : "read-only",
      ...(cwd ? ["--cwd", cwd] : []),
    ];
  }

  resumeArgs(task) {
    return [
      ...this.startArgs({ cwd: task.worktree_path || task.cwd, sandbox: task.sandbox, model: task.model }),
      "--resume", task.thread_id,
    ];
  }

  launchArgs({ args }) {
    return args;
  }

  start(target, args, options) {
    return spawnProcess(target.cmd, [...target.prefixArgs, ...args], options);
  }

  toEvents(line) {
    const parsed = JSON.parse(line);
    if (!parsed || typeof parsed !== "object" || typeof parsed.type !== "string") {
      throw new Error("invalid devin event");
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
    return command.includes("devin-exec-shim") || command.includes("devin.exe");
  }
}

export const runner = new DevinRunnerAdapter();
export default runner;
