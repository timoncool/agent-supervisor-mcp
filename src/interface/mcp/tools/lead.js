import { z } from "zod";
import { isSettled } from "../../../app/settled.js";
import { runIdFor } from "../../../infra/store/db.js";
import { appendTaskEvent } from "../../../infra/store/events.js";
import { getTask } from "../../../infra/store/tasks.js";
import { defineTool } from "./run.js";

// A review_ok event requires a settled worker, and passed acceptance or an
// explicit waiver. A waiver excuses acceptance, not a run still going: until
// the worker settles, acceptance_results may still be the previous run's.
export const noteWorkerTool = defineTool("note_worker", {
  title: "Log decision",
  description: "Record the lead's decision on a worker. review_ok needs a settled worker, and passed acceptance or acceptance_waived.",
  inputSchema: {
    task_id: z.string(),
    kind: z.enum(["review_ok", "rework", "escalated", "manual_fix", "note"]),
    text: z.string().max(2000).optional(),
    acceptance_waived: z.string().min(10).max(500).optional()
  }
}, async ({ task_id, kind, text, acceptance_waived }) => {
  const task = await getTask(task_id);
  if (!task) return { error: "task_not_found", task_id };
  if (kind === "review_ok" && !isSettled(task)) {
    return { error: "worker_not_settled", task_id, status: task.status, message: "review_ok waits until the worker and its acceptance settle; wait_workers first" };
  }
  // Only this run's verdict counts: a row can keep an earlier run's.
  const acceptance = task.acceptance_results?.run === task.run_count ? task.acceptance_results : null;
  if (kind === "review_ok" && acceptance?.passed !== true && acceptance_waived === undefined) {
    return {
      error: "acceptance_not_passed",
      task_id,
      acceptance: acceptance?.status ?? "none",
      message: "review_ok needs passed acceptance; read get_worker include result, or give acceptance_waived with the reason"
    };
  }
  // The run the decision is about, so rework can be counted per run.
  const run = task.run_count > 0 ? task.run_count : null;
  const event = { type: `lead.${kind}`, text: text ?? null, run };
  if (acceptance_waived !== undefined) event.acceptance_waived = acceptance_waived;
  await appendTaskEvent(task_id, event, { actor: "lead", runId: run && runIdFor(task_id, run) });
  return { recorded: true, task_id, kind };
});
