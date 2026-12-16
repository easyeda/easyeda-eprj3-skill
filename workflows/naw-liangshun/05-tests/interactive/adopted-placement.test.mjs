import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {adoptedPositionSourceRevision,adoptedRotationRevision} from '../../02-pcb-generator/assets/runtime/interactive/adopted-rework.mjs';
import {nativePcbGeometry} from '../../02-pcb-generator/assets/runtime/scripts/pcb-native-geometry.mjs';
import {predictPlacementGeometry,verifyLayout} from '../../02-pcb-generator/assets/runtime/workflow/lib/layout-only.mjs';
import {verifyIncrementalPlacement,projectCircuit,samePlacementNativeSnapshot} from '../../02-pcb-generator/assets/runtime/interactive/layout.mjs';
test('adopted rotation reconciliation changes only an exact current unlocked declaration',()=>{
 const c={pcb:{rotations:{Z82:-90},positionSources:{Z82:'user_preferred'},positions:{Z82:[100,120]}}},b={components:[{ref:'Z82',rotationDeg:180,locked:false}]};
 const items=[{ref:'Z82',beforeDeg:-90,afterDeg:180,reason:'Pad 1 serves the control input; the committed local move faces that actual pad toward its endpoint.'}];
 const next=adoptedRotationRevision(c,b,items);assert.equal(next.pcb.rotations.Z82,180);assert.equal(c.pcb.rotations.Z82,-90);
 assert.deepEqual(next.pcb.positions,c.pcb.positions);
 for(const changed of [[{...items[0],beforeDeg:0}],[{...items[0],afterDeg:90}],[items[0],items[0]],[{...items[0],reason:'short'}]])
  assert.throws(()=>adoptedRotationRevision(c,b,changed));
 b.components[0].locked=true;assert.throws(()=>adoptedRotationRevision(c,b,items));
});

test('legacy adopted input correction changes provenance only and rejects partial or mixed sources',()=>{
 const c={pcb:{positionSources:{R1:'adopted_layout',C1:'adopted_layout'},positions:{R1:[200,100],C1:[400,100]},signalWidthMil:9,layers:2}};
 const before=structuredClone(c),next=adoptedPositionSourceRevision(c,['R1','C1']);
 assert.deepEqual(c,before);assert.deepEqual(next,{pcb:{...c.pcb,positionSources:{R1:'user_preferred',C1:'user_preferred'}}});
 assert.throws(()=>adoptedPositionSourceRevision(c,['R1']),/complete legacy/);
 assert.throws(()=>adoptedPositionSourceRevision(c,['R1','R1']),/Unique/);
 c.pcb.positionSources.R1='mechanical_fixed';assert.throws(()=>adoptedPositionSourceRevision(c,['R1','C1']),/complete legacy/);
 assert.throws(()=>projectCircuit('missing-test-task',{pcb:{adoptedPlacementTransition:{}}}),/源电路契约/);
});
test('native save angle wrapping preserves snapshot identity but real rotations and networks fail',()=>{
 const a={component:{body:{angle:270,x:321,attrs:{Designator:'J73'}}},pads:[{id:'pin-1',ang:270,net:'SUPPLY_A'}]};
 const b=structuredClone(a);b.component.body.angle=-90;b.pads[0].ang=-90;
 assert.equal(samePlacementNativeSnapshot(a,b),true);b.pads[0].ang=-89;assert.equal(samePlacementNativeSnapshot(a,b),false);
 b.pads[0].ang=-90;b.pads[0].net='RETURN_A';assert.equal(samePlacementNativeSnapshot(a,b),false);
});

function fixture(){
 const dir=new URL('../fixtures/placement-native/concave-import-bootstrap/',import.meta.url);
 const source=JSON.parse(fs.readFileSync(new URL('source-contract.json',dir),'utf8'));
 let raw=nativePcbGeometry(new URL('PCB1.epcb2',dir));
 const outline=[0,0,'L',3000,0,3000,2000,0,2000,0,0];
 raw.docs.find(d=>d.docType==='PCB').recs.find(r=>r.type==='POLY'&&r.body.layerId===11).body.path=outline;
 raw=predictPlacementGeometry(raw,Object.fromEntries(['C1','C2','R1','R2','R3','R4'].map((ref,i)=>[ref,{x:300+(i%3)*600,y:300+Math.floor(i/3)*700,rotation:i%2?90:180,layer:1}])));
 raw=predictPlacementGeometry(raw,{C2:{x:330,y:300,rotation:90,layer:1}});
 const circuit={...source,pcb:{layers:2,outline,layoutOnly:true,connectors:[],componentGapMil:20,clearanceMil:8}};
 const defects=verifyLayout(raw,circuit).overlaps.map(objects=>({rule:'componentGap',objects}));
 circuit.pcb.adoptedPlacementTransition={taskId:'synthetic-adopted',defects};
 const board={readIntegrity:{complete:true}},coordSources=Object.fromEntries(source.components.map(c=>[c.ref,'adopted_reviewed_layout']));
 return {raw,circuit,board,coordSources};
}
const proof=(f,after,ref='R4')=>verifyIncrementalPlacement(f.raw,after,f.circuit,ref,{board:f.board,coordSources:f.coordSources,taskId:'synthetic-adopted'});
test('adopted intermediate move retains only inventory-bound unchanged gaps; final geometry stays failed',()=>{
 const f=fixture(),after=predictPlacementGeometry(f.raw,{R4:{x:2100,y:1300,rotation:270,layer:1}});
 const p=proof(f,after);assert.equal(p.ok,true,JSON.stringify(p.violations));
 assert.ok(p.pending.some(c=>c.rule==='UNCHANGED_ADOPTED_GAP'));assert.equal(p.fullLayoutVerified,false);
 delete f.circuit.pcb.adoptedPlacementTransition;assert.equal(proof(f,after).ok,false);
});
test('adopted move rejects changed defect objects, target conflicts, missing inventory and unbound task',()=>{
 for(const change of [
  (f,a)=>{const c=a.docs.find(d=>d.docType==='PCB').recs.find(r=>r.type==='COMPONENT'&&r.body.attrs.Designator==='C2');c.body.attrs.Value='changed';},
  f=>{f.circuit.pcb.adoptedPlacementTransition.defects=[];},
  f=>{f.circuit.pcb.adoptedPlacementTransition.taskId='foreign';},
 ]){const f=fixture(),a=structuredClone(predictPlacementGeometry(f.raw,{R4:{x:2100,y:1300,rotation:270,layer:1}}));change(f,a);assert.equal(proof(f,a).ok,false,change.toString());}
 const f=fixture(),a=predictPlacementGeometry(f.raw,{C1:{x:335,y:300,rotation:90,layer:1}});assert.equal(proof(f,a,'C1').ok,false);
});
