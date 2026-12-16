import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {buildLocalPlan,verifyLocal} from '../../02-pcb-generator/assets/runtime/interactive/local.mjs';
import {localRepairParametersHash} from '../../02-pcb-generator/assets/runtime/interactive/local-authorization.mjs';
import {geometryHash} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {sha256} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import {buildRestorePlan,verifyRestore} from '../../02-pcb-generator/assets/runtime/interactive/restore.mjs';

function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-subset-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const segment=(x1,y1,x2,y2)=>({net:'OTHER_SUPPLY',layerId:1,x1,y1,x2,y2,widthMil:8});
  const board={readIntegrity:{complete:true},copperLayers:2,outline:{bbox:{x0:0,y0:0,x1:3000,y1:1000}},
    components:[{ref:'RENAMED',pads:[{padNumber:'7',net:'OTHER_SUPPLY',layerId:1,x:100,y:100,hw:5,hh:5},
      {padNumber:'2',net:'OTHER_SUPPLY',layerId:1,x:2700,y:100,hw:5,hh:5}]}],
    lines:Array.from({length:130},(_,i)=>({id:'old-'+i,...segment(100+i*20,100,120+i*20,100)})),vias:[],pours:[]};
  const constraints={pcb:{layers:2,signalWidthMil:8,clearanceMil:6,edgeClearanceMil:20,groundNets:['RETURN']}};
  const parameters={net:'OTHER_SUPPLY',lineIds:['old-60','old-61'],preserveUnselectedLines:true,
    x0:1280,y0:80,x1:1360,y1:140,widthMil:8,unit:'mil',viaIds:[],vias:[],
    segments:[segment(1300,100,1320,120),segment(1320,120,1340,100)]};
  const state={revision:9,geometryHash:geometryHash(board),bindings:{constraintsSha256:sha256('constraints')},
    workflow:{stage:'ROUTING',currentReview:{reviewId:'review'},routingApproval:{approved:true,reviewId:'review'}}};
  const declaration={schema:'pcb-local-connected-repair-authorization/v1',scope:'preserve-connected-net',taskId:'subset-test',
    revision:9,geometryHash:state.geometryHash,constraintsSha256:state.bindings.constraintsSha256,reviewId:'review',
    net:parameters.net,lineIds:parameters.lineIds,viaIds:[],parametersSha256:localRepairParametersHash(parameters),
    limits:{maxRemovedLines:2,maxAddedLines:3,maxRemovedVias:0,maxAddedVias:0,maxAreaMil2:5000},
    approved:true,approvedBy:'agent-under-user-delegation',source:'Current user request',
    userInstruction:'Continue routing and maintain workflow',delegationSource:'Current user request',at:'2026-11-17T08:00:00Z'};
  const f={taskId:'subset-test',revision:9,board,constraints,parameters,state,declaration,
    owned:new Set(parameters.lineIds),unlocked:{lineIds:[...parameters.lineIds],viaIds:[]}};
  f.seal=()=>{state.geometryHash=geometryHash(board);declaration.geometryHash=state.geometryHash;
    declaration.parametersSha256=localRepairParametersHash(parameters);
    const bytes=JSON.stringify(declaration),file=path.join(dir,'authorization.json');
    fs.writeFileSync(file,bytes);parameters.repairAuthorization={path:file,sha256:sha256(bytes)};};
  f.plan=()=>buildLocalPlan(board,constraints,parameters,f);f.seal();return f;
}
const afterFor=(f,p)=>({...f.board,lines:[...p.protectedNetLines,...p.segments.map((l,i)=>({...l,id:'new-'+i}))]});

test('subset repair changes two owned lines in a 130-line net and protects every other identity',t=>{
  const f=fixture(t),before=structuredClone(f.board),p=f.plan(),after=afterFor(f,p);
  assert.equal(p.beforeLines.length,2);assert.equal(p.protectedNetLines.length,128);
  assert.deepEqual(f.board,before);assert.equal(verifyLocal(f.board,after,p).ok,true);
  assert.equal(verifyLocal(f.board,f.board,p,{rollback:true}).ok,true);
  for(const mutate of [b=>b.lines[0].x1++,b=>b.lines[0].id='remapped',b=>b.lines.shift(),
    b=>b.lines.push({...b.lines[0]}),b=>b.lines.at(-1).y2++,
    b=>b.lines.splice(0,2,{...b.lines[0],x2:b.lines[1].x2})]){
    const bad=structuredClone(after);mutate(bad);assert.equal(verifyLocal(f.board,bad,p).ok,false);
  }
});

test('subset replacement retains scope, ownership, unlock, budget, connectivity and clearance gates',t=>{
  for(const mutate of [f=>delete f.parameters.preserveUnselectedLines,
    f=>delete f.parameters.repairAuthorization,f=>f.owned.clear(),f=>f.unlocked.lineIds=[],
    f=>f.declaration.limits.maxRemovedLines=1,f=>f.parameters.segments.pop(),
    f=>f.board.lines.pop(),f=>f.board.pours.push({}),
    f=>{f.declaration.schema='pcb-local-completion-authorization/v1';f.declaration.scope='complete-unfinished-net';},
    f=>f.parameters.segments.push({net:'OTHER_SUPPLY',layerId:1,x1:1310,y1:130,x2:1330,y2:130,widthMil:8}),
    f=>f.board.lines.push({id:'obstacle',net:'DIFFERENT',layerId:1,x1:1320,y1:110,x2:1320,y2:130,widthMil:8})]) {
    const f=fixture(t);mutate(f);
    if(f.parameters.repairAuthorization)f.seal();assert.throws(f.plan);
  }
});

const source=fs.readFileSync('02-pcb-generator/assets/runtime/interactive/code/agent-act.js','utf8');
const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
async function native(t,{fault,drift,locked=false,mergeProtected=false,unknown=false,partialDelete=false}={}){
  const f=fixture(t),p=f.plan(),deleted=[];let lines=structuredClone(f.board.lines),seq=0,deletes=0;
  if(drift==='geometry')lines[0].x1++;if(drift==='identity')lines[0].id='changed';if(drift==='missing')lines.shift();
  const wrap=l=>({getState_PrimitiveId:()=>l.id,getState_Net:()=>l.net,getState_Layer:()=>l.layerId,
    getState_StartX:()=>l.x1,getState_StartY:()=>l.y1,getState_EndX:()=>l.x2,getState_EndY:()=>l.y2,
    getState_LineWidth:()=>l.widthMil,getState_PrimitiveLock:()=>locked});
  const eda={dmt_Project:{getCurrentProjectInfo:async()=>({data:[{pcb:{uuid:'pcb'}}]})},
    dmt_EditorControl:{openDocument:async()=>{}},pcb_PrimitiveComponent:{getAll:async()=>[]},
    pcb_PrimitivePour:{getAll:async()=>[]},pcb_PrimitiveVia:{getAll:async()=>[]},
    pcb_PrimitiveLine:{getAll:async()=>lines.map(wrap),delete:async ids=>{deleted.push(...ids);deletes++;
      lines=lines.filter(l=>!ids.includes(l.id)||partialDelete&&deletes===1&&l.id===ids[0]);
      if(unknown&&deletes===1)lines.push({...f.board.lines[60],id:'unknown'});
      return !(partialDelete&&deletes===1);},create:async(net,layerId,x1,y1,x2,y2,widthMil)=>{
      const l={id:'native-'+seq++,net,layerId,x1,y1,x2,y2,widthMil};lines.push(l);
      if(mergeProtected&&seq===1)lines[0].x2++;return wrap(l);}}};
  const result=await new AsyncFunction('__CLI__','eda','setTimeout',source)({args:{action:'replace_copper',localPlan:p,fault}},eda,fn=>{fn();return 0;});
  return {f,p,result,deleted,after:{...f.board,lines}};
}

test('native subset writes only selected IDs and reads protected copper back',async t=>{
  const r=await native(t);assert.equal(r.result.ok,true);assert.deepEqual(r.deleted,r.p.beforeLines.map(l=>l.id));
  assert.equal(verifyLocal(r.f.board,r.after,r.p).ok,true);
  for(const drift of ['geometry','identity','missing']){
    const bad=await native(t,{drift});assert.equal(bad.result.ok,false);assert.equal(bad.deleted.length,0);
  }
  const lock=await native(t,{locked:true});assert.equal(lock.result.ok,false);assert.equal(lock.deleted.length,0);
});

test('native partial failures compensate selected copper without deleting protected same-net lines',async t=>{
  for(const options of [{fault:{stage:'local-after-delete'}},{fault:{stage:'local-after-first-create'}},{partialDelete:true}]){
    const r=await native(t,options);assert.equal(r.result.ok,false);assert.equal(r.result.rolledBack,true);
    assert.equal(verifyLocal(r.f.board,r.after,r.p,{rollback:true}).ok,true);
    assert.equal(r.deleted.some(id=>r.p.protectedNetLines.some(l=>l.id===id)),false);
  }
  for(const options of [{mergeProtected:true},{unknown:true,fault:{stage:'local-after-delete'}}]){
    const r=await native(t,options);assert.equal(r.result.ok,false);assert.notEqual(r.result.rolledBack,true);
    assert.ok(r.result.rollbackError);assert.equal(r.deleted.length,2);
  }
});

test('uncertain subset restoration retains protected line identities and finite original limits',t=>{
  const f=fixture(t),p=f.plan(),after=afterFor(f,p);
  const act={ok:true,created:p.segments.map((requested,i)=>({kind:'line',id:'new-'+i,requested})),
    removedLineIds:p.beforeLines.map(l=>l.id),removedViaIds:[]};
  const request={action:'replace_copper',parameters:{planHash:p.planHash}};
  const opts={operationId:'replace',act,localPlan:p,unlocked:{lineIds:['new-0','new-1'],viaIds:[]}};
  const restore=buildRestorePlan(f.board,after,request,f.constraints,opts);
  assert.equal(restore.currentLines.length,2);assert.equal(verifyRestore(f.board,restore).ok,true);
  const bad=structuredClone(after);bad.lines[0].id='remapped';
  assert.throws(()=>buildRestorePlan(f.board,bad,request,f.constraints,opts),/Protected/);
  const changed=structuredClone(f.board);changed.lines[0].x2++;assert.equal(verifyRestore(changed,restore).ok,false);
});
