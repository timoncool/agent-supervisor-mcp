import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { inlineContextFiles } from "../../src/infra/context-files.js";
import { dispatchArgs, tempHome, waitFor, withMcp } from "./helpers.js";

const files = { "/repo/a.rs": "fn a() {}", "/repo/b.rs": "x".repeat(50), "/repo/c.rs": "fn c() {}" };
const sha = (text) => createHash("sha256").update(text).digest("hex");
const ref = (path) => ({ path, sha256: path in files ? sha(files[path]) : "0".repeat(64) });
const io = {
  read: (path) => {
    if (!(path in files)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
    return Buffer.from(files[path]);
  },
  size: (path) => {
    if (!(path in files)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
    return Buffer.byteLength(files[path]);
  }
};

test("context files are included in full", async () => {
  const { text } = await inlineContextFiles([ref("/repo/a.rs"), ref("/repo/c.rs")], io);
  assert.match(text, /<file path="\/repo\/a.rs">\nfn a\(\) \{\}\n<\/file>/);
  assert.match(text, /<file path="\/repo\/c.rs">/);
  assert.doesNotMatch(text, /Not included/);
});

test("files over the budget, unreadable or changed while the prompt was built are named, not dropped silently", async () => {
  const changed = { path: "/repo/c.rs", sha256: sha("an older version") };
  const { text } = await inlineContextFiles([ref("/repo/a.rs"), ref("/repo/b.rs"), ref("/repo/gone.rs"), changed], { ...io, maxChars: 20 });
  assert.match(text, /<file path="\/repo\/a.rs">/);
  assert.match(text, /Not included, read only if you need them:/);
  assert.match(text, /- \/repo\/b.rs \(over the 20-character inline budget\)/);
  assert.match(text, /- \/repo\/gone.rs \(unreadable: ENOENT\)/);
  assert.match(text, /- \/repo\/c.rs \(changed while the prompt was built\)/);
  assert.doesNotMatch(text, /fn c\(\)/);
});

test("when nothing fits, the worker is told to read the files, not that they are included", async () => {
  const { text, included } = await inlineContextFiles([ref("/repo/b.rs")], { ...io, maxChars: 20 });
  assert.equal(included, 0, "nothing went in, so nothing counts as delivered");
  assert.doesNotMatch(text, /included in full|do not read them again/);
  assert.match(text, /read them yourself:\n- \/repo\/b.rs/);
});

test("a file far over the budget is not read at all", async () => {
  let reads = 0;
  const { text } = await inlineContextFiles([ref("/repo/b.rs")], { size: () => 10_000, read: () => { reads += 1; return Buffer.from(""); }, maxChars: 20 });
  assert.equal(reads, 0);
  assert.match(text, /over the 20-character inline budget/);
});

test("a file that grew past the budget after its size was checked is skipped", async () => {
  const { text, included } = await inlineContextFiles([ref("/repo/a.rs")], { size: () => 1, read: (path, limit) => Buffer.alloc(limit + 1, 120), maxChars: 20 });
  assert.equal(included, 0);
  assert.match(text, /- \/repo\/a.rs \(over the 20-character inline budget\)/);
});

test("no context means no section", async () => {
  assert.deepEqual(await inlineContextFiles([], io), { text: "", included: 0 });
  assert.deepEqual(await inlineContextFiles(undefined, io), { text: "", included: 0 });
});

test("the files reach the first run ahead of the task, and a resume does not repeat them", async () => {
  const home = await tempHome("supervisor-context-inline-");
  const input = join(home, "notes.md");
  await writeFile(input, "INLINE-MARKER the notes the lead picked");
  await withMcp({ SUPERVISOR_HOME: home, FAKE_CODEX_SCENARIO: "echo-prompt" }, async ({ call }) => {
    const worker = await call("create_worker", dispatchArgs("inline", join(home, "workspace"), { owned_paths: [], context: { files: [{ path: input }] } }));
    await waitFor(call, worker.id, (row) => row.exit_code === 0);
    const first = (await call("get_worker", { task_id: worker.id, max_chars: 0, include: ["result"] })).reports.at(-1);
    assert.equal(first.split("INLINE-MARKER").length - 1, 1, "the file is in the prompt once");
    assert.ok(first.indexOf("INLINE-MARKER") < first.indexOf("Task inline"), "the file comes before the task");
    assert.ok(first.indexOf("Task inline") < first.indexOf("Final report (your last message)"), "the report format stays after the task");

    const resumed = await call("resume_worker", { task_id: worker.id, prompt: "carry on" });
    assert.ok(!resumed.error, JSON.stringify(resumed).slice(0, 300));
    await waitFor(call, worker.id, (row) => row.exit_code === 0 && row.run_count === 2);
    const second = (await call("get_worker", { task_id: worker.id, max_chars: 0, include: ["result"] })).reports.at(-1);
    assert.match(second, /carry on/);
    assert.doesNotMatch(second, /INLINE-MARKER/);

    // A changed file is refused until the lead supplies it again; the new
    // bytes then go in, since the thread has never seen them.
    await writeFile(input, "INLINE-MARKER-V2 the revised notes");
    // A start that fails never delivers the new files, so the next resume
    // with the same files still puts them in.
    const tooLarge = await call("resume_worker", { task_id: worker.id, prompt: "x".repeat(4 * 1024 * 1024 + 1), context_files: [{ path: input }] });
    assert.match(JSON.stringify(tooLarge), /too large/, JSON.stringify(tooLarge).slice(0, 300));
    const refreshed = await call("resume_worker", { task_id: worker.id, prompt: "use the revised notes", context_files: [{ path: input }] });
    assert.ok(!refreshed.error, JSON.stringify(refreshed).slice(0, 300));
    await waitFor(call, worker.id, (row) => row.exit_code === 0 && row.run_count === 3);
    const third = (await call("get_worker", { task_id: worker.id, max_chars: 0, include: ["result"] })).reports.at(-1);
    assert.equal(third.split("INLINE-MARKER-V2").length - 1, 1);
    assert.ok(third.indexOf("INLINE-MARKER-V2") < third.indexOf("use the revised notes"));

    // The same files supplied again are not pasted a second time.
    const same = await call("resume_worker", { task_id: worker.id, prompt: "same notes again", context_files: [{ path: input }] });
    assert.ok(!same.error, JSON.stringify(same).slice(0, 300));
    await waitFor(call, worker.id, (row) => row.exit_code === 0 && row.run_count === 4);
    const fourth = (await call("get_worker", { task_id: worker.id, max_chars: 0, include: ["result"] })).reports.at(-1);
    assert.match(fourth, /same notes again/);
    assert.doesNotMatch(fourth, /INLINE-MARKER/);
  });
});
