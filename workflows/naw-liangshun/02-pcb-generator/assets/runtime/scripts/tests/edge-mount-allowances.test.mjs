import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {edgeMountPolicy,checkEdgeMountAllowance,bodyOutsideAllowanceProof,outlineGeometrySha256,mechanicalTransform,nativeStackupThickness} from '../../workflow/lib/edge-mount-allowances.mjs';
import {nativeMechanicalGeometry,footprintGeometrySha256,nativePadHoleGeometry,transformMechanicalShape} from '../../workflow/lib/native-mechanical-geometry.mjs';
import {verifyLayout,planLayout} from '../../workflow/lib/layout-only.mjs';
import {verifyProjectConstraints} from '../../workflow/lib/project-constraints.mjs';
import {nativePlacementNodes,geometryBox} from '../../workflow/lib/placement-geometry.mjs';

const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-edge-mount-test-'));
const evidencePath=path.join(dir,'mechanical-basis.txt');
fs.writeFileSync(evidencePath,'Synthetic isolated test drawing: rectangular body and explicit recess.');
const digest=crypto.createHash('sha256').update(fs.readFileSync(evidencePath)).digest('hex');
test.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
const outline=[0,0,'L',300,0,300,300,200,300,200,120,100,120,100,300,0,300,0,0];
const body=[[-70,-40],[70,-40],[70,70],[-70,70]];
const rectangle=(x0,y0,x1,y1)=>[[x0,y0],[x1,y0],[x1,y1],[x0,y1]];
function fixture(){
  const fp={docType:'FOOTPRINT',meta:{uuid:'current-footprint'},recs:[-60,60].map((x,i)=>({type:'PAD',id:'p'+i,body:{num:String(i+1),layerId:12,centerX:x,centerY:20,padAngle:0,
    padOffsetX:0,padOffsetY:0,relativeAngle:0,plated:true,defaultPad:{padType:'ELLIPSE',width:8,height:8},hole:{holeType:'ROUND',width:4,height:4}}}))};
  const component={type:'COMPONENT',id:'component-a',body:{x:150,y:120,angle:0,layerId:1,attrs:{Designator:'EDGE_A',Footprint:'current-footprint'}}};
  const raw={docs:[{docType:'PCB',recs:[component,{type:'POLY',id:'outline',body:{layerId:11,path:outline}}]},fp],
    pads:fp.recs.map((r,i)=>({id:'native-'+i,ref:'EDGE_A',num:String(i+1),k:'EDGE_A:'+i,x:150+r.body.centerX,y:140,rx:150+r.body.centerX,ry:140,hw:4,hh:4,ang:0,layer:12,through:true,shape:'ELLIPSE',net:''})),
    lines:[],vias:[],pours:[],solidFills:[],nativeStackup:{source:'PCB_Layer.getStackup',totalThickness:.8,unit:'mm',layers:[]}};
  const allowance={id:'body-opening',ref:'EDGE_A',scope:'body-only',expectedFootprint:{uuid:fp.meta.uuid,geometrySha256:footprintGeometrySha256(fp)},
    expectedOutlineSha256:outlineGeometrySha256(outline),expectedPose:{xMil:150,yMil:120,rotationDeg:0,layerId:1},
    bodyGeometry:{coordinateSpace:'footprint-local-mil',polygon:body,evidence:{path:evidencePath,sha256:digest,locator:'synthetic drawing page 1'}},
    allowedOutsideMaterial:{coordinateSpace:'board-mil',polygon:rectangle(100,120,200,300)},requiredBoardThicknessMil:.8/.0254,reason:'Synthetic isolated mechanical regression'};
  const circuit={components:[{ref:'EDGE_A',part:'test'}],nets:[],pcb:{outline,edgeClearanceMil:4,componentGapMil:10,holeToEdgeClearanceMil:4,
    positions:{EDGE_A:[150,120]},connectors:[],layoutOnly:true,edgeMountAllowances:[allowance]}};
  const proof=()=>checkEdgeMountAllowance({policy:edgeMountPolicy(circuit),ref:'EDGE_A',pose:{x:150,y:120,rotation:0,layer:1},outline,
    mechanical:nativeMechanicalGeometry(raw,component),edgeClearanceMil:4});
  return {raw,fp,component,circuit,allowance,proof};
}
const rule=(proof,name)=>proof.checks.find(c=>c.rule===name+':EDGE_A');

test('explicit body-only permission passes full native pad/hole/thickness checks',()=>{
  const f=fixture(),r=f.proof();
  assert.equal(r.ok,true,JSON.stringify(r));
  assert.equal(rule(r,'BODY_ALLOWANCE').method,'exact-orthogonal-cell-subdivision');
  assert.equal(rule(r,'BODY_ALLOWANCE').outsideAreaMil2,7000);
  assert.equal(verifyLayout(f.raw,f.circuit).ok,true);
  const project=verifyProjectConstraints(f.raw,f.circuit);
  assert.equal(project.ok,true,JSON.stringify(project));
  assert.deepEqual(planLayout(f.raw,f.circuit,{reserveEscapes:false}).positions.EDGE_A,{x:150,y:120,rotation:0,layer:1,locked:true});
});

test('no declared allowance preserves ordinary containment and collision geometry includes body',()=>{
  const f=fixture();
  f.fp.recs.push({type:'POLY',id:'body',body:{layerId:3,width:0,path:[...body[0],'L',...body.slice(1).flat(),...body[0]]}});
  f.allowance.expectedFootprint.geometrySha256=footprintGeometrySha256(f.fp);
  const node=nativePlacementNodes(f.raw,f.circuit)[0];
  assert.deepEqual(geometryBox(node.geometry,node),{x0:80,x1:220,y0:80,y1:190});
  delete f.circuit.pcb.edgeMountAllowances;
  assert.equal(verifyLayout(f.raw,f.circuit).ok,false);
  assert.deepEqual(edgeMountPolicy({}),{configured:false,items:[]});
});

test('all source binding fields and mechanical evidence are mandatory and current',()=>{
  for(const change of [f=>f.allowance.expectedFootprint.uuid='old',f=>f.fp.recs[0].body.plated=false,
    f=>f.allowance.expectedOutlineSha256='0'.repeat(64),f=>f.allowance.expectedPose.rotationDeg=90,
    f=>f.allowance.expectedPose.layerId=2,f=>f.allowance.expectedPose.xMil+=1,
    f=>f.allowance.bodyGeometry.evidence.sha256='0'.repeat(64),f=>f.raw.docs[0].recs.push(structuredClone(f.component))]){
    const f=fixture();change(f);assert.equal(rule(f.proof(),'EDGE_MOUNT_BINDING').status,'FAIL');
  }
  const f=fixture(),mechanical=nativeMechanicalGeometry(f.raw,f.component);mechanical.ref='OTHER';
  const mismatch=checkEdgeMountAllowance({policy:edgeMountPolicy(f.circuit),ref:'EDGE_A',pose:{x:150,y:120,rotation:0,layer:1},outline,mechanical,edgeClearanceMil:4});
  assert.equal(rule(mismatch,'EDGE_MOUNT_BINDING').status,'FAIL');
});

test('schema rejects broad scope, unknown keys/refs, missing hole rule and degenerate inputs',()=>{
  for(const change of [f=>f.allowance.scope='whole-component',f=>f.allowance.skipPads=true,f=>f.allowance.bodyGeometry.polygon=[],
    f=>f.allowance.requiredBoardThicknessMil=0,f=>delete f.circuit.pcb.holeToEdgeClearanceMil,
    f=>f.allowance.allowedOutsideMaterial.polygon=[[0,0],[10,0],[12,5],[0,5]]]){
    const f=fixture();change(f);assert.throws(()=>edgeMountPolicy(f.circuit));
  }
  const f=fixture();assert.throws(()=>edgeMountPolicy(f.circuit,{refs:['OTHER']}),/unknown/);
});

test('interior area crossing is detected even when every body vertex remains over material',()=>{
  const f=fixture(),points=body.map(p=>mechanicalTransform(p,{x:150,y:120,rotation:0,layer:1}));
  const proof=bodyOutsideAllowanceProof(points,outline,rectangle(100,120,150,300));
  assert.equal(proof.ok,false);assert.ok(proof.escapedCell);
  assert.equal(bodyOutsideAllowanceProof(points,outline,rectangle(90,120,200,300)).ok,false);
  assert.equal(bodyOutsideAllowanceProof(points,outline,rectangle(100,140,200,190)).ok,false);
});

test('pads and holes do not inherit the body exemption',()=>{
  const padFixture=fixture();padFixture.fp.recs[0].body.centerX=-45;
  padFixture.allowance.expectedFootprint.geometrySha256=footprintGeometrySha256(padFixture.fp);
  assert.equal(rule(padFixture.proof(),'PAD_MATERIAL_CONTAINMENT').status,'FAIL');
  const holeFixture=fixture();holeFixture.fp.recs[0].body.hole.width=30;holeFixture.fp.recs[0].body.hole.height=30;
  holeFixture.allowance.expectedFootprint.geometrySha256=footprintGeometrySha256(holeFixture.fp);
  assert.equal(rule(holeFixture.proof(),'HOLE_MATERIAL_CONTAINMENT').status,'FAIL');
  assert.equal(rule(holeFixture.proof(),'PAD_MATERIAL_CONTAINMENT').status,'PASS');
});

test('unknown source slot/offset mapping and missing thickness remain NOT_VERIFIED',()=>{
  for(const change of [f=>f.fp.recs[0].body.hole={holeType:'ROUND_RECT',width:14,height:4},f=>{f.fp.recs[0].body.padOffsetX=2;f.fp.recs[0].body.padAngle=30;},
    f=>{f.fp.recs[0].body.hole={holeType:'SLOT',width:14,height:4};delete f.fp.recs[0].body.relativeAngle;}]){
    const f=fixture();change(f);f.allowance.expectedFootprint.geometrySha256=footprintGeometrySha256(f.fp);
    assert.equal(rule(f.proof(),'HOLE_MATERIAL_CONTAINMENT').status,'NOT_VERIFIED');
  }
  const f=fixture();delete f.raw.nativeStackup;
  assert.equal(rule(f.proof(),'BOARD_THICKNESS').status,'NOT_VERIFIED');
  f.raw.nativeStackup={source:'PCB_Layer.getStackup',totalThickness:1.6,unit:'mm'};
  assert.equal(rule(f.proof(),'BOARD_THICKNESS').status,'FAIL');
  assert.equal(nativeStackupThickness({source:'PCB_Layer.getStackup',totalThickness:1,unit:'unknown'}),null);
});

test('native capsule uses total slot length, diameter, offset and relative rotation',()=>{
  const raw={centerX:-220.475,centerY:-102.3622,padAngle:0,padOffsetX:.206,padOffsetY:.002,relativeAngle:90,plated:true,hole:{holeType:'SLOT',width:59.0551,height:15.748}};
  const local=nativePadHoleGeometry(raw),world=transformMechanicalShape(local,{x:185.43,y:1692.91,rotation:270,layer:1});
  assert.equal(local.kind,'capsule');assert.equal(local.radiusMil,7.874);
  const endpoints=[world.start,world.end].map(p=>p.map(n=>Math.round(n*.0254*1e5)/1e5)).sort((a,b)=>a[0]-b[0]);
  assert.deepEqual(endpoints,[[1.55997,48.59475],[2.65997,48.59475]]);
  const bottom=transformMechanicalShape(local,{x:0,y:0,rotation:90,layer:2});
  assert.ok(Math.abs(bottom.start[1]-local.start[0])<1e-8);
  assert.ok(Math.abs(bottom.start[0]-local.start[1])<1e-8);
  assert.equal(nativePadHoleGeometry({...raw,hole:{holeType:'ROUND',width:0,height:0}}),null);
  assert.equal(nativePadHoleGeometry({...raw,relativeAngle:null,hole:{holeType:'ROUND',width:8,height:8}}).kind,'circle');
  assert.equal(nativePadHoleGeometry({...raw,hole:{holeType:'SLOT',width:8,height:8}}).status,'NOT_VERIFIED');
});

test('bottom and rotation transform applies to complete pad/hole geometry',()=>{
  const f=fixture(),mechanical=nativeMechanicalGeometry(f.raw,f.component);
  f.allowance.expectedPose={xMil:150,yMil:120,rotationDeg:180,layerId:2};
  f.allowance.bodyGeometry.polygon=body;
  const proof=checkEdgeMountAllowance({policy:edgeMountPolicy(f.circuit),ref:'EDGE_A',pose:{x:150,y:120,rotation:180,layer:2},outline,mechanical,edgeClearanceMil:4});
  assert.equal(proof.ok,true,JSON.stringify(proof));
  assert.deepEqual(mechanicalTransform([10,20],{x:100,y:200,rotation:90,layer:2}).map(n=>Math.round(n)),[120,210]);
});

test('body exception cannot certify unsupported slanted board/body geometry',()=>{
  const f=fixture(),tilted=[0,0,'L',300,0,250,300,0,300,0,0];
  assert.equal(bodyOutsideAllowanceProof(body,tilted,rectangle(100,120,200,300)).status,'NOT_VERIFIED');
  f.allowance.expectedPose.rotationDeg=45;
  const r=checkEdgeMountAllowance({policy:edgeMountPolicy(f.circuit),ref:'EDGE_A',pose:{x:150,y:120,rotation:45,layer:1},outline,mechanical:nativeMechanicalGeometry(f.raw,f.component),edgeClearanceMil:4});
  assert.equal(rule(r,'BODY_ALLOWANCE').status,'NOT_VERIFIED');
});
