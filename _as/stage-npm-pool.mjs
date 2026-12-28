// Offline, operator-invoked pool preparation. Never point a worker at an
// unverified copy or overwrite an existing allocation during a run.
import {createHash,randomUUID} from "node:crypto";
import {readFileSync,writeFileSync,lstatSync,realpathSync,readdirSync,mkdirSync,renameSync,existsSync,copyFileSync,constants,rmSync} from "node:fs";
import {resolve,join,dirname,basename} from "node:path";
import assert from "node:assert/strict";

const [file,root,size,...first]=process.argv.slice(2);
const extend=size==="--prepare-add" || size==="--apply-add";
const queue=resolve(file),cwd=resolve(root),width=Number(size);
const dir=join(dirname(dirname(dirname(queue))),"_rtest",basename(queue)+".npm-pool");
const allocation=join(dir,"allocation.json"),pinFile=queue+".npm-pool.sha256";
if(extend)assert(first.length===1 && realpathSync.native(dir)===dir &&
  realpathSync.native(allocation)===allocation && realpathSync.native(pinFile)===pinFile);
else assert(Number.isSafeInteger(width)&&width>0&&first.length<=width && !existsSync(dir)&&!existsSync(pinFile));
assert(realpathSync.native(dirname(dir))===dirname(dir)&&
  realpathSync.native(queue)===queue&&realpathSync.native(cwd)===cwd);
const rows=JSON.parse(readFileSync(queue)).tasks;
const src=join(cwd,"frontend","node_modules");
assert(realpathSync.native(src)===src);
const sha=data=>createHash("sha256").update(data).digest("hex");
const pin=()=>["package.json","package-lock.json","node_modules/.package-lock.json"]
  .map(p=>sha(readFileSync(join(cwd,"frontend",p))));
const pins=pin(),tasks={};
let i=0;
for(const id of new Set(extend?first:[...first,...rows.map(t=>t.id)])){
  const t=rows.find(r=>r.id===id);
  if(!t?.cwd||resolve(t.cwd)!==cwd||!t.brief||t.worker_id||t.status!=="deferred"||t.manual_check)continue;
  const bytes=readFileSync(t.brief),b=JSON.parse(bytes);
  const setup=b.workspace?.setup,link=setup?.links?.[0];
  if(b.preflight_id||setup?.links?.length!==1||setup.commands?.length||setup.submodules||
     link.path!=="frontend/node_modules"||link.source!==link.path)continue;
  assert(/^[A-Z0-9-]+$/.test(id));
  tasks[id]={slot:extend?null:i++%width,brief:sha(bytes)};
}
for(const id of first)assert(tasks[id]);
const tmp=dir+"."+randomUUID()+".tmp";
function walk(root,copy,rel="",hash=createHash("sha256")){
  const folder=join(root,rel);
  for(const name of readdirSync(folder).sort()){
    if(!rel&&[".vite",".vite-temp",".cache",".tmp",".vitest-cache"].includes(name))continue;
    const path=join(rel,name),full=join(root,path),info=lstatSync(full);
    assert(!info.isSymbolicLink()&&(info.isDirectory()||info.isFile()),"unexpected link: "+path);
    if(info.isDirectory()){
      if(copy)mkdirSync(join(copy,path));
      walk(root,copy,path,hash);
    }else{
      hash.update(path).update("\0").update(sha(readFileSync(full)));
      if(copy)copyFileSync(full,join(copy,path),constants.COPYFILE_EXCL);
    }
  }
  return hash;
}
if(extend) {
  // A late registration may have missed the initial allocation. Stage its
  // copy alongside the pool. Do not touch any current assignment or link.
  const id=first[0],row=rows.find(t=>t.id===id);
  assert(!row.admission && !row.admission_history && !row.result && !row.run);
  const prior=readFileSync(allocation),old=JSON.parse(prior);
  const readPin=()=>readFileSync(pinFile,"utf8").trim();
  assert.equal(sha(prior),readPin());
  assert(old.version===1 && old.cwd===cwd && old.queue===queue && !Object.hasOwn(old.tasks,id));
  assert(Number.isSafeInteger(old.width)&&old.width>0);
  assert.deepEqual(old.pins,pins);
  tasks[id].slot=old.width;
  // Generations before 7d38b86 included mutable .vitest-cache/.tmp
  // in their tree. Pin this slot independently, comparing actual packages
  // against BOTH the project and an existing replica under the current rule.
  const reference=join(dir,"0","node_modules");
  assert.equal(realpathSync.native(reference),reference);
  const nextTree=size==="--prepare-add" ? walk(reference).digest("hex") :
    JSON.parse(readFileSync(join(dir,"add-"+id+".json"))).tasks[id].tree;
  assert(/^[a-f0-9]{64}$/.test(nextTree));
  tasks[id].tree=nextTree;
  const next={...old,width:old.width+1,tasks:{...old.tasks,...tasks}};
  const bytes=Buffer.from(JSON.stringify(next)+"\n");
  const dest=join(dir,String(old.width)),nm=join(dest,"node_modules");
  const staged=join(dir,"add-"+id+".json");
  if(size==="--prepare-add"){
    assert(!existsSync(dest)&&!existsSync(staged));
    mkdirSync(tmp);
    try{
      const copy=join(tmp,"node_modules");
      mkdirSync(copy);
      assert.equal(walk(src,copy).digest("hex"),nextTree);
      assert.equal(walk(copy).digest("hex"),nextTree);
      assert.deepEqual(pin(),pins);
      assert.equal(sha(prior),readPin());
      writeFileSync(staged,bytes,{flag:"wx",flush:true});
      try{renameSync(tmp,dest);}catch(error){rmSync(staged);throw error;}
    }finally{
      if(existsSync(tmp)&&realpathSync.native(tmp)===tmp&&dirname(tmp)===dirname(dir))
        rmSync(tmp,{recursive:true,force:true});
    }
    console.log("prepared",id,old.width,sha(bytes));
  }else{
    // Cold handoff only. Recompute the exact append from the queue and
    // current pins, never take a new path or mapping from the staged file.
    const cold=()=>assert(!existsSync(queue+".dispatcher.lock") &&
      !existsSync(queue+".approval-delivery/lease.json"),"owner active");
    cold();
    assert.deepEqual(readFileSync(staged),bytes);
    assert.equal(process.env.EXPECTED_NPM_ALLOCATION,sha(bytes),"wrong allocation pin");
    assert.equal(realpathSync.native(nm),nm);
    assert.equal(sha(readFileSync(join(nm,".package-lock.json"))),pins[2]);
    assert.equal(walk(nm).digest("hex"),nextTree,"staged packages changed");
    assert.deepEqual(pin(),pins);
    assert.deepEqual(JSON.parse(readFileSync(queue)).tasks.find(t=>t.id===id),row);
    assert.equal(sha(readFileSync(row.brief)),tasks[id].brief);
    const backup=join(dir,"previous-"+sha(prior));
    if(!existsSync(backup))writeFileSync(backup,prior,{flag:"wx",flush:true});
    assert.deepEqual(readFileSync(backup),prior);
    const newPin=pinFile+"."+randomUUID()+".tmp";
    writeFileSync(newPin,sha(bytes)+"\n",{flag:"wx",flush:true});
    assert.equal(sha(prior),readPin());
    assert.deepEqual(readFileSync(allocation),prior);
    cold();
    assert.deepEqual(readFileSync(staged),bytes);
    renameSync(staged,allocation);
    try{renameSync(newPin,pinFile);}catch(error){
      renameSync(backup,allocation);throw error;
    }
    console.log("applied",id,old.width,readPin());
  }
}else{
  mkdirSync(tmp);
  const tree=walk(src).digest("hex");
  for(let slot=0;slot<width;slot++){
    const dest=join(tmp,String(slot),"node_modules");
    mkdirSync(dest,{recursive:true});
    assert.equal(walk(src,dest).digest("hex"),tree);
    assert.equal(walk(dest).digest("hex"),tree);
    console.log("verified",slot,new Date().toISOString());
  }
  assert.deepEqual(pin(),pins);
  writeFileSync(join(tmp,"allocation.json"),JSON.stringify({version:1,queue,cwd,pins,tree,width,tasks})+"\n",{flag:"wx"});
  renameSync(tmp,dir);
  writeFileSync(pinFile,sha(readFileSync(allocation))+"\n",{flag:"wx"});
  console.log(dir,tree,Object.keys(tasks).length);
}
