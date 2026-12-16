import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {memoizedFailure,suggestionFailureKey} from '../../02-pcb-generator/assets/runtime/interactive/suggestion-memory.mjs';
import {pathCandidates} from '../../02-pcb-generator/assets/runtime/interactive/candidates.mjs';
import {buildRules} from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';
import {validateSuggestRequest} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
test('相同真实几何不重搜失败形态；规则、铜箔或实现变化立即失效',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-failure-'));let calls=0;
 const args={file:path.join(dir,'memo.json'),board:{lines:[],components:[]},request:{net:'S'},constraints:{},implementation:'v1',generate:()=>{calls++;return {ok:false,reason:'BLOCKED'};}};
 try{assert.equal(memoizedFailure(args).failureMemo.hit,false);assert.equal(memoizedFailure(args).failureMemo.hit,true);assert.equal(calls,1);
  for(const patch of [{implementation:'v2'},{constraints:{width:10}},{board:{lines:[{x1:1}],components:[]}}])assert.equal(memoizedFailure({...args,...patch}).failureMemo.hit,false);
  assert.notEqual(suggestionFailureKey(args.board,args.request,{},'v1'),suggestionFailureKey(args.board,{net:'T'}, {},'v1'));
  fs.writeFileSync(args.file,'broken');assert.equal(memoizedFailure(args).failureMemo.hit,false);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('成功候选不缓存成旧动作，避免沿用旧版本操作',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-failure-'));let calls=0;const file=path.join(dir,'memo.json');
 try{const args={file,board:{},request:{},constraints:{},implementation:'v',generate:()=>{calls++;return {ok:true,candidates:[]};}};
  memoizedFailure(args);memoizedFailure(args);assert.equal(calls,2);assert.equal(fs.existsSync(file),false);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('单连接搜索显式形态上限，耗尽给下一步，不声称无解；普通连接提供45度候选',()=>{
 const pad=(n,x,y)=>({padNumber:n,net:'S',x,y,hw:5,hh:5,layerId:1});
 const b={outline:{bbox:{x0:0,y0:0,x1:1000,y1:1000}},copperLayers:2,components:[{ref:'J',pads:[pad('1',100,100),pad('2',700,500)]}],lines:[],vias:[]};
 const req={kind:'path',net:'S',from:{ref:'J',padNumber:'1'},to:{ref:'J',padNumber:'2'},searchBudget:{maxShapes:1,maxDurationMs:1000}};
 validateSuggestRequest(req);const r=pathCandidates(b,req,buildRules());assert.equal(r.ok,false);assert.equal(r.search.considered,1);assert.equal(r.search.exhausted,true);
 assert.equal(r.nextStep,'ADJUST_BUDGET_OR_WAYPOINTS');
 const full=pathCandidates(b,{...req,searchBudget:{maxShapes:300,maxDurationMs:1000}},buildRules());assert.ok(full.candidates.some(c=>c.id.startsWith('octile')));
 for(const searchBudget of [{maxShapes:0,maxDurationMs:100},{maxShapes:10,maxDurationMs:Infinity},{maxShapes:10,maxDurationMs:100,skipChecks:true}])
  assert.throws(()=>validateSuggestRequest({...req,searchBudget}));
});
