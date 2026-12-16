import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildRestorePlan, verifyRestore } from '../../02-pcb-generator/assets/runtime/interactive/restore.mjs';

const oldLine={id:'old',net:'S',layerId:1,x1:0,y1:0,x2:30,y2:0,widthMil:8};
const oldVia={id:'old-via',net:'OTHER',x:300,y:300,diameterMil:24,holeMil:12};
const segments=[
  {net:'S',layerId:1,x1:30,y1:0,x2:60,y2:0,widthMil:8},
  {net:'S',layerId:2,x1:60,y1:0,x2:90,y2:0,widthMil:8},
  {net:'S',layerId:2,x1:90,y1:0,x2:90,y2:0.1,widthMil:8},
];
const via={net:'S',x:60,y:0,diameterMil:24.0158,holeMil:12.0078};
const request={action:'connect_path',parameters:{net:'S',segments,vias:[via]}};
const constraints={pcb:{groundNets:['GND'],localRepair:{maxRemovedLines:8,maxAddedLines:8,maxAreaMil2:30000}}};
function fixture(){
  const before={components:[],lines:[oldLine],vias:[oldVia],pours:[],solidFills:[],copperLayers:4,readIntegrity:{complete:true}};
  const addedLines=segments.slice(0,2).map((s,i)=>({...s,id:'added-'+i}));
  const addedVia={...via,id:'added-via',diameterMil:24,holeMil:12};
  const current={...before,lines:[oldLine,...addedLines],vias:[oldVia,addedVia]};
  const act={created:[...segments.map((s,i)=>({kind:'line',id:'added-'+i,requested:s})),{kind:'via',id:'added-via',requested:via}],modified:[],removedLineIds:[],removedViaIds:[]};
  const options={operationId:'failed-path',act,unlocked:{lineIds:addedLines.map(l=>l.id),viaIds:[addedVia.id]}};
  return JSON.parse(JSON.stringify({before,current,request,constraints,options}));
}
const plan=f=>buildRestorePlan(f.before,f.current,f.request,f.constraints,f.options);

test('partial additive path with existing vias restores only the evidence-owned additions',()=>{
  const f=fixture(),p=plan(f);
  assert.equal(p.schema,'pcb-additive-path-restore/v1');
  assert.deepEqual(p.currentLines.map(l=>l.id),['added-0','added-1']);
  assert.deepEqual(p.currentVias.map(v=>v.id),['added-via']);
  assert.equal(verifyRestore(f.current,p).ok,false);
  assert.equal(verifyRestore(f.before,p).ok,true);
  assert.equal(verifyRestore({...f.before,vias:[]},p).ok,false);
  assert.equal(verifyRestore({...f.before,lines:[{...oldLine,id:'replacement'}]},p).ok,false);
  assert.equal(verifyRestore({...f.before,components:[{ref:'foreign'}]},p).ok,false);
});

test('path restoration rejects changed old copper, unowned additions, locks, malformed IDs and missing budgets',()=>{
  const mutations=[
    f=>{f.current.lines[0].x1+=1;},
    f=>{f.current.vias[0].holeMil+=1;},
    f=>{f.current.lines[1].id='unowned';},
    f=>{f.current.lines[1].x2+=1;},
    f=>{f.current.vias[1].x+=1;},
    f=>{f.current.lines[1].locked=true;},
    f=>{f.options.unlocked.viaIds=[];},
    f=>{delete f.options.act;},
    f=>{f.options.act.removedLineIds=['old'];},
    f=>{f.options.act.modified=[{id:'old'}];},
    f=>{f.options.act.created[1].id=f.options.act.created[0].id;},
    f=>{f.current.lines.push({...f.current.lines[1]});},
    f=>{f.current.pours=[{id:'pour'}];},
    f=>{f.current.readIntegrity.complete=false;},
    f=>{f.request.parameters.segments[0].net='OTHER';},
    f=>{f.constraints.pcb.groundNets=['S'];},
    f=>{f.constraints.pcb.localRepair.maxRemovedLines=1;},
    f=>{f.constraints.pcb.localRepair.maxAreaMil2=1;},
    f=>{delete f.constraints.pcb.localRepair;},
  ];
  for(const mutate of mutations){const f=fixture();mutate(f);assert.throws(()=>plan(f),e=>e.code==='RECOVERY_REQUIRED');}
});

const source=fs.readFileSync('02-pcb-generator/assets/runtime/interactive/code/agent-act.js','utf8');
const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
async function nativeRun({fault,deleteOk=true,drift=false,rounded=false,refreshFailure=false}={}){
  const f=fixture(),p=structuredClone(plan(f)),deleted={lines:[],vias:[]};let lines=f.current.lines,vias=f.current.vias,saved;
  const refreshed=[];let doneCalls=0;
  if(rounded){Object.assign(vias[1],{diameterMil:19.7,holeMil:12.1});Object.assign(p.currentVias[0],{diameterMil:19.7,holeMil:12.1});}
  if(drift)vias[1].holeMil+=1;
  const line=l=>({getState_PrimitiveId:()=>l.id,getState_Net:()=>l.net,getState_Layer:()=>l.layerId,
    getState_StartX:()=>l.x1,getState_StartY:()=>l.y1,getState_EndX:()=>l.x2,getState_EndY:()=>l.y2,getState_LineWidth:()=>l.widthMil});
  const via=v=>{let exact=false;return {getState_PrimitiveId:()=>v.id,getState_Net:()=>v.net,getState_X:()=>v.x,getState_Y:()=>v.y,
    getState_Diameter:()=>rounded&&!exact&&v.id==='added-via'?19.8:v.diameterMil,
    getState_HoleDiameter:()=>rounded&&!exact&&v.id==='added-via'?12.2:v.holeMil,isAsync:()=>true,
    reset:async()=>{refreshed.push(v.id);if(refreshFailure)throw Error('reset failed');exact=true;},done:async()=>{doneCalls++;}};};
  const row=(type,id,body)=>JSON.stringify({type,id})+'||'+JSON.stringify(body)+'|';
  const eda={dmt_Project:{getCurrentProjectInfo:async()=>({data:[{pcb:{uuid:'pcb'}}]})},dmt_EditorControl:{openDocument:async()=>{}},
    sys_FileManager:{getDocumentSource:async()=>[row('DOCHEAD','head',{docType:'PCB',uuid:'pcb'}),...vias.map(v=>row('VIA',v.id,{}))].join('\n')},
    pcb_PrimitiveComponent:{getAll:async()=>[]},
    pcb_PrimitiveLine:{getAll:async()=>lines.map(line),delete:async ids=>{deleted.lines.push(...ids);if(deleteOk)lines=lines.filter(l=>!ids.includes(l.id));return deleteOk;}},
    pcb_PrimitiveVia:{getAll:async()=>vias.map(via),delete:async ids=>{deleted.vias.push(...ids);vias=vias.filter(v=>!ids.includes(v.id));return true;}},
    sys_FileSystem:{saveFileToFileSystem:async(file,blob)=>{saved=JSON.parse(await blob.text());return true;}}};
  const result=await new AsyncFunction('__CLI__','eda','setTimeout',source)({args:{action:'restore_additions',restorePlan:p,fault,
    execution:{finishedPath:'receipt',taskId:'t',operationId:'r',dispatchId:'d',requestHash:'h'}}},eda,fn=>{fn();return 0;});
  return {result,saved,deleted,p,refreshed,doneCalls,board:{...f.before,lines,vias}};
}
test('native additive restoration deletes exact IDs and keeps old line and via',async()=>{
  const r=await nativeRun();assert.equal(r.result.ok,true);assert.equal(r.saved.finished,true);
  assert.deepEqual(r.deleted,{lines:['added-0','added-1'],vias:['added-via']});assert.equal(verifyRestore(r.board,r.p).ok,true);
});

test('native additive restoration refreshes exact selected via dimensions before deleting any copper',async()=>{
  const r=await nativeRun({rounded:true});assert.equal(r.result.ok,true);assert.deepEqual(r.refreshed,['added-via']);assert.equal(r.doneCalls,0);
  const failed=await nativeRun({rounded:true,refreshFailure:true});
  assert.equal(failed.result.ok,false);assert.deepEqual(failed.deleted,{lines:[],vias:[]});assert.equal(failed.doneCalls,0);
});
test('native partial deletion remains unverified with a failed completion receipt',async()=>{
  const r=await nativeRun({fault:{stage:'restore-after-delete'}});
  assert.equal(r.result.ok,false);assert.equal(r.saved.finished,true);assert.equal(r.saved.ok,false);
  assert.deepEqual(r.deleted.vias,[]);assert.equal(verifyRestore(r.board,r.p).ok,false);
});
test('native changed target or rejected deletion cannot report successful recovery',async()=>{
  const drift=await nativeRun({drift:true});assert.equal(drift.result.ok,false);assert.deepEqual(drift.deleted.lines,[]);
  const failed=await nativeRun({deleteOk:false});assert.equal(failed.result.ok,false);assert.equal(verifyRestore(failed.board,failed.p).ok,false);
});
