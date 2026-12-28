import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runtimeEnv } from "../runtime-env.mjs";
import { budget, routePool } from "../queue-capacity.mjs";

test("four provider routes keep models, tool boundaries and return identity", async t => {
  const home = mkdtempSync(join(tmpdir(), "providers-"));
  const before = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!Object.hasOwn(before, key)) delete process.env[key];
    Object.assign(process.env, before);
    rmSync(home, { recursive: true, force: true });
  });
  mkdirSync(join(home, "catalogs"));
  writeFileSync(join(home, "config.toml"), '[model_providers.deepseek]\nname = "deepseek"\n');
  for (const p of ["deepseek", "qwen-local"]) {
    writeFileSync(join(home, "catalogs", p + ".json"), JSON.stringify({ models: [{ slug: "test" }] }));
  }
  Object.assign(process.env, runtimeEnv(), { CODEX_HOME: home, QWEN_CODEX_HOME: home,
    SUPERVISOR_CODEX_JS: process.execPath, DEVIN_BIN: process.execPath, SUPERVISOR_HOME: home });
  // Force the checked-in adapters, even on a workstation with its own settings.
  const { fileURLToPath } = await import("node:url");
  for (const name of ["devin", "qwen"]) {
    process.env["AGENT_SUPERVISOR_RUNNER_" + name.toUpperCase()] =
      fileURLToPath(new URL("../" + name + "-runner.mjs", import.meta.url));
  }
  const { loadRunner } = await import("../../src/runners/registry.js");
  const queue = { provider_limits: { codex: 4, devin: 1, qwen: 1, deepseek: 2 }, tasks: [
    { runner: "codex", model: "model-a" }, { runner: "devin", model: "swe-2-1-medium" },
    { runner: "qwen", model: "qwen-local/test" }, { runner: "codex", model: "deepseek/test" }
  ] };
  const { limits, workers } = budget(queue, { workers: 8, pools: {} });
  assert.equal(workers, 8);
  assert.deepEqual(queue.tasks.map(row => routePool(row, limits)), ["codex", "devin", "qwen", "deepseek"]);
  for (const { runner, model } of queue.tasks) {
    const adapter = await loadRunner(runner);
    const request = { model, sandbox: "workspace-write", cwd: home, thread_id: "return-to-this-thread",
      reasoningEffort: "medium", reasoning_effort: "medium" };
    const first = adapter.startArgs(request);
    const next = adapter.resumeArgs(request);
    assert.ok(!first.includes(request.thread_id) && next.includes(request.thread_id));
    for (const args of [first, next]) {
      assert.ok(args.some(x => x.includes("workspace-write")));
      if (model.includes("/")) {
        const [provider, slug] = model.split("/");
        assert.ok(args.includes('model_provider="' + provider + '"'));
        assert.ok(args.some(x => x.includes("/catalogs/" + provider + ".json")));
        assert.ok(args.includes(slug) || args.includes('model="' + slug + '"'));
      } else assert.ok(args.includes(model));
    }
    if (runner === "devin" || runner === "qwen") assert.equal(adapter.capabilityPreflight().ok, true);
    if (runner === "devin") {
      assert.ok(adapter.startArgs({ ...request, sandbox: "read-only" }).includes("read-only"));
      assert.ok(!first.includes("dangerous"));
    }
    if (runner === "qwen") {
      assert.throws(() => adapter.startArgs({ ...request, sandbox: "invalid" }));
      const args = adapter.launchArgs({ args: next, record: request, writableRoots: [home] });
      assert.deepEqual(args.slice(-2), [request.thread_id, "-"]);
      assert.ok(args.includes("sandbox_workspace_write.network_access=false"));
    }
  }
});
