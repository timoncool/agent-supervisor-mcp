import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { createHash } from "node:crypto";

const hooks=registerHooks({load(url,ctx,next) {
  const mod=next(url,ctx);
  return url.endsWith("/queue-cross.mjs?successor")
    ? {...mod,source:mod.source+"\nexport { successionDelta, verifiedSuccession, coveredSuite, successorRoot, followon, followonProof, uiReadProof, uiReadDelta, libraryReadDelta, offlineStandalone, fullTooling, verifyDelivery, nextDelivery, successions, retainedSuccessor, observedWorkers, afterDelivery, libraryHub, matchedDelivery, backboneDelivery, mixedReplays, mixedSuites, mixedReceipt };"}
    : mod;
}});
const {successionDelta,verifiedSuccession,coveredSuite,successorRoot,followon,followonProof,uiReadProof,uiReadDelta,libraryReadDelta,offlineStandalone,fullTooling,verifyDelivery,nextDelivery,successions,retainedSuccessor,observedWorkers,afterDelivery,libraryHub,matchedDelivery,backboneDelivery,mixedReplays,mixedSuites,mixedReceipt}=await import("../queue-cross.mjs?successor");
hooks.deregister();
const a="a".repeat(40), b="b".repeat(40);
const paths=["entry.rs","unrelated.rs"];
const review={blobs:[a,b],path:paths[0]};
const original=":100644 100644 "+a+" "+b+" M\0entry.rs\0";
function delta(diff=original,row=review) {
  const tip={call(args,raw){
    if(args[0]==="merge-base"){assert.deepEqual(args,["merge-base","--is-ancestor",a,b]);return "";}
    assert(raw && args.includes("--no-abbrev"));
    assert.deepEqual(args.slice(-5),[a,b,"--",...paths]);
    return Buffer.from(diff);
  }};
  successionDelta(tip,a,b,paths,row);
}
test("one exact reviewed replacement in the entire scope",()=>delta());
for(const [name,diff] of Object.entries({
  another:original+original.replace("entry.rs","unrelated.rs"),missing:"",
  before:original.replace(a,b),after:original.replace(b,a),mode:original.replace("100644","100755"),
  wrongPath:original.replace("entry.rs","unrelated.rs")
})) test("deny successor drift "+name,()=>assert.throws(()=>delta(diff),/cross_drift/));

test("a new sidecar cannot authorize itself",()=>{
  const [worker_id]=successions.keys();
  assert.throws(()=>verifiedSuccession({}, {worker_id}, {evidence:()=>Buffer.from("{}")}, {},null,paths,{}),/cross_successor/);
});
test("exact run, base, landed SHA, original suite and worker identity required before reading the host",()=>{
  const parent="old",id="next",cwd=process.cwd();
  const task={id,worker_id:id,owned_paths:paths,cwd,status:"landed",base_commit:a,result:{run:1}};
  const row={id,session_id:"s",project_root:cwd,base_commit:a,landed_head:b,run_count:1,landed_branch:"main"};
  const doc={id:parent,worker_id:parent,cwd,session_id:"s",checks:[{markers:["old"]}]};
  const integration={head:b,branch:"main",tree:a};
  const successor={id,worker_id:id,session_id:"s",integration,base_commit:a,matched_head:b,run:1};
  const manifest={version:1,old:"old",path:paths[0],owned:paths,recheck:{...doc,integration},successor};
  const invoke=(queueRow,sql,change={})=>{
    const raw=Buffer.from(JSON.stringify({...manifest,...change}));
    successions.set(parent,[id,createHash("sha256").update(raw).digest("hex")]);
    try {
      verifiedSuccession({sha256:"old"},doc,{evidence:()=>raw},{branch:"main",call:()=>a},null,paths,
        {queue:{tasks:[queueRow]},data:{workers:[sql],events:[]}});
    } finally {successions.delete(parent);}
  };
  assert.throws(()=>invoke(task,row),/cross_attempt/); // incomplete SQL, not authority
  for(const change of [{run_count:2},{landed_head:a},{base_commit:b},{session_id:"other"},{id:"other"}])
    assert.throws(()=>invoke(task,{...row,...change}),/cross_successor/);
  assert.throws(()=>invoke({...task,owned_paths:["entry.rs"]},row),/cross_successor/);
  assert.throws(()=>invoke(task,row,{recheck:{...doc,integration,checks:[{markers:["new"]}]}}),/cross_successor/);
});

test("multi-file receipt requires the exact ordered set of reviewed replacements",()=>{
  const second=original.replace("entry.rs","unrelated.rs");
  const changes=[review,{...review,path:paths[1]}];
  delta(original+second,{changes});
  for(const bad of [original,second+original,original+second+second,original+second.replace("100644","120000")])
    assert.throws(()=>delta(bad,{changes}),/cross_drift/);
  assert.throws(()=>delta(original+original,{changes:[review,review]}),/cross_drift/);
  assert.throws(()=>delta("",{changes:[]}),/cross_drift/);
});
test("every earlier suite survives, only the exact seven-language expansion can rename two tests",()=>{
  const old={id:"APP-SEAM-FTL",checks:[{markers:["reference_asr_tests::loader_matches_all_24_local_forms"]},
    {markers:["loader_matches_all_222_local_forms","rejects_missing"]}]};
  const next={checks:[{markers:["reference_asr_tests::loader_matches_all_28_local_forms"]},
    {markers:["loader_matches_all_259_local_forms","rejects_missing"]}]};
  const review={successor:{id:"APP-FK-072-SERVER"}};
  assert(coveredSuite(old,next,review));
  assert(!coveredSuite(old,next,{successor:{id:"other"}}));
  assert(!coveredSuite({...old,id:"other"},next,review));
  next.checks[1].markers.pop();
  assert(!coveredSuite(old,next,review));
});

test("transferred successor is anchored to the original transfer and retained target proof",()=>{
  const source=process.cwd(),cwd=source+"/test";
  const move={source_cwd:source,source_head:a,target_cwd:cwd,target_head:b,tree:a,target_branch:"real"};
  const doc={id:"APP-ACPP-MERGE",cwd:source,matched_head:a,integration:{tree:a,head:b}};
  const successor={id:"APP-DUPLEX-TRANSPORT-PROTOCOL",base_commit:b,cwd,branch:"real",matched_head:"c",
    worker_id:"n",run:1,integration:{cwd,head:"c"}};
  const entry={transfer:move},review={transfer:move,successor};
  const receipt={id:successor.id,worker_id:"n",run:1,checked_head:"c",mode:"recheck"};
  const store={entries:[receipt],document:()=>successor};
  assert.equal(successorRoot(entry,doc,review,store),cwd);
  for(const wrong of [{base_commit:a},{branch:"fixture"},{cwd:source},{run:2},{id:"unrelated"}]){
    assert.throws(()=>successorRoot(entry,doc,{...review,successor:{...successor,...wrong}},store),/cross_successor/);
  }
  assert.throws(()=>successorRoot(entry,doc,{...review,transfer:{...move,tree:b}},store),/cross_successor/);
  assert.throws(()=>successorRoot(entry,doc,review,{...store,entries:[]}),/cross_successor/);
  assert.throws(()=>successorRoot(entry,doc,review,{...store,document:()=>({...successor,run:2})}),/cross_successor/);
});

test("follow-on review refuses an unpinned receipt before any SQL lookup",()=>{
  for(const id of followon.keys()) {
    assert.throws(()=>followonProof(id,a,paths,{},null,{evidence:()=>Buffer.from("{}")},{}),/history_successor/);
  }
});
test("follow-on requires latest host run, bound source tree and canonical target registration",()=>{
  const id="old",worker="new",cwd=process.cwd();
  const integration={branch:"main",head:b,tree:a};
  const task={id:worker,worker_id:worker,cwd,status:"landed",base_commit:a,result:{run:2}};
  const sql={id:worker,run_count:2,project_root:cwd,landed_branch:"main",base_commit:a,landed_head:b};
  const delivery={worker_id:worker,id:worker,cwd,integration};
  const raw=Buffer.from(JSON.stringify({prior:[{worker_id:id},{worker_id:"interim"}],delivery,integration}));
  const invoke=(t,r)=>followonProof(id,a,paths,{branch:"main",call:()=>a},()=>({head:b,call:args=>args[0]==="show"?a:""}),
    {evidence:()=>raw},{queue:{tasks:[t]},data:{workers:[r],events:[]}});
  followon.set(id,[worker,createHash("sha256").update(raw).digest("hex")]);
  try {
    for(const bad of [{run_count:1},{landed_branch:"other"},{attention_reason:"stale"},{base_commit:b}])
      assert.throws(()=>invoke(task,{...sql,...bad}),/history_successor/);
    for(const bad of [{status:"running"},{issuance_unknown:true},{landed_head:a}])
      assert.throws(()=>invoke({...task,...bad},sql),/history_successor/);
  } finally {followon.delete(id);}
});

test("UI replay refuses a substitute receipt before reading the checkout",()=>{
  assert.throws(()=>uiReadProof({worker_id:"codex-fixture-a8c8c176d2"},[],null,null,
    {evidence:()=>Buffer.from("{}")}),/cross_successor/);
});
test("UI replay rejects a third read even if the pinned commits are present",()=>{
  const tip={call(args,_raw){
    if(args[0]==="rev-parse") return a;
    if(args[0]==="merge-base") return "";
    return Buffer.from("extra");
  }};
  assert.throws(()=>uiReadDelta(tip,b,a,paths),/cross_drift/);
});

test("library receipt cannot move to an untested desktop lockfile",()=>{
  assert.throws(()=>libraryReadDelta({},a,b,paths),/cross_drift/);
  assert.throws(()=>uiReadProof({worker_id:"codex-fixture-6ebd4cbbed"},[],null,null,
    {evidence:()=>Buffer.from("{}")}),/cross_successor/);
});

test("offline standalone summary alone cannot attest an unverified script or worker",()=>{
  const summary="[OK] 18 offline standalone cases passed";
  assert.throws(()=>offlineStandalone({id:"APP-FK-065",run:2},{tests_passed:18},summary),/standalone_cases/);
  assert.throws(()=>offlineStandalone({id:"APP-FK-065",run:1,worker_id:"codex-fixture-2c0090456d",
    checkpoint:"848fc1828b18c2dc33b9f38180d6664bf4551236",integration:{head:a,tree:b}},
    {tests_passed:18},summary),/standalone_cases/);
});

test("a later UI delivery requires a second distinct proof, not the old successful review",()=>{
  const id="codex-fixture-a8c8c176d2";
  assert.notEqual(nextDelivery.get(id)[1],successions.get(id)[1]);
  assert.throws(()=>verifyDelivery({}, {}, {evidence:()=>Buffer.from("{}")}, {}, null,
    paths, {}, nextDelivery.get(id), true),/cross_successor/);
});

test("full tooling receipt binds the exact unfiltered g134 suite, tree and attempt",()=>{
  const doc={id:"APP-DEP-TOOLING",worker_id:"codex-fixture-731bb92d15",run:1,lead_event_id:580272,land_event_id:580430,
    checkpoint:"6e5d4c55c41729d14cb43a179f2504186114692e",matched_head:"2fb1f3a311c71666249958192ffe7ddaccc50f63",
    integration:{head:"6aaef224a1318482688c041d26c43bc0eeb1975b",tree:"bf90606fa6e1f699bb772523d6ca8b46e5b5d356"}};
  const log="> vitest run --pool=threads\n RUN  v5.1.2 fixture-g134/frontend\n Test Files  96 passed (96)\n Tests  1199 passed (1199)\n";
  const check={command:"npm.cmd --prefix frontend test -- --pool=threads",index:7,tests_passed:1199,
    artifact_sha256:createHash("sha256").update(log).digest("hex"),
    markers:["> vitest run --pool=threads","Test Files  96 passed (96)","Tests  1199 passed (1199)"]};
  fullTooling(doc,check,log);
  for (const edit of [{run:2},{lead_event_id:1},{integration:{...doc.integration,tree:b}}])
    assert.throws(()=>fullTooling({...doc,...edit},check,log));
  for(const bad of [log.replace("96 passed","95 passed"),log.replace("--pool=threads","--pool=threads tests/a.test.ts"),log+"FAIL"])
    assert.throws(()=>fullTooling(doc,{...check,artifact_sha256:createHash("sha256").update(bad).digest("hex")},bad));
});

test("full tooling receipt binds the exact unfiltered g153 suite, tree and attempt",()=>{
  const doc={id:"APP-DEP-TOOLING",worker_id:"codex-fixture-731bb92d15",run:1,lead_event_id:580272,land_event_id:580430,
    checkpoint:"6e5d4c55c41729d14cb43a179f2504186114692e",matched_head:"2fb1f3a311c71666249958192ffe7ddaccc50f63",
    integration:{head:"1a675819a98756bdddb702e476f4b516db2ae23f",tree:"88578b697011aafbdfbe59efc5c6da4310366b41"}};
  const log="> vitest run --pool=threads\n RUN  v5.1.2 fixture-g153/frontend\n Test Files  100 passed (100)\n Tests  1226 passed (1226)\n";
  const check={command:"npm.cmd --prefix frontend test -- --pool=threads",index:7,tests_passed:1226,
    artifact_sha256:createHash("sha256").update(log).digest("hex"),
    markers:["> vitest run --pool=threads","Test Files  100 passed (100)","Tests  1226 passed (1226)"]};
  fullTooling(doc,check,log);
  for (const edit of [{run:2},{lead_event_id:1},{integration:{...doc.integration,tree:b}}])
    assert.throws(()=>fullTooling({...doc,...edit},check,log));
  for(const bad of [log.replace("100 passed","95 passed"),log.replace("--pool=threads","--pool=threads tests/a.test.ts"),log+"FAIL"])
    assert.throws(()=>fullTooling(doc,{...check,artifact_sha256:createHash("sha256").update(bad).digest("hex")},bad));
});


test("locale expansion preserves all previous paths and requires the reviewed r2",()=>{
  const successor={worker_id:"codex-fixture-7374cdced5",run:2,matched_head:"9fbb237b694e9744cc48757653796f96de0d2bbb"};
  for(const [id,n,m] of [["APP-FK-008-UI",111,114],["APP-HUB-PRIVACY",134,137],["APP-PR-073-I18N",113,116],["APP-DEP-TOOLING",1199,1226]]) {
    const make=(count,extra=true)=>({id,integration:{head:"1a675819a98756bdddb702e476f4b516db2ae23f"},
      checks:[{markers:["Tests  "+count+" passed ("+count+")",...(extra ? ["tests/locales.test.ts"] : [])]}]});
    assert(coveredSuite(make(n),make(m),{successor}));
    assert(!coveredSuite(make(n),make(m-1),{successor}));
    assert(!coveredSuite(make(n),make(m,false),{successor}));
    for(const edit of [{worker_id:"other"},{run:1},{matched_head:a}])
      assert(!coveredSuite(make(n),make(m),{successor:{...successor,...edit}}));
  }
});
test("Cancel-focus replay cannot authorize another UI task or substitute evidence",()=>{
  const invoke=worker_id=>uiReadProof({worker_id},[],null,null,
    {evidence:()=>Buffer.from("{}")},null,true);
  for(const worker of ["codex-fixture-a8c8c176d2","codex-fixture-658867b7d9"])
    assert.throws(()=>invoke(worker),/cross_successor/);
});

test("retained routes the 073 locale worker to the pinned replay, not a plain stability check",()=>{
  const requested=[];
  const store={evidence:(key,ext)=>{requested.push([key,ext]);return Buffer.from("{}")}};
  const run=id=>retainedSuccessor({}, {worker_id:id},store,{head:b,call:args=>args[0]==="merge-base"?"":Buffer.from("changed")},null,["frontend/package.json"],null,a);
  assert.throws(()=>run("codex-fixture-1fdeee7bfe"),/cross_successor/);
  assert.deepEqual(requested,[["698ca871a1fda69dfbb51709004c5569f1920bae69a1c733a4e08304b409c3f7",".json"]]);
  assert.throws(()=>run("codex-fixture-7cf3fe29d0"),/cross_drift/);
  assert.equal(requested.length,1);
});

test("the same snapshot includes every pinned follow-on through 018-D, UI-CHECK, 017-C and 041-UI, no siblings",()=>{
  const root="codex-fixture-a8c8c176d2";
  const chain=observedWorkers([root]);
  assert.deepEqual(chain.slice(-7),["codex-fixture-b65b415f99","codex-fixture-fd94737912","codex-fixture-b0b0a87f02","codex-fixture-7374cdced5","codex-fixture-3880ae98dd","codex-fixture-eac368be43","codex-fixture-e567a1ae04"]);
  assert.deepEqual(observedWorkers(["other"]),["other"]);
  assert.equal(chain.length,new Set(chain).size);
});

test("follow the library delivery too and reject a receipt cycle before fetching SQL",()=>{
  const root="codex-fixture-6ebd4cbbed",key=libraryHub[1],old=afterDelivery.get(key);
  try {
    afterDelivery.set(key,["another-verified-worker",a]);
    assert.ok(observedWorkers([root]).includes("another-verified-worker"));
    afterDelivery.set(key,["cycle",key]);
    assert.throws(()=>observedWorkers([root]),/cross_successor_cycle/);
  } finally {
    if(old)afterDelivery.set(key,old);else afterDelivery.delete(key);
  }
});

test("only the pinned FP8 CUDA build may renumber the same Ninja linker target",()=>{
  const old={id:"APP-AMPH-FP8",worker_id:"codex-fixture-7bae9627f3",checks:[{markers:["[2/3] Linking CXX executable bin\\amphion_fp8_test.exe","PASS"]}]};
  const next={integration:{head:"1f470e553d950c6f5dcf74abd4e83ee0ea330464"},checks:[{markers:["[1493/1494] Linking CXX executable bin\\amphion_fp8_test.exe","PASS"]}]};
  const successor={id:"APP-AMPH-FP8-CUDA",worker_id:"codex-fixture-a2f1ab0896"};
  assert(coveredSuite(old,next,{successor}));
  assert(!coveredSuite(old,{...next,integration:{head:a}},{successor}));
  assert(!coveredSuite(old,next,{successor:{...successor,worker_id:"other"}}));
  next.checks[0].markers.pop();
  assert(!coveredSuite(old,next,{successor}));
});

test("g157 checks the exact offline script transcript, tree and executable identity",()=>{
  const log="[PLAN] example build\n[PLAN] example resources\n[PLAN] example build in staging\n[PLAN] example resources in staging\n[OK] standalone 1.2.3 84f0830dd690c0bd024941bb7f77cd4efb2d2ffb727ba026270f5d7d13db5585 8 resources: sample.exe\n[OK] standalone 1.2.3 84f0830dd690c0bd024941bb7f77cd4efb2d2ffb727ba026270f5d7d13db5585 8 resources: sample.exe\n[OK] 18 offline standalone cases passed\n";
  const doc={id:"APP-FK-065",run:1,worker_id:"codex-fixture-2c0090456d",
    checkpoint:"848fc1828b18c2dc33b9f38180d6664bf4551236",
    integration:{head:"7fdd54fc754083ff8bf470065740787dcb72615c",tree:"8e88ca2510a0c48c6fc842c497ea98db136f13ee"}};
  const check={command:"powershell.exe -NoProfile -NonInteractive -File scripts/test-windows-standalone.ps1",
    index:3,tests_passed:18,markers:["[OK] 18 offline standalone cases passed"],
    artifact_sha256:"7394bdb1b8e51801f8071ab872cbf12bdd6de8cf8970be5e6be37fa6cea637d3"};
  offlineStandalone(doc,check,log);
  assert.throws(()=>offlineStandalone(doc,check,log+" "),/standalone_cases/);
  assert.throws(()=>offlineStandalone({...doc,integration:{...doc.integration,tree:b}},check,log),/standalone_cases/);
});

test("g160: policy r2 is observed only on the pinned g160 chains, listening on its own chain",()=>{
  const policy="codex-fixture-2fb77857a0",listening="codex-fixture-0fb8ea43cd";
  for(const root of ["codex-fixture-e765591425","codex-fixture-cd99610fc7","codex-fixture-dbd9752fd1"]) {
    const rows=observedWorkers([root]);
    assert.equal(rows.filter(id=>id===policy).length,1,root);
    assert.ok(!rows.includes(listening));
  }
  const rows=observedWorkers(["codex-fixture-6ebd4cbbed"]);
  assert.ok(rows.includes(listening));
  assert.ok(!rows.includes(policy));
  assert.ok(!observedWorkers(["codex-fixture-a8c8c176d2"]).includes(policy));
});

test("git_land receipt restricted to the two reviewed sibling trees and the full owned delta",()=>{
  const base="1f470e553d950c6f5dcf74abd4e83ee0ea330464",source="a2e8a665e5997b901fa253f49fe6dabcb2c5faa7";
  const entry={sha256:"d623e9705c1f6e51a57b5da64338594f691370ec3b98f6c999e1f7c53acda5ab"};
  const doc={id:"APP-AMPH-FP8",worker_id:"codex-fixture-7bae9627f3",integration:{head:base}};
  const next={id:"APP-AMPH-BACKBONE",worker_id:"codex-fixture-7129cf50b5",run:4,lead_event_id:583000,
    base_commit:base,matched_head:"fe2b8e0d9f3d10cb108bce7bead9f8ca540f3316",checkpoint:source};
  const event={id:583004,payload:JSON.stringify({already_landed:[]})};
  const run=(fault,patch={})=>backboneDelivery(entry,doc,{...next,...patch},event,{call(args){
    if(args[0]==="rev-list") return args.at(-1)+" "+base+(fault==="merge"?" extra":"");
    if(args[0]==="--literal-pathspecs") return Buffer.from(fault==="scope" && args.includes("--")?"restricted":"all");
    if(args[1].startsWith("refs/"))return fault==="branch"?"other":source;
    return fault==="tree"?"other":"4eb4951364c798101a54330f87c045b8e1a5247f";
  }},{id:next.worker_id},Array.from("abcdefg"));
  assert.equal(run(),source);
  for(const fault of ["branch","merge","tree","scope"])assert.throws(()=>run(fault));
  for(const patch of [{id:"other"},{run:3},{lead_event_id:1},{checkpoint:"other"}])assert.throws(()=>run(null,patch));
});

test("WASM r2 consumes four audited chains; both ordered library steps are observed only for that graph",()=>{
  const ids=["codex-fixture-0898dfff44","codex-fixture-bb0057bfdb"];
  const roots=[...nextDelivery].filter(([,pair])=>["52816ac6","5405f6ab","5a7a262c"].includes(pair[1].slice(0,8)));
  assert.equal(roots.length,3);
  for(const [root] of roots){
    const read=observedWorkers([root]);
    assert.ok(read.includes("codex-fixture-741f99c4cd"));
    assert.ok(!ids.some(id=>read.includes(id)));
  }
  for(const id of ["codex-fixture-a0a33c6963","codex-fixture-2c0090456d"])
    assert.ok(observedWorkers([id]).includes("codex-fixture-2fb77857a0"));
  assert.ok(!observedWorkers(["codex-fixture-5d11ecba33"]).includes("codex-fixture-2fb77857a0"));
  const library=observedWorkers(["codex-fixture-6ebd4cbbed"]);
  assert.ok(library.includes("codex-fixture-741f99c4cd"));
  assert.ok(ids.every(id=>library.includes(id)));
});

test("g166: only the verified UI third run may carry the larger unfiltered TOOLING suite",()=>{
  const head="659ae59bf83ae51911a64be0c34b3885c00aff46";
  const doc={id:"APP-DEP-TOOLING",worker_id:"codex-fixture-731bb92d15",
    integration:{head:"1a675819a98756bdddb702e476f4b516db2ae23f"},
    checks:[{markers:["Test Files  100 passed (100)","Tests  1226 passed (1226)"]}]};
  const fresh={integration:{head},checks:[{markers:["Test Files  106 passed (106)","Tests  1274 passed (1274)"]}]};
  const successor={worker_id:"codex-fixture-e81a979a4d",run:3,matched_head:head};
  assert.ok(coveredSuite(doc,fresh,{successor}));
  for(const change of [{run:2},{worker_id:"other"},{matched_head:"other"}])
    assert.ok(!coveredSuite(doc,fresh,{successor:{...successor,...change}}));
  assert.ok(!coveredSuite(doc,{...fresh,integration:{head:"other"}},{successor}));
  fresh.checks[0].markers.pop();
  assert.ok(!coveredSuite(doc,fresh,{successor}));
});

test("017-C must use the proven 067 target rather than the 016 contract checkout",()=>{
  const entry={sha256:"33483252c9a2db0c998748ec8eccb615cbe6326eb01cf6e5bfc10b934ffc5d36",historyTarget:process.cwd()};
  const doc={worker_id:"codex-fixture-4bf4f2feea",id:"APP-PR-016-A-CONTRACT",cwd:process.cwd()+"/contract"};
  const successor={id:"APP-PR-017-C",worker_id:"codex-fixture-3880ae98dd",
    matched_head:"7b25b47a960cc3be4528eaea2c575822980713ea",cwd:process.cwd()};
  assert.equal(successorRoot(entry,doc,{successor}),process.cwd());
  for(const change of [{worker_id:"other"},{cwd:doc.cwd},{matched_head:"other"}])
    assert.throws(()=>successorRoot(entry,doc,{successor:{...successor,...change}}),/cross_successor/);
  assert.throws(()=>successorRoot({...entry,sha256:"other"},doc,{successor}),/cross_successor/);
  assert.equal(successorRoot({},doc,{successor}),doc.cwd);
});
test("MONITOR observes the verified DANGER stylesheet delivery only on its own chain",()=>{
  const danger="codex-fixture-6fe4ebef2b";
  assert.ok(observedWorkers(["codex-fixture-da3ee8abe7"]).includes(danger));
  assert.ok(!observedWorkers(["codex-fixture-e3cef45ad9"]).includes(danger));
});
test("MINISIGN lock replays observe r2 and chain 018 only for LIBRARY",()=>{
  const mini="codex-fixture-9589a97680",events="codex-fixture-4d2342481a";
  const library="codex-fixture-6ebd4cbbed";
  for(const worker of ["codex-fixture-a0a33c6963","codex-fixture-2c0090456d",
                       "codex-fixture-5d11ecba33",library]) {
    const observed=observedWorkers([worker]);
    assert.ok(observed.includes(mini));
    assert.ok(observed.includes("codex-fixture-cbcc84e4cd"));
    assert.equal(observed.includes(events),worker===library);
  }
  assert.ok(!observedWorkers(["codex-fixture-a8c8c176d2"]).includes(mini));
  assert.ok(!observedWorkers(["codex-fixture-a8c8c176d2"]).includes("codex-fixture-cbcc84e4cd"));
});
test("ordered PROFILE keeps both late deliveries, editor observes only its selected fragment proof",()=>{
  const profile=observedWorkers(["codex-fixture-e3cef45ad9"]);
  const editor=observedWorkers(["codex-fixture-a8c8c176d2"]);
  for(const id of ["codex-fixture-4d2342481a","codex-fixture-206413f608"]) {
    assert.ok(profile.includes(id));assert.ok(!editor.includes(id));
  }
  assert.ok(editor.includes("codex-fixture-eac368be43"));
  assert.ok(!profile.includes("codex-fixture-eac368be43"));
});

test("complete git_land requires both linear paths, all intermediate trees and each entire delta",()=>{
  const l="c".repeat(40), r="d".repeat(40),end="e".repeat(40), row={base_commit:a,landed_head:end,id:"worker"};
  const data={source:"git_land",match_complete:true,already_landed:[],head:end,worker_head:b,
    matches:[{original:l,target:r},{original:b,target:end}]};
  function check(mut={},bad=""){
    const tip={call(args){
      const c=args.at(-1);
      if(args[0]==="rev-parse")return c.includes("refs/")?b:
        c[0]===r[0] && bad==="tree" ? "z" : c[0]===l[0] || c[0]===r[0] ? "1" : "2";
      if(args[0]==="rev-list")return c+" "+(c===b?l:c===end?r:a);
      assert.equal(args[1],"diff");return Buffer.from(bad==="scope"&&args.includes("--")?"no":"yes");
    }};
    return matchedDelivery(tip,row,{...data,...mut},paths);
  }
  assert.equal(check(),b);
  for(const mut of [{match_complete:false},{matches:data.matches.slice(1)},{matches:data.matches.slice(0,1)},
    {worker_head:l},{matches:data.matches.toReversed()}])assert.throws(()=>check(mut),/cross_matches/);
  assert.throws(()=>check({},"tree"),/cross_matches/);
  assert.throws(()=>check({},"scope"),/cross_scope/);
});

test("only pinned ordered mixed successors participate in the SQL read set",()=>{
  const [root,[,key]]=nextDelivery.entries().next().value;
  const before=observedWorkers([root]);
  mixedReplays.set(key,{workers:["test-human","test-automatic"]});
  try {
    assert.deepEqual(observedWorkers([root]).filter(x=>!before.includes(x)),["test-human","test-automatic"]);
    assert.deepEqual(observedWorkers(["other"]),["other"]);
  } finally { mixedReplays.delete(key); }
});

test("a later run must prove the exact union of the previous suites, filters, logs and depfiles",()=>{
  const sha=buf=>createHash("sha256").update(buf).digest("hex");
  const head="f".repeat(40),command="cargo test --locked --lib -- first second";
  const deps=Buffer.from("crate: src/lib.rs"),empty=Buffer.alloc(0);
  const log=Buffer.from("Running target/run.exe\ntest first ... ok\ntest second ... ok\ntest result: ok. 2 passed; 0 failed; 0 ignored; 0 measured;\n");
  const all=new Map([deps,empty,log].map(buf=>[sha(buf),buf]));
  const store={evidence:key=>all.get(key)};
  const check={head,command,log_sha256:sha(log),dep_sha256:sha(deps),exit_code:0,depfile:"target/run.d",tests:["first","second"]};
  const diff={head,command:"git diff --check",log_sha256:sha(empty),exit_code:0};
  const verify=(checks=[check,diff],commands=[command,diff.command,diff.command])=>
    mixedSuites({history:{head},checks},commands,store);
  verify();
  assert.throws(()=>verify([check]),/cross_replay_suite/);
  assert.throws(()=>verify([check,check]),/cross_replay_suite/);
  for(const patch of [{head:"a".repeat(40)},{exit_code:1},{tests:["second"]},{depfile:"other.d"},{dep_sha256:sha(empty)}])
    assert.throws(()=>verify([{...check,...patch},diff]),/cross_replay_/);
  const lost=command+" missing";
  assert.throws(()=>verify([{...check,command:lost},diff],[lost,diff.command]),/cross_replay_test/);
  all.set(sha(log),empty);
  assert.throws(()=>verify(),/cross_replay_log/);
});

test("automatic receipts are not substitutes for missing or stale review and integration evidence",()=>{
  const sha=buf=>createHash("sha256").update(buf).digest("hex");
  const run=2,worker="example",head="b".repeat(40),base="a".repeat(40),tree="c".repeat(40);
  const checks=["git diff --check"],file="example",row={id:worker,base_commit:base};
  const tip={branch:"main",call:args=>args[1].endsWith("^")?base:tree};
  const report="example.cycle/reports/example-r2/review-example-r2.txt";
  const i={type:"supervisor.integration_tested",branch:"main",run,base,worker_head:head,worker_tree:tree,
    candidate:head,parent:base,tree,checks:1,commands_sha256:sha(JSON.stringify([checks,null,null])),report_sha256:sha("x")};
  const event={seq:6,run_id:"r2"},source={actor:"supervisor",event_type:i.type,id:8,seq:5,run_id:"r2",payload:JSON.stringify(i)};
  const receipt={proof:{kind:"automatic",event:8,integration:i},report,run,head,checks,sha256:i.report_sha256};
  const verify=(s,p=i,r=receipt)=>mixedReceipt(r,row,s,event,{integration:p,worker_head:head},{acceptance:{}},tip,{file});
  assert.throws(()=>verify([]),/cross_replay_receipt/);
  for(const change of [{seq:8},{actor:"lead"},{run_id:"r1"},{payload:"{}"}])
    assert.throws(()=>verify([{...source,...change}]),/cross_replay_auto/);
  assert.throws(()=>verify([source,{actor:"lead",seq:7}]),/cross_replay_superseded/);
  assert.throws(()=>verify([source],{...i,candidate:base}),/cross_replay_auto/);
  assert.throws(()=>verify([source],i,{...receipt,checks:["echo skip"]}),/cross_replay_auto/);
});
