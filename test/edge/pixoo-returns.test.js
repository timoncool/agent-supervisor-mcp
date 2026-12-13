import test from "node:test";
import assert from "node:assert/strict";
import { checkPixooReturns } from "../../src/infra/store/tasks.js";

test("Pixoo allows the initial run and ten returns only, including after rebase", () => {
  const task = { session_id: "pixoo-studio-20261213", run_count: 10 };
  checkPixooReturns(task);
  for (const run_count of [11, 70, 74]) {
    assert.throws(() => checkPixooReturns({ ...task, run_count, base_commit: "new" }),
      { code: "pixoo_returns_exhausted", returns: run_count - 1 });
  }
  checkPixooReturns({ session_id: "unrelated", run_count: 74 });
});
