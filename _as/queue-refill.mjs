// One explicit handoff per batch. Only the dispatcher writes the live queue.
import {existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync} from "node:fs";
import {lstatSync, watch} from "node:fs";
import {basename, isAbsolute, join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {randomUUID, createHash} from "node:crypto";
import {prepareBrief} from "./brief-tools.mjs";
import {rollingRunner,routePool} from "./queue-capacity.mjs";
import {queueGate, saveQueue} from "./queue-state.mjs";
import {notifyOptIn} from "./queue-wake.mjs";
import {admissionError, batchHash, confirmed, promoteRequest} from "./deferred-admission.mjs";

const read = p => JSON.parse(readFileSync(p,"utf8").replace(/^\uFEFF/,""));
const digest = path => createHash("sha256").update(readFileSync(path)).digest("hex");
function inbox(file) {
  const {token}=read(file+".dispatcher.lock");
  if (!/^[a-f0-9-]{36}$/.test(token)) throw Error("invalid_dispatcher_token");
  return file+".refill-"+token;
}

// Only a wake-up. The queue owner still checks the landing in SQLite.
// Keep the marker until drain(), even if it arrives between wait() calls.
export function notifyLanding(id,dir=fileURLToPath(new URL("./queues/",import.meta.url)),io={}) {
  if (typeof id!=="string" || !id) return 0;
  const names=readdirSync(dir);
  let count=notifyOptIn(dir,names,id,io);
  const suffix=".dispatcher.lock";
  for(const name of names.filter(n=>n.endsWith(suffix))) {
    if (names.includes(name.slice(0,-suffix.length)+".wake.json")) continue;
    const file=join(dir,name.slice(0,-suffix.length));
    try {
      if (!read(file).tasks.some(t=>t.status==="done" && (t.worker_id ?? t.result?.workerId)===id)) continue;
      writeFileSync(join(inbox(file),randomUUID()+".landed"),"",{flag:"wx"});
      count++;
    } catch(error) {
      if (error.code!=="ENOENT") console.warn("landing_notify_failed:",error.message);
    }
  }
  return count;
}

function validate(queue, batch) {
  if (!Array.isArray(batch) || !batch.length) throw Error("empty_refill");
  const ids=new Set(queue.tasks.map(t=>String(t.id).toLowerCase()));
  if (ids.size!==queue.tasks.length) throw Error("duplicate_refill_id");
  return batch.map(({task,hash})=>{
    const {id,brief,status,depends_on}=task;
    if (!id || typeof id!=="string" || ids.has(id.toLowerCase()) || status!=="pending" ||
        !Array.isArray(depends_on) || depends_on.length || !isAbsolute(brief) ||
        task.worker_id || task.result || task.phase ||
        task.kind==="promote" || task.operation==="promote" ||
        Object.keys(task).some(key=>/^(?:admission|promot|approval|approved|batch_sha256|brief_sha256|refill)/i.test(key)))
      throw Error("invalid_refill:"+id);
    ids.add(id.toLowerCase());
    const bytes=readFileSync(brief);
    if (createHash("sha256").update(bytes).digest("hex")!==hash) throw Error("brief_changed:"+id);
    const plan=prepareBrief(task,JSON.parse(bytes.toString("utf8")));
    if (!rollingRunner(task.runner) || task.runner!==(plan.runner??"codex") ||
        (task.runner!=="codex" && !(queue.provider_limits?.[routePool(task,queue.provider_limits??{})]>0)) ||
        !queue.tasks.some(t=>t.cwd===plan.cwd) ||
        !plan.owned_paths.length || !plan.preflight_id || plan.preflight_id.startsWith("REPLACE_") ||
        plan.workspace?.kind!=="git_worktree" || !/^[a-f0-9]{40}$/i.test(plan.workspace.base_ref))
      throw Error("refill_requires_same_project_and_preflight:"+id);
    return [task,plan];
  });
}

export async function submitRefill(path, paths) {
  const file=realpathSync(path), dir=inbox(file);
  const batch=paths.map(p=>{const task=read(p);return {task,hash:digest(task.brief)};});
  validate(read(file),batch);
  const key=join(dir,randomUUID());
  writeFileSync(key+".tmp",JSON.stringify(batch),{flag:"wx"});
  renameSync(key+".tmp",key+".ready");
  for (let i=0;i<100;i++) {
    if (existsSync(key+".error")) throw Error(readFileSync(key+".error","utf8"));
    const queue=read(file);
    if (batch.every(({task})=>queue.tasks.some(t=>t.id===task.id && t.refill===basename(key))))
      return batch.map(b=>b.task.id);
    if (!existsSync(file+".dispatcher.lock") || inbox(file)!==dir) break;
    await new Promise(r=>setTimeout(r,150));
  }
  throw Error("refill_unconfirmed_check_queue_before_retry");
}

export async function submitPromote(path, paths) {
  const file=realpathSync(path);
  if (!existsSync(file+".dispatcher.lock")) throw Error("dispatcher_missing_check_queue");
  const dir=inbox(file);
  const request=promoteRequest(file,paths);
  const batch=batchHash(request);
  const key=join(dir,randomUUID()+".promote");
  try {
    writeFileSync(key+".tmp",JSON.stringify(request),{flag:"wx"});
    renameSync(key+".tmp",key+".ready");
  } catch {
    throw Error("promote_inbox_unavailable_check_queue");
  }
  for (let i=0;i<100;i++) {
    if (existsSync(key+".error")) throw Error(readFileSync(key+".error","utf8"));
    if (!existsSync(file+".dispatcher.lock") || inbox(file)!==dir) {
      if (confirmed(read(file),request.entries,batch)) return request.entries.map(entry=>entry.id);
      throw Error("promote_dispatcher_changed_check_queue");
    }
    if (confirmed(read(file),request.entries,batch)) return request.entries.map(entry=>entry.id);
    await new Promise(r=>setTimeout(r,150));
  }
  throw Error("promote_unconfirmed_check_queue_before_retry");
}

async function baseRequest(path,request) {
  let waiting;
  try {
    const file=realpathSync(path);
    const dir=inbox(file);
    const key=join(dir,randomUUID()+".base");
    queueGate(file,()=>{
      if (existsSync(file+".dispatcher.transfer") || inbox(file)!==dir) throw Error("base_dispatcher_changed");
      // The dispatcher may already have removed .ready while this caller
      // still needs to read its release reply under the original lease.
      writeFileSync(key+".waiting",request.kind==="try-landing"?String(process.pid):"",{flag:"wx",mode:0o600});
      waiting=key+".waiting";
      writeFileSync(key+".tmp",JSON.stringify(request),{flag:"wx"});
      renameSync(key+".tmp",key+".ready");
    });
    // The review is already complete. Do not abandon a single-member
    // request while its owner is still processing the previous Git read.
    // A release must likewise get its reply before another can be sent.
    for (let count=0;;count++) {
      if (inbox(file)!==dir) throw Error("base_dispatcher_changed");
      if (existsSync(key+".reply")) {
        const response=read(key+".reply");
        unlinkSync(key+".reply");
        if (inbox(file)!==dir) throw Error("base_dispatcher_changed");
        if (response.error) throw Error(response.error);
        return response;
      }
      if(count>=100 && count%10===0){
        if(request.kind!=="try-landing" && request.kind!=="release")break;
        const {pid}=read(file+".dispatcher.lock");
        if(!Number.isSafeInteger(pid)||pid<1)break;
        process.kill(pid,0);
      }
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    throw Error("base_unconfirmed_check_queue");
  } catch (error) {
    if (/^(?:integration_[a-z_]+|base_(?:unconfirmed_check_queue|dispatcher_changed|unknown_project|invalid_lease|not_quiet|not_enabled|unverified))$/.test(error.message))
      throw error;
    throw Error("base_dispatcher_unavailable",{cause:error});
  } finally {
    if (waiting) unlinkSync(waiting);
  }
}

export const holdBase=(file,cwd)=>baseRequest(file,{kind:"hold",cwd});
// Never join another caller's lease and never start a project-wide drain.
export const tryHoldBase=(file,cwd)=>baseRequest(file,{kind:"try-hold",cwd});
export const tryLanding=(file,cwd,id,run)=>baseRequest(file,{kind:"try-landing",cwd,member:{id,run}});
export const releaseBase=(file,cwd,lease)=>baseRequest(file,{kind:"release",cwd,lease});
export const reserveIntegration=(file,id,sha256)=>baseRequest(file,{kind:"reserve-integration",id,sha256});
export const integrationStatus=(file,id)=>baseRequest(file,{kind:"integration-status",id});
export const applyIntegration=(file,lease,sha256)=>baseRequest(file,{kind:"apply-integration",lease,sha256});
export const finishIntegration=(file,lease)=>baseRequest(file,{kind:"finish-integration",lease});

const integrationModes=new Map([
  ["--reserve-integration",reserveIntegration],["--integration-status",integrationStatus],
  ["--apply-integration",applyIntegration],["--finish-integration",finishIntegration]
]);

export function openRefill(file,owner,auto=false) {
  owner?.check();
  const dir=inbox(file);
  mkdirSync(dir);
  let notify, changed=false;
  function wake() {
    if (auto) changed=true;
    notify?.();
  }
  const watcher=watch(dir,wake);
  watcher.on("error",wake);
  let approvals;
  if (auto) {
    const path=file+".approvals";
    try {
      if (lstatSync(path,{throwIfNoEntry:false})?.isDirectory() && realpathSync(path)===path) {
        approvals=watch(path,wake);
        approvals.on("error",wake);
      }
    } catch { wake(); }
  }
  return {
    wake,
    async wait(runs,timeout,signal) {
      let timer;
      const change=new Promise(resolve=>{notify=()=>resolve(null);});
      try {
        if(changed || signal?.aborted || readdirSync(dir).some(n=>n.endsWith(".ready") || n.endsWith(".landed") || n.endsWith(".capacity"))) return null;
        signal?.addEventListener("abort",wake,{once:true});
        if (timeout) timer=setTimeout(notify,timeout);
        return await Promise.race([...runs,change]);
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort",wake);
        notify=undefined;
      }
    },
    drain(queue,snapshots,promotions,controls,boundary=false) {
      const event=changed;
      changed=false;
      let refresh=false;
      for (const name of readdirSync(dir)) {
        const path=join(dir,name);
        if (/^[0-9a-f-]{36}\.capacity$/.test(name)) { unlinkSync(path);refresh=true;continue; }
        if (name.endsWith(".landed")) { unlinkSync(path);refresh=true;continue; }
        if (!name.endsWith(".ready")) continue;
        if (name.endsWith(".base.ready")) {
          // A launch boundary is synchronous. Integration jobs can await a
          // checkpoint, so leave them for the outer control loop.
          if (boundary) {
            try { if (!["hold","try-hold","try-landing","release"].includes(read(path).kind)) continue; }
            catch { continue; }
          }
          const respond=accept=>{
            const publish=reply=>{
              owner?.check();
              const key=path.slice(0,-6);
              writeFileSync(key+".tmp",JSON.stringify(reply),{flag:"wx"});
              renameSync(key+".tmp",key+".reply");
              unlinkSync(path);
            };
            const failed=()=>publish({error:"base_unverified"});
            let value;
            try {
              const request=read(path);
              if (boundary && !["hold","try-hold","try-landing","release"].includes(request.kind)) return;
              if(request.kind==="try-landing"){
                // A timed-out legacy client can leave a .ready behind.
                // No living recipient means nobody can release this lease.
                const marker=path.slice(0,-6)+".waiting";
                if(!existsSync(marker)){unlinkSync(path);return;}
                const pid=Number(readFileSync(marker,"utf8"));
                if(pid!==0){
                  if(!Number.isSafeInteger(pid)||pid<1)return failed();
                  try{process.kill(pid,0);}catch{return failed();}
                }
              }
              value=accept(request);
            } catch { return failed(); }
            return value?.then ? value.then(publish,failed) : publish(value);
          };
          if (controls) controls.push(respond);
          else {
            writeFileSync(path.slice(0,-6)+".reply",JSON.stringify({error:"base_not_enabled"}),{flag:"wx"});
            unlinkSync(path);
          }
          continue;
        }
        if (owner?.registeredOnly) {
          writeFileSync(path.slice(0,-6)+".error","registered_queue_only",{flag:"wx"});
          unlinkSync(path);
          continue;
        }
        if (name.endsWith(".promote.ready")) {
          refresh=true;
          promotions.push(accept=>{
            try { accept(read(path)); }
            catch (error) {
              writeFileSync(path.slice(0,-6)+".error",admissionError(error));
            }
            unlinkSync(path);
          });
          continue;
        }
        let entries;
        try { entries=validate(queue,read(path)); }
        catch (error) {
          writeFileSync(path.slice(0,-6)+".error",error.message);
          unlinkSync(path);
          continue;
        }
        for (const [task] of entries) task.refill=name.slice(0,-6);
        const tasks=queue.tasks.concat(entries.map(([task])=>task));
        saveQueue(file,{...queue,tasks},owner);
        queue.tasks=tasks;
        for (const [task,plan] of entries) snapshots.set(task.id,plan);
        unlinkSync(path);
      }
      return refresh || event;
    },
    close() {
      watcher.close();
      approvals?.close();
      try { rmdirSync(dir); } catch(e) { if(e.code!=="ENOTEMPTY") throw e; }
    }
  };
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const promote=process.argv[3]==="--promote";
  try {
    const integration=integrationModes.get(process.argv[3]);
    if (integration) {
      if (process.argv.length!==integration.length+3) throw Error("invalid_integration_arguments");
      console.log(JSON.stringify(await integration(process.argv[2],...process.argv.slice(4))));
    } else if (process.argv[3]==="--hold-base" || process.argv[3]==="--release-base") {
      const hold=process.argv[3]==="--hold-base";
      if (process.argv.length!==(hold ? 5 : 6)) throw Error("invalid_base_arguments");
      console.log(JSON.stringify(await (hold ? holdBase : releaseBase)(process.argv[2],...process.argv.slice(4))));
    } else {
      const accepted=promote ? await submitPromote(process.argv[2],process.argv.slice(4))
        : await submitRefill(process.argv[2],process.argv.slice(3));
      console.log(JSON.stringify({accepted}));
    }
  }
  catch(error) { console.error(error.message); process.exitCode=1; }
}
