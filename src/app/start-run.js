import "./compose.js";
import { spawnProcess } from "../infra/process.js";
import { upsertTask } from "../infra/store/tasks.js";
import { compileWorkerContext } from "./context-compiler.js";
import { inlineContextFiles } from "../infra/context-files.js";
import { failedStart, MAX_RUN_HOST_PROMPT_BYTES, RUN_HOST_STARTUP_TIMEOUT_MS } from "./run-state.js";
import { startHostInSharedConsole } from "./windows-launch.js";
import { closeSync, openSync } from "node:fs";
import { fileURLToPath } from "node:url";

async function prepareRunContext(job) {
  const delivered = job.record.input_context?.delivered_hash ?? null;
  const compiled = await compileWorkerContext(job.record, { attempt: (job.record.run_count ?? 0) + 1 });
  job.record = {
    ...job.record,
    input_context: {
      ...job.record.input_context,
      context: compiled.sourceRefs,
      source_refs: compiled.sourceRefs,
      content_hash: compiled.contentHash,
      context_snapshot_id: compiled.snapshot.id,
      context_snapshot_tokens: compiled.snapshot.estimated_tokens,
      context_fact_count: compiled.factCount
    }
  };
  // Context files go ahead of the task (the report format stays last), and only
  // when the thread lacks this set: a first run or new files. The run host sets
  // delivered_hash once the worker spawns, so a failed start is retried in full.
  // Environment probes execute the declared commands only. Keep the validated
  // refs, hashes and contracts above, but don't send source twice or claim that
  // a probe delivered the implementation payload.
  const sendFiles = !job.record.guard_policy?.preflight && compiled.contentHash !== delivered;
  const { text: inlined, included } = sendFiles ? await inlineContextFiles(compiled.sourceRefs) : { text: "", included: 0 };
  if (included > 0) job.deliveredHash = compiled.contentHash;
  job.prompt = `${compiled.text}\n\n${inlined ? `${inlined}\n\n` : ""}${job.prompt}\n\nRequired input refs (read-only): ${JSON.stringify(compiled.sourceRefs)}\nRequired contracts: ${JSON.stringify(job.record.input_context.contracts ?? [])}`;
}

// The MCP client may disappear at any point. A detached process owns the
// streams, exit write and acceptance until all three settle; IPC is only a
// startup handshake and never the channel carrying worker results.
export async function startTrackedRun(job) {
  await prepareRunContext(job);
  // Checked on the prompt as sent: handoff, inlined files and task together.
  if (Buffer.byteLength(job.prompt, "utf8") > MAX_RUN_HOST_PROMPT_BYTES) {
    const result = failedStart(job.record, `worker prompt is too large for the detached run host IPC channel (maximum ${MAX_RUN_HOST_PROMPT_BYTES} bytes); reduce the task text or the context files`);
    await upsertTask(result.record);
    return result;
  }
  const hostLogPath = job.logPath.endsWith(".jsonl")
    ? job.logPath.replace(/\.jsonl$/, ".host.log")
    : `${job.logPath}.host.log`;
  if (process.platform === "win32") {
    const started = await startHostInSharedConsole(job, hostLogPath);
    if (!started.ok) await upsertTask(started.record);
    return started;
  }
  let hostLogFd;
  try {
    hostLogFd = openSync(hostLogPath, "a");
  } catch (error) {
    const result = failedStart(job.record, `cannot open run host log ${hostLogPath}: ${error.message}`);
    await upsertTask(result.record);
    return result;
  }
  let host;
  try {
    host = spawnProcess(process.execPath, [fileURLToPath(new URL("../run-host/entry.js", import.meta.url)), "--run-host"], {
      detached: true, stdio: ["ignore", hostLogFd, hostLogFd, "ipc"],
      env: process.env, windowsHide: true
    });
  } finally {
    closeSync(hostLogFd);
  }
  const started = await new Promise((resolveStart) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      host.removeAllListeners("message");
      host.removeAllListeners("exit");
      if (host.connected) host.disconnect();
      host.unref();
      resolveStart(result);
    };
    const timer = setTimeout(() => {
      host.kill();
      finish(failedStart(job.record, "run host startup timed out"));
    }, RUN_HOST_STARTUP_TIMEOUT_MS);
    host.once("message", finish);
    host.once("error", (error) => finish(failedStart(job.record, `run host startup failed: ${error.message}`)));
    host.once("exit", (code) => finish(failedStart(job.record, `run host exited before startup: ${code}`)));
    host.send(job, (error) => {
      if (error) finish(failedStart(job.record, `run host IPC failed: ${error.message}`));
    });
  });
  if (!started.ok) await upsertTask(started.record);
  return started;
}
