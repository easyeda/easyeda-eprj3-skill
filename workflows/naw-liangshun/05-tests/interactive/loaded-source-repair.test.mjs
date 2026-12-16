import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {loadedSourceRepairProjection,loadedPartitionOwnership,loadedSourceReactivation,loadedSourceRecoveryReceipts,loadedRoutingReworkBaseline} from '../../02-pcb-generator/assets/runtime/interactive/loaded-source-repair.mjs';
import {geometryHash,physicalHash} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {sha256,stableStringify,actionRequestHash} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import {verifyCopperDelta} from '../../02-pcb-generator/assets/runtime/interactive/copper-proof.mjs';
import {nativePcbGeometry} from '../../02-pcb-generator/assets/runtime/scripts/pcb-native-geometry.mjs';
import {nativeCopperOutline} from '../../02-pcb-generator/assets/runtime/scripts/pcb-copper-boundary.mjs';
const sourceOf=doc=>[{type:'DOCHEAD',id:'doc',body:{docType:doc.docType,uuid:doc.meta.uuid}},...doc.recs].map(r=>JSON.stringify({type:r.type,id:r.id})+'||'+JSON.stringify(r.body)+'|').join(String.fromCharCode(10));
function recoveryHistory(){
 const missing=[{id:'edge-synthetic',type:'LINE',body:{netName:'RETURN_J',layerId:2}}];
 const entries=['purge-','roundtrip-','delete-loaded-'].map(prefix=>{
  const execution={taskId:'task-synthetic-j',operationId:prefix+'repair-j',requestHash:sha256(stableStringify(missing)),finishedPath:prefix+'receipt-j'};
  const value={ok:true,saved:true,phase:'saved',writeStarted:true};
  return {before:{execution,parentOperationId:'repair-j'},receipt:{...execution,...value,finished:true},dispatch:{ok:true,value}};
 });
 return {missing,entries};
}
test('loaded recovery history binds owning task and every execution identity field',()=>{
 const f=recoveryHistory();assert.equal(loadedSourceRecoveryReceipts(f.entries,'repair-j',f.missing,'task-synthetic-j'),true);
 for(const key of ['taskId','operationId','requestHash','finishedPath'])for(const returned of [false,true]){
  const g=recoveryHistory();g.entries[0].receipt[key]='foreign-j';
  if(returned)g.entries[0].dispatch.value[key]='foreign-j';
  assert.throws(()=>loadedSourceRecoveryReceipts(g.entries,'repair-j',g.missing,'task-synthetic-j'));
 }
 assert.throws(()=>loadedSourceRecoveryReceipts(f.entries,'repair-j',f.missing,'foreign-task'));
});
test('loaded recovery history rejects missing, reordered and unfinished terminal stages',()=>{
 for(const mutate of [f=>f.entries.reverse(),f=>f.entries.splice(1,1),f=>{f.entries.at(-1).receipt.finished=false;},
  f=>{const e=f.entries.at(-1);e.dispatch.value.ok=false;e.dispatch.value.saved=false;Object.assign(e.receipt,e.dispatch.value);}]){
  const f=recoveryHistory();mutate(f);assert.throws(()=>loadedSourceRecoveryReceipts(f.entries,'repair-j',f.missing,'task-synthetic-j'));
 }
});
function exportZip(raw){
  const name=Buffer.from('current.epru'),data=Buffer.from(raw.docs.map(sourceOf).join('\n'));
  let crc=0xffffffff;for(const byte of data){crc^=byte;for(let i=0;i<8;i++)crc=(crc>>>1)^((crc&1)?0xedb88320:0);}crc=(crc^0xffffffff)>>>0;
  const local=Buffer.alloc(30),central=Buffer.alloc(46),end=Buffer.alloc(22),offset=local.length+name.length+data.length;
  local.writeUInt32LE(0x04034b50);local.writeUInt16LE(20,4);local.writeUInt32LE(crc,14);
  local.writeUInt32LE(data.length,18);local.writeUInt32LE(data.length,22);local.writeUInt16LE(name.length,26);
  central.writeUInt32LE(0x02014b50);central.writeUInt16LE(20,4);central.writeUInt16LE(20,6);central.writeUInt32LE(crc,16);
  central.writeUInt32LE(data.length,20);central.writeUInt32LE(data.length,24);central.writeUInt16LE(name.length,28);
  end.writeUInt32LE(0x06054b50);end.writeUInt16LE(1,8);end.writeUInt16LE(1,10);end.writeUInt32LE(central.length+name.length,12);end.writeUInt32LE(offset,16);
  return Buffer.concat([local,name,data,central,name,end]);
}

function fixture(){
 const raw=nativePcbGeometry(new URL('../fixtures/placement-native/concave-import-bootstrap/PCB1.epcb2',import.meta.url)),d=raw.docs.find(d=>d.docType==='PCB');
 d.recs=d.recs.filter(r=>r.type!=='LINE');
 const base={netName:'RETURN_SYNTH',layerId:2,width:24,locked:false};
 const rows=[{type:'LINE',id:'tiny-z',body:{...base,startX:900.04,startY:700.04,endX:900,endY:700}},
 {type:'LINE',id:'host-z',body:{...base,startX:900,startY:700,endX:800,endY:600}}];d.recs.push(...rows);
 raw.lines=rows.map(r=>({id:r.id,net:base.netName,layer:2,w:24,x1:r.body.startX,y1:r.body.startY,x2:r.body.endX,y2:r.body.endY}));
 const board={project:{pcbUuid:d.meta.uuid},copperLayers:2,outline:nativeCopperOutline(raw),readIntegrity:{complete:true},
 lines:raw.lines.map(l=>({id:l.id,net:l.net,layerId:l.layer,widthMil:l.w,x1:l.x1,y1:l.y1,x2:l.x2,y2:l.y2})),vias:[],pours:[],solidFills:[],
 components:d.recs.filter(r=>r.type==='COMPONENT').map(r=>({componentId:r.id,ref:r.body.attrs.Designator,x:r.body.x,y:r.body.y,rotationDeg:r.body.angle,layerId:r.body.layerId,locked:r.body.locked,
 pads:raw.pads.filter(p=>p.ref===r.body.attrs.Designator).map(p=>{const w=p.hw*2,h=p.hh*2;return {padNumber:String(p.num),net:p.net,x:p.rx,y:p.ry,w,h,hw:p.hw,hh:p.hh,shape:p.shape,rotationDeg:p.ang,layerId:p.layer,through:p.through,nativePadShape:[p.shape,w,h]};})}))};
 const live=structuredClone(d);live.recs=live.recs.filter(r=>r.id!=='tiny-z');const actual=structuredClone(board);actual.lines.shift();actual.readIntegrity={complete:false,lines:{failed:0},vias:{failed:0}};
 actual.footprintBoundarySources={documentSourceBase64:Buffer.from(sourceOf(live)).toString('base64'),footprints:[],documentFile:{format:'epro2',encoding:'base64',data:exportZip(raw).toString('base64')}};
 board.nativeHoleRules={supported:true,holeClearanceMil:9};actual.nativeHoleRules=structuredClone(board.nativeHoleRules);
 return {baseline:board,raw,actual,lineIds:['tiny-z','host-z']};
}
 test('loaded source repair projects only selected exact omitted subminimum copper',()=>{const f=fixture(),proof=loadedSourceRepairProjection(f);assert.equal(proof.missingSourceLines.length,1);assert.equal(proof.board,f.baseline);});
function routingFixture(){
 const f=fixture(),hash=geometryHash(f.baseline),files=[{path:'pcb/renamed.epcb2',sha256:'saved-bytes-j'}];
 const state={adoptedRouting:{path:'adoption-j'},revision:29,status:'ACTIVE',lastSavedRevision:29,lastOperationId:'commit-j',geometryHash:hash,
  bindings:{constraintsSha256:'input-j'},workflow:{stage:'ROUTING',currentReview:{reviewId:'review-j'},routingApproval:{approved:true,reviewId:'review-j'}}};
 return {state,request:{schema:'pcb-reopen-loaded-routing/v1',observedRevision:29,expectedGeometryHash:hash,expectedConstraintsSha256:'input-j',
  approvedBy:'agent-under-user-delegation',source:'Explicit user delegation for current routing and repair',reason:'Repair only exact omitted source edges after a cold reopen',lineIds:f.lineIds},
  baseline:{state:{revision:29},board:f.baseline},raw:f.raw,actual:f.actual,commit:{kind:'commit',committedRevision:29,operationId:'commit-j',afterPhysicalHash:physicalHash(f.baseline)},
  checkpoint:{revision:29,geometryHash:hash,projectFiles:structuredClone(files)},currentFiles:files};
}
test('approved routing cold repair binds committed physical board and every saved project file',()=>{
 const f=routingFixture(),p=loadedRoutingReworkBaseline(f);assert.equal(p.missingSourceLines[0].id,'tiny-z');assert.equal(p.board,f.baseline.board);
});
for(const [name,mutate] of [
 ['foreign commit',f=>f.commit.operationId='other'],['stale physical proof',f=>f.commit.afterPhysicalHash='other'],
 ['changed saved file',f=>f.currentFiles[0].sha256='changed'],['missing saved file',f=>f.currentFiles=[]],
 ['duplicate current path',f=>f.currentFiles.push(structuredClone(f.currentFiles[0]))],['changed checkpoint file',f=>f.checkpoint.projectFiles[0].sha256='changed'],['stale review',f=>f.state.workflow.routingApproval.reviewId='old'],
 ['pending recovery',f=>f.state.status='RECOVERY_REQUIRED'],['unsaved state',f=>f.state.lastSavedRevision=28],
 ['unapproved state',f=>f.state.workflow.routingApproval.approved=false],['unselected host',f=>f.request.lineIds=['tiny-z']],
 ['changed actual copper',f=>f.actual.lines[0].widthMil=25],['wrong authority',f=>f.request.approvedBy='user']
])test('routing cold reopening rejects '+name,()=>{const f=routingFixture();mutate(f);assert.throws(()=>loadedRoutingReworkBaseline(f));});
test('routing cold reopening permits unrelated files added after the saved checkpoint',()=>{
 const f=routingFixture();f.currentFiles.push({path:'pre-existing-sidecar',sha256:'sidecar-bytes'});
 assert.doesNotThrow(()=>loadedRoutingReworkBaseline(f));
});
function pendingElectricalFixture(){
 const f=routingFixture(),binding={evidence:'electrical-proof-j',sha256:'electrical-proof-hash-j'},old=f.state.bindings.constraintsSha256;
 f.state.revision++;f.state.lastSavedRevision++;
 f.state.bindings.constraintsSha256='added-input-j';
 f.state.adoptedInputRevision={beforeHash:old,afterHash:'added-input-j'};
 f.state.workflow={stage:'AWAITING_LAYOUT_REVIEW',currentReview:{reviewId:'electrical-review-j',routingElectrical:binding},routingApproval:null};
 f.request={...f.request,observedRevision:30,expectedConstraintsSha256:'added-input-j',baselineEvidence:{path:binding.evidence,sha256:binding.sha256}};
 f.baseline={board:f.baseline.board,request:{observedRevision:29},routingInput:{revision:30,nativeWriteDispatched:false},
  nativeWriteDispatched:false,beforeHash:old,afterHash:'added-input-j'};
 return f;
}
test('pending electrical repair uses the preceding physical commit without treating the input revision as a geometry write',()=>{
 const f=pendingElectricalFixture(),p=loadedRoutingReworkBaseline(f);
 assert.equal(p.missingSourceLines[0].id,'tiny-z');assert.equal(f.state.workflow.routingApproval,null);
});
for(const [name,mutate] of [
 ['unbound transaction',f=>f.request.baselineEvidence.sha256='other-proof'],['stale input',f=>f.baseline.afterHash='old-input'],
 ['different physical revision',f=>f.baseline.request.observedRevision=28],['physical mutation',f=>f.baseline.nativeWriteDispatched=true],
 ['wrong checkpoint revision',f=>f.checkpoint.revision=30],['file drift',f=>f.currentFiles[0].sha256='changed'],
 ['old approval still active',f=>f.state.workflow.routingApproval={approved:true}],['extra selected line',f=>f.request.lineIds.push('other-j')],
])test('pending electrical repair rejects '+name,()=>{const f=pendingElectricalFixture();mutate(f);assert.throws(()=>loadedRoutingReworkBaseline(f));});
test('loaded-source repair can rejoin an owned line split by a journaled branch, without adopting unrelated merged copper',()=>{
 const f=fixture(),projection=loadedSourceRepairProjection(f),c=projection.restoration.changes[0],taskId='task-j';
 const host=f.baseline.lines.find(l=>l.id===c.id),ancestor={...host,id:'ancestor-j',x1:c.after.startX,y1:c.after.startY};
 const before={...f.baseline,lines:[ancestor]},branch={...host,id:'branch-j',x2:950};
 const after={...f.baseline,lines:[...f.baseline.lines,branch]},operationId='split-j',dispatchId='dispatch-j',observedRevision=12;
 const {id,...branchSegment}=branch,request={taskId,operationId,observedRevision,action:'connect_path',parameters:{net:branch.net,segments:[branchSegment]}};
 const requestHash=actionRequestHash(request),diff=verifyCopperDelta(before,after,request);
 const prepare={kind:'prepare',operationId,dispatchId,observedRevision,requestHash,beforeEvidence:'before',executionFinished:'receipt',
  beforeGeometryHash:geometryHash(before),beforePhysicalHash:physicalHash(before)};
 const dispatch={kind:'dispatch',operationId,dispatchId};
 const commit={kind:'commit',operationId,requestHash,observedRevision,committedRevision:13,action:request.action,
  afterPhysicalHash:physicalHash(after),evidence:'result',diff};
 const later={kind:'prepare',observedRevision:13,beforePhysicalHash:physicalHash(after),beforeEvidence:'after'};
 const created=[{id,kind:'line',requested:branchSegment}],files={before:{board:before,request},after:{board:after},
  result:{request,verify:{ok:true,diff},act:{ok:true,created}},receipt:{taskId,operationId,dispatchId,requestHash,finishedPath:'receipt',ok:true,finished:true,rolledBack:false,created}};
 const {id:hostId,...hostSegment}=host,args={taskId,projection,raw:f.raw,request:{lineIds:[hostId,c.omitted.id],segments:[hostSegment]},
  copperOwnership:[{type:'LINE',id:ancestor.id,body:c.after}],operations:[prepare,dispatch,commit,later],readEvidence:n=>files[n]};
 assert.deepEqual(loadedPartitionOwnership(args).objects.map(o=>o.id),[hostId,c.omitted.id]);
 assert.throws(()=>loadedPartitionOwnership({...args,copperOwnership:[]}),/previously owned/);
 assert.throws(()=>loadedPartitionOwnership({...args,request:{...args.request,segments:[{...hostSegment,widthMil:12}]}}),/exact loaded host/);
 assert.throws(()=>loadedPartitionOwnership({...args,request:{...args.request,lineIds:[...args.request.lineIds,'branch-j']}}),/exact loaded host/);
 assert.throws(()=>loadedPartitionOwnership({...args,operations:[prepare,commit,later]}),/transaction or receipt/);
 assert.throws(()=>loadedPartitionOwnership({...args,readEvidence:n=>n==='receipt'?{...files.receipt,taskId:'foreign-j'}:files[n]}),/transaction or receipt/);
 assert.throws(()=>loadedPartitionOwnership({...args,readEvidence:n=>n==='after'?{board:before}:files[n]}),/native delta/);
});
test('omitted source reactivation stays wholly on unique opposite host',()=>{
 const f=fixture(),row=f.raw.docs.find(d=>d.docType==='PCB').recs.find(r=>r.id==='tiny-z'),plan=loadedSourceReactivation(f.raw,f.actual,[row]);
 assert.equal(plan.changes.length,1);assert.equal(plan.changes[0].hostId,'host-z');
 assert.deepEqual([plan.changes[0].body.startX,plan.changes[0].body.startY,plan.changes[0].body.endX,plan.changes[0].body.endY],[900,700,899,699]);
});
test('reactivation refuses ambiguous hosts and ordinary missing lines',()=>{
 for(const ordinary of [false,true]){const f=fixture(),doc=f.raw.docs.find(d=>d.docType==='PCB'),row=doc.recs.find(r=>r.id==='tiny-z');
  if(ordinary)row.body.endX+=5;else{const host=structuredClone(doc.recs.find(r=>r.id==='host-z'));host.id='host-other';doc.recs.push(host);}
  assert.throws(()=>loadedSourceReactivation(f.raw,f.actual,[row]));}
});
test('reactivation exact source and API proof precedes deletion and save',async()=>{
 const code=fs.readFileSync('02-pcb-generator/assets/runtime/interactive/code/agent-adopted-replace.js','utf8'),run=new(Object.getPrototypeOf(async function(){}).constructor)('__CLI__','eda',code);
 for(const drift of [false,true]){const f=fixture(),row=f.raw.docs.find(d=>d.docType==='PCB').recs.find(r=>r.id==='tiny-z'),plan=loadedSourceReactivation(f.raw,f.actual,[row]),events=[],receipts=[],uuid=f.raw.docs.find(d=>d.docType==='PCB').meta.uuid;
  let source=Buffer.from(f.actual.footprintBoundarySources.documentSourceBase64,'base64').toString('utf8'),lines=[];
  const body=plan.changes[0].body;const line={getState_PrimitiveId:()=>row.id,getState_Net:()=>body.netName,getState_Layer:()=>body.layerId,getState_StartX:()=>body.startX,getState_StartY:()=>body.startY,getState_EndX:()=>body.endX,getState_EndY:()=>body.endY,getState_LineWidth:()=>body.width};
  const eda={dmt_Project:{getCurrentProjectInfo:async()=>({data:[{pcb:{uuid}}]})},dmt_EditorControl:{openDocument:async()=>true},
   sys_FileManager:{getDocumentSource:async()=>source,setDocumentSource:async text=>{events.push('source');
    for(const record of text.split('|\n')){const at=record.indexOf('||');JSON.parse(record.slice(0,at));JSON.parse(record.slice(at+2));}
    assert.equal(text.endsWith('|'),false);source=text;lines=[line];if(drift)source+='\n'+JSON.stringify({type:'LINE',id:'unexpected'})+'||'+JSON.stringify(body)+'|';return true;}},
   pcb_PrimitiveLine:{getAll:async()=>lines,delete:async ids=>{events.push('delete');assert.deepEqual(ids,[row.id]);lines=[];return true;}},
   pcb_Document:{save:async()=>{events.push('save');return true;}},sys_FileSystem:{saveFileToFileSystem:async(p,b)=>{receipts.push(JSON.parse(await b.text()));return true;}}};
  const result=await run({args:{pcbUuid:uuid,purgeLoadedSource:[row],reactivateLoadedSource:plan,canonicalLoadedSource:true,execution:{finishedPath:'synthetic-reactivation'}}},eda);
  assert.equal(result.ok,!drift);assert.equal(receipts.at(-1).finished,true);
  assert.deepEqual(events,drift?['source']:['source','delete','save']);
 }
});
test('loaded residue purge records source tombstones and never rebuilds geometry',async()=>{
 const code=fs.readFileSync('02-pcb-generator/assets/runtime/interactive/code/agent-adopted-replace.js','utf8'),run=new(Object.getPrototypeOf(async function(){}).constructor)('__CLI__','eda',code);
 for(const present of [false,true]){const f=fixture(),row=f.raw.docs.find(d=>d.docType==='PCB').recs.find(r=>r.id==='tiny-z'),events=[],receipts=[],uuid=f.raw.docs.find(d=>d.docType==='PCB').meta.uuid;
  const source=sourceOf({docType:'PCB',meta:{uuid},recs:present?[row]:[]});
  const eda={dmt_Project:{getCurrentProjectInfo:async()=>({data:[{pcb:{uuid}}]})},dmt_EditorControl:{openDocument:async()=>true},
   sys_FileManager:{getDocumentSource:async()=>source,setDocumentSource:async text=>{events.push(text);return true;}},
   pcb_Document:{save:async()=>{events.push('saved');return true;}},sys_FileSystem:{saveFileToFileSystem:async(p,b)=>{receipts.push(JSON.parse(await b.text()));return true;}}};
  const result=await run({args:{pcbUuid:uuid,purgeLoadedSource:[row],execution:{finishedPath:'synthetic-receipt'}}},eda);
  assert.equal(result.ok,!present);assert.equal(events.length,present?0:2);assert.equal(receipts.length,2);
  assert.equal(receipts[0].finished,false);assert.equal(receipts[0].writeStarted,false);
  assert.equal(receipts.at(-1).finished,true);
  if(!present)assert.match(events[0],/tiny-z.*null/);
 }
});
 test('loaded source repair rejects stricter or unavailable current native hole rules',()=>{for(const rules of [{supported:true,holeClearanceMil:15},undefined]){const f=fixture();f.actual.nativeHoleRules=rules;assert.throws(()=>loadedSourceRepairProjection(f),/hole rules changed/);}});
 for(const [name,mutate] of [['unselected host',f=>f.lineIds=['tiny-z']],['changed API',f=>f.actual.lines[0].widthMil=25],['changed source export',f=>f.actual.footprintBoundarySources.documentFile.data='AAAA'],['missing ordinary line',f=>{f.raw.docs.find(d=>d.docType==='PCB').recs.find(r=>r.id==='tiny-z').body.startX+=10;}],['API omission mismatch',f=>f.actual.lines.push(f.baseline.lines[0])]])test('loaded repair rejects '+name,()=>{const f=fixture();mutate(f);assert.throws(()=>loadedSourceRepairProjection(f));});

