import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { resolve } from "node:path";

const hooks=registerHooks({load(url,context,next) {
  const mod=next(url,context);
  return url.endsWith("/queue-cross.mjs?linked")
    ? {...mod,source:mod.source+"\nexport { linkedReceipt, jointControl };"}
    : mod;
}});
const {linkedReceipt,jointControl}=await import("../queue-cross.mjs?linked");
hooks.deregister();

const a="a".repeat(40),b="b".repeat(40),merge="c".repeat(40),head="d".repeat(40);
function scenario(options={}) {
  const prior={id:"parent"}, child={id:"contract",owned_paths:["tests"]};
  const parent={id:"w1",landed_head:merge,run_count:1,acceptance:'["cargo"]'};
  const row={id:"w2",run_count:1,base_commit:a,landed_head:merge,acceptance:parent.acceptance};
  const link={task:child.id,worker:row.id,run:1,checkpoint:b,return_id:1,review_id:2,land_id:5};
  const entry={id:prior.id,reviewed_insertions_sha256:jointControl,sha256:head};
  const store={entries:[entry],evidence:()=>Buffer.from(JSON.stringify({link,control_sha256:head})),
    document:()=>({lead_event_id:3})};
  function event(sql,id,event_type,text,worker) {
    return {task_id:sql.id,run_id:"run-"+sql.id+"-1",id,event_type,actor:worker ? "supervisor" : "lead",
      payload:JSON.stringify({text,manual_integration:{worker}})};
  }
  const events=[event(parent,1,"lead.rework","contract "+a),
    event(row,2,"lead.review_ok",merge+" "+b),
    event(parent,3,"lead.note",merge+" "+b),
    event(parent,4,"supervisor.landed",null,a),
    event(row,5,"supervisor.landed",null,b)];
  const call=args=>{
    if(args[0]==="merge-base") return "";
    if(args[0]==="rev-parse") return resolve(".");
    if(args[0]==="show") return args.at(-1)===merge ? a+" "+(options.second??b) : a;
    if(args.includes("diff")) return Buffer.from(options.drift?"x":"");
    throw Error("unexpected Git query");
  };
  options.mutate?.({events,row,entry,link});
  return linkedReceipt(prior,child,parent,row,events,{call,head},{call,head:options.tip??merge},store);
}
test("a failed parent has exactly one approved, merged corrective result",()=>{
  assert.equal(scenario().merge,merge);
});
for(const [name,options] of Object.entries({
  unrelated:{second:a},drift:{drift:true},moved:{tip:head},
  differentRun:{mutate:({row})=>row.run_count++},
  wrongCheckpoint:{mutate:({row})=>row.base_commit=head},
  lostTest:{mutate:({row})=>row.acceptance="[]"},
  missingReturn:{mutate:({events})=>events.shift()},
  laterDecision:{mutate:({events})=>events.push({...events[0],id:7})},
  wrongOrder:{mutate:({events})=>events[1].id=6},
  foreignReceipt:{mutate:({entry})=>entry.reviewed_insertions_sha256="other"},
  otherContract:{mutate:({link})=>link.worker="other"}
}))test("linked receipt rejects "+name,()=>assert.throws(()=>scenario(options),/history_|cross_/));
