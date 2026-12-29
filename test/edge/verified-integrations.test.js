import test from 'node:test';
import assert from 'node:assert/strict';
import { integrationDigest, verifiedIntegration } from '../../src/interface/web/verified-integrations.js';
test('integration requires the exact recorded plan, queue, head and no worker',()=>{
 const task={id:'X',status:'landed',landed_head:'f'.repeat(40),landed_branch:'main',landed_at:new Date().toISOString(),manual_integration:{checks:'passed'}};
 const proof={head:task.landed_head,branch:'main',project:'root',files:['x'],digest:integrationDigest(task)};
 const records=new Map([[JSON.stringify(['q','X']),proof]]);
 const check=(delta={},q='q')=>verifiedIntegration(records,q,task,{...task,...delta});
 assert.equal(check().manual_head,task.landed_head);
 assert.equal(check().acceptance,null);
 for (const delta of [{status:'running'},{worker_id:'y'},{result:{workerId:'z'}},{landed_head:'a'.repeat(40)},{manual_integration:{checks:'changed'}},{id:'Y'}]) assert.equal(check(delta),null);
 assert.equal(check({},'other'),null);
});
