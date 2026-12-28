import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { openStore, startWebServer, tempHome } from "../test/edge/helpers.js";
import { queueFlow, sessionFlow, waitingReason } from "./src/lib/queueFlow.ts";

const row = (id, status, phase = status) => ({ id, worker_id: id, status, phase });
const completed = { ...row("old", "done"), finished_at: "2026-12-20T10:00:00Z" };
test("current checks supersede an old handoff clock, never a later review or a failed check", () => {
  const later = "2026-12-20T10:12:00Z";
  const session = {id:"s",workers:[], check_times:{old:later}};
  const queue = {name:"s",counts:{done:2}, tasks:[completed,{...row("other","done"),finished_at:"2026-12-20T10:05:00Z"}]};
  const flow = () => queueFlow(sessionFlow([session],[queue]).relevant[0]);
  assert.deepEqual(flow().awaiting.map(t=>t.id),["other","old"]);
  assert.equal(flow().awaiting[1].finished_at,later);
  assert.equal(completed.finished_at,"2026-12-20T10:00:00Z");
  session.check_times.old="2026-12-20T09:59:00Z";
  assert.equal(flow().awaiting[0].finished_at,completed.finished_at);
  session.check_times={};
  assert.equal(flow().awaiting[0].id,"old");
});

test("flag the last spare brief before the queue drains, not on an inactive queue", () => {
  const q={dispatcher:true,counts:{pending:1},tasks:[row("one","running"),row("two","pending")]};
  assert.equal(queueFlow(q).lastSpare,true);
  assert.equal(queueFlow({...q,counts:{pending:2}}).lastSpare,false);
  assert.equal(queueFlow({...q,tasks:[row("two","pending")]}).lastSpare,false);
});
const base = { name: "ums", lead_limit: 2, dispatcher: true, counts: { pending: 1 },
  tasks: [row("merged", "landed"), row("x", "running", "acceptance"),
    { ...row("new", "done"), finished_at: "2026-12-20T11:00:00Z" }, completed,
    row("next", "pending"), row("repair", "running", "rework"), row("review", "running", "reviewing (r2)")] };

test("lead backlog sorted oldest first, without mutating dispatcher order", () => {
  const f = queueFlow(base);
  assert.equal(f.atLimit, true);
  assert.equal(f.coding, 1);
  assert.deepEqual(f.rows.slice(0, 2).map(r => r.id), ["old", "new"]);
  assert.equal(base.tasks[0].id, "merged");
  assert.equal(f.stopped, false);
});

test("no dispatcher, no reserve and no lead limit are different cases", () => {
  assert.equal(queueFlow({ ...base, dispatcher: false }).stopped, true);
  assert.equal(queueFlow({ ...base, lead_limit: null }).atLimit, false);
  assert.equal(queueFlow({ ...base, counts: {}, tasks: [row("w", "running")] }).noReserve, true);
  assert.equal(queueFlow({ ...base, counts: {}, tasks: [completed], dispatcher: false }).stopped, false);
});

test("done is not landed, rework is not review, other studio does not enter the counts", () => {
  const f = sessionFlow([{ id: "ums", workers: [], worker_ids: ["merged"], landed_ids: ["merged", "prior"] }],
    [base, { name: "art", tasks: [row("another", "running", "acceptance"), row("other", "landed")] }]);
  assert.equal(f.relevant.length, 1);
  assert.deepEqual([f.landed, f.awaiting, f.testing, f.reviewing, f.pending], [2, 2, 1, 1, 1]);
});

test("resuming existing IDs is visible even after the original dispatcher exited", () => {
  const queue = { name: "ums", counts: { manual: 2 }, dispatcher: false,
    tasks: [row("a","manual"),row("b","manual")] };
  const f = sessionFlow([{id:"ums",workers:[],now:[{id:"a"}],testing_ids:["b"]}], [queue]);
  const live = queueFlow(f.relevant[0]);
  assert.deepEqual([live.coding, f.testing, live.stopped], [1,1,false]);
  assert.equal(queue.counts.manual,2);
});

const session = { id: "ums", workers: [], landed_ids: ["not-in-plan"] };
const snapshot = (file, tasks) => ({
  name: "ums", file, tasks, dispatcher: true, counts: { running: 63, pending: 84, failed: 1 }, active_count: 147
});
const brief = (id, status, phase = null) => ({ id, status, phase, worker_id: null });

test("638 строк", () => {
  const tasks = [
    ...Array.from({ length: 18 }, (_, i) => brief(`out-${i}`, "excluded")),
    brief("ready", "pending"),
    ...Array.from({ length: 547 }, (_, i) => brief(`wait-${i}`, "deferred", "Ждёт DEP")),
    row("work", "running", "coding"), row("test", "running", "acceptance"),
    completed, row("handoff", "done"),
    ...Array.from({ length: 67 }, (_, i) => row(`merged-${i}`, "landed")),
    row("stuck", "blocked")
  ];
  const queue = { ...snapshot("main", tasks), lead_limit: 2 };
  const original = structuredClone(queue);
  const flow = sessionFlow([session], [queue]);
  const section = queueFlow(flow.relevant[0]);
  assert.equal(section.rows.length, 638);
  assert.deepEqual(flow.plan, {
    total: 620, excluded: 18, undispatched: 548, ready: 1, deferred: 547,
    reasons: { dependencies: 547, probe: 0, brief: 0, other: 0 },
    running: 2, coding: 1, testing: 1, reviewing: 0, awaiting: 2, landed: 67,
    failed: 1, manual: 0, unassigned: 0, unknown: 0
  });
  assert.deepEqual(section.plan, flow.plan);
  assert.equal(flow.landed, 68);
  assert.equal(section.atLimit, true);
  assert.equal(section.lastSpare, true);
  const raised = sessionFlow([session], [{ ...queue, lead_limit: 3 }]);
  assert.equal(queueFlow(raised.relevant[0]).atLimit, false);
  assert.deepEqual(raised.plan, flow.plan);
  assert.deepEqual(queue, original);
});

test("причины", () => {
  const cases = [
    ["Ждёт SPE-A, SPE-B", "dependencies"],
    ["Нужна актуальная проба", "probe"],
    ["Обновление базы и проба", "probe"],
    ["ТЗ: уточнение", "brief"],
    ["Повторная проверка ТЗ", "brief"],
    ["U320: пересверка ТЗ; ждёт SPE-X", "brief"],
    ["Общие файлы с SPE-A", "other"],
    ["Сверка updates · без выдачи кода", "other"],
    ["deferred", "dependencies"],
    ["", "probe", "Подготовка базы"]
  ];
  const tasks = cases.map(([phase, expected, error], i) => {
    const task = { ...brief(String(i), "deferred", phase), depends_on: ["X"], error };
    assert.equal(waitingReason(task), expected, phase);
    return task;
  });
  tasks.push({ id: "unspecified", status: "deferred" });
  const { plan } = sessionFlow([session], [snapshot("waiting", tasks)]);
  assert.deepEqual(plan.reasons, { dependencies: 2, probe: 3, brief: 3, other: 3 });
  assert.equal(plan.deferred, tasks.length);
  assert.equal(plan.ready, 0);
});

test("секции и страницы", () => {
  const pages = [session, { workers: [{ id: "actual" }] }, { workers: [{ id: "actual" }] }];
  const queues = [
    { ...snapshot("active", [row("actual", "running", "reviewing (r2)")]), name: "other-name" },
    { ...snapshot("waiting", [brief("a", "deferred"), brief("b", "deferred")]), active_count: 0 },
    snapshot("archive", [row("merged", "landed")]),
    { ...snapshot("foreign", [row("a", "pending")]), name: "art" }
  ];
  const original = structuredClone({ pages, queues });
  const flow = sessionFlow(pages, queues);
  assert.deepEqual(flow.relevant.map(q => q.file), ["active", "waiting", "archive"]);
  const sections = flow.relevant.map(queueFlow);
  assert.equal(sections[0].noReserve, true);
  assert.equal(sections[1].plan.deferred, 2);
  assert.equal(sections[1].plan.ready, 0);
  assert.equal(sections[1].lastSpare, false);
  assert.deepEqual([flow.plan.total, flow.plan.undispatched, flow.plan.ready, flow.plan.reviewing], [4, 2, 0, 1]);
  for (const [key, value] of Object.entries(flow.plan)) {
    if (key !== "reasons") assert.equal(sections.reduce((sum, section) => sum + section.plan[key], 0), value, key);
  }
  assert.deepEqual(sessionFlow([{ ...session, worker_ids: ["actual"] }], queues).plan, flow.plan);
  assert.deepEqual(sessionFlow([{ ...session, worker_ids: [] }, ...pages], queues).relevant.map(q => q.file), ["waiting", "archive"]);
  assert.deepEqual({ pages, queues }, original);
});

test("дубли", () => {
  const older = "2026-12-20T10:00:00Z";
  const newer = "2026-12-20T11:00:00Z";
  const old = { ...snapshot("main", [brief("removed", "pending")]), updated_at: older };
  const main = { ...snapshot("main", [
    brief("item", "deferred"), brief("item", "deferred"), row("run", "running", "coding"),
    brief("independent", "pending"), { ...brief("tie", "pending"), worker_id: "" }
  ]), updated_at: newer };
  const extra = { ...snapshot("extra", [
    row("item", "done"), { ...row("alias", "done"), worker_id: "run" },
    { ...brief("tie", "excluded"), updated_at: newer, worker_id: "" }, brief("distinct", "deferred")
  ]), updated_at: older };
  const queues = [main, extra, structuredClone(main), old];
  const flow = sessionFlow([session], queues);
  assert.deepEqual(sessionFlow([session], queues.toReversed()).plan, flow.plan);
  assert.equal(flow.relevant.length, 2);
  assert.deepEqual(flow.relevant.flatMap(q => q.tasks.map(t => t.id)), ["item", "run", "independent", "tie", "distinct"]);
  assert.deepEqual([flow.plan.total, flow.plan.excluded, flow.plan.deferred, flow.plan.ready, flow.plan.coding], [4, 1, 2, 1, 1]);
  assert.equal(flow.plan.awaiting, 0);
});

test("повторный run", () => {
  const queue = snapshot("main", [
    row("x", "excluded"), row("y", "excluded"), row("z", "excluded"),
    row("again", "deferred"), row("check", "done"), row("review", "running", "reviewing (r2)"),
    { ...row("past", "failed"), error: "previous failure" }, row("stale", "running", "coding")
  ]);
  const current = {
    ...session, now: [{ id: "x" }, { id: "again" }, { id: "review" }],
    testing_ids: ["y", "check"], landed_ids: ["z", "past", "stale", "outside"]
  };
  const before = structuredClone({ current, queue });
  const flow = sessionFlow([current], [queue]);
  const { plan } = flow;
  assert.deepEqual([plan.total, plan.excluded, plan.running, plan.coding, plan.testing, plan.reviewing], [5, 3, 3, 1, 1, 1]);
  assert.deepEqual([plan.landed, plan.awaiting, plan.failed, plan.undispatched], [2, 0, 0, 0]);
  assert.deepEqual(flow.relevant[0].counts, { excluded: 3, running: 3, landed: 2 });
  assert.equal(flow.relevant[0].tasks.find(t => t.id === "past").error, null);
  assert.equal(flow.relevant[0].tasks.find(t => t.id === "review").phase, "reviewing (r2)");
  assert.equal(queueFlow(flow.relevant[0]).noReserve, true);
  const updated = sessionFlow([{ ...current, now: [], testing_ids: ["again"] }], [queue]);
  assert.deepEqual([updated.plan.coding, updated.plan.testing, updated.plan.awaiting], [0, 1, 1]);
  assert.deepEqual({ current, queue }, before);
});

test("остаток и пустой план", () => {
  const tasks = [row("m", "manual"), brief("d", "done"), brief("u", "new-state"), brief("missing", ""),
    row("err", "failed"), row("blocked", "blocked"), { ...row("landed", "landed"), error: "history" }];
  const { plan } = sessionFlow([session], [snapshot("main", tasks)]);
  assert.deepEqual([plan.total, plan.manual, plan.unassigned, plan.unknown, plan.failed, plan.landed], [7, 1, 1, 2, 2, 1]);
  assert.deepEqual([plan.awaiting, plan.ready, plan.deferred], [0, 0, 0]);
  const empty = sessionFlow([session], []);
  assert.equal(empty.landed, 1);
  assert.equal(empty.plan.total, 0);
  assert.deepEqual(sessionFlow([session], [snapshot("empty", [])]).plan, empty.plan);
});

test("один работник сессии, три задачи общей очереди", () => {
  const current = {
    ...session, worker_count: 1, counts: { running: 1 }, worker_ids: ["local"],
    now: [{ id: "local" }], testing_ids: ["local"]
  };
  const shared = {
    ...snapshot("shared", [
      row("local", "running", "coding"),
      { ...row("alias", "running", "rework"), worker_id: "local" },
      row("service-a", "running", "coding"), row("service-b", "running", "reviewing (r2)"),
      row("prior-service", "landed")
    ]),
    name: "shared"
  };
  const flow = sessionFlow([current], [shared]);
  const section = queueFlow(flow.relevant[0]);
  assert.deepEqual([current.counts.running, flow.plan.running, section.plan.running], [1, 3, 3]);
  assert.equal(section.rows.filter(t => t.worker_id === "local").length, 1);
  assert.deepEqual([flow.landed, flow.plan.landed], [2, 1]);
  assert.deepEqual([flow.testing, flow.plan.coding, flow.reviewing], [1, 1, 1]);
  assert.equal(section.rows.find(t => t.worker_id === "local").phase, "acceptance");
  assert.deepEqual(section.plan, flow.plan);
  for (const phase of ["coding", "rework", "acceptance", "reviewing (r2)"]) {
    const queue = snapshot("single", [row("local", "running", phase)]);
    const live = sessionFlow([{ ...current, testing_ids: [] }], [queue]);
    assert.equal(live.relevant[0].tasks[0].phase, phase);
    if (phase === "coding" || phase === "rework") {
      assert.equal(sessionFlow([current], [queue]).testing, 1);
    }
  }
});

test("a stale session cannot restore a rejected land, move a handoff clock or overwrite projected work", () => {
  const newer = "2026-12-20T11:00:00Z";
  const tasks = [
    completed, { ...row("later", "done"), finished_at: newer },
    row("wrong", "unknown"), row("returned", "blocked", "lead.rework"),
    row("review", "running", "reviewing (r2)"), row("check", "running", "acceptance"),
    row("retry", "running", "rework"), row("shipped", "landed"), row("failure", "failed")
  ].map(task => ({ ...task, projection: true }));
  const stale = { ...session, landed_ids: ["prior", "wrong", "returned", "failure", "check", "retry"],
    check_times: { old: "2026-12-20T12:00:00Z" }, now: [{ id: "later" }, { id: "shipped" }],
    testing_ids: ["failure", "review", "retry"] };
  const queue = snapshot("queue", tasks);
  const original = structuredClone({ stale, queue });
  const flow = sessionFlow([stale], [queue]);
  const section = queueFlow(flow.relevant[0]);
  assert.equal(flow.landed, 2);
  assert.deepEqual(flow.relevant[0].tasks, tasks);
  assert.deepEqual(section.plan, flow.plan);
  assert.deepEqual(section.awaiting.map(task => task.finished_at), [completed.finished_at, newer]);
  assert.deepEqual([flow.plan.coding, flow.testing, flow.reviewing, flow.awaiting, flow.plan.failed], [1, 1, 1, 2, 2]);
  assert.deepEqual({ stale, queue }, original);
});

test("a legacy server without projection still uses the session page", () => {
  const queue = snapshot("legacy", [completed, row("accept", "done"), row("fix", "failed")]);
  const page = { ...session, landed_ids: ["old"], testing_ids: ["accept"], now: [{ id: "fix" }] };
  const flow = sessionFlow([page], [queue]);
  assert.deepEqual(flow.relevant[0].tasks.map(task => task.phase), ["landed", "acceptance", "rework"]);
});

test("HTTP mixed queue: two editors, a failed service check, a retry, then host acceptance", async t => {
  const home = await tempHome("board-mixed-");
  const server = await startWebServer({ SUPERVISOR_HOME: home });
  t.after(() => server.close());
  assert.equal((await server.get("/api/overview")).status, 200);
  const db = openStore(home);
  t.after(() => db.close());
  db.exec("INSERT INTO sessions (id,created_at,updated_at) VALUES ('shared','',''),('shared-service','','')");
  const insert = db.prepare(`INSERT INTO tasks (id,title,worker,status,phase,cwd,project_root,sandbox,prompt,
    created_at,updated_at,run_log,session_id,session_policy_revision,run_count,acceptance_results,run_host_pid)
    VALUES (?,?,'codex',?,?,?,?,'workspace-write','private','','','log',?,0,1,?,?)`);
  const tasks = ["north", "south", "support"].map(id => {
    const service = id === "support";
    const cwd = service ? join(home, "workspace") : home;
    const worker = "w-" + id;
    insert.run(worker, id + ": work", service ? "completed" : "running", service ? null : "editing",
      cwd, cwd, service ? "shared-service" : "shared",
      service ? JSON.stringify({ run: 1, status: "failed", passed: false, error: "private" }) : null, process.pid);
    return { id, worker_id: worker, runner: "codex", status: "running", phase: "coding", cwd };
  });
  await mkdir(join(home, "queues"));
  await writeFile(join(home, "queues", "mixed.json"), JSON.stringify({ name: "shared", maxAwaitingLead: 2, tasks }));
  const page = await server.get("/api/sessions/shared-service");
  assert.equal(page.status, 200);
  assert.equal(page.body.active_count, 0);
  assert.equal(page.body.worker_count, 1);
  async function read(expected) {
    const { status, body } = await server.get("/api/queues");
    assert.equal(status, 200);
    assert.ok(!JSON.stringify(body).includes("private"));
    const flow = sessionFlow([page.body], body.queues);
    const section = queueFlow(flow.relevant[0]);
    assert.deepEqual(flow.plan, section.plan);
    assert.deepEqual(flow.relevant[0].counts, body.queues[0].counts);
    assert.equal(flow.plan.running, body.queues[0].active_count);
    assert.deepEqual([flow.plan.coding, flow.testing, flow.plan.failed, flow.awaiting], expected);
    return section.rows.find(task => task.id === "support");
  }
  const failed = await read([2, 0, 1, 0]);
  assert.equal(failed.acceptance, "failed");
  assert.equal(failed.status, "failed");
  db.exec("UPDATE tasks SET status='running',phase='editing',run_count=2 WHERE id='w-support'");
  const retry = await read([3, 0, 0, 0]);
  assert.equal(retry.phase, "rework");
  assert.equal(retry.acceptance, null);
  const check = db.prepare("UPDATE tasks SET status='completed',phase=NULL,exit_code=NULL,acceptance_results=? WHERE id='w-support'");
  for (const status of ["pending", "running"]) {
    check.run(JSON.stringify({ status, run: 2, supervisor_pid: process.pid }));
    assert.equal((await read([2, 1, 0, 0])).phase, "acceptance");
  }
  check.run(JSON.stringify({ status: "passed", passed: true, run: 2, finished_at: completed.finished_at }));
  assert.equal((await read([2, 0, 0, 1])).finished_at, completed.finished_at);
});
