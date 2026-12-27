import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { test } from "node:test";
import { dispatchArgs, fakeCodex, makeRepo, repoRoot, waitFor, waitForRunHostExit, withMcp } from "./helpers.js";

const cli = join(repoRoot, "src", "interface", "bin", "cli.js");

function invoke(env, ...args) {
  const result = spawnSync(process.execPath, [cli, ...args], { env: { ...process.env, ...env }, encoding: "utf8", windowsHide: true });
  if (result.error) throw result.error;
  return result;
}

// stderr may also carry Node's own warnings (node:sqlite is experimental on 22).
const refusal = (result) => JSON.parse(result.stderr.split("\n").find((line) => line.startsWith("{")));

test("CLI validates arguments, accepts both sources, and preserves MCP text and error status", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "supervisor-cli-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { SUPERVISOR_HOME: home, AGENT_SUPERVISOR_NO_UPDATE_CHECK: "1" };

  const poll = invoke(env, "poll_workers");
  assert.equal(poll.status, 0, poll.stderr || poll.stdout);
  assert.deepEqual(JSON.parse(poll.stdout).workers, []);

  const wait = invoke(env, "wait_workers", "--args", '{"task_ids":["missing"],"timeout_ms":1000}');
  assert.doesNotMatch(wait.stderr, /TypeError/);
  assert.equal(wait.status, 0, wait.stderr || wait.stdout);
  assert.deepEqual(JSON.parse(wait.stdout).missing_ids, ["missing"]);

  const unknown = invoke(env, "nope");
  assert.equal(unknown.status, 2);
  assert.equal(unknown.stdout, "", "the CLI's own refusals stay off stdout");
  assert.deepEqual(refusal(unknown), { error: "unknown_tool" });

  const extra = invoke(env, "poll_workers", "--args", '{"unexpected":true}');
  assert.equal(extra.status, 2);
  const refused = refusal(extra);
  assert.equal(refused.error, "invalid_arguments");
  assert.match(refused.message, /unexpected/);

  const exact = invoke(env, "land_worker", "--strict-args", '{"task_id":"missing","checkpoint_run":1}');
  assert.equal(exact.status, 1, exact.stderr || exact.stdout);
  assert.equal(JSON.parse(exact.stdout).error, "task_not_found");
  const downgrade = invoke(env, "land_worker", "--strict-args", '{"task_id":"missing","unchecked":true}');
  assert.equal(downgrade.status, 2);
  assert.equal(refusal(downgrade).error, "invalid_arguments");

  const args = { task_id: "missing" };
  const argsFile = join(home, "tool args.json");
  await writeFile(argsFile, JSON.stringify(args));
  const missing = invoke(env, "get_worker", "--args-file", argsFile);
  assert.equal(missing.status, 1);
  await withMcp(env, async ({ client }) => {
    const response = await client.callTool({ name: "get_worker", arguments: args });
    assert.equal(response.isError, true);
    assert.equal(missing.stdout, `${response.content[0].text}\n`);
  });

  const help = invoke(env, "get_worker", "--help");
  assert.equal(help.status, 0);
  assert.match(help.stdout, /get_worker: One worker/);
  assert.match(help.stdout, /Arguments: task_id, include/);

  const leadingHelp = invoke(env, "--help", "get_worker");
  assert.equal(leadingHelp.status, 0);
  assert.equal(leadingHelp.stdout, help.stdout);

  const unknownHelp = invoke(env, "--help", "nope");
  assert.equal(unknownHelp.status, 2);
  assert.deepEqual(refusal(unknownHelp), { error: "unknown_tool" });
});

test("CLI probe reads show per-command output tails and the full run log path", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "supervisor-cli-probe-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "source");
  await mkdir(cwd);
  const home = join(root, "store");
  const env = {
    SUPERVISOR_HOME: home, AGENT_SUPERVISOR_NO_UPDATE_CHECK: "1",
    CODEX_BIN: fakeCodex, FAKE_CODEX_SCENARIO: "failing-command"
  };
  const args = { cwd, workspace: { kind: "scratch" }, owned_paths: [], probe_commands: ["npm test", "echo done"] };
  const started = invoke(env, "preflight_worker", "--args", JSON.stringify(args));
  assert.equal(started.status, 0, started.stderr || started.stdout);
  const receipt = JSON.parse(started.stdout);
  assert.equal(receipt.preflight.status, "running");
  assert.ok(isAbsolute(receipt.run_log));

  await withMcp(env, async ({ call }) => {
    await waitFor(call, receipt.id, (task) => task.exit_code !== null);
  });
  await waitForRunHostExit(home, receipt.id);

  const checked = invoke(env, "get_worker", "--args", JSON.stringify({ task_id: receipt.id, include: ["preflight"] }));
  assert.equal(checked.status, 0, checked.stderr || checked.stdout);
  const verdict = JSON.parse(checked.stdout);
  assert.equal(verdict.run_log, receipt.run_log);
  const outputs = Object.fromEntries(verdict.probes.map((probe) => [probe.command, probe.output_tail]));
  const log = await readFile(verdict.run_log, "utf8");
  const fullOutput = `${"line\n".repeat(80)}npm ERR! Test failed.  See above for more details.\n`;
  assert.ok(log.includes(JSON.stringify(fullOutput)));
  assert.equal(outputs["npm test"], fullOutput.trimEnd().split("\n").slice(-40).join("\n"));
  assert.equal(outputs["echo done"], "done");
});

// A CLI call is its whole process: a side turn cannot outlive it the way it
// outlives an MCP call, so the ask stops the turn and says why.
test("CLI ask_worker stops its side turn at the budget or on Ctrl+C instead of hanging", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "supervisor-cli-ask-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const { dir: repo } = await makeRepo(join(home, "repo"));
  const env = { SUPERVISOR_HOME: home, AGENT_SUPERVISOR_NO_UPDATE_CHECK: "1", CODEX_BIN: fakeCodex };
  let worker;
  await withMcp(env, async ({ call }) => {
    const created = await call("create_worker", dispatchArgs("ask-cli", repo));
    worker = await waitFor(call, created.id, (task) => task.exit_code === 0 && Boolean(task.thread_id));
  });
  await waitForRunHostExit(home, worker.id);
  const hang = { ...env, FAKE_CODEX_SCENARIO: "side-chat-hang" };

  // The fork ignores SIGTERM too, so the call only ends because it is killed.
  const startedAt = Date.now();
  const timedOut = spawnSync(process.execPath, [cli, "ask_worker", "--args", JSON.stringify({ task_id: worker.id, question: "q", timeout_ms: 1000 })],
    { env: { ...process.env, ...hang, FAKE_CODEX_IGNORE_SIGTERM: "1" }, encoding: "utf8", timeout: 30000, windowsHide: true });
  assert.equal(timedOut.status, 0, timedOut.stderr || timedOut.stdout);
  assert.ok(Date.now() - startedAt < 20000, "the call ends with its budget, not with the 10-minute turn limit");
  const answer = JSON.parse(timedOut.stdout);
  assert.equal(answer.timed_out, true);
  assert.equal(answer.turn.status, "timed_out");
  assert.match(answer.next_step, /larger timeout_ms/);

  // Windows has no SIGINT to send to a child process.
  if (process.platform === "win32") return;
  const child = spawn(process.execPath, [cli, "ask_worker", "--args", JSON.stringify({ task_id: worker.id, question: "q2", fresh: true, timeout_ms: 60000 })],
    { env: { ...process.env, ...hang }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)));
  setTimeout(() => child.kill("SIGINT"), 1500);
  const killer = setTimeout(() => child.kill("SIGKILL"), 20000);
  const code = await exited;
  clearTimeout(killer);
  assert.equal(code, 0, stderr);
  assert.match(stderr, /interrupted/);
  const stopped = JSON.parse(stdout);
  assert.equal(stopped.timed_out, false);
  assert.equal(stopped.turn.status, "stopped");
});

// A tool that does not stop on the abort: a wait whose 10-second poll sleep
// outlasts both the second Ctrl+C and the SIGTERM grace.
test("CLI exits at once on a second Ctrl+C and 7 seconds after SIGTERM", { skip: process.platform === "win32" && "Windows has no SIGINT or SIGTERM to send to a child process" }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "supervisor-cli-signal-"));
  const { dir: repo } = await makeRepo(join(home, "repo"));
  const env = { ...process.env, SUPERVISOR_HOME: home, AGENT_SUPERVISOR_NO_UPDATE_CHECK: "1", CODEX_BIN: fakeCodex, FAKE_CODEX_SCENARIO: "hang" };
  const created = JSON.parse(spawnSync(process.execPath, [cli, "create_worker", "--args", JSON.stringify(dispatchArgs("signal-cli", repo))], { env, encoding: "utf8" }).stdout);
  t.after(async () => {
    spawnSync(process.execPath, [cli, "cancel_worker", "--args", JSON.stringify({ task_id: created.id })], { env });
    await waitForRunHostExit(home, created.id).catch(() => {});
    await rm(home, { recursive: true, force: true });
  });
  const slowWait = JSON.stringify({ task_ids: [created.id], timeout_ms: 60000, allow_long_wait: true, poll_ms: 10000 });
  async function exitAfter(signals) {
    const child = spawn(process.execPath, [cli, "wait_workers", "--args", slowWait], { env, stdio: "ignore" });
    const startedAt = Date.now();
    for (const [signal, at] of signals) setTimeout(() => child.kill(signal), at);
    const killer = setTimeout(() => child.kill("SIGKILL"), 20000);
    const code = await new Promise((resolve) => child.on("exit", resolve));
    clearTimeout(killer);
    return { code, ms: Date.now() - startedAt };
  }
  const twice = await exitAfter([["SIGINT", 1500], ["SIGINT", 2000]]);
  assert.equal(twice.code, 130);
  assert.ok(twice.ms < 6000, `exited after ${twice.ms} ms`);
  const terminated = await exitAfter([["SIGTERM", 1000]]);
  assert.equal(terminated.code, 143);
  assert.ok(terminated.ms >= 7500, `exited after ${terminated.ms} ms`);
});
