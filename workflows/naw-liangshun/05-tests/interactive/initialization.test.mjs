import test from 'node:test';
import assert from 'node:assert/strict';
import { buildInitialization, resolveInitializationLayers, verifyInitialization } from '../../02-pcb-generator/assets/runtime/interactive/initialization.mjs';
import { normalizeCircuit } from '../../02-pcb-generator/assets/runtime/workflow/lib/normalize.mjs';
const constraints={pcb:{layers:4,outline:[0,0,'L',1000,0,1000,800,0,800,0,0],lockedRefs:['PORT'],
  positions:{PORT:[100,200]},rotations:{PORT:90},componentLayers:{PORT:2}}};
const setup=()=>buildInitialization(constraints,{refs:['PORT','CHIP']});
const board=()=>({copperLayers:4,outline:{path:constraints.pcb.outline},components:[{ref:'PORT',x:100,y:200,rotationDeg:90,layerId:2}]});
test('explicit initialization retains 4 layers and only original project positions',()=>{
  const s=setup();assert.equal(s.layers,4);assert.deepEqual(Object.keys(s.positions),['PORT']);assert.equal(s.layerSource,'explicit-project');
  assert.equal(verifyInitialization(board(),s).ok,true);
});
test('initialization rejects missing fixed positions, unknown references, invalid face and self-intersecting outline',()=>{
  const c=structuredClone(constraints);delete c.pcb.positions.PORT;assert.throws(()=>buildInitialization(c),/固定件/);
  assert.throws(()=>buildInitialization(constraints,{refs:['CHIP']}),/未知/);
  c.pcb.positions={PORT:[1,2]};c.pcb.componentLayers.PORT=15;assert.throws(()=>buildInitialization(c),/装配面/);
  const p=structuredClone(constraints);p.pcb.outline=[0,0,'L',1000,800,0,800,1000,0,0,0];assert.throws(()=>buildInitialization(p),/闭合简单直线/);
});
test('initialization readback detects native default 2 layers and wrong board/anchor/rotation/face',()=>{
  const s=setup();
  for(const change of [b=>b.copperLayers=2,b=>b.outline.path=[0,0,'L',5,0,5,5,0,5,0,0],
    b=>b.components[0].x++,b=>b.components[0].rotationDeg=0,b=>b.components[0].layerId=1]) {
    const b=structuredClone(board());change(b);assert.equal(verifyInitialization(b,s).ok,false);
  }
});

function plannedCircuit(layers='auto',pinCount=100) {
  const circuit={name:'layer-init',components:[{ref:'CHIP',part:'test',value:'test',lcsc:'C1'}],
    nets:[{name:'SIGNAL',pins:Array.from({length:pinCount},(_,i)=>'CHIP.'+(i+1))}],pcb:{layers}};
  const normalized=normalizeCircuit(circuit);
  assert.deepEqual(normalized.errors||[],[]);
  return normalized.circuit;
}

test('auto initialization consumes the normalized project layer plan and checks native layers',()=>{
  for(const [pins,selected] of [[2,2],[100,2]]) {
    const initial=buildInitialization({pcb:{}},{layers:'auto'}),circuit=plannedCircuit('auto',pins);
    const resolved=resolveInitializationLayers(initial,circuit);
    assert.equal(initial.layers,null);
    assert.equal(circuit.projectPlan.layerPlan.selected,selected);
    assert.equal(resolved.layers,selected);assert.equal(resolved.layerSource,'project-layer-plan');
    assert.deepEqual(resolved.positions,{});
    assert.equal(verifyInitialization({copperLayers:selected,components:[]},resolved).ok,true);
    assert.equal(verifyInitialization({copperLayers:selected===4?2:4,components:[]},resolved).ok,false);
  }
});

test('explicit layer initialization survives normalization without inheriting generated placements',()=>{
  for(const layers of [2,4]) {
    const initial=buildInitialization(constraints,{layers}),resolved=resolveInitializationLayers(initial,plannedCircuit(layers));
    assert.equal(resolved.layers,layers);assert.equal(resolved.layerSource,'explicit-project');
    assert.deepEqual(resolved.positions,constraints.pcb.positions);
    assert.deepEqual(resolved.lockedRefs,['PORT']);
  }
});

test('layer initialization refuses missing failed unsupported or inconsistent planning evidence',()=>{
  const initial=buildInitialization({pcb:{}},{layers:'auto'}),valid=plannedCircuit();
  const invalid=[{}, {...valid,projectPlan:null}, {...valid,pcb:{layers:4}},
    {...valid,projectPlan:{...valid.projectPlan,ok:false}},
    {...valid,projectPlan:{...valid.projectPlan,errors:['planning failed']}},
    {...valid,pcb:{layers:6},projectPlan:{...valid.projectPlan,layerPlan:{selected:6}}}];
  for(const circuit of invalid)assert.throws(()=>resolveInitializationLayers(initial,circuit),/铜层规划/);
  assert.throws(()=>resolveInitializationLayers(buildInitialization({pcb:{layers:4}}),valid),/显式初始化/);
});
