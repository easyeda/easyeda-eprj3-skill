import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {readBoard} from '../../02-pcb-generator/assets/runtime/interactive/observe.mjs';
import {ensureTaskDirs,writeState} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {writeSession} from '../../02-pcb-generator/assets/runtime/interactive/session.mjs';
import {withCliTransport} from '../../02-pcb-generator/assets/runtime/workflow/lib/lceda.mjs';

const code=fs.readFileSync(new URL('../../02-pcb-generator/assets/runtime/interactive/code/agent-observe.js',import.meta.url),'utf8');
const record=(type,id,body)=>JSON.stringify({type,id})+'||'+JSON.stringify(body)+'|';
async function loadingBoard({empty=false,expectedComponentCount=1,permanent=false,nativeReady}={}){
  let now=0,reads=0,details=0,drc=0,readyCalls=0;
  const component={getState_PrimitiveId:()=> 'part',getState_Designator:()=> 'PART_A',getState_X:()=>100,
    getState_Y:()=>200,getState_Rotation:()=>0,getState_Layer:()=>1};
  const eda={dmt_Project:{getCurrentProjectInfo:async()=>({data:[{pcb:{uuid:'pcb'}}]})},
    dmt_EditorControl:{openDocument:async()=> 'tab'},
    pcb_PrimitiveComponent:{getAll:async()=>{reads++;return empty||permanent||reads<20?[]:[component];},getAllPinsByPrimitiveId:async()=>[]},
    pcb_Layer:{getTheNumberOfCopperLayers:async()=>{details++;return 4;}},
    pcb_PrimitivePolyline:{getAll:async()=>[]},pcb_PrimitiveLine:{getAll:async()=>[]},
    pcb_PrimitiveVia:{getAll:async()=>[]},pcb_PrimitivePour:{getAll:async()=>[]},pcb_PrimitiveFill:{getAll:async()=>[]},
    pcb_Net:{getAllNetsName:async()=>[]},pcb_Drc:{check:async()=>{drc++;return [];}},
    sys_FileManager:{getDocumentSource:async()=>record('DOCHEAD','head',{docType:'PCB',uuid:'pcb'}),
      getDocumentFootprintSources:async()=>[{footprintUuid:'fp',documentSource:record('DOCHEAD','head',{docType:'FOOTPRINT',uuid:'fp'})}]}};
  if(nativeReady!==undefined)eda.dmt_EditorControl.waitForDocumentReady=async(uuid,timeout)=>{
    assert.equal(uuid,'pcb');assert.equal(timeout,30000);assert.equal(reads,0);readyCalls++;return nativeReady;
  };
  const result=await vm.runInNewContext('(async()=>{'+code+'})()',{
    __CLI__:{args:{expectedComponentCount,includeDrc:true}},eda,TextEncoder,TextDecoder,btoa,
    Date:{now:()=>now},setTimeout:fn=>{now+=100;queueMicrotask(fn);}});
  return {result,reads,details,drc,now,readyCalls};
}

test('official document readiness precedes every native object query when available',async()=>{
  const r=await loadingBoard({nativeReady:true});
  assert.equal(r.result.ok,true);assert.equal(r.readyCalls,1);assert.ok(r.reads>=20);
});

test('a failed official readiness barrier cannot fall back to an empty or populated collection',async()=>{
  const r=await loadingBoard({nativeReady:false});
  assert.equal(r.result.ok,false);assert.match(r.result.error,/PCB_DOCUMENT_NOT_READY/);
  assert.equal(r.readyCalls,1);assert.equal(r.reads,0);assert.equal(r.drc,0);
});

test('cold observation waits for the bound component count before reading layers or DRC',async()=>{
  const r=await loadingBoard();
  assert.equal(r.result.ok,true);assert.equal(r.result.components.length,1);
  assert.ok(r.reads>=20);assert.equal(r.details,1);assert.equal(r.drc,1);
});

test('an empty native API cannot be reported as a complete known populated board',async()=>{
  const r=await loadingBoard({permanent:true});
  assert.equal(r.result.ok,false);assert.match(r.result.error,/COMPONENT.*READY/i);
  assert.equal(r.details,0);assert.equal(r.drc,0);assert.ok(r.now<=31000);
});

test('an explicitly empty board remains observable during initialization',async()=>{
  const r=await loadingBoard({empty:true,expectedComponentCount:0});
  assert.equal(r.result.ok,true);assert.equal(r.result.components.length,0);assert.equal(r.reads,1);
});

test('invalid expected counts fail before the board is queried',async()=>{
  for(const expectedComponentCount of [-1,1.5,'1']){
    const r=await loadingBoard({expectedComponentCount});
    assert.equal(r.result.ok,false);assert.equal(r.reads,0);assert.equal(r.drc,0);
  }
});

test('task observation binds and independently checks the saved baseline component count',async()=>{
  const id='test-observe-readiness-'+process.pid+'-'+Date.now(),d=ensureTaskDirs(id);
  assert.ok(path.resolve(d.base).startsWith(path.resolve('runtime/interactive')+path.sep));
  try{
    writeState(id,{baseline:{components:2}});writeSession(id,{sessionId:'synthetic-observe-readiness'});
    let passed;
    const transport={execute:async args=>{
      passed=JSON.parse(args[args.indexOf('--args')+1]);
      return {ok:true,value:{ok:true,components:[],vias:[],readIntegrity:{complete:true}}};
    }};
    const r=await withCliTransport(transport,()=>readBoard(id));
    assert.equal(passed.expectedComponentCount,2);assert.equal(r.ok,false);
    assert.equal(r.code,'SESSION_LOST');assert.equal(r.needsReconcile,true);
  }finally{fs.rmSync(d.base,{recursive:true,force:true});}
});
