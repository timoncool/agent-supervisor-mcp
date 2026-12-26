import { supervisorRoot } from "../../src/infra/paths.js";
import { loadPolicy, workerRoute } from "../../src/app/model-policy.js";
import { parseReviewFindings } from "../../src/app/review-output.js";

export const policy = loadPolicy(supervisorRoot);
if (!policy) throw Error("missing_model_policy: configure model-policy.json in SUPERVISOR_HOME");
export const lead = policy.roles.lead;

export function routeBrief(brief) {
  return workerRoute(brief, policy);
}

export function reviewRoute(brief = {}, options = {}) {
  const runner = options.reviewRunner ?? brief.review_runner ?? "codex";
  const critical = brief.worker_profile === "complex" || brief.review_profile === "critical";
  const role = critical ? policy.roles.critical : policy.roles.review;
  const model = options.reviewModel ?? brief.review_model ?? (runner === "codex" ? role.model : brief.model);
  const effort = options.reviewEffort ?? brief.review_effort ?? (runner === "codex" ? role.effort : brief.reasoning_effort);
  if (runner === "codex" && !["low","medium","high","xhigh","max"].includes(effort)) throw Error("invalid_review_effort");
  return { runner, model, effort };
}

export function reviewFlags(brief) {
  const {model, effort} = reviewRoute(brief);
  return ["-c", "model=" + JSON.stringify(model), "-c", "model_reasoning_effort=" + JSON.stringify(effort)];
}

export function reviewResult(code, out, file) {
  if (code !== 0) return {error: "review_provider_failed:" + code, file};
  try { return {findings: parseReviewFindings(out), file}; }
  catch (err) { return {error: err.message, file}; }
}

export function unfinished(tasks) {
  return tasks.filter(t => t.status !== "landed").map(t => ({
    id: t.id, worker_id: t.worker_id ?? t.result?.workerId, status: t.status,
    action: t.status === "done" ? "inspect_diff_and_integrate" :
      t.status === "running" ? "reconcile_existing_worker" :
      t.status === "pending" ? "check_dependencies" : "resolve_blocker",
    review: t.result?.reviewFile, error: t.error
  }));
}

// Reworded findings can defeat title matching. Never pay to re-review
// identical content after a worker reports it cannot fix the requested scope.
export function reviewTreeGuard() {
  const seen = new Set();
  return (base,tree) => {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(tree)) throw Error("review_tree_unverified");
    const identity = base + ":" + tree;
    if (seen.has(identity)) return true;
    seen.add(identity);
    return false;
  };
}

export function repeatGuard() {
  const seen = new Set();
  return findings => {
    const fingerprint = findings.map(f => f.level + ":" +
      f.text.split("\n")[0].replace(/:\d+(?::\d+)?\b/g,":#").replace(/\s+/g," ").trim()).sort().join("\n");
    if (!fingerprint) return false;
    if (seen.has(fingerprint)) return true;
    seen.add(fingerprint);
    return false;
  };
}
