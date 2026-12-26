import "./isolate.mjs";
import test from "node:test";
import { retryUnstartedAcceptance } from "../supervisor-autoreview.mjs";

test("only a proven pre-launch base change can retry acceptance admission", () => {
  const head = "a".repeat(40);
  const seen = new Set(["old",head]);
  const stale = {error:"recheck_base",notStarted:true};
  for (const reply of [{error:"recheck_base"}, {error:"other",notStarted:true}, {id:"worker"}, null]) {
    assert.equal(retryUnstartedAcceptance(reply,0,seen,head),false);
  }
  assert.equal(retryUnstartedAcceptance(stale,3,seen,head),false);
  assert(seen.has(head));
  assert.equal(retryUnstartedAcceptance(stale,0,seen,head),true);
  assert.deepEqual([...seen],["old"]);
});
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseReviewFindings, reviewArgs, selectReadyQueueTasks } from "../supervisor-autoreview.mjs";

test("review arguments carry the worker provider, catalog, model and effort", () => {
  const home = mkdtempSync(join(tmpdir(), "codex-home-"));
  try {
    mkdirSync(join(home, "catalogs"));
    writeFileSync(join(home, "catalogs", "example-provider.json"), "{}");
    const args = reviewArgs("example-provider/model", home, "abc123", "low");
    assert.equal(args[0], "review");
    assert.equal(args[1], "--base");
    assert.equal(args[2], "abc123");
    assert.ok(args.includes('model_provider="example-provider"'));
    assert.ok(args.some((arg) => arg.startsWith('model_catalog_json="') && arg.includes("example-provider.json")));
    assert.ok(args.includes('model="model"'));
    assert.ok(args.includes('model_reasoning_effort="low"'));
    assert.ok(args.includes('sandbox_mode="read-only"'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a plain model does not invent a provider or catalog", () => {
  const args = reviewArgs("gpt-example", "D:/missing", "abc123", "high");
  assert.ok(args.includes('model="gpt-example"'));
  assert.ok(!args.some((arg) => arg.includes("model_provider")));
  assert.ok(!args.some((arg) => arg.includes("model_catalog_json")));
});

test("a provider without its catalog fails explicitly", () => {
  assert.throws(() => reviewArgs("example-provider/model", "D:/missing", "abc123", "low"), /catalog/i);
});

test("review findings keep severity and remove duplicates", () => {
  const output = [
    "noise before the review",
    "codex",
    "- [P1] src/a.js:10 - first finding",
    "  details line",
    "- [P2] src/b.js:20 - second finding",
    "- [P1] src/a.js:10 - first finding",
    ""
  ].join("\n");
  assert.deepEqual(parseReviewFindings(output), [
    { level: 1, text: "- [P1] src/a.js:10 - first finding\n  details line" },
    { level: 2, text: "- [P2] src/b.js:20 - second finding" }
  ]);
});

test("queue selection honors dependencies, provider limits and owned path overlap", () => {
  const cwd = "D:/queue-repo";
  const tasks = [
    { id: "base", status: "done" },
    { id: "overlapping-devin", status: "pending", depends_on: ["base"], runner: "devin", cwd, owned_paths: ["src/a.js"] },
    { id: "free-devin", status: "pending", depends_on: ["base"], runner: "devin", cwd, owned_paths: ["src/b.js"] },
    { id: "devin-over-provider-limit", status: "pending", depends_on: ["base"], runner: "devin", cwd, owned_paths: ["src/c.js"] },
    { id: "overlapping-codex", status: "pending", depends_on: ["base"], runner: "codex", cwd, owned_paths: ["src/a.js"] },
    { id: "free-codex", status: "pending", depends_on: ["base"], runner: "codex", cwd, owned_paths: ["src/d.js"] },
    { id: "waiting-dependency", status: "pending", depends_on: ["free-codex"], runner: "codex", cwd, owned_paths: ["src/e.js"] }
  ];
  const active = [
    { id: "active-devin", status: "running", runner: "devin", cwd, owned_paths: ["src/a.js"] }
  ];
  const ready = selectReadyQueueTasks(tasks, active, { devin: 2, codex: 1 });
  assert.deepEqual(ready.map((task) => task.id), ["free-devin", "free-codex"]);
});
