import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {localRepairParametersHash,localRepairScope} from '../../02-pcb-generator/assets/runtime/interactive/local-authorization.mjs';
import {buildLocalPlan,loadLocalPlan} from '../../02-pcb-generator/assets/runtime/interactive/local.mjs';
import {ensureTaskDirs,geometryHash,taskDirs,writeJson,writeState} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {sha256,stableStringify,validateActionRequest} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';

function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-local-authorization-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const line=(id,x1,y1,x2,y2)=>({id,net:'S',layerId:1,x1,y1,x2,y2,widthMil:10});
  const board={copperLayers:2,outline:{bbox:{x0:0,y0:0,x1:1000,y1:1000}},components:[{ref:'X',pads:[
    {padNumber:'1',net:'S',layerId:1,x:100,y:100,hw:10,hh:10},
    {padNumber:'2',net:'S',layerId:1,x:300,y:100,hw:10,hh:10}]}],
    lines:[line('old',100,100,300,100)],vias:[{id:'old-via',net:'S',x:200,y:100,diameterMil:24,holeMil:12}],pours:[]};
  const constraints={pcb:{layers:2,signalWidthMil:10,clearanceMil:8,edgeClearanceMil:20,groundNets:['RETURN'],
    localRepair:{maxRemovedLines:4,maxAddedLines:6,maxAreaMil2:200000}}};
  const parameters={net:'S',lineIds:['old'],viaIds:['old-via'],vias:[{x:200,y:200,diameterMil:24,holeMil:12}],
    x0:80,y0:80,x1:320,y1:220,widthMil:10,unit:'mil',segments:[line(undefined,100,100,100,200),
      line(undefined,100,200,300,200),line(undefined,300,200,300,100)].map(({id,...segment})=>segment)};
  const state={revision:4,geometryHash:geometryHash(board),bindings:{constraintsSha256:sha256('bound task input')},
    workflow:{stage:'ROUTING',currentReview:{reviewId:'review-1'},routingApproval:{approved:true,reviewId:'review-1'}}};
  const declaration={schema:'pcb-local-via-repair-authorization/v1',taskId:'local-fixture',revision:4,
    geometryHash:state.geometryHash,constraintsSha256:state.bindings.constraintsSha256,reviewId:'review-1',net:'S',
    lineIds:['old'],viaIds:['old-via'],parametersSha256:localRepairParametersHash(parameters),
    viaLimits:{maxRemovedVias:1,maxAddedVias:1},approved:true,approvedBy:'agent-under-user-delegation',
    source:'User message in current task',userInstruction:'Maintain the workflow and continue controlled repair',
    delegationSource:'User message in current task',at:'2026-11-10T08:00:00.000Z',scope:'local-via-repair'};
  const file=path.join(dir,'authorization.json');
  const f={board,constraints,parameters,state,declaration,file,taskId:'local-fixture',revision:4};
  f.seal=()=>{const bytes=JSON.stringify(f.declaration,null,2)+'\n';fs.writeFileSync(file,bytes);
    f.parameters.repairAuthorization={path:file,sha256:sha256(bytes)};};
  f.seal();
  f.scope=()=>localRepairScope(f);
  f.plan=()=>buildLocalPlan(f.board,f.constraints,f.parameters,{taskId:f.taskId,revision:f.revision,state:f.state,
    owned:new Set(['old']),ownedVias:new Set(['old-via']),unlocked:{lineIds:['old'],viaIds:['old-via']}});
  return f;
}

test('scoped authorization adds only finite via limits and binds complete proof into the plan',t=>{
  const f=fixture(t),before=structuredClone(f.constraints),scope=f.scope(),plan=f.plan();
  assert.deepEqual(f.constraints,before);
  assert.deepEqual(scope.limits,{...before.pcb.localRepair,maxRemovedVias:1,maxAddedVias:1});
  assert.deepEqual(plan.effectiveLimits,scope.limits);
  assert.equal(plan.repairAuthorization.reference.sha256,f.parameters.repairAuthorization.sha256);
  assert.deepEqual(plan.repairAuthorization.declaration,f.declaration);
  const {planHash,...base}=plan;assert.equal(planHash,sha256(stableStringify(base)));
  assert.equal(localRepairParametersHash(f.parameters),f.declaration.parametersSha256);
});

test('scoped authorization never changes the original line or region budgets',t=>{
  const f=fixture(t);f.declaration.viaLimits.maxRemovedLines=128;f.seal();assert.throws(f.scope,/limits/);
  delete f.declaration.viaLimits.maxRemovedLines;f.seal();
  f.constraints.pcb.localRepair.maxAddedLines=2;assert.throws(f.plan,/预算/);
  f.constraints.pcb.localRepair.maxAddedLines=6;f.constraints.pcb.localRepair.maxAreaMil2=1;assert.throws(f.plan,/面积/);
});

test('missing authorization does not permit vias when the reviewed task has no via limits',t=>{
  const f=fixture(t);delete f.parameters.repairAuthorization;assert.throws(f.plan,/过孔局部预算/);
  assert.deepEqual(f.scope(),{limits:f.constraints.pcb.localRepair});
});

test('authorization bytes and reference identity are rechecked on every validation',t=>{
  const f=fixture(t);f.scope();fs.appendFileSync(f.file,' ');assert.throws(f.scope,/bytes changed/);
  f.seal();f.parameters.repairAuthorization.sha256='f'.repeat(64);assert.throws(f.scope,/bytes changed/);
  f.seal();f.parameters.repairAuthorization.path='relative.json';assert.throws(f.scope,/absolute/);
  f.seal();f.parameters.repairAuthorization.extra=true;assert.throws(f.scope,/absolute/);
  f.seal();fs.unlinkSync(f.file);assert.throws(f.scope,/cannot be read/);
});

test('execution plan loading rereads authorization before entering native rule binding',async t=>{
  const f=fixture(t),id='local-auth-test-'+process.pid+'-'+Date.now();
  f.taskId=id;f.declaration.taskId=id;f.seal();
  const d=ensureTaskDirs(id),base=taskDirs(id).base;
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  writeState(id,{...f.state,status:'ACTIVE'});
  const plan=f.plan();writeJson(path.join(d.candidatesDir,'local-'+plan.planHash+'.json'),plan);
  fs.appendFileSync(f.file,' ');
  await assert.rejects(loadLocalPlan(id,plan.planHash,f.board,f.constraints),/bytes changed/);
});

test('authorization rejects stale task, geometry, inputs, review and approval bindings',t=>{
  const mutations=[f=>f.taskId='other',f=>f.revision++,f=>f.state.revision++,f=>f.state.geometryHash='a'.repeat(64),
    f=>f.board.lines[0].widthMil++,f=>f.state.bindings.constraintsSha256='b'.repeat(64),
    f=>f.state.workflow.currentReview.reviewId='other',f=>f.state.workflow.stage='LAYOUT',
    f=>f.state.workflow.routingApproval.approved=false,f=>f.state.workflow.routingApproval.reviewId='other',
    f=>delete f.state];
  for(const mutate of mutations){const f=fixture(t);mutate(f);assert.throws(f.scope,/changed/);}
});

test('authorization rejects any replacement or selected-object change, even with unchanged counts',t=>{
  for(const mutate of [f=>f.parameters.net='OTHER',f=>f.parameters.lineIds=['same-count-other-id'],
    f=>f.parameters.viaIds=['same-count-other-id'],f=>f.parameters.segments[0].widthMil++,
    f=>f.parameters.vias[0].x++,f=>f.parameters.x0--]){const f=fixture(t);mutate(f);assert.throws(f.scope,/parameters/);}
});

test('authorization rejects unsupported scope, loose limits and missing user provenance',t=>{
  for(const mutate of [f=>f.declaration.approved=false,f=>f.declaration.approvedBy='agent',
    f=>f.declaration.source='',f=>f.declaration.userInstruction='',f=>f.declaration.delegationSource='',
    f=>f.declaration.at='invalid',f=>f.declaration.scope='routing',f=>f.declaration.extra=true,
    f=>f.declaration.viaLimits.maxRemovedVias=0,f=>f.declaration.viaLimits.maxAddedVias=129,
    f=>f.declaration.viaLimits.maxAddedVias=1.5,f=>delete f.declaration.viaLimits.maxRemovedVias]){
    const f=fixture(t);mutate(f);f.seal();assert.throws(f.scope);
  }
});

test('ripup protocol accepts authorization objects but rejects invalid types',t=>{
  const f=fixture(t),request={schema:'pcb-interactive-action/v1',taskId:f.taskId,attemptId:'attempt-0001',
    operationId:'op-local-1',observedRevision:4,action:'ripup_local',parameters:f.parameters};
  assert.doesNotThrow(()=>validateActionRequest(request));
  for(const value of [null,[],false,'path'])assert.throws(()=>validateActionRequest({...request,
    parameters:{...f.parameters,repairAuthorization:value}}));
});
