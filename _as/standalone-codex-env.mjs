import { readFileSync, readdirSync, lstatSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { standaloneCodexEnv as environment } from "../src/runners/codex/standalone-env.js";

const digest=bytes=>createHash("sha256").update(bytes).digest("hex");
const queues=fileURLToPath(new URL("./queues/",import.meta.url));

function regular(path) {
  const stat=lstatSync(path);
  if(!stat.isFile() || stat.nlink!==1 || stat.size>1048576)throw Error("invalid_drain_record");
  return readFileSync(path);
}

// The launcher is a second boundary for forked helpers from an older owner
// or one already past its scheduling check. Bind to the current lease and
// exact policy. This never changes credentials, limits or the coder runtime.
export function readerLeaseDraining(root,pid,now) {
  let names;
  try {names=readdirSync(root);} catch {return false;}
  for(const name of names){
    if(!/^[a-z0-9_-]+\.json\.review-drain$/i.test(name))continue;
    try {
      const file=join(root,name.slice(0,-".review-drain".length));
      const request=JSON.parse(regular(file+".review-drain"));
      if(request.version!==1 || request.pid!==pid || !Number.isSafeInteger(request.start) ||
        !Number.isSafeInteger(request.until) || request.start>now || now>=request.until ||
        request.until-request.start>15*60_000)continue;
      const lease=regular(file+".dispatcher.lock");
      if(digest(lease)===request.lease && JSON.parse(lease).pid===pid &&
        digest(regular(file+".automation"))===request.policy)return true;
    }catch{ /* deleted, expired or replaced by a different owner */ }
  }
  return false;
}

export function standaloneCodexEnv(...args) {
  // The legacy structured reviewer prefixes this with "review_"; a deferred
  // launch is a transient provider failure, never an acceptance or a finding.
  if(process.send && process.argv[2]==="queue-cycle/1" && readerLeaseDraining(queues,process.ppid,Date.now()))
    throw Error("provider_failed:owner_handoff");
  return environment(...args);
}
