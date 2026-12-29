import { readFileSync, lstatSync } from "node:fs";
import { createHash } from "node:crypto";

// Independent lead receipts. Never infer delivery from the queue's status alone
// and never credit the author of a superseded attempt with an integration.
export function readIntegrations(file) {
  try {
    const st = lstatSync(file);
    if (!st.isFile() || st.size > 4194304) return new Map();
    const records = JSON.parse(readFileSync(file, "utf8"));
    const result = new Map();
    for (const record of records) {
      const key = JSON.stringify([record.queue, record.id]);
      if (result.has(key)) return new Map();
      result.set(key, record);
    }
    return result;
  } catch { return new Map(); }
}

export function integrationDigest(task) {
  return createHash("sha256").update(JSON.stringify(task)).digest("hex");
}

export function verifiedIntegration(records, queue, row, task) {
  if (row.status !== "landed" || task.status !== "landed" || row.worker_id ||
      task.worker_id || task.result?.workerId || row.id !== task.id || !task.manual_integration) return null;
  const proof = records.get(JSON.stringify([queue, task.id]));
  if (!proof || proof.head !== task.landed_head || !/^[0-9a-f]{40}$/.test(proof.head) ||
      !proof.branch || proof.branch !== task.landed_branch || !proof.project ||
      !proof.files?.length || !task.manual_integration.checks?.trim?.() ||
      !Number.isFinite(Date.parse(task.landed_at)) || proof.digest !== integrationDigest(task)) return null;
  return { ...row, projection: true, phase: "manual_integration", landed_head: proof.head,
    manual_head: proof.head, transition_at: task.landed_at, acceptance: null, run_count: null };
}
