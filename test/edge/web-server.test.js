// The read-only web API over a store with several sessions, a ghost row,
// explicit and derived titles, odd ids, and hostile paths.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { basename, join } from "node:path";
import { dispatchArgs, makeRepo, startWebServer, tempHome, waitFor, withMcp, openStore } from "./helpers.js";

const home = await tempHome("supervisor-web-");
const { dir: repo } = await makeRepo(join(home, "repo"));
let web;
let ids = {};

before(async () => {
  // Build the store through the real MCP server with the fake codex.
  await withMcp({ SUPERVISOR_HOME: home, FAKE_CODEX_SCENARIO: "commit-in-worktree" }, async ({ call }) => {
    const a = await call("create_worker", dispatchArgs("titled-1", repo, { session: { id: "s/with slash", title: "有标题的批次", note: "一句说明" } }));
    const b = await call("create_worker", dispatchArgs("titled-2", repo, { session: { id: "s/with slash" } }));
    const c = await call("create_worker", dispatchArgs("derived-1", join(home, "workspace"), { session: { id: "no-title" }, goal: { objective: "第一路的目标" } }));
    const d = await call("create_worker", dispatchArgs("loose", join(home, "workspace")));
    for (const w of [a, b, c, d]) await waitFor(call, w.id, (t) => t.status === "completed");
    ids = { a: a.id, b: b.id, c: c.id, d: d.id };
  });
  // A ghost row written by a dispatch that died: no pid, blank created_at.
  const db = openStore(home);
  // The run hosts of the workers above may still be writing their last rows.
  db.exec("PRAGMA busy_timeout=15000");
  db.prepare(`INSERT INTO tasks (id, title, worker, status, cwd, project_root, sandbox, prompt, created_at, updated_at, run_log, pid, session_id)
              VALUES ('ghost-1', 'ghost', 'codex', 'running', ?, ?, 'workspace-write', 'x', '', '', '/tmp/none', 0, 'no-title')`).run(home, home);
  db.close();
  web = await startWebServer({ SUPERVISOR_HOME: home });
});
after(() => web?.close());

test("overview groups by session, uses the recorded title or derives one, and settles the ghost", async () => {
  const { status, body } = await web.get("/api/overview");
  assert.equal(status, 200);
  assert.equal(body.total_workers, 5);
  const byId = Object.fromEntries(body.sessions.map((s) => [s.id, s]));
  assert.equal(byId["s/with slash"].title, "有标题的批次");
  assert.equal(byId["s/with slash"].title_derived, false);
  assert.equal(byId["s/with slash"].note, "一句说明");
  assert.equal(byId["s/with slash"].worker_count, 2);
  assert.equal(byId["no-title"].title, "第一路的目标", "derived from the goals when nobody set a title");
  assert.equal(byId["no-title"].title_derived, true);
  assert.equal(byId["no-title"].counts.lost, 1, "the ghost row is reconciled on read");
  assert.equal(byId.none.unsessioned, true);
  assert.equal(byId.none.worker_count, 1);
  assert.equal(body.active_workers, 0);
});

test("a session id with a slash round-trips through the URL", async () => {
  const { status, body } = await web.get(`/api/sessions/${encodeURIComponent("s/with slash")}`);
  assert.equal(status, 200);
  assert.equal(body.workers.length, 2);
  const row = body.workers.find((w) => w.id === ids.a);
  assert.equal(row.changed_file_count, 2, "the list count is the live git diff, not the stored event count");
  assert.equal(row.branch, `worker/${ids.a}`);
  assert.ok(row.duration_ms >= 0);
  assert.equal(row.prompt, undefined, "the list never carries the prompt");
});

test("worker detail carries the live diff, reports, commands, token usage and event kinds", async () => {
  const { body } = await web.get(`/api/workers/${ids.a}`);
  assert.equal(body.id, ids.a);
  assert.deepEqual(body.changed_files.map((f) => basename(f)).sort(), ["committed.txt", "uncommitted.txt"]);
  assert.equal(body.reports.length, 1);
  assert.match(body.reports[0], /committed one file/);
  assert.equal(body.commands.length, 1);
  assert.equal(body.usage.turns, 1);
  assert.ok(body.event_kinds.some((k) => k.kind === "turn.completed"));
  assert.equal(typeof body.prompt, "string");
});

test("events honour limit and kinds", async () => {
  const all = await web.get(`/api/workers/${ids.a}/events?limit=1000`);
  assert.ok(all.body.events.length >= 4);
  const one = await web.get(`/api/workers/${ids.a}/events?limit=1`);
  assert.equal(one.body.events.length, 1);
  const only = await web.get(`/api/workers/${ids.a}/events?kinds=turn.completed`);
  assert.ok(only.body.events.every((e) => e.type === "turn.completed"));
  const capped = await web.get(`/api/workers/${ids.a}/events?limit=99999`);
  assert.ok(capped.body.events.length <= 1000);
});

test("unknown ids, unknown routes, wrong methods and path traversal are all refused", async () => {
  assert.equal((await web.get("/api/workers/nope")).status, 404);
  assert.equal((await web.get("/api/workers/nope/events")).status, 404);
  assert.equal((await web.get("/api/sessions/nope")).status, 404);
  assert.equal((await web.get("/api/nothing")).status, 404);
  assert.equal((await web.get("/api/overview", { method: "POST" })).status, 405);
  const traversal = await web.get("/..%2F..%2Fpackage.json");
  assert.ok(traversal.status === 200 || traversal.status === 503 || traversal.status === 403);
  assert.ok(typeof traversal.body !== "object" || !traversal.body.name, "must not serve files outside web/dist");
});

test("a browser request that changes something is refused unless it comes from the board's own origin", async () => {
  const stop = `/api/workers/${encodeURIComponent(ids.a)}/chat/stop`;
  const other = await web.get(stop, { method: "POST", headers: { origin: "http://evil.example" } });
  assert.equal(other.status, 403);
  assert.equal(other.body.error, "cross_origin_refused");
  // A rebound DNS name makes Origin and Host agree; a loopback board still refuses it.
  const port = new URL(web.base).port;
  const rebound = await web.get(stop, { method: "POST", headers: { origin: `http://evil.example:${port}`, host: `evil.example:${port}` } });
  assert.equal(rebound.status, 403);
  const own = await web.get(stop, { method: "POST", headers: { origin: web.base } });
  assert.equal(own.status, 200);
  const noOrigin = await web.get(stop, { method: "POST" });
  assert.equal(noOrigin.status, 200);
  assert.equal((await web.get("/api/overview", { headers: { origin: "http://evil.example" } })).status, 200, "reads stay open");
});

test("the version endpoint describes the installed copy without contacting a registry", async () => {
  const { status, body } = await web.get("/api/version");
  assert.equal(status, 200);
  assert.equal(body.source, "local");
  assert.equal(body.update_available, false);
  assert.equal(typeof body.installed.version, "string");
});

// ---- the entry: which store, and what a taken port says

import { mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { SESSIONS_DDL, TASKS_DDL, TASK_EVENTS_DDL, TASK_EVENTS_INDEX_DDL } from "../../src/infra/store/schema.js";
import { spawn } from "node:child_process";
import { repoRoot } from "./helpers.js";

async function runEntry({ cwd, env, port = 0 }) {
  const child = spawn(process.execPath, [join(repoRoot, "src", "interface", "bin", "web-server.js")], {
    cwd,
    env: { ...process.env, SUPERVISOR_HOME: "", AGENT_SUPERVISOR_NO_UPDATE_CHECK: "1", ...env, SUPERVISOR_WEB_PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (c) => (out += c));
  child.stderr.on("data", (c) => (err += c));
  const started = Date.now();
  while (Date.now() - started < 6000 && !out.includes("web view on") && child.exitCode === null) {
    await new Promise((r) => setTimeout(r, 60));
  }
  const boundPort = Number(out.match(/http:\/\/127\.0\.0\.1:(\d+)/)?.[1]);
  return { child, port: boundPort, out: () => out, err: () => err, stop: () => child.kill("SIGTERM") };
}

test("without SUPERVISOR_HOME the entry reads the nearest .mcp.json above cwd", async () => {
  const projectHome = await tempHome("supervisor-mcpjson-store-");
  const project = join(await tempHome("supervisor-mcpjson-"), "proj");
  await mkdir(join(project, "deep", "er"), { recursive: true });
  await writeFile(join(project, ".mcp.json"), JSON.stringify({ mcpServers: { "agent-supervisor": { command: "node", env: { SUPERVISOR_HOME: projectHome } } } }));
  const run = await runEntry({ cwd: join(project, "deep", "er"), env: {} });
  try {
    assert.match(run.out(), /web view on/);
    assert.ok(run.out().includes(projectHome), `must open the store named in .mcp.json, got: ${run.out()}`);
    assert.match(run.out(), /from .*\.mcp\.json/);
    const overview = await (await fetch(`http://127.0.0.1:${run.port}/api/overview`)).json();
    assert.equal(overview.store, projectHome);
  } finally {
    run.stop();
  }
});

test("SUPERVISOR_HOME in the environment wins over .mcp.json", async () => {
  const envHome = await tempHome("supervisor-envhome-");
  const project = join(await tempHome("supervisor-mcpjson-"), "proj");
  await mkdir(project, { recursive: true });
  await writeFile(join(project, ".mcp.json"), JSON.stringify({ mcpServers: { "agent-supervisor": { env: { SUPERVISOR_HOME: "/nowhere/else" } } } }));
  const run = await runEntry({ cwd: project, env: { SUPERVISOR_HOME: envHome } });
  try {
    assert.ok(run.out().includes(envHome), run.out());
    assert.match(run.out(), /\(SUPERVISOR_HOME\)/);
  } finally {
    run.stop();
  }
});

test("a taken port is reported in one sentence with the way out, exit code 1", async () => {
  const first = await runEntry({ cwd: home, env: { SUPERVISOR_HOME: home } });
  const port = first.port;
  try {
    assert.match(first.out(), /web view on/);
    const second = await runEntry({ cwd: home, env: { SUPERVISOR_HOME: home }, port });
    const deadline = Date.now() + 6000;
    while (second.child.exitCode === null && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    assert.equal(second.child.exitCode, 1);
    assert.match(second.err(), new RegExp(`port ${port} on 127\\.0\\.0\\.1 is already in use`));
    assert.match(second.err(), /SUPERVISOR_WEB_PORT=8080/);
    assert.doesNotMatch(second.err(), /at Server\.setupListenHandle/, "no stack trace for a taken port");
  } finally {
    first.stop();
  }
});

// ---- pagination

test("the overview and a session page with limit/offset and say whether there is more", async () => {
  const first = await web.get("/api/overview?limit=1&offset=0");
  assert.equal(first.body.sessions.length, 1);
  assert.equal(first.body.total_sessions, 3);
  assert.equal(first.body.has_more, true);
  const second = await web.get("/api/overview?limit=1&offset=1");
  assert.equal(second.body.sessions.length, 1);
  assert.notEqual(second.body.sessions[0].id, first.body.sessions[0].id, "offset moves to the next session");
  const last = await web.get("/api/overview?limit=2&offset=2");
  assert.equal(last.body.sessions.length, 1);
  assert.equal(last.body.has_more, false);
  const beyond = await web.get("/api/overview?limit=5&offset=50");
  assert.equal(beyond.body.sessions.length, 0);
  assert.equal(beyond.body.has_more, false);
  assert.equal(beyond.body.total_workers, 5, "totals describe the whole store, not the page");

  const page = await web.get(`/api/sessions/${encodeURIComponent("s/with slash")}?limit=1&offset=0`);
  assert.equal(page.body.workers.length, 1);
  assert.equal(page.body.worker_count, 2, "the session summary counts every worker");
  assert.equal(page.body.has_more, true);
  assert.equal(page.body.workers[0].id, ids.a, "workers come in dispatch order");
  const next = await web.get(`/api/sessions/${encodeURIComponent("s/with slash")}?limit=1&offset=1`);
  assert.equal(next.body.workers[0].id, ids.b);
  assert.equal(next.body.has_more, false);

  const clamped = await web.get("/api/overview?limit=99999&offset=-5");
  assert.equal(clamped.body.limit, 200);
  assert.equal(clamped.body.offset, 0);
  const garbage = await web.get("/api/overview?limit=abc&offset=xyz");
  assert.equal(garbage.body.limit, 20);
  assert.equal(garbage.body.offset, 0);
});

test("queue summaries expose only current passed times and the manual commit, not private notes", async () => {
  const db = openStore(home);
  const time = "2026-12-21T02:17:13Z";
  try {
    const set = db.prepare("UPDATE tasks SET run_count=4, acceptance_results=? WHERE id=?");
    set.run(JSON.stringify({run:4,status:"passed",finished_at:time}),ids.a);
    set.run(JSON.stringify({run:3,status:"passed",finished_at:time}),ids.b);
  } finally { db.close(); }
  const page = await web.get("/api/sessions/s%2Fwith%20slash?limit=1&offset=1");
  assert.deepEqual(page.body.check_times,{[ids.a]:time});
  const sha = "f".repeat(40);
  await mkdir(join(home,"queues"),{recursive:true});
  await writeFile(join(home,"queues","demo.json"),JSON.stringify({tasks:[
    {id:"a",status:"manual",leadEvidence:"Integration "+sha+" : private details"},
    {id:"b",status:"manual",leadEvidence:"Integration partial"},
    {id:"c",status:"done",leadEvidence:"Integration "+sha}
  ]}));
  const {body} = await web.get("/api/queues");
  assert.deepEqual(body.queues[0].tasks.map(t=>t.manual_head),[sha,null,null]);
  assert.equal(body.queues[0].counts.landed,undefined);
  assert.ok(!JSON.stringify(body).includes("private details"));
});

const checkedAt = "2026-11-12T10:04:31Z";
const landedAt = "2026-11-12T11:05:02Z";
const head = "a".repeat(40);
const checkpoint = "b".repeat(40);
const base = "c".repeat(40);

async function receiptBoard(t, cards) {
  const root = await tempHome("queue-receipts-");
  await mkdir(join(root, "data"));
  await mkdir(join(root, "queues"));
  const db = openStore(root);
  t.after(() => db.close());
  db.exec(TASKS_DDL + SESSIONS_DDL + TASK_EVENTS_DDL + TASK_EVENTS_INDEX_DDL);
  db.exec("ALTER TABLE sessions ADD COLUMN policy_revision INTEGER DEFAULT 0");
  db.exec("INSERT INTO sessions (id,created_at,updated_at) VALUES ('batch','',''),('other-service','','')");
  const tasks = cards.map(({ id, child, briefFile, ...fields }) => ({
    id, status: "done", runner: "codex", cwd: child ? join(root, "checkpoint") : root,
    brief: briefFile ? join(root, "briefs", briefFile) : undefined,
    worker_id: "worker-" + id, result: { workerId: "worker-" + id, run: 1 },
    finished_at: "2026-11-12T09:00:00Z", error: "obsolete", ...fields
  }));
  const insert = db.prepare(`INSERT INTO tasks (id, title, worker, status, cwd, project_root, sandbox, prompt,
    created_at, updated_at, run_log, session_id, session_policy_revision, run_count, acceptance_results, followup_of)
    VALUES (?, ?, 'codex','completed','worktree',?,'workspace-write','PRIVATE prompt','','','PRIVATE log','batch',0,1,?,?)`);
  for (const task of tasks) {
    insert.run("worker-" + task.id, task.id + ": work", task.cwd,
      JSON.stringify({ run: 1, status: "passed", passed: true, finished_at: checkedAt, checks: ["PRIVATE command"] }),
      task.followup_of ?? null);
  }
  const file = join(root, "queues", "batch.json");
  const bytes = JSON.stringify({ tasks, maxAwaitingLead: 3 });
  await writeFile(file, bytes);
  const mtime = (await stat(file)).mtimeMs;
  const server = await startWebServer({ SUPERVISOR_HOME: root });
  t.after(() => server.close());
  async function read() {
    const version = db.prepare("PRAGMA data_version").get().data_version;
    const { status, body } = await server.get("/api/queues");
    assert.equal(status, 200);
    assert.equal(db.prepare("PRAGMA data_version").get().data_version, version);
    assert.equal(await readFile(file, "utf8"), bytes);
    assert.equal((await stat(file)).mtimeMs, mtime);
    assert.doesNotMatch(JSON.stringify(body), /PRIVATE|checkpoint|project_root|acceptance_results/);
    assert.ok(!JSON.stringify(body).includes(JSON.stringify(root).slice(1, -1)));
    const [queue] = body.queues;
    assert.equal(queue.dispatcher, false);
    assert.equal(queue.lead_limit, 3);
    assert.ok(queue.tasks.every(row => row.projection));
    return queue;
  }
  function event(id, payload, { run = 1, actor = "supervisor", type = payload.type } = {}) {
    const worker = "worker-" + id;
    db.prepare(`INSERT INTO task_events (task_id,run_id,seq,created_at,actor,event_type,payload)
      SELECT ?,?,COALESCE(MAX(seq),0)+1,?,?,?,? FROM task_events WHERE task_id=?`)
      .run(worker, "run-" + worker + "-" + run, landedAt, actor, type,
        typeof payload === "string" ? payload : JSON.stringify(payload), worker);
  }
  function land(id, source, overrides = {}, options = {}) {
    const task = tasks.find(row => row.id === id);
    const branch = task.followup_of ? "contract" : "main";
    const run = options.run ?? 1;
    db.prepare("UPDATE tasks SET landed_head=?, landed_at=?, landed_branch=? WHERE id=?")
      .run(head, landedAt, branch, "worker-" + id);
    const payload = { type: "supervisor.landed", source, head, target: task.cwd + "/", branch, landed_at: landedAt };
    if (source === "manual_integration") {
      payload.manual_integration = { head, base, worker: checkpoint, run,
        acceptance: run === 2 ? "failed" : "passed", evidence: "PRIVATE evidence" };
      payload.already_landed = [base, checkpoint];
    }
    if (source === "patch_equivalent") payload.already_landed = [checkpoint];
    event(id, { ...payload, ...overrides }, options);
  }
  return { read, db, event, land, root };
}

test("one unchanged legacy queue loses all five handoff clocks on receipt, including a failed second check", async t => {
  const { read, db, event, land } = await receiptBoard(t, [
    { id: "alpha" }, { id: "beta" },
    { id: "first", child: true, followup_of: "worker-alpha" },
    { id: "second", child: true, followup_of: "worker-beta" }, { id: "last" }
  ]);
  event("alpha", { type: "lead.note", text: "PRIVATE note", run: 1 }, { actor: "lead" });
  const before = await read();
  assert.deepEqual(before.counts, { done: 5 });
  assert.ok(before.tasks.every(task => task.finished_at === checkedAt && task.acceptance === "passed"));
  for (const id of ["alpha", "beta"]) {
    event(id, { type: "lead.rework", run: 1, text: "PRIVATE return" }, { actor: "lead" });
  }
  const returned = await read();
  assert.deepEqual(returned.counts, { blocked: 2, done: 3 });
  assert.ok(returned.tasks.slice(0, 2).every(task => task.finished_at === null && task.error === null));
  for (const id of ["alpha", "beta"]) land(id, "patch_equivalent");
  for (const id of ["first", "second"]) land(id, "manual_integration");
  db.prepare("UPDATE tasks SET run_count=2, acceptance_results=?, error='PRIVATE error' WHERE id='worker-last'")
    .run(JSON.stringify({ run: 2, status: "failed", passed: false, finished_at: checkedAt }));
  land("last", "manual_integration", {}, { run: 2 });
  const after = await read();
  assert.deepEqual(after.counts, { landed: 5 });
  assert.equal(after.active_count, 0);
  assert.ok(after.tasks.every(task => task.status === "landed" && task.landed_head === head &&
    task.finished_at === null && task.error === null));
  assert.deepEqual(after.tasks.map(task => task.run_count), [1, 1, 1, 1, 2]);
  assert.equal(after.tasks.at(-1).acceptance, "failed");
});

test("a busy store leaves the plan visible and the next poll reads the receipt", async t => {
  const { read, db, land } = await receiptBoard(t, [{ id: "shipped" }, { id: "future", status: "pending",
    worker_id: null, result: null }]);
  land("shipped", "git_land");
  db.exec("BEGIN EXCLUSIVE");
  try {
    assert.deepEqual((await read()).counts, { unknown: 1, pending: 1 });
  } finally {
    db.exec("ROLLBACK");
  }
  assert.deepEqual((await read()).counts, { landed: 1, pending: 1 });
});

test("historical separators and an omitted parent still identify the original worker", async t => {
  const { db, land, read } = await receiptBoard(t, [
    { id: "prefix" }, { id: "prefix-long" }, { id: "child", child: true },
    { id: "conflicting-parent", followup_of: "worker-prefix-long" }
  ]);
  db.exec(`UPDATE tasks SET title='prefix-long · Work' WHERE id IN ('worker-prefix','worker-prefix-long');
    UPDATE tasks SET followup_of='worker-prefix' WHERE id IN ('worker-child','worker-conflicting-parent');`);
  for (const id of ["prefix", "prefix-long", "child", "conflicting-parent"]) land(id, "manual_integration");
  const queue = await read();
  assert.deepEqual(queue.tasks.map(task => task.status), ["unknown", "landed", "landed", "unknown"]);
});

test("historical descriptive titles and side queues require a matching current Git receipt", async t => {
  const cards = [
    { id: "main", brief: { title: "Descriptive title", session: { id: "batch" } } },
    { id: "side", worker_id: undefined, brief: { title: "Descriptive title", session: { id: "program" } } },
    { id: "external", brief: "PRIVATE path" },
    { id: "wrong-session", session_id: "batch" }, { id: "wrong-brief", brief: { session: { id: "batch" } } },
    { id: "wrong-title", brief: { title: "Different" } }, { id: "wrong-root" },
    { id: "wrong-brief-root", brief: { cwd: "relative" } }, { id: "no-head" },
    { id: "wrong-run", run: 2 }, { id: "wrong-worker" }, { id: "stale" }, { id: "wrong-head" },
    { id: "missing" }, { id: "wrong-source" }, { id: "wrong-target" }
  ];
  const { db, land, read, root } = await receiptBoard(t, cards.map(card => ({
    ...card, status: "landed", result: {
      workerId: card.id === "wrong-worker" ? "worker-side" : "worker-" + card.id,
      run: 1, head: card.id === "wrong-head" ? checkpoint : card.id === "no-head" ? undefined : head
    }
  })));
  db.exec(`INSERT INTO sessions (id,created_at,updated_at) VALUES ('program','','');
    UPDATE tasks SET title='Descriptive title';
    UPDATE tasks SET session_id='program' WHERE id!='worker-main';
    UPDATE tasks SET run_count=2 WHERE id='worker-stale';`);
  db.prepare("UPDATE tasks SET project_root=? WHERE id='worker-wrong-root'").run(join(root, "different"));
  for (const { id } of cards) {
    if (id === "missing") continue;
    const target = id === "wrong-target" || id === "wrong-root" ? join(root, "different") : root;
    land(id, id === "wrong-source" ? "unrecognized" : "git_land", { target }, { run: id === "stale" ? 2 : 1 });
  }
  const queue = await read();
  assert.deepEqual(queue.tasks.filter(task => task.status === "landed").map(task => task.id), ["main", "side", "external"]);
  assert.deepEqual(queue.counts, { landed: 3, unknown: cards.length - 3 });
  assert.ok(queue.tasks.every(task => task.finished_at === null));
});

test("legacy receipts bind by target or a local brief, not by membership in the original worker SHA list", async t => {
  const cards = [
    { id: "tuple", result: { workerId: "worker-tuple", run: 1, head } },
    { id: "patch", briefFile: "patch.json" }, { id: "git", briefFile: "group/git.json" },
    { id: "conflict", briefFile: "patch.json", result: { workerId: "worker-conflict", run: 1, head: base } },
    { id: "outside", briefFile: "../external/outside.json" }, { id: "linked", briefFile: "link/outside.json" },
    { id: "absent", briefFile: "missing.json" }, { id: "bad", briefFile: "bad.json" },
    { id: "other", briefFile: "other.json", result: { workerId: "worker-other", run: 1, head } },
    { id: "incomplete", briefFile: "patch.json" },
    { id: "invalid", briefFile: "patch.json" }, { id: "forged", briefFile: "patch.json" }
  ];
  const { db, read, root, land } = await receiptBoard(t, cards.map(card => ({ ...card, status: "landed" })));
  const dir = join(root, "briefs");
  await mkdir(join(dir, "group"), { recursive: true });
  const brief = { title: "Descriptive title", session: { id: "batch" }, cwd: root, task: "PRIVATE brief" };
  const file = join(dir, "patch.json");
  await writeFile(file, JSON.stringify(brief));
  await writeFile(join(dir, "group", "git.json"), JSON.stringify(brief));
  await mkdir(join(root, "external"));
  await writeFile(join(root, "external", "outside.json"), JSON.stringify(brief));
  await symlink(join(root, "external"), join(dir, "link"), "junction");
  await writeFile(join(dir, "other.json"), JSON.stringify({ ...brief, session: { id: "other-service" } }));
  await writeFile(join(dir, "bad.json"), "{");
  db.exec("UPDATE tasks SET title='Descriptive title'");
  for (const { id } of cards) {
    if (id === "incomplete") land(id, "patch_equivalent", { already_landed: [] });
    else if (id === "invalid") land(id, "patch_equivalent", { already_landed: [checkpoint, "partial"] });
    else if (id === "forged") land(id, "patch_equivalent", {}, { actor: "lead" });
    else land(id, id === "git" ? "git_land" : "patch_equivalent");
  }
  const first = await read();
  assert.deepEqual(first.tasks.filter(task => task.landed_head === head).map(task => task.id), ["tuple", "patch", "git"]);
  assert.deepEqual(first.counts, { landed: 3, unknown: cards.length - 3 });
  await writeFile(file, JSON.stringify({ ...brief, title: "Changed" }));
  const next = await read();
  assert.equal(next.tasks.find(task => task.id === "patch").status, "unknown");
  assert.equal(next.tasks.find(task => task.id === "git").status, "landed");
  await writeFile(file, JSON.stringify(brief));
  assert.deepEqual((await read()).counts, first.counts);
});

test("a stale top-level run follows the same worker forward, but never a future attempt", async t => {
  const { db, land, read } = await receiptBoard(t, [
    { id: "resumed", run: 1 }, { id: "future", run: 3 }, { id: "foreign", run: 1 }
  ]);
  land("foreign", "git_land");
  db.prepare("UPDATE tasks SET run_count=2, acceptance_results=?")
    .run(JSON.stringify({ run: 2, status: "passed", passed: true, finished_at: checkedAt }));
  const first = await read();
  assert.deepEqual(first.tasks.map(task => task.status), ["done", "unknown", "unknown"]);
  assert.equal(first.tasks[0].run_count, 2);
  assert.equal(first.tasks[0].finished_at, checkedAt);
  land("resumed", "git_land", {}, { run: 2 });
  land("future", "git_land", {}, { run: 2 });
  assert.deepEqual((await read()).tasks.map(task => task.status), ["landed", "unknown", "unknown"]);
});

test("only matching identities and complete receipts count; rework is a decision, not a handoff", async t => {
  const invalid = ["session", "cwd", "title", "actor", "branch", "target", "head", "date", "stale", "missing",
    "damaged", "type", "zero", "patch", "nested", "parent", "runner"];
  const { read, db, event, land, root } = await receiptBoard(t, [
    ...invalid.map(id => id === "parent" ? { id, followup_of: "worker-git" } : { id }),
    { id: "git", worker_id: undefined }, { id: "manual-land" },
    { id: "returned" }, { id: "again" }, { id: "not-returned" }, { id: "bad-check" },
    { id: "manual", status: "manual", leadEvidence: "Integration " + head + " PRIVATE note" },
    { id: "excluded", status: "excluded" }, { id: "revision", session_policy_revision: 1 },
    { id: "conflict", result: { workerId: "worker-git" } },
    { id: "queue-only", status: "landed", landed_head: head, projection: true }
  ]);
  for (const id of ["git", "again", "session", "cwd", "title", "zero", "revision", "conflict", "parent", "runner",
    "manual", "excluded", "returned", "stale"]) land(id, "git_land");
  land("manual-land", "manual_integration");
  land("actor", "git_land", {}, { actor: "lead" });
  land("type", "git_land", { type: "lead.note" }, { type: "supervisor.landed" });
  land("branch", "git_land", { branch: "other" });
  land("target", "git_land", { target: join(root, "other") });
  land("head", "git_land", { head: checkpoint });
  land("date", "git_land", { landed_at: checkedAt });
  land("patch", "patch_equivalent", { already_landed: null });
  land("nested", "manual_integration", { manual_integration: {
    run: 2, worker: checkpoint, head, base, acceptance: "passed", evidence: "PRIVATE"
  } });
  event("damaged", "{", { type: "supervisor.landed" });
  event("returned", { type: "lead.rework", run: 1, text: "PRIVATE" }, { actor: "lead" });
  event("not-returned", { type: "lead.rework", run: 2 }, { actor: "lead" });
  event("not-returned", { type: "lead.rework", run: 1 });
  db.prepare("UPDATE tasks SET project_root=? WHERE id='worker-cwd'").run(join(root, "other"));
  db.prepare("UPDATE tasks SET landed_head=? WHERE id IN ('worker-damaged','worker-missing')").run(head);
  db.exec(`UPDATE tasks SET session_id='other-service' WHERE id='worker-session';
    UPDATE tasks SET title='title-other: work' WHERE id='worker-title';
    UPDATE tasks SET followup_of='worker-else' WHERE id='worker-parent';
    UPDATE tasks SET worker='claude' WHERE id='worker-runner';
    UPDATE tasks SET run_count=0 WHERE id='worker-zero';
    UPDATE tasks SET run_count=2 WHERE id IN ('worker-stale','worker-again');
    UPDATE tasks SET status='running',phase='editing' WHERE id='worker-again';
    UPDATE tasks SET acceptance_results='{' WHERE id='worker-bad-check';`);
  const queue = await read();
  const byId = Object.fromEntries(queue.tasks.map(task => [task.id, task]));
  for (const id of [...invalid, "revision", "conflict", "queue-only", "bad-check"]) {
    assert.equal(byId[id].status, "unknown", id);
    assert.equal(byId[id].landed_head, null);
    assert.equal(byId[id].finished_at, null);
  }
  assert.equal(byId.git.status, "landed");
  assert.equal(byId["manual-land"].status, "landed");
  assert.equal(byId.returned.status, "blocked");
  assert.match(byId.returned.phase, /rework/);
  assert.equal(byId.returned.finished_at, null);
  assert.equal(byId["not-returned"].status, "done");
  assert.equal(byId.again.phase, "rework");
  assert.equal(byId.again.acceptance, null);
  assert.equal(byId.manual.manual_head, head);
  assert.equal(byId.excluded.status, "excluded");
  assert.deepEqual(queue.counts, { unknown: invalid.length + 4, landed: 2, blocked: 1, running: 1,
    done: 1, manual: 1, excluded: 1 });
});

test("reading an unverified queue without a store does not initialize one", async t => {
  const root = await tempHome("queue-no-store-");
  await mkdir(join(root, "queues"));
  await writeFile(join(root, "queues", "example.json"), JSON.stringify({ tasks: [
    { id: "missing", worker_id: "absent", status: "landed", landed_head: head, acceptance: "passed", run_count: 5 },
    { id: "waiting", status: "pending" }
  ] }));
  await writeFile(join(root, "queues", "partial.json"), "{");
  const server = await startWebServer({ SUPERVISOR_HOME: root });
  t.after(() => server.close());
  const { body } = await server.get("/api/queues");
  assert.equal(body.queues.length, 1);
  assert.deepEqual(body.queues[0].counts, { unknown: 1, pending: 1 });
  assert.equal(body.queues[0].tasks[0].landed_head, null);
  await assert.rejects(stat(join(root, "data", "supervisor.sqlite")), { code: "ENOENT" });
});
