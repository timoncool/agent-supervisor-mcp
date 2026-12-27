import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { resolve } from "node:path";

const hooks=registerHooks({load(url,context,next) {
  const mod=next(url,context);
  return url.endsWith("/queue-cross.mjs?joint")
    ? {...mod,source:mod.source+"\nexport { jointHistory, graph, withJointHistory };"}
    : mod;
}});
const {jointHistory,graph,withJointHistory}=await import("../queue-cross.mjs?joint");
hooks.deregister();

const a="a".repeat(40),b="b".repeat(40),merge="c".repeat(40),head="d".repeat(40);
function scenario(options={}) {
  const cwd=resolve(".");
  const prior={id:"previous",worker_id:"w1",owned_paths:["file","legacy"],status:"landed",cwd};
  const child={id:"revision",worker_id:"w2",followup_of:"w1",owned_paths:["file","tests"],
    cwd:resolve("_as"),status:"landed"};
  const task={id:"job",depends_on:["revision"]};
  const {ordered}=graph({tasks:[task,child,prior]},task);
  assert.deepEqual([...ordered.keys()],["previous","revision"]);
  const parent={id:"w1",landed_head:a,run_count:2,acceptance:'["tests"]'};
  const row={id:"w2",followup_of:"w1",base_commit:a,landed_head:b,run_count:1,acceptance:'["tests","extra"]'};
  function event(sql,id,event_type,text,source) {
    return {task_id:sql.id,run_id:"run-"+sql.id+"-"+sql.run_count,id,event_type,actor:source ? "supervisor" : "lead",
      payload:JSON.stringify({text,source,run:sql.run_count})};
  }
  const events=[event(parent,1,"lead.rework","followup_of revision at "+a),
    event(row,2,"lead.review_ok","revision r1 "+b+" Joint QA "+merge),
    event(parent,3,"lead.note","previous r2 "+a+" Joint QA "+merge),
    event(parent,4,"supervisor.landed",null,"patch_equivalent"),
    event(row,5,"supervisor.landed",null,"manual_integration")];
  const call=args=>{
    if(args[0]==="merge-base") return "";
    if(args[0]==="rev-parse") return cwd;
    if(args[0]==="show") return args.at(-1)===merge ? a+" "+(options.second??b) : a;
    if(args.includes("diff")) return Buffer.from(options.drift?"x":"");
    throw Error("unexpected Git query");
  };
  options.mutate?.({events,row,parent,child});
  return jointHistory(prior,child,parent,row,events,{call,head},{call,head:options.tip??b});
}
test("followup in a separate checkout requires a real jointly accepted merge",()=>{
  assert.equal(scenario().merge,merge);
});
for(const [name,options] of Object.entries({
  unrelated:{second:a},drift:{drift:true},moved:{tip:head},
  differentRun:{mutate:({row})=>row.run_count++},
  wrongCheckpoint:{mutate:({row})=>row.base_commit=head},
  lostTest:{mutate:({row})=>row.acceptance='["extra"]'},
  missingReturn:{mutate:({events})=>events.shift()},
  laterDecision:{mutate:({events})=>events.push({...events[0],id:7})},
  wrongOrder:{mutate:({events})=>events[1].id=6},
  foreignLink:{mutate:({child})=>child.followup_of="other"}
}))test("joint review rejects "+name,()=>assert.throws(()=>scenario(options),/history_|cross_/));

test("projection inspection restores the same joint counterpart and rejects drift",()=>{
 const parent={id:'parent',status:'blocked',worker_id:'worker-parent',cwd:process.cwd()};
 const child={id:'linked',status:'done',phase:'done',followup_of:'worker-parent',depends_on:[],result:{ok:true},cwd:process.cwd()+'/other'};
 const task={id:'consumer',depends_on:['parent']},queue={tasks:[parent,child,task]};
 const inspect=()=>{const {ordered}=graph(queue,task);withJointHistory(queue,task,ordered);return [...ordered.keys()]};
 assert.deepEqual(inspect(),['parent','linked']);
 child.result.ok=false;assert.throws(inspect,/history_link/);
});
