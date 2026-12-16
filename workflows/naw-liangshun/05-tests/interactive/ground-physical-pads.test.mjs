import test from 'node:test';
import assert from 'node:assert/strict';
import {groundPadBindings,planGroundAccess,verifyGroundAccess,groundAccessSignature} from '../../02-pcb-generator/assets/runtime/scripts/pcb-ground-access.mjs';
import {buildGroundPlan,buildGroundRepairPlan,groundPlannerGeometry,verifyGroundCold} from '../../02-pcb-generator/assets/runtime/interactive/ground.mjs';
import {groundBindingFixture} from './ground-binding-fixture.mjs';
import {bindFanoutRules} from '../../02-pcb-generator/assets/runtime/interactive/fanout.mjs';

const outline=[0,0,'L',1000,0,1000,1000,0,1000,0,0];
const constraints={pcb:{layers:4,outline,gndByPour:true,groundNets:['RETURN'],signalWidthMil:8,clearanceMil:6,
  groundPour:{net:'RETURN',layers:[1,2,15,16],insetMil:12,viaDiameterMil:24.0158,viaHoleMil:12.0078,
    accessWidthMil:8,minExtensionMil:14,maxExtensionMil:80,stepMil:2,accessVias:'auto'}}};
const pad=(id,x,y,through=false)=>({padNumber:'0',net:'RETURN',x,y,w:20,h:10,hw:10,hh:5,
  layerId:through?12:1,through,rotationDeg:0,nativeMechanical:{fields:{primitiveId:'connector'+id}}});
const board=()=>({copperLayers:4,components:[{componentId:'connector',ref:'J1',x:400,y:400,rotationDeg:0,layerId:1,
  pads:[pad('smd-a',200,200),pad('smd-b',600,200),pad('smd-c',200,600),pad('th-a',600,600,true)]}],
  outline:{path:outline,bbox:{x0:0,y0:0,x1:1000,y1:1000}},lines:[],vias:[],pours:[],solidFills:[],
  readIntegrity:{complete:true},nativeGroundRules:{defaultsOnly:true,copperClearanceMil:10},nativeHoleRules:{supported:true,holeClearanceMil:0.3/0.0254}});
const plan=(b,rules=groundBindingFixture(b,constraints).rules)=>buildGroundPlan(b,constraints,{taskId:'ground-physical-pads',revision:0,net:'RETURN',rules});
const poured=(b,p)=>({...structuredClone(b),vias:p.vias.map((v,i)=>({...v,id:'via-'+i})),
  pours:p.layers.map(layerId=>({id:'pour-'+layerId,net:'RETURN',layerId,fillCount:1,preserveSilos:false,fillMethod:'solid',polygon:[p.polygon]}))});

test('ordinary logical keys stay compatible and repeated pads use stable native IDs',()=>{
  assert.deepEqual(groundPadBindings([{k:'J1:1'},{k:'J1:2'}]).map(b=>b.key),['J1:1','J1:2']);
  const b=board(),args=groundPlannerGeometry(b,constraints,'RETURN'),a=planGroundAccess(args);
  assert.deepEqual(a.access.map(a=>a.pad),['J1:0@connectorsmd-a','J1:0@connectorsmd-b','J1:0@connectorsmd-c']);
  const reordered={...args,pads:[...args.pads].reverse()},again=planGroundAccess(reordered);
  assert.deepEqual(again,a,'planning must not depend on native/API pad list order');
  assert.equal(verifyGroundAccess(a,{lines:[],vias:a.vias},reordered).ok,true);
});

test('repeated pads without unique native IDs refuse planning and verification',()=>{
  for(const change of [pads=>delete pads[0].id,pads=>pads[0].id=pads[1].id]){
    const args=groundPlannerGeometry(board(),constraints,'RETURN'),valid=planGroundAccess(args);
    for(const p of args.pads)delete p.nativeMechanical;
    change(args.pads);
    assert.throws(()=>planGroundAccess(args),/native primitive ID|identity is not unique/);
    const proof=verifyGroundAccess(valid,{lines:[],vias:valid.vias},args);
    assert.equal(proof.ok,false);assert.equal(proof.violations[0].reason,'GROUND_PAD_IDENTITY_INVALID');
  }
});

test('physical pad keys prevent a rehashed duplicate or swapped access from hiding missing coverage',()=>{
  const args=groundPlannerGeometry(board(),constraints,'RETURN'),valid=planGroundAccess(args);
  const duplicate=structuredClone(valid);duplicate.access[1]=structuredClone(duplicate.access[0]);
  duplicate.signature=groundAccessSignature(duplicate);
  assert.ok(verifyGroundAccess(duplicate,{lines:[],vias:valid.vias},args).violations.some(v=>v.reason==='GROUND_PAD_COVERAGE_MISMATCH'));
  const swapped=structuredClone(valid);[swapped.access[0].pad,swapped.access[1].pad]=[swapped.access[1].pad,swapped.access[0].pad];
  swapped.signature=groundAccessSignature(swapped);
  assert.ok(verifyGroundAccess(swapped,{lines:[],vias:valid.vias},args).violations.some(v=>v.reason==='INVALID_GROUND_ACCESS_PATH'));
});

test('initial ground matches every repeated physical pad and refuses native/API ID swaps',()=>{
  const b=board(),f=groundBindingFixture(b,constraints),p=plan(b,f.rules);
  assert.equal(p.pads.length,4);assert.equal(new Set(p.pads.map(p=>p.padKey)).size,4);
  assert.equal(p.vias.length,3);assert.equal(new Set(p.vias.map(v=>v.access.padKey)).size,3);
  const forged=structuredClone(f.raw);[forged.pads[0].id,forged.pads[1].id]=[forged.pads[1].id,forged.pads[0].id];
  const changed=bindFanoutRules(b,f.rules,forged,f.circuit);
  assert.throws(()=>plan(b,changed),/physical|身份/);
});

test('repair scope requires a unique physical key instead of ambiguous logical pin zero',()=>{
  const b=board(),p=plan(b);b.pours=poured(b,p).pours;
  const repair=key=>buildGroundRepairPlan(b,constraints,{taskId:'ground-physical-pads',revision:1,net:'RETURN',padKeys:[key],rules:groundBindingFixture(b,constraints).rules});
  assert.throws(()=>repair('J1:0'),/范围不唯一/);
  const r=repair('J1:0@connectorsmd-b');assert.equal(r.vias.length,1);
  assert.equal(r.accessLines[0].x1,600);assert.equal(r.accessLines[0].y1,200);
  assert.deepEqual(r.padKeys,['J1:0@connectorsmd-b']);
});

test('cold proof checks physical IDs and geometry even when repeated pad counts remain unchanged',()=>{
  const b=board(),p=plan(b),after=poured(b,p);
  assert.equal(verifyGroundCold(after,p,{checked:true,total:0},true).status,'PASS');
  const reordered=structuredClone(after);reordered.components[0].pads.reverse();
  assert.equal(verifyGroundCold(reordered,p,{checked:true,total:0},true).status,'PASS');
  const swapped=structuredClone(after),pads=swapped.components[0].pads;
  [pads[0].nativeMechanical.fields.primitiveId,pads[1].nativeMechanical.fields.primitiveId]=
    [pads[1].nativeMechanical.fields.primitiveId,pads[0].nativeMechanical.fields.primitiveId];
  const failure=verifyGroundCold(swapped,p,{checked:true,total:0},true);
  assert.equal(failure.status,'NOT_VERIFIED');assert.equal(failure.padMatch,true);assert.equal(failure.padGeometryMatch,false);
  const missing=structuredClone(after);delete missing.components[0].pads[0].nativeMechanical.fields.primitiveId;
  assert.equal(verifyGroundCold(missing,p,{checked:true,total:0},true).status,'NOT_VERIFIED');
});
