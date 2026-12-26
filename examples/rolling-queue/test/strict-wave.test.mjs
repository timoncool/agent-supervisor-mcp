import "./isolate.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runQueue } from "../supervisor-autoreview.mjs";
test("inactive queue refuses dispatch without file changes",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"wave-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,"queue.json"), raw=JSON.stringify({active:false,tasks:[]});
  writeFileSync(file,raw);
  assert.equal((await runQueue(file,{})).error,"inactive_plan");
  assert.equal(readFileSync(file,"utf8"),raw);
});
