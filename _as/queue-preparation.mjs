import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
import { readCapacity } from "./queue-capacity.mjs";

export const preparationKind="queue-prepare/1";

// One logical owner. Its helpers may only publish a checked contract under
// that owner's lock. They cannot submit a worker, edit the queue or start a
// replacement owner. Never terminate a helper in the commit gate.
export function preparePool(auth,io,url) {
  const policy=io.automation;
  if(!policy)return;
  const pending=new Map(),delayed=new Map(),idle=[];
  let closed=false,notify=()=>{};
  const announce=(event,id,reason,source)=>{
    try {io.announce?.({event,id,reason,source,at:new Date().toISOString()});}catch{}
  };
  function open(limit){
    if(io.openPreparation)return io.openPreparation();
    const readPorts=io.shareReader?.(limit);
    return new Worker(url,{workerData:{kind:preparationKind,readPorts},transferList:readPorts,
      ...(process.platform==="win32" && process.env.PATH ? {env:{...process.env,PATH:process.env.PATH}} : {})});
  }
  function start(job,limit) {
    let worker;
    function complete(reply) {
      if(pending.get(job.id)!==job)return;
      const ok=reply?.ok===true && reply.id===job.id && reply.key===job.key;
      pending.delete(job.id);
      if(worker){
        worker.off("message",complete);
        worker.off("error",failed);
        worker.off("exit",failed);
        if(closed || !reply)worker.terminate();
        else {
          worker.unref();
          worker.once("error",discard);
          worker.once("exit",discard);
          idle.push({worker,discard});
        }
      }
      if(closed)return;
      if(ok) {
        delayed.delete(job.id);
        announce("contract_prepared",job.id);
      } else {
        const last=delayed.get(job.id);
        const reason=reply && (reply.id!==job.id || reply.key!==job.key) ? "preparation_mismatch" :
          reply?.reason || "preparation_unavailable";
        const failures=last?.key===job.key && last.reason===reason ? last.failures+1 : 1;
        const retry=Date.now()+Math.min(60000,1000*2**Math.min(6,failures-1));
        delayed.set(job.id,{key:job.key,reason,failures,retry});
        if(failures===1)announce("contract_retry",job.id,reason,reply?.source);
      }
      notify();
    }
    function failed(){complete(null);}
    function discard(){
      const i=idle.findIndex(item=>item.worker===worker);
      if(i!==-1)idle.splice(i,1);
    }
    pending.set(job.id,job);
    try{
      const spare=idle.pop();
      worker=spare?.worker ?? open(limit);
      if(spare){
        worker.off("error",spare.discard);
        worker.off("exit",spare.discard);
        worker.ref();
      }
      worker.once("message",complete);
      worker.once("error",failed);
      worker.once("exit",failed);
      worker.postMessage(job);
    }catch{failed();}
  }
  return {
    subscribe(fn){notify=fn;},
    waiting:()=>pending.size>0 || delayed.size>0,
    update(queue,log,owner,paused,index){
      if(closed || io.signal?.aborted)return;
      const {workers}=readCapacity(auth.file,queue);
      const limit=Math.min(availableParallelism(),workers);
      const candidates=[],current=new Set();
      for (const task of queue.tasks){
        if(!["deferred","pending"].includes(task.status) || task.admission || task.admission_history ||
          task.result || task.worker_id || !policy.root(task) || paused(task))continue;
        const {state,key}=log.states[task.id]??{};
        if(!key || !["qa","rejected"].includes(state))continue;
        current.add(task.id);
        const last=delayed.get(task.id);
        if(pending.has(task.id) || last?.key===key && last.retry>Date.now())continue;
        candidates.push({task,key,busy:index.conflicts(task),failures:last?.key===key?last.failures:0});
      }
      for(const id of delayed.keys())if(!current.has(id))delayed.delete(id);
      candidates.sort((a,b)=>a.failures-b.failures || Number(a.busy)-Number(b.busy));
      for (const {task,key} of candidates) {
        if(pending.size>=limit)break;
        start({id:task.id,key,file:auth.file,versionHash:auth.versionHash,owner:owner.identity,policy:policy.digest},limit);
      }
      while(idle.length>Math.max(0,limit-pending.size))idle.pop().worker.terminate();
    },
    close(){
      closed=true;
      for(const {worker} of idle)worker.terminate();
      idle.length=0;
    }
  };
}
