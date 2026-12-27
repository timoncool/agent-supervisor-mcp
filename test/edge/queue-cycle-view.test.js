import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { cycleStage, liveCapacity, queueCycle } from "../../src/interface/web/queue-cycle.js";

const id = "A-1", worker = "worker-1", policy = "b".repeat(64), contract = "a".repeat(64);
const base = { version: 1, id, worker, policy, contract, run: 2, returns: 1, errors: 0, phase: "review" };
const task = { id, cwd: resolve("project"), worker_id: worker, status: "done", run: 2,
  admission: { brief_sha256: contract }, result: { workerId: worker, run: 2 } };
const row = { id, worker_id: worker, status: "done", run_count: 2 };

test("show only current owner receipts and never send raw diagnostics or tokens", () => {
  const stage = fields => cycleStage({ ...base, ...fields }, policy, task, row, true, 100);
  for (const change of [{ id: "B" }, { contract: "a" }, { run: 1 }, { worker: "wrong" }, { phase: "landed" },
    { phase: "bad" }, { policy: "" }, { returns: -1 }]) assert.equal(stage(change), null);
  for (const status of ["landed", "unknown", "running"]) {
    assert.equal(cycleStage(base, policy, task, { ...row, status }, true), null);
  }
  assert.equal(stage({}).stage, "reviewQueued");
  assert.equal(stage({step:"checkpoint"}).stage, "reviewQueued");
  assert.equal(stage({token:"internal",step:"checkpoint"}).stage, "checkpoint");
  assert.equal(stage({token:"internal",step:"review"}).stage, "review");
  assert.equal(stage({token:"internal",step:"checkpoint",phase:"repair"}).stage, "repair");
  assert.equal(stage({ token: "secret", phase: "repair" }).stage, "repair");
  assert.equal(stage({ phase: "publish" }).stage, "publishQueued");
  for (const [phase, stage] of [["review","reviewQueued"],["repair","repairQueued"],["diagnose","diagnoseQueued"],
    ["prepare","prepareQueued"],["publish","publishQueued"],["held","held"],["escalated","escalated"],["observing","pickup"]]) {
    const paused = cycleStage({ ...base, phase, token:"old-intent" }, policy, task, row, false);
    assert.equal(paused.stage, stage);
    assert.equal(paused.next, phase);
  }
  const retry = stage({ after: 101, errors: 1, phase: "prepare", reason: "target_changed:secret", token: "secret" });
  assert.equal(retry.stage, "retry");
  assert.equal(retry.next, "prepare");
  assert.equal(retry.problem, "target_changed");
  assert(!JSON.stringify(retry).includes("secret"));
});

test("queue, policy, session and capacity are scoped; bypass neither stale runs nor dispatcher downtime", () => {
  const dir = resolve("queues"), file = "case.json", queue = join(dir, file);
  const hash = b => createHash("sha256").update(b).digest("hex");
  const entry = { file, queue: { name: "case" }, dispatcher: true };
  const wake = Buffer.from('{"enabled": true,"epoch":42}');
  const trust = Buffer.from(JSON.stringify({ version: 1, mode: "auto", queue, versionHash: hash(wake),
    roots: [{ session_id: "test", policy_revision: 2, cwd: task.cwd }] }));
  const docs = {
    [file + ".automation"]: trust, [file + ".wake.json"]: wake,
    [id + ".json"]: Buffer.from(JSON.stringify({ ...base, policy: hash(trust), phase: "repair" })),
    [file + ".capacity"]: Buffer.from(JSON.stringify({ version: 1, queue, name: "case", override: { workers: 100, pools: {} } }))
  };
  const io = { plainDirectory: path => path === queue + ".cycle", sameRoot: (a, b) => a === b,
    documentBytes: (_, name) => docs[name] };
  const w = { id: worker, run_count: 2, session_id: "test", session_policy_revision: 2, project_root: task.cwd };
  const view = queueCycle(entry, dir, io);
  assert.equal(view(task, row, w).cycle.stage, "repairQueued");
  assert.equal(view(task, row, { ...w, session_policy_revision: 3 }), row);
  assert.equal(view({ ...task, id: "../B" }, row, w), row);
  assert.equal(view(task, row, { ...w, landed_head: "already" }), row);
  assert.equal(liveCapacity(entry, dir, io), 100);
  assert.equal(liveCapacity({ ...entry, queue: { name: "other" } }, dir, io), null);
  const later = view({ ...task, status: "running" }, { ...row, run_count: 3 }, { ...w, run_count: 3 });
  assert.equal(later.cycle.stage, "pickup");
  docs[file + ".wake.json"] = Buffer.from('{"enabled": false,"epoch":42}');
  const paused = queueCycle(entry, dir, io);
  assert.equal(paused.paused, true);
  assert.equal(paused(task, row, w).cycle.stage, "repairQueued");
  assert.equal(paused(task, row, w).cycle.next, "repair");
  docs[file + ".wake.json"] = Buffer.from('{"enabled": false,"epoch":43}');
  assert.equal(queueCycle(entry, dir, io), null);
});
