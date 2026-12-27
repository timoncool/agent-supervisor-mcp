import { readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { admissionError, excluded, requireProof, validId, verifyParentReceipt } from "./deferred-admission.mjs";
import { queueConflict } from "../src/app/studio-wave.js";
import { detachedReservation } from "./queue-isolation.mjs";
import {
  canonical, digest, git, landingBatch, native, parse, present, projectTip, sha, snapshot, verdict, verifyManualDelta,
  verifyPatch, workerCheckpoint, workerId
} from "./queue-wake.mjs";

const hex=value=>typeof value==="string" && /^[a-f0-9]{64}$/.test(value);
const positive=value=>Number.isSafeInteger(value) && value>0;
const text=value=>typeof value==="string" && value.trim()===value && !!value && !/[\r\n\0]/.test(value);
const hash=value=>digest(JSON.stringify(value));
const same=(a,b)=>text(a) && native(a)===native(b);
const ancestor=(tip,a,b)=>requireProof(sha(a) && sha(b) &&
  tip.call(["merge-base","--is-ancestor",a,b])==="","cross_ancestry");
const tree=(tip,head)=>tip.call(["rev-parse",head+"^{tree}"]);
const ids=values=>Array.isArray(values) && values.every(validId) &&
  new Set(values.map(value=>value.toLowerCase())).size===values.length;

function fields(value,required,optional="") {
  const keys=required.split(" ");
  const allowed=new Set([...keys,...optional.split(" ").filter(Boolean)]);
  requireProof(value && typeof value==="object" && !Array.isArray(value) &&
    keys.every(key=>Object.hasOwn(value,key)) && Object.keys(value).every(key=>allowed.has(key)),"cross_schema");
}

function unique(rows,reason) {
  requireProof(rows.length===1,reason);
  return rows[0];
}

function input(files,path,optional=false) {
  const bytes=optional && !present(path) ? null : readFileSync(canonical(path));
  const sha256=bytes && digest(bytes);
  requireProof(!files.has(path) || files.get(path)===sha256,"cross_input_changed");
  files.set(path,sha256);
  return bytes;
}

function control(file,files) {
  const dir=canonical(file+".integrations",true);
  const bytes=readFileSync(canonical(join(dir,"index.json")));
  const index=parse(bytes);
  fields(index,"version queue entries","decisions");
  const decisions=index.decisions===undefined ? [] : index.decisions;
  requireProof(index.version===1 && same(index.queue,file) && Array.isArray(index.entries) &&
    Array.isArray(decisions) && ids([...index.entries,...decisions].map(row=>row.id)) &&
    ids(index.entries.map(row=>row.worker_id)),"control_index");
  for (const entry of index.entries) {
    fields(entry,"id worker_id run sha256","mode checked_head transfer reviewed_insertions_sha256");
    requireProof(positive(entry.run) && hex(entry.sha256) &&
      (entry.reviewed_insertions_sha256===undefined || entry.mode==="recheck" && !entry.transfer &&
        insertionReviews.has(entry.reviewed_insertions_sha256)) &&
      (entry.mode===undefined ? entry.checked_head===undefined :
        entry.mode==="recheck" && sha(entry.checked_head)),"control_binding");
  }
  for (const entry of decisions) {
    fields(entry,"id consumer owner kind sha256","wrapper_sha256");
    requireProof(entry.kind==="keep_pin" && validId(entry.consumer) && text(entry.owner) &&
      hex(entry.sha256) && (entry.wrapper_sha256===undefined || hex(entry.wrapper_sha256)),"decision_binding");
  }
  function load(name,expected) {
    requireProof(hex(expected),"control_hash");
    const raw=input(files,join(dir,name));
    requireProof(digest(raw)===expected,"control_changed");
    return raw;
  }
  const evidence=(key,ext=".log")=>load(join("evidence",key+ext),key);
  // The index is validated as a whole, but only the exact rows consumed by
  // this graph contribute authority. Never hash a different consumer's edit.
  const used=new Map();
  function document(entry) {
    const doc=parse(load(entry.id+(entry.kind ? ".decision.json" : ".json"),entry.sha256));
    used.set(entry.id,entry);
    return doc;
  }
  function confirmIndex() {
    const current=control(file,new Map());
    for (const row of used.values()) {
      const list=row.kind ? current.decisions : current.entries;
      requireProof(equal(row,list.find(entry=>entry.id===row.id)),"control_changed");
    }
  }
  return {entries:index.entries,decisions,evidence,document,confirmIndex,
    selected:()=>hash([index.version,index.queue,[...used.values()]])};
}

function scope(task) {
  requireProof(Array.isArray(task.owned_paths) && task.owned_paths.length &&
    (task.read_paths===undefined || Array.isArray(task.read_paths)),"cross_scope");
  return [...task.owned_paths,...(task.read_paths===undefined ? [] : task.read_paths)].map(path=>{
    requireProof(text(path) && !path.split(/[\\/]/).includes(".."),"cross_scope");
    const local=relative(task.cwd,resolve(task.cwd,path));
    requireProof(local && !isAbsolute(local) && !/^\.\.(?:[\\/]|$)/.test(local) && !local.includes(":"),"cross_scope");
    return local.replaceAll("\\","/");
  });
}

function stable(tip,from,to,paths) {
  ancestor(tip,from,to);
  if (from===to) return;
  requireProof(!tip.call(["--literal-pathspecs","diff","--no-ext-diff","--no-renames","--ignore-submodules=none",
    "--raw","-z",from,to,"--",...paths],true).length,"cross_drift");
}

// Reviewed, immutable control manifests, not a general "tests only" heuristic.
// The review pins the entire original control document (identity, run, SQL
// events, commands, exact checked tree, logs), the old suite and both blobs.
// A new manifest requires code review; a new index alone grants no authority.
const jointControl="c4749fd01551735b8d9eef077496b33eacb55886c9076e9045c1c9a61040dfec";
const insertionReviews=new Set([
  jointControl, // PDF-only test module; shared corrective acceptance required
  "a719426209e7608d1b9627e1843ef33df441c210fe1ea2c7331f01a15560bf1f", // cfg(test) MCP helper + regression
  "752c1f1adb15afb4c632ebc0769ca02fe6ea7da20b3f838082fdb827ee9ca1b6"  // tts_host tail regression
]);

function reviewedInsertions(tip,from,to,paths,entry,doc,store) {
  const key=entry.reviewed_insertions_sha256;
  requireProof(entry.mode==="recheck" && !entry.transfer && insertionReviews.has(key),"cross_review");
  const bytes=store.evidence(key,".json");
  const review=parse(bytes);
  requireProof(digest(bytes)===key && review.version===1 && review.control_sha256===entry.sha256 &&
    paths.includes(review.path),"cross_review");
  ancestor(tip,from,to);
  const delta=tip.call(["--literal-pathspecs","diff","--no-ext-diff","--no-renames","--ignore-submodules=none",
    "--raw","--no-abbrev","-z",from,to,"--",...paths],true).toString().split("\0");
  requireProof(delta.length===3 && delta[1]===review.path && !delta[2] &&
    /^:100644 100644 [a-f0-9]{40} [a-f0-9]{40} M$/.test(delta[0]),"cross_drift");
  const [before,after]=delta[0].split(" ").slice(2,4).map(id=>tip.call(["cat-file","blob",id],true));
  requireProof(digest(before)===review.original_hash && digest(after)===review.current_hash,"cross_drift");
  // latin1 is an exact byte mapping, including CRLF and non-ASCII text.
  const lines=after.toString("latin1").split("\n");
  for (const {line,count,sha256} of [...review.insertions].reverse()) {
    const block=lines.splice(line-1,count);
    requireProof(block.length===count && digest(Buffer.from(block.join("\n")+"\n","latin1"))===sha256,"cross_drift");
  }
  requireProof(Buffer.from(lines.join("\n"),"latin1").equals(before),"cross_drift");
  const original=store.evidence(review.original_log_sha256);
  const names=bytes=>[...bytes.toString().matchAll(/^test (.+?) \.\.\. ok[ \t]*\r?$/gm)].map(m=>m[1]);
  const prior=new Set(names(original));
  if (review.link) {
    const pdf=store.evidence(review.pdf_sha256);
    requireProof(names(pdf).length===4 && names(pdf).every(name=>name.startsWith("speech::book_import::pdf_checks::")) &&
      pdf.toString().includes("test result: ok. 4 passed; 0 failed; 0 ignored;"),"cross_review_cases");
  }
  const [suite]=doc.checks;
  const fresh=store.evidence(suite.artifact_sha256).subarray(suite.first_byte,suite.end_byte);
  requireProof(review.preserved.every(name=>prior.has(name)) &&
    equal(names(fresh).sort(),[...review.preserved,...review.additional].sort()),"cross_review_cases");
}

function transferTarget(entry,project,source,row,getTip) {
  const move=entry.transfer;
  requireProof(equal(move,project.transfer),"transfer_binding");
  if (!move) return {tip:source,cwd:project.cwd,head:row.landed_head};
  fields(move,"source_cwd source_branch source_head target_cwd target_branch target_head tree parents");
  requireProof(same(move.source_cwd,project.cwd) && move.source_branch===source.branch &&
    move.source_head===row.landed_head && sha(move.target_head) && move.target_head!==move.source_head &&
    !same(move.target_cwd,move.source_cwd) && sha(move.tree) &&
    Array.isArray(move.parents) && move.parents.length===2 && move.parents.every(sha) &&
    move.parents[0]!==move.parents[1],"transfer_source");
  const tip=getTip(move.target_cwd);
  requireProof(tip.branch===move.target_branch && tree(source,move.source_head)===move.tree &&
    tree(tip,move.target_head)===move.tree &&
    tip.call(["show","-s","--format=%P",move.target_head])===move.parents.join(" "),"transfer_target");
  ancestor(tip,move.target_head,tip.head);
  const history=tip.call(["rev-list",tip.head]).split("\n");
  requireProof(history[0]===tip.head && history.every(sha) && history.includes(move.target_head) &&
    move.parents.every(parent=>history.includes(parent)) &&
    ![row.base_commit,move.source_head].some(commit=>history.includes(commit)),"transfer_history");
  return {tip,cwd:move.target_cwd,head:move.target_head};
}

// Offline fixture runner increments its counter only after checking each
// expected outcome. Bind its exact source tree and original seven-line log;
// this does not attest an installed executable or a real release build.
const offlineCommand="powershell.exe -NoProfile -NonInteractive -File scripts/test-windows-standalone.ps1";
const standaloneProofs=new Set([
  "7c17a37d6c6977c84ee7c5b9d0047378a48ab254:30c71c91d9fba70c1969790b8d9f802a745d8eca:af1d7829c95e8f8819d71049921e24fbf701b282785f07bcfa44499c201c18f0",
  "d11315630227e7b2f825968e26b4169235333a61:06d9e02abd1015e61e0952cb8dd744b25673fa56:bfb6fcb4478b9852455c535c7a1974c6dc97fda59689d0e85fd94eb447e8487f",
  "73335a42fccfa28510f14e9c3b4740e240e13735:6f12f940a0035d353a7219e5ffc9eaa1df4b6aa6:895403918f204507b1603ebbe276d4687a1b70aa22752b7370f6521d2c23c360",
  "7fdd54fc754083ff8bf470065740787dcb72615c:8e88ca2510a0c48c6fc842c497ea98db136f13ee:7394bdb1b8e51801f8071ab872cbf12bdd6de8cf8970be5e6be37fa6cea637d3",
  "f8b11e415688cab2e0019ec852cc366bf88cf1ed:4429e0d4d5e4d60a84d6b722b81a823254bf2806:844df782dae82e81ef6ec636bc6d45b325c90dd9b6abeb91728d578368baff01",
  "2f30b620d3ff0d09033ef278b4c63e23b6eb7205:cf178c2b1720ac8db549c2ed558cf5a04c5aef6c:09f2009c7703856cc997ae3063e395be31db69e50000c0ad1ef040aa0a20ae83"
]);
function offlineStandalone(doc,check,log) {
  const summary="[OK] 18 offline standalone cases passed";
  const rows=log.trimEnd().split(/\r?\n/);
  requireProof(doc.id==="APP-FK-065" && doc.run===1 && doc.worker_id==="codex-fixture-2c0090456d" &&
    doc.checkpoint==="848fc1828b18c2dc33b9f38180d6664bf4551236" &&
    standaloneProofs.has([doc.integration.head,doc.integration.tree,check.artifact_sha256].join(":")) &&
    check.command===offlineCommand && check.index===3 && check.tests_passed===18 &&
    digest(Buffer.from(log))===check.artifact_sha256 && equal(check.markers,[summary]) &&
    rows.length===7 && rows[6]===summary && rows[4]===rows[5] &&
    /^\[OK\] standalone 1\.2\.3 [0-9a-f]{64} 8 resources: /.test(rows[4]) &&
    rows.slice(0,4).every(line=>line.startsWith("[PLAN] ")),"standalone_cases");
}

const fullToolingCommand="npm.cmd --prefix frontend test -- --pool=threads";
function fullTooling(doc,check,log) {
  // The pinned unfiltered runs use the default summary reporter. All
  // tracked test files ran: 96 in g134, 100 in g153 and 106 in g166.
  const tooling=doc.id==="APP-DEP-TOOLING" && doc.worker_id==="codex-fixture-731bb92d15" &&
    doc.run===1 && doc.lead_event_id===580272 && doc.land_event_id===580430 &&
    doc.checkpoint==="6e5d4c55c41729d14cb43a179f2504186114692e" &&
    doc.matched_head==="2fb1f3a311c71666249958192ffe7ddaccc50f63";
  const ui=doc.id==="APP-DEP-UI" && doc.worker_id==="codex-fixture-e81a979a4d" &&
    doc.run===3 && doc.lead_event_id===583125 && doc.land_event_id===583275 &&
    doc.checkpoint==="98c628f3243790d8a6b4406764b645211fcb1727" &&
    doc.matched_head==="659ae59bf83ae51911a64be0c34b3885c00aff46";
  requireProof((tooling || ui) && ((tooling &&
    doc.integration.head==="6aaef224a1318482688c041d26c43bc0eeb1975b" &&
    doc.integration.tree==="bf90606fa6e1f699bb772523d6ca8b46e5b5d356" &&
    check.command===fullToolingCommand && check.index===7 && check.tests_passed===1199 &&
    check.artifact_sha256==="c7e7086890e7f018c5ca1ea9cd3329670cad6e22d21e5e9f9e19287f1a073356" &&
    digest(Buffer.from(log))===check.artifact_sha256 &&
    equal(check.markers,["> vitest run --pool=threads","Test Files  96 passed (96)","Tests  1199 passed (1199)"]) &&
    /^> vitest run --pool=threads$/m.test(log) && /^ +RUN +v5[.]1[.]2 .+g134[/]frontend$/m.test(log) &&
    /^ +Test Files +96 passed [(]96[)]$/m.test(log) && /^ +Tests +1199 passed [(]1199[)]$/m.test(log)) || (tooling &&
    doc.integration.head==="1a675819a98756bdddb702e476f4b516db2ae23f" &&
    doc.integration.tree==="88578b697011aafbdfbe59efc5c6da4310366b41" &&
    check.command===fullToolingCommand && check.index===7 && check.tests_passed===1226 &&
    check.artifact_sha256==="71f5bc8c56f0a7e66628b78a4fce0b11d4a2540e5a9ab132c1b1a7d19cc0aa39" &&
    digest(Buffer.from(log))===check.artifact_sha256 &&
    equal(check.markers,["> vitest run --pool=threads","Test Files  100 passed (100)","Tests  1226 passed (1226)"]) &&
    /^> vitest run --pool=threads$/m.test(log) && /^ +RUN +v5[.]1[.]2 .+g153[/]frontend$/m.test(log) &&
    /^ +Test Files +100 passed [(]100[)]$/m.test(log) && /^ +Tests +1226 passed [(]1226[)]$/m.test(log)) || (
    doc.integration.head==="659ae59bf83ae51911a64be0c34b3885c00aff46" &&
    doc.integration.tree==="cd52fc526ed1c05db73e0d8dadb5ba98eb05dac6" &&
    check.command===fullToolingCommand && check.index===(tooling ? 7 : 3) && check.tests_passed===1274 &&
    check.artifact_sha256==="eaf1a3191aeb44c4b3e181e66f5ee4a3f739ae902f684f90dc32587233def7be" &&
    digest(Buffer.from(log))===check.artifact_sha256 &&
    equal(check.markers,["> vitest run --pool=threads","Test Files  106 passed (106)","Tests  1274 passed (1274)"]) &&
    /^> vitest run --pool=threads$/m.test(log) && /^ +RUN +v5[.]1[.]2 .+g166[/]frontend$/m.test(log) &&
    /^ +Test Files +106 passed [(]106[)]$/m.test(log) && /^ +Tests +1274 passed [(]1274[)]$/m.test(log))),
    "tooling_full_suite");
}

function testSummary(command,log,passed,markers) {
  let cases=[];
  let total;
  log=log.replace(new RegExp(String.fromCharCode(27)+"\\[[0-9;]*m","g"),"");
  const npm=/^npm(?:\.cmd)? --prefix frontend test -- --pool=threads (.+)$/i.exec(command);
  if (/\bctest\b/i.test(command)) {
    const name=/(?:^|\s)-R\s+["']?\^([\w.:-]+)\$["']?(?:\s|$)/.exec(command)?.[1];
    requireProof(name && /(?:^|\s)--no-tests=error(?:\s|$)/.test(command) &&
      /^\s*100% tests passed(?:, 0 tests failed)? out of 1\s*$/m.test(log) &&
      log.match(/^\s*\d+\/\d+ Test\s+#/gm)?.length===1,"ctest_summary");
    cases=[...log.matchAll(/^\s*1\/1 Test\s+#\d+:\s+(\S+)\s+\.*\s*Passed\b.*$/gm)].map(match=>match[1]);
    requireProof(equal(cases,[name]),"ctest_case");
    total=1;
  } else if (npm || /\bvitest\b/i.test(command)) {
    const count=label=>{
      const summary=unique([...log.matchAll(new RegExp("^\\s*"+label+"\\s+(\\d+) passed \\((\\d+)\\)\\s*$","gm"))],
        "vitest_summary");
      requireProof(summary[1]===summary[2],"vitest_count");
      return Number(summary[1]);
    };
    const files=[...log.matchAll(/^\s*[✓✔]\s+(\S+)\s+\((\d+) tests?\)(?:[ \t]+.*)?$/gm)];
    total=count("Tests");
    const fileCount=count("Test Files");
    if (npm) {
      const paths=npm[1].replaceAll("\\","/").split(/\s+/);
      const invocation=unique([...log.matchAll(/^[ \t]*>[ \t]+vitest[ \t]+run[ \t]+--pool=threads[ \t]+(.+)$/gm)],
        "vitest_invocation");
      const start=unique([...log.matchAll(/^[ \t]*RUN[ \t]+v\d+\.\d+\.\d+\b.*$/gm)],"vitest_run");
      requireProof(paths.length===fileCount && new Set(paths).size===paths.length &&
        paths.every(path=>/^tests\/(?:[\w.-]+\/)*[\w.-]+\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path) &&
          !path.split("/").some(part=>part==="." || part==="..")) &&
        equal(invocation[1].trim().replaceAll("\\","/").split(/\s+/),paths) &&
        invocation.index<start.index && start.index<log.search(/^[ \t]*Test Files[ \t]/m) &&
        total===passed && total>=fileCount,"vitest_selection");
      if (!files.length) return;
    }
    cases=files.map(match=>match[1]);
    const requested=command.replaceAll("\\","/").match(/[\w./-]+\.(?:spec|test)\.[cm]?[jt]sx?\b/g);
    requireProof(files.length===fileCount && new Set(cases).size===files.length &&
      files.reduce((sum,file)=>sum+Number(file[2]),0)===total && files.every(file=>Number(file[2])>0) &&
      (!requested || requested.every(path=>cases.some(name=>path===name || path.endsWith("/"+name)))) &&
      cases.every(name=>markers.some(marker=>marker.includes(name))) && total===passed,"vitest_files");
    return;
  } else if (/\bcargo\s+(?:\+\S+\s+)?test\b/.test(command)) {
    const runs=log.split(/^running (\d+) tests?\s*$/m);
    const ignored=[];
    total=0;
    for (let i=1;i<runs.length;i+=2) {
      const summary=unique([...runs[i+1].matchAll(/^test result: ok\. (\d+) passed; 0 failed; (\d+) ignored;/gm)],
        "rust_summary");
      const rows=[...runs[i+1].matchAll(/^test (.+?) \.\.\. (ok|ignored(?:, .+)?)[ \t]*$/gm)];
      const names=rows.filter(row=>row[2]==="ok").map(row=>row[1]);
      requireProof(rows.length===Number(runs[i]) && new Set(rows.map(row=>row[1])).size===rows.length &&
        rows.every(row=>row.index<summary.index) && names.length===Number(summary[1]) &&
        rows.length-names.length===Number(summary[2]),"rust_cases");
      ignored.push(...rows.filter(row=>row[2]!=="ok").map(row=>row[1]));
      total+=names.length;
      cases.push(...names);
    }
    const args=command.split(/\bcargo\s+(?:\+\S+\s+)?test\b/)[1].trim().split(/\s+/);
    const filters=[],skips=[];
    for (let i=0;i<args.length;i++) {
      const arg=args[i];
      if (/^(?:-p|--package|--manifest-path|--target(?:-dir)?|--profile|--features|-F|--bin|--test|--example|--exclude|--config|-j|--jobs|--color|--message-format|--test-threads|--skip)$/.test(arg)) {
        requireProof(text(args[++i]),"rust_arguments");
        if (arg==="--skip") skips.push(args[i]);
        continue;
      }
      if (arg.startsWith("--skip=")) skips.push(arg.slice(7));
      if (arg && !arg.startsWith("-")) filters.push(arg.replace(/^["']|["']$/g,""));
    }
    const matches=(name,filter)=>args.includes("--exact") ? name===filter : name.includes(filter);
    requireProof(filters.every(filter=>filter && cases.some(name=>matches(name,filter))) &&
      [...cases,...ignored].every(name=>(!filters.length || filters.some(filter=>matches(name,filter))) &&
        !skips.some(skip=>matches(name,skip))),"rust_filter");
  } else if (/^powershell\.exe -NoProfile -NonInteractive -File scripts[\\/]test-release-sums\.ps1$/i.test(command)) {
    const summary=unique([...log.matchAll(/^\[OK\] (\d+) offline release checksum cases passed[ \t]*$/gm)],
      "checksum_summary");
    const rows=[...log.matchAll(/^\[OK\] (.+?) \(exit ([01])\)[ \t]*$/gm)];
    total=Number(summary[1]);
    cases=rows.map(row=>row[1]);
    const duplicate="invalid or empty digest";
    const zero=new Set([3,4,5,6,36]);
    requireProof(total===36 && total===passed && rows.length===total && new Set(cases).size===33 &&
      (equal(markers,cases) || equal(markers,rows.map(row=>row[0]))) &&
      rows.every(([line,name,exit],i)=>{
        const position=i+1;
        const repeated=position>=27 && position<=30;
        return rows[i].index<summary.index && text(name) && Number(exit)===(zero.has(position) ? 0 : 1) &&
          (repeated ? line==="[OK] "+duplicate+" (exit 1)" : name!==duplicate);
      }) && !/^\[(?:FAIL|ERROR)\]/im.test(log) && log.match(/^\[OK\]/gm)?.length===total+1,
      "checksum_cases");
    return;
  } else if (/\bnode(?:\.exe)?\s+.*--test\b/i.test(command)) {
    const counts=key=>Number(unique([...log.matchAll(new RegExp("^[#ℹ] "+key+" (\\d+)\\s*$","gm"))],
      "node_summary")[1]);
    total=counts("pass");
    requireProof(counts("tests")===total && counts("fail")===0 && counts("cancelled")===0,"node_summary");
    cases=[...log.matchAll(/^\s*(?:ok \d+ - |✔ )(.+?)(?: \([\d.]+ms\))?\s*$/gm)].map(match=>match[1]);
  } else if (/\bpytest\b/.test(command)) {
    total=Number(unique([...log.matchAll(/\b(\d+) passed in [\d.]+s/g)],"pytest_summary")[1]);
    cases=[...log.matchAll(/^(\S+::\S+) PASSED\b/gm)].map(match=>match[1]);
  }
  requireProof(total===passed && cases.length>=passed && cases.every(name=>
    markers.some(marker=>marker.includes(name))),
    "test_evidence");
}

function buildEvidence(command,build,store,integration,markers) {
  fields(build,"toolchain configuration freshness_sha256");
  const {toolchain,configuration}=build;
  const rust=/\bcargo\b/.test(command);
  const cmake=/\b(?:cmake|ctest)\b/i.test(command);
  const config=/(?:--config|-C|--profile|-DCMAKE_BUILD_TYPE)(?:=|\s+)["']?([\w.-]+)/.exec(command)?.[1];
  requireProof(text(toolchain) && text(configuration) &&
    (rust ? /^(?:cargo|rustc|rust)\b/i.test(toolchain) :
      cmake && /^(?:cmake|msvc|clang|gcc|ninja|visual studio)\b/i.test(toolchain)) &&
    (!config || configuration===config) &&
    (!rust || config || configuration===(command.includes("--release") ? "release" : "debug")),"build_binding");
  const log=store.evidence(build.freshness_sha256).toString("utf8");
  requireProof([toolchain,configuration,integration.tree,integration.cwd,command].every(token=>log.includes(token)) &&
    (!rust || /\.d(?:\s|:|$)/m.test(log) && markers.every(marker=>log.includes(marker))),"build_freshness");
}

function validDiagnostics(command,log) {
  const configure=/^cmake(?:\.exe)?\s/i.test(command) && !/--build\b/.test(command);
  const lines=log.split(/\r?\n/);
  const configured=lines.findIndex(line=>/^-- Configuring done\b/.test(line));
  const generated=lines.findIndex(line=>/^-- Generating done\b/.test(line));
  const written=lines.findIndex(line=>/^-- Build files have been written to: \S/.test(line));
  const probes=new Set();
  for (const [index,line] of lines.entries()) {
    if (/(?:^|\s)(?:not ok |error:|fatal error|timed out|timeout exceeded|cancelled\b(?! 0)|[1-9]\d* errors?\b|(?:fail|cancelled) [1-9])/i.test(line) ||
        /CMake Error\b|Configuring incomplete|Generating incomplete/i.test(line)) return false;
    const probe=/^-- Performing Test (CMAKE_HAVE_LIBC_PTHREAD|GGML_CPU_HAS_OPTIMIZED_V1) - Failed[ \t]*$/.exec(line);
    if (probe) {
      if (!configure || probes.has(probe[1]) || !(index<configured && configured<generated && generated<written))
        return false;
      probes.add(probe[1]);
    } else {
      for (const match of line.matchAll(/\bfailed\b/gi)) {
        if (!/\b0 (?:tests? )?$/.test(line.slice(0,match.index))) return false;
      }
    }
  }
  return true;
}

function verifyChecks(doc,store) {
  const {integration,commands,checks}=doc;
  const proof=parse(store.evidence(doc.proof_sha256,".json"));
  const identity="version queue id worker_id run session_id matched_head checkpoint base_commit land_event_id lead_event_id";
  fields(proof,identity+" cwd branch head tree verified_by source_sha256 checks");
  requireProof(identity.split(" ").every(key=>proof[key]===doc[key]) && proof.verified_by==="control" &&
    Object.keys(integration).every(key=>proof[key]===integration[key]) &&
    Array.isArray(checks) && Array.isArray(proof.checks) && checks.length===commands.length &&
    checks.length===proof.checks.length && commands.includes("git diff --check"),"proof_binding");
  const source=store.evidence(proof.source_sha256).toString("utf8");
  requireProof([integration.cwd,integration.tree,integration.head,doc.worker_id].every(value=>source.includes(value)) &&
    new RegExp("\\b"+doc.land_event_id+"\\b").test(source),"control_source");
  const ranges=new Map();
  for (const [index,item] of checks.entries()) {
    const check=proof.checks[index];
    const keys="command exit_code artifact_sha256 first_byte end_byte";
    fields(item,keys,"index kind tests_passed tests_failed markers build");
    fields(check,keys+" index kind tests_passed tests_failed markers","build");
    const {command,exit_code,artifact_sha256,first_byte:start,end_byte:end,kind,markers,tests_passed,tests_failed}=check;
    requireProof(Object.keys(item).every(key=>equal(item[key],check[key])) && command===commands[index] &&
      check.index===index && exit_code===0 && Array.isArray(markers) && markers.every(text) &&
      Number.isSafeInteger(start) && Number.isSafeInteger(end) && start>=0 && end>=start &&
      (end>start || command==="git diff --check"),"proof_check");
    const bytes=store.evidence(artifact_sha256);
    if (!ranges.has(artifact_sha256)) ranges.set(artifact_sha256,[]);
    const used=ranges.get(artifact_sha256);
    requireProof(end<=bytes.length && !used.some(([a,b])=>a<end && b>start),"proof_range");
    used.push([start,end]);
    const log=bytes.subarray(start,end).toString("utf8");
    requireProof(!log.includes("\ufffd") && markers.every(marker=>log.includes(marker)) && validDiagnostics(command,log) &&
      source.split(/\r?\n/).filter(line=>line.startsWith(command+" ") &&
        /^exit(?:_code)?[=: ]+0\s+[a-f0-9]{64}$/.test(line.slice(command.length+1)) &&
        line.endsWith(artifact_sha256)).length===1,"proof_execution");
    const test=/\b(?:tests?|ctest|pytest|vitest|jest|nextest|oracle)\b/i.test(command);
    const compiled=/\b(?:cmake|ctest|cargo\s+(?:\+\S+\s+)?(?:test|build|check|run))\b/i.test(command);
    requireProof(kind===(test ? "test" : compiled ? "build" : "other"),"proof_kind");
    if (test) {
      requireProof(positive(tests_passed) && tests_failed===0 && markers.length,"proof_counts");
      if(command===offlineCommand) offlineStandalone(doc,check,log);
      else if(command===fullToolingCommand) fullTooling(doc,check,log);
      else testSummary(command,log,tests_passed,markers);
    } else requireProof(tests_passed===null && tests_failed===null,"proof_counts");
    if (compiled) buildEvidence(command,check.build,store,integration,markers);
    else requireProof(check.build===undefined,"unexpected_build");
    if (kind==="build") requireProof(markers.length &&
      /(?:Configuring done|Build files have been written|Built target| -> |Build succeeded|Finished [^\n]*profile|\[\d+\/\d+\])/i.test(log),
      "proof_build");
  }
}

// Exact, independently rechecked successor deliveries. These are not edges
// in the task DAG: both parents predate the changes to their own files.
// Pin both receipts and the full new proof, never approve an arbitrary edit.
const successions=new Map([
  ["codex-fixture-da3ee8abe7",["codex-fixture-6fe4ebef2b","bbda29be37e63699eacac9a4ce05f69c0cc7da6a3f8f08d049f3eb676d3fac2b"]],
  ["codex-fixture-7bae9627f3",["codex-fixture-a2f1ab0896","d623e9705c1f6e51a57b5da64338594f691370ec3b98f6c999e1f7c53acda5ab"]],
  ["codex-fixture-731bb92d15",["codex-fixture-7374cdced5","f08011a50f2e3894556e6845616e4537bbde544e7e8cf99dc90f573f445ebb05"]],
  ["codex-fixture-98f88d2dc9",["codex-fixture-5bacd2eec4","947ddafec46a404ec87b5d69875a57364cc25445da38f0e7d686af4ce3034a42"]],
  ["codex-fixture-2c0090456d",["codex-fixture-164509af1a","b556ba255cd2e21df60577046a8cfb4f77d5697b1fe1babff9fb31cc353b6f38"]],
  ["codex-fixture-dbd9752fd1",["codex-fixture-364294e427","ec33567a9272e33cda3583578227a6eef5fcfd1be9358e5c1c38b72a27213faf"]],
  ["codex-fixture-a0a33c6963",["codex-fixture-2c0090456d","13c18bb237e5d469852bdef72b8dfe1292ea43b8d9f0684c2599aeade4861c15"]],
  ["codex-fixture-5d11ecba33",["codex-fixture-2c0090456d","e80766f9238893e1a48a3d05b497d730ca3672e10ed55d36a14b24dd264a086d"]],
  ["codex-fixture-51ae0789eb",["codex-fixture-ad81133352","e056c52582a376f3cdeb7ac8c8df91d62dcf8321cb6df42f12807a7e0c975d13"]],
  ["codex-fixture-a8c8c176d2",["codex-fixture-bedff018f5","4d3b34b55ea9b3bc6cac117a9195b6cd0cef777ddc5dcbc78eaee97c56683275"]],
  ["codex-fixture-658867b7d9",["codex-fixture-bedff018f5","c42977aa5626438ee617a3f76f884852c5db897150227f4df4203c907e87a40e"]],
  ["codex-fixture-e3cef45ad9",["codex-fixture-eef20f11d6","c9672dedd716b068ee0779a40f35f03fc8542c3d9ca67237e1a53a4965de830a"]],
  ["codex-fixture-6402ef7352",["codex-fixture-de9c1656b0","ce7c25bf80d80d919db02ec933a2fe1070dddf1294c7e6514b7ea053c5650ccd"]],
  ["codex-fixture-e765591425",["codex-fixture-a0a33c6963","2c2a8b34158a2d9263d0ad31f3cddbacace44a336915ab778f79308bdb8e7fcd"]],
  ["codex-fixture-8d7e37108b",["codex-fixture-a021b46956","3a7f6cc88ff82e3244f12bcd6df98fe562e20e95e37681213fe0e2b133ad314f"]]
]);

function successionDelta(tip,from,to,paths,review) {
  ancestor(tip,from,to);
  const delta=tip.call(["--literal-pathspecs","diff","--no-ext-diff","--no-renames","--ignore-submodules=none",
    "--raw","--no-abbrev","-z",from,to,"--",...paths],true);
  const changes=review.changes ?? [review];
  requireProof(changes.length>0 && new Set(changes.map(row=>row.path)).size===changes.length,"cross_drift");
  const expected=changes.map(({path,blobs:[a,b]})=>{
    requireProof(paths.includes(path) && sha(a) && sha(b) && a!==b,"cross_drift");
    return ":100644 100644 "+a+" "+b+" M\0"+path+"\0";
  });
  requireProof(delta.equals(Buffer.from(expected.join(""))),"cross_drift");
}

// Two exact catalogue cases expanded from six to seven languages. Old
// receipts retain the original counts. Only the pinned expansion may rename.
function coveredSuite(doc,recheck,review) {
  const expansion=doc.id==="APP-SEAM-FTL" && review.successor.id==="APP-FK-072-SERVER";
  const names=expansion ? new Map([
    ["reference_asr_tests::loader_matches_all_24_local_forms","reference_asr_tests::loader_matches_all_28_local_forms"],
    ["loader_matches_all_222_local_forms","loader_matches_all_259_local_forms"]
  ]) : new Map();
  if(doc.id==="APP-AMPH-FP8" && doc.worker_id==="codex-fixture-7bae9627f3" &&
      review.successor?.id==="APP-AMPH-FP8-CUDA" && review.successor.worker_id==="codex-fixture-a2f1ab0896" &&
      recheck.integration?.head==="1f470e553d950c6f5dcf74abd4e83ee0ea330464")
    names.set("[2/3] Linking CXX executable bin\\amphion_fp8_test.exe","[1493/1494] Linking CXX executable bin\\amphion_fp8_test.exe");
  if(doc.id==="APP-AMPH-FP8" && doc.worker_id==="codex-fixture-7bae9627f3" &&
     review.successor?.id==="APP-AMPH-BACKBONE" && review.successor.worker_id==="codex-fixture-7129cf50b5" &&
     review.successor.run===4 && recheck.integration?.head==="fe2b8e0d9f3d10cb108bce7bead9f8ca540f3316")
    names.set("[1493/1494] Linking CXX executable bin\\amphion_fp8_test.exe","[9/10] Linking CXX executable bin\\amphion_fp8_test.exe");
  // Only the reviewed test-only delivery adds these three locale cases.
  if(review.successor?.worker_id==="codex-fixture-7374cdced5" &&
     review.successor.run===2 && review.successor.matched_head==="9fbb237b694e9744cc48757653796f96de0d2bbb" &&
     recheck.integration?.head==="1a675819a98756bdddb702e476f4b516db2ae23f") {
    const pair={"APP-HUB-PRIVACY":[134,137],"APP-FK-008-UI":[111,114],
      "APP-PR-073-I18N":[113,116],"APP-DEP-TOOLING":[1199,1226]}[doc.id];
    if(pair) {
      const [old,total]=pair;
      names.set("Tests  "+old+" passed ("+old+")","Tests  "+total+" passed ("+total+")");
      if(doc.id==="APP-DEP-TOOLING") names.set("Test Files  96 passed (96)","Test Files  100 passed (100)");
    }
  }
  // g166: the prior 100 files are byte-identical; six additions ran 48/48.
  if(doc.id==="APP-DEP-TOOLING" && doc.worker_id==="codex-fixture-731bb92d15" &&
     doc.integration?.head==="1a675819a98756bdddb702e476f4b516db2ae23f" &&
     review.successor?.worker_id==="codex-fixture-e81a979a4d" && review.successor.run===3 &&
     review.successor.matched_head==="659ae59bf83ae51911a64be0c34b3885c00aff46" &&
     recheck.integration?.head===review.successor.matched_head) {
    names.set("Tests  1226 passed (1226)","Tests  1274 passed (1274)");
    names.set("Test Files  100 passed (100)","Test Files  106 passed (106)");
  }
  return doc.checks.length===recheck.checks.length && doc.checks.every(({markers},i)=>
    markers.every(name=>recheck.checks[i].markers.includes(names.get(name) ?? name)));
}

// transferTarget already validates the original source/target trees and
// parents. A successor belongs to *that target*, not to the old fixture.
function successorRoot(entry,doc,review,store) {
  const move=entry.transfer;
  if (!move) {
    requireProof(review.transfer===undefined,"cross_successor");
    if(entry.historyTarget!==undefined) {
      // The original CONTRACT belongs to an isolated checkout. Only the
      // independently verified 067 delivery names the live target here.
      const next=review.successor;
      requireProof(entry.sha256==="33483252c9a2db0c998748ec8eccb615cbe6326eb01cf6e5bfc10b934ffc5d36" &&
        doc.worker_id==="codex-fixture-4bf4f2feea" && doc.id==="APP-PR-016-A-CONTRACT" &&
        next.id==="APP-PR-017-C" && next.worker_id==="codex-fixture-3880ae98dd" &&
        next.matched_head==="7b25b47a960cc3be4528eaea2c575822980713ea" &&
        same(entry.historyTarget,next.cwd) && !same(entry.historyTarget,doc.cwd),"cross_successor");
      return entry.historyTarget;
    }
    return doc.cwd;
  }
  const next=review.successor;
  requireProof(equal(review.transfer,move) && doc.id==="APP-ACPP-MERGE" &&
    next.id==="APP-DUPLEX-TRANSPORT-PROTOCOL" && next.base_commit===move.target_head &&
    next.branch===move.target_branch && same(next.cwd,move.target_cwd) &&
    same(next.integration.cwd,move.target_cwd) && next.matched_head===next.integration.head &&
    doc.integration.tree===move.tree && doc.integration.head===move.target_head &&
    same(move.source_cwd,doc.cwd) && doc.matched_head===move.source_head,"cross_successor");
  // The target delivery also required separate control. Its exact, original
  // receipt must remain registered, not just a self-reported copy.
  const receipt=unique(store.entries.filter(row=>row.id===next.id),"cross_successor");
  requireProof(receipt.mode==="recheck" && !receipt.transfer && receipt.worker_id===next.worker_id &&
    receipt.run===next.run && receipt.checked_head===next.integration.head &&
    equal(store.document(receipt),next),"cross_successor");
  return move.target_cwd;
}

// A later change to an already reviewed path needs its own signed-off
// integration. The hashes bind re-runs, both Git boundaries and live events.
const followon=new Map([
  ["codex-fixture-4bf4f2feea",["codex-fixture-bedff018f5","33483252c9a2db0c998748ec8eccb615cbe6326eb01cf6e5bfc10b934ffc5d36"]],
  ["codex-fixture-8d7e37108b",["codex-fixture-ae2d43bce7","dbe02020a59f421c93f9fa859f15b9cc15a7bf83d05c17f0d16af73587bd6e48"]]
]);
function followonProof(id,from,paths,tip,getTip,store,context) {
  const [worker,key]=followon.get(id);
  const bytes=store.evidence(key,".json");
  requireProof(digest(bytes)===key,"history_successor");
  const {prior,delivery,changes,integration,repair}=parse(bytes);
  const {queue,data,io}=context;
  requireProof(prior.length===2 && prior[0].worker_id!==prior[1].worker_id &&
    (repair ? prior[1].worker_id===id : prior[0].worker_id===id),"history_successor");
  const task=unique(queue.tasks.filter(t=>workerId(t)===worker),"history_successor");
  const sql=unique(data.workers.filter(row=>row.id===worker),"history_successor");
  requireProof(prior.some(p=>p.worker_id===id) && delivery.worker_id===worker && task.id===delivery.id &&
    same(task.cwd,sql.project_root) && same(sql.project_root,delivery.cwd) &&
    !task.issuance_unknown && !task.attention_reason && !sql.attention_reason && !sql.followup_of &&
    task.status==="landed" && (!task.landed_head || task.landed_head===sql.landed_head) &&
    task.base_commit===sql.base_commit && task.result?.run===sql.run_count &&
    equal(delivery.integration,integration) && integration.branch===tip.branch &&
    sql.landed_branch===tip.branch && tree(tip,integration.head)===integration.tree,"history_successor");
  const copy=getTip(integration.cwd);
  const common=["rev-parse","--path-format=absolute","--git-common-dir"];
  requireProof(copy.head===integration.head && tree(copy,copy.head)===integration.tree &&
    canonical(copy.call(common),true)===canonical(tip.call(common),true) &&
    copy.call(["--no-optional-locks","status","--porcelain=v1","--untracked-files=all"])==="","control_checkout");
  crossAttempt(task,sql,data.events);
  const check=host(task,sql,io.cli("get_worker",{task_id:worker,include:["status","result"]}));
  const owned=scope(task).slice(0,task.owned_paths.length);
  const {event,checkpoint,source}=landed(task,sql,data.events,tip,owned,false);
  requireProof(check.status==="passed" && !check.stale && equal(check.commands,delivery.commands) &&
    checkpoint===delivery.checkpoint && source==="manual_integration" && event.id===delivery.land_event_id &&
    changes.every(change=>owned.includes(change.path)),"history_successor");
  for(const proof of [...prior,delivery]) {
    const row=unique(data.workers.filter(r=>r.id===proof.worker_id),"history_successor");
    const events=data.events.filter(e=>e.task_id===row.id && e.run_id==="run-"+row.id+"-"+row.run_count);
    const lead=unique(events.filter(e=>e.id===proof.lead_event_id && e.actor==="lead"),"history_successor");
    const land=unique(events.filter(e=>e.id===proof.land_event_id && e.event_type==="supervisor.landed"),"history_successor");
    requireProof(proof.run===row.run_count && proof.matched_head===row.landed_head &&
      proof.base_commit===row.base_commit && row.session_id===sql.session_id && proof.session_id===row.session_id &&
      same(proof.cwd,row.project_root) && same(proof.queue,store.file) &&
      equal(proof.commands,parse(row.acceptance)) && equal(proof.integration,integration) &&
      proof.original.status===parse(row.acceptance_results).status &&
      parse(land.payload).head===row.landed_head && parse(land.payload).already_landed.at(-1)===proof.checkpoint &&
      lead.seq<land.seq && parse(lead.payload).run===row.run_count &&
      (proof===delivery ? lead.event_type==="lead.review_ok" : ["lead.note","lead.review_ok"].includes(lead.event_type)) &&
      !events.some(e=>e.actor==="lead" && e.seq>lead.seq),"history_successor");
    verifyChecks(proof,store);
  }
  const parent=tip.call(["rev-parse",sql.landed_head+"^"]);
  stable(tip,from,sql.base_commit,paths);
  stable(tip,sql.base_commit,parent,paths);
  successionDelta(tip,parent,sql.landed_head,paths,{changes});
  const inspected=[...new Set([...paths,...owned])];
  if(repair) {
    const previous=tip.call(["rev-parse",integration.head+"^"]);
    stable(tip,sql.landed_head,previous,inspected);
    successionDelta(tip,previous,integration.head,inspected,repair);
  } else stable(tip,sql.landed_head,integration.head,inspected);
  if(nextDelivery.has(id)) {
    const replay=unique(prior.filter(item=>item.worker_id===id),"history_successor");
    const entry={sha256:key};
    if(id==="codex-fixture-4bf4f2feea"){
      requireProof(worker==="codex-fixture-bedff018f5" && task.id==="APP-PR-067-UI" &&
        same(prior[0].cwd,sql.project_root) && prior[1]===replay,"history_successor");
      entry.historyTarget=sql.project_root;
    }
    const delivery=verifyDelivery(entry,replay,store,tip,getTip,paths,context,nextDelivery.get(id),true);
    return {key,delivery};
  }
  stable(tip,integration.head,tip.head,paths);
  return key;
}

// Two lead-owned integration edits to read inputs only: locale declarations
// and Motion 15. Neither changes the original worker or its successor.
const uiReplays=new Map([
  ["codex-fixture-1fdeee7bfe","698ca871a1fda69dfbb51709004c5569f1920bae69a1c733a4e08304b409c3f7"],
  ["codex-fixture-a8c8c176d2","a6bd0c852c55d639b2396f9c7cb6d85c7ff19a539bf44385024d9e5beade3964"],
  ["codex-fixture-658867b7d9","a36455845933b59e99481693e98a51b8a051b01fbadfded42002de4f8155d98c"]
]);
function uiReadDelta(tip,from,to,paths,hub=false) {
  const node="e06c4e20b099359c7868392c7ffa84e0fe1c3423";
  const motion="2eaca4dcb9fe9f347808eafc74320955b6342d2a";
  for(const [head,path,blobs] of [
    [node,"frontend/tsconfig.node.json",["bc6bd7e75939773a38f29608b218a3e75fb42f5f","b18f0d71af0bf158afce654e6370a7d870385276"]],
    [motion,"frontend/package.json",["183caf606c814fde7c7db211c42c311687e0e4d7","7754bb14962ba731004983d7d8503fc4cf453076"]]
  ]) {
    if(hub && head===node) continue;
    const parent=tip.call(["rev-parse",head+"^"]);
    stable(tip,from,parent,paths);
    successionDelta(tip,parent,head,paths,{path,blobs});
    from=head;
  }
  stable(tip,from,to,paths);
}
function libraryReadDelta(tip,from,to,paths) {
  const approved="42348f440b14a37f06186a36dacf2b03bb55c8a8";
  const desktop="d11315630227e7b2f825968e26b4169235333a61";
  requireProof(to===desktop,"cross_drift");
  stable(tip,from,tip.call(["rev-parse",approved+"^"]),paths);
  successionDelta(tip,tip.call(["rev-parse",approved+"^"]),approved,paths,{
    path:"crates/sample-server/src/speech/storage.rs",
    blobs:["0659d771ae13e15f3f51fc3339e1bfbe2c6e166a","4282e8b7806e2ce8d8503f8502ad12a502a28db8"]});
  const parent=tip.call(["rev-parse",desktop+"^"]);
  stable(tip,approved,parent,paths);
  successionDelta(tip,parent,desktop,paths,{path:"desktop/src-tauri/Cargo.lock",
    blobs:["d127b1eaa4126372ddfcc39250ccc95b56ca8284","fd28dd30026ca690d87bff25a1d83f5a195aca3b"]});
}
// Only the exact checked 82-FILE-UI receipt can advance to 024-CUE r2.
const libraryPair="bafabded734f896731e73d0e00d689732b55f95ed52d6c7eda22f3b284d7215f";
const librarySteps=["codex-fixture-0898dfff44","codex-fixture-bb0057bfdb"];
const profileReceipt="0d28c0494c83e8de7f871dde1e7c8c09d8cdb898a28aabaec00acf5cca96dcfa";
const mini="codex-fixture-9589a97680";
const libraryMini="5b32d757f0771031bdf31b380da4c45654887903c8409ea6931a2c2981538f87";
// Trusted receipts pin the parent and every observed worker. The order of
// steps is authenticated both here and in the immutable evidence bytes.
// Replay evidence is project data, never executable instructions. The trusted
// policy binds an earlier receipt to the digest of a complete successor set.
// Do not infer approval from a directory scan, a status string or a later run.
const mixedReplays=new Map([
  // Project-local entries: [previousDigest, {digest: bundleDigest, workers: orderedWorkerIds}].
]);

function mixedSuites(bundle,required,store) {
  const {checks,history}=bundle;
  requireProof(Array.isArray(checks) && checks.length>0 && checks.length===new Set(required).size &&
    equal(checks.map(c=>c.command).sort(),[...new Set(required)].sort()),"cross_replay_suite");
  for(const item of checks) {
    const logKey=item.log_sha256?.toLowerCase();
    requireProof(item.head===history.head && item.exit_code===0 && hex(logKey),"cross_replay_test");
    const log=store.evidence(logKey);
    requireProof(digest(log)===logKey,"cross_replay_log");
    if(item.command==="git diff --check") {
      requireProof(!log.length,"cross_replay_diff");
      continue;
    }
    const data=log.toString("utf8"),filters=item.command.split(" --lib -- ");
    const names=[...data.matchAll(/^test (.+?) \.\.\. ok\r?$/gm)].map(m=>m[1]);
    requireProof(/^cargo test /.test(item.command) && filters.length===2 && names.length>0 &&
      equal(names,item.tests) && new Set(names).size===names.length &&
      filters[1].trim().split(/\s+/).every(f=>f && names.some(n=>n.includes(f))) &&
      !/^test .+ \.\.\. (?:FAILED|ignored)|^test result: FAILED/m.test(data) &&
      data.includes("test result: ok. "+names.length+" passed; 0 failed; 0 ignored;") &&
      hex(item.dep_sha256) && text(item.depfile) && item.depfile.endsWith(".d") &&
      data.includes(item.depfile.slice(0,-2)+".exe"),"cross_replay_test");
    const deps=store.evidence(item.dep_sha256,".d");
    requireProof(digest(deps)===item.dep_sha256 && /src[\\/]lib\.rs/.test(deps.toString("utf8")),"cross_replay_deps");
  }
}

function mixedReceipt(record,row,current,event,p,brief,tip,store) {
  const {proof,run,head,checks}=record;
  const source=unique(current.filter(e=>e.id===proof.event),"cross_replay_receipt");
  const data=parse(source.payload);
  requireProof(!current.some(e=>e.actor==="lead" && e.seq>source.seq),"cross_replay_superseded");
  if(proof.kind==="legacy_lead") {
    requireProof(!p.integration && source.actor==="lead" && source.event_type==="lead.review_ok" &&
      source.seq>event.seq && data.run===run && proof.run===run &&
      data.text?.endsWith("review clean ("+record.report+")"),"cross_replay_lead");
  } else {
    const i=proof.integration;
    const name=row.id+"-r"+run;
    requireProof(proof.kind==="automatic" && source.actor==="supervisor" &&
      source.event_type==="supervisor.integration_tested" && source.seq<event.seq &&
      source.run_id===event.run_id && equal(data,i) && equal(p.integration,i) &&
      i.type===source.event_type && i.run===run && i.base===row.base_commit &&
      i.worker_head===p.worker_head && i.worker_tree===tree(tip,i.worker_head) &&
      i.candidate===head && i.parent===tip.call(["rev-parse",head+"^"]) &&
      i.tree===tree(tip,head) && i.branch===tip.branch && i.report_sha256===record.sha256 &&
      i.checks===checks.length && i.commands_sha256===hash([checks,brief.acceptance.timeout_ms??null,brief.workspace?.setup??null]) &&
      same(record.report,join(store.file+".cycle","reports",name,"review-"+name+".txt")),"cross_replay_auto");
  }
  const raw=readFileSync(canonical(record.report)),verdict=parse(raw);
  requireProof(digest(raw)===record.sha256 && verdict.verdict==="clean" && equal(verdict.findings,[]),"cross_replay_report");
}

function mixedStep(record,session,paths,store,tip,{data,io,queue}) {
  const {worker:id,run,head,matches,checks}=record;
  const task=unique(queue.tasks.filter(t=>workerId(t)===id),"cross_replay_worker");
  const row=unique(data.workers.filter(t=>t.id===id),"cross_replay_worker");
  requireProof(positive(run) && sha(head) && task.id===record.id && task.status==="landed" &&
    task.landed_head===head && task.run===run && row.run_count===run && task.result?.run===run &&
    task.base_commit===row.base_commit && row.landed_head===head && row.landed_branch===tip.branch &&
    row.session_id===session && same(row.project_root,task.cwd) && !row.followup_of &&
    !task.attention_reason && !task.issuance_unknown && !row.attention_reason,"cross_replay_attempt");
  crossAttempt(task,row,data.events);
  const checked=host(task,row,io.cli("get_worker",{task_id:id,include:["status","result"]}));
  const owned=scope({...task,read_paths:[]});
  const {event,current,source}=landed(task,row,data.events,tip,owned,false);
  const p=parse(event.payload);
  const body=readFileSync(canonical(task.brief)),brief=parse(body);
  requireProof(digest(body)===task.admission?.brief_sha256 && equal(checks,brief.acceptance?.commands) &&
    checked.status==="passed" && !checked.stale && equal(checked.commands,checks) &&
    source==="git_land" && record.landed_event===event.id && p.match_complete===true &&
    equal(p.already_landed,[]) && !p.uncommitted && matches.length>0 &&
    equal(p.matches,matches.map(({original,target})=>({original,target}))) &&
    head===matches.at(-1).target && p.worker_head===matches.at(-1).original &&
    p.worker_head===workerCheckpoint(tip.call,row),"cross_replay_land");
  for(const {original,target,delta} of matches) {
    requireProof(sha(original) && sha(target) && text(delta.split("\n")[0]),"cross_replay_match");
    ancestor(tip,row.base_commit,original);
    const args=["--literal-pathspecs","diff","--no-ext-diff","--no-renames","--no-abbrev","--raw",target+"^",target];
    const full=tip.call(args);
    requireProof(full && full===tip.call([...args,"--",...owned]) &&
      tip.call([...args,"--",...paths])===delta,"cross_replay_scope");
  }
  mixedReceipt(record,row,current,event,p,brief,tip,store);
}

function mixedReplay(pin,recheck,next,paths,store,tip,context) {
  const bytes=store.evidence(pin.digest,".json");
  requireProof(hex(pin.digest) && digest(bytes)===pin.digest,"cross_replay_hash");
  const bundle=parse(bytes),{history,cwd}=bundle;
  const {head,base,records}=history;
  requireProof(base===recheck.integration.head && sha(head) && history.tree===tree(tip,head) &&
    ids(pin.workers) && pin.workers.length && equal(pin.workers,records.map(r=>r.worker)) &&
    equal([...paths].sort(),[...history.files].sort()),"cross_replay_root");
  ancestor(tip,base,head);
  stable(tip,head,tip.head,paths);
  const expected=records.flatMap(r=>r.matches.map(m=>m.target));
  const actual=tip.call(["--literal-pathspecs","log","--reverse","--first-parent","--format=%H",base+".."+head,"--",...paths]);
  requireProof(equal(expected,actual.split(/\r?\n/)),"cross_replay_history");
  // This witness may be detached. Bind the worktree to the same Git store,
  // require its exact clean HEAD and never treat it as a publication target.
  const at=args=>tip.call(["-C",canonical(cwd,true),...args]);
  const common=["rev-parse","--path-format=absolute","--git-common-dir"];
  requireProof(canonical(at(common),true)===canonical(tip.call(common),true) &&
    at(["rev-parse","HEAD"])===head && at(["--no-optional-locks","status","--porcelain=v1","--untracked-files=all"])==="","control_checkout");
  for(const record of records)mixedStep(record,recheck.session_id,paths,store,tip,context);
  mixedSuites(bundle,[...recheck.commands,...next.commands],store);
  return {successor_sha256:pin.digest,successor_head:head,events:records.map(r=>r.landed_event)};
}

const orderedReplays=new Map([
  [profileReceipt,{parent:"APP-89-PROFILE",steps:["codex-fixture-4d2342481a","codex-fixture-206413f608"],head:"7c17a37d6c6977c84ee7c5b9d0047378a48ab254"}],
  [libraryPair,{parent:"APP-DEP-LIBRARY-CHECK",steps:librarySteps,head:"a76588942f62f75184961671abeeda9a1c44cff2"}],
  [libraryMini,{parent:"APP-DEP-LIBRARY-CHECK",steps:["codex-fixture-4d2342481a",mini],head:"7c17a37d6c6977c84ee7c5b9d0047378a48ab254"}]
]);
const afterDelivery=new Map([
  ["5b32d757f0771031bdf31b380da4c45654887903c8409ea6931a2c2981538f87",["codex-fixture-cbcc84e4cd","801488cfc56bb770e1ffeea4db0701a3b4ddafbe2d0535dd403681cae3399d25"]],
  ["d5bbe1c4a64e168b9d453c634ff2a892533f518238fb150c5f71b1c0fb78c26e",["codex-fixture-cbcc84e4cd","3f36b7676e10cde2877d52de1551e8de7c82f66ac588e78d183f0b7d13524e6f"]],
  ["e9b897d39cadb81824a62839127bdbce231572157b6d31ad2dae3c952a0e80a5",["codex-fixture-cbcc84e4cd","1f1aa2bb9910dd982d7e8304896e2f46451ec161f75189b37b07a4053d2f2a16"]],
  ["ed217d4d417028b0aa95444c0fd7f29b6cc651687f4fd568e0a1e57cbb80d74a",["codex-fixture-cbcc84e4cd","8402d2aac13df59679e3bb4f7a788cf4c86341179e58a7e119b82c60fc74525e"]],
  ["f4aa37f81392199f1df4307076e1d995342bf3678ec026eaf6136522241a614e",["codex-fixture-e567a1ae04","7772ac66921869896b7d8027f7b44edc30ff83d3355b8d484f3ba54e70127db1"]],
  ["911811811966e72e168dc52b55abac94d9b6d5570d1223018b3b20a478fa0c1f",["codex-fixture-eac368be43","f4aa37f81392199f1df4307076e1d995342bf3678ec026eaf6136522241a614e"]],
  ["58463d8a3d04b9d22255b1bfa499625ae4dcc4fd90f63f93dcbb54a83e8a1ddf",[orderedReplays.get(profileReceipt).steps[0],profileReceipt]],
  [libraryPair,[orderedReplays.get(libraryMini).steps[0],libraryMini]],
  ["e8e6560c198e9c67806b74a6081c319673f5ea69b3dcf4328be809b24896a95a",[mini,"e9b897d39cadb81824a62839127bdbce231572157b6d31ad2dae3c952a0e80a5"]],
  ["f4d03c2a080d089a2c506b6ad248d6b76d0cc087b7ac64b3b822a19c868a5fb7",[mini,"ed217d4d417028b0aa95444c0fd7f29b6cc651687f4fd568e0a1e57cbb80d74a"]],
  ["85e4ab5c59e1763373c4b36aadb9bb68f6f75c43d6baa0dc3bd07937cf1bcb3f",[mini,"d5bbe1c4a64e168b9d453c634ff2a892533f518238fb150c5f71b1c0fb78c26e"]],
  ["8744610f0a3a732d959b23bb243831c9f074f95f6b8ee33dbf7c2e17ffb623e5",["codex-fixture-9b6e134aff","58463d8a3d04b9d22255b1bfa499625ae4dcc4fd90f63f93dcbb54a83e8a1ddf"]],
  ["5405f6ab02a335ddfa843cb9f69bcc8731ce323b0f1661c72af804ed9fb640a2",["codex-fixture-2fb77857a0","f4d03c2a080d089a2c506b6ad248d6b76d0cc087b7ac64b3b822a19c868a5fb7"]],
  ["612ec83cd43435ddf78794701158e94d2667aa89d71b443552e4722941d4bf9f",["codex-fixture-2fb77857a0","e8e6560c198e9c67806b74a6081c319673f5ea69b3dcf4328be809b24896a95a"]],
  ["9a388cf13929436e10529687111f44be23f29bcf643daf33f6a32088d6cb25f6",["codex-fixture-3880ae98dd","911811811966e72e168dc52b55abac94d9b6d5570d1223018b3b20a478fa0c1f"]],
  ["2ad36ff78490d4f53997ffc86ca081e4173b5fb88216e25a8328f8937ed0526e",[librarySteps[0],libraryPair]],
  ["5a7a262c5739ac7fe63d863e8b818c5f0c37558b69ac63bc201ebcb43bb2112d",["codex-fixture-741f99c4cd","85e4ab5c59e1763373c4b36aadb9bb68f6f75c43d6baa0dc3bd07937cf1bcb3f"]],
  ["65debfded87f293869d3e98e49f8267c0747470c9f64496a3bf3d2faad0da2b2",["codex-fixture-741f99c4cd","2ad36ff78490d4f53997ffc86ca081e4173b5fb88216e25a8328f8937ed0526e"]],
  ["52816ac675339dbeaf3870ae7e151386db7dd8a32f29eb5175b4b9481a694b80",["codex-fixture-741f99c4cd","612ec83cd43435ddf78794701158e94d2667aa89d71b443552e4722941d4bf9f"]],
  ["1548950401129a6756bdbefc0edfa3ace0164b9f4943fa286d00ffc25d03826a",["codex-fixture-2fb77857a0","305b25e9972e85c043bd6b86d667254c76072bc64f1d3aab4a6d3b84777e09b4"]],
  ["e0eb191a62212be15b83e2f21e101ad9090175f7f0dedf4a5a85428e89160751",["codex-fixture-2fb77857a0","7316d9e9cda0417a9d3bfe661804adf3025a61597b8b3753c58ab722617c23e1"]],
  ["fcfb4244ef9f41255bc47b55244fbd7ad0beaf97cfc81e3fba1bcdcc72ac1730",["codex-fixture-0fb8ea43cd","c3426b9c16f3c13c44d062109c11693a084d076301bcf72513838a77a5c96716"]],
  ["9053987e560c98eb2ccd5e6df1d860b73a5eecc3f0fc4f53a2b4f4aab9e35b92",["codex-fixture-7374cdced5","e0eb191a62212be15b83e2f21e101ad9090175f7f0dedf4a5a85428e89160751"]],
  ["4c5267dd98a3259bd3ca31f555f06baa6fca23e23cfcbbc3c8282fe5b3722316",["codex-fixture-7374cdced5","9a388cf13929436e10529687111f44be23f29bcf643daf33f6a32088d6cb25f6"]],
  ["cff23c1700a69ebcff1cfe3cb0435499a47901c181a51ab8c47f71cc86a4552a",["codex-fixture-addf095ea9","f92c845e9794d3ce85429f1f638158d67c4349fe661e27036b87499c02a3a1fe"]],
  ["07cd3c225de2cfc2437999fb8dcea09f43e01f5a0d32723f20997a2abf8ad9fd",["codex-fixture-97ac80a24c","8744610f0a3a732d959b23bb243831c9f074f95f6b8ee33dbf7c2e17ffb623e5"]],
  ["1256e112cd0c2b9093df227b978b8f32293c60e0637fb106c02fd4acb39ee0c6",["codex-fixture-9339359ea4","65debfded87f293869d3e98e49f8267c0747470c9f64496a3bf3d2faad0da2b2"]],
  ["8943303555902fe10d8c6f59f421d7dfd1f44a9defdd2813d56a30416fd13813",["codex-fixture-b0b0a87f02","4c5267dd98a3259bd3ca31f555f06baa6fca23e23cfcbbc3c8282fe5b3722316"]],
  ["58dc4ad52e0008fee7c6facf503d20112b8b1acad2664beca38f39de025b106b",
    ["codex-fixture-dffa1e419d","07cd3c225de2cfc2437999fb8dcea09f43e01f5a0d32723f20997a2abf8ad9fd"]],
  ["14f9a06c9817276fca219d691211e0cb319ae35e5b88ac69658751c057aff17e",
    ["codex-fixture-fd94737912","8943303555902fe10d8c6f59f421d7dfd1f44a9defdd2813d56a30416fd13813"]]
]);
const nextDelivery=new Map([
  ["codex-fixture-4bf4f2feea",["codex-fixture-3880ae98dd","2d50937d9fdc85b6a8bef6615bfc2d4fcfcf93944fbf7059b1cde4790831c9cc"]],
  ["codex-fixture-7bae9627f3",["codex-fixture-7129cf50b5","b7946b7092a75ac4245ae401808b819f830ee066a9aaa881fb2734a193d04401"]],
  ["codex-fixture-658867b7d9",["codex-fixture-3880ae98dd","4c1a50250749927e28573c668c68dd4fe98d220a960e4c14f97df409197f2854"]],
  ["codex-fixture-731bb92d15",["codex-fixture-e81a979a4d","d5b4b72fc1b2d405903abc23d55e5efbbbadc007a2861910ae56e5ad95cc9af7"]],
  ["codex-fixture-2c0090456d",["codex-fixture-741f99c4cd","5405f6ab02a335ddfa843cb9f69bcc8731ce323b0f1661c72af804ed9fb640a2"]],
  ["codex-fixture-dbd9752fd1",["codex-fixture-2fb77857a0","dd5b92c99bc23f7e4f97a6b19ecc517c1ca1c846d0291361b06e6e8dc7c02650"]],
  ["codex-fixture-1fdeee7bfe",["codex-fixture-7374cdced5","b0c3cead7f7348510f3f5b46345a0d544e6efe4febd46254d2facd2429857d38"]],
  ["codex-fixture-5d11ecba33",["codex-fixture-164509af1a","5a7a262c5739ac7fe63d863e8b818c5f0c37558b69ac63bc201ebcb43bb2112d"]],
  ["codex-fixture-8d7e37108b",["codex-fixture-de230b2426","cff23c1700a69ebcff1cfe3cb0435499a47901c181a51ab8c47f71cc86a4552a"]],
  ["codex-fixture-a0a33c6963",["codex-fixture-164509af1a","52816ac675339dbeaf3870ae7e151386db7dd8a32f29eb5175b4b9481a694b80"]],
  ["codex-fixture-cd99610fc7",["codex-fixture-164509af1a","9053987e560c98eb2ccd5e6df1d860b73a5eecc3f0fc4f53a2b4f4aab9e35b92"]],
  ["codex-fixture-e3cef45ad9",["codex-fixture-ad80d5cd26","58dc4ad52e0008fee7c6facf503d20112b8b1acad2664beca38f39de025b106b"]],
  ["codex-fixture-e765591425",["codex-fixture-2c0090456d","1548950401129a6756bdbefc0edfa3ace0164b9f4943fa286d00ffc25d03826a"]],
  ["codex-fixture-a8c8c176d2",["codex-fixture-b65b415f99","14f9a06c9817276fca219d691211e0cb319ae35e5b88ac69658751c057aff17e"]]
]);

const libraryHub=["codex-fixture-164509af1a","1256e112cd0c2b9093df227b978b8f32293c60e0637fb106c02fd4acb39ee0c6"];
const libraryRecognition=["codex-fixture-dffa1e419d","fcfb4244ef9f41255bc47b55244fbd7ad0beaf97cfc81e3fba1bcdcc72ac1730"];
function cancelFocusDelta(tip,from,to,paths) {
  const head="a7b554facec716487960c14dd37d316884ac572c";
  const parent=tip.call(["rev-parse",head+"^"]);
  stable(tip,from,parent,paths);
  successionDelta(tip,parent,head,paths,{path:"frontend/tests/mcpProfiles.test.ts",
    blobs:["262a96c9762628865468a51bb1eb635445219731","c2bca92eeccd260d8b05060969de65b24db9150b"]});
  stable(tip,head,to,paths);
}
function uiReadProof(doc,paths,tip,getTip,store,context,focus=false) {
  const library=doc.worker_id==="codex-fixture-6ebd4cbbed";
  const hub=doc.worker_id==="codex-fixture-cd99610fc7";
  const profiles=doc.worker_id==="codex-fixture-658867b7d9";
  requireProof(!focus || profiles,"cross_successor");
  const key=focus ? "92ca2829653d97b6f695544135fea14ee7f45c8502470508cd92dfc3e879202a" : hub ? "466617e3764cd29d589002dc179ddf33674c47a19551d8bc2e171e4cb1554fe8" : library ? "94c82795b3bf1ed64dcb626c7fc959fc5b1f7e3445c88b663380cd41cbcb1db8" : uiReplays.get(doc.worker_id);
  const bytes=store.evidence(key,".json");
  requireProof(digest(bytes)===key,"cross_successor");
  const replay=parse(bytes),fresh=replay.integration;
  requireProof(Object.keys(doc).every(k=>["checks","proof_sha256","integration"].includes(k) || equal(doc[k],replay[k])) &&
    coveredSuite(doc,replay,{}) && fresh.branch===tip.branch && tree(tip,fresh.head)===fresh.tree,"cross_successor");
  const copy=getTip(fresh.cwd);
  const common=["rev-parse","--path-format=absolute","--git-common-dir"];
  requireProof(copy.head===fresh.head && tree(copy,copy.head)===fresh.tree &&
    canonical(copy.call(common),true)===canonical(tip.call(common),true) &&
    copy.call(["--no-optional-locks","status","--porcelain=v1","--untracked-files=all"])==="","control_checkout");
  if(focus) cancelFocusDelta(tip,doc.integration.head,fresh.head,paths);
  else if(library) libraryReadDelta(tip,doc.integration.head,fresh.head,paths);
  else uiReadDelta(tip,doc.integration.head,fresh.head,paths,hub);
  verifyChecks(replay,store);
  if(profiles && !focus)
    return {replay:key,focus:uiReadProof(replay,paths,tip,getTip,store,context,true)};
  if(library) {
    // These two simultaneous changes were checked together against the same
    // library suite. Partition the complete read set, never discard a path.
    const listening=p=>p==="crates/sample-server/src/listening/project.rs" || p==="crates/sample-server/src/listening/storage.rs";
    const inspect=(part,pin)=>verifyDelivery({sha256:key},replay,store,tip,getTip,part,context,pin,true);
    const hub=inspect(paths.filter(p=>!listening(p)),libraryHub);
    const recognition=inspect(paths.filter(listening),libraryRecognition);
    requireProof(hub.successor_head===recognition.successor_head,"cross_successor");
    return {replay:key,hub,recognition};
  }
  if(nextDelivery.has(doc.worker_id)) {
    const delivery=verifyDelivery({sha256:key},replay,store,tip,getTip,paths,context,nextDelivery.get(doc.worker_id),true);
    return {replay:key,delivery};
  }
  stable(tip,fresh.head,tip.head,paths);
  return key;
}

function verifiedSuccession(entry,doc,store,tip,getTip,paths,context) {
  return verifyDelivery(entry,doc,store,tip,getTip,paths,context,successions.get(doc.worker_id),false);
}

// BACKBONE landed by cherry-pick. Neither an ancestor test on its sibling
// commit nor a fabricated manual-integration payload describes that event.
// Automatic land records a full linear mapping and the lead's decision
// immediately after cleanup. Both histories must start at the very same
// base and agree on every tree, not just on the files consumed downstream.
function matchedDelivery(tip,row,p,owned) {
  requireProof(p.source==="git_land" && p.match_complete===true && equal(p.already_landed,[]) &&
    !p.uncommitted && Array.isArray(p.matches) && p.matches.length && owned.length &&
    sha(row.base_commit) && sha(p.worker_head) && p.worker_head===workerCheckpoint(tip.call,row),
    "cross_matches");
  let left=row.base_commit,right=left;
  for(const pair of p.matches) {
    requireProof(sha(pair?.original) && sha(pair?.target) &&
      tip.call(["rev-list","--parents","-1",pair.original])===pair.original+" "+left &&
      tip.call(["rev-list","--parents","-1",pair.target])===pair.target+" "+right &&
      tree(tip,pair.original)===tree(tip,pair.target),"cross_matches");
    const diff=["--literal-pathspecs","diff","--raw","-z","--no-abbrev","--no-renames","--no-ext-diff",
      "--ignore-submodules=none",left,pair.original];
    const delta=tip.call(diff,true);
    requireProof(delta.length && delta.equals(tip.call([...diff,"--",...owned],true)),"cross_scope");
    left=pair.original;right=pair.target;
  }
  requireProof(left===p.worker_head && right===row.landed_head && right===p.head,"cross_matches");
  return left;
}

function backboneDelivery(entry,doc,next,event,tip,row,owned) {
  const base="1f470e553d950c6f5dcf74abd4e83ee0ea330464";
  const dest="fe2b8e0d9f3d10cb108bce7bead9f8ca540f3316";
  const source="a2e8a665e5997b901fa253f49fe6dabcb2c5faa7";
  const root="4eb4951364c798101a54330f87c045b8e1a5247f";
  requireProof(entry.sha256==="d623e9705c1f6e51a57b5da64338594f691370ec3b98f6c999e1f7c53acda5ab" &&
    doc.id==="APP-AMPH-FP8" && doc.worker_id==="codex-fixture-7bae9627f3" &&
    doc.integration.head===base && next.id==="APP-AMPH-BACKBONE" && next.run===4 &&
    next.worker_id==="codex-fixture-7129cf50b5" && next.worker_id===row.id &&
    next.lead_event_id===583000 && event.id===583004 && equal(parse(event.payload).already_landed,[]) &&
    next.base_commit===base && next.matched_head===dest && next.checkpoint===source &&
    workerCheckpoint(tip.call,row)===source && owned.length===7,"cross_successor");
  for(const commit of [source,dest]) {
    requireProof(tip.call(["rev-list","--parents","-1",commit])===commit+" "+base &&
      tree(tip,commit)===root,"cross_successor");
  }
  const diff=["--literal-pathspecs","diff","--raw","-z","--no-abbrev","--no-renames","--no-ext-diff",base,source];
  const delta=tip.call(diff,true);
  requireProof(delta.length && delta.equals(tip.call([...diff,"--",...owned],true)),"cross_scope");
  return source;
}

function verifyDelivery(entry,doc,store,tip,getTip,paths,context,[id,key],terminal) {
  const bytes=store.evidence(key,".json");
  requireProof(digest(bytes)===key && !!context,"cross_successor");
  const record=parse(bytes);
  if(orderedReplays.has(key)) {
    const {steps,head,parent}=orderedReplays.get(key);
    requireProof(terminal && id===steps[0] && doc.id===parent && steps.length>1 && new Set(steps).size===steps.length &&
      record.old===entry.sha256 && Array.isArray(record.successive) && record.successive.length===steps.length &&
      record.recheck.integration.head===head,"cross_successor");
    // A single final full-suite witness covers the ordered deliveries.
    // Verify each original SQL/Git/host record and its own exact delta. Carry
    // the entire consumed scope through every intermediate parent.
    const results=record.successive.map((step,index)=>verifyStep(entry,doc,store,tip,getTip,paths,context,
      steps[index],key,true,{...step,old:record.old,version:record.version,recheck:record.recheck},
      index ? record.successive[index-1].successor.matched_head : doc.integration.head,index<steps.length-1));
    return results.reduce((earlier,current)=>({...current,earlier}));
  }
  return verifyStep(entry,doc,store,tip,getTip,paths,context,id,key,terminal,record);
}

function verifyStep(entry,doc,store,tip,getTip,paths,context,id,key,terminal,review,from,intermediate=false) {
  const {recheck,successor:next,owned}=review;
  const {queue,data,io}=context;
  const task=unique(queue.tasks.filter(t=>workerId(t)===id),"cross_successor");
  const row=unique(data.workers.filter(r=>r.id===id),"cross_successor");
  const fresh=recheck.integration;
  const target=successorRoot(entry,doc,review,store);
  if(id==="codex-fixture-2c0090456d") {
    const record=unique(store.entries.filter(item=>item.id==="APP-FK-065"),"cross_successor");
    requireProof(record.worker_id===id && record.checked_head===fresh.head &&
      record.run===next.run && equal(store.document(record),next),"cross_successor");
  }
  requireProof(review.version===1 && review.old===entry.sha256 &&
    Object.keys(doc).every(k=>["checks","proof_sha256","integration"].includes(k) || equal(doc[k],recheck[k])) &&
    coveredSuite(doc,recheck,review) &&
    equal(fresh,next.integration) && fresh.branch===tip.branch && tree(tip,fresh.head)===fresh.tree &&
    task.id===next.id && id===next.worker_id && equal(task.owned_paths,owned) && (review.changes ?? [review]).every(change=>owned.includes(change.path)) &&
    same(task.cwd,target) && same(row.project_root,target) && row.landed_branch===tip.branch &&
    row.session_id===next.session_id && next.session_id===doc.session_id &&
    row.base_commit===next.base_commit && task.base_commit===row.base_commit &&
    row.run_count===next.run && task.result?.run===next.run && row.landed_head===next.matched_head &&
    !row.followup_of && !row.attention_reason && !task.attention_reason && !task.issuance_unknown &&
    ["landed","blocked"].includes(task.status) && (!task.landed_head || task.landed_head===row.landed_head),
    "cross_successor");
  crossAttempt(task,row,data.events);
  const check=host(task,row,io.cli("get_worker",{task_id:id,include:["status","result"]}));
  const {event,current,checkpoint,source}=landed(task,row,data.events,tip,owned,false);
  const lead=unique(current.filter(e=>e.id===next.lead_event_id),"cross_successor");
  requireProof(check.status===next.original.status && !check.stale && equal(check.commands,next.commands) &&
    (source==="manual_integration" ? checkpoint===next.checkpoint :
      source==="git_land" && check.status==="passed" &&
      (checkpoint ?? backboneDelivery(entry,doc,next,event,tip,row,owned))===next.checkpoint) &&
    event.id===next.land_event_id &&
    lead.actor==="lead" && lead.event_type===(check.status==="passed" ? "lead.review_ok" : "lead.note") &&
    (lead.seq<event.seq || source==="git_land" && checkpoint===next.checkpoint && lead.seq>event.seq) && parse(lead.payload).run===next.run &&
    !current.some(e=>e.actor==="lead" && e.seq>lead.seq),"cross_successor");
  const copy=getTip(fresh.cwd);
  const common=["rev-parse","--path-format=absolute","--git-common-dir"];
  requireProof((same(fresh.cwd,target) || copy.head===fresh.head) && tree(copy,fresh.head)===fresh.tree &&
    canonical(copy.call(common),true)===canonical(tip.call(common),true) &&
    copy.call(["--no-optional-locks","status","--porcelain=v1","--untracked-files=all"])==="","control_checkout");
  const parent=source==="git_land" && checkpoint ? next.base_commit : tip.call(["rev-parse",next.matched_head+"^"]);
  // A previously reviewed integration landed after the next worker began.
  // Only pinned histories qualify. Check both complete scopes at the parent.
  if(orderedReplays.has(key)) {
    stable(tip,from,parent,paths);
    stable(tip,next.base_commit,parent,scope(task));
  } else if((id==="codex-fixture-741f99c4cd" && next.run===2 &&
      entry.sha256==="65debfded87f293869d3e98e49f8267c0747470c9f64496a3bf3d2faad0da2b2" &&
      next.base_commit==="f8b11e415688cab2e0019ec852cc366bf88cf1ed" &&
      next.matched_head==="7fdd54fc754083ff8bf470065740787dcb72615c" &&
      parent==="7a5371be5ffe1877eb9f2b0f92906386b0be7da8") ||
     (id==="codex-fixture-2fb77857a0" && next.run===2 &&
      ((doc.worker_id==="codex-fixture-cd99610fc7" &&
        entry.sha256==="e0eb191a62212be15b83e2f21e101ad9090175f7f0dedf4a5a85428e89160751" &&
        doc.integration.head==="1a675819a98756bdddb702e476f4b516db2ae23f") ||
       (doc.integration.head==="7fdd54fc754083ff8bf470065740787dcb72615c" &&
        ((doc.id==="APP-FK-064" && entry.sha256==="612ec83cd43435ddf78794701158e94d2667aa89d71b443552e4722941d4bf9f") ||
         (doc.id==="APP-FK-065" && entry.sha256==="5405f6ab02a335ddfa843cb9f69bcc8731ce323b0f1661c72af804ed9fb640a2")))) &&
      next.base_commit==="d4d7269c6de74208c848e0c7f3afbb614a31c71f" &&
      next.matched_head==="73335a42fccfa28510f14e9c3b4740e240e13735" &&
      parent==="a76588942f62f75184961671abeeda9a1c44cff2") ||
     (id==="codex-fixture-7374cdced5" && doc.worker_id==="codex-fixture-a8c8c176d2" &&
    doc.integration.head==="27a0db3268c9bba33cb1a14384b1803258aaaee8" &&
    next.base_commit==="f8b11e415688cab2e0019ec852cc366bf88cf1ed" &&
    parent==="d4d7269c6de74208c848e0c7f3afbb614a31c71f")) {
    // The worker predates the reviewed read change. Verify all of
    // that newer receipt up to the merge parent, plus the worker's whole scope.
    stable(tip,doc.integration.head,parent,paths);
    stable(tip,next.base_commit,parent,scope(task));
  } else {
    stable(tip,doc.integration.head,next.base_commit,paths);
    stable(tip,next.base_commit,parent,paths);
  }
  successionDelta(tip,parent,next.matched_head,paths,review);
  if(intermediate) {
    stable(tip,next.matched_head,fresh.head,owned);
    verifyChecks(next,store);
    return {successor_event:event.id,successor_head:next.matched_head};
  }
  if(key===libraryMini) {
    // Between the reviewed lock update and the clean desktop run, a
    // production re-export moved out of cfg(test). Pin the full commit,
    // both blobs and modes; no other path may change in either scope.
    const before=tip.call(["rev-parse",fresh.head+"^"]);
    stable(tip,next.matched_head,before,[...paths,...owned]);
    successionDelta(tip,before,fresh.head,[...paths,...owned],{
      path:"crates/sample-server/src/speech.rs",
      blobs:["f62e28758feb5eee610ed37276152e465799794a","3d65490c1ad904404dfcdab9a31061e4e10f2fd6"]
    });
  } else stable(tip,next.matched_head,fresh.head,[...paths,...owned]);
  // Beyond the independently tested integration only the original scope is consumed.
  const further=terminal && afterDelivery.has(key)
    ? verifyDelivery({sha256:key},recheck,store,tip,getTip,paths,context,afterDelivery.get(key),true)
    : terminal && mixedReplays.has(key) ? mixedReplay(mixedReplays.get(key),recheck,next,paths,store,tip,context)
    : terminal ? stable(tip,fresh.head,tip.head,paths) : followon.has(doc.worker_id)
    ? followonProof(doc.worker_id,fresh.head,paths,tip,getTip,store,context)
    : uiReplays.has(doc.worker_id) ? uiReadProof(recheck,paths,tip,getTip,store,context)
    : nextDelivery.has(doc.worker_id)
      ? verifyDelivery({sha256:key},recheck,store,tip,getTip,paths,context,nextDelivery.get(doc.worker_id),true)
    : stable(tip,fresh.head,tip.head,paths);
  verifyChecks(recheck,store);
  verifyChecks(next,store);
  return {...(further && {further}),successor_sha256:key,successor_event:event.id,successor_head:fresh.head};
}

function retainedSuccessor(entry,doc,store,tip,getTip,paths,context,checked) {
  return successions.has(doc.worker_id)
    ? verifiedSuccession(entry,doc,store,tip,getTip,paths,context)
    : ["codex-fixture-6ebd4cbbed","codex-fixture-cd99610fc7","codex-fixture-1fdeee7bfe"].includes(doc.worker_id)
      ? {read_replay:uiReadProof(doc,paths,tip,getTip,store,context)}
      : stable(tip,checked,tip.head,paths);
}

function retained(task,row,event,events,check,checkpoint,project,source,getTip,store,context) {
  const {id,run_count:run,landed_head:head}=row;
  const entry=unique(store.entries.filter(e=>e.id===task.id),"control_missing");
  const doc=store.document(entry);
  fields(doc,"version queue id worker_id run session_id cwd branch base_commit checkpoint matched_head land_event_id lead_event_id original integration commands checks proof_sha256");
  fields(doc.integration,"cwd branch head tree");
  const original={status:check.status,run,stale:check.stale===true};
  requireProof(entry.worker_id===id && entry.run===run && doc.id===task.id && doc.worker_id===id &&
    doc.run===run && doc.version===1 && doc.session_id===row.session_id && same(doc.cwd,row.project_root) &&
    doc.branch===row.landed_branch && doc.base_commit===row.base_commit && doc.checkpoint===checkpoint &&
    doc.matched_head===head && doc.land_event_id===event.id && equal(doc.original,original) &&
    equal(doc.commands,check.commands) && same(doc.queue,store.file),"control_identity");
  const lead=unique(events.filter(e=>e.id===doc.lead_event_id),"control_lead");
  const payload=parse(lead.payload);
  requireProof(lead.actor==="lead" && ["lead.note","lead.review_ok"].includes(lead.event_type) &&
    lead.seq<event.seq && payload.run===run && payload.type===lead.event_type && text(payload.text?.trim()) &&
    !events.some(e=>e.seq>lead.seq && e!==event && e.actor==="lead"),"control_decision");
  const {tip,cwd,head:matched}=transferTarget(entry,project,source,row,getTip);
  const actual=doc.integration;
  const checked=entry.mode==="recheck" ? entry.checked_head : matched;
  requireProof(actual.branch===tip.branch && actual.head===checked && sha(actual.tree) &&
    actual.tree===tree(tip,checked),"control_tree");
  if (!same(actual.cwd,cwd)) {
    requireProof(entry.mode==="recheck","control_checkout");
    const copy=getTip(actual.cwd);
    const common=["rev-parse","--path-format=absolute","--git-common-dir"];
    requireProof(copy.head===checked && tree(copy,checked)===actual.tree &&
      canonical(copy.call(common),true)===canonical(tip.call(common),true) &&
      copy.call(["--no-optional-locks","status","--porcelain=v1","--untracked-files=all"])==="","control_checkout");
  }
  const paths=scope(task);
  const owned=paths.slice(0,task.owned_paths.length);
  if (entry.reviewed_insertions_sha256!==undefined) reviewedInsertions(tip,matched,checked,owned,entry,doc,store);
  else stable(tip,matched,checked,owned);
  // A past control record attests a tree, not that every source it read is
  // frozen forever. Re-prove that receipt, its tests and current ancestry.
  // A current consumer gets its own clean checkout/probe and acceptance.
  const sealed=context.sealed;
  // A closed, unrelated reservation only proves that the checkout was
  // released. Its reviewed tree and original evidence must still be exact.
  // Subsequent commits are allowed on that branch; the fresh consumer has
  // to verify its *own* current tree, probe, acceptance and merge.
  const historical=context.closedReservation || sealed && sealed.sha256===entry.sha256 && sealed.checked_head===checked &&
    sealed.tree===actual.tree && sealed.lead_event_id===lead.id && sealed.proof_sha256===doc.proof_sha256 &&
    !sealed.successor_sha256 && !sealed.further && !sealed.read_replay && !successions.has(id);
  if (historical) ancestor(tip,checked,tip.head);
  const successor=historical ? {} : retainedSuccessor(entry,doc,store,tip,getTip,paths,context,checked);
  verifyChecks(doc,store);
  return {kind:entry.mode==="recheck" ? "recheck" : "control",sha256:entry.sha256,checked_head:checked,
    proof_sha256:doc.proof_sha256,tree:actual.tree,lead_event_id:lead.id,...successor};
}

// A closed run may retain both PID numbers. Only a unique terminal run and
// its supervisor event distinguish that case from a live or ambiguous attempt.
// The original blocked writer retained only workerId/run/ok/acceptance.
// Accept the shape, not a waiver: the DB verdict, complete receipt and
// review order must agree before the usual host/Git/control proofs run.
function legacyFailure(task,row,events) {
  if (task.run!==1 || row.run_count!==1 || task.worker_id!==row.id ||
      task.admission || task.error || task.followup_of || row.followup_of ||
      !equal(Object.keys(task.result).sort(),["acceptance","ok","run","workerId"])) return false;
  const saved=parse(row.acceptance_results);
  if (!equal(Object.keys(saved).sort(),["checks","finished_at","passed","run","started_at","status"]) ||
      saved.run!==1 || saved.status!=="failed" || saved.passed!==false ||
      !text(saved.started_at) || !text(saved.finished_at) || !(Date.parse(saved.started_at)<=Date.parse(saved.finished_at)) ||
      !equal(saved,task.result.acceptance)) return false;
  const current=events.filter(e=>e.task_id===row.id && e.run_id==="run-"+row.id+"-1");
  const receipt=unique(current.filter(e=>e.event_type==="supervisor.acceptance"),"cross_receipt");
  const review=unique(current.filter(e=>e.event_type==="lead.review_ok"),"control_lead");
  const land=unique(current.filter(e=>e.event_type==="supervisor.landed"),"cross_land");
  return equal(parse(receipt.payload),{type:receipt.event_type,...saved}) &&
    receipt.id<review.id && review.id<land.id && parse(review.payload).run===1 &&
    parse(land.payload).source==="manual_integration";
}

function crossAttempt(task,row,events) {
  const {id,run_count:run,current_run:record,acceptance_event:receipt}=row;
  const runId="run-"+id+"-"+run;
  const required=["id","worker","project_root","session_id","session_policy_revision","status","phase",
    "run_count","base_commit","exit_code","attention_reason","acceptance","acceptance_results",
    "landed_at","landed_head","landed_branch","followup_of","claimed","claim_owner_pid"];
  requireProof(required.every(key=>Object.hasOwn(row,key) && row[key]!==undefined) &&
    typeof row.acceptance==="string" && typeof row.acceptance_results==="string" &&
    (row.followup_of===null || validId(row.followup_of)) &&
    [false,0].includes(row.claimed) && row.claim_owner_pid===null && row.owner_pid==null && !row.runtime,
    "cross_attempt");
  const history=events.filter(e=>e.task_id===id);
  const current=history.filter(e=>e.run_id===runId);
  const checks=current.filter(e=>e.event_type==="supervisor.acceptance");
  const land=unique(current.filter(e=>e.event_type==="supervisor.landed"),"cross_land");
  let previous;
  for (const event of history) {
    const attempt=Number(event.run_id?.slice(("run-"+id+"-").length));
    requireProof(positive(attempt) && attempt<=run && event.run_id==="run-"+id+"-"+attempt &&
      positive(event.id) && positive(event.seq) && typeof event.payload==="string" &&
      (!previous || event.id>previous.id && event.seq>previous.seq),"cross_event");
    previous=event;
    if (attempt!==run) continue;
    const payload=parse(event.payload);
    requireProof(payload.type===event.event_type && (payload.run===undefined || payload.run===run) &&
      (payload.task_id===undefined || payload.task_id===id) &&
      (payload.worker_id===undefined || payload.worker_id===id) &&
      (payload.run_id===undefined || payload.run_id===runId) &&
      event.actor===(event.event_type.startsWith("lead.") ? "lead" : "supervisor"),"cross_event");
  }
  requireProof(checks.length<=1 && (!checks.length || checks[0].seq<land.seq),"cross_receipt");
  if (checks.length) {
    const payload=parse(checks[0].payload);
    const saved=parse(row.acceptance_results);
    requireProof(payload.run===run && ["status","passed","checks","stale"].every(key=>
      payload[key]===undefined || equal(payload[key],saved[key])),"cross_receipt");
  }
  if (["pid","run_host_pid","started_at","worktree_path","current_run","acceptance_event"].some(key=>Object.hasOwn(row,key))) {
    requireProof(record?.id===runId && record.task_id===id && record.attempt===run &&
      record.base_sha===row.base_commit && record.branch==="worker/"+id &&
      text(row.worktree_path) && isAbsolute(row.worktree_path) && !same(row.worktree_path,row.project_root) &&
      record.worktree_path===row.worktree_path && (!task.worktree_path || same(task.worktree_path,row.worktree_path)) &&
      text(row.started_at) && text(record.started_at) && text(record.finished_at) &&
      record.run_status==="completed" && row.phase===null &&
      [row.pid,row.run_host_pid].every(pid=>pid===null || positive(pid)) &&
      (!row.pid || row.pid!==row.run_host_pid) && checks.length===1 &&
      ["id","seq","task_id","run_id","actor"].every(key=>receipt?.[key]===checks[0][key]),"cross_attempt");
  }
  return [required.map(key=>row[key]),history.map(({id,seq,task_id,run_id,actor,event_type,payload})=>
    [id,seq,task_id,run_id,actor,event_type,payload])];
}

function host(task,row,reply) {
  const {id,run_count:run}=row;
  const {status,result}=reply;
  const commands=parse(row.acceptance);
  const saved=parse(row.acceptance_results);
  const check={...saved,configured:true,commands};
  const reported=result?.acceptance;
  requireProof(!reply.error && reply.ok!==false && reply.task_id===id && status?.id===id && status.status==="completed" &&
    status.run_count===run && status.base_commit===row.base_commit && same(status.project_root,row.project_root) &&
    !status.attention_reason && !status.claimed && !status.owner_pid && !status.claim_owner_pid &&
    [status,result].every(source=>source && !source.claimed && source.owner_pid==null && source.claim_owner_pid==null &&
      (source.run_id===undefined || source.run_id==="run-"+id+"-"+run) &&
      ["session_id","session_policy_revision","worker","followup_of","landed_head","landed_branch","landed_at",
        "pid","run_host_pid"].every(key=>source[key]===undefined || source[key]===row[key]) &&
      (source.worktree_path===undefined || same(source.worktree_path,row.worktree_path))) &&
    result?.task_id===id && result.status==="completed" && result.exit_code===0 && !result.attention_reason &&
    (result.run_count===undefined || result.run_count===run) &&
    (result.base_commit===undefined || result.base_commit===row.base_commit) &&
    result.landed?.at===row.landed_at && result.landed.head===row.landed_head &&
    (result.landed.branch===undefined || result.landed.branch===row.landed_branch) &&
    check.run===run && Array.isArray(commands) && commands.length && commands.every(text) &&
    new Set(commands).size===commands.length && reported?.configured===true &&
    (saved.configured===undefined || saved.configured===true) &&
    (saved.commands===undefined || equal(saved.commands,commands)) &&
    ["run","status","passed","commands","checks"].every(key=>equal(check[key],reported[key])) &&
    (check.stale===undefined || typeof check.stale==="boolean") && !!check.stale===!!reported.stale &&
    !check.error && !reported.error && !check.cancelled && !check.timed_out,"cross_host");
  const recorded=task.result?.acceptance;
  requireProof((task.acceptance===undefined || equal(task.acceptance.commands,commands)) &&
    (recorded===undefined || (typeof recorded==="string" ? recorded===check.status :
      ["run","status","passed","commands","checks","stale"].every(key=>recorded[key]===undefined ||
        (key==="stale" ? recorded.stale===!!check.stale : equal(recorded[key],check[key]))))),"cross_result");
  if (check.status==="passed" && !check.stale) {
    verdict(task,row,reported);
    requireProof(!task.error && !task.result?.error && !task.result?.blocked && task.result?.ok!==false,"cross_error");
    return check;
  }
  const failed=check.status==="failed";
  const archived=failed && !check.stale && task.status==="landed" && task.phase==="landed" &&
    task.error==="needs_lead_completed_failed" && task.result?.error===task.error &&
    task.result.ok===false && task.result.blocked===true && task.result.workerId===id &&
    task.result.run===run && recorded==="failed";
  requireProof((failed || check.stale===true && ["passed","stale"].includes(check.status)) &&
    task.result?.ok!==true && !task.acceptance_waived && !task.result?.acceptance_waived &&
    check.passed===!failed && Array.isArray(check.checks) && check.checks.length>0 &&
    (failed ? check.checks.length<=commands.length : check.checks.length===commands.length) &&
    check.checks.every((item,i)=>item?.command===commands[i] && !item.cancelled &&
      (failed && i===check.checks.length-1 ?
        Number.isInteger(item.exit_code) && item.exit_code!==0 || item.timed_out || item.error || item.empty_test_run :
        item.exit_code===0 && !item.error && !item.empty_test_run && !item.timed_out && item.passed!==false)) &&
    (archived || [task.error,task.result?.error].every(value=>!value ||
      value===(failed ? "acceptance_failed" : "acceptance_stale_base"))),"cross_original");
  return check;
}

function landed(task,row,events,tip,paths,history,joint) {
  const {id,run_count:run,landed_head:head,landed_branch:branch}=row;
  const current=events.filter(e=>e.task_id===id && e.run_id==="run-"+id+"-"+run);
  const event=unique(current.filter(e=>e.event_type==="supervisor.landed"),"cross_land");
  const p=parse(event.payload);
  const late=events.filter(e=>e.task_id===id && e.seq>event.seq && e.event_type!=="lead.note");
  const reviewed=late.length===1 && current.includes(late[0]) && late[0].actor==="lead" &&
    late[0].event_type==="lead.review_ok" && parse(late[0].payload).type===late[0].event_type &&
    parse(late[0].payload).run===run && text(parse(late[0].payload).text?.trim()) &&
    !history && p.source==="git_land" && p.match_complete===true &&
    parse(row.acceptance_results).status==="passed" && !parse(row.acceptance_results).stale;
  requireProof(event.actor==="supervisor" && (task.event_id===undefined || task.event_id===event.id) &&
    current.every(e=>positive(e.id) && positive(e.seq) &&
      !events.some(other=>other!==e && (other.id===e.id || other.task_id===id && other.seq===e.seq)) &&
      (!["lead.hold","lead.escalated","lead.rework"].includes(e.event_type) || e===joint?.returned)) &&
    (!late.length || reviewed),"cross_event");
  requireProof(p.type==="supervisor.landed" && p.branch===branch && p.head===head && p.landed_at===row.landed_at &&
    same(p.target,row.project_root) && (p.run===undefined || p.run===run) &&
    (p.worker_id===undefined || p.worker_id===id) && (p.task_id===undefined || p.task_id===id) &&
    (p.already_landed===undefined || Array.isArray(p.already_landed) && p.already_landed.every(sha)) &&
    !p.acceptance_waived,"cross_payload");
  ancestor(tip,head,tip.head);
  let checkpoint;
  if (p.source==="manual_integration") {
    const m=p.manual_integration;
    requireProof(m?.run===run && m.base===row.base_commit && m.head===head && text(m.evidence?.trim()) &&
      m.acceptance===parse(row.acceptance_results).status && sha(m.worker) && p.already_landed?.at(-1)===m.worker &&
      (tip.manual || workerCheckpoint(tip.call,row)===m.worker),"cross_manual");
    // A manual batch checks the current ref (or its exact retirement receipt)
    // on every proof. Never memoize the consumer's permitted paths.
    const changed=tip.manual ? tip.manual(id,m,row) : verifyManualDelta(tip.call,m);
    requireProof(changed.every(path=>paths.some(owned=>path===owned || path.startsWith(owned+"/"))),"cross_scope");
    checkpoint=m.worker;
  } else {
    requireProof(p.manual_integration==null,"cross_source");
    if (p.source==="patch_equivalent") checkpoint=verifyPatch(tip.call,row,p,paths);
    else {
      requireProof(p.source==="git_land","cross_source");
      if(reviewed)checkpoint=matchedDelivery(tip,row,p,paths);
      if (history) {
        checkpoint=workerCheckpoint(tip.call,row);
        requireProof(sha(checkpoint) && checkpoint!==row.base_commit &&
          (!p.already_landed?.length || p.already_landed.at(-1)===checkpoint),"history_checkpoint");
        ancestor(tip,row.base_commit,checkpoint);
        ancestor(tip,checkpoint,head);
        const diff=["--literal-pathspecs","diff","--raw","-z","--no-abbrev","--no-renames","--no-ext-diff",
          "--ignore-submodules=none",row.base_commit,checkpoint];
        const delta=tip.call(diff,true);
        requireProof(delta.length && delta.equals(tip.call([...diff,"--",...paths],true)),"history_delta");
      }
    }
  }
  if (history || p.source==="patch_equivalent") {
    if (p.source!=="patch_equivalent") stable(tip,checkpoint,head,paths);
    // The pair's shared merge is the acceptance boundary. Later deliveries
    // may edit its paths; retained verdicts still check drift in retained().
    if (!joint && p.source!=="manual_integration") stable(tip,head,tip.head,paths);
  }
  return {event,current,checkpoint,source:p.source};
}

const manifests=["Cargo.toml","desktop/src-tauri/Cargo.toml"];
const locks=manifests.map(name=>name.replace("toml","lock"));
const treeCommands=["dub-core","ort"].flatMap(name=>manifests.map(path=>
  "cargo tree --locked --offline --manifest-path "+path+" -i "+name));
const pinScript="scripts/test-dub-pin.ps1";
const pinWrapper="pwsh -NoProfile -File "+pinScript;

function lockedGraph(tip,head) {
  const graphs=locks.map(path=>{
    const lock=tip.call(["show",head+":"+path]);
    const packages=lock.split(/^\[\[package\]\][ \t]*$/m).slice(1);
    return ["dub-core","ort"].map(name=>{
      const section=unique(packages.filter(block=>block.split(/\r?\n/).includes('name = "'+name+'"')),
        "decision_lock");
      const attributes=[...section.matchAll(/^(name|version|source) = "([^"\r\n]+)"$/gm)];
      const value=key=>unique(attributes.filter(match=>match[1]===key),"decision_lock")[2];
      const ver=value("version"),source=value("source");
      requireProof(value("name")===name && /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(ver),
        "decision_lock");
      return {name,ver,source};
    });
  });
  requireProof(equal(graphs[0],graphs[1]),"decision_versions");
  const [core,ort]=graphs[0];
  const git=/^git\+([^\s?#]+)\?rev=([a-f0-9]{40})#([a-f0-9]{40})$/.exec(core.source);
  requireProof(git && sha(git[2]) && git[2]===git[3] && /^(?:registry|sparse)\+\S+$/.test(ort.source),
    "decision_source");
  const pin=git[2];
  const roots=["dub-core v"+core.ver+" ("+git[1]+"?rev="+pin+"#"+pin.slice(0,8)+")","ort v"+ort.ver];
  return {packages:graphs[0],pin,roots,origins:hash([git[1],ort.source])};
}

function verifyTreeOutputs(runs,graph,rejected) {
  requireProof(Array.isArray(runs) && runs.length===treeCommands.length,"decision_tree");
  for (const [i,run] of runs.entries()) {
    requireProof(run.cmd===treeCommands[i] && run.exit===0 && typeof run.out==="string" &&
      !run.out.includes(rejected) && validDiagnostics(run.cmd,run.out),"decision_tree");
    const [root,...branches]=run.out.trimEnd().split(/\r?\n/);
    const consumer=/^(?:[├└]──|[|+]--|\x60--) [\w-]+ v\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?(?: \(.+\))?$/;
    requireProof(root===graph.roots[Math.floor(i/locks.length)] &&
      branches.some(line=>consumer.test(line)) &&
      !branches.some(line=>/^(?:dub-core|ort) v/.test(line)),"decision_tree");
  }
}

function verifyWrappedTrees(store,pin,sql,event,tip,checkpoint,commands,graph) {
  const entry=unique(store.decisions.filter(item=>item.id===pin.id),"wrapper_binding");
  const receipt=parse(store.evidence(entry.wrapper_sha256,".json"));
  fields(receipt,"version queue id consumer worker_id run cwd branch head tree land_event_id checkpoint command blob checks");
  const groups=new Set();
  for (const command of commands) {
    const match=/^cargo(?:\.exe)? test --locked --offline((?: \S+)*) -p sample-(server|engines|setup) --lib(?: -- (.+))?$/.exec(command);
    if (!match) continue;
    const [,options,group,args]=match;
    requireProof(!/[;&|<>]/.test(command) &&
      !/(?:^|\s)(?:-p\S*|--(?:package|workspace|lib|test|doc|no-run|help)?(?:=|\s|$))/.test(options) &&
      (group==="engines" ? args===undefined : text(args) && !/(?:^|\s)--(?:list|help)(?:\s|$)/.test(args)),
      "wrapper_test_group");
    groups.add(group);
  }
  const executed=checkpoint ?? workerCheckpoint(tip.call,sql);
  requireProof(commands.length===7 && groups.size===3 && commands[0]===pinWrapper && receipt.command===commands[0] &&
    receipt.version===1 && same(receipt.queue,store.file) && receipt.id===pin.id &&
    receipt.consumer===pin.consumer && receipt.worker_id===sql.id && receipt.run===sql.run_count &&
    same(receipt.cwd,sql.project_root) && receipt.branch===sql.landed_branch &&
    receipt.head===sql.landed_head && receipt.land_event_id===event.id &&
    sha(receipt.tree) && receipt.tree===tree(tip,sql.landed_head) &&
    sha(executed) && receipt.checkpoint===executed && sha(receipt.blob),"wrapper_binding");
  if (!checkpoint) {
    ancestor(tip,sql.base_commit,executed);
    ancestor(tip,executed,sql.landed_head);
  }
  const listing=revision=>tip.call(["ls-tree",revision,"--",pinScript]);
  const accepted=listing(sql.landed_head);
  requireProof(["100644","100755"].some(mode=>accepted===mode+" blob "+receipt.blob+"\t"+pinScript) &&
    listing(executed)===accepted && listing(tip.head)===accepted,"wrapper_blob");
  verifyTreeOutputs(receipt.checks,graph,pin.rejected_pin);
  for (const run of receipt.checks) fields(run,"cmd exit out");
}

function keepPin(task,consumer,approved,project,store,tip,reviewed,parents,head,session) {
  fields(task,"id status manual_check phase runner model depends_on");
  requireProof(task.manual_check===true && task.status==="deferred" && task.runner==="codex" &&
    text(task.model) && text(task.phase) && !/^u320(?:\b|_)/i.test(task.id) &&
    task.depends_on.length && consumer.depends_on.includes(task.id),"decision_registration");
  const entry=unique(store.decisions.filter(e=>e.id===task.id),"decision_missing");
  const link=unique(approved.decision_dependencies.filter(e=>e.id===task.id),"decision_unsigned");
  fields(link,"id kind sha256");
  const doc=store.document(entry);
  fields(doc,"version queue id owner consumer kind depends_on cwd session_id policy_revision base_ref source_pin rejected_pin reviewed_ancestor reviewed_cwd live_path live_blob commands decision_sha256 evidence_sha256");
  requireProof(entry.consumer===consumer.id && link.kind===entry.kind && link.sha256===entry.sha256 &&
    doc.version===1 && same(doc.queue,store.file) && doc.id===task.id && doc.owner===entry.owner &&
    doc.consumer===consumer.id && doc.kind==="keep_pin" && equal(doc.depends_on,task.depends_on) &&
    same(doc.cwd,approved.cwd) && doc.session_id===session.session_id && doc.policy_revision===session.policy_revision &&
    same(doc.reviewed_cwd,project.cwd) && reviewed.branch===project.branch &&
    !same(doc.cwd,doc.reviewed_cwd) && equal(doc.commands,treeCommands) &&
    [doc.base_ref,doc.source_pin,doc.rejected_pin,doc.reviewed_ancestor,doc.live_blob].every(sha) &&
    doc.source_pin!==doc.rejected_pin && doc.live_path==="crates/acpp-server/src/live.rs","decision_identity");
  const md=store.evidence(doc.decision_sha256,".md").toString("utf8");
  const data=parse(store.evidence(doc.evidence_sha256,".json"));
  const {source_pin:pin,rejected_pin:rejected,reviewed_ancestor:ancestorId}=doc;
  const dub=data.dub;
  requireProof(md.includes(pin) && md.includes(rejected) && text(dub.decision?.trim()) &&
    data.base===doc.base_ref && dub.source===pin && dub.candidate===rejected &&
    dub.reviewedAncestor===ancestorId && sha(dub.common) && dub.truncated===false &&
    Array.isArray(dub.diffs) && dub.diffs.some(item=>item.path===doc.live_path &&
      item.from===doc.live_blob && item.to===null) && Array.isArray(dub.originalTrees) &&
    dub.originalTrees.length===4,"decision_evidence");
  ancestor(reviewed,pin,ancestorId);
  ancestor(reviewed,ancestorId,reviewed.head);
  requireProof(reviewed.call(["merge-base",pin,rejected])===dub.common &&
    reviewed.call(["ls-tree",pin,"--",doc.live_path])==="100644 blob "+doc.live_blob+"\t"+doc.live_path &&
    reviewed.call(["ls-tree",rejected,"--",doc.live_path])==="","decision_blob");
  for (const parent of parents) {
    requireProof(same(parent.cwd,doc.cwd),"decision_parent");
    ancestor(tip,parent.landed_head,doc.base_ref);
  }
  stable(tip,doc.base_ref,head,[...locks,...manifests]);
  const graph=lockedGraph(tip,doc.base_ref);
  requireProof(graph.pin===pin,"decision_pin");
  for (const path of locks) {
    for (const item of graph.packages) {
      const recorded=unique(data.old[path].filter(row=>row.name===item.name),"decision_lock");
      requireProof(recorded.ver===item.ver && recorded.source===item.source,"decision_lock");
    }
  }
  verifyTreeOutputs(dub.originalTrees,graph,rejected);
  return {id:task.id,kind:doc.kind,consumer:consumer.id,sha256:entry.sha256,base_ref:doc.base_ref,
    source_pin:pin,rejected_pin:rejected,live_path:doc.live_path,origins:graph.origins};
}

// These are reservation edges, not execution dependencies. Only the checked
// consumer's footprint (including its context) can address one.
export function reservationParents(queue,task,plan,approved,moving=false) {
  const cwd=plan.cwd;
  const reads=new Set(task.read_paths);
  for (const input of plan.context.files) reads.add(input.path);
  if (approved?.refresh) for (const input of approved.refresh.inputs) reads.add(input.path);
  const candidate={cwd,owned_paths:plan.owned_paths,read_paths:[...reads]};
  return queue.tasks.filter(parent=>parent.id!==task.id && same(parent.cwd,cwd) &&
    // A sealed historical integration is not a running writer. Explicit
    // dependency edges are still walked, including every original check.
    !(moving && parent.status==="landed" && parent.control_landing && observedTask(parent)) &&
    // Explicit ancestors still go through graph() and require a landing.
    // Non-ancestors waiting for the cycle are reservations, not Git proof.
    !(moving && detachedReservation(parent) && !task.depends_on?.includes(parent.id) &&
      !task.integration_depends_on?.includes(parent.id)) &&
    (parent.status==="blocked" || parent.status==="landed" && retainedVerdict(parent)) &&
    !parent.manual_check && queueConflict(candidate,parent));
}

function retainedVerdict(task) {
  const check=task.result?.acceptance;
  return check?.stale || check?.status==="failed" || check==="failed" ||
    task.error==="acceptance_stale_base" || task.result?.error==="acceptance_stale_base";
}

// An inline followup in another checkout is not a free-standing predecessor.
// Both attempts, the explicit return and the shared tested merge are mandatory.
// A returned parent may have been accepted only together with a passing
// followup. This is a reservation proof, never a new execution dependency.
function linkedReceipt(prior,child,parent,row,events,root,tip,store) {
  const entry=unique(store.entries.filter(e=>e.id===prior.id),"control_missing");
  requireProof(entry.reviewed_insertions_sha256===jointControl,"history_receipt");
  const manifest=parse(store.evidence(jointControl,".json"));
  const link=manifest.link;
  const receipts=(sql,type)=>unique(events.filter(e=>e.run_id==="run-"+sql.id+"-"+sql.run_count &&
    e.task_id===sql.id && e.event_type===type),"history_event");
  const returned=receipts(parent,"lead.rework");
  const reviewed=receipts(row,"lead.review_ok");
  const first=receipts(parent,"supervisor.landed"),second=receipts(row,"supervisor.landed");
  const note=unique(events.filter(e=>e.task_id===parent.id && e.id===store.document(entry).lead_event_id),"history_note");
  const merge=parent.landed_head;
  const final=(sql,e)=>!events.some(other=>other.task_id===sql.id && other.actor==="lead" && other.id>e.id);
  requireProof(entry.sha256===manifest.control_sha256 && link.task===child.id && link.worker===row.id &&
    link.run===row.run_count && returned.id===link.return_id && reviewed.id===link.review_id &&
    second.id===link.land_id && returned.id<reviewed.id && reviewed.id<note.id && note.id<first.id &&
    first.id<second.id && final(row,reviewed) && final(parent,note) &&
    parse(returned.payload).text.includes(child.id) && parse(returned.payload).text.includes(row.base_commit) &&
    [reviewed,note].every(e=>parse(e.payload).text.includes(merge) && parse(e.payload).text.includes(link.checkpoint)) &&
    parse(first.payload).manual_integration?.worker===row.base_commit &&
    parse(second.payload).manual_integration?.worker===link.checkpoint &&
    row.landed_head===merge && tip.head===merge && equal(parse(row.acceptance),parse(parent.acceptance)),
    "history_receipt");
  const common=["rev-parse","--path-format=absolute","--git-common-dir"];
  const parents=root.call(["show","-s","--format=%P",merge]).split(" ");
  requireProof(canonical(root.call(common),true)===canonical(tip.call(common),true) &&
    parents.length===2 && sha(parents[0]) && parents[0]!==link.checkpoint && parents[1]===link.checkpoint &&
    tip.call(["show","-s","--format=%P",link.checkpoint])===row.base_commit &&
    tree(tip,merge)===tree(root,merge),"history_merge");
  stable(root,merge,root.head,child.owned_paths);
  return {returned,merge,link};
}

function jointHistory(prior,child,parent,row,events,root,tip,review) {
  const history=sql=>events.filter(e=>e.task_id===sql.id && e.run_id==="run-"+sql.id+"-"+sql.run_count);
  const a=history(parent), b=history(row);
  const returned=unique(a.filter(e=>e.event_type==="lead.rework"),"history_return");
  const final=(es,kind)=>unique(es.filter(e=>e.actor==="lead").slice(-1)
    .filter(e=>e.event_type===kind),"history_final");
  const approved=final(b,"lead.review_ok"), closed=final(a,"lead.note");
  const land=es=>unique(es.filter(e=>e.event_type==="supervisor.landed"),"history_land");
  const first=land(a), last=land(b);
  const baseline=parent.landed_head, corrected=row.landed_head;
  const receipt=e=>parse(e.payload).text;
  const joint=e=>unique([...receipt(e).matchAll(/\bJoint QA ([0-9a-f]{40})\b/g)],"history_review")[1];
  const merge=joint(closed);
  requireProof(child.followup_of===parent.id && row.followup_of===parent.id &&
    child.status==="landed" && prior.status==="landed" && !same(prior.cwd,child.cwd) &&
    baseline===row.base_commit && tip.head===corrected &&
    parse(first.payload).source==="patch_equivalent" && parse(last.payload).source==="manual_integration" &&
    returned.id<approved.id && approved.id<closed.id && closed.id<first.id && first.id<last.id &&
    parse(returned.payload).run===parent.run_count && parse(closed.payload).run===parent.run_count &&
    parse(approved.payload).run===row.run_count &&
    receipt(returned).includes("followup_of "+child.id+" at "+baseline) &&
    receipt(approved).includes(child.id+" r"+row.run_count+" "+corrected) &&
    receipt(closed).includes(prior.id+" r"+parent.run_count+" "+baseline) &&
    joint(approved)===merge && parse(parent.acceptance).every(c=>parse(row.acceptance).includes(c)),
    "history_review");
  const common=["rev-parse","--path-format=absolute","--git-common-dir"];
  const parents=root.call(["show","-s","--format=%P",merge]).split(" ");
  requireProof(canonical(root.call(common),true)===canonical(tip.call(common),true) &&
    parents.length===2 && sha(parents[0]) && parents[0]!==corrected && parents[1]===corrected &&
    tip.call(["show","-s","--format=%P",corrected])===baseline &&
    tree(tip,corrected)===tree(root,corrected),"history_merge");
  ancestor(root,merge,root.head);
  stable(root,corrected,merge,[...prior.owned_paths,...child.owned_paths]);
  const further=followon.has(row.id)
    ? followonProof(row.id,merge,child.owned_paths,root,review.getTip,review.getStore(),review)
    : stable(root,merge,root.head,child.owned_paths);
  return {returned,merge,...(further && {further})};
}

function graph(queue,task,reservations=[]) {
  const ordered=new Map(),visiting=new Set(),consumers=new Map();
  function visit(row) {
    requireProof(!visiting.has(row.id),"dependency_cycle");
    if (ordered.has(row.id)) return;
    visiting.add(row.id);
    if (row!==task && row.followup_of!==undefined) {
      requireProof(validId(row.followup_of),"history_parent");
      const prior=unique(queue.tasks.filter(t=>workerId(t)===row.followup_of),"history_parent");
      requireProof(!same(row.cwd,prior.cwd) && prior!==task && prior.followup_of===undefined,"history_parent");
      visit(prior);
    }
    const deps=row.depends_on===undefined ? [] : row.depends_on;
    requireProof(ids(deps),"invalid_dependencies");
    for (const id of deps) {
      const parent=unique(queue.tasks.filter(t=>t.id.toLowerCase()===id.toLowerCase()),"dependency_unknown");
      requireProof(parent.id===id,"dependency_unknown");
      if (!consumers.has(id)) consumers.set(id,[]);
      consumers.get(id).push(row);
      visit(parent);
    }
    visiting.delete(row.id);
    if (row!==task) ordered.set(row.id,row);
  }
  visit(task);
  for (const row of reservations) {
    requireProof(validId(row.id) && row.id!==task.id &&
      queue.tasks.filter(t=>t.id.toLowerCase()===row.id.toLowerCase()).length===1,"cross_reservation");
    visit(row);
  }
  return {ordered,consumers};
}

export function specialParent(task,row,events) {
  // A subsequent run is reconciled by WAKE before indexing this snapshot.
  if (row && (task.run ?? task.result?.run ?? task.run_count)<row.run_count) return false;
  if (task.manual_check || task.admission?.graph_sha256 || retainedVerdict(task)) return true;
  if (!row || task.status!=="landed") return false;
  if (row.followup_of && task.followup_of===undefined) return true;
  const check=parse(row.acceptance_results);
  return check?.status==="failed" || check?.stale || events.some(e=>e.task_id===row.id &&
    e.event_type==="supervisor.landed" && parse(e.payload).source==="patch_equivalent");
}

export function requiresGraph(queue,task,approved,special) {
  if (approved?.dependency_projects!==undefined || approved?.decision_dependencies!==undefined ||
      task.admission?.graph_sha256) return true;
  return [...graph(queue,task).ordered.values()].some(row=>special?.has(row.id) || specialParent(row) ||
    row.cwd!==undefined && task.cwd!==undefined && !same(row.cwd,task.cwd));
}

function bindings(doc,ordered) {
  const projects=doc.dependency_projects===undefined ? [] : doc.dependency_projects;
  const decisions=doc.decision_dependencies===undefined ? [] : doc.decision_dependencies;
  requireProof(Array.isArray(projects) && ids(projects.map(item=>item.id)) &&
    Array.isArray(decisions) && ids(decisions.map(item=>item.id)) &&
    decisions.every(item=>ordered.get(item.id)?.manual_check===true),"cross_bindings");
  for (const decision of decisions) {
    fields(decision,"id kind sha256");
    requireProof(decision.kind==="keep_pin" && hex(decision.sha256) &&
      projects.some(item=>item.id===decision.id),"decision_binding");
  }
  for (const project of projects) {
    fields(project,"id cwd session_id policy_revision branch","transfer");
    const row=ordered.get(project.id);
    requireProof(row && (row.manual_check ? !project.transfer : same(row.cwd,project.cwd)) &&
      validId(project.session_id) && Number.isSafeInteger(project.policy_revision) &&
      project.policy_revision>=0 && text(project.branch),"cross_project");
  }
  return new Map(projects.map(item=>[item.id,item]));
}

export function reviewGraph(file,task,approved,files=new Map(),queue) {
  const path=join(file+".approvals",task.id+".graph.json");
  const bytes=input(files,path,true);
  const declared=approved?.dependency_projects!==undefined || approved?.decision_dependencies!==undefined;
  if (!bytes) {
    requireProof(!declared || !queue && approved.qa_key===undefined,"cross_review");
    return approved;
  }
  const doc=parse(bytes);
  fields(doc,"version queue id depends_on","dependency_projects decision_dependencies");
  requireProof(doc.version===1 && same(doc.queue,file) && doc.id===task.id &&
    ids(doc.depends_on) && equal(doc.depends_on,task.depends_on) && (!approved ||
      ["decision_dependencies","dependency_projects"].every(key=>equal(doc[key],approved[key]))),"cross_review");
  if (queue) {
    requireProof(!queue.tasks.some(row=>row.id.toLowerCase()===task.id.toLowerCase()+".graph"),"cross_alias");
    bindings(doc,graph(queue,task).ordered);
  }
  return approved || {...doc,cwd:task.cwd};
}

function withJointHistory(queue,task,ordered) {
  const associated=new Set();
  for (const parent of [...ordered.values()]) {
    if (parent.status!=="blocked" || !workerId(parent)) continue;
    const pair=queue.tasks.filter(t=>t.followup_of===workerId(parent));
    if (!pair.length) continue;
    const child=unique(pair,"history_link");
    requireProof(!ordered.has(child.id) && child.id!==task.id && validId(child.id) &&
      queue.tasks.filter(t=>t.id.toLowerCase()===child.id.toLowerCase()).length===1 &&
      child.depends_on?.length===0 && !child.manual_check && !child.admission &&
      child.status==="done" && child.phase==="done" && child.result?.ok===true &&
      !same(child.cwd,parent.cwd),"history_link");
    associated.add(child.id);
    ordered.set(child.id,child);
  }
  return associated;
}

function observedWorkers(workers) {
  const successors=workers.filter(id=>successions.has(id)).map(id=>successions.get(id)[0]);
  const followups=workers.filter(id=>followon.has(id)).map(id=>followon.get(id)[0]);
  // Mirror every terminal verifyDelivery chain, including both library
  // partitions. Follow receipt hashes, not worker aliases; reject cycles
  // before reading SQL. This only selects rows, never certifies a delivery.
  const roots=workers.filter(id=>nextDelivery.has(id)).map(id=>nextDelivery.get(id));
  if(workers.includes("codex-fixture-6ebd4cbbed")) roots.push(libraryHub,libraryRecognition);
  const observed=new Set([...workers,...successors,...followups]);
  for (const first of roots) {
    const seen=new Set();
    for(let link=first;link;link=afterDelivery.get(link[1])) {
      requireProof(!seen.has(link[1]),"cross_successor_cycle");
      seen.add(link[1]);
      observed.add(link[0]);
      for(const worker of orderedReplays.get(link[1])?.steps??[])observed.add(worker);
      for(const worker of mixedReplays.get(link[1])?.workers??[])observed.add(worker);
    }
  }
  return [...observed];
}

function observedTask(row) {
  if (!row.control_landing) return row;
  const {landed_at,landed_head,landed_branch,event_id,control_landing,...old}=row;
  const {prior,stamp}=control_landing;
  requireProof(row.status==="landed" && row.phase==="landed" &&
    ["blocked","done"].includes(prior) && sha(landed_head) && positive(event_id),"control_state");
  old.status=old.phase=prior;
  requireProof(hash([old,landed_at,landed_head,landed_branch,event_id])===stamp,"control_state");
  return old;
}

// This verifies an integration, never a publication. Reuse the same SQL,
// Git, worker, joint and retained-check paths that guard its consumers.
const recordOnly=Symbol();
export function proveControlLanding(auth,queue,task,io) {
  requireProof(queue.tasks.includes(task) && task.status==="blocked" && task.phase==="blocked" &&
    task.worker_id && !task.control_landing && !task.manual_check,"control_state");
  const tip=projectTip(task.cwd,io);
  const proof=prove(auth.file,queue,task,null,null,tip.head,io,auth,new Map(),undefined,recordOnly);
  const marked=proof.parents.map(p=>{
    const sql=unique(proof.data.workers.filter(w=>w.id===p.worker_id),"control_worker");
    const old=unique(queue.tasks.filter(t=>t.id===p.id),"control_task");
    requireProof((old===task ? p.decision && p.source==="manual_integration" :
      old.followup_of===task.worker_id && sql.followup_of===task.worker_id && old.status==="done" &&
      p.landed_head===proof.parents[0].landed_head) && old.phase===old.status &&
      old.worker_id===p.worker_id && old.run===p.run &&
      !["landed_head","landed_branch","landed_at","event_id","control_landing"].some(k=>Object.hasOwn(old,k)),
      "control_state");
    const stamp=hash([old,sql.landed_at,p.landed_head,p.branch,p.event_id]);
    return {...old,status:"landed",phase:"landed",landed_at:sql.landed_at,landed_head:p.landed_head,
      landed_branch:p.branch,event_id:p.event_id,control_landing:{prior:old.status,stamp,
        decision:proof.parents[0].decision,worker_id:task.worker_id}};
  });
  return {marked,confirm(){
    for(const target of proof.targets) {
      const now=projectTip(target.cwd,io);
      requireProof(now.head===target.head && now.branch===target.branch,"cross_moved");
    }
    for(const next of marked)requireProof(equal(observedTask(next),observedTask(queue.tasks.find(t=>t.id===next.id))),"control_state");
    proof.confirm();
  }};
}

// Per reader lifetime, no persistence or inherited approval. Only immutable
// commit triples are shared. Each graph reopens Git, checks live heads, refs,
// configuration, objects, evidence and SQL, including at the create boundary.
const crossDeltas=new WeakMap();
// The three publication passes wrap Git and SQL independently. Keep only
// their content-addressed deltas together, never a proof or live reply.
const publicationReader=Symbol("publicationReader");
export function publicationReads(io) {
  return {...io,[publicationReader]:{}};
}
function prove(file,queue,task,plan,approved,head,io,auth,files=new Map(),journalReplies,mode) {
  const recording=mode===recordOnly;
  const visible=queue.tasks;
  // Retain the original host verdict and graph identity across owner writes.
  // Unsealing this view never replaces verification against current evidence.
  const original=new Map(visible.filter(t=>t.control_landing).map(t=>[t.id,t]));
  if(original.size)queue={...queue,tasks:visible.map(observedTask)};
  if(recording){
    const binding=unique(auth.bindings.filter(b=>same(b.cwd,task.cwd) &&
      (!b.task_ids || b.task_ids.includes(task.id))),"control_binding");
    plan={cwd:task.cwd,session:{id:binding.session_id,policy_revision:binding.policy_revision}};
  } else requireProof(same(plan.cwd,approved.cwd) && equal(approved.depends_on,task.depends_on),"cross_registration");
  requireProof(canonical(file)===file && validId(task.id) && !task.manual_check,"cross_registration");
  const moving=!recording && !!io.automation?.root(task) && !task.admission_history;
  const reservations=recording ? [] : reservationParents({tasks:visible},task,plan,approved,moving).map(observedTask);
  const {ordered,consumers}=recording ? {ordered:new Map([[task.id,task]])} : graph(queue,task,reservations);
  if(!recording)reviewGraph(file,task,approved,files);
  requireProof(!queue.tasks.some(row=>row.id.toLowerCase()===task.id.toLowerCase()+".graph"),"cross_alias");
  const projects=recording ? new Map() : bindings(approved,ordered);
  const registered=auth?.bindings.find(pair=>same(pair.cwd,plan.cwd));
  const session={session_id:plan.session?.id,policy_revision:plan.session?.policy_revision ?? registered?.policy_revision};
  requireProof(validId(session.session_id) && (!registered || registered.session_id===session.session_id &&
    registered.policy_revision===session.policy_revision),"cross_session");
  const associated=withJointHistory(queue,task,ordered);
  const tasks=[...ordered.values()];
  const workers=tasks.filter(row=>!row.manual_check).map(workerId);
  requireProof(ids(workers) && workers.every(id=>queue.tasks.filter(t=>[t.worker_id,t.result?.workerId]
    .some(value=>typeof value==="string" && value.toLowerCase()===id.toLowerCase())).length===1),"cross_alias");
  const sessions=[...new Set([session.session_id,...[...projects.values()].map(item=>item.session_id)])];
  const observed=observedWorkers(workers);
  const read=()=>structuredClone((io.snapshot ?? snapshot)(observed,sessions,[]));
  const data=read();
  const current=unique(data.sessions.filter(s=>s.id===session.session_id),"cross_session");
  if (session.policy_revision===undefined) session.policy_revision=current.policy_revision;
  for (const pair of [session,...projects.values()]) {
    const row=unique(data.sessions.filter(s=>s.id===pair.session_id),"cross_session");
    requireProof(row.approval_state==="approved" && row.policy_revision===pair.policy_revision &&
      Number.isSafeInteger(row.policy_revision) && row.policy_revision>=0,"cross_policy");
  }
  const tips=new Map(),proofs=new Map(),documents=new Map([[task.id,approved]]);
  const reader=io[publicationReader] ?? io;
  let deltas=crossDeltas.get(reader);
  if(!deltas || deltas.size>visible.length)crossDeltas.set(reader,deltas=new Map());
  const getTip=cwd=>{
    const path=canonical(cwd,true);
    if (!tips.has(path)) tips.set(path,!recording && present(join(path,".git"))
      ? landingBatch(path,io,deltas,observed,data.workers) : projectTip(path,io));
    return tips.get(path);
  };
  const root=getTip(plan.cwd);
  requireProof(root.head===head,"cross_base");
  let store;
  const getStore=()=>store ??= {...control(file,files),file};
  const rows=new Map();
  for (const parent of tasks) {
    if (parent.manual_check) continue;
    const {id}=parent;
    const sql=unique(data.workers.filter(row=>row.id===workerId(parent)),"cross_worker");
    const linked=associated.has(id);
    const project=linked ? {cwd:parent.cwd,branch:sql.landed_branch,...session} :
      projects.get(id) ?? {cwd:plan.cwd,branch:root.branch,...session};
    const run=sql.run_count;
    const result=parent.result;
    const blocked=parent.status==="blocked" && parent.phase==="blocked" &&
      result?.workerId===sql.id && result.run===run && result.ok===false && (legacyFailure(parent,sql,data.events) || result.blocked===true &&
      (result.error==="acceptance_failed" && result.acceptance?.status==="failed" ||
        result.error==="acceptance_stale_base" && result.acceptance?.stale===true));
    requireProof((parent.status==="landed" || blocked || linked) && ["codex","qwen","devin"].includes(parent.runner??"codex") &&
      !excluded({...parent,status:undefined,result:undefined,history:undefined,admission:undefined,admission_history:undefined}) &&
      !parent.attention_reason && !parent.result?.attention_reason && !parent.issuance_unknown &&
      !parent.result?.issuance_unknown && (parent.followup_of===undefined ||
        (linked || projects.has(id)) && validId(parent.followup_of) && parent.followup_of===sql.followup_of) &&
      !parent.execution_checkpoint &&
      !parent.integration_depends_on?.length && !/^u320(?:\b|_)/i.test(id) &&
      (parent.result?.workerId===undefined || parent.result.workerId===sql.id) &&
      same(parent.cwd,project.cwd) && same(sql.project_root,project.cwd) &&
      sql.worker===(parent.runner??"codex") && sql.status==="completed" && sql.exit_code===0 && !sql.attention_reason &&
      [false,0].includes(sql.claimed) && sql.claim_owner_pid==null && sql.owner_pid==null &&
      !/hold|rework|pending|queued|starting|running|coding|retry|acceptance/i.test(sql.phase) &&
      positive(run) && (parent.run===run || parent.result?.run===run) &&
      [parent.run,parent.result?.run,parent.run_count].every(n=>n===undefined || n===run) &&
      sha(sql.base_commit) && parent.base_commit===sql.base_commit && sha(sql.landed_head) &&
      (parent.landed_head===sql.landed_head || (blocked || linked) && parent.landed_head===undefined) &&
      text(sql.landed_at) && sql.landed_branch===project.branch &&
      (parent.landed_branch===undefined || parent.landed_branch===sql.landed_branch) &&
      (parent.landed_at===undefined || parent.landed_at===sql.landed_at) &&
      [sql.session_id,parent.session_id,parent.session?.id].every(v=>v===undefined || v===project.session_id) &&
      sql.session_id===project.session_id && sql.session_policy_revision===project.policy_revision &&
      [parent.policy_revision,parent.session_policy_revision,parent.session?.policy_revision]
        .every(v=>v===undefined || v===project.policy_revision),"cross_identity");
    const bytes=input(files,join(file+".approvals",id+".json"),!parent.admission);
    if (bytes) {
      const doc=parse(bytes);
      requireProof(doc.approved===true && doc.id===id && same(doc.queue,file) && same(doc.cwd,parent.cwd) &&
        (!parent.admission || parent.admission.approval_sha256===digest(bytes)) &&
        (!parent.brief || same(parent.brief,doc.brief)) && equal(doc.owned_paths,parent.owned_paths) &&
        equal(doc.depends_on,parent.depends_on) && equal(doc.acceptance.commands,parse(sql.acceptance)),
        "cross_parent_approval");
      documents.set(id,doc);
    }
    rows.set(id,{sql,project,attempt:crossAttempt(parent,sql,data.events)});
  }
  const history=new Set(),joints=new Map();
  for (const [id,{sql}] of rows) {
    if (sql.followup_of==null) continue;
    const prior=unique(tasks.filter(t=>workerId(t)===sql.followup_of),"history_parent");
    const child=ordered.get(id);
    const parent=rows.get(prior.id).sql;
    const split=child.followup_of!==undefined;
    requireProof(prior.followup_of===undefined &&
      (split ? same(prior.cwd,plan.cwd) && !same(child.cwd,prior.cwd) &&
        !rows.get(id).project.transfer && !rows.get(prior.id).project.transfer &&
        queue.tasks.filter(t=>t.followup_of===parent.id).length===1 :
        child.depends_on.includes(prior.id) && same(child.cwd,prior.cwd)) &&
      parent.session_id===sql.session_id && parent.session_policy_revision===sql.session_policy_revision &&
      parent.followup_of==null && tasks.filter(t=>rows.get(t.id)?.sql.followup_of===parent.id).length===1,
      "history_link");
    if (split) {
      const joint=associated.has(id)
        ? linkedReceipt(prior,child,parent,sql,data.events,root,getTip(child.cwd),getStore())
        : jointHistory(prior,child,parent,sql,data.events,root,getTip(child.cwd),{queue,data,io,getTip,getStore});
      joints.set(id,joint);
      joints.set(prior.id,joint);
    }
    history.add(id);
    history.add(prior.id);
  }
  // Overlap only public get_worker reads for strictly identified terminal
  // parents. No replies survive this proof except the existing journal memo.
  const requests=new Map();
  let lane=0;
  for(const {sql,attempt} of rows.values()){
    const key=journalReplies && hash([sql,attempt,data.events.filter(e=>e.task_id===sql.id),data.sessions]);
    const found=journalReplies?.get(key);
    requests.set(sql.id,{key,found,read:found?null:io.terminalRead?.(sql.id,lane++)});
  }
  for (const parent of tasks) {
    const {id}=parent;
    if (parent.manual_check) {
      const consumer=unique(consumers.get(id),"decision_consumer");
      const doc=documents.get(consumer.id);
      const project=projects.get(id);
      requireProof(project && doc && doc.decision_dependencies && same(doc.cwd,plan.cwd) &&
        queue.tasks.filter(t=>Array.isArray(t.depends_on) && t.depends_on.includes(id)).length===1 &&
        doc.dependency_projects.some(item=>equal(item,project)),"decision_project");
      const proof=keepPin(parent,consumer,doc,project,getStore(),root,getTip(project.cwd),
        parent.depends_on.map(dep=>proofs.get(dep)),consumer===task ? head : consumer.base_commit,session);
      proofs.set(id,proof);
      continue;
    }
    const {sql,project,attempt}=rows.get(id);
    const tip=getTip(project.cwd);
    requireProof(tip.branch===project.branch,"cross_branch");
    // Only share a validated terminal reply in this journal scan. The live
    // SQL/run/event identity and host checks still apply for each consumer.
    const {key,found,read:replyFor}=requests.get(sql.id);
    const reply=found ?? replyFor?.() ?? io.cli("get_worker",{task_id:sql.id,include:["status","result"]});
    const check=host(parent,sql,reply);
    if (!found) journalReplies?.set(key,reply);
    const paths=scope(parent);
    const {event,current,checkpoint,source}=landed(parent,sql,data.events,tip,
      paths.slice(0,parent.owned_paths.length),history.has(id),joints.get(id));
    let decision;
    if (check.status!=="passed" || check.stale || project.transfer) {
      requireProof(source==="manual_integration","cross_manual_required");
      const sealed=moving && !project.transfer && same(project.cwd,plan.cwd) &&
        original.get(id)?.control_landing?.decision;
      const closedReservation=moving && io.automation.mode==="auto" && !auth.independentFlow &&
        io.automation.root(task).branch===root.branch && parent.status==="landed" &&
        same(project.cwd,plan.cwd) && !project.transfer && !projects.has(id) &&
        !sql.followup_of && !history.has(id) && !joints.has(id) &&
        reservations.includes(parent) && !consumers.has(id) && !task.integration_depends_on?.includes(id) &&
        plan.workspace?.kind==="git_worktree" && plan.sandbox?.mode==="workspace-write" &&
        plan.sandbox?.network_access===false && !task.execution_checkpoint && !task.followup_of;
      decision=retained(parent,sql,event,current,check,checkpoint,project,tip,getTip,getStore(),
        {queue,data,io,sealed,closedReservation});
    }
    const published=original.get(id);
    if(published)requireProof(published.landed_head===sql.landed_head && published.landed_branch===sql.landed_branch &&
      published.landed_at===sql.landed_at && published.event_id===event.id,"control_state");
    const pair=joints.get(id)?.link;
    requireProof(parent.status!=="blocked" || decision && (!history.has(id) ||
      pair && pair.worker!==sql.id && check.status==="failed" && source==="manual_integration"),"cross_blocked");
    if (decision && !recording) {
      requireProof(!parent.lane || parent.lane!==task.lane,"cross_lane");
      requireProof(!parent.resources?.some(name=>task.resources?.includes(name)),"cross_resource");
    }
    if (reservations.includes(parent)) requireProof(decision,"cross_reservation");
    if (sql.followup_of) {
      const prior=unique([...proofs.values()].filter(p=>p.worker_id===sql.followup_of),"history_parent");
      requireProof(prior.checkpoint===sql.base_commit && prior.event_id<event.id &&
        prior.run && (pair ? !!prior.decision : !prior.decision) && !decision,"history_order");
      ancestor(tip,prior.checkpoint,checkpoint);
      ancestor(tip,prior.landed_head,sql.landed_head);
      if (pair) {
        requireProof(pair.worker===sql.id && pair.checkpoint===checkpoint &&
          prior.source===source && source==="manual_integration" &&
          prior.landed_head===sql.landed_head,"history_checkpoint");
      } else if (joints.has(id)) {
        requireProof(checkpoint===sql.landed_head && prior.checkpoint===prior.landed_head,"history_checkpoint");
      } else if (source==="manual_integration" || prior.source==="manual_integration") {
        const parents=tip.call(["show","-s","--format=%P",sql.landed_head]).split(" ");
        requireProof(source===prior.source && prior.landed_head===sql.landed_head &&
          parents.length===2 && parents.every(sha) && parents[0]!==parents[1],"history_merge");
        ancestor(tip,checkpoint,parents[1]);
      }
    }
    if (parent.admission) verifyParentReceipt(file,queue,parent,sql,check.commands,
      {authorize:auth,admissionGit:io.git ?? git,events:data.events,
        readAdmissionWorker:args=>io.cli("get_worker",args)},decision && parent.status==="blocked" ? event : undefined);
    const approval=documents.get(id);
    for (const dep of parent.depends_on ?? []) {
      const pin=proofs.get(dep);
      if (pin?.kind!=="keep_pin") continue;
      requireProof(pin.consumer===id && approval && same(approval.cwd,plan.cwd),"decision_consumer");
      ancestor(tip,sql.base_commit,sql.landed_head);
      stable(tip,sql.landed_head,tip.head,[...locks,...manifests]);
      const commands=check.commands;
      const filtered=commands.filter(command=>treeCommands.includes(command));
      const wrapped=commands.includes(pinWrapper);
      const pair=commands.filter(command=>{
        const prefix=/^(cargo(?:\.exe)?\s+test\b.*?)\s+--test\s+ort_pair\s+--\s+/.exec(command)?.[1];
        return prefix && !/[;&|<>]/.test(command) && !/\s--(?:lib|test)?(?:\s|=|$)/.test(prefix);
      });
      requireProof((wrapped ? filtered.length===0 : equal(filtered,treeCommands)) &&
        commands.includes("git diff --check") &&
        pair.some(command=>/\s--test\s+ort_pair\s+--\s+--exact\s+oracle$/.test(command)) &&
        pair.some(command=>/\s--test\s+ort_pair\s+--\s+--skip\s+ruaccent_first\s+--skip\s+wespeaker_first$/.test(command)),
        "decision_replacement_checks");
      const reviewed=getTip(projects.get(dep).cwd);
      const replacement=lockedGraph(tip,sql.landed_head);
      const commit=replacement.pin;
      requireProof(commit!==pin.rejected_pin && replacement.origins===pin.origins &&
        reviewed.call(["ls-tree",commit,"--",pin.live_path]).startsWith("100644 blob "),"decision_replacement");
      ancestor(reviewed,pin.source_pin,commit);
      ancestor(reviewed,commit,reviewed.head);
      if (wrapped) verifyWrappedTrees(getStore(),pin,sql,event,tip,checkpoint,commands,replacement);
    }
    proofs.set(id,{id,worker_id:sql.id,run:sql.run_count,cwd:project.cwd,branch:tip.branch,
      session_id:sql.session_id,policy_revision:sql.session_policy_revision,base_commit:sql.base_commit,
      ...(checkpoint ? {checkpoint} : {}),source,landed_head:sql.landed_head,event_id:event.id,
      ...(decision ? {decision} : {}),...(joints.get(id)?.further && {further:joints.get(id).further}),
      identity:hash([parent,attempt,reply.result.acceptance,approval])});
  }
  if (plan.depends_on!==undefined) requireProof(equal(plan.depends_on,task.depends_on.map(id=>{
    const proof=proofs.get(id);
    requireProof(proof.worker_id && !proof.decision && same(proof.cwd,plan.cwd),"brief_dependencies_mismatch");
    return proof.worker_id;
  })),"brief_dependencies_mismatch");
  const targets=[];
  for (const [cwd,tip] of tips) {
    if(tip.finish)tip.finish();
    else {
      const now=projectTip(cwd,io);
      requireProof(now.head===tip.head && now.branch===tip.branch,"cross_moved");
    }
    targets.push({cwd,head:tip.head,branch:tip.branch});
  }
  function confirm() {
    requireProof(equal(read(),data),"cross_changed");
    store?.confirmIndex();
    for (const [path,sha256] of files) input(files,path,sha256===null);
  }
  function changedInput() {
    try { store?.confirmIndex(); } catch {return true;}
    for (const [path,sha256] of files)
      if (sha256!==null && digest(readFileSync(canonical(path)))!==sha256) return true;
    return false;
  }
  confirm();
  const parents=[...proofs.values()];
  if(recording)return {parents,targets,data,confirm};
  const key=hash([task.id,task.depends_on,approved.dependency_projects,approved.decision_dependencies,
    reservations.map(row=>row.id),plan.owned_paths,plan.context.files,
    session,targets,parents,store?.selected(),[...files]]);
  const frozen=structuredClone(tasks.map(t=>original.get(t.id)??t));
  const subject=hash([task.id,task.depends_on,plan,approved,reservations.map(t=>t.id)]);
  // Only the owner's preflight *inspection* may reuse this projection. The
  // probe/create boundaries rebuild the proof from scratch. A transient
  // change poisons the projection, never refreshes it behind the caller.
  function inspect(candidate,brief,decision,currentQueue){
    const edges=reservationParents(currentQueue,candidate,brief,decision,moving);
    requireProof(subject===hash([candidate.id,candidate.depends_on,brief,decision,edges.map(t=>t.id)]),"cross_changed");
    const visible=new Map(currentQueue.tasks.map(row=>[row.id,row]));
    const observed={...currentQueue,tasks:currentQueue.tasks.map(observedTask)};
    const current=graph(observed,candidate,edges.map(observedTask));
    withJointHistory(observed,candidate,current.ordered);
    requireProof(equal(frozen,[...current.ordered.keys()].map(id=>visible.get(id))),"cross_changed");
    for(const target of targets){
      const tip=projectTip(target.cwd,io);
      requireProof(target.head===tip.head && target.branch===tip.branch,"cross_moved");
    }
    confirm();
  }
  return {key,parents,targets,data,tasks:frozen,confirm,changedInput,inspect};
}

export function proveGraph(...args) {
  try { return prove(...args); }
  catch (error) {
    const reason=admissionError(error);
    requireProof(false,/^(cross_|control_|decision_|history_|patch_|transfer_|proof_|brief_dependencies_mismatch)/.test(reason)
      ? reason : "dependency_unverified");
  }
}
