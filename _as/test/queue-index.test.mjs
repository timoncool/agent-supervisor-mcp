import test from "node:test";
import assert from "node:assert/strict";
import {queueConflict,reservationIndex,selectReadyQueueTasks} from "../../src/app/studio-wave.js";
import {resolve} from "node:path";

test("per-pass index exactly matches the existing path and lane rules",()=>{
  const samples=[undefined,[],["."],["./src\\a"],["./src"],["src/abc"],["SRC/a/1.ts"],["src2"],[resolve("src","A")],["lib","src/d"]];
  const tasks=samples.flatMap((owned_paths,i)=>samples.map((read_paths,j)=>({
    owned_paths,read_paths,cwd:resolve((i+j)%4===1 ? "other" : "."),
    lane:(i*j)%7===1?"gpu":undefined
  })));
  for(const a of tasks) {
    const index=reservationIndex([a]);
    for(const b of tasks)assert.equal(index.conflicts(b),queueConflict(a,b));
  }
  const index=reservationIndex();
  index.add({owned_paths:["src/A"],read_paths:["common"]});
  assert(!index.conflicts({owned_paths:["src/B"],read_paths:["common"]}));
  assert(index.conflicts({owned_paths:["common/lib"]}));
  assert(index.conflicts({owned_paths:["src"]}));
});

test("large selection preserves ordering, zero duplicates and opens the next slot",()=>{
  const all=Array.from({length:1200},(_,i)=>({id:"T"+i,status:"pending",owned_paths:["src/"+i],read_paths:["types"]}));
  const first=selectReadyQueueTasks(all,[],{codex:100});
  assert.deepEqual(first,all.slice(0,100));
  first[0].status="done";
  const more=selectReadyQueueTasks(all,first.slice(1),{codex:100});
  assert.deepEqual(more,[all[100]]);
});
