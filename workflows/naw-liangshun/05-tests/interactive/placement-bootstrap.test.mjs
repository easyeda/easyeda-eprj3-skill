import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import {nativePcbGeometry} from '../../02-pcb-generator/assets/runtime/scripts/pcb-native-geometry.mjs';
import {parseSimpleOutline} from '../../02-pcb-generator/assets/runtime/scripts/pcb-simple-outline.mjs';
import {nativeCopperOutline} from '../../02-pcb-generator/assets/runtime/scripts/pcb-copper-boundary.mjs';
import {predictPlacementGeometry,verifyLayout} from '../../02-pcb-generator/assets/runtime/workflow/lib/layout-only.mjs';
import {verifyProjectConstraints} from '../../02-pcb-generator/assets/runtime/workflow/lib/project-constraints.mjs';
import {bindPlacementProjectRules,verifyIncrementalPlacement,verifyPlacementNativeApplication,nativePlacementView} from '../../02-pcb-generator/assets/runtime/interactive/layout.mjs';
import {buildRules,checkPlacement} from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';
import {assertAuthoringLayoutComplete} from '../../02-pcb-generator/assets/runtime/interactive/stages.mjs';

const fixtureUrl=new URL('../fixtures/placement-native/concave-import-bootstrap/',import.meta.url);
const fixture=()=>{
  const raw=nativePcbGeometry(new URL('PCB1.epcb2',fixtureUrl));
  // readBoundNative attaches this parsed object in the real CLI path.
  raw.outline=parseSimpleOutline(nativeCopperOutline(raw));
  const circuit=JSON.parse(fs.readFileSync(new URL('source-contract.json',fixtureUrl),'utf8'));circuit.pcb.layoutOnly=true;
  const coordSources=Object.fromEntries(circuit.components.map(c=>[c.ref,'generated_seed']));
  return {raw,circuit,coordSources};
};
const pose={x:260,y:330,rotation:0,layer:1};
const boardFor=raw=>({outline:raw.outline,lines:[],vias:[],pours:[],copperLayers:2,readIntegrity:{complete:true},
  components:raw.docs.find(d=>d.docType==='PCB').recs.filter(r=>r.type==='COMPONENT').map(r=>({componentId:r.id,ref:r.body.attrs.Designator,x:r.body.x,y:r.body.y,rotationDeg:r.body.angle,layerId:r.body.layerId,
    pads:raw.pads.filter(p=>p.ref===r.body.attrs.Designator).map(p=>({padNumber:String(p.num),net:p.net,x:p.rx??p.x,y:p.ry??p.y,w:p.hw*2,h:p.hh*2,hw:p.hw,hh:p.hh,rotationDeg:p.ang,layerId:p.layer,through:p.through}))}))});

test('captured native bootstrap fixture is immutable and keeps exact input hashes',()=>{
  const manifest=JSON.parse(fs.readFileSync(new URL('manifest.json',fixtureUrl),'utf8'));
  for(const file of manifest.files){const bytes=fs.readFileSync(new URL(file.file,fixtureUrl));assert.equal(bytes.length,file.bytes);assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'),file.sha256);}
  const f=fixture();assert.equal(f.raw.pads.length,12);assert.equal(f.circuit.components.length,6);assert.equal(f.raw.outline.rectangular,false);
});

test('saved native parsed outline works in project constraints and retains full material geometry',()=>{
  const f=fixture(),project=verifyProjectConstraints(f.raw,f.circuit);
  assert.equal(project.ok,true,JSON.stringify(project));
  const after=predictPlacementGeometry(f.raw,{R1:pose}),geometry=verifyLayout(after,f.circuit);
  assert.equal(geometry.ok,false);
  assert.deepEqual(geometry.outside,['C1','C2','R2','R3','R4']);
  assert.deepEqual(geometry.overlaps,[['C1','R2'],['C2','R3'],['C2','R4']]);
});

test('first legal native single-component placement admits only unchanged seed defects as pending',()=>{
  const f=fixture(),before=JSON.stringify(f.raw),rules=bindPlacementProjectRules(buildRules(f.circuit),f.raw,f.circuit,undefined,{coordSources:f.coordSources});
  const proof=rules.placementProjectCheck('R1',pose);
  assert.equal(proof.ok,true,JSON.stringify(proof));assert.equal(proof.geometry.ok,false);
  assert.equal(proof.incremental.targetVerified,true);assert.equal(proof.incremental.fullLayoutVerified,false);
  assert.equal(proof.pending.length,8);
  assert.ok(proof.pending.every(p=>p.status==='PENDING'&&p.unchanged));
  const view=nativePlacementView(boardFor(f.raw),f.raw,f.circuit),target=view.components.find(c=>c.ref==='R1');
  const guard=checkPlacement(view,target,{x:pose.x,y:pose.y,rotationDeg:0,layerId:1},rules,{coordSourceOf:r=>f.coordSources[r]});
  assert.equal(guard.ok,true,JSON.stringify(guard.checks));
  assert.equal(guard.pending.filter(p=>p.rule.startsWith('UNPLACED_SEED')).length,8);
  assert.equal(JSON.stringify(f.raw),before);
});

test('unregistered or already decided component defects cannot be downgraded',()=>{
  const f=fixture();
  assert.equal(bindPlacementProjectRules(buildRules(f.circuit),f.raw,f.circuit).placementProjectCheck('R1',pose).ok,false);
  f.coordSources.C1='user_preferred';
  const r=bindPlacementProjectRules(buildRules(f.circuit),f.raw,f.circuit,undefined,{coordSources:f.coordSources}).placementProjectCheck('R1',pose);
  assert.equal(r.ok,false);assert.ok(r.incremental.violations.some(v=>v.ref==='C1'));
});

test('target outside/overlap remains hard even if target was originally generated',()=>{
  const f=fixture(),rules=bindPlacementProjectRules(buildRules(f.circuit),f.raw,f.circuit,undefined,{coordSources:f.coordSources});
  for(const bad of [{...pose,x:600,y:70},{...pose,x:-1000,y:-1000}]){
    const result=rules.placementProjectCheck('R1',bad);assert.equal(result.ok,false);assert.equal(result.incremental.targetVerified,false);
  }
  const c1=f.raw.docs.find(d=>d.docType==='PCB').recs.find(r=>r.type==='COMPONENT'&&r.body.attrs.Designator==='C1').body;
  assert.equal(rules.placementProjectCheck('R1',{...pose,x:c1.x,y:c1.y}).ok,false);
});

test('protected seed movement cannot worsen an existing violation or create a new one',()=>{
  const f=fixture();
  const c2=f.raw.docs.find(d=>d.docType==='PCB').recs.find(r=>r.type==='COMPONENT'&&r.body.attrs.Designator==='C2').body;
  const after=predictPlacementGeometry(f.raw,{R1:pose,C2:{x:c2.x-50,y:c2.y,rotation:0,layer:1}});
  const proof=verifyIncrementalPlacement(f.raw,after,f.circuit,'R1',{coordSources:f.coordSources});
  assert.equal(proof.ok,false);assert.ok(proof.violations.some(v=>v.rule==='PROTECTED_PLACEMENT'&&v.ref==='C2'));
});

test('fixed anchors, hard regions, project identity and actual outline are never deferred',()=>{
  for(const change of [f=>{f.circuit.pcb.lockedRefs=['C1'];f.circuit.pcb.positions.C1=[100,100];},
    f=>{f.raw.docs.find(d=>d.docType==='PCB').recs.find(r=>r.type==='COMPONENT'&&r.body.attrs.Designator==='C1').body.locked=true;},
    f=>{f.circuit.pcb.placementRegions=[{id:'required',refs:['R1'],mode:'hard',bounds:{x0:800,x1:1000,y0:500,y1:700}}];},
    f=>{f.raw.docs.find(d=>d.docType==='PCB').recs.find(r=>r.type==='POLY'&&r.body.layerId===11).body.path=[0,0,'L',1200,0,1200,900,0,900,0,0];f.raw.outline=parseSimpleOutline(nativeCopperOutline(f.raw));},
    f=>{f.circuit.components.pop();}]){
    const f=fixture();change(f);const r=bindPlacementProjectRules(buildRules(f.circuit),f.raw,f.circuit,undefined,{coordSources:f.coordSources}).placementProjectCheck('R1',pose);
    assert.equal(r.ok,false,JSON.stringify(r));
  }
});

test('incremental success cannot satisfy final all-component layout/review checks',()=>{
  const f=fixture(),after=predictPlacementGeometry(f.raw,{R1:pose}),proof=verifyIncrementalPlacement(f.raw,after,f.circuit,'R1',{coordSources:f.coordSources});
  assert.equal(proof.ok,true);assert.equal(verifyLayout(after,f.circuit).ok,false);
  f.coordSources.R1='ai_decided';
  assert.throws(()=>assertAuthoringLayoutComplete({authoringMode:'ai-single-object',coordSources:f.coordSources}),/generated_seed/);
});

const readback=(f,after,{request,coordSources=f.coordSources,beforeBoard=boardFor(f.raw),afterBoard=boardFor(after)}={})=>
  verifyPlacementNativeApplication(f.raw,after,f.circuit,request||{action:'place_component',target:{ref:'R1'},parameters:{x:pose.x,y:pose.y,rotationDeg:pose.rotation,layerId:pose.layer}},
    {coordSources,beforeBoard,afterBoard});

test('native writeback repeats incremental checks and retains full-layout failure with pending seeds',()=>{
  const f=fixture(),after=predictPlacementGeometry(f.raw,{R1:pose}),beforeText=JSON.stringify(f.raw),afterText=JSON.stringify(after);
  const result=readback(f,after);
  assert.equal(result.status,'PASS',JSON.stringify(result));assert.equal(result.ok,true);assert.equal(result.poseVerified,true);
  assert.equal(result.geometry.ok,false);assert.equal(result.fullLayoutVerified,false);assert.equal(result.pending.length,8);
  assert.equal(JSON.stringify(f.raw),beforeText);assert.equal(JSON.stringify(after),afterText);
});

test('native writeback does not substitute predicted geometry or requested pose for actual geometry',()=>{
  const f=fixture();
  assert.equal(bindPlacementProjectRules(buildRules(f.circuit),f.raw,f.circuit,undefined,{coordSources:f.coordSources}).placementProjectCheck('R1',pose).ok,true);
  const outside=predictPlacementGeometry(f.raw,{R1:{...pose,x:600,y:70}}),result=readback(f,outside);
  assert.equal(result.status,'FAIL');assert.equal(result.poseVerified,false);assert.equal(result.incremental.targetVerified,false);
  const legalButWrong=predictPlacementGeometry(f.raw,{R1:{...pose,x:300}}),wrong=readback(f,legalButWrong);
  assert.equal(wrong.poseVerified,false);assert.equal(wrong.status,'FAIL');
});

test('native writeback requires the bound pre-action seed registry and protects untouched seeds',()=>{
  const f=fixture(),after=predictPlacementGeometry(f.raw,{R1:pose});
  assert.equal(readback(f,after,{coordSources:{}}).status,'FAIL');
  assert.equal(readback(f,after,{coordSources:{...f.coordSources,C1:'ai_decided'}}).status,'FAIL');
  const c2=f.raw.docs.find(d=>d.docType==='PCB').recs.find(r=>r.type==='COMPONENT'&&r.body.attrs.Designator==='C2').body;
  const changed=predictPlacementGeometry(f.raw,{R1:pose,C2:{x:c2.x-1,y:c2.y,rotation:0,layer:1}}),result=readback(f,changed);
  assert.equal(result.status,'FAIL');assert.ok(result.incremental.violations.some(v=>v.rule==='PROTECTED_PLACEMENT'&&v.ref==='C2'));
});

test('native writeback preserves hard constraints and actual outline binding',()=>{
  for(const change of [f=>{f.circuit.pcb.lockedRefs=['C1'];f.circuit.pcb.positions.C1=[100,100];},
    f=>{f.circuit.pcb.placementRegions=[{id:'required',refs:['R1'],mode:'hard',bounds:{x0:800,x1:1000,y0:500,y1:700}}];},
    f=>{f.circuit.pcb.outline=[[0,0],[1200,0],[1200,900],[0,900]];}]){
    const f=fixture();change(f);const result=readback(f,predictPlacementGeometry(f.raw,{R1:pose}));assert.notEqual(result.status,'PASS',JSON.stringify(result));
  }
});

test('native writeback rejects incomplete source/API evidence and stale source poses',()=>{
  const f=fixture(),after=predictPlacementGeometry(f.raw,{R1:pose});
  for(const change of [b=>{b.readIntegrity.complete=false;},b=>{delete b.readIntegrity;},b=>{b.components.find(c=>c.ref==='R1').rotationDeg=90;},
    b=>{b.components.find(c=>c.ref==='R1').layerId=2;},b=>{b.components.push({...b.components[0]});}]){
    const board=boardFor(after);change(board);assert.equal(readback(f,after,{afterBoard:board}).status,'NOT_VERIFIED');
  }
  assert.equal(readback(f,{...after,ok:false}).status,'NOT_VERIFIED');
  assert.equal(readback(f,{...after,solidFills:undefined}).status,'NOT_VERIFIED');
  assert.equal(readback(f,after,{request:{action:'place_component',target:{ref:'R1',componentId:'wrong-id'},parameters:{x:260,y:330}}}).status,'NOT_VERIFIED');
});
