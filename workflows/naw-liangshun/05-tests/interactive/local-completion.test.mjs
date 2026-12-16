import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {buildLocalPlan,verifyLocal} from '../../02-pcb-generator/assets/runtime/interactive/local.mjs';
import {localRepairParametersHash,localRepairScope} from '../../02-pcb-generator/assets/runtime/interactive/local-authorization.mjs';
import {geometryHash} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {sha256,stableStringify} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import {buildRules} from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';

function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-local-completion-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const segment=(x1,y1,x2,y2)=>({net:'RENAMED',layerId:1,x1,y1,x2,y2,widthMil:10});
  const board={copperLayers:2,outline:{bbox:{x0:0,y0:0,x1:1000,y1:1000}},components:[{ref:'IC_OTHER',pads:[
    {padNumber:'9',net:'RENAMED',layerId:1,x:100,y:100,hw:10,hh:10},
    {padNumber:'3',net:'RENAMED',layerId:1,x:300,y:100,hw:10,hh:10}]}],
    lines:[{id:'owned-stem',...segment(100,100,150,100)}],vias:[],pours:[]};
  const constraints={pcb:{layers:2,signalWidthMil:10,clearanceMil:8,edgeClearanceMil:20,groundNets:['RETURN']}};
  const parameters={net:'RENAMED',lineIds:['owned-stem'],viaIds:[],vias:[],
    x0:80,y0:80,x1:320,y1:220,widthMil:10,unit:'mil',
    segments:[segment(100,100,100,200),segment(100,200,300,200),segment(300,200,300,100)]};
  const state={revision:4,geometryHash:geometryHash(board),bindings:{constraintsSha256:sha256('bound constraints')},
    workflow:{stage:'ROUTING',currentReview:{reviewId:'review-X'},routingApproval:{approved:true,reviewId:'review-X'}}};
  const declaration={schema:'pcb-local-completion-authorization/v1',scope:'complete-unfinished-net',taskId:'completion-fixture',
    revision:4,geometryHash:state.geometryHash,constraintsSha256:state.bindings.constraintsSha256,reviewId:'review-X',
    net:'RENAMED',lineIds:parameters.lineIds,viaIds:[],parametersSha256:localRepairParametersHash(parameters),
    limits:{maxRemovedLines:4,maxAddedLines:6,maxAreaMil2:200000,maxRemovedVias:0,maxAddedVias:0},
    approved:true,approvedBy:'agent-under-user-delegation',source:'Current user request',
    userInstruction:'Continue routing with reversible local repairs',delegationSource:'Current user request',at:'2026-11-13T04:00:00Z'};
  const file=path.join(dir,'authorization.json');
  const f={taskId:'completion-fixture',revision:4,state,board,constraints,parameters,declaration,
    owned:new Set(['owned-stem']),unlocked:{lineIds:['owned-stem'],viaIds:[]}};
  f.seal=()=>{declaration.parametersSha256=localRepairParametersHash(parameters);
    const bytes=JSON.stringify(declaration);fs.writeFileSync(file,bytes);parameters.repairAuthorization={path:file,sha256:sha256(bytes)};};
  f.plan=()=>buildLocalPlan(board,constraints,parameters,f);
  f.scope=()=>localRepairScope(f);
  f.seal();return f;
}

test('explicit completion authorization completes an unfinished net without mutating inputs',t=>{
  const f=fixture(t),before=structuredClone(f.board),constraints=structuredClone(f.constraints),p=f.plan();
  assert.deepEqual(f.board,before);assert.deepEqual(f.constraints,constraints);
  assert.deepEqual(p.completion,{beforeGroupCount:2,afterGroupCount:1,padCount:2});
  assert.equal(p.repairAuthorization.declaration.scope,'complete-unfinished-net');
  const after={...f.board,lines:p.segments.map((s,i)=>({...s,id:'new-'+i}))};
  assert.equal(verifyLocal(f.board,after,p).ok,true);
  assert.equal(verifyLocal(f.board,{...after,lines:after.lines.slice(0,2)},p).ok,false);
  assert.equal(verifyLocal(f.board,f.board,p,{rollback:true}).ok,true);
});

test('unfinished completion has no implicit limits or unlock exemption',t=>{
  const f=fixture(t);delete f.parameters.repairAuthorization;assert.throws(f.plan,/finite explicit/);
  f.seal();f.unlocked.lineIds=[];assert.throws(f.plan,/未锁定/);
  f.unlocked.lineIds=['owned-stem'];f.owned.clear();assert.throws(f.plan,/归属/);
});

test('completion rejects incomplete final connectivity, floating copper and ground',t=>{
  for(const mutate of [f=>f.parameters.segments.pop(),
    f=>f.parameters.segments.push({net:'RENAMED',layerId:1,x1:200,y1:150,x2:250,y2:150,widthMil:10}),
    f=>f.constraints.pcb.groundNets.push('RENAMED')]) {
    const f=fixture(t);mutate(f);f.seal();assert.throws(f.plan);
  }
});

test('completion retains current versions, approval and exact replacement bindings',t=>{
  for(const mutate of [f=>f.state.revision++,f=>f.state.workflow.routingApproval.approved=false,
    f=>f.state.workflow.currentReview.reviewId='other',f=>f.state.geometryHash='a'.repeat(64),
    f=>f.parameters.segments[0].x1++,f=>f.parameters.lineIds=['other'],f=>f.parameters.x0--]) {
    const f=fixture(t);mutate(f);assert.throws(f.scope);
  }
});

test('completion limits cannot enlarge any existing task budget',t=>{
  const f=fixture(t);f.constraints.pcb.localRepair={...f.declaration.limits};assert.doesNotThrow(f.plan);
  for(const key of Object.keys(f.declaration.limits)) {
    f.declaration.limits[key]++;f.seal();assert.throws(f.scope,/enlarge/);f.declaration.limits[key]--;
  }
});

test('completion rejects invalid budgets and declarations',t=>{
  for(const mutate of [f=>delete f.declaration.limits.maxRemovedVias,
    f=>f.declaration.limits.maxAddedLines=257,f=>f.declaration.limits.maxAreaMil2=Infinity,
    f=>f.declaration.limits.maxAddedVias=-1,f=>f.declaration.scope='routing',
    f=>f.declaration.approvedBy='agent',f=>f.declaration.userInstruction='',
    f=>f.declaration.delegationSource='',f=>f.declaration.extra=true]) {
    const f=fixture(t);mutate(f);f.seal();assert.throws(f.scope);
  }
});

test('completion does not authorize an already connected net',t=>{
  const f=fixture(t);f.board.lines[0].x2=300;f.state.geometryHash=geometryHash(f.board);
  f.declaration.geometryHash=f.state.geometryHash;f.seal();assert.throws(f.plan,/尚未连通/);
});

test('connected repair has a separate exact scope and keeps existing connectivity',t=>{
  const f=fixture(t);f.board.lines[0].x2=300;f.state.geometryHash=geometryHash(f.board);
  f.declaration.geometryHash=f.state.geometryHash;f.declaration.schema='pcb-local-connected-repair-authorization/v1';
  f.declaration.scope='preserve-connected-net';f.seal();assert.doesNotThrow(f.plan);
  f.parameters.segments.pop();f.seal();assert.throws(f.plan,/连通/);
  f.declaration.scope='complete-unfinished-net';f.seal();assert.throws(f.scope,/scope/);
});

test('transaction checks final exit coverage before vias, while preserving neighboring reservations',t=>{
  const f=fixture(t),r={...buildRules(f.constraints),signalFanout:true,groundAccess:false};
  const l={net:'RENAMED',layer:1,x1:100,y1:100,x2:100,y2:200,w:10};
  r.fanoutBinding={ok:true,layoutKey:sha256(stableStringify({outline:f.board.outline,copperLayers:f.board.copperLayers,
    components:f.board.components.map(c=>({ref:c.ref,x:c.x,y:c.y,rotationDeg:c.rotationDeg,layerId:c.layerId,pads:c.pads}))})),
    optionsKey:stableStringify({signalFanout:r.signalFanout,groundAccess:r.groundAccess,groundPour:r.groundPour}),
    plan:{enabled:true,stems:[{kind:'SIGNAL_STEM',net:'RENAMED',pad:'IC_OTHER:9',parts:[l]}]}};
  f.rules=r;assert.doesNotThrow(f.plan);
  f.parameters.vias=[{x:100,y:200,diameterMil:24,holeMil:12}];f.declaration.limits.maxAddedVias=1;f.seal();
  assert.doesNotThrow(f.plan);
  r.fanoutBinding.plan.stems.push({kind:'SIGNAL_STEM',net:'NEIGHBOR',pad:'IC_OTHER:8',
    parts:[{...l,net:'NEIGHBOR',x1:110,x2:110}]});
  assert.throws(f.plan,/检查/);r.fanoutBinding.plan.stems.pop();
  f.parameters.segments[0].x2=110;f.seal();assert.throws(f.plan,/出口/);
});

function topologyFixture(t){
  const f=fixture(t);
  f.board.lines[0].x2=300;
  f.board.components[0].pads.push({padNumber:'99',net:'RENAMED',layerId:1,x:600,y:100,hw:10,hh:10});
  f.state.geometryHash=geometryHash(f.board);f.declaration.geometryHash=f.state.geometryHash;
  f.declaration.schema='pcb-local-topology-repair-authorization/v1';
  f.declaration.scope='preserve-pad-partition';f.seal();return f;
}

test('unfinished local relief preserves exact pad groups and actual readback without claiming completion',t=>{
  const f=topologyFixture(t),before=structuredClone(f.board),p=f.plan();
  assert.equal(p.completion,undefined);assert.equal(p.topology.padGroups.length,2);
  assert.deepEqual(f.board,before);
  const after={...f.board,lines:p.segments.map((s,i)=>({...s,id:'relief-'+i}))};
  assert.equal(verifyLocal(f.board,after,p).ok,true);
  assert.equal(verifyLocal(f.board,f.board,p,{rollback:true}).ok,true);
  assert.equal(verifyLocal(f.board,{...after,lines:after.lines.slice(0,2)},p).ok,false);
});

test('unfinished local relief rejects disconnects, joined groups, floating copper and connected nets',t=>{
  for(const mutate of [f=>f.parameters.segments.pop(),
    f=>{f.parameters.x1=620;f.parameters.segments.push({net:'RENAMED',layerId:1,x1:300,y1:100,x2:600,y2:100,widthMil:10});},
    f=>f.parameters.segments.push({net:'RENAMED',layerId:1,x1:150,y1:150,x2:200,y2:150,widthMil:10}),
    f=>{f.board.components[0].pads.pop();f.state.geometryHash=geometryHash(f.board);f.declaration.geometryHash=f.state.geometryHash;}]){
    const f=topologyFixture(t);mutate(f);f.seal();assert.throws(f.plan,/分组|连通/);
  }
});

test('unfinished local relief retains ownership, scope, bounds, clearance and approved geometry gates',t=>{
  for(const mutate of [f=>f.unlocked.lineIds=[],f=>f.owned.clear(),
    f=>f.declaration.scope='complete-unfinished-net',f=>f.declaration.limits.maxAddedLines=1,
    f=>f.parameters.x0=120,
    f=>{f.board.lines.push({id:'other-net',net:'OBSTACLE',layerId:1,x1:200,y1:180,x2:200,y2:220,widthMil:10});
      f.state.geometryHash=geometryHash(f.board);f.declaration.geometryHash=f.state.geometryHash;},
    f=>f.state.workflow.routingApproval.approved=false]){
    const f=topologyFixture(t);mutate(f);f.seal();assert.throws(f.plan);
  }
});

test('unfinished subset relief protects unselected same-net copper',t=>{
  const f=topologyFixture(t);
  f.board.lines[0].x2=200;
  f.board.lines.push({...f.board.lines[0],id:'protected-tail',x1:200,x2:300});
  f.parameters.preserveUnselectedLines=true;
  f.parameters.segments=[{net:'RENAMED',layerId:1,x1:100,y1:100,x2:150,y2:150,widthMil:10},
    {net:'RENAMED',layerId:1,x1:150,y1:150,x2:200,y2:100,widthMil:10}];
  f.state.geometryHash=geometryHash(f.board);f.declaration.geometryHash=f.state.geometryHash;f.seal();
  const p=f.plan(),after={...f.board,lines:[...p.protectedNetLines,...p.segments.map((s,i)=>({...s,id:'new-'+i}))]};
  assert.equal(p.protectedNetLines.length,1);assert.equal(verifyLocal(f.board,after,p).ok,true);
  const bad=structuredClone(after);bad.lines[0].id='changed';assert.equal(verifyLocal(f.board,bad,p).ok,false);
});
