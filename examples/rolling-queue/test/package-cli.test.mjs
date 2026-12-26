import "./isolate.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { supervisorRoot, dbPath } from "../../../src/infra/paths.js";
import { createWorkerTool, preflightWorkerTool } from "../../../src/interface/mcp/tools/dispatch.js";
import { preflightFromBrief, workerPayload } from "../brief-tools.mjs";
import { ownerRelease } from "../queue-owner.mjs";

test("queue metadata stays local while dispatch and probe use the package schemas", () => {
  const brief = {
    id: "local", task_id: "local", review_profile: "critical", review_runner: "codex",
    task: "Update the form", title: "Form", goal: { objective: "Update the form" },
    cwd: supervisorRoot, owned_paths: ["form.js"], worker_profile: "standard",
    sandbox: { mode: "workspace-write", network_access: false }, acceptance: { commands: ["node --version"] },
    workspace: { kind: "git_worktree", base_ref: "a".repeat(40) }
  };
  const payload = workerPayload(brief);
  assert.deepEqual(createWorkerTool[1].inputSchema.parse(payload), payload);
  assert.equal(createWorkerTool[1].inputSchema.safeParse(workerPayload({ ...brief, unknown: true })).success, false);
  const probe = preflightFromBrief(brief, ["node --version"]);
  assert.deepEqual(preflightWorkerTool[1].inputSchema.parse(probe), probe);
  assert.equal(dbPath, join(process.env.SUPERVISOR_HOME, "data", "supervisor.sqlite"));
  const release = ownerRelease();
  assert.ok(release["src/infra/paths.js"]);
  assert.ok(release["examples/rolling-queue/queue-owner.mjs"]);
});
