import { createHash, randomUUID } from "node:crypto";
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { canonical, digest, native, present, sha } from "../../_as/queue-wake.mjs";
import { requireProof } from "../../_as/deferred-admission.mjs";
import { spawnProcess as spawn, spawnProcessSync as spawnSync } from "../infra/process.js";
import { fold, safeName, physical } from "./queue-input.js";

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

export function git(cwd,args,env,input) {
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

export function delta(cwd,base,head,objects) {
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

export function rawFile(path,mode,id) {
  physical(path);
  if (mode==="000000") return requireProof(!present(path),"checkout_collision");
  const stat=lstatSync(path);
  const bytes=readFileSync(canonical(path));
  const blob=createHash("sha1").update("blob "+bytes.length+"\0").update(bytes).digest("hex");
  requireProof(blob===id && (process.platform==="win32" || Boolean(stat.mode & 0o100)===(mode==="100755")),
    "checkout_changed");
}

export function worktrees(cwd) {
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

// Only immutable Git objects are cached across guards. The filesystem,
// authorization and SQL evidence are deliberately sampled again each time.
export function inputTree(state,cwd,head) {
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
