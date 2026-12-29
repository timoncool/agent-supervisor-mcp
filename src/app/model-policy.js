import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export function loadPolicy(home = process.env.SUPERVISOR_HOME) {
  if (!home) return null;
  const path = join(home, "model-policy.json");
  if (!existsSync(path)) return null;
  const policy = JSON.parse(readFileSync(path, "utf8"));
  if (policy.version !== 1) throw Error("unsupported_model_policy");
  const roles = ["lead", "standard", "complex", "mechanical", "review", "critical", "economy"];
  const names = policy.roles?.escalation === undefined ? roles : [...roles, "escalation"];
  for (const name of names) {
    const role = policy.roles?.[name];
    if (!/^(?:gpt-[a-z0-9.-]+|[a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9._-]*)$/.test(role?.model ?? "") ||
        !["low", "medium", "high", "xhigh", "max"].includes(role?.effort)) throw Error("invalid_role:" + name);
  }
  for (const key of ["maxWorkers", "projectSoftCap", "maxAwaitingLead", "urgentCooldownMs"]) {
    if (!Number.isSafeInteger(policy[key]) || policy[key] < 1) throw Error("invalid_limit:" + key);
  }
  return policy;
}

// A preflight and its worker must resolve the same route. Never migrate existing threads.
export function workerRoute(args, policy = loadPolicy()) {
  if (!policy || args.followup_of || (args.runner ?? "codex") !== "codex" ||
      (args.model && !args.model.startsWith("gpt-"))) return args;
  const key = args.worker_profile ?? "standard";
  if (!Object.hasOwn(policy.roles, key)) throw Error("unknown_worker_profile:" + key);
  const role = policy.roles[key];
  if (args.model && args.model !== role.model && !args.worker_profile) return args;
  return { ...args, model: args.model ?? role.model, reasoning_effort: args.reasoning_effort ?? role.effort };
}
