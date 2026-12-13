import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadRunner } from "../../src/runners/registry.js";

const allowPackages = "AGENT_SUPERVISOR_ALLOW_RUNNER_PACKAGES";

function setEnv(t, name, value) {
  const original = process.env[name];
  t.after(() => {
    if (original === undefined) delete process.env[name];
    else process.env[name] = original;
  });
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function runnerSource(name, target) {
  return `
    export const runner = {
      name: ${JSON.stringify(name)},
      capabilities: {
        os_sandbox: false,
        resume: false,
        side_chat: false,
        tool_guard: false,
        structured_report: false,
        native_goal: false,
      },
      resolveTarget() { return ${JSON.stringify(target)}; },
      capabilityPreflight() {},
      startArgs() {},
      launchArgs() {},
      toEvents() {},
      parseEvent() {},
      cancelChild() {},
      cancelPid() {},
      ownsPid() {},
    };
  `;
}

async function installRunnerPackage(t) {
  const name = `registry-package-${randomBytes(6).toString("hex")}`;
  const modules = fileURLToPath(new URL("../../node_modules/", import.meta.url));
  const directory = join(modules, `agent-supervisor-runner-${name}`);
  await mkdir(modules, { recursive: true });
  await mkdir(directory);
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "package.json"), JSON.stringify({ exports: "./index.mjs" }));
  await writeFile(join(directory, "index.mjs"), runnerSource(name, "package-fixture"));
  return name;
}

test("an unknown runner requires a file or package opt-in", async (t) => {
  setEnv(t, allowPackages);
  setEnv(t, "AGENT_SUPERVISOR_RUNNER_REGISTRY_UNKNOWN");
  await assert.rejects(loadRunner("registry-unknown"), {
    code: "runner_unknown",
    message: /set AGENT_SUPERVISOR_RUNNER_REGISTRY_UNKNOWN to a runner file.*AGENT_SUPERVISOR_ALLOW_RUNNER_PACKAGES=1.*Built in: codex, claude/,
  });
});

test("loads the runner file named by the environment", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "runner-registry-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "runner.mjs");
  await writeFile(file, runnerSource("registry-external", "registry-fixture"));
  setEnv(t, "AGENT_SUPERVISOR_RUNNER_REGISTRY_EXTERNAL", file);
  const runner = await loadRunner("registry-external");
  assert.equal(runner.name, "registry-external");
  assert.equal(runner.resolveTarget(), "registry-fixture");
});

test("loads built-in codex without an external file", async () => {
  assert.equal((await loadRunner("codex")).name, "codex");
});

test("loads an installed runner package only with an explicit opt-in", async (t) => {
  const name = await installRunnerPackage(t);
  setEnv(t, allowPackages);
  await assert.rejects(loadRunner(name), {
    code: "runner_unknown",
    message: /AGENT_SUPERVISOR_ALLOW_RUNNER_PACKAGES=1/,
  });

  process.env[allowPackages] = "1";
  const runner = await loadRunner(name);
  assert.equal(runner.name, name);
  assert.equal(runner.resolveTarget(), "package-fixture");
});

test("an explicit runner file wins over an installed package even with opt-in", async (t) => {
  const name = await installRunnerPackage(t);
  const directory = await mkdtemp(join(tmpdir(), "runner-registry-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "runner.mjs");
  await writeFile(file, runnerSource(name, "file-fixture"));
  setEnv(t, allowPackages, "1");
  setEnv(t, `AGENT_SUPERVISOR_RUNNER_${name.toUpperCase().replace(/-/g, "_")}`, file);

  assert.equal((await loadRunner(name)).resolveTarget(), "file-fixture");
});
