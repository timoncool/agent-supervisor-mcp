import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { openStore, startWebServer, tempHome } from "../test/edge/helpers.js";
import { boardHeader, countRange, deliveryProgress, queueFlow, sessionFlow, splitWork, waitingReason } from "./src/lib/queueFlow.ts";

const row = (id, status, phase = status) => ({ id, worker_id: id, status, phase });
test("board parameters use translation functions, not literal placeholders", async () => {
  const messages = await readFile(new URL("./src/i18n/board.ts", import.meta.url), "utf8");
  assert.doesNotMatch(messages, /:\s*"[^"\n]*\{\w+\}/);
  for (const key of ["codingMix", "waitSince"])
    assert.equal(messages.split('"progress.' + key + '": (p) =>').length - 1, 3);
});
test("throughput counts actual landings and unfinished tasks, not attempts or completed checks", () => {
  const now = Date.parse("2026-12-20T11:00:00Z");
  const rows = [{ ...row("A", "landed"), transition_at: "2026-12-20T10:31:00Z" },
    { ...row("B", "landed"), transition_at: "2026-12-20T10:00:00Z" },
    { ...row("C", "deferred"), depends_on: ["A"] }, { ...row("D", "deferred"), depends_on: ["C"] },
    { ...row("E", "deferred"), non_coding: true }, row("F", "excluded"), row("G", "unknown"),
    { ...row("H", "running", "acceptance"), build: { stage: "waiting" } },
    { ...row("I", "done"), cycle: { stage: "prepare" }, build: { stage: "active" } }];
  const initial = deliveryProgress(rows, now);
  assert.deepEqual(initial, { open: 5, landed: 2, lastHour: 1, latest: rows[0].transition_at,
    dependencies: 1, intake: 1, noncoding: 1, waiting: 1, building: 1, grouped: 0, unknown: 1 });
  const group = deliveryProgress(rows.map(r => r.build ? { ...r, build: {stage:"group", size:2} } : r), now);
  assert.equal(group.grouped, 2);
  assert.equal(group.waiting + group.building, 0);
  assert.equal(group.open, initial.open);
  rows[2].status = "running";
  assert.equal(deliveryProgress(rows, now).open, initial.open);
  rows[2].status = "landed";
  assert.equal(deliveryProgress(rows, now).open, initial.open - 1);
  assert.equal(deliveryProgress(rows, now).dependencies, 0);
});

test("an occupied model is not new work; keep every slot and distinguish a queued build from an active test", () => {
  const entry = (id, kind, run_count, build, relation = "planned") => ({ run: { kind, run_count, relation }, task: { id, build } });
  const early = entry("early","testing",2,{ stage:"waiting", since:"2026-01-01T11:00:00Z" });
  const late = entry("late","testing",1,{ stage:"waiting", since:"2026-01-01T11:30:00Z" });
  const running = [entry("new","coding",1), entry("fix","coding",6), entry("outside","coding",3,undefined,"unlinked"),
    entry("probe","probe",1), entry("build","testing",4,{stage:"active"}), entry("test","testing",1)];
  const all = Object.freeze([late, ...running, early]);
  assert.deepEqual(splitWork(all), { first:1, repeat:1, active:running, queued:[early,late] });
});

const completed = { ...row("old", "done"), finished_at: "2026-12-20T10:00:00Z" };
test("automatic stages show in the worklist but are never counted as coding or waiting on a lead", () => {
  const queue = { tasks: [{ ...completed, cycle: { stage: "review" } },
    { ...row("b", "blocked"), cycle: { stage: "repairQueued" } }, row("c", "running", "coding")],
    counts: {}, autonomous: true, lead_limit: 1, dispatcher: true };
  const flow = queueFlow(queue);
  assert.equal(flow.coding, 1);
  assert.equal(flow.atLimit, false);
  assert.equal(flow.plan.awaiting, 2);
  assert.equal(flow.plan.failed, 0);
  assert.equal(flow.firstDecision, undefined);
  assert.equal(flow.results.needed, 0);
  assert.equal(flow.stages.get("repairQueued"), 1);
  assert.equal(flow.plan.reviewing, 1);
  assert(queueFlow({ ...queue, dispatcher: false }).stopped);
});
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
    reasons: { dependencies: 547, probe: 0, brief: 0, other: 0, onHold: 0, verification: 0, retryWait: 0 },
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

test("real predecessors override stale retry phases without hiding holds or unknown waits", () => {
  const tasks = [brief("A", "landed"), brief("B", "running"),
    {...brief("C","deferred","gate-retry"),depends_on:["A","B"]},
    {...brief("D","deferred","triage-llm"),depends_on:["A"]},
    {...brief("E","deferred","HOLD: no artifact"),depends_on:["B"]},
    {...brief("F","deferred"),non_coding:true}, brief("G","deferred")];
  const flow = queueFlow(snapshot("main", tasks));
  assert.deepEqual(flow.rows.find(t=>t.id==="C").waiting_on,["B"]);
  assert.deepEqual(flow.plan.reasons, { dependencies:1, onHold:1, verification:1, retryWait:1, other:1, probe:0, brief:0 });
  assert.equal(tasks[2].waiting_on, undefined);
});

test("причины", () => {
  const cases = [
    ["Ждёт APP-A, APP-B", "dependencies"],
    ["Нужна актуальная проба", "probe"],
    ["Обновление базы и проба", "probe"],
    ["ТЗ: уточнение", "brief"],
    ["Повторная проверка ТЗ", "brief"],
    ["U320: пересверка ТЗ; ждёт APP-X", "brief"],
    ["Общие файлы с APP-A", "other"],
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
  assert.deepEqual(plan.reasons, { dependencies: 2, probe: 3, brief: 3, other: 3, onHold: 0, verification: 0, retryWait: 0 });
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

test("both tabs share the same live runs without copying plan rows or adding extra runs to capacity", () => {
  const runs = [
    ["one", "ops", "coding", "planned", "direct"],
    ["two", "ops", "coding", "planned", "publish"],
    ["three", "ops", "coding", "outside", "flow"],
    ["four", "main", "coding", "unlinked", null],
    ["five", "main", "queued", "unlinked", null],
    ["six", "ops", "testing", "outside", "other"],
    ["seven", "ops", "probe", "unlinked", null],
    ["eight", "main", "other", "unlinked", null]
  ].map(([worker_id, session_id, kind, relation, task_id]) => ({ worker_id, session_id, kind, relation, task_id, run_count: 2 }));
  const activity = { primary: "main", service: "ops", runs: [...runs, ...runs] };
  const tasks = ["direct", "publish"].map((id, i) => ({
    id, worker_id: runs[i].worker_id, run_count: 2, phase: "rework", status: "running", projection: true
  }));
  const queue = { ...snapshot("shared", tasks), activity, lead_limit: 1 };
  const before = structuredClone(queue);
  for (const id of ["ops", "main"]) {
    const stale = { id, worker_ids: [], workers: [], landed_ids: ["one", "two", "three"], testing_ids: ["one"] };
    const queues = [queue, structuredClone(queue), {
      ...snapshot("shared", [row("bad", "done")]), name: id, updated_at: "2099-12-01T12:00:00Z"
    }];
    const flow = sessionFlow([stale, { workers: [{ id: "two", acceptance: "running" }] }], queues);
    assert.equal(flow.relevant.length, 1);
    const section = queueFlow(flow.relevant[0]);
    assert.deepEqual(section.activity, flow.activity);
    assert.deepEqual(section.activity.total, {
      coding: 4, planned: 2, outside: 1, unlinked: 1, queued: 1, testing: 1, probe: 1, other: 1
    });
    assert.deepEqual(section.activity.service, { id: "ops", coding: 3, planned: 2, outside: 1, unlinked: 0 });
    assert.deepEqual(section.activity.primary, { id: "main", coding: 1, planned: 0, outside: 0, unlinked: 1 });
    assert.equal(section.activity.extra.length, 6);
    assert.equal(section.activity.planned.size, 2);
    assert.deepEqual(section.rows, tasks);
    assert.deepEqual(section.plan, flow.plan);
    assert.deepEqual([flow.plan.total, flow.plan.coding, flow.plan.testing, flow.pending, flow.awaiting, flow.landed],
      [2, 2, 0, 0, 0, 0]);
    assert.equal(section.atLimit, false);
    assert.equal(flow.relevant[0].active_count, 2);
    const unavailable = sessionFlow([stale], [{ ...queue, activity: { ...activity, runs: null } }]);
    assert.equal(unavailable.activity, null);
    assert.equal(queueFlow(unavailable.relevant[0]).activity, null);
  }
  assert.equal(sessionFlow([{ ...session, worker_ids: ["one"] }], [queue]).relevant.length, 0);
  assert.deepEqual(queue, before);
});

test("the shared header and visible work rows use one current attempt, not pages or plan counts", () => {
  const primary = "example-project";
  const service = "example-project-service";
  const run = (worker_id, session_id, kind = "coding") => ({
    worker_id, session_id, kind, run_count: 2, relation: "unlinked", task_id: null
  });
  const direct = { ...run("one", primary), relation: "planned", task_id: "plan" };
  const outside = { ...run("two", service), relation: "outside", task_id: "separate" };
  const runs = [direct, outside, run("three", primary), run("four", primary), run("five", primary)];
  const activity = { primary, service, provider_limit: 8, runs: [
    ...runs, ...runs, { ...direct, run_count: 1 }, { ...run("host", service), run_count: 1 },
    ...["testing", "probe", "queued", "other"].map((kind, i) => run(i ? kind : "host", service, kind))
  ] };
  const task = { ...row("plan", "running", "rework"), worker_id: "one", run_count: 2, projection: true };
  const queue = { ...snapshot("work", [task, brief("assign", "issuing")]), activity, lead_limit: 12 };
  const pages = [primary, service].map((id, index) => ({
    id, worker_count: 30, counts: { running: index ? 1 : 4 }, limit: 40, workers: [],
    now: [{ id: index ? "two" : "one", title: index ? "Fix service" : "Write tests", current_action: "edit " + index }]
  }));
  for (const page of pages) {
    const flow = sessionFlow([page], [queue, structuredClone(queue)]);
    const header = boardHeader(page, flow.activity);
    assert.deepEqual(header.roles, [{ label: "runs.speech", coding: 4 }, { label: "runs.supervisor", coding: 1 }]);
    assert.deepEqual([header.coding, header.limit, header.running, header.cards], [5, 8, page.counts.running, 30]);
    const section = queueFlow(flow.relevant[0], [page, pages.find(other => other !== page)]);
    assert.deepEqual(section.work.slice(0, 2).map(item => [item.summary.name, item.detailAction, item.summary.relation]),
      [["Write tests", "edit 0", "planned"], ["Fix service", "edit 1", "outside"]]);
    assert.equal(section.work.length, 9);
    assert.equal(new Set(section.work.map(item => item.run.worker_id)).size, 9);
    assert.deepEqual(section.remaining.map(item => item.id), ["assign"]);
    const plan = section.plan;
    assert.deepEqual([plan.total, plan.issuing, plan.running, plan.coding, plan.testing, plan.unknown, plan.undispatched],
      [2, 1, 1, 1, 0, 0, 0]);
    const model = (changes, extra = []) => boardHeader(page, sessionFlow([page], [
      { ...queue, activity: { ...activity, ...changes } }, ...extra
    ]).activity);
    const onlyPrimary = model({ runs: runs.map(run => ({ ...run, session_id: primary })) });
    assert.deepEqual(onlyPrimary.roles.map(role => role.coding), [5, 0]);
    assert.deepEqual([onlyPrimary.coding, onlyPrimary.limit, onlyPrimary.hasWork], [5, 8, true]);
    assert.equal(model({ runs: [] }).coding, 0);
    assert.equal(model({ runs: [] }).hasWork, false);
    assert.equal(model({ runs: null }), null);
    assert.equal(model({ runs: [] }, [queue]), null);
    assert.equal(model({ runs: [...runs, { ...direct, kind: "other" }] }), null);
    assert.equal(model({ provider_limit: 3 }, [queue]).limit, undefined);
    assert.equal(model({ provider_limit: 0 }).limit, undefined);
    assert.equal(model({ provider_limit: undefined }).limit, undefined);
    assert.equal(boardHeader(page, sessionFlow([page], []).activity), undefined);
  }
  const wrong = [{ ...pages[0], workers: [{ id: "one", session_id: primary, run_count: 1, title: "old" }] }];
  assert.equal(queueFlow(queue, wrong).work[0].summary.name, "plan");
  const ordinary = { ...pages[0], id: "ordinary" };
  assert.equal(boardHeader(ordinary, sessionFlow([ordinary], [queue]).activity), undefined);
  const neutral = { ...activity, service: "another", runs: [direct] };
  assert.equal(boardHeader(pages[0], queueFlow({ ...queue, activity: neutral }).activity).roles[0].label, "runs.primary");
});

test("both tabs show one localized action per run and keep raw commands in the disclosure", () => {
  const primary = "example-project";
  const service = "example-project-service";
  const command = String.raw`Running "C:\Program Files\WindowsApps\OpenAI.CodexPrimaryRuntime_1.0.0_x64\powershell\pwsh.exe" -NoProfile -Command "Get-Content -LiteralPath C:\private\file.txt"`;
  const runs = [
    { worker_id: "shell", session_id: service, kind: "coding", relation: "planned", task_id: "build" },
    { worker_id: "edit", session_id: primary, kind: "coding", relation: "outside", task_id: "layout" },
    { worker_id: "unknown-phase", session_id: primary, kind: "coding", relation: "unlinked", task_id: null },
    { worker_id: "host", session_id: service, kind: "testing", relation: "planned", task_id: "verify" }
  ].map(run => ({ ...run, run_count: 2 }));
  const queue = { ...snapshot("shared", [
    { ...row("build", "running", "coding"), worker_id: "shell", run_count: 2 },
    { ...row("verify", "running", "acceptance"), worker_id: "host", run_count: 2 }
  ]), activity: { primary, service, provider_limit: 8, runs } };
  const speech = { id: primary, workers: [], now: [
    { id: "edit", title: "Layout", phase: "editing", current_action: "Editing files" },
    { id: "unknown-phase", title: "Navigation", phase: null, current_action: "Running acceptance" }
  ] };
  const ops = { id: service, now: [
    { id: "shell", title: "Build", phase: "command", current_action: command.slice(0, 100) }
  ], workers: [
    { id: "shell", session_id: service, run_count: 2, phase: "command", current_action: command, model: "editor" },
    { id: "host", session_id: service, run_count: 2, title: "Tests", phase: "command", current_action: command }
  ] };
  for (const pages of [[speech, ops], [ops, speech]]) {
    const flow = sessionFlow([pages[0]], [queue]);
    const { work, remaining } = queueFlow(flow.relevant[0], pages);
    assert.deepEqual(remaining, []);
    assert.deepEqual(work.map(item => item.summary), [
      { name: "Build", action: "runs.command", relation: "planned" },
      { name: "Layout", action: "runs.codingNow", relation: "outside" },
      { name: "Navigation", action: "runs.codingNow", relation: "unlinked" },
      { name: "Tests", action: "runs.checking", relation: "planned" }
    ]);
    assert.deepEqual(work.map(item => item.detailAction), [command, "Editing files", "Running acceptance", command]);
    assert.equal(work[0].model, "editor");
  }
  const idle = { id: service, workers: [], counts: {}, active_count: 0, last_report: { title: "Previous result" } };
  const active = Array.from({ length: 5 }, (_, i) => ({ ...runs[2], worker_id: "active-" + i }));
  const shared = { ...snapshot("shared", []), activity: { ...queue.activity, runs: active } };
  const header = boardHeader(idle, sessionFlow([idle], [shared]).activity);
  assert.deepEqual([header.running, header.hasWork, header.peer, header.coding, header.limit], [0, true, primary, 5, 8]);
});

test("HTTP → both tabs: current decisions keep the original backlog clock and threshold", async t => {
  const home = await tempHome("board-decisions-");
  const config = { primary: "example-project", service: "example-project-service", file: "work.json", name: "work", root: join(home, "receipts") };
  const server = await startWebServer({ SUPERVISOR_HOME: home, SUPERVISOR_QUEUE_RECEIPTS: JSON.stringify(config) });
  t.after(() => server.close());
  assert.equal((await server.get("/api/overview")).status, 200);
  const db = openStore(home);
  t.after(() => db.close());
  for (const id of [config.primary, config.service]) db.prepare("INSERT INTO sessions (id,created_at,updated_at) VALUES (?,'','')").run(id);
  const insert = db.prepare(`INSERT INTO tasks (id,title,worker,status,cwd,project_root,sandbox,prompt,created_at,updated_at,
    run_log,session_id,session_policy_revision,run_count,owned_paths,guard_policy,acceptance_results)
    VALUES (?,?,'codex',?, ?,?,'workspace-write','PRIVATE','','','log',?,0,?,'["a"]','{}',?)`);
  const ui = "APP-PANEL-UI";
  const book = "APP-FLOW-D";
  const ready = "2026-12-26T05:33:57.904Z";
  const checked = "2026-12-26T05:59:26.047Z";
  const approved = "2026-12-26T06:26:05.074Z";
  const cards = [ui, book, "waiting"].map((id, index) => {
    const run = index ? 1 : 2;
    const finished_at = [ready, checked, "2026-12-26T06:00:00Z"][index];
    insert.run(id, id + ": PRIVATE", "completed", home, home, index ? config.primary : config.service, run,
      JSON.stringify({ run, finished_at, status: "passed", passed: true }));
    return { id, worker_id: id, cwd: home, runner: "codex", status: "done", run: 1 };
  });
  const assign = { id: "new", status: "issuing", runner: "codex", cwd: home };
  const file = join(home, "queues", config.file);
  await mkdir(join(home, "queues"));
  const write = () => writeFile(file, JSON.stringify({ name: config.name, tasks: [...cards, assign],
    maxAwaitingLead: 12, provider_limits: { codex: 8 } }));
  await write();
  const event = (id, run, seq, at, type, text) => db.prepare(`INSERT INTO task_events
    (task_id,run_id,seq,created_at,actor,event_type,payload) VALUES (?,?,?,?,'lead',?,?)`)
    .run(id, "run-" + id + "-" + run, seq, at, type, JSON.stringify({ type, run, text }));
  event(ui, 1, 1, ready, "lead.rework");
  event(ui, 2, 571928, approved, "lead.review_ok");
  event(book, 1, 1, approved, "lead.note", "PRIVATE HOLD FF");
  async function check(results, transition, active) {
    const { status, body } = await server.get("/api/queues");
    assert.equal(status, 200);
    assert.doesNotMatch(JSON.stringify(body), /PRIVATE/);
    for (const id of [config.primary, config.service]) {
      const page = { id, workers: [], counts: { running: 1 }, worker_count: 11, landed_ids: [ui],
        check_times: { [ui]: approved }, testing_ids: [book] };
      const flow = sessionFlow([page], body.queues);
      const section = queueFlow(flow.relevant[0]);
      const header = boardHeader(page, flow.activity);
      assert.deepEqual([header.coding, header.limit, ...header.roles.map(role => role.coding)], active ? [5, 8, 4, 1] : [0, 8, 0, 0]);
      assert.deepEqual(flow.results, results);
      assert.deepEqual(section.results, results);
      assert.equal(flow.awaiting, Object.values(results).reduce((sum, n) => sum + n, 0));
      assert.equal(section.atLimit, false);
      assert.equal(queueFlow({ ...flow.relevant[0], lead_limit: 3 }).atLimit, true);
      assert.deepEqual(section.awaiting.slice(0, 2).map(row => [row.finished_at, row.transition_at]),
        [[ready, approved], [checked, transition]]);
      assert.equal(section.firstDecision.id, results.needed === 2 ? book : "waiting");
      assert.equal(section.plan.total, 4);
      assert.equal(section.plan.issuing, active ? undefined : 1);
      assert.equal(section.work.length, active ? 5 : 0);
    }
  }
  await check({ needed: 2, accepted: 1, contract: 0 }, checked, false);
  for (let i = 0; i < 5; i++) {
    insert.run("coder" + i, "new: PRIVATE", "running", home, home, i ? config.primary : config.service, 1, null);
  }
  Object.assign(assign, { status: "running", worker_id: "coder0" });
  await write();
  const waiting = "2026-12-26T06:29:00Z";
  event(book, 1, 572085, waiting, "lead.note", JSON.stringify({ task: book, worker: book, run: 1, schema: "board.contract.v1",
    state: "waiting", requires: [{ id: "APP-FLOW-C", purpose: "integration" }] }));
  await check({ needed: 1, accepted: 1, contract: 1 }, waiting, true);
  const accepted = "2026-12-26T06:50:00Z";
  event(book, 1, 572603, accepted, "lead.review_ok");
  await check({ needed: 1, accepted: 2, contract: 0 }, accepted, true);
});

test("HTTP shared sessions: off-page unlinked runs and host checks update without changing an empty plan", async t => {
  const home = await tempHome("board-runs-");
  const config = { primary: "design", service: "build", file: "work.json", name: "work", root: join(home, "receipts") };
  const server = await startWebServer({ SUPERVISOR_HOME: home, SUPERVISOR_QUEUE_RECEIPTS: JSON.stringify(config) });
  t.after(() => server.close());
  assert.equal((await server.get("/api/overview")).status, 200);
  const db = openStore(home);
  t.after(() => db.close());
  db.exec("INSERT INTO sessions (id,created_at,updated_at) VALUES ('design','',''),('build','','')");
  db.exec(`INSERT INTO tasks (id,title,worker,status,cwd,project_root,sandbox,prompt,created_at,updated_at,
    run_log,session_id,session_policy_revision,run_count,owned_paths,guard_policy)
    VALUES ('a','private','codex','running','wt','root','workspace-write','private','','','log','build',0,2,'["a"]','{}')`);
  await mkdir(join(home, "queues"));
  await writeFile(join(home, "queues", config.file), JSON.stringify({ name: "work", tasks: [] }));
  async function check(coding, testing) {
    const { status, body } = await server.get("/api/queues");
    assert.equal(status, 200);
    for (const id of ["design", "build"]) {
      const flow = sessionFlow([{ id, workers: [], now: [{ id: "a" }] }], body.queues);
      const section = queueFlow(flow.relevant[0]);
      assert.deepEqual(section.activity, flow.activity);
      assert.deepEqual([flow.activity.total.coding, flow.activity.service.unlinked, flow.activity.total.testing],
        [coding, coding, testing]);
      assert.deepEqual([section.rows.length, flow.plan.total, flow.plan.running, flow.awaiting], [0, 0, 0, 0]);
      assert.equal(section.noReserve, false);
    }
  }
  await check(1, 0);
  const update = db.prepare("UPDATE tasks SET status='completed',acceptance_results=?");
  update.run(JSON.stringify({ run: 2, status: "running" }));
  await check(0, 1);
  update.run(JSON.stringify({ run: 2, status: "passed", finished_at: completed.finished_at }));
  await check(0, 0);
});

test("shared backlog excludes private queues, issued and reviewed rows; stale receipts are not zero", () => {
  const activity = { primary: "example-project", service: "example-project-service", runs: [] };
  const tasks = Array.from({ length: 493 }, (_, i) => brief("wait-" + i, "deferred", "waiting for A"));
  const q = { ...snapshot("shared", [...tasks, brief("issuing", "issuing"), completed]), activity };
  for (const id of [activity.primary, activity.service]) {
    const page = { id, workers: [] };
    const local = { ...snapshot("private", [brief("local", "pending")]), name: id };
    const get = (shared, stale) => sessionFlow([page], [shared, structuredClone(shared), local], stale).backlog;
    assert.deepEqual(get(q), { undispatched: 493, ready: 0 });
    assert.equal(get(q, true), null);
    assert.equal(get({ ...q, activity: { ...activity, runs: null } }), null);
    assert.equal(sessionFlow([page], [local]).backlog, null);
    assert.equal(get({ ...q, tasks: [brief("?", "unknown")] }), null);
    const partial = { ...q, tasks: [...tasks, brief("?", "unknown")] };
    const fresh = sessionFlow([page], [partial, local]);
    assert.equal(fresh.backlog, null);
    assert.deepEqual(fresh.partialBacklog, { undispatched: 493, ready: 0, unknown: 1 });
    assert.equal(countRange(493, 1), "493–494");
    assert.equal(countRange(0, 1), "0–1");
    assert.equal(countRange(493, 0), "493");
    assert.equal(sessionFlow([page], [partial, local], true).partialBacklog, null);
    assert.equal(sessionFlow([page], [q]).partialBacklog, null);
    const next = { ...q, tasks: [brief("start", "pending"), ...tasks.slice(1)] };
    assert.deepEqual(get(next), { undispatched: 493, ready: 1 });
    assert.deepEqual(queueFlow(next).preview.map(task => task.id), ["start"]);
    assert.deepEqual(queueFlow(q).preview.map(task => task.id), ["wait-0", "wait-1", "wait-2"]);
  }
});
