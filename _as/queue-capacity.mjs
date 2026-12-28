// Operator settings are separate from the plan. Changing concurrency never
// edits a task, its approval, its base or a live dispatcher's snapshot.
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, renameSync, watch, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { policy } from "./routing.mjs";

const positive=n=>Number.isSafeInteger(n) && n>0;
const pool=name=>typeof name==="string" && /^[a-z][a-z0-9-]{0,31}$/.test(name) && !Object.hasOwn(Object.prototype,name);
function check(value,error) { if(!value) throw Error(error); }
function read(path) {
  const stat=lstatSync(path);
  check(stat.isFile() && stat.nlink===1 && realpathSync.native(path)===path,"unsafe_capacity_path");
  return JSON.parse(readFileSync(path,"utf8").replace(/^\uFEFF/,""));
}

export function routePool(task,limits) {
  // A provider supplied to Codex via its model catalog is not a new runner.
  // Count it independently only when the operator assigned that pool.
  const runner=task.runner || "codex";
  const provider=runner==="codex" && task.model?.includes("/") ? task.model.split("/")[0] : null;
  return provider && Object.hasOwn(limits,provider) ? provider : runner;
}

// A provider in the Codex catalog is a model route, not an executable.
// Native adapters must still pass their own probe with the pinned runner.
export const rollingRunner=name=>["codex","devin","qwen"].includes(name);
export function rollingLimits(queue) {
  const limits=queue.provider_limits;
  return !!limits && queue.tasks.every(task=>{
    const name=task.runner??"codex";
    return rollingRunner(name) && positive(limits[routePool(task,limits)]);
  });
}

// Recovery proves identity and one reservation per unresolved probe. A
// reduced ceiling drains existing work; it must not invalidate a receipt.
export function validReservations(queue,probes) {
  if (!rollingLimits(queue)) return false;
  const tasks=new Map(queue.tasks.map(t=>[t.id,t])), seen=new Set();
  for(const row of probes) {
    if(!["claimed","probing"].includes(row.state))continue;
    if(!tasks.has(row.id) || seen.has(row.id))return false;
    seen.add(row.id);
  }
  return true;
}

function validate(pools) {
  check(pools && typeof pools==="object" && !Array.isArray(pools),"invalid_capacity_pools");
  for (const [key,value] of Object.entries(pools)) check(pool(key) && positive(value),"invalid_capacity_pool");
}

// Explicit live settings override the default maximum, not the admission
// rules. With one pool a single number suffices. Multiple providers retain
// their individual settings unless changed explicitly.
export function budget(queue,override=null,defaults=policy) {
  const configured=queue.provider_limits ?? {};
  validate(configured);
  const limits={...configured};
  if (override!==null) {
    check(positive(override.workers),"invalid_capacity");
    validate(override.pools);
    Object.assign(limits,override.pools);
  }
  const providers=new Set(queue.tasks.filter(t=>!["excluded","manual"].includes(t.status))
    .map(task=>routePool(task,limits)));
  if (!providers.size) providers.add("codex");
  const explicit=[...providers].every(name=>Object.hasOwn(configured,name));
  const workers=override?.workers ?? (explicit
    ? [...providers].reduce((sum,name)=>sum+configured[name],0) : defaults.maxWorkers);
  check(positive(workers),"invalid_capacity");
  for (const name of providers) {
    check(pool(name),"invalid_provider");
    if (override && providers.size===1 && !Object.hasOwn(override.pools,name)) limits[name]=workers;
    else limits[name]??=providers.size===1 ? workers : 1;
    limits[name]=Math.min(limits[name],workers);
  }
  // Provider routing applies only to writers. Explicit stage limits are
  // independent and survive resizing; omitted stages track the live size.
  const review=override?.review;
  if(review!==undefined)check(review && typeof review==="object" && !Array.isArray(review) &&
    Object.keys(review).every(k=>["screen","review","diagnose"].includes(k) && positive(review[k])),
    "invalid_review_capacity");
  return {workers,limits,custom:!!override,...(review?{review:{...review}}:{})};
}

export function readCapacity(file,queue,defaults=policy) {
  const path=resolve(file);
  try {
    let setting=null;
    if (lstatSync(path+".capacity",{throwIfNoEntry:false})) {
      const data=read(path+".capacity");
      check(data?.version===1 && data.queue===path && data.name===(queue.name ?? null),"capacity_scope_mismatch");
      if (data.override!==null) check(data.override && typeof data.override==="object","invalid_capacity");
      setting=data.override;
    }
    return budget(queue,setting,defaults);
  } catch(error) {
    return {workers:0,limits:{},custom:false,error:error.message};
  }
}

export function capacityVersion(file) {
  const stat=lstatSync(resolve(file)+".capacity",{throwIfNoEntry:false,bigint:true});
  return stat ? [stat.dev,stat.ino,stat.mtimeNs,stat.ctimeNs,stat.size].join(":") : "-";
}

// A regular (non-refill) queue may otherwise sleep on every running worker
// until one completes. Listen before the final version check to avoid a gap.
export async function waitForCapacity(file,version,runs) {
  const path=resolve(file)+".capacity";
  const event=Promise.withResolvers();
  let watcher,timer;
  try {
    try {
      watcher=watch(dirname(path),(_,name)=>{
        if(!name || name===basename(path))event.resolve(null);
      });
      watcher.on("error",()=>event.resolve(null));
    } catch { /* A filesystem without watch support is polled below. */ }
    timer=setInterval(()=>{ if(capacityVersion(file)!==version)event.resolve(null); },1000);
    if(capacityVersion(file)!==version)return null;
    return await Promise.race([...runs,event.promise]);
  } finally {
    clearInterval(timer);
    watcher?.close();
  }
}

export function setCapacity(file,override) {
  const path=realpathSync.native(resolve(file));
  const queue=read(path);
  check(Array.isArray(queue.tasks) && path.endsWith(".json"),"invalid_queue");
  const result=budget(queue,override);
  const setting={version:1,queue:path,name:queue.name ?? null,override};
  const tmp=path+".capacity."+randomUUID()+".tmp";
  writeFileSync(tmp,JSON.stringify(setting)+"\n",{flag:"wx",mode:0o600,flush:true});
  renameSync(tmp,path+".capacity");
  // An idle dispatcher's refill watcher also wakes on a non-command event.
  // Missing inbox is normal at rest or during an owner handoff.
  try {
    const {token}=read(path+".dispatcher.lock");
    check(/^[0-9a-f-]{36}$/.test(token),"invalid_owner");
    const dir=path+".refill-"+token;
    check(lstatSync(dir).isDirectory() && realpathSync.native(dir)===dir,"invalid_owner");
    writeFileSync(join(dir,randomUUID()+".capacity"),"",{flag:"wx"});
  } catch(error) {
    if(error.code!=="ENOENT") result.warning="capacity_notify_failed";
  }
  return result;
}

if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [file,count,...args]=process.argv.slice(2);
    check(file && (!args.length || count!=="reset"),"usage: queue-capacity.mjs queue.json [N [codex=N devin=N ...] [screen=N review=N diagnose=N] | reset]");
    const path=realpathSync.native(resolve(file));
    const pools=Object.fromEntries(args.map(pair=>{
      const [name,limit,...extra]=pair.split("=");
      check(pool(name) && !extra.length && /^[1-9][0-9]*$/.test(limit),"invalid_capacity_pool");
      return [name,Number(limit)];
    }));
    check(Object.keys(pools).length===args.length,"duplicate_capacity_pool");
    const review={};
    for(const lane of ["screen","review","diagnose"])if(Object.hasOwn(pools,lane)){
      review[lane]=pools[lane];
      delete pools[lane];
    }
    const result=count===undefined ? readCapacity(path,read(path)) :
      setCapacity(path,count==="reset" ? null : {workers:Number(count),pools,...(Object.keys(review).length?{review}:{})});
    console.log(JSON.stringify(result));
    if(result.error) process.exitCode=1;
  } catch(error) {
    console.error(JSON.stringify({error:error.message}));
    process.exitCode=1;
  }
}
