import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {buildLocalPlan,verifyLocal} from '../../02-pcb-generator/assets/runtime/interactive/local.mjs';
import {localRepairParametersHash} from '../../02-pcb-generator/assets/runtime/interactive/local-authorization.mjs';
import {geometryHash} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {sha256} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import {verifyOutcome} from '../../02-pcb-generator/assets/runtime/interactive/executor.mjs';

function fixture(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'joint-copper-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const line=(net,x1,y1,x2,y2,id)=>({net,layerId:1,x1,y1,x2,y2,widthMil:10,...(id?{id}:{})});
 const board={readIntegrity:{complete:true},copperLayers:2,outline:{bbox:{x0:0,y0:0,x1:1000,y1:1000}},components:
  [{ref:'IC_ROTATED',rotationDeg:90,pads:[['BUS_A',100,100],['BUS_A',300,100],['BUS_B',100,400],['BUS_B',300,400]].map(([net,x,y],i)=>({net,x,y,hw:10,hh:10,layerId:1,padNumber:String(i+1)}))}],
  lines:[line('BUS_A',100,100,300,100,'a'),line('BUS_B',100,400,300,400,'b'),line('UNRELATED',700,700,800,700,'keep')],vias:[],pours:[]};
 const constraints={pcb:{layers:2,signalWidthMil:10,clearanceMil:8,edgeClearanceMil:20,groundNets:['SEPARATE_RETURN']}};
 const parameters={net:'BUS_A',nets:['BUS_A','BUS_B'],lineIds:['a','b'],viaIds:[],vias:[],preserveUnselectedLines:true,
  x0:70,y0:70,x1:330,y1:530,widthMil:10,unit:'mil',segments:['BUS_A','BUS_B'].flatMap((net,i)=>{const y=100+300*i;return[line(net,100,y,100,y+100),line(net,100,y+100,300,y+100),line(net,300,y+100,300,y)];})};
 const state={revision:8,geometryHash:geometryHash(board),bindings:{constraintsSha256:sha256('input')},workflow:{stage:'ROUTING',currentReview:{reviewId:'joint-review'},routingApproval:{approved:true,reviewId:'joint-review'}}};
 const declaration={schema:'pcb-local-joint-repair-authorization/v1',scope:'preserve-connected-nets',taskId:'joint-test',revision:8,
  geometryHash:state.geometryHash,constraintsSha256:state.bindings.constraintsSha256,reviewId:'joint-review',net:'BUS_A',nets:['BUS_A','BUS_B'],lineIds:['a','b'],viaIds:[],
  limits:{maxRemovedLines:2,maxAddedLines:6,maxRemovedVias:0,maxAddedVias:0,maxAreaMil2:130000},approved:true,approvedBy:'agent-under-user-delegation',
  source:'Explicit current instruction',userInstruction:'Repair local congestion through supported complete transactions',delegationSource:'Explicit current instruction',at:'2026-11-20T00:00:00Z',parametersSha256:''};
 const f={board,constraints,parameters,state,declaration,taskId:'joint-test',revision:8,owned:new Set(['a','b']),ownedVias:new Set(),unlocked:{lineIds:['a','b','keep'],viaIds:[]}};
 f.seal=()=>{state.geometryHash=geometryHash(board);declaration.geometryHash=state.geometryHash;declaration.parametersSha256=localRepairParametersHash(parameters);const bytes=JSON.stringify(declaration),file=path.join(dir,'authorization.json');fs.writeFileSync(file,bytes);parameters.repairAuthorization={path:file,sha256:sha256(bytes)};};
 f.plan=()=>buildLocalPlan(board,constraints,parameters,f);f.seal();return f;
}
test('joint repair proves each complete net, exact scope, and all protected objects',t=>{
 const f=fixture(t),p=f.plan(),after={...f.board,lines:[f.board.lines[2],...p.segments.map((l,i)=>({...l,id:'new-'+i}))]};
 assert.deepEqual(p.nets,['BUS_A','BUS_B']);assert.equal(verifyLocal(f.board,after,p).ok,true);
 for(const mutate of [b=>b.lines[0].x1++,b=>b.lines.at(-1).net='BUS_A',b=>b.lines.pop(),b=>b.lines.push(f.board.lines[0])]){const bad=structuredClone(after);mutate(bad);assert.equal(verifyLocal(f.board,bad,p).ok,false);}
 assert.equal(verifyOutcome(f.board,after,{action:'replace_copper'},{localPlan:p}).ok,true);
});
test('joint repair rejects missing ownership, grounds, incomplete nets, drift, and global budget overflow',t=>{
 for(const mutate of [f=>f.owned.delete('b'),f=>f.unlocked.lineIds=['a'],f=>f.parameters.segments.pop(),
  f=>f.declaration.nets.reverse(),f=>f.declaration.limits.maxAddedLines=5,f=>f.parameters.nets.push('BUS_A'),
  f=>f.constraints.pcb.groundNets.push('BUS_B'),f=>f.board.lines[1].locked=true,
  f=>f.parameters.segments[3].net='THIRD',f=>delete f.parameters.preserveUnselectedLines]){const f=fixture(t);mutate(f);f.seal();assert.throws(f.plan);}
});
test('replacement and compensation reject duplicate intervals and unexplained creation IDs',t=>{
 const f=fixture(t),p=f.plan(),after={...f.board,lines:[f.board.lines[2],...p.segments.map((l,i)=>({...l,id:'created-'+i}))]};
 const inventory=after.lines.slice(1).map(l=>({kind:'line',id:l.id}));
 assert.equal(verifyLocal(f.board,after,p,{creationInventory:inventory}).ok,true);
 for(const partial of [false,true]){const bad=structuredClone(after),extra={...bad.lines[1],id:'unreturned'};if(partial)extra.y2=(extra.y1+extra.y2)/2;bad.lines.push(extra);
   assert.equal(verifyLocal(f.board,bad,p).ok,false);assert.equal(verifyLocal(f.board,bad,p,{creationInventory:[...inventory,{kind:'line',id:extra.id}]}).ok,false);}
 assert.equal(verifyLocal(f.board,after,p,{creationInventory:inventory.slice(1)}).ok,false);
 assert.equal(verifyLocal(f.board,after,p,{creationInventory:[...inventory.slice(1),inventory[1]]}).ok,false);
 const split=structuredClone(after),first=split.lines[1],mid=(first.y1+first.y2)/2;split.lines[1]={...first,y2:mid};split.lines.push({...first,id:'split',y1:mid});
 assert.equal(verifyLocal(f.board,split,p).ok,true);
 assert.equal(verifyLocal(f.board,split,p,{creationInventory:inventory}).ok,false);
 assert.equal(verifyLocal(f.board,split,p,{creationInventory:[...inventory,{kind:'line',id:'split'}]}).ok,true);
 const returned=p.segments.map((s,i)=>({kind:'line',id:'returned-'+i,requested:s}));
 assert.equal(verifyLocal(f.board,split,p,{creationInventory:returned}).ok,true);
 const splitDuplicate=structuredClone(split);splitDuplicate.lines.push({...split.lines[1],id:'unexplained-copy'});
 assert.equal(verifyLocal(f.board,splitDuplicate,p,{creationInventory:returned}).ok,false);
 const restored={...f.board,lines:f.board.lines.map(l=>l.id==='keep'?l:{...l,id:'restored-'+l.id})};
 assert.equal(verifyLocal(f.board,restored,p,{rollback:true}).ok,true);
 restored.lines.push({...restored.lines[0],id:'duplicate-rollback',x2:200});
 assert.equal(verifyLocal(f.board,restored,p,{rollback:true}).ok,false);
});
const source=fs.readFileSync('02-pcb-generator/assets/runtime/interactive/code/agent-act.js','utf8'),AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
async function native(t,fault){
 const f=fixture(t),p=f.plan();let lines=structuredClone(f.board.lines),seq=0;const deleted=[];
 const wrap=l=>({getState_PrimitiveId:()=>l.id,getState_Net:()=>l.net,getState_Layer:()=>l.layerId,getState_StartX:()=>l.x1,getState_StartY:()=>l.y1,getState_EndX:()=>l.x2,getState_EndY:()=>l.y2,getState_LineWidth:()=>l.widthMil,getState_PrimitiveLock:()=>false});
 const eda={dmt_Project:{getCurrentProjectInfo:async()=>({data:[{pcb:{uuid:'board'}}]})},dmt_EditorControl:{openDocument:async()=>{}},pcb_PrimitiveComponent:{getAll:async()=>[]},pcb_PrimitivePour:{getAll:async()=>[]},pcb_PrimitiveVia:{getAll:async()=>[]},pcb_PrimitiveLine:{getAll:async()=>lines.map(wrap),delete:async ids=>{deleted.push(...ids);lines=lines.filter(l=>!ids.includes(l.id));return true;},create:async(net,layerId,x1,y1,x2,y2,widthMil)=>{const l={net,layerId,x1,y1,x2,y2,widthMil,id:'native-'+seq++};lines.push(l);return wrap(l);}}};
 const result=await new AsyncFunction('__CLI__','eda','setTimeout',source)({args:{action:'replace_copper',localPlan:p,fault}},eda,fn=>{fn();return 0;});return{f,p,result,deleted,after:{...f.board,lines}};
}
test('joint native transaction and compensation preserve unrelated copper',async t=>{
 const r=await native(t);assert.equal(r.result.ok,true);assert.deepEqual(r.deleted,['a','b']);assert.equal(verifyLocal(r.f.board,r.after,r.p).ok,true);
 for(const stage of ['local-after-delete','local-after-first-create']){const r=await native(t,{stage});assert.equal(r.result.ok,false);assert.equal(r.result.rolledBack,true);assert.equal(verifyLocal(r.f.board,r.after,r.p,{rollback:true}).ok,true);assert.equal(r.deleted.includes('keep'),false);}
});
