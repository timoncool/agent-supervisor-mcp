import "./isolate.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { reworkFlow } from "../queue-rework-flow.js";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";

const cwd = "D:/work/project";
const head = "a".repeat(40);
const checkpoint = "b".repeat(40);
const commands = ["node --test unit", "git diff --check"];
const base = (cwd, head) => ({ cwd, head, branch: "main", clean: true, stable: true, held: false });
const pending = (id, extra) => ({ id, status: "pending", cwd, runner: "codex", model: "model",
  owned_paths: ["src/" + id + ".js"], read_paths: ["shared/types"], ...extra });
const done = (id, extra) => ({ ...pending(id), status: "done", result: { workerId: "w-" + id, run: 1 }, ...extra });
const checks = run => ({ run, status: "passed", passed: true,
  checks: commands.map(command => ({ command, exit_code: 0 })) });

function sql(task, run = 1) {
  return { id: task.result.workerId, worker: "codex", run_count: run, session_id: "session",
    session_policy_revision: 0, project_root: task.cwd, base_commit: task.base_ref ?? head,
    status: "completed", phase: null, exit_code: 0, claimed: 0,
    acceptance: JSON.stringify(commands), acceptance_results: JSON.stringify(checks(run)) };
}

function snapshot(...tasks) {
  return {
    queue: { tasks, provider_limits: { codex: 8 }, maxAwaitingLead: 3 },
    facts: { session_id: "session", sessions: [{ id: "session", policy_revision: 0 }],
      slots: { free: 8, parkedLimit: 3 }, bases: [base(cwd, head)], excluded: [],
      workers: tasks.filter(t => t.result).map(t => sql(t)), claims: [], resources: [],
      integrations: [], followups: [], events: [] }
  };
}

function event(task, id, type = "lead.rework", run = 1) {
  const worker = task.result.workerId;
  return { task_id: worker, id, seq: id, run_id: "run-" + worker + "-" + run, actor: "lead",
    event_type: type, payload: JSON.stringify({ type, run, text: "private note" }) };
}

function land(row, target = base(cwd, head), checkout = target, commit = "c".repeat(40)) {
  Object.assign(row, { landed_at: "2026-01-01", landed_head: commit, landed_branch: checkout.branch });
  return { verified: true, reachable: true, worker_id: row.id, run: row.run_count, source: "land_worker",
    head: commit, target_head: target.head, cwd: target.cwd, branch: target.branch };
}

function contract(task, extra) {
  return pending(task.id + "-CONTRACT", { cwd: "D:/checkouts/" + task.id, followup_of: task.result.workerId,
    base_ref: checkpoint, execution_checkpoint: checkpoint, preflight_id: "probe-" + task.id,
    package_hash: "d".repeat(64), inputs: [{ path: "shared/types", hash: "e".repeat(64) }],
    owned_paths: [...task.owned_paths, "repairs/" + task.id], ...extra });
}

function sign(facts, task, child, id) {
  const decision = event(task, id);
  facts.events.push(decision);
  facts.bases.push(base(child.cwd, checkpoint));
  facts.followups.push({ verified: true, fresh: true, worker_id: decision.task_id, run: 1,
    event_id: decision.id, child: structuredClone(child) });
}

test("retained failure: only the owner's exact consumer and checked snapshot can use the edge", () => {
  const parent = done("parent", { status: "landed", landed_head: checkpoint });
  const child = pending("child", { depends_on: [parent.id], owned_paths: parent.owned_paths });
  const sibling = { ...child, id: "sibling" };
  const { queue, facts } = snapshot(parent, child, sibling);
  const row = facts.workers[0];
  land(row, facts.bases[0], facts.bases[0], checkpoint);
  row.acceptance_results = JSON.stringify({ run: 1, status: "failed", passed: false,
    checks: [{ command: commands[0], exit_code: 1 }] });
  const original = structuredClone(row);
  const receipt = { target: head, candidate: structuredClone(child), worker: original,
    commands: createHash("sha256").update(row.acceptance).digest("hex") };
  facts.integrations.push({ ...receipt, verified: true, source: "manual_integration" });
  const allowed = task => reworkFlow(queue, facts).decide(task).canStart;
  assert.equal(allowed(child), false);
  facts.crossFor = (candidate, view, current) => {
    const [worker] = current.workers;
    if (isDeepStrictEqual(candidate, receipt.candidate) && current.bases[0].head === receipt.target &&
        isDeepStrictEqual(worker, receipt.worker) && !current.claims.length &&
        createHash("sha256").update(worker.acceptance).digest("hex") === receipt.commands)
      return new Set([parent.id]);
  };
  assert.equal(allowed(child), true);
  assert.equal(allowed(sibling), false);
  assert.deepEqual(row, original);
  assert.equal(reworkFlow(queue, facts).held[0].reason, "unverified_checks");
  for (const patch of [{ run_count: 2 }, { acceptance: JSON.stringify([...commands].reverse()) },
    { landed_head: head }, { claimed: 1 }]) {
    Object.assign(row, patch);
    assert.equal(allowed(child), false);
    Object.assign(row, original);
  }
  facts.resources.push({ ...child, id: "unrelated" });
  assert.equal(allowed(child), false);
});

test("3/3: D and reserve, not E", () => {
  const a = done("A", { lane: "build", read_paths: ["docs/api", "shared/types"], resources: ["board"] });
  const d = pending("D");
  const reserve = pending("reserve", { status: "deferred", cwd: "/other" });
  const blocked = [
    { read_paths: ["SRC\\a.js"] }, { owned_paths: ["docs/api/index"] }, { owned_paths: ["src"] },
    { owned_paths: ["d:/WORK/PROJECT/src/a.js"] }, { lane: "build" }, { resources: ["board"] },
    { depends_on: "A" }, { depends_on: ["absent"] }, { cwd: cwd + "/src", owned_paths: ["a.js"] }
  ].map((extra, i) => pending("E" + i, extra));
  const { queue, facts } = snapshot(a, done("B"), done("C"), d, reserve, ...blocked);
  facts.bases.push(base("/other", head), base(cwd + "/src", head));
  const before = structuredClone({ queue, facts });
  const flow = reworkFlow(queue, facts);
  assert.deepEqual(flow.pressure, { count: 3, limit: 3, reached: true });
  assert.equal(flow.free, 8);
  assert.deepEqual(flow.awaiting.map(row => row.id), ["A", "B", "C"]);
  assert.equal(flow.decide(d).canStart, true);
  assert.equal(flow.decide(reserve).canLaunchProbe, true);
  for (const e of blocked) assert.equal(flow.decide(e).canProbe, false, e.id);
  assert.equal(flow.decide({ ...blocked[0], read_paths: [] }).canStart, false);
  assert.deepEqual({ queue, facts }, before);
});

test("8/8, 7+probe, restart", () => {
  const d = pending("D");
  const workers = Array.from({ length: 8 }, (_, i) => done("active" + i));
  const { queue, facts } = snapshot(...workers, d);
  for (const row of facts.workers) Object.assign(row, { status: "running", claimed: 1, run_count: 2 });
  const full = reworkFlow(queue, facts);
  assert.equal(full.coding.length, 8);
  assert.deepEqual(full.decide(d), { canProbe: true, canLaunchProbe: false, canStart: false,
    canStartSpec: false, reason: "slots_full" });
  const last = facts.workers.pop();
  queue.tasks.splice(7, 1);
  const probe = { id: "probe", kind: "probe", cwd, owned_paths: ["probe"] };
  facts.claims.push(probe, structuredClone(probe));
  assert.equal(reworkFlow(queue, facts).free, 0);
  const restart = reworkFlow(structuredClone(queue), structuredClone(facts));
  assert.deepEqual(restart.decide(d), full.decide(d));
  assert.equal(restart.reservations.length, 8);
  facts.claims = [];
  assert.equal(reworkFlow(queue, facts).free, 1);
  facts.workers.push(last);
  assert.equal(reworkFlow(queue, facts).free, 0);
  assert.equal(reworkFlow(queue, facts).held[0].reason, "unmatched_worker");
});

test("park, return, limits", () => {
  const a = done("A");
  const d = pending("D");
  const e = pending("E", { read_paths: a.owned_paths });
  const { queue, facts } = snapshot(a, d, e);
  queue.provider_limits.codex = 1;
  facts.slots.parkedLimit = 1;
  const row = facts.workers[0];
  row.acceptance_results = JSON.stringify({ run: 1, status: "running" });
  const claim = { id: a.id, worker_id: row.id, run: 1, kind: "parked" };
  facts.claims.push(claim);
  const parked = reworkFlow(queue, facts);
  assert.equal(parked.parked, 1);
  assert.equal(parked.canPark, false);
  assert.equal(parked.decide(d).canStart, true);
  assert.equal(parked.decide(e).canProbe, false);
  claim.kind = "returning";
  row.acceptance_results = JSON.stringify(checks(1));
  const returning = reworkFlow(queue, facts);
  assert.equal(returning.free, 0);
  assert.equal(returning.coding[0].reason, "returning");
  facts.claims = [{ id: d.id, kind: "starting" }, { id: d.id, kind: "uncertain" }];
  queue.provider_limits.codex = 12;
  assert.equal(reworkFlow(queue, facts).free, 7);
  assert.equal(reworkFlow(queue, facts).decide(d).canProbe, false);
  facts.slots.free = 2;
  assert.equal(reworkFlow(queue, facts).free, 2);
  delete facts.slots.free;
  assert.equal(reworkFlow(queue, facts).free, 0);
});

test("TASK-A, TASK-C, TASK-D r2", () => {
  const a = done("TASK-A"), b = done("TASK-C"), c = done("TASK-D");
  const first = contract(a, { integration_depends_on: ["TASK-B"] });
  const second = contract(b);
  const d = pending("D");
  const blocked = [pending("writer", { owned_paths: ["repairs/TASK-A/change"] }),
    pending("reader", { read_paths: ["repairs/TASK-C"] }),
    pending("dependent", { depends_on: a.id }), pending("old", { read_paths: c.owned_paths })];
  const { queue, facts } = snapshot(a, b, c, first, second, done("TASK-B"), d, ...blocked);
  sign(facts, a, first, 10);
  sign(facts, b, second, 20);
  facts.events.push(event(c, 30));
  const row = facts.workers[2] = sql(c, 2);
  const claim = { id: c.id, kind: "active", worker_id: row.id, run: 2 };
  facts.claims.push(claim, structuredClone(claim));
  row.status = "running";
  const running = reworkFlow(queue, facts);
  assert.equal(running.free, 7);
  assert.deepEqual(running.coding.map(r => [r.worker_id, r.run]), [["w-TASK-D", 2]]);
  assert.deepEqual(running.returned.map(r => [r.id, r.reason, r.event_id]),
    [["TASK-A", "signed_followup", 10], ["TASK-C", "signed_followup", 20]]);
  assert.equal(running.decide(first).canStartSpec, true);
  assert.equal(running.decide(second).canStart, false);
  assert.equal(running.decide(second).canStartSpec, true);
  assert.equal(running.decide(c).canStart, false);
  assert.equal(running.decide(d).canStart, true);
  for (const task of blocked) assert.equal(running.decide(task).canProbe, false);
  facts.claims = [];
  row.status = "completed";
  row.acceptance_results = JSON.stringify({ run: 2, status: "pending" });
  const testing = reworkFlow(queue, facts);
  assert.equal(testing.free, 8);
  assert.equal(testing.testing[0].run, 2);
  row.acceptance_results = JSON.stringify(checks(2));
  facts.workers.push(structuredClone(row));
  facts.events.push(event(c, 99));
  const before = structuredClone({ queue, facts });
  const finished = reworkFlow(queue, facts);
  assert.deepEqual(finished.awaiting.map(item => [item.id, item.run]), [["TASK-D", 2], ["TASK-B", 1]]);
  assert.equal(finished.reservations.filter(r => r.id === "TASK-D").length, 1);
  assert.equal(JSON.stringify(finished).includes("private note"), false);
  assert.deepEqual({ queue, facts }, before);
});

test("seq, replay, holds", () => {
  const a = done("A");
  const { queue, facts } = snapshot(a);
  const old = { ...event(a, 60), seq: 1 };
  const latest = { ...event(a, 5), payload: JSON.stringify({ type: "lead.rework", text: "legacy" }) };
  facts.events = [latest, old, structuredClone(latest), event(a, 90, "lead.note")];
  const flow = reworkFlow(queue, facts);
  assert.equal(flow.returned[0].event_id, 5);
  assert.equal(flow.returned[0].reason, "rework_requested");
  facts.events = [event(a, 1, "lead.note")];
  assert.equal(reworkFlow(queue, facts).awaiting.length, 1);
  facts.events = [event(a, 1, "lead.review_ok")];
  assert.equal(reworkFlow(queue, facts).integrating.length, 1);
  for (const bad of [{ seq: 0 }, { seq: 1 }, { actor: "worker" }, { run_id: "run-A-1" },
    { task_id: "A" }, { id: -1 }, { payload: "{" }, { payload: '{"type":"lead.rework","run":2}' },
    event(a, 7, "lead.hold"), event(a, 7, "lead.escalated"), event(a, 7, "lead.review_ok")]) {
    facts.events = [old, { ...latest, ...bad }];
    const held = reworkFlow(queue, facts);
    assert.equal(held.returned.length, 0);
    assert.equal(held.held.length, 1);
    assert.equal(held.reservations.length, 1);
  }
});

test("revision zero and linked session", () => {
  const a = done("primary"), b = done("service"), other = done("other");
  const { queue, facts } = snapshot(a, b, other);
  facts.linked_session_id = "service-session";
  facts.sessions.push({ id: facts.linked_session_id, policy_revision: 0, task_ids: [b.id] },
    { id: "third", policy_revision: 0, task_ids: [other.id] });
  facts.workers[1].session_id = facts.linked_session_id;
  facts.workers[2].session_id = "third";
  assert.deepEqual(reworkFlow(queue, facts).awaiting.map(r => r.id), [a.id, b.id]);
  facts.workers[1].session_policy_revision = 1;
  assert.deepEqual(reworkFlow(queue, facts).awaiting.map(r => r.id), [a.id]);
  facts.workers[1].session_policy_revision = 0;
  facts.workers[1].session_id = "session";
  assert.deepEqual(reworkFlow(queue, facts).awaiting.map(r => r.id), [a.id]);
  facts.workers[1].session_id = facts.linked_session_id;
  delete facts.sessions[1].task_ids;
  b.session_id = facts.linked_session_id;
  assert.deepEqual(reworkFlow(queue, facts).awaiting.map(r => r.id), [a.id]);
  for (const revision of [-1, 0.5, "0", null, Number.MAX_SAFE_INTEGER + 1]) {
    facts.sessions[0].policy_revision = facts.workers[0].session_policy_revision = revision;
    assert.equal(reworkFlow(queue, facts).awaiting.length, 0);
  }
});

test("detached null exit", () => {
  const a = done("A"), e = pending("E", { read_paths: a.owned_paths });
  const { queue, facts } = snapshot(a, e);
  const row = facts.workers[0];
  row.exit_code = null;
  for (const status of ["pending", "running"]) {
    row.acceptance_results = JSON.stringify({ status, run: 1, supervisor_pid: 123 });
    const flow = reworkFlow(queue, facts);
    assert.equal(flow.testing.length, 1);
    assert.equal(flow.parked, 1);
    assert.equal(flow.free, 8);
    assert.equal(flow.decide(e).canStart, false);
    facts.claims = [{ id: a.id, worker_id: row.id, run: 1, kind: "parked" }];
  }
  row.claimed = 1;
  assert.equal(reworkFlow(queue, facts).testing.length, 0);
  assert.equal(reworkFlow(queue, facts).free, 7);
  row.claimed = 0;
  facts.claims[0].run = 2;
  assert.equal(reworkFlow(queue, facts).testing.length, 0);
  facts.claims = [];
  row.acceptance_results = JSON.stringify(checks(1));
  assert.equal(reworkFlow(queue, facts).awaiting.length, 0);
  row.exit_code = 0;
  assert.equal(reworkFlow(queue, facts).awaiting.length, 1);
});

test("SQL and get_worker", () => {
  const a = done("A");
  const { queue, facts } = snapshot(a);
  const status = { id: a.result.workerId, status: "completed", run_count: 2, session_id: "session",
    project_root: cwd, base_commit: head };
  const result = { task_id: status.id, status: "completed", exit_code: 0,
    acceptance: { configured: true, commands: commands.map(command => ({ command })), ...checks(2) } };
  const evidence = { verified: true, task_id: status.id, run: 2, session_id: "session",
    session_policy_revision: 0, claimed: false };
  const reply = { task_id: status.id, status, result, evidence };
  facts.workers = [reply];
  assert.equal(reworkFlow(queue, facts).awaiting[0].run, 2);
  for (const patch of [{ verified: false }, { task_id: a.id }, { run: 1 }, { session_id: "other" },
    { session_policy_revision: 1 }, { session_policy_revision: undefined }, { claimed: undefined }, { claimed: true }]) {
    facts.workers = [{ ...reply, evidence: { ...evidence, ...patch } }];
    assert.equal(reworkFlow(queue, facts).awaiting.length, 0);
  }
  facts.workers = [{ status, result }];
  assert.equal(reworkFlow(queue, facts).awaiting.length, 0);
  facts.workers = [reply];
  result.task_id = a.id;
  assert.equal(reworkFlow(queue, facts).awaiting.length, 0);
  const current = sql(a, 2);
  for (const patch of [{ acceptance: null }, { acceptance: "[]" }, { acceptance_results: "undefined" },
    ...[checks(1), { ...checks(2), stale: true }, { ...checks(2), checks: undefined },
      { ...checks(2), checks: [{ command: commands[0], exit_code: 1 }, checks(2).checks[1]] }]
      .map(value => ({ acceptance_results: JSON.stringify(value) })),
    { claimed: 1 }, { exit_code: 1 }, { session_id: "elsewhere" }, { session_policy_revision: 5 },
    { project_root: "/other" }, { run_count: 0 }, { id: "A" }]) {
    facts.workers = [{ ...current, ...patch }];
    assert.equal(reworkFlow(queue, facts).awaiting.length, 0, JSON.stringify(patch));
  }
  facts.workers = [current, sql(a)];
  assert.equal(reworkFlow(queue, facts).awaiting.length, 0);
  facts.workers = [current];
  facts.claims = [{ id: a.id, worker_id: status.id, run: 1, kind: "parked" }];
  assert.equal(reworkFlow(queue, facts).awaiting.length, 0);
  facts.claims = [];
  queue.tasks.push({ ...a, id: "duplicate" });
  assert.equal(reworkFlow(queue, facts).awaiting.length, 0);
});

test("identity and claims", () => {
  const a = done("A"), d = pending("D");
  const { queue, facts } = snapshot(a, d);
  const row = facts.workers[0];
  a.worker_id = row.id;
  a.run = 2;
  assert.equal(reworkFlow(queue, facts).awaiting.length, 0);
  a.run = 1;
  a.result.workerId = d.id;
  assert.equal(reworkFlow(queue, facts).awaiting.length, 0);
  a.result.workerId = row.id;
  a.events = [event(a, 1)];
  assert.equal(reworkFlow(queue, facts).awaiting.length, 1);
  facts.workers.push(sql(a, 2));
  const ambiguous = reworkFlow(queue, facts);
  assert.equal(ambiguous.decide(d).canStart, true);
  assert.equal(ambiguous.awaiting.length, 0);
  facts.workers.pop();
  facts.claims = [pending("probe-one", { kind: "probe" }), pending("probe-two", { kind: "probe" })];
  const competing = reworkFlow(queue, facts);
  assert.equal(competing.free, 6);
  assert.equal(competing.decide(d).canStart, true);
  facts.claims.push({ id: a.id, kind: "active", worker_id: row.id, run: 1 });
  assert.equal(reworkFlow(queue, facts).awaiting.length, 0);
  assert.equal(reworkFlow(queue, facts).free, 5);
});

test("spec binding", () => {
  const a = done("A"), child = contract(a, { integration_depends_on: ["Y"] });
  const { queue, facts } = snapshot(a, child, pending("X"), pending("Y"));
  sign(facts, a, child, 1);
  const [approval] = facts.followups;
  assert.equal(reworkFlow(queue, facts).decide(child).canStartSpec, true);
  for (const change of [{ verified: false }, { fresh: false }, { worker_id: a.id }, { run: 2 }, { event_id: 2 },
    ...[{ id: "other" }, { followup_of: "other" }, { execution_checkpoint: head }, { base_ref: head },
      { cwd: "/other" }, { owned_paths: ["src"] }, { read_paths: [] }, { inputs: [] },
      { preflight_id: "old" }, { package_hash: "f".repeat(64) },
      { integration_depends_on: ["X"] }, { integration_depends_on: undefined }]
      .map(patch => ({ child: { ...approval.child, ...patch } }))]) {
    facts.followups = [{ ...approval, ...change }];
    const flow = reworkFlow(queue, facts);
    assert.equal(flow.decide(child).canStartSpec, false);
    assert.equal(flow.returned[0].reason, "rework_requested");
  }
  facts.followups = [approval, { ...approval, child: { ...child, id: "rival" } }];
  assert.equal(reworkFlow(queue, facts).decide(child).canStartSpec, false);
  facts.followups = [approval];
  facts.bases[1].head = head;
  assert.equal(reworkFlow(queue, facts).decide(child).canStartSpec, false);
  facts.bases[1].head = checkpoint;
  facts.workers[0] = sql(a, 2);
  assert.equal(reworkFlow(queue, facts).decide(child).canStartSpec, false);
});

test("invalid signed-only dependencies deny execution and preserve both reservations", () => {
  const parent = done("A"), child = contract(parent);
  const cycle = pending("cycle", { depends_on: child.id });
  const reader = pending("reader", { read_paths: parent.owned_paths });
  const writer = pending("writer", { owned_paths: ["repairs/A"] });
  const { queue, facts } = snapshot(parent, child, cycle, reader, writer);
  sign(facts, parent, child, 1);
  const spec = facts.followups[0].child;
  for (const deps of [["X"], null, "reader", [""], ["reader", "reader"], [child.id], [cycle.id]]) {
    spec.integration_depends_on = deps;
    const flow = reworkFlow(queue, facts);
    assert.equal(flow.returned[0].reason, "signed_followup");
    assert.deepEqual(flow.decide(child), { canProbe: false, canLaunchProbe: false, canStart: false,
      canStartSpec: false, reason: "dependency" });
    assert.ok(flow.reservations.some(r => r.id === parent.id && r.worker_id === parent.result.workerId));
    assert.ok(flow.reservations.some(r => r.id === child.id && r.reason === "followup_projection"));
    assert.equal(flow.decide(reader).reason, "reservation");
    assert.equal(flow.decide(writer).reason, "reservation");
  }
});

test("paired integration after TASK-B", () => {
  const parent = done("TASK-A"), prerequisite = done("TASK-B");
  const child = contract(parent, { integration_depends_on: ["TASK-B"] });
  const e = pending("E", { depends_on: parent.id });
  const writer = pending("writer", { owned_paths: ["repairs/TASK-A"] });
  const { queue, facts } = snapshot(parent, prerequisite, child, e, writer);
  sign(facts, parent, child, 1);
  facts.bases[0].branch = "example-main";
  facts.bases[1].branch = "example/feature";
  Object.assign(child, { status: "done", result: { workerId: "fix", run: 1 } });
  facts.workers.push(sql(child));
  facts.bases[1].head = "e".repeat(40);
  facts.integrations.push({ ...land(facts.workers[2], facts.bases[0], facts.bases[1], facts.bases[1].head),
    checkpoint_ancestor: checkpoint });
  assert.equal(reworkFlow(queue, facts).decide(writer).canStart, false);
  facts.integrations.push(land(facts.workers[0], facts.bases[0]));
  assert.equal(reworkFlow(queue, facts).decide(e).canStart, false);
  assert.equal(reworkFlow(queue, facts).decide(writer).canStart, false);
  facts.integrations.push(land(facts.workers[1], facts.bases[0], facts.bases[0], "f".repeat(40)));
  const flow = reworkFlow(queue, facts);
  assert.equal(flow.decide(e).canStart, true);
  assert.equal(flow.decide(writer).canStart, true);
  assert.equal(flow.reservations.length, 0);
});

test("TASK-A-CONTRACT: signed-only integration dependency gates CROSS", () => {
  const parent = done("TASK-A"), prerequisite = done("TASK-B");
  const child = contract(parent);
  const cross = pending("CROSS", { depends_on: [child.id, parent.id] });
  const writer = pending("writer", { owned_paths: ["repairs/TASK-A"] });
  const { queue, facts } = snapshot(parent, prerequisite, child, cross, writer);
  sign(facts, parent, child, 8);
  const spec = facts.followups[0].child;
  spec.integration_depends_on = [prerequisite.id];
  const [target, checkout] = facts.bases;
  target.branch = "example-main";
  checkout.branch = "example/feature";
  assert.equal(reworkFlow(queue, facts).decide(child).canStartSpec, true);
  Object.assign(child, { status: "done", result: { workerId: "task-fix", run: 1 } });
  facts.workers.push(sql(child));
  checkout.head = "e".repeat(40);
  facts.integrations.push(land(facts.workers[0], target),
    { ...land(facts.workers[2], target, checkout, checkout.head), checkpoint_ancestor: checkpoint });
  assert.equal(reworkFlow(queue, facts).decide(cross).canStart, false);
  assert.equal(reworkFlow(queue, facts).decide(writer).canProbe, false);
  const receipt = land(facts.workers[1], target, target, "f".repeat(40));
  facts.integrations.push({ ...receipt, target_head: checkpoint });
  assert.equal(reworkFlow(queue, facts).decide(cross).canStart, false);
  facts.integrations[2] = receipt;
  assert.equal(reworkFlow(queue, facts).decide(cross).canStart, true);
  assert.equal(reworkFlow(queue, facts).decide(writer).canStart, true);
  assert.equal(Object.hasOwn(child, "integration_depends_on"), false);
  child.integration_depends_on = [];
  assert.equal(reworkFlow(queue, facts).decide(cross).canStart, false);
  delete child.integration_depends_on;
  for (const deps of [["missing"], [child.id], null]) {
    spec.integration_depends_on = deps;
    assert.equal(reworkFlow(queue, facts).decide(cross).canStart, false);
  }
});

test("CONTRACT post-merge", () => {
  const parent = done("TASK-C");
  const child = contract(parent);
  const writer = pending("writer", { owned_paths: ["repairs/TASK-C"] });
  const dependent = pending("dependent", { depends_on: parent.id });
  const { queue, facts } = snapshot(parent, child, writer, dependent);
  sign(facts, parent, child, 45);
  const [target, checkout] = facts.bases;
  target.branch = "example-main";
  checkout.branch = "example/runtime-contract";
  facts.linked_session_id = "service";
  facts.sessions.push({ id: "service", policy_revision: 0, task_ids: [child.id] });
  for (const key of ["execution_checkpoint", "base_ref", "inputs", "package_hash", "preflight_id"]) {
    delete child[key];
    const incomplete = structuredClone(facts);
    delete incomplete.followups[0].child[key];
    assert.equal(reworkFlow(queue, incomplete).decide(child).canStartSpec, false);
  }
  const ready = reworkFlow(queue, facts);
  assert.equal(ready.decide(child).canStartSpec, true);
  assert.equal(ready.decide(child).canStart, false);
  assert.equal(ready.decide(writer).canStart, false);
  child.followup_of = parent.id;
  assert.equal(reworkFlow(queue, facts).decide(child).canStartSpec, false);
  child.followup_of = parent.result.workerId;
  const parentProof = land(facts.workers[0], target);
  facts.integrations.push(parentProof);
  assert.equal(reworkFlow(queue, facts).decide(dependent).canStart, false);
  Object.assign(child, { status: "done", result: { workerId: "contract-worker", run: 1 } });
  const row = { ...sql(child), session_id: "service", base_commit: checkpoint };
  facts.workers.push(row);
  checkout.head = "e".repeat(40);
  const proof = { ...land(row, target, checkout, checkout.head), checkpoint_ancestor: checkpoint };
  assert.notEqual(row.landed_branch, proof.branch);
  assert.equal(reworkFlow(queue, facts).decide(writer).canStart, false);
  for (const patch of [{ reachable: false }, { checkpoint_ancestor: undefined }, { checkpoint_ancestor: head },
    { target_head: proof.head }, { run: 2 }, { cwd: child.cwd }, { branch: "elsewhere" }]) {
    facts.integrations[1] = { ...proof, ...patch };
    const held = reworkFlow(queue, facts);
    assert.equal(held.decide(writer).canStart, false);
    assert.equal(held.decide(dependent).canStart, false);
  }
  facts.integrations[1] = proof;
  for (const change of [
    input => input.integrations.shift(),
    input => input.integrations.pop(),
    input => { input.integrations[0].branch = checkout.branch; },
    input => { input.integrations[1].branch = checkout.branch; },
    input => { input.bases[0].branch = checkout.branch; },
    input => { input.bases[1].branch = target.branch; },
    input => { input.bases[1].head = checkpoint; },
    input => { input.bases[1].stable = false; },
    input => { input.bases[1].cwd = "/elsewhere"; },
    input => { input.workers[0].landed_branch = checkout.branch; },
    input => { input.workers[1].landed_branch = target.branch; },
    input => { input.workers[1].landed_at = null; },
    input => { input.workers[1].landed_head = head; },
    input => { input.workers[1].project_root = cwd; }
  ]) {
    const input = structuredClone(facts);
    change(input);
    const partial = reworkFlow(queue, input);
    assert.equal(partial.decide(dependent).canStart, false);
    assert.equal(partial.decide(writer).canProbe, false);
  }
  parentProof.reachable = false;
  assert.equal(reworkFlow(queue, facts).decide(writer).canStart, false);
  parentProof.reachable = true;
  facts.bases[1].head = head;
  assert.equal(reworkFlow(queue, facts).decide(writer).canStart, false);
  facts.bases[1].head = proof.head;
  row.base_commit = head;
  assert.equal(reworkFlow(queue, facts).decide(writer).canStart, false);
  row.base_commit = checkpoint;
  const before = structuredClone({ queue, facts });
  const merged = reworkFlow(queue, facts);
  assert.equal(merged.decide(writer).canStart, true);
  assert.equal(merged.decide(dependent).canStart, true);
  assert.equal(merged.reservations.length, 0);
  assert.deepEqual({ queue, facts }, before);
});

test("land, ancestry, cycle", () => {
  const a = done("A"), b = done("B", { depends_on: ["A"] });
  const dependent = pending("dependent", { depends_on: b.id });
  const writer = pending("writer", { owned_paths: a.owned_paths });
  const { queue, facts } = snapshot(a, b, dependent, writer);
  const proof = land(facts.workers[0]);
  facts.integrations = [land(facts.workers[1])];
  a.status = "landed";
  a.integrations = [proof];
  assert.equal(reworkFlow(queue, facts).decide(writer).canStart, false);
  for (const patch of [{ verified: false }, { worker_id: a.id }, { run: 2 }, { head }, { cwd: "/other" },
    { branch: "feature" }, { source: "conflict" }, { source: "patch_equivalent" }]) {
    facts.integrations[1] = { ...proof, ...patch };
    const flow = reworkFlow(queue, facts);
    assert.equal(flow.decide(writer).canStart, false);
    assert.equal(flow.decide(dependent).canStart, false);
  }
  facts.integrations[1] = proof;
  const flow = reworkFlow(queue, facts);
  assert.equal(flow.decide(dependent).canStart, true);
  assert.equal(flow.decide(writer).canStart, true);
  a.depends_on = b.id;
  assert.equal(reworkFlow(queue, facts).decide(dependent).canStart, false);
});

test("patch_equivalent", () => {
  const a = done("A"), d = pending("D", { depends_on: a.id });
  const { queue, facts } = snapshot(a, d);
  const proof = { source: "patch_equivalent", verified: true, worker_id: a.result.workerId, run: 1,
    head: checkpoint, parent: "c".repeat(40), child: checkpoint, target_head: head, reachable: true, cwd, branch: "main" };
  facts.integrations = [proof];
  assert.equal(reworkFlow(queue, facts).decide(d).canStart, true);
  for (const patch of [{ parent: checkpoint }, { child: head }, { reachable: false }, { target_head: checkpoint },
    { cwd: "/other" }, { branch: "elsewhere" }, { verified: false }]) {
    facts.integrations = [{ ...proof, ...patch }];
    assert.equal(reworkFlow(queue, facts).decide(d).canStart, false);
  }
});

test("scope, claims, bases", () => {
  const a = done("A"), d = pending("D"), other = pending("other", { cwd: "/other" });
  const doc = pending("doc", { manual_check: true }), retired = pending("retired");
  const { queue, facts } = snapshot(a, d, other, doc, retired);
  facts.bases.push(base("/other", head));
  facts.excluded.push(retired.id);
  facts.workers = [];
  const flow = reworkFlow(queue, facts);
  assert.equal(flow.free, 7);
  assert.equal(flow.decide(d).canStart, true);
  assert.equal(flow.decide(doc).canStart, false);
  assert.equal(flow.decide(retired).canStart, false);
  for (const patch of [{ held: true }, { clean: false }, { stable: false }, { conflict: true }, { head: "short" }]) {
    facts.bases[0] = { ...base(cwd, head), ...patch };
    assert.equal(reworkFlow(queue, facts).decide(d).canProbe, false);
    assert.equal(reworkFlow(queue, facts).decide(other).canStart, true);
  }
  facts.bases[0] = base(cwd, head);
  facts.resources.push({ id: "external", cwd, owned_paths: ["else"], read_paths: d.owned_paths });
  assert.equal(reworkFlow(queue, facts).decide(d).canProbe, false);
  facts.resources = [];
  facts.claims.push({ id: "probe", kind: "probe", cwd, owned_paths: d.owned_paths });
  assert.equal(reworkFlow(queue, facts).decide(d).canProbe, false);
  facts.claims = [];
  delete a.owned_paths;
  assert.equal(reworkFlow(queue, facts).decide(d).canStart, false);
  assert.equal(reworkFlow(queue, facts).decide(other).canStart, true);
  delete facts.claims;
  assert.equal(reworkFlow(queue, facts).decide(other).canStart, false);
});

function outsideHistory() {
  const prior = [2, 2, 3, 2, 2, 5, 4];
  const history = Array.from({ length: 13 }, (_, i) => done("old" + i, {
    worker_id: "w-old" + i, status: "landed", landed_head: head, cwd: cwd + "/archive" + i,
    ...(i < prior.length ? {} : { run: 1 }),
    ...(i > 9 ? { followup_of: "w-old" + (i - 1) } : {})
  }));
  const { queue, facts } = snapshot(...history);
  facts.sessions.push({ id: "outside", policy_revision: 0 });
  for (const [i, task] of history.entries()) {
    const run = prior[i] ?? task.run;
    const row = facts.workers[i] = { ...sql(task, run), session_id: "outside", claim_owner_pid: null,
      base_commit: checkpoint, landed_head: head, landed_branch: "branch-" + i, followup_of: task.followup_of,
      landed_at: "2026-10-15T00:00:00Z" };
    const payload = { type: "supervisor.landed", source: "git_land", head, branch: row.landed_branch,
      target: task.cwd, landed_at: row.landed_at };
    if (i >= 9 && i < 12) {
      const failed = { ...checks(run), status: "failed", passed: false };
      failed.checks[0].exit_code = 1;
      row.acceptance_results = JSON.stringify(failed);
      task.result.acceptance = failed;
      payload.source = "manual_integration";
      payload.already_landed = ["d".repeat(40)];
      payload.manual_integration = { base: checkpoint, worker: payload.already_landed[0], head,
        acceptance: "failed", run, evidence: "checked separately" };
      facts.events.push(event(task, 100 + i));
    }
    facts.events.push({ ...event(task, 200 + i, payload.type, run), actor: "supervisor",
      payload: JSON.stringify(payload) });
    facts.excluded.push(task.id);
  }
  return { queue, facts, history };
}

test("13 outside deliveries release only their footprint, never a dependency or an authorization", () => {
  const { queue, facts, history } = outsideHistory();
  const child = history[10];
  Object.assign(child, { lane: "batch", resources: ["device"] });
  facts.resources.push(structuredClone(child));
  const overlaps = [
    { owned_paths: ["archive0/src/old0.js"] }, { read_paths: ["archive10/src/old10.js"] },
    { owned_paths: ["archive0/shared/types"] }, { lane: "batch" }, { resources: ["device"] },
    { owned_paths: ["archive9/src/old10.js"] }
  ].map((scope, i) => pending("next" + i, scope));
  const dependent = pending("dependent", { ...overlaps[0], id: "dependent", depends_on: ["old0"] });
  queue.tasks.push(...overlaps, dependent);
  const before = structuredClone({ queue, facts });
  const flow = reworkFlow(queue, facts);
  assert.equal(flow.free, 8);
  assert.deepEqual(flow.reservations, []);
  assert.deepEqual(flow.held.map(r => r.reason), Array(13).fill("external_landed"));
  for (const task of history) assert.equal(flow.decide(task).canProbe, false);
  for (const task of overlaps) assert.equal(flow.decide(task).canStart, true, task.id);
  assert.equal(flow.decide(dependent).reason, "dependency");
  assert.deepEqual({ queue, facts }, before);
  facts.resources.push({ ...child, worker_id: "another" }, { ...child, owned_paths: ["separate"] });
  const other = reworkFlow(queue, facts);
  assert.equal(other.reservations.length, 2);
  assert.equal(other.decide(overlaps[3]).reason, "reservation");
});

test("outside current attempt, claim and lease charge one seat and retain both checkout and projection", () => {
  const { queue, facts, history } = outsideHistory();
  const child = history[10], row = facts.workers[10];
  const own = pending("own", { read_paths: ["archive10/src/old10.js"] });
  const projected = pending("projected", { owned_paths: ["archive9/src/old10.js"] });
  const free = pending("free");
  queue.tasks.push(own, projected, free);
  Object.assign(row, { run_count: 2, claimed: 1, claim_owner_pid: 123, exit_code: null, phase: "coding",
    landed_head: null, landed_at: null, acceptance_results: null });
  const lease = { id: child.id, worker_id: row.id, kind: "active", run: 2 };
  facts.claims.push(lease, structuredClone(lease));
  for (const status of ["running", "starting", "queued"]) {
    row.status = status;
    const flow = reworkFlow(queue, facts);
    assert.equal(flow.free, 7);
    assert.equal(flow.reservations.length, 2);
    assert.equal(flow.decide(child).canStartSpec, false);
    assert.equal(flow.decide(own).reason, "reservation");
    assert.equal(flow.decide(projected).reason, "reservation");
    assert.equal(flow.decide(free).canStart, true);
  }
});

test("unverified outside identity, attempts, host, claims and receipts retain seat and paths", () => {
  const fixture = outsideHistory();
  const next = pending("next", { owned_paths: ["archive0/src/old0.js"] });
  fixture.queue.tasks.push(next);
  for (const [index, change] of [
    (task, row) => { row.id = "wrong"; },
    task => { task.result.workerId = "wrong"; },
    (task, row, facts) => facts.workers.push({ ...row }),
    (task, row, facts, queue) => queue.tasks.push({ ...task, id: "alias" }),
    task => { task.excluded = true; },
    task => { task.manual_check = true; },
    task => { task.status = "issuing"; task.result.issuance_unknown = true; },
    task => { task.status = "done"; },
    task => { task.result.run = 3; },
    task => { task.run = 2; },
    (task, row) => { row.session_id = "session"; row.claimed = 1; },
    (task, row) => { row.session_id = "absent"; },
    (task, row) => { row.session_policy_revision = 1; },
    task => { task.session_id = "session"; },
    task => { task.session_policy_revision = 1; },
    (task, row) => { row.worker = "other"; },
    (task, row) => { row.project_root = cwd; },
    (task, row) => { row.followup_of = "w-old1"; },
    (task, row) => { row.status = "lost"; },
    (task, row) => { row.claimed = 1; },
    (task, row) => { delete row.claimed; },
    (task, row) => { row.claim_owner_pid = 123; },
    (task, row) => { row.attention_reason = "hold"; },
    (task, row) => { row.phase = "acceptance"; },
    (task, row) => { row.exit_code = 1; },
    (task, row, facts) => facts.claims.push({ id: task.id, worker_id: row.id, run: 2, kind: "parked" }),
    (task, row, facts) => facts.claims.push({ id: "other", worker_id: row.id, run: 2, kind: "active" }),
    ...[checks(1), { ...checks(2), stale: true }, { run: 2, status: "pending" },
      { run: 2, status: "running", supervisor_pid: 123 }].map(check =>
      (task, row) => { row.acceptance_results = JSON.stringify(check); }),
    (task, row, facts) => facts.events.shift(),
    (task, row, facts) => facts.events.push(event(task, 500, "lead.rework", 2)),
    (task, row, facts) => facts.events.push(event(task, 500, "lead.hold", 2)),
    (task, row, facts) => facts.events.push(event(task, 500, "lead.rework", 3)),
    ...[{ id: 0 }, { seq: 0 }, { actor: "lead" }, { task_id: "other" }, { run_id: "run-w-old0-1" },
      { event_type: "supervisor.cleanup_removed" }, { payload: "{" }].map(patch =>
      (task, row, facts) => Object.assign(facts.events[0], patch)),
    ...[{ branch: "other" }, { head: checkpoint }, { target: cwd }, { landed_at: "other" },
      { type: "landed" }, { source: "note" }].map(patch => (task, row, facts) => {
      const receipt = facts.events[0];
      receipt.payload = JSON.stringify({ ...JSON.parse(receipt.payload), ...patch });
    })
  ].entries()) {
    const { queue, facts } = structuredClone(fixture);
    change(queue.tasks[0], facts.workers[0], facts, queue);
    const flow = reworkFlow(queue, facts);
    assert.ok(flow.free < 8, String(index));
    assert.ok(flow.reservations.some(r => r.id === "old0"), String(index));
    assert.equal(flow.decide(next).reason, "reservation", String(index));
  }
});

test("claimless outside attempt: current process pair, detached budget, closed run and projected delivery", () => {
  const { queue, facts, history } = outsideHistory();
  const task = history[10], row = facts.workers[10];
  const path = "D:/checkouts/live";
  const run = { id: "run-" + row.id + "-1", task_id: row.id, attempt: 1, branch: "worker/" + row.id,
    worktree_path: path, base_sha: checkpoint, run_status: "running", finished_at: null, started_at: "2026-10-14T10:00:01Z" };
  const runtime = { branch: run.branch, worktree_path: path, pid: 101, run_host_pid: 102, status: "running" };
  const own = pending("own", { read_paths: ["archive10/src/old10.js"] });
  const projected = pending("projected", { read_paths: ["archive9/src/old10.js"] });
  const dependent = pending("blocked", { depends_on: [task.id] });
  queue.tasks.push(own, projected, dependent);
  facts.events = facts.events.filter(e => e.task_id !== row.id);
  Object.assign(task, { status: "running", phase: "coding", acceptance: { commands }, base_commit: checkpoint });
  delete task.result;
  delete task.landed_head;
  Object.assign(row, { ...runtime, runtime, current_run: run, phase: "working", exit_code: null,
    started_at: "2026-10-14T10:00:00Z", acceptance_results: null, landed_head: null, landed_at: null, landed_branch: null });
  const flow = () => reworkFlow(queue, facts);
  const reason = () => flow().held.find(r => r.id === task.id).reason;
  assert.equal(reason(), "external_active");
  assert.equal(flow().free, 7);
  assert.equal(flow().reservations.length, 2);
  assert.equal(flow().decide(projected).reason, "reservation");
  function assertHeld(view, registration, expected, free) {
    assert.equal(view.held.find(r => r.id === registration.id).reason, expected);
    assert.equal(view.free, free);
    assert.equal(view.decide(own).reason, "reservation");
    assert.equal(view.decide(projected).reason, registration.followup_of ? "reservation" : "independent");
    assert.equal(view.decide(dependent).reason, "dependency");
    const decision = view.decide(registration);
    assert.equal(decision.canProbe, false);
    assert.equal(decision.canStart, false);
    assert.equal(decision.canStartSpec, false);
  }
  const plain = structuredClone({ queue, facts, task, row });
  delete plain.task.followup_of;
  delete plain.row.followup_of;
  assertHeld(reworkFlow(plain.queue, plain.facts), plain.task, "external_active", 7);
  for (const patch of [{ runtime: undefined, live: true }, { pid: 1 }, { run_host_pid: null },
    { session_policy_revision: 2 }, { acceptance: "[]" }, { acceptance: "not JSON" },
    { phase: "acceptance" }, { run_count: 3 }, { acceptance_results: JSON.stringify(checks(1)) },
    ...[{ id: "run-old10-1" }, { task_id: task.id }, { attempt: 2 }, { branch: "main" },
      { worktree_path: task.cwd }, { base_sha: head }, { finished_at: "now" }, { run_status: "completed" }]
      .map(change => ({ current_run: { ...run, ...change } }))]) {
    const standalone = structuredClone(plain);
    Object.assign(standalone.row, patch);
    assertHeld(reworkFlow(standalone.queue, standalone.facts), standalone.task, "excluded", 7);
    const followup = structuredClone({ queue, facts, task, row });
    Object.assign(followup.row, patch);
    assertHeld(reworkFlow(followup.queue, followup.facts), followup.task, "unverified_followup", 7);
  }
  Object.assign(row, { status: "completed", phase: null, runtime: { ...runtime, status: "completed" },
    acceptance_results: JSON.stringify({ status: "running", run: 1, passed: null, supervisor_pid: 102 }) });
  assert.equal(reason(), "external_testing");
  assert.equal(flow().parked, 1);
  assert.equal(flow().free, 8);
  facts.slots.parkedLimit = 0;
  assert.equal(flow().free, 0);
  facts.slots.parkedLimit = 1;
  const receipt = { task_id: row.id, actor: "supervisor", run_id: run.id, seq: 1, id: 901 };
  Object.assign(row, { acceptance_event: receipt, exit_code: 0, acceptance_results: JSON.stringify(checks(1)) });
  assert.equal(flow().free, 7);
  row.current_run = { ...run, run_status: "completed", finished_at: "2026-10-14T10:01:00Z" };
  for (const patch of [{ actor: "codex" }, { task_id: "wrong" }, { run_id: run.id + "0" }, { seq: 0 }]) {
    row.acceptance_event = { ...receipt, ...patch };
    assertHeld(flow(), task, "unverified_followup", 7);
  }
  row.acceptance_event = receipt;
  assert.equal(flow().free, 8);
  assert.equal(reason(), "external_finished");
  land(row, base(task.cwd, head), base(task.cwd, head), head);
  const delivery = { ...receipt, id: 902, seq: 2, event_type: "supervisor.landed",
    payload: JSON.stringify({ type: "supervisor.landed", source: "git_land", head, branch: "main",
      target: task.cwd, landed_at: row.landed_at }) };
  for (const patch of [{ actor: "codex" }, { run_id: "run-" + row.id + "-2" }, { seq: 1 }, { payload: "{" }]) {
    facts.events.push({ ...delivery, ...patch });
    assertHeld(flow(), task, "external_finished", 8);
    facts.events.pop();
  }
  facts.events.push(delivery);
  assert.equal(reason(), "external_landed");
  assert.equal(flow().decide(own).canStart, true);
  assert.equal(flow().decide(projected).canStart, true);
  assert.equal(flow().decide(dependent).reason, "dependency");
  assert.equal(task.status, "running");
});

test("manual receipt must identify the failed run and original checkpoint", () => {
  const { queue, facts } = outsideHistory();
  const projected = pending("writer", { owned_paths: ["archive9/src/old10.js"] });
  queue.tasks.push(projected);
  const receipt = facts.events.find(e => e.task_id === "w-old10" && e.actor === "supervisor");
  const payload = JSON.parse(receipt.payload);
  for (const patch of [{ run: 2 }, { base: head }, { worker: head }, { head: checkpoint },
    { evidence: "" }, { acceptance: "passed" }]) {
    receipt.payload = JSON.stringify({ ...payload, manual_integration: { ...payload.manual_integration, ...patch } });
    const flow = reworkFlow(queue, facts);
    assert.equal(flow.free, 7);
    assert.equal(flow.reservations.length, 2);
    assert.equal(flow.decide(projected).reason, "reservation");
  }
});
