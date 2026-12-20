import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// paths.js reads CODEX_HOME once at import, so the config the runner sees is
// written before the adapter is loaded.
const home = mkdtempSync(join(tmpdir(), "codex-home-"));
writeFileSync(join(home, "config.toml"), [
  "[model_providers.deepseek]",
  'base_url = "https://example.invalid"',
  "[model_providers]",
  'local = { base_url = "http://127.0.0.1:1" }',
  ""
].join("\n"));
mkdirSync(join(home, "catalogs"));
writeFileSync(join(home, "catalogs", "deepseek.json"), "{\"models\":[]}");
process.env.CODEX_HOME = home;
const { CodexRunnerAdapter, modelArgs } = await import("../../src/runners/codex/adapter.js");
const { configuredModelProviders } = await import("../../src/runners/codex/mcp-config.js");

test("providers are read from model_providers tables, sub-tables and inline entries", () => {
  const names = configuredModelProviders([
    "[model_providers]",
    'inline = { base_url = "x" }',
    'dotted.base_url = "x"',
    "[model_providers.custom.http_headers]",
    'a = "b"',
    '[model_providers."quoted"]',
    "[mcp_servers.other]",
    'not_a_provider = "x"',
    "[model_providers]",
    'again = { base_url = "x" }',
    "[[profiles]]",
    'name = "not a provider either"'
  ].join("\n"));
  assert.deepEqual([...names].sort(), ["again", "custom", "dotted", "inline", "quoted"]);
});

test("a configured provider prefix selects that provider; any other slash stays in the model name", () => {
  const providers = new Set(["deepseek"]);
  assert.deepEqual(modelArgs("deepseek/deepseek-flash", "--model", { providers, home: join(home, "none") }), ["-c", 'model_provider="deepseek"', "--model", "deepseek-flash"]);
  assert.deepEqual(modelArgs("qwen/qwen3-coder", "--model", { providers }), ["--model", "qwen/qwen3-coder"]);
  assert.deepEqual(modelArgs("openai/gpt-6.2-sol", "--model", { providers: new Set(), home: join(home, "none") }), ["-c", 'model_provider="openai"', "--model", "gpt-6.2-sol"]);
  assert.deepEqual(modelArgs("gpt-6.2-sol", "--model", { providers }), ["--model", "gpt-6.2-sol"]);
  assert.deepEqual(modelArgs(null), []);
});

test("a provider catalog in CODEX_HOME/catalogs is passed only for that provider", () => {
  const withCatalog = modelArgs("deepseek/deepseek-flash");
  const catalogArg = withCatalog[withCatalog.indexOf('model_provider="deepseek"') + 2];
  assert.match(catalogArg, /^model_catalog_json=".*catalogs\/deepseek\.json"$/);
  assert.equal(modelArgs("local/model-x").some((arg) => arg.startsWith("model_catalog_json")), false);
});

test("start, resume and side-chat arguments carry the provider from the Codex config", () => {
  const runner = new CodexRunnerAdapter();
  const startOptions = { cwd: "/repo", sandbox: "workspace-write", model: "deepseek/deepseek-flash", skipGitRepoCheck: false };
  const start = runner.startArgs({ ...startOptions, reasoningEffort: "max" });
  assert.ok(start.includes('model_provider="deepseek"'));
  assert.equal(start[start.indexOf("--model") + 1], "deepseek-flash");
  assert.ok(start.includes('model_reasoning_effort="max"'));
  assert.ok(runner.startArgs({ ...startOptions, reasoningEffort: "xhigh" }).includes('model_reasoning_effort="xhigh"'));
  const resume = runner.resumeArgs({ sandbox: "workspace-write", model: "deepseek/deepseek-flash", reasoning_effort: "high", thread_id: "t-1" });
  assert.ok(resume.includes('model_provider="deepseek"'));
  const side = runner.forkSideArgs({ forkThreadId: null, workerThreadId: "t-1", model: "deepseek/deepseek-flash" });
  assert.ok(side.includes('model_provider="deepseek"'));
  const plain = runner.startArgs({ ...startOptions, model: "qwen/qwen3-coder", reasoningEffort: "high" });
  assert.equal(plain.some((arg) => arg.startsWith("model_provider=")), false);
  assert.equal(plain[plain.indexOf("--model") + 1], "qwen/qwen3-coder");
});
