import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {protectedLineRestoration,projectProtectedLineRestoration,recognizeProtectedLineRestoration,protectedRestorationReceipt,protectedRestorationDispatchState,projectProtectedLinePartitions} from '../../02-pcb-generator/assets/runtime/interactive/protected-line-restoration.mjs';
import {sha256,stableStringify} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
const clone=structuredClone;
function fixture(){
 const body={netName:'RETURN_Z',layerId:2,width:18,locked:false,zIndex:-1};
 const rows=[{type:'LINE',id:'edge-short',body:{...body,startX:100.04,startY:200.04,endX:100,endY:200}},
  {type:'LINE',id:'edge-long',body:{...body,startX:100,startY:200,endX:40,endY:140}}];
 const raw={docs:[{docType:'PCB',recs:rows}],lines:rows.map(r=>({id:r.id,net:'RETURN_Z',layer:2,w:18,x1:r.body.startX,y1:r.body.startY,x2:r.body.endX,y2:r.body.endY}))};
 const board={lines:rows.map(r=>({id:r.id,net:'RETURN_Z',layerId:2,widthMil:18,x1:r.body.startX,y1:r.body.startY,x2:r.body.endX,y2:r.body.endY}))};
 const afterRaw=clone(raw);afterRaw.docs[0].recs.shift();afterRaw.lines.shift();const after=clone(board);after.lines.shift();
 return {raw,board,afterRaw,after};
}
function partitionFixture(){
 const f=fixture(),body={netName:'AUX_SUPPLY_Q',layerId:1,width:22,locked:false,zIndex:-1,partitionId:''};
 const row={type:'LINE',id:'protected-q',body:{...body,startX:400,startY:500,endX:700,endY:500}};
 const flat=r=>({id:r.id,net:r.body.netName,layer:1,w:r.body.width,x1:r.body.startX,y1:500,x2:r.body.endX,y2:500});
 const api=r=>({...flat(r),layerId:1,widthMil:r.body.width});
 f.raw.docs[0].recs.push(row);f.raw.lines.push(flat(row));f.board.lines.push(api(row));
 for(const [i,a,b] of [[0,400,515],[1,515,650],[2,650,700]]){
  const part={...row,id:'partition-q-'+i,body:{...body,startX:a,startY:500,endX:b,endY:500}};
  f.afterRaw.docs[0].recs.push(part);f.afterRaw.lines.push(flat(part));f.after.lines.push(api(part));
 }return f;
}
test('protected long native partitions coexist with a genuinely missing tiny edge',()=>{
 const f=partitionFixture(),projected=projectProtectedLinePartitions(f.board,f.raw,f.after,f.afterRaw);
 assert.equal(projected.partitions.length,1);assert.equal(projected.board.lines.filter(l=>l.id==='protected-q').length,1);
 const recovery=protectedLineRestoration(f.raw,f.afterRaw);assert.equal(recovery.changes.length,1);assert.equal(recovery.changes[0].omitted.id,'edge-short');
});
test('unrelated partitions preserve exact aliases of the restored short edge and host',()=>{
 const f=partitionFixture(),short=clone(f.raw.docs[0].recs[0]),host=f.afterRaw.docs[0].recs.find(r=>r.id==='edge-long');
 short.id='restored-short';host.id='restored-host';
 f.afterRaw.docs[0].recs.push(short);f.after.lines.find(l=>l.id==='edge-long').id=host.id;
 f.after.lines.push({...f.board.lines[0],id:short.id});
 f.afterRaw.lines=f.afterRaw.docs[0].recs.map(r=>({id:r.id,net:r.body.netName,layer:r.body.layerId,w:r.body.width,x1:r.body.startX,y1:r.body.startY,x2:r.body.endX,y2:r.body.endY}));
 const projected=projectProtectedLinePartitions(f.board,f.raw,f.after,f.afterRaw);
 assert.equal(projected.partitions.length,1);
 const proof=recognizeProtectedLineRestoration(f.board,f.raw,projected.board,projected.raw);
 assert.equal(proof.restoration.aliases.length,2);
 assert.equal(proof.board.lines.length,f.board.lines.length);
});
for(const [name,mutate] of [
 ['full duplicate',f=>{const r=clone(f.afterRaw.docs[0].recs.at(-1));r.id='duplicate-q';f.afterRaw.docs[0].recs.push(r);f.after.lines.push({...f.after.lines.at(-1),id:r.id});}],
 ['partial duplicate',f=>{const r=clone(f.afterRaw.docs[0].recs.at(-1));r.id='partial-q';r.body.startX=680;f.afterRaw.docs[0].recs.push(r);f.after.lines.push({...f.after.lines.at(-1),id:r.id,x1:680});}],
 ['missing interval',f=>{f.afterRaw.docs[0].recs.at(-1).body.startX=660;f.after.lines.at(-1).x1=660;}],
 ['API drift',f=>{f.after.lines.at(-1).widthMil=24;}],
 ['source properties changed',f=>{f.afterRaw.docs[0].recs.at(-1).body.locked=true;}],
 ['duplicate identity',f=>{f.afterRaw.docs[0].recs.at(-1).id=f.afterRaw.docs[0].recs.at(-2).id;}],
])test('protected partition rejects '+name,()=>{const f=partitionFixture();mutate(f);assert.throws(()=>projectProtectedLinePartitions(f.board,f.raw,f.after,f.afterRaw));});
test('missing tiny copper is rejected until exact collinear restoration exists',()=>{
 const f=fixture(),restoration=protectedLineRestoration(f.raw,f.afterRaw),c=restoration.changes[0];
 assert.equal(c.after.startX,100.04);assert.equal(c.after.startY,200.04);
 assert.throws(()=>recognizeProtectedLineRestoration(f.board,f.raw,f.after,f.afterRaw),/differs/);
 f.afterRaw.docs[0].recs[0].body=clone(c.after);Object.assign(f.after.lines[0],{x1:c.after.startX,y1:c.after.startY});
 const proof=projectProtectedLineRestoration(f.board,f.raw,f.after,f.afterRaw,restoration);
 assert.deepEqual([...proof.board.lines].sort((a,b)=>a.id.localeCompare(b.id)),[...f.board.lines].sort((a,b)=>a.id.localeCompare(b.id)));assert.equal(proof.raw.docs[0].recs.length,2);
 assert.deepEqual(recognizeProtectedLineRestoration(f.board,f.raw,f.after,f.afterRaw).restoration,restoration);
});
for(const [name,mutate] of [
 ['wrong net',f=>f.afterRaw.docs[0].recs[0].body.netName='OTHER_Z'],
 ['changed width',f=>f.afterRaw.docs[0].recs[0].body.width=19],
 ['noncollinear',f=>{f.raw.docs[0].recs[0].body.startX=100.08;}],
 ['ordinary missing line',f=>{f.raw.docs[0].recs[0].body.startX=104;f.raw.docs[0].recs[0].body.startY=204;}],
 ['locked',f=>f.raw.docs[0].recs[0].body.locked=true],
])test('protected recovery rejects '+name,()=>{const f=fixture();mutate(f);assert.throws(()=>protectedLineRestoration(f.raw,f.afterRaw));});
test('restoration script checks bound source before modifying and writes one final receipt',async()=>{
 const code=fs.readFileSync('02-pcb-generator/assets/runtime/interactive/code/agent-restore-protected-lines.js','utf8'),run=new(Object.getPrototypeOf(async function(){}).constructor)('__CLI__','eda',code);
 for(const fail of [false,true]){const f=fixture(),restoration=protectedLineRestoration(f.raw,f.afterRaw),events=[],receipts=[];
  const c=restoration.changes[0];let source=JSON.stringify({type:'LINE',id:c.id})+'||'+JSON.stringify({...c.before,...(fail?{width:20}:{})})+'|';
  const args={pcbUuid:'z-board',restoration,execution:{finishedPath:'result'}};
  const eda={dmt_Project:{getCurrentProjectInfo:async()=>({data:[{pcb:{uuid:'z-board'}}]})},dmt_EditorControl:{openDocument:async()=>true},sys_FileManager:{getDocumentSource:async()=>source},
   pcb_PrimitiveLine:{modify:async(id,p)=>{events.push({id,p});return {getState_PrimitiveId:()=>id};}},pcb_Document:{save:async()=>{events.push('save');return true;}},
   sys_FileSystem:{saveFileToFileSystem:async(p,b)=>{receipts.push(JSON.parse(await b.text()));return true;}}};
  const result=await run({args},eda);assert.equal(result.ok,!fail);assert.equal(result.writeStarted,!fail);assert.equal(events.length,fail?0:2);assert.equal(receipts.length,1);assert.equal(receipts[0].finished,true);
 }
});
test('native re-splitting only accepts distinct exact old source bodies and complete API geometry',()=>{
 const f=fixture(),actualRaw=clone(f.raw),actual=clone(f.board);
 for(const [i,r] of actualRaw.docs[0].recs.entries()){r.id='native-split-'+i;actualRaw.lines[i].id=r.id;actual.lines[i].id=r.id;}
 const proof=recognizeProtectedLineRestoration(f.board,f.raw,actual,actualRaw);
 assert.equal(proof.restoration.aliases.length,2);assert.deepEqual(proof.board,f.board);
 for(const mutate of [r=>r.docs[0].recs[0].body.width=19,r=>r.docs[0].recs[0].body.netName='OTHER_Z',r=>r.docs[0].recs[1].body.endX-=1]){
  const wrong=clone(actualRaw);mutate(wrong);assert.throws(()=>recognizeProtectedLineRestoration(f.board,f.raw,actual,wrong));
 }
 const wrong=clone(actual);wrong.lines[0].widthMil=19;assert.throws(()=>recognizeProtectedLineRestoration(f.board,f.raw,wrong,actualRaw),/API differs/);
});
test('prepared restoration may resume only before dispatch and preserves bound completion identity',()=>{
 const f=fixture(),restoration=protectedLineRestoration(f.raw,f.afterRaw),execution={taskId:'synthetic-z',operationId:'restore-parent-z',requestHash:sha256(stableStringify(restoration)),finishedPath:'z-result'},
 recovery={restoration,execution,beforePhysicalHash:'z-hash'},ops=[{kind:'geometry-dispatch',action:'protected-line-restoration',operationId:execution.operationId,parentOperationId:'parent-z'}],
 receipt={...execution,ok:true,finished:true,writeStarted:true,phase:'saved',modified:restoration.changes.map(c=>c.id)};
 assert.equal(protectedRestorationDispatchState(null,[],'z-hash'),'new');
 assert.equal(protectedRestorationDispatchState(recovery,[],'z-hash'),'prepared-not-dispatched');
 assert.equal(protectedRestorationDispatchState(recovery,[],'other'),'invalid');
 assert.equal(protectedRestorationDispatchState(recovery,ops,'z-hash'),'dispatched');
 assert.equal(protectedRestorationReceipt(recovery,receipt,ops,'parent-z'),true);
 for(const patch of [{taskId:'wrong'},{finished:false},{writeStarted:false},{finishedPath:'wrong'},{modified:[]},{requestHash:'wrong'}])
  assert.equal(protectedRestorationReceipt(recovery,{...receipt,...patch},ops,'parent-z'),false);
 assert.equal(protectedRestorationReceipt(recovery,null,ops,'parent-z'),false);
 assert.equal(protectedRestorationReceipt(recovery,receipt,[{...ops[0],parentOperationId:'wrong'}],'parent-z'),false);
});
