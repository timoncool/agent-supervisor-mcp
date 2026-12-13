import { test } from "node:test";
import assert from "node:assert/strict";
import { uiGroups, runUiGroups } from "../../src/app/ui-checks.js";
const commands = ["git diff --check", "pnpm exec vitest run tests/pixoo/A03.test.ts","pnpm check","pnpm build","pnpm test"];
test("unknown commands, structured checks and shell extensions stay sequential",()=>{
  for (let i=0;i<5;i++) {
    for (const replacement of [commands[i]+" && echo altered",{command:commands[i]}]) {
      const changed = [...commands];
      changed[i]=replacement;
      assert.equal(uiGroups(changed),null);
    }
  }
});
test("overlap build, lint and tests, preserve all results and failure in original order",async()=>{
  let active=0,peak=0,tests=0;
  const r=await runUiGroups(commands,uiGroups(commands),{run:7},async ([command])=>{
    const testing=command.includes("test");
    if(testing)assert.equal(++tests,1);
    peak=Math.max(++active,peak);
    await new Promise(done=>setTimeout(done,5));
    if(testing)tests--;
    active--;
    return {passed:command!==commands[1],checks:[{command}]};
  });
  assert.equal(peak,3);
  assert.equal(r.run,7);
  assert.equal(r.passed,false);
  assert.deepEqual(r.checks.map(x=>x.command),commands);
});
test("cancelling kills all parallel children and prevents starting the full suite",async()=>{
  const control={};let killed=0,started=0;
  const r=await runUiGroups(commands,uiGroups(commands),{control},async ([command],opts)=>{
    if(command===commands[0])return {passed:true,checks:[{command}]};
    return new Promise(resolve=>{
      opts.control.kill=()=>{killed++;resolve({status:"cancelled",checks:[{command}]})};
      if(++started===3)control.kill();
    });
  });
  assert.equal(started,3);assert.equal(killed,3);
  assert.equal(control.kill,null);assert.equal(r.passed,null);
});
