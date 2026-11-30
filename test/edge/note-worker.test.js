import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { dispatchArgs, tempHome, waitFor, withMcp } from "./helpers.js";

test("note_worker records lead decisions in order after acceptance passes", async (t) => {
  const home = await tempHome("supervisor-note-worker-");
  await withMcp({ SUPERVISOR_HOME: home, AGENT_SUPERVISOR_TOOLS: "" }, async ({ client, call }) => {
    const { tools } = await client.listTools();
    const tool = tools.find(({ name }) => name === "note_worker");
    assert.ok(tool, "note_worker is registered by default");
    const schemaChars = JSON.stringify(tool).length;
    const defaultSchemaChars = tools.reduce((sum, entry) => sum + JSON.stringify(entry).length, 0);
    t.diagnostic(`note_worker: ${schemaChars} characters; default tools: ${defaultSchemaChars} characters`);
    assert.ok(schemaChars <= 525, "note_worker should stay near 500 characters");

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
      { type: "lead.rework", text: decisions[0].text },
      { type: "lead.escalated", text: decisions[1].text },
      { type: "lead.review_ok", text: null }
    ]);
    assert.deepEqual(await call("note_worker", { task_id: "missing-task", kind: "note" }), {
      error: "task_not_found", task_id: "missing-task"
    });

    const invalid = await client.callTool({ name: "note_worker", arguments: { task_id, kind: "fable" } });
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
      { type: "lead.review_ok", text: null, acceptance_waived }
    ]);
  });
});
