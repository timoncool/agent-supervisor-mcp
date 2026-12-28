import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkSessionReturns } from "../../src/infra/store/session-limits.js";

test("return ceilings are opt-in, session-specific and survive rebases", t => {
  const home = mkdtempSync(join(tmpdir(), "session-limits-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const check = (run_count, session_id = "demo") =>
    checkSessionReturns({ session_id, run_count, base_commit: "rebased" }, home);
  check(74);
  const set = limit => writeFileSync(join(home, "session-limits.json"),
    "\uFEFF" + JSON.stringify({ version: 1, maxReturns: { demo: limit } }));
  set(10);
  check(10);
  for (const run of [11, 70, 74]) {
    assert.throws(() => check(run), { code: "session_returns_exhausted", returns: run - 1, limit: 10 });
  }
  check(74, "unrelated");
  check(74, "constructor");
  set(0);
  check(0);
  assert.throws(() => check(1), { code: "session_returns_exhausted" });
  set(-1);
  assert.throws(() => check(1), /invalid_session_return_limit/);
  check(74, "unrelated");
});
