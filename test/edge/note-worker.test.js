import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { dispatchArgs, openStore, tempHome, waitFor, withMcp } from "./helpers.js";

test("note_worker records lead decisions in order after acceptance passes", async (t) => {
  const home = await tempHome("supervisor-note-worker-");
  await withMcp({ SUPERVISOR_HOME: home, AGENT_SUPERVISOR_TOOLS: "" }, async ({ client, call }) => {
    const { tools } = await client.listTools();
    const tool = tools.find(({ name }) => name === "note_worker");
    assert.ok(tool, "note_worker is registered by default");
    const schemaChars = JSON.stringify(tool).length;
    const defaultSchemaChars = tools.reduce((sum, entry) => sum + JSON.stringify(entry).length, 0);
    t.diagnostic(`note_worker: ${schemaChars} characters; default tools: ${defaultSchemaChars} characters`);
    assert.ok(schemaChars <= 610, "note_worker should stay near 600 characters");

    const worker = await call("create_worker", dispatchArgs("reviewed", join(home, "workspace"), {
      acceptance: { commands: ['node -e "process.exit(0)"'] }
    }));
    assert.ok(worker.id, JSON.stringify(worker));
    const task_id = worker.id;
    const settled = await waitFor(call, task_id, (task) => task.status === "completed" && task.exit_code === 0);
    assert.equal(settled.acceptance, "passed");

    const decisions = [
      { kind: "rework", text: "Cover the missing case." },
      { kind: "escalated", text: "Ask for another review." },
      { kind: "review_ok" }
    ];
    for (const decision of decisions) {
      assert.deepEqual(await call("note_worker", { task_id, ...decision }), {
        recorded: true, task_id, kind: decision.kind
      });
    }
    const { events } = await call("get_worker", {
      task_id, include: ["events"], event_kinds: ["lead.rework", "lead.escalated", "lead.review_ok"]
    });
    assert.deepEqual(events, [
      { type: "lead.rework", text: decisions[0].text, run: 1 },
      { type: "lead.escalated", text: decisions[1].text, run: 1 },
      { type: "lead.review_ok", text: null, run: 1 }
    ]);
    assert.deepEqual(await call("note_worker", { task_id: "missing-task", kind: "note" }), {
      error: "task_not_found", task_id: "missing-task"
    });

    // A pass left on the row from an earlier run does not count for this one.
    const db = openStore(home);
    const row = db.prepare("SELECT acceptance_results FROM tasks WHERE id = ?").get(task_id);
    db.prepare("UPDATE tasks SET acceptance_results = ? WHERE id = ?").run(JSON.stringify({ ...JSON.parse(row.acceptance_results), run: 0 }), task_id);
    db.close();
    assert.equal((await call("note_worker", { task_id, kind: "review_ok" })).error, "acceptance_not_passed");

    const invalid = await client.callTool({ name: "note_worker", arguments: { task_id, kind: "unknown_decision" } });
    assert.equal(invalid.isError, true);
    assert.match(invalid.content[0].text, /Invalid arguments for tool note_worker/);
  });
});

test("note_worker rejects review_ok without acceptance unless the waiver reason is recorded", async () => {
  const home = await tempHome("supervisor-note-waiver-");
  await withMcp({ SUPERVISOR_HOME: home }, async ({ call }) => {
    const worker = await call("create_worker", dispatchArgs("unchecked", join(home, "workspace")));
    assert.ok(worker.id, JSON.stringify(worker));
    const task_id = worker.id;
    const settled = await waitFor(call, task_id, (task) => task.status === "completed" && task.exit_code === 0);
    assert.equal(settled.acceptance, null);

    const review = { task_id, kind: "review_ok" };
    const eventQuery = { task_id, include: ["events"], event_kinds: ["lead.review_ok"] };
    const refused = await call("note_worker", review);
    assert.equal(refused.error, "acceptance_not_passed");
    assert.deepEqual((await call("get_worker", eventQuery)).events, []);

    const acceptance_waived = "The lead verified the changes manually.";
    assert.deepEqual(await call("note_worker", { ...review, acceptance_waived }), { ...review, recorded: true });
    assert.deepEqual((await call("get_worker", eventQuery)).events, [
      { type: "lead.review_ok", text: null, run: 1, acceptance_waived }
    ]);
  });
});

// A waiver excuses acceptance, not a worker still running: until it settles
// its acceptance_results can still be the previous run's.
test("note_worker refuses review_ok on a worker that has not settled, waiver or not", async () => {
  const home = await tempHome("supervisor-note-active-");
  await withMcp({ SUPERVISOR_HOME: home, FAKE_CODEX_SCENARIO: "hang" }, async ({ call }) => {
    const worker = await call("create_worker", dispatchArgs("running", join(home, "workspace")));
    assert.ok(worker.id, JSON.stringify(worker));
    const task_id = worker.id;
    await waitFor(call, task_id, (task) => task.status === "running");
    const refused = await call("note_worker", { task_id, kind: "review_ok", acceptance_waived: "The lead verified the changes manually." });
    assert.equal(refused.error, "worker_not_settled");
    assert.deepEqual((await call("get_worker", { task_id, include: ["events"], event_kinds: ["lead.review_ok"] })).events, []);
    assert.equal((await call("note_worker", { task_id, kind: "rework", text: "Stop, wrong file." })).recorded, true, "other decisions need no settled worker");
    await call("cancel_worker", { task_id });
  });
});
