// Manual: copy this script to the base revision for a same-machine comparison.
import assert from "node:assert/strict";
import { reworkFlow } from "../../src/app/queue-rework-flow.js";

const cwd = "/fixture";
const tasks = Array.from({ length: 700 }, (_, i) => ({
  id: "job-" + i, cwd, owned_paths: ["src/" + i], read_paths: [], runner: "codex",
  ...(i < 300 ? { status: "done", result: { workerId: "w-" + i, run: 1 } } : { status: "pending" })
}));
const queue = { tasks, provider_limits: { codex: 32 }, maxAwaitingLead: 32 };
const facts = {
  session_id: "fixture", sessions: [{ id: "fixture", policy_revision: 0 }],
  workers: tasks.slice(0, 300).map((t, i) => ({ id: "w-" + i, worker: "codex", run_count: 1, session_id: "fixture",
    session_policy_revision: 0, project_root: cwd, base_commit: "a".repeat(40), status: "completed", exit_code: 0, claimed: 0,
    acceptance: '["check"]', acceptance_results: '{"run":1,"status":"passed","passed":true,"checks":[{"command":"check","exit_code":0}]}' })),
  events: Array.from({ length: 2000 }, (_, i) => ({ id: i + 1, task_id: "w-" + i % 300, seq: i + 1,
    run_id: "run-w-" + i % 300 + "-1", event_type: "progress" })),
  slots: { free: 32, parkedLimit: 32 }, bases: [], excluded: [], claims: [], resources: [], integrations: [], followups: []
};
const times = [];
for (let i = 0; i < 6; i++) {
  const start = performance.now();
  const flow = reworkFlow(queue, facts);
  if (i) times.push(performance.now() - start);
  assert.equal(flow.free, 32);
  assert.equal(flow.awaiting.length, 300);
  assert.equal(flow.reservations.length, 300);
}
console.log("queue snapshot", { median_ms: +times.sort((a, b) => a - b)[2].toFixed(2) });
