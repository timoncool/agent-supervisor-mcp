import test from "node:test";
import assert from "node:assert/strict";
import {hour,hourly} from "./src/lib/throughput.ts";
test("only unique deliveries, rolling boundaries and local buckets",()=>{
 const now=new Date(2026,11,29,12,15).getTime();
 const row=(id,ms,status="landed")=>({id,status,transition_at:new Date(now-ms).toISOString()});
 const result=hourly([row("a",0),row("a",1),row("b",hour),row("c",2*hour),row("d",hour/2),row("e",0,"done"),row("f",-1),{id:"g",status:"landed"}],now,3);
 assert.deepEqual(result.bins.map(x=>x.value),[1,2,1]);
 assert.deepEqual([result.recent,result.previous,result.missing],[2,1,2]);
});
