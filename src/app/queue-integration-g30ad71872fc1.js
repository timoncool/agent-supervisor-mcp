import { spawn, spawnSync } from "node:child_process";
import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import {
  closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync,
  renameSync, unlinkSync, writeFileSync
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { canonical, digest, native, parse, present, read, sha, verdict, workerId } from "../../../_as/queue-wake-g30ad71872fc1.mjs";
import { requireProof, validId } from "../../../_as/deferred-admission-g30ad71872fc1.mjs";
import { verifiedChecks } from "./studio-wave-g30ad71872fc1.js";

const hex=value=>typeof value==="string" && /^[a-f0-9]{64}$/.test(value);
const exact=(value,keys)=>value && equal(Object.keys(value).sort(),keys.split(" ").sort());
const sorted=values=>[...new Set(values)].sort();
const list=value=>Array.isArray(value) && value.every(item=>typeof item==="string" && item.trim()===item && item) &&
  new Set(value).size===value.length;
const fold=path=>path.replaceAll("\\","/").toLowerCase();
const overlaps=(a,b)=>a===b || a.startsWith(b+"/") || b.startsWith(a+"/");
const inside=(root,path)=>path.startsWith(root+sep);
const safeName=path=>typeof path==="string" && !/[\\:\x00-\x1f\x7f*"<>?|\ufffd]/.test(path) &&
  path.split("/").every(part=>part && !/[. ]$/.test(part) &&
    !/^(?:\.git|con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part));
const architecture=path=>/(?:^|\/)(?:[^/]*lock(?:\.[^/]*)?|[^/]*manifest[^/]*|cargo\.toml|build(?:\.[^/]*)?|package\.json|[^/]*(?:config|settings)[^/]*|\.git(?:modules|attributes))$/i.test(path);

function localPath(root,path) {
  root=native(root);
  requireProof(typeof path==="string" && !path.split(/[\\/]/).includes(".."),"unsafe_path");
  path=path.replaceAll("\\","/");
  const absolute=resolve(root,path);
  requireProof(inside(root,absolute) && safeName(relative(root,absolute).split(sep).join("/")),"unsafe_path");
  return absolute;
}

// Stop at the first missing component. Never follow an unapproved junction
// in order to find out whether its destination is in scope.
function physical(path) {
  requireProof(isAbsolute(path) && resolve(path)===path && !path.startsWith("\\\\") &&
    !path.slice(2).includes(":"),"unsafe_path");
  const parts=[];
  for (let p=path;dirname(p)!==p;p=dirname(p)) parts.push(p);
  for (const part of parts.reverse()) {
    const stat=lstatSync(part,{throwIfNoEntry:false});
    if (!stat) break;
    requireProof(!stat.isSymbolicLink() && realpathSync.native(part)===part &&
      (stat.isDirectory() || part===path && stat.isFile() && stat.nlink===1),"unsafe_path");
  }
  return fold(path);
}

function options(cwd,extra={}) {
  const env={GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:process.platform==="win32" ? "NUL" : "/dev/null",
    GIT_OPTIONAL_LOCKS:"0",GIT_NO_REPLACE_OBJECTS:"1",GIT_TERMINAL_PROMPT:"0",GIT_NO_LAZY_FETCH:"1",
    GIT_LITERAL_PATHSPECS:"1",LC_ALL:"C",...extra};
  for (const key of ["PATH","SystemRoot","TEMP","TMP"]) if (process.env[key]) env[key]=process.env[key];
  return {cwd,env,windowsHide:true,timeout:60000,maxBuffer:128<<20};
}
const gitFlags=["-c","core.hooksPath="+(process.platform==="win32" ? "NUL" : "/dev/null"),
  "-c","core.fsmonitor=false","-c","core.untrackedCache=false","-c","core.fileMode=true",
  "-c","core.ignoreStat=false","-c","core.trustctime=true","-c","core.autocrlf=false",
  "-c","submodule.recurse=false","-c","core.sparseCheckout=false"];

function git(cwd,args,env,input) {
  const result=spawnSync("git",[...gitFlags,...args],{...options(cwd,env),input});
  requireProof(result.status===0 && !result.signal && !result.error && !result.stderr.length,"git_unverified");
  const output=result.stdout.toString("utf8");
  requireProof(Buffer.from(output).equals(result.stdout),"git_encoding");
  return output;
}

function fields(output) {
  if (!output) return [];
  requireProof(output.endsWith("\0"),"incomplete_output");
  return output.slice(0,-1).split("\0");
}

function delta(cwd,base,head,objects) {
  const key=base+" "+head;
  if (objects.deltas.has(key)) return objects.deltas.get(key);
  // Include intermediate trees in the availability proof, not in the write set.
  const entries=fields(git(cwd,["diff-tree","-r","-t","--no-commit-id","--no-renames","--no-ext-diff",
    "--no-textconv","--ignore-submodules=none","--raw","--no-abbrev","-z",base,head,"--"]));
  const changes=new Map();
  requireProof(entries.length && entries.length%2===0,"empty_delta");
  for (let i=0;i<entries.length;i+=2) {
    const match=/^:(100644|100755|040000|000000) (100644|100755|040000|000000) ([a-f0-9]{40}) ([a-f0-9]{40}) ([ADM])$/.exec(entries[i]);
    const name=entries[i+1];
    requireProof(match && safeName(name) && !changes.has(name),"unsafe_delta");
    const [,oldMode,newMode,oldId,newId]=match;
    for (const [mode,id] of [[oldMode,oldId],[newMode,newId]])
      if (mode!=="000000") objects.types.set(id,mode==="040000" ? "tree" : "blob");
    if (oldMode==="040000" || newMode==="040000") {
      requireProof([oldMode,newMode].every(mode=>mode==="040000" || mode==="000000"),"unsafe_delta");
      continue;
    }
    changes.set(name,{oldMode,newMode,oldId,newId});
  }
  requireProof(changes.size,"empty_delta");
  requireProof(new Set([...changes.keys()].map(fold)).size===changes.size,"ambiguous_paths");
  objects.deltas.set(key,changes);
  return changes;
}

function rawFile(path,mode,id) {
  physical(path);
  if (mode==="000000") return requireProof(!present(path),"checkout_collision");
  const stat=lstatSync(path);
  const bytes=readFileSync(canonical(path));
  const blob=createHash("sha1").update("blob "+bytes.length+"\0").update(bytes).digest("hex");
  requireProof(blob===id && (process.platform==="win32" || Boolean(stat.mode & 0o100)===(mode==="100755")),
    "checkout_changed");
}

function worktrees(cwd) {
  const items=fields(git(cwd,["worktree","list","--porcelain","-z"]));
  const roots=new Map();
  let root;
  for (const item of items) {
    if (item.startsWith("worktree ")) {
      const path=native(item.slice(9));
      requireProof(!roots.has(path),"duplicate_checkout");
      root={};
      roots.set(path,root);
    } else if (item.startsWith("HEAD ")) root.head=item.slice(5);
    else if (item.startsWith("branch ")) root.branch=item.slice(7);
    else if (item) root.unavailable=true;
  }
  return roots;
}

// Only the full-tree listings and recursive raw deltas survive an assessment.
// Never memoize ancestry, pathspec comparisons or attribute-sensitive diff --check.
function objectFacts(doc,dir,config,previous) {
  const {cwd,old,candidate}=doc;
  const store=canonical(join(dir,"objects"),true);
  const identity=[dir,store].map(path=>{
    const {dev,ino,birthtimeNs}=lstatSync(path,{bigint:true});
    return [dev,ino,birthtimeNs];
  });
  const reusable=!present(join(dir,"shallow")) && !present(join(store,"info","alternates"));
  const objects=reusable && previous?.reusable && previous.cwd===cwd &&
    previous.config===config && equal(previous.identity,identity) ? previous :
    {cwd,config,identity,reusable,trees:new Map(),deltas:new Map(),types:new Map()};
  const commits=new Set([old.head,candidate.head]);
  if (doc.members) for (const member of doc.members) {
    requireProof(sha(member.base_commit) && sha(member.checkpoint),"invalid_input_base");
    commits.add(member.base_commit);
    commits.add(member.checkpoint);
  }
  const queries=[...commits].flatMap(id=>[id,id+"^{tree}"]).concat([...objects.types.keys()]);
  const lines=git(cwd,["cat-file","--batch-check=%(objectname) %(objecttype)"],undefined,
    queries.join("\n")+"\n").split("\n");
  requireProof(lines.pop()==="" && lines.length===queries.length,"incomplete_output");
  const roots=new Map();
  let i=0;
  for (const commit of commits) {
    requireProof(lines[i++]===commit+" commit","object_unavailable");
    const tree=/^([a-f0-9]{40}) tree$/.exec(lines[i++]);
    requireProof(tree,"object_unavailable");
    roots.set(commit,tree[1]);
  }
  requireProof(roots.get(old.head)===old.tree && roots.get(candidate.head)===candidate.tree &&
    (!objects.roots || equal(objects.roots,roots)),"target_changed");
  for (const [id,type] of objects.types)
    requireProof(lines[i++]===id+" "+type,"object_unavailable");
  objects.roots=roots;
  return objects;
}

function lockIndex(lock) {
  const fd=openSync(lock,"wx",0o600);
  const identity=fstatSync(fd,{bigint:true});
  return {fd,owns() {
    const stat=lstatSync(lock,{bigint:true,throwIfNoEntry:false});
    return stat?.ino===identity.ino && stat.dev===identity.dev && stat.nlink===1n;
  }};
}

// diff --quiet can take index.lock to publish a stat-only refresh even
// with optional locks disabled. Keep its content comparison, not the write.
function checkIndex(indexFile,inspect) {
  const bytes=readFileSync(canonical(indexFile));
  const lock=indexFile+".lock";
  const {fd,owns}=lockIndex(lock);
  try {
    requireProof(readFileSync(canonical(indexFile)).equals(bytes),"transaction_changed");
    inspect(bytes);
    requireProof(owns() && readFileSync(canonical(indexFile)).equals(bytes),"transaction_changed");
    return digest(bytes);
  } finally {
    closeSync(fd);
    if (owns()) unlinkSync(lock);
  }
}

export function gitState(doc,baseHead,after=false,previous) {
  const {cwd,old,candidate,branch}=doc;
  const call=args=>git(cwd,args).trim();
  const expected=after ? candidate : old;
  canonical(cwd,true);
  const config=git(cwd,["config","--local","--list","--null"]);
  requireProof(!fields(config).some(item=>/^(?:filter\.|include|diff\..*\.(?:command|textconv)|core\.(?:worktree|sparsecheckout|splitindex)|extensions\.|remote\..*\.promisor)/i.test(item)),"unsafe_config");
  const dirs=call(["rev-parse","--absolute-git-dir","--path-format=absolute","--git-common-dir"]).split("\n");
  requireProof(dirs.length===2,"target_changed");
  const [dir,common]=dirs.map(path=>canonical(native(path),true));
  requireProof(dir===common && dir===join(cwd,".git") && sha(old.head) && sha(candidate.head) &&
    old.head!==candidate.head && sha(old.tree) && sha(candidate.tree) &&
    call(["symbolic-ref","HEAD"])==="refs/heads/"+branch,"target_changed");
  for (const name of ["HEAD.lock","MERGE_MSG","MERGE_MODE","BISECT_START","AUTO_MERGE","SQUASH_MSG","AM_HEAD","MERGE_AUTOSTASH","info/grafts"])
    requireProof(!present(join(dir,name)),"operation_in_progress");
  const objects=objectFacts(doc,dir,config,previous);
  const adapter=(root,args)=>({status:0,stdout:git(root,args),stderr:""});
  const head=baseHead({admissionGit:adapter},cwd);
  requireProof(head===expected.head,"base_changed");
  call(["merge-base","--is-ancestor",old.head,candidate.head]);
  call(["diff","--check","--no-ext-diff","--no-textconv",old.head,candidate.head,"--"]);
  const indexFile=join(dir,"index");
  const index=checkIndex(indexFile,()=>{
    requireProof(!git(cwd,["status","--porcelain=v1","-z","--untracked-files=all","--ignore-submodules=none"]) &&
      fields(git(cwd,["ls-files","-v","-z"])).every(line=>line.startsWith("H ")),"dirty_checkout");
    for (const flags of [[],["--cached"]])
      call(["diff",...flags,"--no-ext-diff","--quiet","--ignore-submodules=none","--"]);
  });
  const changes=delta(cwd,old.head,candidate.head,objects);
  requireProof(equal([...changes.keys()].sort(),doc.writes),"write_mismatch");
  for (const [path,entry] of changes) rawFile(join(cwd,path),
    after ? entry.newMode : entry.oldMode,after ? entry.newId : entry.oldId);
  requireProof(digest(readFileSync(canonical(indexFile)))===index,"transaction_changed");
  const roots=worktrees(cwd);
  requireProof(roots.get(cwd)?.head===head && roots.get(cwd).branch==="refs/heads/"+branch &&
    !roots.get(cwd).unavailable && [...roots.values()].filter(r=>r.branch==="refs/heads/"+branch).length===1,
    "checkout_unverified");
  return {dir,index,changes,roots,config,objects,trees:new Map()};
}

// Git keeps the symbolic HEAD and its referent locked between prepare and
// commit. An abort, including EOF, cannot advance the branch.
async function refTransaction(doc,prepared) {
  const child=spawn("git",[...gitFlags,"update-ref","--stdin"],options(doc.cwd));
  const closed=new Promise((resolve,reject)=>{
    child.on("error",reject);
    child.stdin.on("error",reject);
    child.on("close",code=>resolve(code));
  });
  let output="",errors="",failure;
  child.stderr.on("data",bytes=>{ errors+=bytes; });
  child.stdout.on("data",bytes=>{
    output+=bytes;
    if (failure || !output.endsWith("prepare: ok\n")) return;
    try {
      prepared();
      child.stdin.end("commit\n");
    } catch (error) {
      failure=error;
      child.stdin.end("abort\n");
    }
  });
  child.stdin.write("start\nupdate HEAD "+doc.candidate.head+" "+doc.old.head+"\nprepare\n");
  const code=await closed;
  if (failure) throw failure;
  requireProof(code===0 && !errors && output==="start: ok\nprepare: ok\ncommit: ok\n","ref_uncertain");
}

export async function applyFastForward(doc,state,guard) {
  const {dir,index,changes,config}=state;
  const {cwd,branch,candidate}=doc;
  const recovery=join(dir,"integration-"+randomUUID());
  mkdirSync(recovery,{mode:0o700});
  const shadow=join(recovery,"next");
  const indexFile=join(dir,"index"),lock=indexFile+".lock";
  git(cwd,["read-tree",candidate.head],{GIT_INDEX_FILE:shadow});
  const next=readFileSync(canonical(shadow));
  const {fd,owns}=lockIndex(lock);
  let installed=false,closed=false;
  try {
    writeFileSync(fd,next);
    closeSync(fd);
    closed=true;
    const verify=(after=false)=>{
      guard(after);
      requireProof(owns() && readFileSync(lock).equals(next) &&
        digest(readFileSync(canonical(indexFile)))===index &&
        git(cwd,["config","--local","--list","--null"])===config &&
        git(cwd,["symbolic-ref","HEAD"]).trim()==="refs/heads/"+branch &&
        git(cwd,["rev-parse","HEAD"]).trim()===doc.old.head,"transaction_changed");
    };
    verify();
    await refTransaction(doc,()=>{
      requireProof(present(join(dir,"HEAD.lock")) && present(join(dir,"refs","heads",branch+".lock")),
        "ref_not_locked");
      verify();
      for (const [name,entry] of changes) rawFile(join(cwd,name),entry.oldMode,entry.oldId);
      requireProof(!git(cwd,["status","--porcelain=v1","-z","--untracked-files=all","--ignore-submodules=none"]),
        "dirty_checkout");
      writeFileSync(join(recovery,"index"),readFileSync(indexFile),{flag:"wx"});
      writeFileSync(join(recovery,"manifest"),JSON.stringify([...changes]),{flag:"wx"});
      // Rename first, then verify the captured bytes. Never truncate a file
      // created in the last window, or discard an editor's concurrent write.
      let i=0;
      for (const [name,entry] of changes) {
        const path=join(cwd,name);
        physical(path);
        if (entry.oldMode!=="000000") {
          const saved=join(recovery,String(++i));
          renameSync(path,saved);
          rawFile(saved,entry.oldMode,entry.oldId);
        }
        if (entry.newMode!=="000000") {
          const blob=spawnSync("git",[...gitFlags,"cat-file","blob",entry.newId],options(cwd));
          requireProof(blob.status===0 && !blob.error && !blob.stderr.length,"blob_unavailable");
          mkdirSync(dirname(path),{recursive:true});
          physical(path);
          writeFileSync(path,blob.stdout,{flag:"wx",mode:entry.newMode==="100755" ? 0o755 : 0o644});
        }
        rawFile(path,entry.newMode,entry.newId);
      }
      verify(true);
      renameSync(lock,indexFile);
      installed=true;
      guard(true);
      checkIndex(indexFile,bytes=>{
        requireProof(bytes.equals(next) &&
          git(cwd,["symbolic-ref","HEAD"]).trim()==="refs/heads/"+branch &&
          git(cwd,["rev-parse","HEAD"]).trim()===doc.old.head &&
          !git(cwd,["diff","--quiet","--no-ext-diff","--ignore-submodules=none",candidate.head,"--"]),
          "checkout_changed");
      });
      for (const [name,entry] of changes) rawFile(join(cwd,name),entry.newMode,entry.newId);
    });
  } finally {
    if (!closed) closeSync(fd);
    if (!installed && owns()) unlinkSync(lock);
  }
}

function bytesAt(path) {
  const bytes=readFileSync(canonical(path));
  requireProof(Buffer.from(bytes.toString("utf8")).equals(bytes) && bytes[0]!==0xef,"invalid_encoding");
  return bytes;
}

function signed(dir,name,hash,key) {
  const bytes=bytesAt(join(dir,name+".json"));
  const envelope=parse(bytes);
  requireProof(hex(hash) && digest(bytes)===hash && exact(envelope,"body signature") &&
    key.asymmetricKeyType==="ed25519" &&
    verify(null,Buffer.from(JSON.stringify(envelope.body)),key,Buffer.from(envelope.signature,"base64")),
    "control_unverified");
  return envelope.body;
}

function authorize(auth,entry) {
  const dir=canonical(auth.file+".integration-requests",true);
  const policy=bytesAt(join(dir,"control.json"));
  const authority=parse(policy);
  requireProof(exact(authority,"version queue policy_sha256 public_key") && authority.version===1 &&
    authority.queue===auth.file && authority.policy_sha256===auth.versionHash &&
    (!entry.authority || entry.authority===digest(policy)),"authority_changed");
  const key=createPublicKey(authority.public_key);
  const doc=signed(dir,entry.id,entry.hash,key);
  const pair=auth.bindings.find(b=>native(b.cwd)===doc.cwd);
  const docs=Object.hasOwn(doc,"documentation");
  requireProof(exact(doc,"version kind id queue epoch session_id policy_revision cwd branch old candidate members reads writes resources checks"+
      (docs ? " documentation" : "")) &&
    (!docs || equal(doc.documentation,["CHANGELOG.md"]) && doc.writes.includes("CHANGELOG.md")) &&
    doc.version===1 && doc.kind==="reserve" && doc.id===entry.id && doc.queue===auth.file &&
    doc.epoch===auth.epoch && pair && !pair.task_ids && pair.session_id===auth.primary_session_id &&
    pair.session_id===doc.session_id && pair.policy_revision===doc.policy_revision &&
    exact(doc.old,"head tree") && exact(doc.candidate,"head tree") &&
    [doc.old.head,doc.old.tree,doc.candidate.head,doc.candidate.tree].every(sha) &&
    safeName(doc.branch) && list(doc.reads) && list(doc.writes) && doc.writes.length &&
    doc.reads.concat(doc.writes).every(safeName) && list(doc.resources) &&
    Array.isArray(doc.members) && doc.members.length &&
    list(doc.members.map(m=>m.id)) && list(doc.members.map(m=>m.worker_id)) &&
    doc.members.every(m=>exact(m,"id worker_id run base_commit checkpoint approval_sha256 guard_sha256 read_paths owned_paths resources lane integration_depends_on") &&
      validId(m.id) && validId(m.worker_id) && sha(m.base_commit) && sha(m.checkpoint) &&
      hex(m.approval_sha256) && hex(m.guard_sha256) && Number.isSafeInteger(m.run) && m.run>0 &&
      [m.read_paths,m.owned_paths,m.resources,m.integration_depends_on].every(list) &&
      m.owned_paths.length && m.read_paths.concat(m.owned_paths).every(safeName)),"request_invalid");
  return {doc,authority:digest(policy),decision(hash) {
    const body=signed(dir,entry.id+".decision",hash,key);
    requireProof(["apply","cancel"].includes(body.kind) &&
      equal(body,{version:1,kind:body.kind,owner:entry.original_owner ?? entry.owner,lease:entry.original_lease ?? entry.lease,
        request_sha256:entry.hash,request:doc}),"decision_mismatch");
    return body.kind;
  }};
}

function scope(cwd,reads,writes,resources,lanes) {
  requireProof(list(reads) && list(writes) && list(resources),"scope_unknown");
  const paths=values=>values.map(p=>physical(localPath(cwd,p)));
  const result={reads:paths(reads),writes:paths(writes),lanes};
  for (const item of resources) {
    const name=item.replace(/^(read|write):/,"");
    requireProof(name && !/[\0\r\n]/.test(name),"resource_unknown");
    const path=isAbsolute(name) ? physical(native(name)) : "resource:"+fold(name);
    (item.startsWith("read:") ? result.reads : result.writes).push(path);
  }
  return result;
}

export function intersects(left,right) {
  const hits=(a,b)=>a.some(path=>b.some(other=>overlaps(path,other)));
  return left.lanes.some(lane=>lane && right.lanes.includes(lane)) ||
    hits(left.writes,right.writes) || hits(left.writes,right.reads) || hits(left.reads,right.writes);
}

function targetScope(doc) {
  return scope(doc.cwd,doc.reads,doc.writes,doc.resources,doc.members.map(m=>m.lane));
}

function rowScope(task) {
  const {cwd,read_paths=[],owned_paths,resources=[],lane}=task;
  requireProof(Array.isArray(read_paths),"scope_unknown");
  return scope(native(cwd),sorted(read_paths.map(path=>localPath(cwd,path))),owned_paths,resources,[lane]);
}

function linkSource(cwd,link) {
  requireProof(exact(link,"path source") && !isAbsolute(link.path) && typeof link.source==="string",
    "link_changed");
  const source=localPath(cwd,link.source);
  physical(source);
  return canonical(source,true);
}

export function commandScope(commands,paths,roots,cwd,future) {
  function input(path,test=false) {
    const name=relative(cwd,localPath(cwd,path)).split(sep).join("/");
    requireProof(!path.startsWith("-") && (paths.has(name) || test && future?.(name)),"unknown_read");
  }
  for (const command of commands) {
    requireProof(typeof command==="string" && !/[\r\n\0$&|;<>\x60*?%"']/.test(command),"unknown_read");
    if (/^(?:(?:node|npm|rustc|cargo) --version|git (?:diff --check|rev-parse HEAD))$/.test(command)) continue;
    const diff=/^git diff --exit-code -- (.+)$/.exec(command);
    if (diff) {
      const files=diff[1].split(" ");
      requireProof(list(files) && files.includes("Cargo.toml") && files.includes("Cargo.lock"),"unknown_read");
      for (const path of files) {
        requireProof(/^(?:[\w-]+\/)*Cargo\.(?:toml|lock)$/.test(path),"unknown_read");
        input(path);
      }
      continue;
    }
    if (command==="cargo tree --locked --offline -p speech-server --depth 0") {
      input("Cargo.toml");
      input("Cargo.lock");
      continue;
    }
    const ui=/^npm\.cmd --prefix frontend test -- --pool=threads (.+)$/.exec(command);
    if (ui) {
      input("frontend/package.json");
      for (const path of ui[1].split(" ")) {
        requireProof(/^tests\/(?:[\w-]+\/)*[\w.-]+\.test\.tsx?$/.test(path),"unknown_read");
        input("frontend/"+path,true);
      }
      continue;
    }
    const cargoTest=/^cargo test --locked --offline --target-dir (\S+) -p [\w-]+ --lib -- (.+)$/.exec(command);
    if (cargoTest) {
      input("Cargo.toml");
      input("Cargo.lock");
      requireProof(isAbsolute(cargoTest[1]) && roots.map(native).includes(native(cargoTest[1])),"unknown_target");
      requireProof(cargoTest[2].split(" ").every(filter=>/^(?:[a-z_]\w*::)*[a-z_]\w*(?:::)?$/i.test(filter)),
        "unknown_filter");
      continue;
    }
    const content=/^Get-Content -Raw(?: -Encoding utf8)? -LiteralPath (\S+)$/i.exec(command);
    if (content) {
      input(content[1]);
      continue;
    }
    requireProof(/^(?:node --test |cat |cargo (?:test|check|build) )/.test(command),"unknown_read");
    const args=command.split(/\s+/);
    const cargo=args[0]==="cargo";
    if (cargo) requireProof(paths.has("Cargo.toml") && paths.has("Cargo.lock"),"unknown_read");
    for (let i=cargo ? 2 : 1;i<args.length;i++) {
      const arg=args[i];
      if (arg==="--target-dir" && cargo) {
        requireProof(roots.map(native).includes(native(args[++i])),"unknown_target");
        continue;
      }
      if (args[0]==="node" && i===1 || cargo && /^(?:--offline|--locked|--lib|-q)$/.test(arg)) continue;
      if (cargo && arg==="-p" && /^[\w-]+$/.test(args[i+1])) { i++; continue; }
      input(arg,args[0]==="node");
    }
  }
}

// Only immutable Git objects are cached across guards. The filesystem,
// authorization and SQL evidence are deliberately sampled again each time.
function inputTree(state,cwd,head) {
  requireProof(sha(head),"invalid_input_base");
  const {objects}=state;
  const shared=cwd===objects.cwd && objects.roots.has(head);
  const trees=shared ? objects.trees : state.trees;
  const key=cwd+"\0"+head;
  if (!trees.has(key)) {
    const tree=new Map();
    for (const item of fields(git(cwd,["ls-tree","-r","-t","-z","--full-tree",head]))) {
      const match=/^(\d{6}) (blob|commit|tree) ([a-f0-9]{40})\t(.+)$/s.exec(item);
      requireProof(match,"incomplete_tree");
      const [,mode,type,id,path]=match;
      if (shared && type!=="commit") objects.types.set(id,type);
      if (type==="tree") continue;
      tree.set(path,{mode,id});
    }
    trees.set(key,tree);
  }
  return trees.get(key);
}

function packageScope(view,task,row,sql,state,member,installed,cleaned=false) {
  const file=view.auth.file;
  const cwd=canonical(task.cwd,true);
  requireProof(validId(task.id) && sql.base_commit===row.base_commit && sql.run_count===row.run_count &&
    task.base_commit===row.base_commit && task.run===row.run_count && !task.result?.issuance_unknown,
    "attempt_changed");
  const bytes=bytesAt(join(canonical(file+".approvals",true),task.id+".json"));
  const approval=parse(bytes);
  requireProof(approval.approved===true && approval.id===task.id && native(approval.queue)===file &&
    native(approval.cwd)===cwd && native(approval.brief)===native(task.brief) && approval.runner===(task.runner??"codex") &&
    (approval.session_id===undefined || approval.session_id===row.session_id) &&
    (approval.policy_revision===undefined || approval.policy_revision===row.session_policy_revision) &&
    approval.model===task.model && equal(approval.depends_on,task.depends_on) &&
    (task.result?.run===undefined || task.result.run===row.run_count) &&
    (task.run_count===undefined || task.run_count===row.run_count) &&
    (task.base_ref===undefined || task.base_ref===row.base_commit) &&
    (task.worktree_path===undefined || native(task.worktree_path)===native(sql.worktree_path)) &&
    equal(approval.owned_paths,task.owned_paths) && equal(approval.acceptance.commands,parse(row.acceptance)) &&
    (task.admission ? task.admission.approval_sha256===digest(bytes) &&
      task.admission.base_ref===row.base_commit && task.admission.brief_sha256===approval.brief_sha256 :
      approval.base_ref===row.base_commit) &&
    (member ? member.approval_sha256===digest(bytes) && member.guard_sha256===digest(sql.guard_policy) :
      task.admission || task.package_hash===approval.brief_sha256),"approval_changed");
  const brief=bytesAt(approval.brief);
  const plan=parse(brief);
  const guard=parse(sql.guard_policy);
  const owned=parse(sql.owned_paths);
  const input=parse(sql.input_context);
  const context=Array.isArray(input.context) ? input.context : input.context?.files;
  const contracts=Array.isArray(input.context) ? input.contracts : input.context?.contracts;
  const tree=native(sql.worktree_path);
  const {writable_roots:roots=[],allowed_commands}=plan.sandbox;
  const {links=[],commands=[],submodules=false}=plan.workspace.setup ?? {};
  const {resources=[],integration_depends_on:edges=[]}=task;
  requireProof(digest(brief)===approval.brief_sha256 && native(plan.cwd)===cwd &&
    (plan.id===undefined || plan.id===task.id) && (plan.task_id===undefined || plan.task_id===task.id) &&
    approval.preflight_id===plan.preflight_id &&
    (approval.workspace_setup===undefined || equal(approval.workspace_setup,plan.workspace.setup)) &&
    (approval.refresh===undefined || approval.refresh.allow_descendant===true &&
      list(approval.refresh.probe_commands) && approval.refresh.probe_commands.length &&
      approval.refresh.probe_commands.every(c=>allowed_commands.includes(c))) &&
    plan.session.id===row.session_id && (plan.session.policy_revision===undefined ||
      plan.session.policy_revision===row.session_policy_revision) && plan.runner===(task.runner??"codex") &&
    ["codex","qwen","devin"].includes(plan.runner) && plan.model===task.model &&
    plan.workspace.kind==="git_worktree" && plan.workspace.base_ref===approval.base_ref &&
    plan.sandbox.mode==="workspace-write" && plan.sandbox.network_access===false &&
    equal(plan.owned_paths,task.owned_paths) && equal(plan.acceptance.commands,approval.acceptance.commands) &&
    list(owned) && owned.every(p=>isAbsolute(p) && native(p)===localPath(cwd,p)) &&
    equal(owned.map(native).sort(),task.owned_paths.map(p=>localPath(cwd,p)).sort()) &&
    guard.networkAccess===false && guard.workspaceKind==="git_worktree" &&
    guard.workspace.kind===guard.workspaceKind && native(guard.workspace.source_root)===cwd &&
    isAbsolute(tree) && resolve(tree)===tree && native(guard.workspace.execution_root)===tree &&
    tree!==cwd && !inside(cwd,tree) && !inside(tree,cwd) &&
    (guard.workspace.base_commit===undefined || guard.workspace.base_commit===row.base_commit) &&
    (guard.workspace.branch===undefined || guard.workspace.branch==="worker/"+row.id) &&
    (guard.workspace.setup===undefined || equal(guard.workspace.setup,plan.workspace.setup)) &&
    list(guard.allowedCommands) && list(allowed_commands) &&
    equal(sorted(guard.allowedCommands),sorted(allowed_commands)) &&
    list(guard.writableRoots) && list(roots) &&
    equal(guard.writableRoots.map(native).sort(),roots.map(native).sort()) &&
    equal((approval.writable_roots ?? []).map(native).sort(),roots.map(native).sort()) &&
    equal(commands,[]) && submodules===false && Array.isArray(links) && list(links.map(link=>link.path)) &&
    Object.keys(plan.workspace.setup ?? {}).every(key=>["commands","submodules","links"].includes(key)) && list(edges) &&
    [plan,approval,guard].every(value=>["resources","lane","integration_depends_on"].every(key=>
      value[key]===undefined || equal(task[key],value[key]))),"contract_changed");
  const inputs=plan.context.files;
  requireProof(Array.isArray(inputs) && Array.isArray(approval.context_sha256) &&
    inputs.length===approval.context_sha256.length && Array.isArray(context) &&
    context.length===inputs.length && equal(contracts ?? [],plan.context.contracts ?? []) &&
    inputs.every(({path,sha256},i)=>localPath(cwd,path)===localPath(cwd,context[i].path) &&
      hex(context[i].sha256) && context[i].sha256===approval.context_sha256[i] &&
      (sha256===undefined || sha256===context[i].sha256)),
    "context_changed");
  const reads=new Set();
  const local=path=>relative(cwd,localPath(cwd,path)).split(sep).join("/");
  const writes=task.owned_paths.map(local);
  const names=new Set();
  const base=inputTree(state,cwd,row.base_commit);
  const seed=inputTree(state,cwd,approval.base_ref);
  if (approval.base_ref!==row.base_commit) {
    requireProof(approval.refresh?.allow_descendant===true && task.admission &&
      writes.every(path=>equal(seed.get(path),base.get(path))),"seed_changed");
    view.verifyRefresh(task,approval);
    if (!state.guarded) {
      git(cwd,["merge-base","--is-ancestor",approval.base_ref,row.base_commit]);
      git(cwd,["diff","--quiet","--no-ext-diff",approval.base_ref,row.base_commit,"--",...writes]);
    }
  }
  const extra=[...(approval.refresh?.inputs ?? []),...(approval.inputs ?? [])];
  for (const {path,sha256} of [...inputs.map(({path},i)=>({path,sha256:approval.context_sha256[i]})),...extra]) {
    const name=local(path);
    const absolute=join(cwd,name);
    const entry=base.get(name);
    requireProof(hex(sha256) && entry && ["100644","100755"].includes(entry.mode) &&
      equal(entry,seed.get(name)),"input_base_changed");
    physical(absolute);
    const changed=installed?.get(name);
    if (changed) {
      requireProof(entry.id===changed.oldId && entry.mode===changed.oldMode,"input_base_changed");
      rawFile(absolute,changed.newMode,changed.newId);
    } else {
      rawFile(absolute,entry.mode,entry.id);
      requireProof(digest(readFileSync(canonical(absolute)))===sha256,"input_changed");
    }
    names.add(name);
    reads.add(name);
  }
  for (const value of [task,approval,plan,guard]) {
    if (value.read_paths!==undefined) for (const path of value.read_paths) {
      const name=local(path);
      requireProof(names.has(name),"unsigned_read");
      reads.add(name);
    }
  }
  function future(name) {
    if (!writes.includes(name) || base.has(name) || seed.has(name)) return false;
    const absolute=join(cwd,name);
    physical(absolute);
    const change=state.changes.get(name);
    if (member && (change?.oldMode!=="000000" || change.newMode!=="100644")) return false;
    if (member && installed) rawFile(absolute,change.newMode,change.newId);
    else if (present(absolute)) return false;
    return true;
  }
  commandScope([...allowed_commands,...approval.acceptance.commands,...(approval.refresh?.probe_commands ?? [])],
    names,roots,cwd,future);
  if (member) requireProof(equal(sorted(reads),member.read_paths) && equal(sorted(writes),member.owned_paths) &&
    equal(resources,member.resources) && (task.lane ?? null)===member.lane &&
    equal(edges,member.integration_depends_on),"scope_changed");
  const result=scope(cwd,[...reads],writes,resources,[task.lane]);
  result.contract=digest(JSON.stringify([row.id,row.run_count,row.base_commit,tree,sql.guard_policy,
    sql.owned_paths,sql.input_context,digest(bytes)]));
  for (const root of roots) result.writes.push(physical(canonical(root,true)));
  for (const link of links) {
    const source=linkSource(cwd,link);
    const dest=localPath(tree,link.path);
    if (!cleaned) {
      physical(dirname(dest));
      requireProof(lstatSync(dest).isSymbolicLink() && realpathSync.native(dest)===source,"link_changed");
    }
    result.writes.push(physical(source));
  }
  return result;
}

function activity(view,lookupActivity) {
  const rows=new Map();
  const projects=new Set(view.auth.bindings.map(pair=>native(pair.cwd)));
  for (const row of view.portfolio.workers) projects.add(native(row.project_root));
  for (const cwd of projects) {
    requireProof(isAbsolute(cwd) && resolve(cwd)===cwd,"activity_unknown");
    for (const sql of lookupActivity(cwd,true)) {
      requireProof(validId(sql.id) && native(sql.project_root)===cwd && !rows.has(sql.id),"activity_unknown");
      const row=view.portfolio.workers.find(w=>w.id===sql.id);
      const running=["running","queued","starting"].includes(sql.status) || sql.claim_count!==0 ||
        sql.claimed || sql.claim_owner_pid!=null || ["pending","running"].includes(sql.check_status);
      if (row) {
        requireProof(native(row.project_root)===cwd && ["session_id","session_policy_revision","run_count","base_commit","status",
          "phase","exit_code","claimed","acceptance","acceptance_results"].every(k=>sql[k]===row[k]) &&
          sql.claim_count===Number(Boolean(row.claimed)) &&
          sql.claim_owner_pid===row.claim_owner_pid && (!row.claimed || hex(sql.claim_key)),"activity_changed");
        rows.set(row.id,sql);
      } else requireProof(!running,"unknown_writer");
    }
  }
  requireProof(view.portfolio.workers.every(row=>rows.has(row.id)),"activity_missing");
  return rows;
}

function verifyMembers(view,rows,doc,state,after,expected) {
  const {tasks,flow,portfolio}=view;
  const commands=[],reads=[],included=new Set(),members=new Set(doc.members.map(m=>m.id));
  const roots=new Set();
  const receipts=[],contracts=[];
  const visited=new Set(),visiting=new Set();
  function dependencies(task) {
    requireProof(task && !visiting.has(task.id),"dependency_cycle");
    if (visited.has(task.id)) return;
    visiting.add(task.id);
    if (!members.has(task.id)) {
      const proof=view.receipt(task);
      requireProof(task.status==="landed" && proof.landed_head===task.landed_head &&
        !flow.reservations.some(r=>r.id===task.id),"dependency_unverified");
    }
    for (const id of [...(task.depends_on ?? []),...(task.integration_depends_on ?? [])])
      dependencies(tasks.find(t=>t.id===id));
    visiting.delete(task.id);
    visited.add(task.id);
  }
  for (const member of doc.members) {
    const task=tasks.find(t=>t.id===member.id);
    requireProof(task && task.status==="done" && native(task.cwd)===doc.cwd && !task.followup_of &&
      !task.error && task.result?.ok===true && task.result.run===member.run &&
      workerId(task)===member.worker_id && !portfolio.invalid.includes(task.id) &&
      !portfolio.excluded.includes(task.id),"candidate_unverified");
    dependencies(task);
    const {row,result}=view.inspect(task);
    const sql=rows.get(row.id);
    requireProof(row.base_commit===member.base_commit && row.run_count===member.run &&
      row.session_id===doc.session_id && row.session_policy_revision===doc.policy_revision &&
      !row.claimed && !sql.claim_count && !row.claim_owner_pid && !row.attention_reason &&
      result.exit_code===0 && result.acceptance && (!result.base_commit || result.base_commit===member.base_commit) &&
      !portfolio.claims.some(c=>c.worker_id===row.id || c.id===task.id),"candidate_busy");
    const acceptance=verdict(task,row,result.acceptance);
    requireProof(verifiedChecks({status:"completed",run_count:member.run,acceptance:task.result.acceptance},
      {acceptance}) && !portfolio.events.some(event=>event.task_id===row.id &&
      event.run_id==="run-"+row.id+"-"+member.run && ["lead.rework","lead.hold","lead.escalated"].includes(event.event_type)),
      "review_unverified");
    commands.push(...acceptance.commands);
    if (row.landed_at || row.landed_head) {
      requireProof(after && view.receipt(task).landed_head===doc.candidate.head,"receipt_mismatch");
      receipts.push(task.id);
    } else requireProof(!result.landed && [...flow.awaiting,...flow.integrating].some(r=>r.id===task.id &&
      r.worker_id===row.id && r.run===member.run && ["review_ok","awaiting_lead"].includes(r.reason)),
      "review_unverified");
    const tree=native(sql.worktree_path);
    const cleaned=after && row.landed_at && !present(tree);
    if (!cleaned) {
      const checkout=state.roots.get(tree);
      requireProof(canonical(tree,true)===tree && checkout?.head===member.checkpoint &&
        checkout.branch==="refs/heads/worker/"+row.id && !checkout.unavailable &&
        native(result.worktree_path)===tree,"member_checkout_changed");
    } else requireProof(expected && !state.roots.has(tree),"cleanup_unverified");
    const footprint=packageScope(view,task,row,sql,state,member,after ? state.changes : undefined,cleaned);
    for (const path of parse(sql.guard_policy).writableRoots) roots.add(native(path));
    contracts.push(footprint.contract);
    reads.push(...member.read_paths);
    if (!state.guarded || cleaned) {
      const ref="refs/heads/worker/"+row.id;
      requireProof(git(doc.cwd,["rev-parse","--verify",ref]).trim()===member.checkpoint,"checkpoint_changed");
      git(doc.cwd,["merge-base","--is-ancestor",member.base_commit,member.checkpoint]);
      if (member.base_commit!==doc.old.head) {
        git(doc.cwd,["merge-base","--is-ancestor",member.base_commit,doc.old.head]);
        git(doc.cwd,["diff","--quiet","--no-ext-diff",member.base_commit,doc.old.head,"--",
          ...member.owned_paths,...member.read_paths]);
      }
      const patch=delta(doc.cwd,member.base_commit,member.checkpoint,state.objects);
      for (const [path,change] of patch) {
        requireProof(!included.has(path) && member.owned_paths.some(p=>path===p || path.startsWith(p+"/")) &&
          equal(state.changes.get(path),change),"inclusion_mismatch");
        included.add(path);
      }
    }
  }
  requireProof(!expected || equal(contracts,expected),"contract_changed");
  const checks=doc.checks;
  for (const name of doc.documentation ?? []) {
    const change=state.changes.get(name);
    requireProof(!included.has(name) && change?.newMode==="100644" &&
      ["000000","100644"].includes(change.oldMode) && change.oldId!==change.newId,"documentation_mismatch");
    included.add(name);
  }
  requireProof((state.guarded || equal(sorted(included),doc.writes)) && equal(sorted(reads),doc.reads) &&
    checks.head===doc.candidate.head && checks.tree===doc.candidate.tree &&
    checks.independent===true && checks.final===true && list(checks.commands) &&
    commands.every(c=>checks.commands.includes(c)) &&
    verifiedChecks({status:"completed",run_count:checks.run,acceptance:checks},{acceptance:checks}),
    "control_checks_unverified");
  commandScope(checks.commands,new Set([...doc.reads,...doc.writes]),[...roots],doc.cwd);
  return {receipts,contracts};
}

function isolation(view,rows,doc,state) {
  const target=targetScope(doc);
  const {flow,tasks,portfolio}=view;
  const active=[];
  const seen=new Set();
  for (const reservation of flow.reservations) {
    const task=tasks.find(t=>t.id===reservation.id);
    requireProof(task && reservation.known && !["claim","unmatched_spec","portfolio","unresolved_execution",
      "unmatched_worker","unverified_worker","excluded","unverified_followup"].includes(reservation.reason),
      "isolation_unknown");
    if (doc.members.some(m=>m.id===task.id)) continue;
    if (task.status==="landed" && reservation.reason!=="external_active") {
      if (intersects(target,rowScope(task))) view.receipt(task);
      continue;
    }
    if (reservation.reason==="followup_projection") {
      const parent=tasks.find(t=>workerId(t)===task.followup_of);
      requireProof(parent && !intersects(target,rowScope({...task,cwd:parent.cwd,
        owned_paths:reservation.owned_paths,read_paths:reservation.read_paths})),"projection_conflict");
      continue;
    }
    const live=["active_run","detached_checks","external_active"].includes(reservation.reason);
    if (!live) {
      requireProof(!intersects(target,rowScope(task)) &&
        ["awaiting_lead","review_ok","rework_requested","signed_followup","unverified_checks"].includes(reservation.reason) &&
        !portfolio.claims.some(c=>c.id===task.id),"reservation_conflict");
      continue;
    }
    requireProof(!intersects(target,rowScope(task)),"resource_conflict");
    if (native(task.cwd)===doc.cwd)
      requireProof(!doc.writes.some(architecture),"build_drain");
    requireProof(reservation.reason!=="external_active","external_unverified");
    const {row,result}=view.inspect(task);
    const sql=rows.get(row.id);
    const tree=canonical(native(sql.worktree_path),true);
    const cwd=native(task.cwd);
    requireProof(native(result.worktree_path)===tree && !inside(doc.cwd,tree) &&
      tree!==doc.cwd && !inside(tree,doc.cwd) && !seen.has(tree) &&
      !row.landed_head && !row.landed_at && !result.landed && !result.acceptance.stale &&
      (result.base_commit===undefined || result.base_commit===row.base_commit) &&
      (result.acceptance.run===undefined || result.acceptance.run===row.run_count) &&
      equal(result.acceptance.commands,parse(row.acceptance)) &&
      (reservation.reason==="active_run" ? row.status==="running" &&
        (row.claimed ? view.livePid(row.claim_owner_pid) : view.runningHost(sql,result)) :
        !row.claimed && result.acceptance.run===row.run_count &&
          (result.acceptance.status==="pending" || result.acceptance.status==="running" &&
            view.livePid(parse(sql.acceptance_results).supervisor_pid))),
      "checkout_unknown");
    seen.add(tree);
    const roots=cwd===doc.cwd ? state.roots : worktrees(cwd);
    const registered=roots.get(tree);
    const ref="refs/heads/worker/"+row.id;
    requireProof(registered && registered.head===row.base_commit && registered.branch===ref &&
      !registered.unavailable && [...roots.values()].filter(r=>r.branch===ref).length===1,
      "active_base_changed");
    const metadata=readFileSync(canonical(join(tree,".git")),"utf8").trim();
    const workerDir=native(metadata.slice(8));
    requireProof(metadata.startsWith("gitdir: ") && inside(join(cwd,".git","worktrees"),workerDir) &&
      canonical(workerDir,true)===workerDir &&
      native(readFileSync(canonical(join(workerDir,"gitdir")),"utf8").trim())===join(tree,".git") &&
      readFileSync(canonical(join(workerDir,"HEAD")),"utf8").trim()==="ref: "+ref,"checkout_unknown");
    const footprint=packageScope(view,task,row,sql,state);
    requireProof(!footprint.writes.some(path=>path===fold(doc.cwd) || fold(doc.cwd).startsWith(path+"/") ||
      overlaps(path,fold(join(doc.cwd,".git")))),"unsafe_writer");
    requireProof(!intersects(target,footprint),"shared_conflict");
    active.push({id:row.id,run:row.run_count,tree,base:row.base_commit,ref,footprint,
      ...(reservation.reason==="active_run" ? {pid:sql.pid,host:sql.run_host_pid} : {})});
  }
  return active;
}

const terminal=entry=>["cancelled","finished"].includes(entry.phase);
const started=entry=>["intent","applied_waiting_receipts","uncertain"].includes(entry.phase);
const reason=error=>/^[a-z]+(?:_[a-z]+)+$/.test(error.message) ? error.message : "evidence_unavailable";

export function integrationControl({file,queue,owner,check,wake,lookupActivity,paused,baseHead}) {
  const path=file+".integration-state";
  let bytes=present(path) ? bytesAt(path) : undefined;
  const entries=bytes ? parse(bytes) : [];
  const assessments=new Map();
  let lastEntry,objects;
  let changed=false;
  const valid=id=>validId(id) && /^[a-z0-9_-]{1,80}$/.test(id) && id!=="control";
  requireProof(Array.isArray(entries) && list(entries.map(e=>e.id)) &&
    entries.every(e=>valid(e.id) && hex(e.hash) && hex(e.authority) && hex(e.owner) &&
      (terminal(e) || started(e) || e.phase==="reserved")),"integration_state_invalid");
  function current() {
    check();
    requireProof(bytes ? bytesAt(path).equals(bytes) : !present(path),"integration_state_changed");
  }
  function persist() {
    current();
    const next=Buffer.from(JSON.stringify(entries));
    const tmp=path+"."+randomUUID()+".tmp";
    writeFileSync(tmp,next,{flag:"wx",mode:0o600,flush:true});
    current();
    renameSync(tmp,path);
    bytes=next;
    current();
  }
  const pending=()=>entries.filter(e=>!terminal(e));
  const first=entry=>pending().find(e=>e.cwd===entry.cwd)===entry;
  const mutating=cwd=>pending().some(e=>e.cwd===cwd && started(e));
  function blocks(task) {
    if (!pending().length) return false;
    current();
    for (const entry of pending()) {
      try {
        const {doc}=authorize(wake.integrationView().auth,entry);
        const local=native(task.cwd)===doc.cwd;
        if (doc.members.some(m=>task.id===m.id || task.depends_on?.includes(m.id) ||
          task.integration_depends_on?.includes(m.id)) || local &&
          (doc.writes.some(architecture) || ["intent","uncertain"].includes(entry.phase) ||
           assessments.get(entry)?.wide)) return true;
        const candidate=rowScope(task);
        if (task.brief) {
          const plan=read(task.brief);
          for (const link of plan.workspace.setup?.links ?? []) {
            localPath(task.cwd,link.path);
            candidate.writes.push(physical(linkSource(task.cwd,link)));
          }
          for (const root of plan.sandbox.writable_roots ?? []) candidate.writes.push(physical(canonical(root,true)));
          for (const input of plan.context.files) candidate.reads.push(physical(localPath(native(task.cwd),input.path)));
          const approved=read(join(file+".approvals",task.id+".json"));
          for (const input of approved.refresh?.inputs ?? []) candidate.reads.push(physical(localPath(native(task.cwd),input.path)));
          for (const input of approved.read_paths ?? []) candidate.reads.push(physical(localPath(native(task.cwd),input)));
          for (const input of plan.read_paths ?? []) candidate.reads.push(physical(localPath(native(task.cwd),input)));
        }
        if (intersects(targetScope(doc),candidate)) return true;
      } catch { return true; }
    }
    return false;
  }

  function assess(entry,after=false) {
    current();
    const view=wake.integrationView();
    const {doc}=authorize(view.auth,entry);
    requireProof(first(entry) && !paused(doc.cwd),"base_reserved");
    view.check();
    const rows=activity(view,lookupActivity);
    const state=gitState(doc,baseHead,after,lastEntry===entry ? objects : undefined);
    const {receipts,contracts}=verifyMembers(view,rows,doc,state,after,entry.contracts);
    const active=isolation(view,rows,doc,state);
    view.check();
    current();
    lastEntry=entry;
    objects=state.objects;
    return {doc,state,rows,active,receipts,contracts,view};
  }

  function evaluate(entry) {
    const previous=assessments.get(entry)?.active;
    try {
      const proof=assess(entry);
      for (const item of proof.active) {
        const prior=previous?.find(row=>row.id===item.id && row.run===item.run);
        if (prior) requireProof(prior.base===item.base && prior.tree===item.tree &&
          equal(prior.footprint,item.footprint) && (item.pid==null || prior.pid===item.pid && prior.host===item.host),
          "attempt_changed");
      }
      assessments.set(entry,{stage:"ready",evaluation:"verified",index:proof.state.index,active:proof.active});
      return proof;
    } catch (error) {
      const why=reason(error);
      assessments.set(entry,{stage:"draining",reason:why,evaluation:"held",active:previous,
        wide:!["resource_conflict","projection_conflict","shared_conflict","reservation_conflict","base_reserved"].includes(why)});
    }
  }

  function status(entry) {
    const info=assessments.get(entry);
    return {id:entry.id,owner:entry.owner,lease:entry.lease,request_sha256:entry.hash,
      stage:entry.phase==="reserved" ? info?.stage ?? "draining" : entry.phase,
      evaluation:info?.evaluation ?? entry.evaluation,reason:info?.reason,
      decision:entry.decision ? entry.phase==="cancelled" ? "cancel" : "apply" : "missing",
      receipts:info?.receipts,required:entry.ids.length};
  }

  async function control(request) {
    try {
      current();
      const view=wake.integrationView();
      const {kind,id,lease,sha256}=request;
      const reserve=kind==="reserve-integration",apply=kind==="apply-integration";
      if (reserve || kind==="integration-status") {
        requireProof(valid(id) && exact(request,reserve ? "kind id sha256" : "kind id"),"invalid_request");
        let entry=entries.find(e=>e.id===id);
        if (!entry) {
          requireProof(reserve,"unknown_request");
          entry={id,hash:sha256,phase:"reserved",lease:randomUUID(),owner:owner.identity};
          const {doc,authority}=authorize(view.auth,entry);
          view.check();
          Object.assign(entry,{authority,cwd:doc.cwd,ids:doc.members.map(m=>m.id)});
          entries.push(entry);
          persist();
        }
        requireProof(!reserve || sha256===entry.hash,"request_reused");
        if (entry.phase==="reserved") evaluate(entry);
        return status(entry);
      }
      requireProof((apply || kind==="finish-integration") && exact(request,apply ? "kind lease sha256" : "kind lease") &&
        typeof lease==="string","invalid_request");
      const entry=entries.find(e=>e.lease===lease);
      requireProof(entry && entry.owner===owner.identity,"invalid_lease");
      const authorization=authorize(view.auth,entry);
      if (!apply) {
        requireProof(started(entry) || entry.phase==="finished","not_applied");
        if (entry.phase==="finished") return status(entry);
        const proof=assess(entry,true);
        requireProof(authorization.decision(entry.decision)==="apply","decision_changed");
        assessments.set(entry,{receipts:proof.receipts.length});
        if (proof.receipts.length===entry.ids.length) {
          proof.view.check();
          entry.phase="finished";
          persist();
          changed=true;
        }
        return status(entry);
      }
      const action=authorization.decision(sha256);
      if (entry.phase!=="reserved") {
        requireProof(entry.decision===sha256,"decision_conflict");
        return status(entry);
      }
      view.check();
      if (action==="cancel") {
        requireProof(!entry.decision && authorize(view.auth,entry).decision(sha256)==="cancel","cancel_denied");
        entry.evaluation=assessments.get(entry)?.evaluation;
        Object.assign(entry,{phase:"cancelled",decision:sha256});
        persist();
        changed=true;
        return status(entry);
      }
      requireProof(assessments.get(entry)?.stage==="ready","not_ready");
      const proof=evaluate(entry);
      if (!proof) return status(entry);
      const {doc,state,rows,active,contracts}=proof;
      const guard=(after=false)=>{
        current();
        requireProof(!paused(doc.cwd) && first(entry) && authorize(view.auth,entry).decision(sha256)==="apply",
          "decision_changed");
        view.check();
        requireProof(equal(rows,activity(view,lookupActivity)),"activity_changed");
        const locked={...state,roots:worktrees(doc.cwd),guarded:true};
        verifyMembers(view,rows,doc,locked,after,contracts);
        requireProof(equal(active,isolation(view,rows,doc,locked)) &&
          equal(rows,activity(view,lookupActivity)),"activity_changed");
        view.check();
        requireProof(authorize(view.auth,entry).decision(sha256)==="apply","decision_changed");
        current();
      };
      guard();
      Object.assign(entry,{phase:"intent",decision:sha256,evaluation:"verified",index:state.index,
        old:doc.old,candidate:doc.candidate,branch:doc.branch,active,contracts});
      persist();
      changed=true;
      try {
        await applyFastForward(doc,state,guard);
        guard(true);
        const post=gitState(doc,baseHead,true,state.objects);
        requireProof(equal(active,isolation(view,rows,doc,post)),"active_changed");
        entry.phase="applied_waiting_receipts";
      } catch (error) {
        entry.phase="uncertain";
        assessments.set(entry,{reason:reason(error)});
      }
      persist();
      return status(entry);
    } catch (error) {
      current();
      return {error:"integration_"+reason(error)};
    }
  }

  return {
    control,blocks,mutating,
    reserved:id=>pending().some(e=>e.ids.includes(id)),
    pending:()=>pending().length>0,
    takeChange() { const result=changed; changed=false; return result; },
    refresh() {
      current();
      for (const entry of pending()) {
        if (entry.owner!==owner.identity) {
          if (started(entry)) {
            entry.original_owner=entry.original_owner ?? entry.owner;
            entry.original_lease=entry.original_lease ?? entry.lease;
          }
          entry.owner=owner.identity;
          entry.lease=randomUUID();
          persist();
        }
        if (entry.phase==="reserved" && assessments.get(entry)?.stage!=="ready") evaluate(entry);
      }
    }
  };
}
