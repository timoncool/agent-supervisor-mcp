// The existing MCP get_worker handler, not a second queue owner. A reader has
// no launch method. Each request validates the public schema, then obtains a
// fresh tool reply. Only the code and database connection survive the request.
import { Worker, MessageChannel, receiveMessageOnPort, isMainThread, workerData } from "node:worker_threads";
import { runtimeEnv } from "./runtime-env.mjs";
import { availableParallelism } from "node:os";
import { standaloneCodexEnv } from "./standalone-codex-env.mjs";

const marker="supervisor-worker-read-v1";
if (!isMainThread && workerData?.kind===marker) {
  const {port,root}=workerData;
  await import(new URL("app/compose.js",root));
  const {getWorkerTool:[name,{inputSchema},handler]}=await import(new URL("interface/mcp/tools/read.js",root));
  if(name!=="get_worker")throw Error("wrong_tool");
  async function handle({args,flag,reply,client}) {
    if(client) {
      client.on("message",handle);
      client.unref();
      return;
    }
    let text;
    try {
      const parsed=inputSchema.safeParse(args);
      if(parsed.success){
        const result=await handler(parsed.data,{signal:new AbortController().signal,oneShot:true});
        if(!result.isError)text=result.content[0].text;
      }
    } catch { /* return an invalid reply, never take down sibling clients */ }
    finally {
      reply.postMessage({text});reply.close();
      Atomics.store(flag,0,1);
      Atomics.notify(flag,0);
    }
  }
  port.on("message",handle);
}

// Only two read shapes have the same schema and transport as the direct
// get_worker call. Never drop extra fields or replay a failed read as a
// different query. Writes and independent CLI overrides stay on their path.
export function selectRead(tool,args,submit) {
  if(tool!=="get_worker" || !args || Object.keys(args).length!==2 ||
    !Object.hasOwn(args,"task_id") || !Object.hasOwn(args,"include") ||
    typeof args.task_id!=="string" || !args.task_id ||
    !Array.isArray(args.include) || args.include.length!==2 ||
    args.include[0]!=="status" || !["preflight","result"].includes(args.include[1]))return;
  return submit(args.task_id,0,args.include[1]);
}

export function workerReader(root=new URL("../src/",import.meta.url)) {
  // One physical pool per owner, not one full CPU-sized pool per graph
  // reader per stage. Ports go directly to the readers so a synchronous
  // Git/SQL check in the owner cannot deadlock a waiting helper.
  const clients=workerData?.readPorts;
  const merged=runtimeEnv();
  const lanes=clients ?? [];
  const maximum=clients?.length ?? availableParallelism();
  let next=0;
  let closed=false;
  function lane(i){
    if (lanes[i])return lanes[i];
    const {port1,port2}=new MessageChannel();
    const thread=new Worker(new URL(import.meta.url),{workerData:{kind:marker,port:port2,root:root.href},
      env:standaloneCodexEnv(merged,merged.CODEX_BIN),execArgv:[],transferList:[port2]});
    thread.on("error",close);
    thread.once("exit",close);
    port1.unref();
    thread.unref();
    lanes[i]=port1;
    return port1;
  }
  function close(){if(!closed){closed=true;for(const port of lanes)port?.close();}}
  function share(width) {
    if(closed || clients || !Number.isSafeInteger(width) || width<1)throw Error("invalid_reader_pool");
    const ports=[];
    try {
      for(let i=0;i<Math.ceil(maximum/width);i++){
        const {port1,port2}=new MessageChannel();
        lane(next++%maximum).postMessage({client:port2},[port2]);
        port1.unref();
        ports.push(port1);
      }
      return ports;
    } catch(error) {
      for(const port of ports)port.close();
      throw error;
    }
  }
  return {close,share,request(task_id,index,part="result"){
    if(part!=="result" && part!=="preflight")throw Error("invalid_reader_part");
    if(closed)throw Error("reader_closed");
    const flag=new Int32Array(new SharedArrayBuffer(4));
    const {port1,port2}=new MessageChannel();
    port1.unref();
    lane(index%maximum).postMessage({args:{task_id,include:["status",part]},flag,reply:port2},[port2]);
    return ()=>{
      try {
        const waited=Atomics.wait(flag,0,0,15000);
        // This reply has a private port and flag. A late result cannot
        // satisfy a sibling request. Closing all lanes here permanently
        // forced the owner onto one get_worker CLI process per task.
        // A physical reader exit still closes the pool via the exit hook.
        if(waited==="timed-out")throw Error("reader_unavailable");
        const row=receiveMessageOnPort(port1)?.message;
        if(typeof row?.text!=="string" || Buffer.byteLength(row.text)>64*1024*1024)
          throw Error("reader_invalid");
        return row.text;
      }finally{port1.close();}
    };
  }};
}
