import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tempHome, withMcp, dispatchArgs, waitFor, makeRepo } from "./helpers.js";

test("a probe pins the same files and contracts without receiving the implementation payload", async () => {
  const home = await tempHome("supervisor-probe-context-");
  const { dir: cwd } = await makeRepo(join(home,"repo"));
  const file = join(home,"input.rs");
  await writeFile(file,"ONLY_THE_IMPLEMENTER_NEEDS_THIS_BODY");
  const context = { files:[{path:file}], contracts:["Keep the boundary intact"] };
  await withMcp({ SUPERVISOR_HOME: home, FAKE_CODEX_SCENARIO:"echo-prompt" }, async ({call}) => {
    async function echoed(record) {
      assert.ok(record.id, JSON.stringify(record));
      await waitFor(call,record.id,row=>row.exit_code===0);
      return call("get_worker",{task_id:record.id,max_chars:0,include:["result"]});
    }
    const probe = await echoed(await call("preflight_worker",{
      cwd, sandbox:{mode:"workspace-write"}, owned_paths:["result.txt"], context, probe_commands:["ls -la"]
    }));
    assert.match(probe.reports[0],/ls -la/);
    assert.match(probe.reports[0],/Keep the boundary intact/);
    assert.doesNotMatch(probe.reports[0],/ONLY_THE_IMPLEMENTER_NEEDS_THIS_BODY/);
    const worker = await echoed(await call("create_worker",dispatchArgs("ordinary",cwd,{owned_paths:[],context})));
    assert.match(worker.reports[0],/ONLY_THE_IMPLEMENTER_NEEDS_THIS_BODY/);
    assert.equal(worker.input_context.source_refs[0].sha256,probe.input_context.source_refs[0].sha256);
    assert.match(probe.input_context.source_refs[0].sha256,/^[a-f0-9]{64}$/);
  });
});

test("uncommitted input references are pinned and resume rejects drift until a new input is supplied", async () => {
  const home = await tempHome("supervisor-context-");
  const input = join(home, "uncommitted.md");await writeFile(input,"current input");
  await withMcp({ SUPERVISOR_HOME: home, FAKE_CODEX_SCENARIO: "echo-prompt" }, async ({ call }) => {
    const worker = await call("create_worker", dispatchArgs("read input", join(home,"workspace"), { owned_paths: [], context: { files: [{ path: input }], contracts: ["Do not modify the input"] } }));
    await waitFor(call,worker.id,row=>row.exit_code===0);
    const result = await call("get_worker", { task_id: worker.id, max_chars: 0, include: ["result"] });
    assert.match(result.reports[0],/Handoff/);assert.ok(result.reports[0].includes(input));
    assert.match(result.input_context.source_refs[0].sha256,/^[a-f0-9]{64}$/);
    await writeFile(input,"changed input");
    const refused = await call("resume_worker", { task_id: worker.id, prompt: "same input" });
    assert.match(refused.message ?? refused.reason ?? "",/context source changed/);
    const resumed = await call("resume_worker", { task_id: worker.id, prompt: "new input authorized", context_files: [{path:input}] });
    assert.equal(resumed.run_count,2);
    await waitFor(call,worker.id,row=>row.exit_code===0&&row.run_count===2);
  });
});
