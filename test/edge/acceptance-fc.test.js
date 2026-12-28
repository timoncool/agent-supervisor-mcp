import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { acceptanceScript, runOne } from "../../src/app/acceptance-command.js";

const cmd = "fc.exe /b ref\\LICENSE copy\\LICENSE";
test("only literal fc.exe /b comparisons get native Windows arguments", () => {
  assert.notEqual(acceptanceScript(cmd,"win32"),cmd);
  assert.equal(acceptanceScript(cmd,"linux"),cmd);
  for(const s of [cmd+" && echo ok",cmd+"\n",cmd+" $x","fc.exe /b ../bad ref","fc.exe /b /usr/bin ref"]) {
    assert.equal(acceptanceScript(s,"win32"),s);
  }
});
test("real binary comparison detects mismatches and preserves receipt", {skip:process.platform!=="win32"}, async t=>{
  const cwd=mkdtempSync(join(tmpdir(),"fc-binary-"));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  for(const name of ["ref","copy"]) {
    mkdirSync(join(cwd,name));
    writeFileSync(join(cwd,name,"LICENSE"),Buffer.from([65,0,255]));
  }
  const compare=()=>runOne(cmd,{cwd,env:process.env,timeoutMs:10000});
  const ok=await compare();
  assert.equal(ok.command,cmd);
  assert.equal(ok.exit_code,0,ok.output_tail);
  writeFileSync(join(cwd,"copy","LICENSE"),Buffer.from([65,0,254]));
  assert.equal((await compare()).exit_code,1);
});
