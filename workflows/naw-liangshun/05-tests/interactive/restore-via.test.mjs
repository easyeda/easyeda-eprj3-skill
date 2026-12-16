import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {buildRestorePlan,verifyRestore,singleViaRestoreSourceMatches} from '../../02-pcb-generator/assets/runtime/interactive/restore.mjs';

function fixture(){
  const before={components:[],lines:[{id:'line',net:'N',layerId:1,x1:0,y1:0,x2:40,y2:0,widthMil:8}],
    vias:[{id:'old',net:'GND',x:100,y:100,diameterMil:24,holeMil:12}],pours:[],solidFills:[],readIntegrity:{complete:true}};
  const parameters={net:'N',x:40,y:0,diameterMil:24,holeMil:12.1};
  const current=structuredClone(before);current.vias.push({...parameters,id:'new',holeMil:12.2});
  return {before,current,request:{action:'create_via',parameters},constraints:{pcb:{groundNets:['GND']}},
    options:{operationId:'failed',act:{created:[{kind:'via',id:'new'}],modified:[],removedLineIds:[],removedViaIds:[]},
      unlocked:{lineIds:['line'],viaIds:['new']}}};
}
const plan=f=>buildRestorePlan(f.before,f.current,f.request,f.constraints,f.options);
test('source/getter mismatch is isolated to the one deleted via and cannot hide other drift',()=>{
  const f=fixture();f.before.copperLayers=2;f.current.copperLayers=2;
  const nativeVia=v=>({id:v.id,net:v.net,x:v.x,y:v.y,diameter:v.diameterMil,holeDiameter:v.holeMil});
  const raw={ok:true,invalid:[],unsupportedCopper:[],tears:[],copperLayers:[1,2],pads:[],solidFills:[],pours:[],
    footprintVias:[],lines:f.before.lines.map(l=>({...l,layer:l.layerId,w:l.widthMil})),
    vias:[...f.before.vias.map(nativeVia),{...nativeVia(f.current.vias[1]),holeDiameter:12.1}]};
  const matches=()=>singleViaRestoreSourceMatches(raw,f.before,f.current,f.request,f.options.act);
  assert.equal(matches(),true);raw.vias[1].holeDiameter=13;assert.equal(matches(),false);
  raw.vias[1].holeDiameter=12.1;raw.vias[0].holeDiameter++;assert.equal(matches(),false);
  raw.vias[0].holeDiameter--;raw.lines[0].x2++;assert.equal(matches(),false);
  raw.lines[0].x2--;raw.vias.push({...raw.vias[1],id:'extra'});assert.equal(matches(),false);
});
test('dimension-mismatched single via can only restore the exact complete before board',()=>{
  const f=fixture(),p=plan(f);assert.equal(p.scope,'one-returned-via-deletion-only');
  assert.equal(p.currentVias[0].holeMil,12.2);assert.equal(p.requestedVia.holeMil,12.1);
  assert.equal(verifyRestore(f.current,p).ok,false);assert.equal(verifyRestore(f.before,p).ok,true);
  assert.equal(verifyRestore({...f.before,vias:[]},p).ok,false);
});
test('single-via restoration rejects side effects, unknown IDs, locks and incomplete evidence',()=>{
  const changes=[f=>{f.current.lines[0].x2++;},f=>{f.current.vias[0].holeMil++;},
    f=>{f.current.vias[1].x++;},f=>{f.current.vias[1].net='OTHER';},
    f=>{f.current.vias.push({...f.current.vias[1],id:'extra'});},f=>{f.current.vias[1].locked=true;},
    f=>{f.current.vias[1].holeMil=NaN;},f=>{f.current.vias[1].diameterMil=1;},
    f=>{f.options.act.created[0].id='other';},f=>{f.options.act.modified=[{id:'old'}];},
    f=>{f.options.act.removedLineIds=['line'];},f=>{delete f.options.act;},
    f=>{f.options.unlocked.viaIds=[];},f=>{f.current.readIntegrity.complete=false;},
    f=>{f.current.pours=[{id:'pour'}];},f=>{f.current.components=[{ref:'changed'}];},
    f=>{f.constraints.pcb.groundNets=['N'];}];
  for(const change of changes){const f=fixture();change(f);assert.throws(()=>plan(f),e=>e.code==='RECOVERY_REQUIRED');}
});
test('native single-via restoration deletes only the returned mismatched object',async()=>{
  const f=fixture(),p=plan(f);let vias=f.current.vias,receipt;const deleted=[];
  const primitive=v=>({getState_PrimitiveId:()=>v.id,getState_Net:()=>v.net,getState_X:()=>v.x,getState_Y:()=>v.y,
    getState_Diameter:()=>v.diameterMil,getState_HoleDiameter:()=>v.holeMil,isAsync:()=>true,reset:async()=>{}});
  const row=(type,id,body)=>JSON.stringify({type,id})+'||'+JSON.stringify(body)+'|';
  const eda={dmt_Project:{getCurrentProjectInfo:async()=>({data:[{pcb:{uuid:'pcb'}}]})},
    sys_FileManager:{getDocumentSource:async()=>[row('DOCHEAD','head',{docType:'PCB',uuid:'pcb'}),...vias.map(v=>row('VIA',v.id,{}))].join('\n')},
    dmt_EditorControl:{openDocument:async()=>{}},pcb_PrimitiveComponent:{getAll:async()=>[]},
    pcb_PrimitiveLine:{getAll:async()=>f.current.lines.map(l=>({getState_PrimitiveId:()=>l.id,getState_Net:()=>l.net}))},
    pcb_PrimitiveVia:{getAll:async()=>vias.map(primitive),delete:async ids=>{deleted.push(...ids);vias=vias.filter(v=>!ids.includes(v.id));return true;}},
    sys_FileSystem:{saveFileToFileSystem:async(file,blob)=>{receipt=JSON.parse(await blob.text());return true;}}};
  const source=fs.readFileSync('02-pcb-generator/assets/runtime/interactive/code/agent-act.js','utf8');
  const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
  const result=await new AsyncFunction('__CLI__','eda','setTimeout',source)({args:{action:'restore_additions',restorePlan:p,
    execution:{finishedPath:'receipt',taskId:'t',operationId:'r',dispatchId:'d',requestHash:'h'}}},eda,fn=>{fn();return 0;});
  assert.equal(result.ok,true);assert.equal(receipt.finished,true);assert.deepEqual(deleted,['new']);
  assert.equal(verifyRestore({...f.current,vias},p).ok,true);
});
