import {emptyDelivery} from '../queue-owner.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
function scope(){
 const id='worker-a',base='a'.repeat(40),commands=['test'];
 const task={status:'done',id:'job',worker_id:id,base_commit:base,run:2,
  result:{ok:true,run:2,workerId:id,acceptance:{commands,status:'passed'}}};
 const row={id,status:'completed',run_count:2,base_commit:base,worktree_path:'/tree',exit_code:0,claim_count:0,
  acceptance:JSON.stringify(commands),acceptance_results:JSON.stringify({run:2,status:'passed',passed:true})};
 const events=[{task_id:id,id:10,actor:'lead',event_type:'lead.escalated',run_id:'run-worker-a-2',
  payload:JSON.stringify({run:2,text:'no_delivery:job:2:'+base+':No patch, correct the contract'})}];
 const trees={branch:'worker/'+id,'rev-parse':base,status:''};
 const decide=()=>emptyDelivery(task,row,events,(path,[op])=>({status:0,stdout:trees[op]}));
 return {task,row,events,trees,decide};
}
test('no delivery frees only a verified empty attempt, not its dependency',()=>{
 const {decide,task}=scope();const patch=decide();
 assert.equal(patch.status,'failed');assert.equal(patch.result.ok,false);
 assert.equal(patch.result.workerId,task.worker_id);assert.equal(patch.no_delivery.event_id,10);
 assert.equal(patch.result.acceptance.status,'passed');assert.equal(task.status,'done');
});
test('reject dirty, different tip, branch, run, live claim, stale decision or generic escalation',()=>{
 for (const edit of [s=>s.trees.status='?? x',s=>s.trees['rev-parse']='b'.repeat(40),
 s=>s.trees.branch='worker/z',s=>s.row.claim_count=1,s=>s.row.landed_at=123,
 s=>s.row.run_count++,s=>s.events[0].payload='{"text":"other","run":2}',
 s=>s.row.acceptance_results='{}',s=>s.events.length=0,s=>s.events.push({...s.events[0],event_type:'lead.rework'})]){
  const f=scope();edit(f);assert.equal(f.decide(),undefined,String(edit));
 }
});
