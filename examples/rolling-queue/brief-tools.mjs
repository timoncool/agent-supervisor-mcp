import {routeBrief,reviewRoute} from "./routing.mjs";
import {queueConflict} from "../../src/app/studio-wave.js";

// Queue identity belongs to the ledger. The Supervisor allocates worker IDs.
// Leave unknown properties intact so that the package's strict schema refuses them.
export function workerPayload(brief) {
  const {id,task_id,review_runner,review_model,review_profile,review_effort,...payload}=brief;
  return payload;
}

// Mirror create_worker before the probe strips the acceptance field.
function validatedBrief(input) {
  const brief=routeBrief(input);
  const ms=brief.acceptance?.timeout_ms;
  if (ms!==undefined && (!Number.isInteger(ms) || ms<1000 || ms>1800000))
    throw Error("invalid acceptance.timeout_ms: expected 1000..1800000 ms; got "+String(ms));
  return brief;
}

export function preflightFromBrief(input,commands) {
  if (!commands.length || !commands.every(s=>typeof s==="string" && s.trim())) throw Error("probe_commands_required");
  const brief=validatedBrief(input);
  if (!brief.cwd || !Array.isArray(brief.owned_paths) || !brief.owned_paths.length) throw Error("write_brief_required");
  const keys=["cwd","owned_paths","title","runner","model","reasoning_effort","worker_profile","workspace","sandbox","context","limits"];
  return {...Object.fromEntries(keys.filter(k=>brief[k]!==undefined).map(k=>[k,brief[k]])),probe_commands:commands};
}

// Snapshot all pending briefs before dispatch so scheduling and execution use the same write set.
export function prepareBrief(task,raw) {
  const brief=validatedBrief(raw);
  const review=reviewRoute(brief);
  if (!brief.cwd || !brief.title || !brief.model || !Array.isArray(brief.owned_paths)) throw Error("missing_brief_fields:"+task.id);
  if (task.cwd && task.cwd!==brief.cwd) throw Error("queue_cwd_mismatch:"+task.id);
  if (task.runner && task.runner!==(brief.runner??"codex")) throw Error("queue_runner_mismatch:"+task.id);
  if (task.model && task.model!==brief.model) throw Error("queue_model_mismatch:"+task.id);
  if (task.owned_paths && JSON.stringify([...task.owned_paths].sort())!==JSON.stringify([...brief.owned_paths].sort()))
    throw Error("queue_ownership_mismatch:"+task.id);
  if(brief.owned_paths.length && !brief.acceptance?.commands?.length) throw Error("missing_acceptance:"+task.id);
  Object.assign(task,{cwd:brief.cwd,runner:brief.runner??"codex",owned_paths:brief.owned_paths,model:brief.model,
    reasoning_effort:brief.reasoning_effort,review_model:review.model,review_effort:review.effort});
  return brief;
}

export function previewBriefs(inputs) {
  const tasks=inputs.map(({file,raw})=>{
    const task={id:file};
    prepareBrief(task,raw);
    return {...task,preflight:!!raw.preflight_id && !raw.preflight_id.startsWith("REPLACE_")?"verify_id":"required"};
  });
  const serialize=[];
  for(let i=0;i<tasks.length;i++) for(let j=i+1;j<tasks.length;j++)
    if(queueConflict(tasks[i],tasks[j])) serialize.push([tasks[i].id,tasks[j].id]);
  return {scope:"offline plan only; run preflight before dispatch",tasks,serialize};
}
