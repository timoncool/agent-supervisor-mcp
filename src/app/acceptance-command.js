// Shell transport and bounded diagnostic capture. No task or scheduling state.
import { hideChildConsole, runSync, spawnProcess } from "../infra/process.js";
import { existsSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { dirname, join } from "node:path";
import { findBinaryPath } from "../infra/bin-resolver.js";
import { cargoTestSummary } from "../infra/cargo-freshness.js";

const OUTPUT_TAIL_BYTES = 2000;
const DIAGNOSTIC_WINDOW_BYTES = 64 * 1024;
const KILL_GRACE_MS = 3000;

// A stack trace can push both the failing test and the exception out of the
// report. Reuse part of the same byte budget, without copying arbitrary logs.
function failureHeading(buffer) {
  const lines = stripVTControlCharacters(buffer.toString("utf8")).split(/\r?\n/);
  let test = "";
  let error = "";
  for (const line of lines) {
    const text = line.trim();
    if (/^(?:FAIL(?:ED)?\s|❯ .+ > |test .+ \.\.\. FAILED$)/.test(text)) {
      test = text;
      error = "";
    } else if (!error && /^(?:[\w.]*Error:|error\[E\d+\]:|fatal error:|thread .+ panicked at)/.test(text)) {
      error = text;
    }
  }
  return [test, error].filter(Boolean).map(line => {
    const bytes = Buffer.from(line);
    if (bytes.length <= 320) return line;
    let end = 317;
    while ((bytes[end] & 0xc0) === 0x80) end--;
    return bytes.subarray(0, end).toString("utf8") + "…";
  }).join("\n");
}

function tail(buffer, failed) {
  if (buffer.length <= OUTPUT_TAIL_BYTES) return buffer.toString("utf8").trim();
  let start = buffer.length - OUTPUT_TAIL_BYTES;
  let prefix = "";
  if (failed) {
    const heading = failureHeading(buffer.subarray(-DIAGNOSTIC_WINDOW_BYTES));
    if (heading && !stripVTControlCharacters(buffer.subarray(start).toString("utf8")).includes(heading)) {
      prefix = heading + "\n";
      start += Buffer.byteLength(prefix);
    }
  }
  while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start += 1;
  return prefix + "…" + buffer.subarray(start).toString("utf8").trim();
}

// Kills the command and everything it started. A test runner forks its own
// processes; killing only the shell would leave them running in the
// worktree, where the next git read or land would trip over them.
function killTree(child) {
  if (!child.pid) return;
  if (process.platform === "win32") {
    try {
      runSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", timeout: 5000, windowsHide: true });
    } catch {
      child.kill();
    }
    return;
  }
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    child.kill("SIGTERM");
  }
  setTimeout(() => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // already gone
    }
  }, KILL_GRACE_MS).unref();
}

// cmd.exe and the default POSIX sh report only the last pipeline stage. Use one
// explicit shell contract on every platform, including Windows installations
// where Git's Bash is not on a GUI client's PATH.
function resolveBash(env) {
  if (process.platform !== "win32") {
    if (existsSync("/bin/bash")) return "/bin/bash";
    const found = findBinaryPath("bash", { env });
    if (!found) throw new Error("acceptance requires Bash with pipefail; install Bash or add it to PATH");
    return found;
  }
  const git = findBinaryPath("git", { env });
  const candidates = git ? [
    join(dirname(git), "..", "bin", "bash.exe"),
    join(dirname(git), "..", "usr", "bin", "bash.exe"),
    join(dirname(git), "bash.exe")
  ] : [];
  for (const root of [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA && join(env.LOCALAPPDATA, "Programs")].filter(Boolean)) {
    candidates.push(join(root, "Git", "bin", "bash.exe"));
  }
  const onPath = findBinaryPath("bash", { env });
  // Windows' System32/WindowsApps launchers start WSL, which cannot run
  // the worker's Windows paths and toolchain under the same contract.
  if (onPath && !/[\\/](?:System32|WindowsApps)[\\/]/i.test(onPath)) candidates.push(onPath);
  const bash = candidates.find((candidate) => existsSync(candidate));
  if (!bash) throw new Error("acceptance requires Git for Windows Bash; install Git for Windows or add its bin directory to PATH");
  return bash;
}

// An unquoted local Windows launcher loses its separators in Git Bash.
// Adapt only a literal executable + version flag, never parse a shell line.
// Keep the exact original command in result receipts and ownership guards.
export function acceptanceScript(command, platform = process.platform) {
  // MSYS turns /b into a drive and Bash consumes unquoted backslashes.
  // Only adapt a literal binary comparison, never shell expressions.
  if (platform === "win32") {
    // Preserve the drive and separators of a literal Windows batch launcher.
    // Never reinterpret shell arguments, expansions or command chains.
    const batch = /^cmd(?:\.exe)? \/c ([a-z]:\\(?:[\w.-]+\\)*[\w.-]+\.(?:bat|cmd))$/i.exec(command);
    if (batch && batch[0] === command && !batch[1].split("\\").includes("..")) {
      return "MSYS2_ARG_CONV_EXCL='*' cmd.exe /d /c '" + batch[1] + "'";
    }
    const fc = /^fc\.exe \/b ((?:[a-z]:[\\/])?[\w.-]+(?:[\\/][\w.-]+)*) ((?:[a-z]:[\\/])?[\w.-]+(?:[\\/][\w.-]+)*)$/i.exec(command);
    if (fc && fc[0] === command && !fc.slice(1).some(p => p.split(/[\\/]/).includes(".."))) {
      return `MSYS2_ARG_CONV_EXCL='*' fc.exe /b '${fc[1]}' '${fc[2]}'`;
    }
  }
  if (platform === "win32" &&
      /^\.\\(?:[A-Za-z0-9_.-]+\\)+[A-Za-z0-9_-]+\.cmd --version$/.test(command) &&
      !command.split("\\").includes("..")) return command.replaceAll("\\", "/");
  return command;
}

function spawnAcceptanceShell(cwd, env) {
  const bash = resolveBash(env);
  const shellEnv = { ...env };
  // Non-interactive Bash reads BASH_ENV even with --noprofile/--norc. A
  // user's startup file must not switch off the acceptance failure flags.
  delete shellEnv.BASH_ENV;
  delete shellEnv.ENV;
  // MSYS treats e.g. -DCMAKE_CXX_FLAGS=/utf-8 as a path below Git's
  // installation. Exclude compiler option values, not real path arguments.
  if (process.platform === "win32" && shellEnv.MSYS2_ARG_CONV_EXCL !== "*") {
    shellEnv.MSYS2_ARG_CONV_EXCL = [
      shellEnv.MSYS2_ARG_CONV_EXCL,
      "-DCMAKE_C_FLAGS=/", "-DCMAKE_CXX_FLAGS=/",
      "-DOpenMP_C_FLAGS=/", "-DOpenMP_CXX_FLAGS=/"
    ].filter(Boolean).join(";");
  }
  return spawnProcess(bash, ["--noprofile", "--norc", "-e", "-o", "pipefail", "-s"], {
    cwd,
    env: shellEnv,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: hideChildConsole,
    detached: process.platform !== "win32"
  });
}

export function runOne(command, { cwd, env, timeoutMs, onSpawn }) {
  return new Promise((resolveRun) => {
    const startedAt = Date.now();
    const chunks = [];
    let total = 0;
    let child;
    try {
      child = spawnAcceptanceShell(cwd, env);
    } catch (error) {
      resolveRun({ command, exit_code: null, signal: null, duration_ms: 0, timed_out: false, output_tail: `spawn failed: ${error.message}` });
      return;
    }
    const collect = (chunk) => {
      // Retain a bounded diagnostic window; only the compact report is saved.
      chunks.push(chunk);
      total += chunk.length;
      while (total - chunks[0].length >= DIAGNOSTIC_WINDOW_BYTES && chunks.length > 1) total -= chunks.shift().length;
    };
    const summary = cargoTestSummary(command);
    child.stdout.on("data", chunk => { summary?.add(chunk); collect(chunk); });
    child.stderr.on("data", collect);
    child.stdout.on("error", () => {});
    child.stderr.on("error", () => {});
    let timedOut = false;
    let killed = false;
    let spawnError = null;
    let spawned = false;
    const timer = setTimeout(() => {
      if (killed) return;
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    timer.unref();
    const kill = () => {
      killed = true;
      if (spawned) killTree(child);
    };
    let finished = false;
    const finish = (code, signal) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolveRun({
        command,
        exit_code: code,
        ...summary?.result(),
        signal: signal ?? null,
        duration_ms: Date.now() - startedAt,
        timed_out: timedOut,
        cancelled: killed && !timedOut,
        output_tail: spawnError ? `spawn failed: ${spawnError.message}` : tail(Buffer.concat(chunks), code !== 0)
      });
    };
    child.on("error", (error) => {
      spawnError = error;
      finish(null, null);
    });
    child.on("close", (code, signal) => finish(code, signal));
    child.stdin.on("error", () => {});
    child.once("spawn", () => {
      spawned = true;
      // The shell cannot create pipeline children until this process has
      // registered cancellation. An immediate cancel closes its script input
      // without ever launching the command, avoiding taskkill's startup race.
      if (killed) child.stdin.end();
      else child.stdin.end(`${acceptanceScript(command)}\n`);
    });
    // Register close/error handlers before exposing cancellation. Cancelling
    // before spawn is observed is remembered and applied at the spawn event.
    onSpawn?.(kill);
  });
}
