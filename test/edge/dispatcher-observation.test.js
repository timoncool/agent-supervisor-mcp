import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync, rmSync, writeFileSync, utimesSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {dispatcherState, explainDependencies} from "../../src/interface/web/views.js";
test("external dispatch requires correct queue, live pid and recent log, not an owner lock", t => {
  const dir=mkdtempSync(join(tmpdir(),"dispatcher-observation-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,"test.json"), log=join(dir,"autodispatch.log");
  assert.equal(dispatcherState(path),false);
  writeFileSync(log,"tick");
  for (const queue of ["other.json","test.json"]) {
    writeFileSync(path+".autodispatch.pid",JSON.stringify({queue,pid:process.pid}));
    assert.equal(dispatcherState(path),queue==="test.json"?true:null);
  }
  utimesSync(log,1,1);
  assert.equal(dispatcherState(path),null);
  writeFileSync(path+".dispatcher.lock",JSON.stringify({pid:process.pid}));
  assert.equal(dispatcherState(path),true);
});
test("show only open predecessors without replacing actionable errors",()=>{
  const tasks=[{id:"a",status:"landed"},{id:"b",status:"running"},
    {id:"c",status:"deferred",phase:"ТЗ зарегистрировано: проверка условий допуска",depends_on:["a","b"]},
    {id:"d",status:"deferred",phase:"gate-retry",depends_on:["b"]}];
  explainDependencies({tasks});
  assert.equal(tasks[2].phase,"Ждёт b");
  assert.equal(tasks[3].phase,"gate-retry");
});
