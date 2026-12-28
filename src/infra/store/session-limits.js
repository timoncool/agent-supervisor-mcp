import { readFileSync } from "node:fs";
import { join } from "node:path";
import { supervisorRoot } from "../paths.js";

// Read on each claim so a long-lived dispatcher sees local policy edits.
export function checkSessionReturns(row, home = supervisorRoot) {
  if (!row.session_id) return;
  let raw;
  try {
    raw = readFileSync(join(home, "session-limits.json"), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  const { version, maxReturns } = JSON.parse(raw.replace(/^\uFEFF/, ""));
  if (version !== 1 || !maxReturns || typeof maxReturns !== "object" || Array.isArray(maxReturns)) {
    throw Error("invalid_session_limits");
  }
  if (!Object.hasOwn(maxReturns, row.session_id)) return;
  const limit = maxReturns[row.session_id];
  if (!Number.isSafeInteger(limit) || limit < 0) throw Error("invalid_session_return_limit");
  // The initial dispatch is not a return. Rebasing does not reset run_count.
  const returns = Math.max(0, row.run_count - 1);
  if (row.run_count > 0 && returns >= limit) {
    throw Object.assign(new Error("Session return limit reached; lead intervention required"), {
      code: "session_returns_exhausted", returns, limit,
    });
  }
}
