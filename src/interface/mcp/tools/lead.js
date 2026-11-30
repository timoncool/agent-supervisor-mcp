import { z } from "zod";
import { appendTaskEvent } from "../../../infra/store/events.js";
import { getTask } from "../../../infra/store/tasks.js";
import { defineTool } from "./run.js";

// A review_ok event requires passed acceptance or an explicit waiver.
export const noteWorkerTool = defineTool("note_worker", {
  title: "Log decision",
  description: "review_ok: pass or acceptance_waived.",
  inputSchema: {
    task_id: z.string(),
    kind: z.enum(["review_ok", "rework", "escalated", "manual_fix", "note"]),
    text: z.string().max(2000).optional(),
    acceptance_waived: z.string().min(10).max(500).optional()
  }
}, async ({ task_id, kind, text, acceptance_waived }) => {
  const task = await getTask(task_id);
  if (!task) return { error: "task_not_found", task_id };
  if (kind === "review_ok" && task.acceptance_results?.passed !== true && acceptance_waived === undefined) {
    return {
      error: "acceptance_not_passed",
      task_id,
      acceptance: task.acceptance_results?.status ?? "none",
      message: "review_ok needs passed acceptance; read get_worker include result, or give acceptance_waived with the reason"
    };
  }
  const event = { type: `lead.${kind}`, text: text ?? null };
  if (acceptance_waived !== undefined) event.acceptance_waived = acceptance_waived;
  await appendTaskEvent(task_id, event, { actor: "lead" });
  return { recorded: true, task_id, kind };
});
