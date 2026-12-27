import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {compilerRetry} from '../queue-owner.mjs';
test('reviewed alias preserves all commands and blocked worker history', t=>{
 const cwd=mkdtempSync(join(tmpdir(),'compiler-retry-'));
 t.after(()=>rmSync(cwd,{recursive:true,force:true}));
 const commands=['app','node'].map(n=>'node frontend/node_modules/typescript/bin/tsc -p frontend/tsconfig.'+n+'.json --incremental false').concat('git diff --check');
 const bytes=JSON.stringify({task:commands.join('\n'),acceptance:{commands},sandbox:{allowed_commands:commands},preflight_id:'probe'});
 const brief=join(cwd,'app.json'),next=bytes.replaceAll('typescript/bin','@typescript/native/bin');
 writeFileSync(brief,bytes);writeFileSync(join(cwd,'app-r2.json'),next);
 const hash=value=>createHash('sha256').update(value).digest('hex'),checks=[{command:commands[0],exit_code:1,output_tail:"Cannot find module '/frontend/node_modules/typescript/bin/tsc' MODULE_NOT_FOUND"}];
 const task={id:'ID',worker_id:'worker',brief,run:1,base_commit:'a',status:'blocked',error:'acceptance_failed',acceptance:{commands},
   result:{run:1,workerId:'worker',acceptance:{status:'failed',run:1,passed:false,commands,checks}},
   admission:{brief_sha256:hash(bytes),base_ref:'a',preflight_id:'probe'}};
 const row={id:'worker',base_commit:'a',run_count:2,acceptance:JSON.stringify(JSON.parse(next).acceptance.commands)};
 const evt={task_id:'worker',run_id:'run-worker-1'};
 const note={...evt,id:2,event_type:'lead.rework',actor:'lead',payload:JSON.stringify({type:'lead.rework',run:1,text:'ID run:1 approved_brief_sha256:'+hash(next)+'.'})};
 const events=[{...evt,id:1,actor:'supervisor',event_type:'supervisor.acceptance',payload:JSON.stringify({checks})},note];
 const result=compilerRetry(task,row,events);
 assert.deepEqual(result.history[0].result,task.result);
 assert.deepEqual(result.acceptance.commands,JSON.parse(row.acceptance));
 for (const patch of [{run_count:3},{base_commit:'b'},{acceptance:'[]'},{acceptance:row.acceptance.replace('false','true')},{id:'other'}])
  assert.throws(()=>compilerRetry(task,{...row,...patch},events));
 for (const patch of [{id:0},{actor:'other'},{payload:note.payload.replace(hash(next),'wrong')},{run_id:'run-worker-2'}])
  assert.throws(()=>compilerRetry(task,row,[events[0],{...note,...patch}]));
 writeFileSync(join(cwd,'app-r2.json'),next+' ');
 assert.throws(()=>compilerRetry(task,row,events));
});
