import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { resolveInitializationLayers } from '../../02-pcb-generator/assets/runtime/interactive/initialization.mjs';

const source=fs.readFileSync(new URL('../../02-pcb-generator/assets/runtime/interactive/code/agent-import.js',import.meta.url),'utf8');
const run=new (Object.getPrototypeOf(async function(){}).constructor)('__CLI__','eda','setTimeout',source);
function fixture({position=[100.125,200.375],rotation=270,layer=1,saved=true,nativeLayers=2,applyLayerChange=true}={}){
  const writes=[],layerWrites=[],state={x:100.125,y:200.375,rotation:-90,layer:1,copperLayers:nativeLayers};
  const component={getState_PrimitiveId:()=> 'c',getState_Designator:()=> 'PORT',getState_X:()=>state.x,
    getState_Y:()=>state.y,getState_Rotation:()=>state.rotation,getState_Layer:()=>state.layer};
  const info={uuid:'project',data:[{schematic:{uuid:'sch'},pcb:{uuid:'pcb'}}]};
  const outline=[0,0,'L',1000,0,1000,800,0,800,0,0];
  const eda={dmt_Project:{getCurrentProjectInfo:async()=>info},dmt_EditorControl:{openDocument:async()=>{}},
    pcb_PrimitiveComponent:{getAll:async()=>[component],getAllPinsByPrimitiveId:async()=>[],modify:async(id,patch)=>{
      writes.push({id,patch});Object.assign(state,patch);
    }},pcb_Layer:{getTheNumberOfCopperLayers:async()=>state.copperLayers,setTheNumberOfCopperLayers:async value=>{
      layerWrites.push(value);if(applyLayerChange)state.copperLayers=value;
    }},pcb_Document:{save:async()=>saved},
    pcb_PrimitiveLine:{getAll:async()=>[]},pcb_PrimitiveVia:{getAll:async()=>[]},pcb_PrimitivePour:{getAll:async()=>[]},pcb_PrimitiveFill:{getAll:async()=>[]},
    pcb_PrimitivePolyline:{getAll:async()=>[{getState_Layer:()=>11,getState_Polygon:()=>({getSource:()=>outline})}]}};
  const args={schematicUuid:'sch',expectComponents:1,setup:{positions:{PORT:position},rotations:{PORT:rotation},componentLayers:{PORT:layer}}};
  return {eda,args,writes,layerWrites};
}
async function execute(f){return run({args:f.args},f.eda,fn=>{fn();return 0;});}

test('executed import preserves an existing exact mechanical pose without a primitive write',async()=>{
  const f=fixture(),result=await execute(f);
  assert.equal(result.ok,true,JSON.stringify(result));assert.equal(f.writes.length,0);
  assert.deepEqual(result.initialized,[]);assert.deepEqual(result.unchangedPositions,['PORT']);
  assert.equal(result.saved,true);
});

for(const [name,options] of [['position',{position:[101,200.375]}],['angle',{rotation:0}],['face',{layer:2}]]){
  test('executed legacy initialization still applies a different '+name,async()=>{
    const f=fixture(options),result=await execute(f);
    assert.equal(result.ok,true,JSON.stringify(result));assert.equal(f.writes.length,1);
    assert.equal(result.initialized.length,1);assert.deepEqual(result.unchangedPositions,[]);
  });
}

test('executed import does not report a preserved pose as success when native save fails',async()=>{
  const f=fixture({saved:false}),result=await execute(f);
  assert.equal(result.ok,false);assert.equal(f.writes.length,0);assert.match(result.error,/保存/);
});

test('executed import applies the planned four layers to the native board and reads them back',async()=>{
  const f=fixture();
  f.args.setup=resolveInitializationLayers({...f.args.setup,layers:null},
    {pcb:{layers:4},projectPlan:{ok:true,errors:[],layerPlan:{requested:'auto',selected:4}}});
  const result=await execute(f);
  assert.equal(result.ok,true,JSON.stringify(result));assert.equal(result.layers,4);
  assert.deepEqual(f.layerWrites,[4]);assert.deepEqual(f.writes,[]);
});

test('executed import refuses a native layer setter that leaves the default board unchanged',async()=>{
  const f=fixture({applyLayerChange:false});
  f.args.setup=resolveInitializationLayers({...f.args.setup,layers:null},
    {pcb:{layers:4},projectPlan:{ok:true,errors:[],layerPlan:{requested:'auto',selected:4}}});
  const result=await execute(f);
  assert.equal(result.ok,false);assert.match(result.error,/铜层初始化读回不符/);
  assert.deepEqual(f.layerWrites,[4]);assert.equal(result.saved,undefined);
});

test('existing copper allows matching layer and exact mechanical pose initialization without geometry writes',async()=>{
  for(const kind of ['Line','Via','Pour','Fill']) {
    const f=fixture();f.args.setup.layers=2;
    f.eda['pcb_Primitive'+kind].getAll=async()=>[{getState_Layer:()=>1}];
    const result=await execute(f);
    assert.equal(result.ok,true,kind+': '+JSON.stringify(result));
    assert.equal(result.layers,2);assert.deepEqual(f.writes,[]);assert.deepEqual(f.layerWrites,[]);
  }
});

test('existing copper still rejects actual layer pose face and declared outline changes before writes',async()=>{
  for(const change of [
    setup=>setup.layers=4,setup=>setup.positions.PORT=[101,200.375],
    setup=>setup.rotations.PORT=0,setup=>setup.componentLayers.PORT=2,
    setup=>setup.outline=[0,0,'L',1000,0,1000,800,0,800,0,0],
  ]) {
    const f=fixture();f.args.setup.layers=2;change(f.args.setup);
    f.eda.pcb_PrimitiveLine.getAll=async()=>[{}];
    const result=await execute(f);
    assert.equal(result.ok,false);assert.match(result.error,/既有铜箔/);
    assert.deepEqual(f.writes,[]);assert.deepEqual(f.layerWrites,[]);assert.equal(result.saved,undefined);
  }
});

function viaInitializationFixture(){
  const f=fixture();f.args.setup.layers=4;
  const via={id:'cv',net:'G',x:100,y:200,diameterMil:23.6,holeMil:11.8,viaType:0,locked:false,
    footprintVia:{schema:'native-footprint-via/v1',componentId:'c',localId:'v'}};
  f.eda.pcb_PrimitiveVia.getAll=async()=>[{getState_PrimitiveId:()=>via.id,getState_Net:()=>via.net,
    getState_X:()=>via.x,getState_Y:()=>via.y,getState_Diameter:()=>via.diameterMil,getState_HoleDiameter:()=>via.holeMil,
    getState_ViaType:()=>via.viaType,getState_PrimitiveLock:()=>via.locked}];
  const documentSource='{"type":"DOCHEAD"}||'+JSON.stringify({docType:'PCB',uuid:'pcb',client:'0123456789abcdef',updateTime:1794538918128,version:'1794538918128'})+'|';
  f.eda.sys_FileManager={getDocumentSource:async()=>documentSource};
  f.args.footprintViaInitializationProof={schema:'footprint-via-initialization/v1',pcbUuid:'pcb',documentSource,vias:[structuredClone(via)]};
  return f;
}
test('initialization defers imported vias without saving or changing layers until source-bound proof arrives',async()=>{
  const f=viaInitializationFixture();delete f.args.footprintViaInitializationProof;
  const result=await execute(f);assert.equal(result.ok,true);assert.equal(result.initializationDeferred,true);
  assert.deepEqual(f.layerWrites,[]);assert.deepEqual(f.writes,[]);assert.equal(result.saved,undefined);
});
test('initialization permits proven footprint vias only while source and complete API geometry remain identical',async()=>{
  const f=viaInitializationFixture(),result=await execute(f);assert.equal(result.ok,true,result.error);
  assert.deepEqual(f.layerWrites,[4]);assert.equal(result.footprintViaCount,1);
});
for(const [name,change] of [
  ['source',f=>f.args.footprintViaInitializationProof.documentSource='stale'],
  ['PCB',f=>f.args.footprintViaInitializationProof.pcbUuid='other'],
  ['VIA coordinate',f=>f.args.footprintViaInitializationProof.vias[0].x+=.001],
  ['VIA identity',f=>f.args.footprintViaInitializationProof.vias[0].id='unknown'],
  ['extra VIA',f=>f.args.footprintViaInitializationProof.vias.push(structuredClone(f.args.footprintViaInitializationProof.vias[0]))],
  ['unproven VIA',f=>delete f.args.footprintViaInitializationProof.vias[0].footprintVia],
])test('initialization refuses changed footprint VIA proof '+name,async()=>{
  const f=viaInitializationFixture();change(f);const result=await execute(f);assert.equal(result.ok,false);assert.deepEqual(f.layerWrites,[]);
});
