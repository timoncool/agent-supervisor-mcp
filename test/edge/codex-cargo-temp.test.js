import test from "node:test";
import assert from "node:assert/strict";
import { CodexRunnerAdapter } from "../../src/runners/codex/adapter.js";

const root = "F:\\data\\build-cache";
const command = "cargo test --offline --locked --target-dir F:/data/build-cache -p example --lib";
const record = { sandbox: "workspace-write", guard_policy: { writableRoots: [root] }, acceptance: [command] };
function launch(task, writableRoots = [root], args = ["exec", "-"]) {
  return new CodexRunnerAdapter().launchArgs({ args, record: task, outputSchema: false, writableRoots });
}
const overrides = args => args.filter(arg => arg.startsWith("shell_environment_policy.set."));
test("Cargo on Windows uses an already approved temp directory for link.exe on start and resume", () => {
  const expected = process.platform === "win32" ? ["TMP", "TEMP", "TMPDIR"].map(key =>
    "shell_environment_policy.set." + key + "=" + JSON.stringify(root)) : [];
  for (const args of [["exec", "-"], ["exec", "resume", "thread", "-"]]) {
    const result = launch(record, [root], args);
    assert.deepEqual(overrides(result), expected);
    assert.equal(result.at(-1), "-");
    assert.deepEqual(result.filter(a => a.startsWith("sandbox_workspace_write.writable_roots=")),
      ["sandbox_workspace_write.writable_roots=" + JSON.stringify([root])]);
  }
});
test("never infer temp permissions from commands, implicit caches or another target", () => {
  for (const task of [{ ...record, sandbox: "read-only" }, { ...record, guard_policy: {} },
    { ...record, acceptance: ["npm test"] }, { ...record, acceptance: [command.replace("cache","other")] },
    { ...record, acceptance: ["echo " + command] }, { ...record, acceptance: [command.replace("cache", "cache/sub")] }
  ]) assert.deepEqual(overrides(launch(task)), []);
  assert.deepEqual(overrides(launch(record, [])), []);
});

test("a mixed Cargo suite cannot pick either approved cache as temporary storage", () => {
  const roots = [root, root + "-other"];
  const task = { ...record, guard_policy: { writableRoots: roots },
    acceptance: [command, { command: command.replace("build-cache", "build-cache-other") }] };
  for (const args of [["exec", "-"], ["exec", "resume", "thread", "-"]]) {
    assert.deepEqual(overrides(launch(task, roots, args)), []);
  }
});
