import test from 'node:test';import assert from 'node:assert/strict';
import {groundReferenceQuality} from '../pcb-reference-quality.mjs';
function fixture(layers=[1,2],net='RETURN',refLayer=2){return {data:{lines:[]},options:{project:{pcb:{layers:layers.length,groundNets:[net],groundPour:{net,layers:[...layers]},referencePlane:{net,layerId:refLayer}}},
 native:{copperLayers:layers,pours:layers.map(layer=>({id:'p'+layer,layerId:layer,netName:net,keepIsland:false}))},
 engine:{ground:layers.map(layer=>({layer,net,fillCount:1}))}}};}
test('双层、改地网名、不同四层参考层均按本工程检查，不强制四层GND和15层',()=>{
 for(const f of [fixture(),fixture([1,2,15,16],'RET_A',16)]){const q=groundReferenceQuality(f.data,f.options);assert.equal(q.configurationStatus,'PASS');assert.equal(q.filledLayersStatus,'PASS');
  assert.equal(q.status,'NOT_VERIFIED');assert.equal(q.continuityStatus,'NOT_VERIFIED');}
});
test('未知工程约束或实际层数不默认通过；关层、错网和参考层信号铜均失败',()=>{
 assert.equal(groundReferenceQuality({lines:[]}).status,'NOT_VERIFIED');
 for(const kind of ['inactive','wrongNet','foreignLine']){const f=fixture();
  if(kind==='inactive')f.options.project.pcb.groundPour.layers.push(16);
  if(kind==='wrongNet')f.options.project.pcb.referencePlane.net='OTHER';
  if(kind==='foreignLine')f.data.lines=[{net:'SIGNAL',layer:2}];
  assert.equal(groundReferenceQuality(f.data,f.options).status,'FAIL');}
 const f=fixture();f.options.native.copperLayers=undefined;assert.equal(groundReferenceQuality(f.data,f.options).status,'NOT_VERIFIED');
});
test('实际填充不能从其他地网的计数借用；多独立地网尚未验证',()=>{
 const f=fixture();f.options.engine.ground[0].net='OTHER';assert.equal(groundReferenceQuality(f.data,f.options).filledLayersStatus,'NOT_VERIFIED');
 f.options.project.pcb.groundNets.push('OTHER');assert.equal(groundReferenceQuality(f.data,f.options).status,'NOT_VERIFIED');
 assert.equal(groundReferenceQuality({}, {project:{pcb:{gndByPour:false}}}).status,'NOT_APPLICABLE');
});
