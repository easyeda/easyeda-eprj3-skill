import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { verifyOutcome } from '../../02-pcb-generator/assets/runtime/interactive/executor.mjs';
import { moveApiPads } from '../../02-pcb-generator/assets/runtime/workflow/lib/placement-geometry.mjs';

const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
const run=new AsyncFunction('__CLI__','eda','setTimeout',fs.readFileSync('02-pcb-generator/assets/runtime/interactive/code/agent-source-layout.js','utf8'));
const record=(head,body)=>JSON.stringify(head)+'||'+JSON.stringify(body)+'|';
const source=(pose={},duplicate=false)=>[
  record({type:'COMPONENT',id:'c1'},{x:100,y:100,angle:0,layerId:1,...pose}),
  record({type:'ATTR',id:'a1'},{parentId:'c1',key:'Designator',value:'R1',x:110,y:110}),
  ...(duplicate?[record({type:'COMPONENT',id:'c2'},{x:200,y:100,angle:0,layerId:1}),record({type:'ATTR',id:'a2'},{parentId:'c2',key:'Designator',value:'R1'})]:[]),
].join('\n');
function fixture(src=source(),saved=true){
  const result={writes:[],receipts:[]};
  const args={action:'move_component',target:{ref:'R1',componentId:'c1'},before:{componentId:'c1',ref:'R1',x:100,y:100,rotationDeg:0,layerId:1},parameters:{x:120,y:100},
    execution:{taskId:'mock',dispatchId:'dispatch',requestHash:'hash',finishedPath:'finished.json'}};
  const eda={sys_FileManager:{getDocumentSource:async()=>src,setDocumentSource:async text=>{result.writes.push(text);return true;}},
    pcb_Document:{save:async()=>saved},sys_FileSystem:{saveFileToFileSystem:async(path,blob)=>{result.receipts.push({path,...JSON.parse(await blob.text())});return true;}}};
  return {args,eda,result};
}
test('injected source move preserves records and writes a bound completion receipt',async()=>{
  const f=fixture(),out=await run({args:f.args},f.eda,setTimeout);
  assert.equal(out.ok,true);assert.equal(f.result.writes.length,1);assert.match(f.result.writes[0],/"x":120/);
  assert.equal(out.attrs[0].after.x,130);assert.equal(f.result.receipts[0].finished,true);assert.equal(f.result.receipts[0].dispatchId,'dispatch');assert.equal(f.result.receipts[0].requestHash,'hash');
});
test('source flip moves only the bound component and its matching face attributes',async()=>{
  const f=fixture([
    record({type:'COMPONENT',id:'c1'},{x:100,y:100,angle:0,layerId:1}),
    record({type:'ATTR',id:'a1'},{parentId:'c1',key:'Designator',value:'R1',layerId:3,x:110,y:110,angle:0,zIndex:10}),
    record({type:'ATTR',id:'a2'},{parentId:'c1',key:'Footprint',layerId:3,x:null,y:null,angle:0,zIndex:11}),
    record({type:'ATTR',id:'other'},{parentId:'unrelated',layerId:3,x:10,y:10,angle:0,zIndex:12}),
  ].join('\n'));
  Object.assign(f.args.parameters,{rotationDeg:180,layerId:2});
  const out=await run({args:f.args},f.eda,setTimeout);
  assert.equal(out.ok,true,out.error);
  const body=f.result.writes[0].split('\n').map(line=>JSON.parse(line.split('||')[1].slice(0,-1)));
  assert.deepEqual(body.map(a=>[a.layerId,a.angle,a.x,a.y,a.zIndex]),
    [[2,180,120,100,undefined],[4,180,130,110,10],[4,180,null,null,11],[3,0,10,10,12]]);
});
for(const [name,src] of [['duplicate',source({},true)],['stale angle',source({angle:90})],['stale layer',source({layerId:2})]]){
  test('injected source refuses '+name+' before mutating and still finishes',async()=>{
    const f=fixture(src),out=await run({args:f.args},f.eda,setTimeout);
    assert.equal(out.ok,false);assert.equal(f.result.writes.length,0);assert.equal(f.result.receipts.length,1);assert.equal(f.result.receipts[0].ok,false);
  });
}
test('save failure finishes with failure after reporting the possible source write',async()=>{
  const f=fixture(source(),false),out=await run({args:f.args},f.eda,setTimeout);
  assert.equal(out.ok,false);assert.equal(f.result.writes.length,1);assert.equal(f.result.receipts[0].ok,false);assert.match(out.error,/save/);
});
test('caller timeout cannot produce a premature completion receipt',async()=>{
  const f=fixture();f.args.fault={stage:'after-write-delay',delayMs:100};
  let release;const running=run({args:f.args},f.eda,resolve=>{release=resolve;});
  while(!release)await Promise.resolve();
  assert.equal(f.result.writes.length,1);assert.equal(f.result.receipts.length,0);
  release();assert.equal((await running).ok,true);assert.equal(f.result.receipts[0].finished,true);
});
test('completion receipt write failure cannot report success',async()=>{
  const f=fixture();f.eda.sys_FileSystem.saveFileToFileSystem=async()=>false;
  await assert.rejects(run({args:f.args},f.eda,setTimeout),/completion receipt/);
});
function boards(){
  const part=(ref,x)=>({ref,componentId:ref,x,y:100,rotationDeg:0,layerId:1,pads:[{padNumber:'1',net:'S',x:x+10,y:100,w:8,h:12,hw:4,hh:6,rotationDeg:0,layerId:1,through:false}]});
  const before={components:[part('R1',100),part('R2',300)],lines:[],vias:[],pours:[],copperLayers:2,outline:{bbox:{x0:0,y0:0,x1:500,y1:500}}};
  const request={action:'move_component',target:{ref:'R1'},parameters:{x:120,y:100,rotationDeg:90,layerId:2}},after=structuredClone(before);
  after.components[0]={...before.components[0],...request.parameters,pads:moveApiPads(before.components[0],request.parameters)};
  return {before,after,request};
}
test('single object proof verifies transformed bottom pads, unchanged pose defaults and protected objects',()=>{
  const f=boards();assert.equal(verifyOutcome(f.before,f.after,f.request,{},{}).ok,true);
  for(const mutate of [a=>a.components[1].x++,a=>a.components[0].pads[0].net='OTHER',a=>a.components[0].pads[0].padNumber='2',a=>a.components[0].pads[0].x++,a=>a.lines.push({id:'foreign'}),a=>a.outline.bbox.x0++,a=>a.components.push({...a.components[0]})]){
    const after=structuredClone(f.after);mutate(after);assert.equal(verifyOutcome(f.before,after,f.request,{},{}).ok,false);
  }
  delete f.request.parameters.rotationDeg;assert.equal(verifyOutcome(f.before,f.after,f.request,{},{}).ok,false);
});

test('object-shaped API rejection preserves readable diagnostic detail and a failed receipt',async()=>{
 const f=fixture();f.eda.sys_FileManager.setDocumentSource=async()=>{throw {message:{code:'SOURCE_REJECTED',reason:'invalid pad serialization'},code:'SOURCE_REJECTED'};};
 const out=await run({args:f.args},f.eda,setTimeout);
 assert.equal(out.ok,false);assert.match(out.error,/invalid pad serialization/);assert.equal(out.errorDetail.code,'SOURCE_REJECTED');assert.match(out.errorDetail.serialized,/SOURCE_REJECTED/);assert.equal(f.result.receipts.length,1);assert.equal(f.result.receipts[0].ok,false);
});
