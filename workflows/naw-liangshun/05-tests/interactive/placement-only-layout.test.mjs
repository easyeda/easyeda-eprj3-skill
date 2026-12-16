import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {nativePcbGeometry} from '../../02-pcb-generator/assets/runtime/scripts/pcb-native-geometry.mjs';
import {nativeCopperOutline} from '../../02-pcb-generator/assets/runtime/scripts/pcb-copper-boundary.mjs';
import {parseSimpleOutline} from '../../02-pcb-generator/assets/runtime/scripts/pcb-simple-outline.mjs';
import {predictPlacementGeometry,verifyLayout} from '../../02-pcb-generator/assets/runtime/workflow/lib/layout-only.mjs';
import {nativePlacementNodes,geometryBox} from '../../02-pcb-generator/assets/runtime/workflow/lib/placement-geometry.mjs';
import {bindPlacementProjectRules,verifyIncrementalPlacement,verifyPlacementNativeApplication,verifyProjectNative} from '../../02-pcb-generator/assets/runtime/interactive/layout.mjs';
import {assertPlacementOnlyAction,executeAction} from '../../02-pcb-generator/assets/runtime/interactive/executor.mjs';
import {acceptsPlacementRecoveryProof} from '../../02-pcb-generator/assets/runtime/interactive/recovery.mjs';
import {buildRules} from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';
import {placementOnlyDeclaration} from '../../02-pcb-generator/assets/runtime/interactive/placement-only.mjs';
import {sha256} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import {ensureTaskDirs,taskDirs,writeState,readOperations,geometryHash} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {withCliTransport} from '../../02-pcb-generator/assets/runtime/workflow/lib/lceda.mjs';

const fixtureDir=new URL('../fixtures/placement-native/concave-import-bootstrap/',import.meta.url);
const main=raw=>raw.docs.find(doc=>doc.docType==='PCB');

test('placement-only recovery accepts a successful deferred-thickness native proof', () => {
  assert.equal(acceptsPlacementRecoveryProof({ ok: true, status: 'PLACEMENT_ONLY_NOT_VERIFIED', strictOk: false,
    project: { scopeStatus: 'PLACEMENT_ONLY_NOT_VERIFIED', strictOk: false } }), true);
  assert.equal(acceptsPlacementRecoveryProof({ ok: true, status: 'PASS' }), true);
  assert.equal(acceptsPlacementRecoveryProof({ ok: false, status: 'PLACEMENT_ONLY_NOT_VERIFIED' }), false);
  assert.equal(acceptsPlacementRecoveryProof({ status: 'PASS' }), false);
});

const rectangle=[0,0,'L',3000,0,3000,2000,0,2000,0,0];
const pose={x:1500,y:600,rotation:90,layer:1};
const request={action:'move_component',target:{ref:'R1'},parameters:{x:pose.x,y:pose.y,rotationDeg:pose.rotation,layerId:1}};
let serial=0;
function fixture(t){
  const taskId='test-placement-only-layout-'+process.pid+'-'+serial++;
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-placement-only-layout-'));
  const source=JSON.parse(fs.readFileSync(new URL('source-contract.json',fixtureDir),'utf8'));
  let raw=nativePcbGeometry(new URL('PCB1.epcb2',fixtureDir));
  main(raw).recs.find(rec=>rec.type==='POLY'&&rec.body.layerId===11).body.path=rectangle;
  raw=predictPlacementGeometry(raw,Object.fromEntries(['C1','C2','R1','R2','R3','R4'].map((ref,index)=>[ref,
    {x:300+(index%3)*500,y:300+Math.floor(index/3)*600,rotation:0,layer:1}])));
  raw.outline=parseSimpleOutline(nativeCopperOutline(raw));
  const physical=main(raw).recs.filter(rec=>rec.type==='LAYER_PHYS').map(rec=>{
    const layerId=rec.idParsed[1],layerType=main(raw).recs.find(item=>item.type==='LAYER'&&item.body.layerId===layerId).body.layerType;
    return {layerId,layerType,kind:[1,2].includes(layerId)?'copper':layerId===361?'dielectric':'other',
      thickness:rec.body.thickness,zIndex:rec.body.zIndex};
  });
  raw.nativeStackup={source:'PCB_Layer.getStackup',unit:'mil',layers:physical,totalThickness:physical.reduce((sum,row)=>sum+row.thickness,0)};
  const file=path.join(dir,'authorization.json'),boardThickness={unit:'mm',totalThickness:.8,basis:'all-physical-layers',source:'Original project requirement; process remains pending'};
  const auth={schema:'pcb-placement-only-authorization/v1',taskId,source:'Explicit user authorization for placement-only stage repair',scope:'placement-only',deferredRules:['BOARD_THICKNESS'],boardThickness};
  fs.writeFileSync(file,JSON.stringify(auth));
  const pcb={layers:2,outline:rectangle,layoutOnly:true,connectors:[],boardThickness,
    placementOnly:{authorizationFile:file,authorizationSha256:sha256(fs.readFileSync(file))}};
  const circuit={...source,interactiveTaskId:taskId,pcb},coordSources=Object.fromEntries(source.components.map(c=>[c.ref,'user_preferred']));
  const d=ensureTaskDirs(taskId);
  t.after(()=>{
    assert.ok(dir.startsWith(path.join(os.tmpdir(),'pcb-placement-only-layout-')));
    assert.ok(d.base.startsWith(path.resolve('runtime/interactive')+path.sep));
    fs.rmSync(dir,{recursive:true,force:true});fs.rmSync(d.base,{recursive:true,force:true});
  });
  return {taskId,dir,file,auth,raw,pcb,circuit,source,coordSources,d};
}
function boardFor(raw){
  return {outline:nativeCopperOutline(raw),copperLayers:2,readIntegrity:{complete:true},nativeStackup:raw.nativeStackup,
    lines:[],vias:[],pours:[],solidFills:[],components:main(raw).recs.filter(rec=>rec.type==='COMPONENT').map(rec=>({
      componentId:rec.id,ref:rec.body.attrs.Designator,x:rec.body.x,y:rec.body.y,rotationDeg:rec.body.angle,layerId:rec.body.layerId,
      pads:raw.pads.filter(p=>p.ref===rec.body.attrs.Designator).map(p=>({padNumber:String(p.num),net:p.net,x:p.rx??p.x,y:p.ry??p.y,
        w:p.hw*2,h:p.hh*2,hw:p.hw,hh:p.hh,rotationDeg:p.ang,layerId:p.layer,through:p.through}))}))};
}
function nativeProof(f,{raw=f.raw,after=predictPlacementGeometry(raw,{R1:pose}),beforeBoard=boardFor(raw),afterBoard=boardFor(after),circuit=f.circuit}={}){
  return verifyPlacementNativeApplication(raw,after,circuit,request,{coordSources:f.coordSources,beforeBoard,afterBoard,taskId:f.taskId});
}
function placement(f){
  return bindPlacementProjectRules(buildRules(f.circuit),f.raw,f.circuit,boardFor(f.raw),{coordSources:f.coordSources,taskId:f.taskId}).placementProjectCheck('R1',pose);
}
function saveNative(file,raw){
  const row=(type,id,body)=>JSON.stringify({type,id})+'||'+JSON.stringify(body)+'|\n';
  fs.writeFileSync(file,raw.docs.map(doc=>row('DOCHEAD','DOCHEAD',doc.meta)+doc.recs.map(rec=>row(rec.type,rec.id,rec.body)).join('')).join(''));
}
function persist(f,raw=f.raw,{coordSources=f.coordSources}={}){
  const nativeDir=path.join(f.dir,'pcb');fs.mkdirSync(nativeDir,{recursive:true});
  saveNative(path.join(nativeDir,'PCB1.epcb2'),raw);
  fs.writeFileSync(path.join(f.d.evidenceDir,'source-contract.json'),JSON.stringify(f.source));
  const projectPath=path.join(f.dir,'fixture.eprj3'),uuid=main(raw).meta.uuid;
  fs.writeFileSync(projectPath,JSON.stringify({profile:{schematics:{sch:{uuid:'sch'}},boards:{},pcbs:{[uuid]:{uuid}}}}));
  const state={status:'READY',revision:0,attemptId:'fixture-attempt',authoringMode:'ai-single-object',coordSources,
    geometryHash:geometryHash(boardFor(raw)),bindings:{projectPath,targetDir:f.dir,placementOnly:placementOnlyDeclaration(f.pcb,{taskId:f.taskId})}};
  writeState(f.taskId,state);return state;
}
function gapBaseline(f,gap=32){
  let raw=predictPlacementGeometry(f.raw,{C1:{x:300,y:300,rotation:0,layer:1},C2:{x:600,y:300,rotation:0,layer:1}});
  const nodes=nativePlacementNodes(raw,f.circuit),a=nodes.find(n=>n.ref==='C1'),b=nodes.find(n=>n.ref==='C2');
  raw=predictPlacementGeometry(raw,{C2:{x:b.x+geometryBox(a.geometry,a).x1+gap-geometryBox(b.geometry,b).x0,y:b.y,rotation:0,layer:1}});
  f.raw=raw;return raw;
}

test('authorized single placement keeps thickness FAIL and scope while native geometry and pose are checked',t=>{
  const f=fixture(t),original=JSON.stringify(f.pcb),pre=placement(f),proof=nativeProof(f);
  assert.equal(pre.ok,true,JSON.stringify(pre));assert.equal(proof.ok,true,JSON.stringify(proof));
  assert.equal(proof.status,'PLACEMENT_ONLY_NOT_VERIFIED');assert.equal(proof.strictOk,false);
  assert.equal(proof.fullLayoutVerified,false);assert.equal(proof.project.strictOk,false);
  assert.ok(proof.project.checks.some(check=>check.rule==='BOARD_THICKNESS'&&check.status==='FAIL'));
  assert.ok(proof.pending.some(check=>check.rule==='PLACEMENT_ONLY_DEFERRED_BOARD_THICKNESS'));
  assert.equal(JSON.stringify(f.pcb),original);
});

test('missing authorization and non-layout scope remain strict',t=>{
  const f=fixture(t);delete f.pcb.placementOnly;
  assert.equal(placement(f).ok,false);assert.equal(nativeProof(f).ok,false);
  const g=fixture(t);g.pcb.layoutOnly=false;
  assert.equal(placement(g).ok,false);assert.equal(nativeProof(g).ok,false);
});

test('old positive manual gaps remain pending without lowering the 40mil target rule',t=>{
  const f=fixture(t);gapBaseline(f);
  const proof=nativeProof(f);assert.equal(proof.ok,true,JSON.stringify(proof));
  const pending=proof.pending.find(item=>item.rule==='UNCHANGED_USER_PREFERRED_GAP');
  assert.ok(pending);assert.ok(Math.abs(pending.actualDistanceMil-32)<1e-7);assert.equal(pending.requiredMil,40);
  assert.equal(pending.improvementMil,0);assert.equal(proof.incremental.manualGapProgress.beforeCount,1);
  assert.equal(proof.incremental.manualGapProgress.remainingCount,1);assert.equal(proof.incremental.manualGapProgress.resolvedCount,0);
  const after=predictPlacementGeometry(f.raw,{R1:{x:500,y:300,rotation:0,layer:1}});
  assert.equal(verifyIncrementalPlacement(f.raw,after,f.circuit,'R1',{coordSources:f.coordSources,board:boardFor(after)}).ok,false);
});

test('actual overlaps and protected changes cannot be deferred as manual gaps',t=>{
  const f=fixture(t);gapBaseline(f,-5);assert.equal(nativeProof(f).ok,false);
  const g=fixture(t);gapBaseline(g);
  const c2=main(g.raw).recs.find(rec=>rec.type==='COMPONENT'&&rec.body.attrs.Designator==='C2').body;
  const after=predictPlacementGeometry(g.raw,{R1:pose,C2:{x:c2.x-1,y:c2.y,rotation:0,layer:1}});
  const proof=nativeProof(g,{after});assert.equal(proof.ok,false);
  assert.ok(proof.incremental.violations.some(item=>item.rule==='PROTECTED_PLACEMENT'));
});

test('untouched nonnegative board-edge baseline is pending, including fixed interfaces, but outside stays hard',t=>{
  const f=fixture(t),node=nativePlacementNodes(f.raw,f.circuit).find(n=>n.ref==='C1');
  const x=node.x-geometryBox(node.geometry,node).x0;
  f.raw=predictPlacementGeometry(f.raw,{C1:{x,y:300,rotation:0,layer:1}});
  f.pcb.lockedRefs=['C1'];f.pcb.positions={C1:[x,300]};f.pcb.rotations={C1:0};
  const proof=nativeProof(f);assert.equal(proof.ok,true,JSON.stringify(proof));
  const pending=proof.pending.find(item=>item.rule==='UNCHANGED_USER_PREFERRED_BOARD_EDGE');
  assert.ok(pending);assert.ok(Math.abs(pending.actualInsetMil)<1e-7);assert.equal(pending.requiredMil,12);
  assert.equal(proof.incremental.manualBoundaryProgress.beforeCount,1);
  f.raw=predictPlacementGeometry(f.raw,{C1:{x:x-1,y:300,rotation:0,layer:1}});
  f.pcb.positions.C1=[x-1,300];assert.equal(nativeProof(f).ok,false);
});

test('other hard constraints, identity and incomplete or copper readback never inherit the thickness scope',t=>{
  for(const modify of [f=>{f.pcb.placementRegions=[{id:'required',refs:['R1'],mode:'hard',bounds:{x0:100,y0:100,x1:500,y1:500}}];},
    f=>{f.pcb.lockedRefs=['R1'];f.pcb.positions={R1:[1300,300]};},f=>{f.circuit.components.pop();},
    f=>{f.pcb.componentLayers={R1:2};}]){
    const f=fixture(t);modify(f);assert.equal(nativeProof(f).ok,false);
  }
  for(const key of ['beforeBoard','afterBoard']){
    const f=fixture(t),after=predictPlacementGeometry(f.raw,{R1:pose}),board=boardFor(key==='beforeBoard'?f.raw:after);
    board.readIntegrity.complete=false;assert.equal(nativeProof(f,{after,[key]:board}).ok,false);
    board.readIntegrity.complete=true;board.lines=[{id:'unexpected'}];assert.equal(nativeProof(f,{after,[key]:board}).ok,false);
  }
  const f=fixture(t),after=predictPlacementGeometry(f.raw,{R1:pose}),board=boardFor(after);
  board.components.find(component=>component.ref==='R1').x+=1;assert.equal(nativeProof(f,{after,afterBoard:board}).ok,false);
});

test('cold layout accepts selected rotation after agent_choice but keeps locked rotation and full PCB strict',t=>{
  const f=fixture(t),after=predictPlacementGeometry(f.raw,{R1:pose});
  f.pcb.positions={R1:[1300,300]};f.pcb.rotations={R1:0};
  persist(f,after,{coordSources:{...f.coordSources,R1:'agent_choice'}});
  const layout=verifyProjectNative(f.taskId,boardFor(after),{pcb:f.pcb},{layoutOnly:true});
  assert.equal(layout.status,'PLACEMENT_ONLY_NOT_VERIFIED',JSON.stringify(layout));
  assert.equal(layout.checks.some(check=>check.rule==='DECLARED_ROTATION:R1'),false);
  assert.equal(verifyProjectNative(f.taskId,boardFor(after),{pcb:f.pcb},{layoutOnly:false}).status,'FAIL');
  f.pcb.lockedRefs=['R1'];f.pcb.positions.R1=[pose.x,pose.y];
  const fixed=verifyProjectNative(f.taskId,boardFor(after),{pcb:f.pcb},{layoutOnly:true});
  assert.equal(fixed.status,'FAIL');assert.ok(fixed.checks.some(check=>check.rule==='DECLARED_ROTATION:R1'&&check.status==='FAIL'));
});

test('executor scope guard rejects every non-single placement and retains markers after declaration removal',t=>{
  const f=fixture(t),state=persist(f),board=boardFor(f.raw);
  assert.ok(assertPlacementOnlyAction(f.taskId,request,{pcb:f.pcb},state,{board}));
  for(const action of ['create_segment','create_via','connect_path','replace_copper','apply_pours','finish_copper','repair_ground_access',
    'restore_route_partial','plan_layout','apply_layout','plan_route','apply_route','finalize','unknown'])
    assert.throws(()=>assertPlacementOnlyAction(f.taskId,{action},{pcb:f.pcb},state,{board}));
  const removed={...f.pcb};delete removed.placementOnly;
  for(const action of ['move_component','create_segment'])assert.throws(()=>assertPlacementOnlyAction(f.taskId,{action},{pcb:removed},state));
  const changed=structuredClone(state);changed.bindings.placementOnly.source='changed';
  assert.throws(()=>assertPlacementOnlyAction(f.taskId,request,{pcb:f.pcb},changed));
  assert.equal(assertPlacementOnlyAction(f.taskId,{action:'create_segment'},{},{bindings:{}}),null);
});

test('bad authorization bytes, task identity and changed thickness reject before any native call or prepare',async t=>{
  for(const modify of [f=>fs.appendFileSync(f.file,' '),f=>fs.unlinkSync(f.file),f=>{f.pcb.boardThickness={...f.pcb.boardThickness,totalThickness:1};},
    f=>{f.auth.taskId='another-task';fs.writeFileSync(f.file,JSON.stringify(f.auth));f.pcb.placementOnly.authorizationSha256=sha256(fs.readFileSync(f.file));}]){
    const f=fixture(t),state=persist(f);modify(f);let calls=0;
    const result=await withCliTransport({execute:async()=>{calls++;throw Error('Native calls prohibited');}},()=>executeAction(f.taskId,
      {...request,taskId:f.taskId,operationId:'invalid-auth',observedRevision:0,attemptId:state.attemptId},{constraints:{pcb:f.pcb}}));
    assert.equal(result.status,'REJECTED',JSON.stringify(result));assert.equal(calls,0);
    assert.equal(readOperations(f.taskId).some(item=>['prepare','geometry-dispatch'].includes(item.kind)),false);
  }
});
