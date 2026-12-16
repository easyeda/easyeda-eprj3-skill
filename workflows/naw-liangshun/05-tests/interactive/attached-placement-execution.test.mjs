import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {attachedReceiptState} from '../../02-pcb-generator/assets/runtime/interactive/attached-placement-task.mjs';

const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
const run=new AsyncFunction('__CLI__','eda',fs.readFileSync('02-pcb-generator/assets/runtime/interactive/code/agent-attached-placement.js','utf8'));
const record=(type,id,body)=>JSON.stringify({type,id})+'||'+JSON.stringify(body)+'|';
function fixture(fault){
 const line={type:'LINE',id:'old-wire',body:{locked:false,net:'LOAD_B',layerId:2,startX:100,startY:200,endX:200,endY:200,width:12}};
 let source=[record('COMPONENT','unit-72',{x:100,y:200,angle:90,layerId:2,locked:false}),
  record('ATTR','name',{parentId:'unit-72',key:'Designator',value:'Z72',x:110,y:210}),
  record('ATTR','protected',{parentId:'other',key:'Value',value:'unchanged',x:400,y:500}),record(line.type,line.id,line.body)].join('\n');
 const result={events:[],receipts:[]};let current=[line.id];
 const args={pcbUuid:'board-fixture',objects:[line],before:{componentId:'unit-72',ref:'Z72',x:100,y:200,rotationDeg:90,layerId:2},
  poseRequest:{parameters:{x:120,y:190,rotationDeg:180,layerId:2}},
  paths:[[{net:'LOAD_B',layerId:2,x1:120,y1:190,x2:200,y2:190,widthMil:12}]],
  execution:{taskId:'synthetic',operationId:'move-72',requestHash:'hash',finishedPath:'receipt'}};
 const eda={dmt_Project:{getCurrentProjectInfo:async()=>({data:[{pcb:{uuid:'board-fixture'}}]})},dmt_EditorControl:{openDocument:async()=>true},
  sys_FileManager:{getDocumentSource:async()=>source,setDocumentSource:async text=>{result.events.push('move');if(fault==='move')throw Error('source rejected');source=text;return true;}},
  pcb_PrimitiveLine:{delete:async ids=>{result.events.push('delete');if(fault==='delete')return false;current=current.filter(id=>!ids.includes(id));source=source.split('\n').filter(l=>!l.includes('"id":"old-wire"')).join('\n');return true;},
   getAll:async()=>current.map(id=>({getState_PrimitiveId:()=>id})),create:async()=>{result.events.push('create');if(fault==='create')return null;current.push('new-wire');return {getState_PrimitiveId:()=>'new-wire'};}},
  pcb_Document:{save:async()=>{result.events.push('save');return fault!=='save';}},
  sys_FileSystem:{saveFileToFileSystem:async(path,blob)=>{if(fault==='receipt')return false;result.receipts.push(JSON.parse(await blob.text()));return true;}}};
 return {args,eda,result,source:()=>source};
}
test('attached execution deletes exact lines, moves unique source and rebuilds before saving',async()=>{
 const f=fixture(),out=await run({args:f.args},f.eda);assert.equal(out.ok,true);
 assert.deepEqual(f.result.events,['delete','move','create','save']);
 assert.deepEqual(f.result.receipts.map(r=>[r.phase,r.finished]),[['removed',false],['moved',false],['rebuilt',false],['saved',true]]);
 assert.match(f.source(),/"x":130,"y":200/);assert.match(f.source(),/"x":400,"y":500/);
 assert.equal(attachedReceiptState({receipt:f.result.receipts.at(-1),execution:f.args.execution,dispatched:true}),'saved');
});
test('exact same-pose copper rework never calls the source setter',async()=>{
 const f=fixture('move');f.args.unchangedPlacement=true;f.args.poseRequest.parameters={x:100,y:200,rotationDeg:90,layerId:2};
 const out=await run({args:f.args},f.eda);assert.equal(out.ok,true);assert.deepEqual(f.result.events,['delete','create','save']);
 assert.equal(f.result.receipts.some(r=>r.phase==='placement-preserved'),true);
});
test('same-pose angle aliases and source quantization preserve source without a late rejection',async()=>{
 for(const alias of [false,true]){
  const f=fixture('move'),original=f.eda.sys_FileManager.getDocumentSource;
  f.eda.sys_FileManager.getDocumentSource=async()=>(await original()).replace('"x":100,"y":200,"angle":90','"x":100.00005,"y":200.00005,"angle":-270');
  f.args.unchangedPlacement=true;f.args.before.rotationDeg=alias?-270:90;
  f.args.poseRequest.parameters={x:100,y:200,rotationDeg:90,layerId:2};
  const out=await run({args:f.args},f.eda);assert.equal(out.ok,true,JSON.stringify(out));
  assert.deepEqual(f.result.events,['delete','create','save']);
  assert.match(await f.eda.sys_FileManager.getDocumentSource(),/"x":100.00005,"y":200.00005,"angle":-270/);
 }
});
test('tampered unchanged-placement requests reject before removing any copper',async()=>{
 for(const patch of [{x:101},{y:201},{rotationDeg:180},{layerId:1}]){
  const f=fixture();f.args.unchangedPlacement=true;
  f.args.poseRequest.parameters={x:100,y:200,rotationDeg:90,layerId:2,...patch};
  const out=await run({args:f.args},f.eda);assert.equal(out.writeStarted,false);assert.deepEqual(f.result.events,[]);
 }
});
for(const stage of ['delete','move','create','save'])test('partial '+stage+' failure stays uncertain and is never reported saved',async()=>{
 const f=fixture(stage),out=await run({args:f.args},f.eda);assert.equal(out.ok,false);assert.equal(out.writeStarted,true);
 assert.equal(f.result.receipts.at(-1).finished,true);assert.equal(attachedReceiptState({receipt:f.result.receipts.at(-1),execution:f.args.execution,dispatched:true}),'uncertain');
 assert.equal(f.result.events.filter(e=>e==='delete').length,1);
});
test('stale selected copper and stale component identity fail before mutation',async()=>{
 for(const mutate of [f=>f.args.objects[0].body.width=13,f=>f.args.before.rotationDeg=0,f=>f.args.before.ref='Z73']){
  const f=fixture();mutate(f);const out=await run({args:f.args},f.eda);assert.equal(out.writeStarted,false);assert.deepEqual(f.result.events,[]);
  assert.equal(attachedReceiptState({receipt:f.result.receipts.at(-1),execution:f.args.execution,dispatched:true}),'not-executed');
 }
});
test('receipt failure and pending source call cannot produce confirmed completion',async()=>{
 const f=fixture('receipt');await assert.rejects(run({args:f.args},f.eda),/receipt/);assert.equal(f.result.events.includes('create'),false);
 const g=fixture();let release;g.eda.sys_FileManager.setDocumentSource=()=>new Promise(r=>{release=r;});
 const pending=run({args:g.args},g.eda);while(!release)await Promise.resolve();
 assert.equal(g.result.receipts.at(-1).finished,false);release(true);await pending;assert.equal(g.result.receipts.at(-1).finished,true);
});
test('settlement requires bound finished receipt after dispatch and proves no-dispatch separately',()=>{
 const {args}=fixture(),execution=args.execution,receipt={...execution,finished:true,writeStarted:true,ok:true,phase:'saved'};
 assert.equal(attachedReceiptState({receipt:null,execution,dispatched:false}),'not-dispatched');
 assert.equal(attachedReceiptState({receipt:null,execution,dispatched:true}),'uncertain');
 for(const patch of [{finished:false},{taskId:'other'},{requestHash:'other'},{finishedPath:'other'},{writeStarted:false},{phase:'moved'}])
  assert.equal(attachedReceiptState({receipt:{...receipt,...patch},execution,dispatched:true}),'uncertain');
 assert.equal(attachedReceiptState({receipt,execution,dispatched:false}),'uncertain');
});
test('via transaction journals exact deletion and recreation, and retains partial failures',async()=>{
 for(const fault of [null,'via-delete','via-create']){
  const f=fixture(),object={type:'VIA',id:'old-hole',body:{locked:false,netName:'LOAD_B',centerX:200,centerY:200,viaDiameter:24,holeDiameter:12}};
  f.args.viaMoves=[{object,before:{id:'old-hole'},after:{net:'LOAD_B',x:220,y:190,diameterMil:24,holeMil:12}}];
  const original=f.eda.sys_FileManager.getDocumentSource;
  let removed=false;f.eda.sys_FileManager.getDocumentSource=async()=>await original()+(removed?'':'\n'+record('VIA',object.id,object.body));
  f.eda.pcb_PrimitiveVia={delete:async ids=>{assert.deepEqual(ids,['old-hole']);f.result.events.push('via-delete');removed=fault!=='via-delete';return removed;},
   getAll:async()=>removed?[]:[{getState_PrimitiveId:()=>'old-hole'}],
   create:async(...args)=>{assert.deepEqual(args,['LOAD_B',220,190,12,24,0]);f.result.events.push('via-create');return fault==='via-create'?null:{getState_PrimitiveId:()=>'new-hole'};}};
  const out=await run({args:f.args},f.eda),receipt=f.result.receipts.at(-1);
  assert.equal(out.ok,!fault,JSON.stringify(out));assert.equal(receipt.finished,true);
  assert.equal(attachedReceiptState({receipt,execution:f.args.execution,dispatched:true}),fault?'uncertain':'saved');
  if(!fault){assert.deepEqual(receipt.createdVias,['new-hole']);assert.deepEqual(receipt.removedVias,['old-hole']);
   assert.deepEqual(f.result.events,['delete','via-delete','move','via-create','create','save']);}
 }
});
