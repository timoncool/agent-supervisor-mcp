import { once } from "node:events";
import { closeSync, existsSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { runSync, SHARED_CONSOLE_ENV, spawnProcess } from "../infra/process.js";
import { failedStart, RUN_HOST_STARTUP_TIMEOUT_MS } from "./run-state.js";

// On Windows the run host must share this process's hidden console and live
// outside the job that ends this process's children: `start /b` gives both.
// That path has no IPC channel, so the job and the startup answer are files.
export async function startHostInSharedConsole(job, hostLogPath) {
  const base = hostLogPath.replace(/\.host\.log$/, "");
  const jobPath = `${base}.job.json`;
  const ackPath = `${base}.ack.json`;
  const pidPath = `${jobPath}.pid`;
  const entry = fileURLToPath(new URL("../run-host/entry.js", import.meta.url));
  for (const path of [process.execPath, entry, jobPath, ackPath]) {
    if (/[%&^|<>"]/.test(path)) {
      return failedStart(job.record, `run host cannot launch: path contains a cmd.exe special character (% & ^ | < > "): ${path}`);
    }
  }
  rmSync(ackPath, { force: true });
  writeFileSync(jobPath, JSON.stringify(job));
  const line = `/d /c start "" /b "${process.execPath}" "${entry}" --run-host --job-file "${jobPath}" --ack-file "${ackPath}"`;
  let hostLogFd;
  try {
    hostLogFd = openSync(hostLogPath, "a");
  } catch (error) {
    rmSync(jobPath, { force: true });
    return failedStart(job.record, `cannot open run host log ${hostLogPath}: ${error.message}`);
  }
  let launched;
  try {
    const launcher = spawnProcess(process.env.ComSpec || "cmd.exe", [line], {
      stdio: ["ignore", hostLogFd, hostLogFd],
      // The host and its children read this once at import and spawn without windowsHide
      // to share this hidden console; it also reaches the worker's environment harmlessly.
      env: { ...process.env, [SHARED_CONSOLE_ENV]: "1" },
      windowsVerbatimArguments: true,
      windowsHide: true
    });
    launched = once(launcher, "spawn");
    launcher.unref();
  } finally {
    closeSync(hostLogFd);
  }
  const deadline = Date.now() + RUN_HOST_STARTUP_TIMEOUT_MS;
  try {
    await launched;
  } catch (error) {
    rmSync(jobPath, { force: true });
    return failedStart(job.record, `run host launcher failed: ${error.message}`);
  }

  const outcome = await waitForHostAnswer({ ackPath, pidPath, deadline });
  if ("answer" in outcome) return outcome.answer;
  if ("unreadable" in outcome) {
    return failedStart(job.record, `run host answer unreadable (${outcome.unreadable}); host log: ${hostLogPath}`);
  }
  if ("dead" in outcome) {
    rmSync(jobPath, { force: true });
    rmSync(pidPath, { force: true });
    return failedStart(job.record, `run host ${outcome.dead} exited before it answered; host log: ${hostLogPath}`);
  }
  return failedStart(job.record, `run host startup timed out; ${abandonLateHost(jobPath)}; host log: ${hostLogPath}`);
}

export async function waitForHostAnswer({ ackPath, pidPath, deadline, isAlive = pidAlive, pollMs = 100 }) {
  while (Date.now() < deadline) {
    let hasAnswer = existsSync(ackPath);
    if (!hasAnswer) {
      let pidText;
      try {
        pidText = readFileSync(pidPath, "utf8");
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      // The PID file can still be empty while the host is creating it.
      if (pidText) {
        const pid = Number(pidText);
        if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`invalid run host pid in ${pidPath}`);
        if (!isAlive(pid)) {
          hasAnswer = existsSync(ackPath);
          if (!hasAnswer) return { dead: pid };
        }
      }
    }
    if (hasAnswer) {
      let contents;
      try {
        contents = readFileSync(ackPath, "utf8");
        return { answer: JSON.parse(contents) };
      } catch (error) {
        return { unreadable: error.message };
      } finally {
        if (contents !== undefined) rmSync(ackPath, { force: true });
      }
    }
    await delay(Math.min(pollMs, deadline - Date.now()));
  }
  return { timedOut: true };
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    if (error.code === "EPERM") return true;
    throw error;
  }
}

// The host claims the job by renaming the job file; whoever renames it first
// owns the start. A host that claimed it after the deadline is killed.
function abandonLateHost(jobPath) {
  try {
    renameSync(jobPath, `${jobPath}.abandoned`);
    rmSync(`${jobPath}.abandoned`, { force: true });
    return "the host never claimed the job";
  } catch (error) {
    if (error.code !== "ENOENT") return `job file could not be withdrawn: ${error.message}`;
  }
  const pidPath = `${jobPath}.pid`;
  let pid;
  try {
    pid = Number(readFileSync(pidPath, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return "the host claimed the job but left no pid";
  }
  rmSync(pidPath, { force: true });
  try {
    runSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", timeout: 5000, windowsHide: true });
    return `the late host ${pid} was stopped`;
  } catch (error) {
    return `the late host ${pid} could not be stopped: ${error.message}`;
  }
}
