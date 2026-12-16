import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {bindFootprintVias} from '../../02-pcb-generator/assets/runtime/scripts/pcb-footprint-vias.mjs';
import {geometryHash,physicalHash} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';

const script=fs.readFileSync(new URL('../../02-pcb-generator/assets/runtime/interactive/code/agent-observe.js',import.meta.url),'utf8');
const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
const observe=new AsyncFunction('__CLI__','eda',script);
const record=(type,id,body)=>JSON.stringify({type,id})+'||'+JSON.stringify(body)+'|';
const sourceOf=doc=>[record('DOCHEAD','head',{docType:doc.docType,uuid:doc.meta.uuid}),
  ...doc.recs.map(r=>record(r.type,r.id,r.body))].join('\n');

function fixture({diameter=19.7,hole=12,footprintVia=false}={}){
  const counters={reset:0,footprintReset:0,write:0};
  const standalone={type:'VIA',id:'route-via',body:{centerX:50,centerY:60,viaDiameter:diameter,
    holeDiameter:hole,netName:'SIGNAL',viaType:'NORMAL',locked:false}};
  const component={type:'COMPONENT',id:'part',body:{x:100,y:200,angle:0,layerId:1,footprintPrimitives:true,
    attrs:{Designator:'IC_A',Footprint:'fp'}}};
  const raw={docs:[{docType:'PCB',meta:{uuid:'pcb'},recs:[component,standalone]},
    {docType:'FOOTPRINT',meta:{uuid:'fp'},recs:footprintVia?[{type:'VIA',id:'local-via',body:{centerX:20,centerY:40,
      viaDiameter:23.622,holeDiameter:11.812,netName:'RETURN',viaType:'NORMAL',locked:false}}]:[]}]};
  const source={text:sourceOf(raw.docs[0])};
  const makeVia=(id,net,x,y,d,h,isFootprint=false)=>{
    let currentId=id,currentAsync=true,currentDiameter=isFootprint?23.6:Math.round(d/2*10)/10*2;
    let currentHole=isFootprint?11.8:Math.round(h*10)/10;
    return {getState_PrimitiveId:()=>currentId,getState_Net:()=>net,getState_X:()=>x,getState_Y:()=>y,
      getState_Diameter:()=>currentDiameter,getState_HoleDiameter:()=>currentHole,getState_ViaType:()=>0,
      getState_PrimitiveLock:()=>false,isAsync:()=>currentAsync,
      reset:async()=>{counters[isFootprint?'footprintReset':'reset']++;currentDiameter=d;currentHole=h;},
      done:async()=>{counters.write++;throw Error('READ_ONLY_TEST_WRITE');},
      changeId:value=>{currentId=value;},changeMode:value=>{currentAsync=value;}};
  };
  const via=makeVia('route-via','SIGNAL',50,60,diameter,hole),vias=[via];
  if(footprintVia)vias.push(makeVia('partlocal-via','RETURN',120,240,23.622,11.812,true));
  const pin={padNumber:'1',net:'RETURN',x:100,y:200,layer:1,rotation:0,pad:['RECT',30,12]};
  const comp={getState_PrimitiveId:()=> 'part',getState_Designator:()=> 'IC_A',getState_X:()=>100,
    getState_Y:()=>200,getState_Rotation:()=>0,getState_Layer:()=>1};
  const eda={dmt_Project:{getCurrentProjectInfo:async()=>({data:[{pcb:{uuid:'pcb'}}]})},
    dmt_EditorControl:{openDocument:async()=>{}},pcb_Layer:{getTheNumberOfCopperLayers:async()=>2},
    pcb_PrimitiveComponent:{getAll:async()=>[comp],getAllPinsByPrimitiveId:async()=>[pin]},
    pcb_PrimitivePolyline:{getAll:async()=>[]},pcb_PrimitiveLine:{getAll:async()=>[]},
    pcb_PrimitiveVia:{getAll:async()=>vias},pcb_PrimitivePour:{getAll:async()=>[]},
    pcb_PrimitiveFill:{getAll:async()=>[]},pcb_Net:{getAllNetsName:async()=>['SIGNAL','RETURN']},
    sys_FileManager:{getDocumentSource:async()=>source.text,
      getDocumentFootprintSources:async()=>[{footprintUuid:'fp',documentSource:sourceOf(raw.docs[1])}],
      setDocumentSource:async()=>{counters.write++;throw Error('READ_ONLY_TEST_WRITE');}}};
  return {eda,source,raw,via,vias,counters};
}

test('live copper arcs block routing observations and bind their exact geometry',async()=>{
  const f=fixture(),before=await observe({args:{}},f.eda);
  const arc={layerId:2,netName:'RETURN',startX:15,startY:30,endX:30,endY:45,angle:90,width:8};
  const append=(id,body)=>{f.source.text+='\n'+record('ARC',id,body);};
  append('silk-curve',{...arc,layerId:3});
  append('copper-curve',arc);
  const blocked=await observe({args:{}},f.eda);
  assert.equal(blocked.readIntegrity.complete,false);
  assert.deepEqual(blocked.unsupportedCopper,[{...arc,id:'copper-curve',type:'ARC'}]);
  assert.notEqual(geometryHash(blocked),geometryHash(before));
  assert.notEqual(physicalHash(blocked),physicalHash(before));
  append('copper-curve',{...arc,angle:-90});
  const changed=await observe({args:{}},f.eda);
  assert.notEqual(geometryHash(changed),geometryHash(blocked));
  f.source.text+='\n'+JSON.stringify({type:'ARC',id:'copper-curve'})+'|||';
  const deleted=await observe({args:{}},f.eda);
  assert.equal(deleted.readIntegrity.complete,true);
  assert.equal(geometryHash(deleted),geometryHash(before));
  assert.equal(f.counters.write,0);
});

test('executed observer refreshes standalone via precision without a canvas write',async()=>{
  const f=fixture(),before=f.source.text,result=await observe({args:{}},f.eda);
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.equal(result.readIntegrity.complete,true,JSON.stringify(result.readIntegrity));
  assert.equal(result.vias[0].diameterMil,19.7);assert.equal(result.vias[0].holeMil,12);
  assert.equal(result.readIntegrity.vias.inventoryComplete,true);
  assert.equal(f.counters.reset,1);assert.equal(f.counters.write,0);assert.equal(f.source.text,before);
});

test('exact refresh leaves already representable via dimensions unchanged',async()=>{
  const f=fixture({diameter:20,hole:10}),result=await observe({args:{}},f.eda);
  assert.equal(result.readIntegrity.complete,true);
  assert.equal(result.vias[0].diameterMil,20);assert.equal(result.vias[0].holeMil,10);
  assert.equal(f.counters.write,0);
});

for(const [name,mutate] of [
  ['reset unavailable',f=>{delete f.via.reset;}],
  ['synchronous primitive',f=>{f.via.changeMode(false);}],
  ['reset rejection',f=>{f.via.reset=async()=>{throw Error('REFRESH_FAILED');};}],
  ['identity change',f=>{f.via.reset=async()=>{f.via.changeId('different');};}],
  ['mode change',f=>{f.via.reset=async()=>{f.via.changeMode(false);};}],
])test('exact standalone observation refuses '+name,async()=>{
  const f=fixture();mutate(f);const result=await observe({args:{}},f.eda);
  assert.equal(result.ok,true);assert.equal(result.readIntegrity.complete,false);
  assert.equal(result.readIntegrity.vias.failed,1);assert.equal(result.vias.length,0);assert.equal(f.counters.write,0);
});

for(const [name,mutate] of [
  ['missing source',f=>{delete f.eda.sys_FileManager;}],
  ['wrong PCB',f=>{f.source.text=f.source.text.replace('\"uuid\":\"pcb\"','\"uuid\":\"other\"');}],
  ['missing DOCHEAD',f=>{f.source.text=f.source.text.split('\n').slice(1).join('\n');}],
  ['extra PCB document',f=>{f.source.text+='\n'+record('DOCHEAD','other',{docType:'PCB',uuid:'other'});}],
  ['embedded footprint document',f=>{f.source.text+='\n'+record('DOCHEAD','fp',{docType:'FOOTPRINT',uuid:'fp'});}],
  ['duplicate standalone ID',f=>{f.source.text+='\n'+record('VIA','route-via',f.raw.docs[0].recs[1].body);}],
  ['VIA before DOCHEAD',f=>{const rows=f.source.text.split('\n');f.source.text=[rows[2],rows[0],rows[1]].join('\n');}],
  ['tombstone VIA',f=>{f.source.text+='\n'+JSON.stringify({type:'VIA',id:'deleted'})+'|||';}],
  ['malformed record',f=>{f.source.text+='\nBROKEN';}],
  ['footprint capture failure',f=>{f.eda.sys_FileManager.getDocumentFootprintSources=async()=>[{footprintUuid:'fp',documentSource:null}];}],
])test('standalone inventory fails closed on '+name,async()=>{
  const f=fixture();mutate(f);const result=await observe({args:{}},f.eda);
  assert.equal(result.ok,true);assert.equal(result.readIntegrity.complete,false);
  assert.equal(result.readIntegrity.vias.inventoryComplete,false);assert.ok(result.readIntegrity.vias.inventoryError);
  assert.equal(f.counters.reset,0);assert.equal(f.counters.write,0);assert.equal(result.vias.length,0);
});

test('source standalone inventory must be covered by the API collection',async()=>{
  const f=fixture();f.vias.length=0;const result=await observe({args:{}},f.eda);
  assert.equal(result.ok,true);assert.equal(result.readIntegrity.complete,false);
  assert.deepEqual(result.readIntegrity.vias.missingStandaloneViaIds,['route-via']);
  assert.equal(result.readIntegrity.vias.inventoryComplete,false);assert.equal(f.counters.write,0);
});

test('duplicate API via identity cannot produce a complete observation',async()=>{
  const f=fixture();f.vias.push(f.via);const result=await observe({args:{}},f.eda);
  assert.equal(result.ok,true);assert.equal(result.readIntegrity.complete,false);
  assert.equal(result.readIntegrity.vias.failed,1);assert.equal(f.counters.reset,1);assert.equal(f.counters.write,0);
});

test('footprint via keeps its existing quantized binding while standalone via is exact',async()=>{
  const f=fixture({footprintVia:true}),result=await observe({args:{}},f.eda);
  assert.equal(result.ok,true);assert.equal(result.readIntegrity.complete,true,JSON.stringify(result.readIntegrity));
  assert.equal(result.vias[0].diameterMil,19.7);assert.equal(result.vias[1].diameterMil,23.6);
  assert.equal(result.vias[1].holeMil,11.8);
  assert.equal(f.counters.reset,1);assert.equal(f.counters.footprintReset,0);assert.equal(f.counters.write,0);
  const bound=bindFootprintVias(f.raw,result);
  assert.equal(bound.items.length,1);assert.equal(bound.vias[1].footprintVia.componentId,'part');
});
