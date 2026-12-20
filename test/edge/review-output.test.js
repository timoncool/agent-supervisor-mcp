import test from 'node:test';
import assert from 'node:assert/strict';
import {parseReviewFindings,decodeReport} from '../../src/app/review-output.js';

test('a blocked review cannot pass as a clean empty report',()=>{
  const raw=JSON.stringify({findings:[],verdict:'blocked',summary:'Missing diff'});
  assert.throws(()=>decodeReport(raw),/blocked/);
  assert.throws(()=>parseReviewFindings(raw),/review/);
});

test('structured review survives duplicate output, braces in prose, and tool transcripts',()=>{
  const report=JSON.stringify({findings:[{title:'[P1] bad offset',body:'wrong } stride',priority:1,code_location:{absolute_file_path:'a.rs',line_range:{start:8}}}]},null,2);
  const findings=parseReviewFindings('- [P0] old tool output\r\ncodex\r\n'+report+'\n'+report);
  assert.deepEqual(findings,[{level:1,text:'- [P1] bad offset — a.rs:8\nwrong } stride'}]);
});
test('never approve broken or contradictory structured reports',()=>{
  for(const raw of ['{"findings":[', '{"findings":[{}]}','{"findings":[],"overall_correctness":"patch is incorrect"}','{"findings":[{"title":"[P2] x","priority":0}]}']) {
    assert.throws(()=>parseReviewFindings(raw),/review/);
  }
});
test('accept clean output and retain multiline text and different issues at the same location',()=>{
  for(const raw of ['CLEAN','{"findings":[]}']) assert.deepEqual(parseReviewFindings(raw),[]);
  const items=parseReviewFindings('codex\n- [P2] a\n  body\n- [P1] b\n* [P0] c');
  assert.deepEqual(items.map(x=>x.level),[2,1,0]);
  assert.match(items[0].text,/body/);
});
