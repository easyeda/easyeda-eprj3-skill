import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {buildGroundPlan,loadGroundPlan} from '../../02-pcb-generator/assets/runtime/interactive/ground.mjs';
import {groundPlannerGeometry} from '../../02-pcb-generator/assets/runtime/interactive/ground.mjs';
import {refreshGroundReservations} from '../../02-pcb-generator/assets/runtime/interactive/ground-refresh.mjs';
import {groundBindingFixture} from './ground-binding-fixture.mjs';
import {cachedFanoutRules} from '../../02-pcb-generator/assets/runtime/interactive/fanout-cache.mjs';
import {ensureTaskDirs,writeState,writeJson,geometryHash,physicalHash} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {projectCircuit} from '../../02-pcb-generator/assets/runtime/interactive/layout.mjs';
import {sha256,stableStringify,actionRequestHash} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import {bindAppliedGroundReservations} from '../../02-pcb-generator/assets/runtime/interactive/local.mjs';
import {bindFanoutRules,fanoutChecks} from '../../02-pcb-generator/assets/runtime/interactive/fanout.mjs';
import {buildRules} from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';

const outline=[0,0,'L',1000,0,1000,1000,0,1000,0,0];
const constraints={pcb:{layers:2,outline,gndByPour:true,groundNets:['RETURN'],signalWidthMil:8,clearanceMil:6,edgeClearanceMil:12,
  groundAccess:{widthMil:8,minExtensionMil:24,maxExtensionMil:80,stepMil:8},
  groundPour:{net:'RETURN',layers:[1,2],insetMil:20,viaDiameterMil:25.6,viaHoleMil:12.6,accessWidthMil:8,minExtensionMil:24,maxExtensionMil:80,stepMil:8}}};
function fixture(){
  const board={project:{pcbUuid:'refresh-fixture'},copperLayers:2,outline:{path:outline},components:[{componentId:'one',ref:'P',x:400,y:400,rotationDeg:0,layerId:1,pads:[
    {padNumber:'1',net:'RETURN',x:400,y:400,w:20,h:10,hw:10,hh:5,rotationDeg:0,layerId:1},
    {padNumber:'2',net:'RETURN',x:700,y:700,w:20,h:10,hw:10,hh:5,rotationDeg:0,layerId:1}]}],
    lines:[],vias:[],pours:[],solidFills:[],readIntegrity:{complete:true},nativeGroundRules:{defaultsOnly:true,copperClearanceMil:10},
    nativeHoleRules:{supported:true,holeClearanceMil:0.3/0.0254}};
  const bound=groundBindingFixture(board,constraints),v=bound.rules.fanoutBinding.groundAccessPlan.vias[0];
  board.vias.push({id:'block',net:'SIGNAL',x:v.x+35,y:v.y,diameterMil:24,holeMil:12});
  const scope={originalSignature:bound.rules.fanoutBinding.groundAccessPlan.signature,padKeys:['P:1']};
  return {board,...bound,scope};
}
const build=(f,scope=f.scope)=>buildGroundPlan(f.board,constraints,{taskId:'refresh-test',revision:5,net:'RETURN',rules:f.rules,reservationRefresh:scope,reviewId:'review-current'});

test('explicit obstructed-only refresh preserves physical copper and every valid reservation',()=>{
  const f=fixture(),before=stableStringify(f.board),original=stableStringify(f.rules.fanoutBinding);
  assert.throws(()=>build(f,null),/禁止重规划替换/);
  const p=build(f),kept=f.rules.fanoutBinding.groundAccessPlan.access.find(a=>a.pad==='P:2');
  assert.equal(stableStringify(f.board),before);assert.equal(stableStringify(f.rules.fanoutBinding),original);
  assert.equal(p.reservationRefresh.originalSignature,f.scope.originalSignature);
  assert.ok(p.vias.some(v=>v.x===kept.via.x&&v.y===kept.via.y));
  assert.notEqual(p.reservationBinding.signature,f.scope.originalSignature);
});

test('refresh refuses missing, extra, duplicate, stale-signature, malformed and structural scopes',()=>{
  const f=fixture();
  for(const padKeys of [[],['P:2'],['P:1','P:2'],['P:1','P:1'],['missing']])
    assert.throws(()=>build(f,{...f.scope,padKeys}),/refresh/);
  assert.throws(()=>build(f,{...f.scope,originalSignature:'0'.repeat(64)}),/signature/);
  assert.throws(()=>build(f,{...f.scope,hidden:true}),/scope/);
  const bad=fixture();bad.rules.fanoutBinding.groundAccessPlan.access[0].parts[0].x1++;
  assert.throws(()=>build(bad),/签名|signature/);
  const clean=fixture();clean.board.vias=[];assert.throws(()=>build(clean),/only current/);
});

test('a footprint boundary entering a landing halo is not a current-copper refresh',()=>{
  const f=fixture(),v=f.rules.fanoutBinding.groundAccessPlan.vias[0];f.board.vias=[];
  f.board.footprintBoundaries={ok:true,unit:'mil',items:[{id:'connector-edge',segments:[{x1:v.x+25,y1:v.y-25,x2:v.x+25,y2:v.y+25}]}]};
  const args=groundPlannerGeometry(f.board,constraints,'RETURN');
  assert.throws(()=>refreshGroundReservations(f.rules.fanoutBinding.groundAccessPlan,args,f.scope),/without current copper/);
});

test('saved refresh rechecks current approval, original cache and deterministic replacement geometry',async t=>{
  const taskId='test-refresh-'+process.pid,d=ensureTaskDirs(taskId),f=fixture();
  t.after(()=>{const target=path.resolve(d.base),root=path.resolve('runtime/interactive')+path.sep;
    if(!target.startsWith(root))throw Error('unsafe cleanup');fs.rmSync(target,{recursive:true,force:true});});
  const state={revision:5,geometryHash:geometryHash(f.board),workflow:{stage:'ROUTING',currentReview:{reviewId:'review-current'},routingApproval:{approved:true,reviewId:'review-current'}}};
  writeState(taskId,state);writeJson(path.join(d.evidenceDir,'source-contract.json'),{components:f.circuit.components,nets:f.circuit.nets});
  const circuit=projectCircuit(taskId,constraints),cached=await cachedFanoutRules({taskId,board:f.board,rules:f.rules,circuit,
    file:path.join(d.candidatesDir,'native-fanout-cache.json'),acquireNative:async()=>f.raw});
  const p=buildGroundPlan(f.board,constraints,{taskId,revision:5,net:'RETURN',rules:cached.rules,reservationRefresh:f.scope,reviewId:'review-current'});
  writeJson(path.join(d.candidatesDir,'ground-'+p.planHash+'.json'),p);
  assert.equal(loadGroundPlan(taskId,p.planHash,f.board,constraints).planHash,p.planHash);
  const changed=structuredClone(p);changed.vias[0].x++;const {planHash,...body}=changed;changed.planHash=sha256(stableStringify(body));
  writeJson(path.join(d.candidatesDir,'ground-'+changed.planHash+'.json'),changed);
  assert.throws(()=>loadGroundPlan(taskId,changed.planHash,f.board,constraints),/重算/);
  writeState(taskId,{...state,revision:6});assert.throws(()=>loadGroundPlan(taskId,p.planHash,f.board,constraints),/过期/);
  writeState(taskId,{...state,workflow:{...state.workflow,routingApproval:{approved:false}}});
  assert.throws(()=>loadGroundPlan(taskId,p.planHash,f.board,constraints),/审阅绑定/);
});

function appliedFixture(){
  const f=fixture(),plan=build(f),board=structuredClone(f.board);
  const viaIds=plan.vias.map((v,i)=>'ground-'+i),pourIds=plan.layers.map(l=>'pour-'+l);
  board.vias.push(...plan.vias.map((v,i)=>({...v,id:viaIds[i]})));
  board.pours=plan.layers.map((layerId,i)=>({id:pourIds[i],net:plan.net,layerId,polygon:plan.polygon,fillCount:1}));
  const request={taskId:plan.taskId,operationId:'ground-op',observedRevision:5,action:'apply_pours',parameters:{planHash:plan.planHash}};
  const prep={kind:'prepare',operationId:request.operationId,requestHash:actionRequestHash(request),observedRevision:5,
    beforeEvidence:'before.json',beforePhysicalHash:physicalHash(f.board),beforeGeometryHash:geometryHash(f.board)};
  const commit={kind:'commit',operationId:request.operationId,requestHash:prep.requestHash,action:'apply_pours',committedRevision:6,
    diff:{planHash:plan.planHash,createdViaIds:viaIds,createdPourIds:pourIds}};
  const evidence={board:f.board,request,groundPlan:plan};
  return {taskId:plan.taskId,board,constraints,raw:f.raw,circuit:f.circuit,
    rules:bindFanoutRules(board,buildRules(constraints),f.raw,f.circuit),ops:[prep,commit],
    readPlan:()=>plan,readBefore:()=>evidence,plan,evidence};
}
test('poured local repair restores the committed refreshed reservations and still protects landing space',()=>{
  const f=appliedFixture(),original=f.rules.fanoutBinding.groundAccessPlan.signature;
  const rules=bindAppliedGroundReservations(f),access=rules.fanoutBinding.groundAccessPlan;
  assert.equal(access.signature,f.plan.reservationBinding.signature);
  assert.notEqual(access.signature,original);
  assert.equal(rules.fanoutBinding.appliedGroundPlanHash,f.plan.planHash);
  const v=access.access.find(a=>a.pad==='P:1').via;
  const blocked=fanoutChecks(f.board,{net:'SIGNAL',x:v.x,y:v.y,diameterMil:24,holeMil:12},rules,{via:true});
  assert.ok(blocked.some(c=>c.rule==='GROUND_ACCESS_RESERVATION'&&c.status==='FAIL'));
  assert.equal(f.rules.fanoutBinding.groundAccessPlan.signature,original);
});
test('poured local repair rejects missing provenance, changed task, constraints, layout, source evidence and actual ground copper',()=>{
  for(const mutate of [
    f=>f.ops.pop(),f=>f.ops.push({...f.ops[1]}),f=>f.ops[0].requestHash='other',
    f=>f.ops[1].diff.planHash='0'.repeat(64),f=>f.taskId='other',
    f=>f.constraints=structuredClone({...constraints,pcb:{...constraints.pcb,clearanceMil:7}}),
    f=>f.evidence.board.components[0].pads[0].x++,
    f=>f.evidence.request.parameters.planHash='0'.repeat(64),
    f=>f.plan.vias[0].x++,f=>f.plan.reservationRefresh.padKeys=['P:2'],
    f=>f.board.vias.find(v=>v.net==='RETURN').x++,f=>f.board.vias.find(v=>v.net==='RETURN').id='other',
    f=>f.board.pours[0].polygon=structuredClone(f.board.pours[0].polygon).map((x,i)=>i===0?x+1:x),
    f=>{f.board.components[0].x++;f.rules=bindFanoutRules(f.board,buildRules(constraints),f.raw,f.circuit);},
    f=>f.ops.push({kind:'commit',action:'repair_ground_access'})]) {
    const f=appliedFixture();mutate(f);assert.throws(()=>bindAppliedGroundReservations(f));
  }
});
test('poured local repair tolerates API pad enumeration order but rejects changed layout fields',()=>{
  const f=appliedFixture();f.board.components[0].pads.reverse();
  f.rules=bindFanoutRules(f.board,buildRules(constraints),f.raw,f.circuit);
  assert.notEqual(f.rules.fanoutBinding.layoutKey,f.plan.reservationBinding.layoutKey);
  const bound=bindAppliedGroundReservations(f);
  assert.equal(bound.fanoutBinding.layoutKey,f.rules.fanoutBinding.layoutKey);
  assert.equal(bound.fanoutBinding.groundAccessPlan.signature,f.plan.reservationBinding.signature);
  for(const mutate of [x=>x.board.components[0].pads[0].x+=.0001,
    x=>x.board.components[0].pads[0].net='OTHER',x=>x.board.components[0].rotationDeg=1,
    x=>x.board.components[0].layerId=2,x=>x.board.components[0].ref='OTHER']){
    const changed=appliedFixture();changed.board.components[0].pads.reverse();mutate(changed);
    changed.rules=bindFanoutRules(changed.board,buildRules(constraints),changed.raw,changed.circuit);
    assert.throws(()=>bindAppliedGroundReservations(changed));
  }
});
