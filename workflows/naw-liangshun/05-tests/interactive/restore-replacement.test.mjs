import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {buildRestorePlan,verifyRestore} from '../../02-pcb-generator/assets/runtime/interactive/restore.mjs';
import {physicalHash} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {sha256,stableStringify} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import {checkSegment,buildRules} from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';
import {validateCustomPath} from '../../02-pcb-generator/assets/runtime/interactive/candidates.mjs';

function fixture(){
  const old={id:'old',net:'SIGNAL',layerId:1,x1:100,y1:100,x2:200,y2:100,widthMil:8};
  const oldVia={id:'old-via',net:'SIGNAL',x:200,y:100,diameterMil:24,holeMil:12};
  const other={...old,id:'protected',net:'OTHER',y1:400,y2:400};
  const before={components:[],lines:[old,other],vias:[oldVia],pours:[],solidFills:[],copperLayers:2,readIntegrity:{complete:true}};
  const segments=[{...old,id:undefined,x2:250}, {...old,id:undefined,x1:250,x2:250.024}].map(({id,...s})=>s);
  const via={net:'SIGNAL',x:250,y:100,diameterMil:24,holeMil:12};
  const current={...before,lines:[other,{...segments[0],id:'new-line'}],vias:[{...via,id:'new-via'}]};
  const limits={maxRemovedLines:5,maxAddedLines:5,maxRemovedVias:2,maxAddedVias:2,maxAreaMil2:100000};
  const constraints={pcb:{groundNets:['GND'],localRepair:limits}};
  const localPlan={schema:'pcb-local-repair-plan/v1',net:'SIGNAL',physicalHash:physicalHash(before),
    constraintsHash:sha256(stableStringify(constraints)),beforeLines:[old],beforeVias:[oldVia],segments,vias:[via],
    parameters:{x0:80,y0:80,x1:280,y1:130},effectiveLimits:limits};
  localPlan.planHash=sha256(stableStringify(localPlan));
  const request={action:'replace_copper',parameters:{planHash:localPlan.planHash}};
  const act={ok:true,modified:[],removedLineIds:['old'],removedViaIds:['old-via'],created:[
    ...segments.map((s,i)=>({kind:'line',id:i?'dropped-line':'new-line',requested:s})),{kind:'via',id:'new-via',requested:via}]};
  const options={operationId:'failed-replacement',localPlan,act,unlocked:{lineIds:['new-line'],viaIds:['new-via']}};
  return structuredClone({before,current,request,constraints,options});
}
const plan=f=>buildRestorePlan(f.before,f.current,f.request,f.constraints,f.options);
test('finished partial replacement restores old copper while preserving unrelated object identities',()=>{
  const f=fixture(),p=plan(f);
  assert.equal(p.schema,'pcb-local-replacement-restore/v1');
  const restored=structuredClone(f.before);restored.lines[0].id='restored';restored.vias[0].id='restored-via';
  assert.equal(verifyRestore(restored,p).ok,true);assert.equal(verifyRestore(f.current,p).ok,false);
  assert.deepEqual(verifyRestore(restored,p).diff.createdViaIds,['restored-via']);
  restored.lines[1].x2+=1e-12;assert.equal(verifyRestore(restored,p).ok,true);
  restored.lines[1].x2+=.001;assert.equal(verifyRestore(restored,p).ok,false);
  restored.lines[1].x2=f.before.lines[1].x2;
  for(const mutate of [b=>b.lines[1].id='changed',b=>b.vias[0].holeMil++,b=>b.components.push({ref:'foreign'})]){
    const b=structuredClone(restored);mutate(b);assert.equal(verifyRestore(b,p).ok,false);
  }
});
test('replacement recovery refuses changed bindings, unowned objects, missing unlocks and incomplete evidence',()=>{
  for(const mutate of [f=>f.options.act.ok=false,f=>f.options.act.rolledBack=true,
    f=>f.options.act.removedLineIds=[],f=>f.options.act.created[0].id='foreign',
    f=>f.options.act.created[1].id='new-line',f=>f.options.unlocked.lineIds=[],
    f=>f.options.unlocked.viaIds=[],f=>f.current.lines[0].widthMil++,
    f=>f.current.lines[1].x2++,f=>f.current.vias[0].holeMil++,
    f=>f.current.lines[1].locked=true,f=>f.current.readIntegrity.complete=false,
    f=>f.current.solidFills=[{id:'fill'}],f=>f.options.localPlan.beforeLines[0].x1++,
    f=>f.constraints.pcb.groundNets=['SIGNAL'],f=>f.request.parameters.planHash='bad']){
    const f=fixture();mutate(f);assert.throws(()=>plan(f),e=>e.code==='RECOVERY_REQUIRED');
  }
});
const source=fs.readFileSync('02-pcb-generator/assets/runtime/interactive/code/agent-act.js','utf8');
const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
async function nativeRun({drift=false,fault,deleteOk=true}={}){
  const f=fixture(),p=structuredClone(plan(f)),deleted={lines:[],vias:[]};let lines=f.current.lines,vias=f.current.vias,saved,n=0;
  if(drift)lines[1].x2++;
  const line=l=>({getState_PrimitiveId:()=>l.id,getState_Net:()=>l.net,getState_Layer:()=>l.layerId,
    getState_StartX:()=>l.x1,getState_StartY:()=>l.y1,getState_EndX:()=>l.x2,getState_EndY:()=>l.y2,getState_LineWidth:()=>l.widthMil});
  const via=v=>({getState_PrimitiveId:()=>v.id,getState_Net:()=>v.net,getState_X:()=>v.x,getState_Y:()=>v.y,
    getState_Diameter:()=>v.diameterMil,getState_HoleDiameter:()=>v.holeMil,isAsync:()=>true,reset:async()=>{}});
  const row=(type,id,body)=>JSON.stringify({type,id})+'||'+JSON.stringify(body)+'|';
  const eda={dmt_Project:{getCurrentProjectInfo:async()=>({data:[{pcb:{uuid:'pcb'}}]})},dmt_EditorControl:{openDocument:async()=>{}},
    sys_FileManager:{getDocumentSource:async()=>[row('DOCHEAD','head',{docType:'PCB',uuid:'pcb'}),...vias.map(v=>row('VIA',v.id,{}))].join('\n')},
    pcb_PrimitiveComponent:{getAll:async()=>[]},pcb_PrimitiveLine:{getAll:async()=>lines.map(line),
      delete:async ids=>{deleted.lines.push(...ids);if(deleteOk)lines=lines.filter(l=>!ids.includes(l.id));return deleteOk;},
      create:async(net,layerId,x1,y1,x2,y2,widthMil)=>{const l={id:'restored-'+n++,net,layerId,x1,y1,x2,y2,widthMil};lines.push(l);return line(l);}},
    pcb_PrimitiveVia:{getAll:async()=>vias.map(via),delete:async ids=>{deleted.vias.push(...ids);vias=vias.filter(v=>!ids.includes(v.id));return true;},
      create:async(net,x,y,holeMil,diameterMil)=>{const v={id:'restored-via-'+n++,net,x,y,holeMil,diameterMil};vias.push(v);return via(v);}},
    sys_FileSystem:{saveFileToFileSystem:async(file,blob)=>{saved=JSON.parse(await blob.text());return true;}}};
  const result=await new AsyncFunction('__CLI__','eda','setTimeout',source)({args:{action:'restore_replacement',restorePlan:p,fault,
    execution:{finishedPath:'receipt',taskId:'t',operationId:'r',dispatchId:'d',requestHash:'h'}}},eda,fn=>{fn();return 0;});
  return {result,saved,deleted,p,board:{...f.before,lines,vias}};
}
test('native replacement compensation removes only failed IDs and rebuilds the bound old line and via',async()=>{
  const r=await nativeRun();assert.equal(r.result.ok,true);assert.equal(r.saved.finished,true);
  assert.deepEqual(r.deleted,{lines:['new-line'],vias:['new-via']});assert.equal(verifyRestore(r.board,r.p).ok,true);
});
test('native replacement recovery refuses drift and keeps interrupted compensation unverified',async()=>{
  const drift=await nativeRun({drift:true});assert.equal(drift.result.ok,false);assert.deepEqual(drift.deleted.lines,[]);
  for(const opts of [{deleteOk:false},{fault:{stage:'restore-after-delete'}}]){
    const r=await nativeRun(opts);assert.equal(r.result.ok,false);assert.equal(r.saved.finished,true);assert.equal(verifyRestore(r.board,r.p).ok,false);
  }
  const interrupted=await nativeRun({fault:{stage:'restore-after-first-create'}});
  assert.equal(interrupted.result.ok,false);assert.equal(interrupted.saved.ok,false);
});
test('custom and single-segment admission reject native-droppable geometry',()=>{
  const b={components:[],lines:[],vias:[],pours:[],copperLayers:2,outline:{bbox:{x0:0,y0:0,x1:1000,y1:1000}}};
  const s={net:'S',layerId:1,x1:100,y1:100,x2:100.024,y2:100,widthMil:8},rules=buildRules({pcb:{}});
  assert.equal(checkSegment(b,s,rules,{anchor:'none'}).checks.find(x=>x.rule==='NATIVE_SEGMENT_LENGTH').status,'FAIL');
  assert.equal(validateCustomPath(b,{net:'S',segments:[s]},rules).ok,false);
});
