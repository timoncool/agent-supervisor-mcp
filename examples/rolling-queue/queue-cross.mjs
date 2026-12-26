import { readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { admissionError, excluded, requireProof, validId, verifyParentReceipt } from "./deferred-admission.mjs";
import { queueConflict } from "../../src/app/studio-wave.js";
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
    fields(entry,"id worker_id run sha256","mode checked_head transfer");
    requireProof(positive(entry.run) && hex(entry.sha256) &&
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

function testSummary(command,log,passed,markers) {
  let cases=[];
  let total;
// eslint-disable-next-line no-control-regex -- Match the precise ASCII control bytes in Git output.
  log=log.replace(/\x1b\[[0-9;]*m/g,"");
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
      testSummary(command,log,tests_passed,markers);
    } else requireProof(tests_passed===null && tests_failed===null,"proof_counts");
    if (compiled) buildEvidence(command,check.build,store,integration,markers);
    else requireProof(check.build===undefined,"unexpected_build");
    if (kind==="build") requireProof(markers.length &&
      /(?:Configuring done|Build files have been written|Built target| -> |Build succeeded|Finished [^\n]*profile|\[\d+\/\d+\])/i.test(log),
      "proof_build");
  }
}

function retained(task,row,event,events,check,checkpoint,project,source,getTip,store) {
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
  stable(tip,matched,checked,paths.slice(0,task.owned_paths.length));
  stable(tip,checked,tip.head,paths);
  verifyChecks(doc,store);
  return {kind:entry.mode==="recheck" ? "recheck" : "control",sha256:entry.sha256,checked_head:checked,
    proof_sha256:doc.proof_sha256,tree:actual.tree,lead_event_id:lead.id};
}

// A closed run may retain both PID numbers. Only a unique terminal run and
// its supervisor event distinguish that case from a live or ambiguous attempt.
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

function landed(task,row,events,tip,paths,history) {
  const {id,run_count:run,landed_head:head,landed_branch:branch}=row;
  const current=events.filter(e=>e.task_id===id && e.run_id==="run-"+id+"-"+run);
  const event=unique(current.filter(e=>e.event_type==="supervisor.landed"),"cross_land");
  requireProof(event.actor==="supervisor" && (task.event_id===undefined || task.event_id===event.id) &&
    current.every(e=>positive(e.id) && positive(e.seq) &&
      !events.some(other=>other!==e && (other.id===e.id || other.task_id===id && other.seq===e.seq)) &&
      !["lead.hold","lead.escalated","lead.rework"].includes(e.event_type)) &&
    !events.some(e=>e.task_id===id && e.seq>event.seq && e.event_type!=="lead.note"),"cross_event");
  const p=parse(event.payload);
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
    if (p.source!=="manual_integration") stable(tip,head,tip.head,paths);
  }
  return {event,current,checkpoint,source:p.source};
}

const manifests=["Cargo.toml","desktop/src-tauri/Cargo.toml"];
const locks=manifests.map(name=>name.replace("toml","lock"));
const treeCommands=["vendor-core","ort"].flatMap(name=>manifests.map(path=>
  "cargo tree --locked --offline --manifest-path "+path+" -i "+name));
const pinScript="scripts/test-vendor-pin.ps1";
const pinWrapper="pwsh -NoProfile -File "+pinScript;

function lockedGraph(tip,head) {
  const graphs=locks.map(path=>{
    const lock=tip.call(["show",head+":"+path]);
    const packages=lock.split(/^\[\[package\]\][ \t]*$/m).slice(1);
    return ["vendor-core","ort"].map(name=>{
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
  const roots=["vendor-core v"+core.ver+" ("+git[1]+"?rev="+pin+"#"+pin.slice(0,8)+")","ort v"+ort.ver];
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
      !branches.some(line=>/^(?:vendor-core|ort) v/.test(line)),"decision_tree");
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
    text(task.model) && text(task.phase) && !/^no-code(?:\b|_)/i.test(task.id) &&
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
  const vendor=data.vendor;
  requireProof(md.includes(pin) && md.includes(rejected) && text(vendor.decision?.trim()) &&
    data.base===doc.base_ref && vendor.source===pin && vendor.candidate===rejected &&
    vendor.reviewedAncestor===ancestorId && sha(vendor.common) && vendor.truncated===false &&
    Array.isArray(vendor.diffs) && vendor.diffs.some(item=>item.path===doc.live_path &&
      item.from===doc.live_blob && item.to===null) && Array.isArray(vendor.originalTrees) &&
    vendor.originalTrees.length===4,"decision_evidence");
  ancestor(reviewed,pin,ancestorId);
  ancestor(reviewed,ancestorId,reviewed.head);
  requireProof(reviewed.call(["merge-base",pin,rejected])===vendor.common &&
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
  verifyTreeOutputs(vendor.originalTrees,graph,rejected);
  return {id:task.id,kind:doc.kind,consumer:consumer.id,sha256:entry.sha256,base_ref:doc.base_ref,
    source_pin:pin,rejected_pin:rejected,live_path:doc.live_path,origins:graph.origins};
}

// These are reservation edges, not execution dependencies. Only the checked
// consumer's footprint (including its context) can address one.
export function reservationParents(queue,task,plan,approved) {
  const cwd=plan.cwd;
  const reads=new Set(task.read_paths);
  for (const input of plan.context.files) reads.add(input.path);
  if (approved?.refresh) for (const input of approved.refresh.inputs) reads.add(input.path);
  const candidate={cwd,owned_paths:plan.owned_paths,read_paths:[...reads]};
  return queue.tasks.filter(parent=>parent.id!==task.id && same(parent.cwd,cwd) &&
    (parent.status==="blocked" || parent.status==="landed" && retainedVerdict(parent)) &&
    !parent.manual_check && queueConflict(candidate,parent));
}

function retainedVerdict(task) {
  const check=task.result?.acceptance;
  return check?.stale || check?.status==="failed" || check==="failed" ||
    task.error==="acceptance_stale_base" || task.result?.error==="acceptance_stale_base";
}

function graph(queue,task,reservations=[]) {
  const ordered=new Map(),visiting=new Set(),consumers=new Map();
  function visit(row) {
    requireProof(!visiting.has(row.id),"dependency_cycle");
    if (ordered.has(row.id)) return;
    visiting.add(row.id);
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
function prove(file,queue,task,plan,approved,head,io,auth,files=new Map()) {
  requireProof(canonical(file)===file && same(plan.cwd,approved.cwd) && validId(task.id) &&
    equal(approved.depends_on,task.depends_on) && !task.manual_check,"cross_registration");
  const reservations=reservationParents(queue,task,plan,approved);
  const {ordered,consumers}=graph(queue,task,reservations);
  reviewGraph(file,task,approved,files);
  requireProof(!queue.tasks.some(row=>row.id.toLowerCase()===task.id.toLowerCase()+".graph"),"cross_alias");
  const projects=bindings(approved,ordered);
  const registered=auth?.bindings.find(pair=>same(pair.cwd,plan.cwd));
  const session={session_id:plan.session?.id,policy_revision:plan.session?.policy_revision ?? registered?.policy_revision};
  requireProof(validId(session.session_id) && (!registered || registered.session_id===session.session_id &&
    registered.policy_revision===session.policy_revision),"cross_session");
  const tasks=[...ordered.values()];
  const workers=tasks.filter(row=>!row.manual_check).map(workerId);
  requireProof(ids(workers) && workers.every(id=>queue.tasks.filter(t=>[t.worker_id,t.result?.workerId]
    .some(value=>typeof value==="string" && value.toLowerCase()===id.toLowerCase())).length===1),"cross_alias");
  const sessions=[...new Set([session.session_id,...[...projects.values()].map(item=>item.session_id)])];
  const read=()=>structuredClone((io.snapshot ?? snapshot)(workers,sessions,[]));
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
  if(!deltas || deltas.size>queue.tasks.length)crossDeltas.set(reader,deltas=new Map());
  const getTip=cwd=>{
    const path=canonical(cwd,true);
    if (!tips.has(path)) tips.set(path,present(join(path,".git"))
      ? landingBatch(path,io,deltas,workers,data.workers) : projectTip(path,io));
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
    const project=projects.get(id) ?? {cwd:plan.cwd,branch:root.branch,...session};
    const run=sql.run_count;
    const result=parent.result;
    const blocked=parent.status==="blocked" && parent.phase==="blocked" &&
      result?.workerId===sql.id && result.run===run && result.ok===false && result.blocked===true &&
      (result.error==="acceptance_failed" && result.acceptance?.status==="failed" ||
        result.error==="acceptance_stale_base" && result.acceptance?.stale===true);
    requireProof((parent.status==="landed" || blocked) && (parent.runner===undefined || parent.runner==="codex") &&
      !excluded({...parent,status:undefined,result:undefined,history:undefined,admission:undefined,admission_history:undefined}) &&
      !parent.attention_reason && !parent.result?.attention_reason && !parent.issuance_unknown &&
      !parent.result?.issuance_unknown && !parent.followup_of && !parent.execution_checkpoint &&
      !parent.integration_depends_on?.length && !/^no-code(?:\b|_)/i.test(id) &&
      (parent.result?.workerId===undefined || parent.result.workerId===sql.id) &&
      same(parent.cwd,project.cwd) && same(sql.project_root,project.cwd) &&
      sql.worker==="codex" && sql.status==="completed" && sql.exit_code===0 && !sql.attention_reason &&
      [false,0].includes(sql.claimed) && sql.claim_owner_pid==null && sql.owner_pid==null &&
      !/hold|rework|pending|queued|starting|running|coding|retry|acceptance/i.test(sql.phase) &&
      positive(run) && (parent.run===run || parent.result?.run===run) &&
      [parent.run,parent.result?.run,parent.run_count].every(n=>n===undefined || n===run) &&
      sha(sql.base_commit) && parent.base_commit===sql.base_commit && sha(sql.landed_head) &&
      (parent.landed_head===sql.landed_head || blocked && parent.landed_head===undefined) &&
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
  const history=new Set();
  for (const [id,{sql}] of rows) {
    if (sql.followup_of==null) continue;
    const prior=unique(tasks.filter(t=>workerId(t)===sql.followup_of),"history_parent");
    const child=ordered.get(id);
    const parent=rows.get(prior.id).sql;
    requireProof(child.followup_of===undefined && prior.followup_of===undefined &&
      child.depends_on.includes(prior.id) && same(child.cwd,prior.cwd) &&
      parent.session_id===sql.session_id && parent.session_policy_revision===sql.session_policy_revision &&
      parent.followup_of==null && tasks.filter(t=>rows.get(t.id)?.sql.followup_of===parent.id).length===1,
      "history_link");
    history.add(id);
    history.add(prior.id);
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
    const reply=io.cli("get_worker",{task_id:sql.id,include:["status","result"]});
    const check=host(parent,sql,reply);
    const paths=scope(parent);
    const {event,current,checkpoint,source}=landed(parent,sql,data.events,tip,
      paths.slice(0,parent.owned_paths.length),history.has(id));
    let decision;
    if (check.status!=="passed" || check.stale || project.transfer) {
      requireProof(source==="manual_integration","cross_manual_required");
      decision=retained(parent,sql,event,current,check,checkpoint,project,tip,getTip,getStore());
    }
    requireProof(parent.status!=="blocked" || decision && !history.has(id),"cross_blocked");
    if (decision) {
      requireProof(!parent.lane || parent.lane!==task.lane,"cross_lane");
      requireProof(!parent.resources?.some(name=>task.resources?.includes(name)),"cross_resource");
    }
    if (reservations.includes(parent)) requireProof(decision,"cross_reservation");
    if (sql.followup_of) {
      const prior=unique([...proofs.values()].filter(p=>p.worker_id===sql.followup_of),"history_parent");
      requireProof(prior.checkpoint===sql.base_commit && prior.event_id<event.id &&
        prior.run && !prior.decision && !decision,"history_order");
      ancestor(tip,prior.checkpoint,checkpoint);
      ancestor(tip,prior.landed_head,sql.landed_head);
      if (source==="manual_integration" || prior.source==="manual_integration") {
        const parents=tip.call(["show","-s","--format=%P",sql.landed_head]).split(" ");
        requireProof(source===prior.source && prior.landed_head===sql.landed_head &&
          parents.length===2 && parents.every(sha) && parents[0]!==parents[1],"history_merge");
        ancestor(tip,checkpoint,parents[1]);
      }
    }
    if (parent.admission) verifyParentReceipt(file,queue,parent,sql,check.commands,
      {authorize:auth,admissionGit:io.git ?? git},decision && parent.status==="blocked" ? event : undefined);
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
      ...(decision ? {decision} : {}),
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
  const key=hash([task.id,task.depends_on,approved.dependency_projects,approved.decision_dependencies,
    reservations.map(row=>row.id),plan.owned_paths,plan.context.files,
    session,targets,parents,store?.selected(),[...files]]);
  const frozen=structuredClone(tasks);
  const subject=hash([task.id,task.depends_on,plan,approved,reservations.map(t=>t.id)]);
  function inspect(candidate,brief,decision,currentQueue) {
    const edges=reservationParents(currentQueue,candidate,brief,decision);
    requireProof(subject===hash([candidate.id,candidate.depends_on,brief,decision,edges.map(t=>t.id)]),"cross_changed");
    const current=graph(currentQueue,candidate,edges);
    requireProof(equal(frozen,[...current.ordered.values()]),"cross_changed");
    for (const target of targets) {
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
