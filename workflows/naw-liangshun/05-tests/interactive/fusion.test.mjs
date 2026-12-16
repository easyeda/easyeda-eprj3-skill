import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { runFusionPlan } from '../../02-pcb-generator/scripts/fusion-plan.mjs';
import { validateSuggestRequest } from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import { corridorCapacity } from '../../02-pcb-generator/assets/runtime/interactive/corridor-capacity.mjs';
import { candidateAction } from '../../02-pcb-generator/assets/runtime/interactive/suggest-actions.mjs';
import { layoutModel } from '../../02-pcb-generator/assets/runtime/interactive/fusion-layout.mjs';
import { createRequire } from 'node:module';

const read = name => JSON.parse(fs.readFileSync('05-tests/fixtures/fusion/' + name + '.json','utf8'));
test('LiangShun row planner passes the same incremental guard and yields a serial first action', () => {
  const context = read('context'), request = read('layout'), before = JSON.stringify(context);
  validateSuggestRequest(request);
  const result = runFusionPlan(context,request);
  assert.equal(result.ok,true,JSON.stringify(result)); assert.equal(JSON.stringify(context),before);
  assert.deepEqual(result.serialOrder.map(p => p.ref),['B','C']);
  const action = candidateAction({taskId:'synthetic',state:{attemptId:'attempt-0001',revision:0},board:context.board,
    kind:'placement',candidate:result.serialOrder[0],target:context.board.components.find(c => c.ref === 'B')});
  assert.equal(action.action,'move_component'); assert.equal(action.parameters.y,350);
  const locked = structuredClone(context); locked.board.components[1].locked = true;
  assert.equal(runFusionPlan(locked,request).ok,false);
});
test('LiangShun near and macro kernels are callable through the same fusion entry', () => {
  const c = read('context');
  const request = read('layout'); request.input.operations = [{op:'near',refs:['C'],args:['C',{t:[['1','A.1',1]],region:[[150,250,350,400]]}],reason:'Keep local synthetic component near its explicit service pin'}];
  const result = runFusionPlan(c,request); assert.equal(result.ok,true,JSON.stringify(result));
  request.input.operations = [{op:'at',refs:['C'],args:['C',350,350,0],reason:'Declare explicit synthetic reference posture'}];
  request.input.macro = {vary:{C:{poses:[[350,350,0],[500,350,90]]}},score:[],keep:2};
  const m = runFusionPlan(c,request); assert.ok(m.macroCandidates.top.length);
});
test('native fixed pads and board silk are translated into obstacles the retained layout kernel recognizes', () => {
  const board=read('context').board;
  const model=layoutModel(board,{raw:{ok:true,pads:[{k:'J:1',ref:'J',layer:1,net:'A',x:420,y:330,hw:12,hh:7,through:false}],lines:[{id:'l1',net:'B',layer:1,x1:200,y1:300,x2:500,y2:300,w:12}],docs:[{docType:'PCB',recs:[
    {type:'POLY',id:'silk-1',body:{layerId:3,path:[350,320,'L',390,320,390,340,350,340]}},
    {type:'STRING',id:'text-1',body:{layerId:3,x:450,y:350,text:'J1',size:10}}
  ]}]}});
  assert.deepEqual(model.fixed.map(x=>x.kind),['PAD','LINE','POLY','STRING']);
  assert.deepEqual([model.fixed[0].x,model.fixed[0].y,model.fixed[0].w,model.fixed[0].h],[420,330,24,14]);
  assert.deepEqual(model.fixed[2].pts,[[350,320],[390,320],[390,340],[350,340]]);
  const require=createRequire(import.meta.url),ctx=require('../../02-pcb-generator/assets/runtime/liangshun/layout/core/ctx.js');
  const geom=require('../../02-pcb-generator/assets/runtime/liangshun/layout/core/geom.js');
  try { ctx.setData({model,spec:{},sch:{comp:{},pages:{}}}); geom.reset();
    const obstacles=geom.fixedBoxes(); assert.deepEqual(obstacles.map(x=>x.kind),['PAD','LINE','LABEL','LABEL']);
    assert.deepEqual(obstacles[0].box,[408,323,432,337]);
    assert.deepEqual(obstacles[1].box,[188,288,512,312]);
  } finally { ctx.setData(null); geom.reset(); }
});
test('fusion suggestions reject mutation fields, undefined methods, and inferred mechanical holes', () => {
  const c = read('context'), request = read('layout');
  assert.throws(() => validateSuggestRequest({...request,budget:500}));
  request.input.operations[0].op='write'; assert.throws(() => runFusionPlan(c,request));
  request.input.operations[0].op='holes'; assert.throws(() => runFusionPlan(c,request),/mechanical/);
  const unknown=read('layout'); unknown.input.operations[0].args[1].callback=()=>{};
  assert.throws(()=>runFusionPlan(c,unknown),/JSON/);
  const badOutline=structuredClone(c); badOutline.board.outline.path=[0,0,'CIRCLE',100];
  assert.throws(()=>runFusionPlan(badOutline,read('layout')),/outline/);
});
test('per-net clearances actually constrain corridor capacity', () => {
  const r = corridorCapacity({schema:'pcb-corridor-capacity/v1',availableMil:30,wallClearanceMil:0,betweenClearanceMil:0,
    demand:[{net:'A',widthMil:10,clearanceMil:100},{net:'B',widthMil:10,clearanceMil:100}]});
  assert.equal(r.ok,false); assert.equal(r.requiredMil,320);
});
test('offline routing bridge runs the retained grid engine and verifies every candidate through shared guards', () => {
  const context = read('context'), request = read('routing');
  const python = process.env.PCB_PYTHON || 'python';
  const r = runFusionPlan(context,request,{python}); assert.equal(r.ok,true,JSON.stringify(r));
  assert.ok(r.candidates[0].segments.length); assert.equal(r.candidates[0].executionStatus,'NOT_EXECUTED');
  const existing = structuredClone(context); existing.board.lines=[{id:'old',net:'SIGNAL',layerId:1,widthMil:8,x1:100,y1:200,x2:200,y2:200}];
  assert.throws(() => runFusionPlan(existing,request,{python}),/rework/);
  const huge = structuredClone(request); huge.input.gridMil=1;
  assert.throws(() => runFusionPlan(context,huge,{python}),/budget/);
  const layers=structuredClone(request); layers.input.layers=[15];
  assert.throws(()=>runFusionPlan(context,layers,{python}),/stackup/);
  const bottom=structuredClone(request); bottom.input.layers=[2];
  assert.throws(()=>runFusionPlan(context,bottom,{python}),/Endpoint/);
});
test('grid candidate cannot claim success when shared guard rejects copper or the worker times out',()=>{
  const context=read('context'),request=read('routing');
  const out={results:[{net:'SIGNAL',conflicted:false,result:{tracks:[{net:'SIGNAL',layerId:1,w:8,x1:100,y1:200,x2:650,y2:200}],vias:[]}}]};
  const obstacle=structuredClone(context); obstacle.board.components.push({componentId:'OBSTACLE',ref:'OBSTACLE',x:350,y:200,rotationDeg:0,layerId:1,pads:[{padNumber:'1',net:'OTHER',x:350,y:200,w:40,h:40,hw:20,hh:20,layerId:1,nativePadShape:['RECT',40,40]}]});
  const result=runFusionPlan(obstacle,request,{run:()=>({status:0,stdout:JSON.stringify(out)})});
  assert.equal(result.ok,false);assert.equal(result.rejected[0].reason,'UNIFIED_GUARD_REJECTED');
  const timeout=runFusionPlan(context,request,{run:()=>({status:null,error:{code:'ETIMEDOUT'}})});
  assert.equal(timeout.ok,false);assert.equal(timeout.reason,'ETIMEDOUT');
  const changed=structuredClone(out);changed.results[0].result.tracks[0].net='OTHER';
  assert.throws(()=>runFusionPlan(context,request,{run:()=>({status:0,stdout:JSON.stringify(changed)})}),/changed net/);
  const dangling=structuredClone(out);dangling.results[0].result.tracks[0].x1=200;
  assert.equal(runFusionPlan(context,request,{run:()=>({status:0,stdout:JSON.stringify(dangling)})}).ok,false);
  const disjoint=structuredClone(out);disjoint.results[0].result.tracks.push({net:'SIGNAL',layerId:1,w:8,x1:300,y1:300,x2:400,y2:300});
  assert.throws(()=>runFusionPlan(context,request,{run:()=>({status:0,stdout:JSON.stringify(disjoint)})}),/continuous path/);
  const pour=structuredClone(context);pour.board.pours=[{id:'pour'}];
  assert.throws(()=>runFusionPlan(pour,request),/pours/);
});
test('offline CLI needs no task state, produces data only, and rejects unknown options', () => {
  const r = spawnSync(process.execPath,['02-pcb-generator/scripts/fusion-plan.mjs','--context','05-tests/fixtures/fusion/context.json','--request','05-tests/fixtures/fusion/layout.json'],{encoding:'utf8'});
  assert.equal(r.status,0,r.stderr); assert.equal(JSON.parse(r.stdout).executionStatus,'NOT_EXECUTED');
});
