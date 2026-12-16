import test from 'node:test';
import assert from 'node:assert/strict';
import { buildLayoutPlan, verifyLayoutApplication, authoringCircuitPolicy } from '../../02-pcb-generator/assets/runtime/interactive/layout.mjs';
import { sha256, stableStringify } from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
function fixture(){
  const components=['PORT','CHIP','R9'].map(ref=>({ref,part:'passive',x:0,y:0}));
  const pcb={layers:4,layoutOnly:true,outline:[0,0,'L',600,0,600,600,0,600,0,0],positions:{PORT:[60,60]},lockedRefs:['PORT'],connectors:[],componentGapMil:20};
  const circuit={components,nets:[{name:'N',pins:['CHIP.1','R9.1']}],pcb};
  const raw={copperLayers:[1,2,15,16],pads:components.map(c=>({ref:c.ref,k:c.ref+':1',num:'1',net:'N',x:0,y:0,hw:10,hh:10,ang:0,layer:1,shape:'RECT'})),
    lines:[],vias:[],pours:[],docs:[{docType:'PCB',recs:components.map(c=>({id:c.ref,type:'COMPONENT',body:{x:0,y:0,angle:0,layerId:1,attrs:{Designator:c.ref}}}))}]};
  raw.docs[0].recs.push({type:'POLY',body:{layerId:11,path:pcb.outline}});
  const board={copperLayers:4,lines:[],vias:[],pours:[],components:components.map(c=>({componentId:c.ref,ref:c.ref,x:0,y:0,rotationDeg:0,layerId:1,pads:[{padNumber:'1',net:'N'}]}))};
  return {circuit,raw,board};
}
test('layout uses actual original preferences, retains fixed anchors, and plans without mutation',()=>{
  const f=fixture(),before=JSON.stringify(f),p=buildLayoutPlan(f.raw,f.board,f.circuit,{taskId:'layout-test',revision:0,constraints:f.circuit.pcb});
  assert.equal(p.layout.positions.PORT.x,60);assert.equal(JSON.stringify(f),before);assert.equal(p.project.ok,true);
  const {planHash,...body}=JSON.parse(JSON.stringify(p));assert.equal(planHash,sha256(stableStringify(body)));
});
test('layout replacement validates every identity, position, angle, layer and protected copper',()=>{
  const f=fixture(),p=buildLayoutPlan(f.raw,f.board,f.circuit,{taskId:'layout-test',revision:0,constraints:f.circuit.pcb});
  const a=structuredClone(f.board);for(const c of a.components){const t=p.layout.positions[c.ref];Object.assign(c,{x:t.x,y:t.y,rotationDeg:t.rotation,layerId:t.layer});}
  assert.equal(verifyLayoutApplication(f.board,a,p).ok,true);
  a.components[0].componentId='foreign';assert.equal(verifyLayoutApplication(f.board,a,p).ok,false);
  a.components[0].componentId='PORT';a.lines.push({id:'unexpected'});assert.equal(verifyLayoutApplication(f.board,a,p).ok,false);
});
test('layout planning rejects already routed boards and impossible fixed anchors',()=>{
  const f=fixture();assert.throws(()=>buildLayoutPlan(f.raw,{...f.board,vias:[{}]},f.circuit,{}),/无铜箔/);
  f.circuit.pcb.positions.PORT=[-1000,0];assert.throws(()=>buildLayoutPlan(f.raw,f.board,f.circuit,{}),/越界|相撞/);
});

test('AI 单对象作者模式保留全部工程硬约束与软诊断',()=>{
  const circuit={pcb:{layers:4,outline:[0,0,"L",600,0,600,600,0,600,0,0],lockedRefs:["P1"],positions:{P1:[20,20]},componentGapMil:40,clearanceMil:6,edgeClearanceMil:12,signalWidthMil:8,powerNets:[{name:"3V3",widthMil:20}],escapeBandHardMil:100,escapeBandMil:180,headerChannel:{refs:["P1"],clearanceMil:40},peripheralRows:[{refs:["K1"],edge:"min-y"}],placementRegions:[{id:"r",refs:["U1"],mode:"hard",bounds:{x0:0,y0:0,x1:10,y1:10}}],placementKeepouts:[{id:"k",refs:["U1"]}],signalFanout:{mode:"outward"},escapeCorridors:{mode:"prefer"},groundAccess:{widthMil:5}}};
  const out=authoringCircuitPolicy(circuit,{authoringMode:'ai-single-object'},{layoutOnly:true});
  for(const key of ['escapeBandHardMil','escapeBandMil','headerChannel','peripheralRows','placementRegions','placementKeepouts','signalFanout','escapeCorridors','groundAccess'])assert.deepEqual(out.pcb[key],circuit.pcb[key],key);
  for(const key of ['layers','outline','lockedRefs','positions','componentGapMil','clearanceMil','edgeClearanceMil','signalWidthMil','powerNets'])assert.deepEqual(out.pcb[key],circuit.pcb[key],key);
  assert.equal(authoringCircuitPolicy(circuit,{authoringMode:'ai-single-object'},{layoutOnly:false}),circuit,'布线阶段不能过滤');
  assert.equal(authoringCircuitPolicy(circuit,{},{layoutOnly:true}),circuit,'旧任务保持兼容');
});
