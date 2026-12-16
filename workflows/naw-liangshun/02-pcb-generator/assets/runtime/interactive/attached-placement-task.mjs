/** Journaled adopted-board placement rework. Geometry is dispatched once. */
import fs from 'node:fs';
import path from 'node:path';
import {ProtocolError,sha256,stableStringify,actionRequestHash} from './protocol.mjs';
import {geometryHash,physicalHash,requireState,writeState,taskDirs,writeJson,appendOperation,assertNoPendingWrites,readOperations,unresolvedWrites} from './task.mjs';
import {nativePcbGeometry} from '../scripts/pcb-native-geometry.mjs';
import {readBoard} from './observe.mjs';
import {withWriterLease,openWriterSession,requireWriterSession} from './session.mjs';
import {invokeFileArgs} from '../workflow/lib/lceda.mjs';
import {assertGeometryBudget} from './budget.mjs';
import {layoutCircuitForState} from './layout.mjs';
import {markPlacementAccepted} from './placement-proof.mjs';
import {planAttachedPlacement,verifyAttachedPlacement} from './attached-placement.mjs';
import {sourceDigest} from './source-digest.mjs';
import {projectFiles} from './versions.mjs';
import {adoptedSavedIndexMatches,adoptedNetTransactionOwnership,adoptedColdSettlementOwnership} from './adopted-rework.mjs';
import {adoptedInputHistory,historicalAdoptedCircuit} from './adopted-input-history.mjs';
import {routingPermission,updateLayoutStage} from './stages.mjs';
import {ownedLineIds,ownedViaIds,verifyLocal} from './local.mjs';
import {coveredLine,requestedViaMatches,verifyCopperDelta} from './copper-proof.mjs';
import {protectedLineRestoration,protectedRestorationReceipt,protectedRestorationDispatchState} from './protected-line-restoration.mjs';

const need=(ok,message,code='CONSTRAINT_VIOLATION',detail)=>{if(!ok)throw new ProtocolError(code,message,detail);};
const read=f=>JSON.parse(fs.readFileSync(f,'utf8'));
const hash=f=>sha256(fs.readFileSync(f));
const action='adopted-attached-placement';
export function attachedReceiptState({receipt,execution,dispatched}){
 if(!dispatched)return !receipt?'not-dispatched':'uncertain';
 if(!receipt||receipt.finished!==true||receipt.taskId!==execution.taskId
  ||receipt.operationId!==execution.operationId||receipt.requestHash!==execution.requestHash
  ||receipt.finishedPath!==execution.finishedPath)return 'uncertain';
 if(receipt.writeStarted===false&&receipt.ok===false&&receipt.phase==='before-write')return 'not-executed';
 return receipt.ok===true&&receipt.writeStarted===true&&receipt.phase==='saved'?'saved':'uncertain';
}
function attachedCreationInventory(receipt,plan){
 need(receipt&&Array.isArray(receipt.created)&&Array.isArray(receipt.createdVias??[]),
  'Returned attached creation inventory is missing','RECOVERY_REQUIRED');
 const ids=[...receipt.created.map(id=>({kind:'line',id})),...(receipt.createdVias??[]).map(id=>({kind:'via',id}))];
 if(receipt.creationInventory===undefined){
  // Legacy dispatcher returned one ID per ordered request; keep that immutable binding.
  const segments=plan.paths.flat(),vias=(plan.viaMoves??[]).map(v=>v.after);
  if(receipt.created.length!==segments.length||(receipt.createdVias??[]).length!==vias.length)return ids;
  return [...receipt.created.map((id,i)=>({kind:'line',id,requested:segments[i]})),
   ...(receipt.createdVias??[]).map((id,i)=>({kind:'via',id,requested:vias[i]}))];
 }
 need(Array.isArray(receipt.creationInventory)&&stableStringify(receipt.creationInventory.map(({kind,id})=>({kind,id})).sort((a,b)=>a.id.localeCompare(b.id)))
  ===stableStringify(ids.sort((a,b)=>a.id.localeCompare(b.id))),
  'Typed attached creation inventory differs from returned IDs','RECOVERY_REQUIRED');
 return receipt.creationInventory;
}
function currentInputs(state,paths,{settlement=false}={}){
 const routing=state.workflow?.stage==='ROUTING';
 need(routing||state.workflow?.stage==='ADOPTED_REWORK'&&!state.workflow.currentReview&&!state.workflow.routingApproval,'Adopted rework or approved routing stage required');
 if(routing)need((settlement||state.lastSavedRevision===state.revision)&&state.workflow.routingApproval?.approved===true
  &&!state.workflow.currentReview?.diagnosticException&&!state.workflow.currentReview?.diagnosticThicknessAcceptance,
  'Saved approved routing without diagnostic exceptions required');
 need(hash(paths.constraints)===state.bindings.constraintsSha256&&hash(paths.netlist)===state.bindings.netlistSha256
  &&sourceDigest(paths.source)===state.bindings.sourceHash,'Bound task inputs or source changed');
 const binding=state.adoptedRouting;need(binding&&hash(binding.path)===binding.sha256,'Adopted inventory changed');
 return read(binding.path);
}

/** Restore only the hash-bound adoption transition used before its first strict review. */
export function historicalAttachedCircuit({taskId,adoption,circuit,revision,operations}){
 const review=operations.find(o=>o.kind==='layout-review');
 if(!review||revision>=review.revision||circuit.pcb.adoptedPlacementTransition)return circuit;
 const binding=adoption.bindings?.baselineDefects;
 need(binding?.path&&hash(binding.path)===binding.sha256,'Historical adoption defects changed','RECOVERY_REQUIRED');
 return {...circuit,pcb:{...circuit.pcb,adoptedPlacementTransition:{taskId,adoptionSha256:hash(requireState(taskId).adoptedRouting.path),defects:read(binding.path).defects}}};
}

/** A current source record is routable ownership only when its committed creation is re-proved. */
export function routingCreatedOwnership({board,raw,operations,readEvidence,includeVerifiedMerges=false,selected,adoptedAncestor}){
 // One synchronous replay uses one evidence image and proof per transaction.
 const evidence=new Map(),proofs=new Map(),readBound=name=>{
  if(!evidence.has(name))evidence.set(name,readEvidence(name));
  return evidence.get(name);
 };
 const owned={LINE:ownedLineIds(operations,readBound,selected),VIA:ownedViaIds(operations,readBound,selected)},objects=[];
 const ids=(commit,type)=>commit.diff?.['created'+(type==='LINE'?'Line':'Via')+'Ids']??[];
 const creator=(type,id,end=operations.length)=>operations.slice(0,end).findLast(o=>o.kind==='commit'&&ids(o,type).includes(id));
 const sameGeometry=(type,a,b)=>a?.net===b?.net&&(type==='VIA'||a.layerId===b.layerId)
  &&(type==='LINE'?['x1','y1','x2','y2','widthMil']:['x','y','diameterMil','holeMil'])
   .every(k=>Number.isFinite(a[k])&&Number.isFinite(b[k])&&Math.abs(a[k]-b[k])<=.0002);
 const prove=commit=>{
  if(proofs.has(commit))return proofs.get(commit);
  need(commit&&['connect_path','create_segment','create_via','replace_copper'].includes(commit.action)
   &&(!commit.diff.mergedExistingCopper||includeVerifiedMerges),'Routing ancestor has no editable creation proof','RECOVERY_REQUIRED');
  const prepare=operations.find(o=>o.kind==='prepare'&&o.operationId===commit.operationId&&o.requestHash===commit.requestHash);
  const prior=prepare&&readBound(prepare.beforeEvidence),result=commit.evidence&&readBound(commit.evidence);
  need(prior?.board&&physicalHash(prior.board)===prepare.beforePhysicalHash&&geometryHash(prior.board)===prepare.beforeGeometryHash
   &&result?.verify?.ok===true&&result.request?.taskId===prior.request?.taskId
   &&result.request?.operationId===commit.operationId&&prior.request?.operationId===commit.operationId
   &&result.request?.observedRevision===commit.observedRevision&&prior.request?.observedRevision===commit.observedRevision
   &&actionRequestHash(result.request)===commit.requestHash&&actionRequestHash(prior.request)===commit.requestHash
   &&commit.committedRevision===commit.observedRevision+1&&commit.observedRevision===prepare.observedRevision
   &&stableStringify(commit.diff)===stableStringify(result.verify.diff),'Routing creation evidence differs','RECOVERY_REQUIRED');
  let replacementCreated;
  if(commit.action==='replace_copper'){
   const plan=prior.localPlan,{planHash,...contents}=plan??{};
   let returned=result.act?.created;
   if(returned===undefined&&commit.recovered===true){
    // Older completion receipts omitted returned IDs; replay the original bound dispatch evidence.
    const original=operations.find(o=>o.kind==='uncertain'&&o.operationId===commit.operationId
      &&o.requestHash===commit.requestHash&&o.action===commit.action&&o.evidence&&Array.isArray(o.act?.created));
    const saved=original&&readBound(original.evidence),finished=prepare.executionFinished&&readBound(prepare.executionFinished);
    need(finished?.finished===true&&finished.ok===true&&finished.taskId===prior.request.taskId
      &&finished.operationId===commit.operationId&&finished.requestHash===commit.requestHash
      &&finished.dispatchId===prepare.dispatchId&&path.basename(finished.finishedPath??'')===prepare.executionFinished
      &&saved?.act?.ok===true&&actionRequestHash(saved.request)===commit.requestHash
      &&stableStringify(saved.act)===stableStringify(original.act),
      'Recovered replacement lacks its original finished creation evidence','RECOVERY_REQUIRED');
    returned=saved.act.created;
   }
   returned??=[];
   let created=returned;
   if(result.afterBoard){
    const after=result.afterBoard,checked=verifyLocal(prior.board,after,plan,{creationInventory:returned,groundRebuilt:result.act?.groundRebuilt===true});
    need(physicalHash(after)===commit.afterPhysicalHash&&checked.ok
      &&stableStringify(checked.diff)===stableStringify(commit.diff),
      'Routing replacement split inventory differs from bound post-write board','RECOVERY_REQUIRED');
    created=[...after.lines.filter(l=>commit.diff.createdLineIds.includes(l.id)).map(({id,...requested})=>({kind:'line',id,requested})),
      ...after.vias.filter(v=>(commit.diff.createdViaIds??[]).includes(v.id)).map(({id,...requested})=>({kind:'via',id,requested}))];
   }
   const lines=created.filter(c=>c.kind==='line'),vias=created.filter(c=>c.kind==='via');
   const prefix=operations.slice(0,operations.indexOf(prepare));
   need(plan?.schema==='pcb-local-repair-plan/v1'&&plan.taskId===result.request.taskId&&plan.revision===commit.observedRevision
    &&plan.physicalHash===physicalHash(prior.board)&&planHash===sha256(stableStringify(contents))
    &&plan.constraintsHash===sha256(stableStringify(prior.constraints))&&result.request.parameters.planHash===planHash&&commit.diff.planHash===planHash
    &&plan.beforeLines.every(l=>prior.board.lines.some(b=>stableStringify(b)===stableStringify(l)))
    &&(plan.beforeVias??[]).every(v=>prior.board.vias.some(b=>stableStringify(b)===stableStringify(v)))
    &&stableStringify([...commit.diff.removedLineIds].sort())===stableStringify(plan.beforeLines.map(l=>l.id).sort())
    &&stableStringify([...(commit.diff.removedViaIds??[])].sort())===stableStringify((plan.beforeVias??[]).map(v=>v.id).sort())
    &&lines.length===commit.diff.createdLineIds.length&&vias.length===(commit.diff.createdViaIds??[]).length
    &&new Set(created.map(c=>c.id)).size===created.length
    &&lines.every(c=>commit.diff.createdLineIds.includes(c.id)&&(plan.nets??[plan.net]).includes(c.requested?.net)&&coveredLine(c.requested,plan.segments))
    &&plan.segments.every(s=>coveredLine(s,lines.map(c=>c.requested)))
    &&vias.every(c=>(commit.diff.createdViaIds??[]).includes(c.id)&&(plan.vias??[]).filter(v=>requestedViaMatches(v,c.requested)).length===1)
    &&(plan.vias??[]).every(v=>vias.filter(c=>requestedViaMatches(v,c.requested)).length===1),
    'Routing replacement ownership lacks its exact bound plan and creation inventories','RECOVERY_REQUIRED');
   for(const [type,key,records,ownedIds]of [['LINE','lineIds',plan.beforeLines,ownedLineIds],['VIA','viaIds',plan.beforeVias??[],ownedViaIds]]){
    const proven=ownedIds(prefix,readBound,new Set(records.map(r=>r.id)));
    for(const record of records){
     const ancestor=creator(type,record.id,prefix.length);
     if((!ancestor||[action,'adopted-net-replacement'].includes(ancestor.action))
      &&result.afterBoard&&plan.parameters?.preserveUnselectedLines===true&&Array.isArray(plan.protectedNetLines)
      &&plan.unlocked?.[key]?.includes(record.id)&&adoptedAncestor?.(type,record,prepare))continue;
     need(proven.has(record.id)&&ancestor&&!ancestor.diff.mergedExistingCopper,'Routing replacement ownership ancestor was merged or missing','RECOVERY_REQUIRED');
     const proof=prove(ancestor);
     need(proof.created.some(c=>c.id===record.id&&c.kind===(type==='LINE'?'line':'via')&&sameGeometry(type,c.requested,record)),
      'Routing replacement ownership ancestor creation differs from selected copper','RECOVERY_REQUIRED');
    }
   }
   replacementCreated=created;
  }
  let created=replacementCreated??result.act?.created??[];
  if(['create_via','create_segment'].includes(commit.action)&&created.some(c=>!c.requested)){
   // Standalone native calls can return only an ID; re-prove their complete original delta.
   let after=physicalHash(board)===commit.afterPhysicalHash?board:null;
   if(!after)for(const row of operations.slice(operations.indexOf(commit)+1).filter(o=>o.kind==='prepare'&&o.beforeEvidence)){
    const image=readBound(row.beforeEvidence);
    if(image?.board&&physicalHash(image.board)===commit.afterPhysicalHash){after=image.board;break;}
   }
   if(!after&&result.verify.diff.foundInReadback===true){
    // A batch's final ID-only action may have no later snapshot before cold serialization.
    const found=commit.action==='create_segment'?result.verify.diff.found:result.verify.diff.via,P=result.request.parameters;
    const keys=commit.action==='create_segment'?['x1','y1','x2','y2','widthMil']:['x','y','diameterMil','holeMil'];
    if(found?.id===created[0]?.id&&keys.every(k=>Number.isFinite(found[k]))
     &&(commit.action==='create_segment'||found.net===P.net)){
     const object={id:found.id,net:P.net,...(commit.action==='create_segment'?{layerId:P.layerId}:{}),
      ...Object.fromEntries(keys.map(k=>[k,found[k]]))},candidate=structuredClone(prior.board),key=commit.action==='create_segment'?'lines':'vias';
     candidate[key].push(object);
     if(physicalHash(candidate)===commit.afterPhysicalHash)after=candidate;
    }
   }
   const finished=prepare.executionFinished&&readBound(prepare.executionFinished),requested=result.request.parameters;
   const delta=after&&verifyCopperDelta(prior.board,after,result.request);
   const type=commit.action==='create_via'?'VIA':'LINE',kind=type==='VIA'?'via':'line',other=type==='VIA'?'LINE':'VIA';
   need(after&&delta?.ok&&delta.mergedExistingCopper===false&&delta.undoSafe===true
    &&created.length===1&&created[0].kind===kind&&ids(commit,other).length===0
    &&ids(commit,type).length===1&&created[0].id===ids(commit,type)[0]
    &&stableStringify(delta.createdViaIds)===stableStringify(ids(commit,'VIA'))
    &&stableStringify(delta.createdLineIds)===stableStringify(ids(commit,'LINE'))&&result.act.ok===true
    &&finished?.finished===true&&finished.ok===true&&finished.rolledBack===false
    &&finished.taskId===prior.request.taskId&&finished.operationId===commit.operationId
    &&finished.requestHash===commit.requestHash&&finished.dispatchId===prepare.dispatchId
    &&path.basename(finished.finishedPath??'')===prepare.executionFinished
    &&stableStringify(finished.created)===stableStringify(result.act.created),
    'Standalone copper ownership lacks its bound completed copper delta','RECOVERY_REQUIRED');
   created=created.map(c=>({...c,requested}));
  }
  if(commit.diff.mergedExistingCopper){
   // Review can prove the whole native delta; this does not grant editable ownership.
   let after=physicalHash(board)===commit.afterPhysicalHash?board:null;
   if(!after)for(const row of operations.slice(operations.indexOf(commit)+1).filter(o=>o.kind==='prepare'&&o.beforeEvidence)){
    const image=readBound(row.beforeEvidence);
    if(image?.board&&physicalHash(image.board)===commit.afterPhysicalHash){after=image.board;break;}
   }
   need(after&&physicalHash(after)===commit.afterPhysicalHash,'Merged routing source lacks a bound post-write board','RECOVERY_REQUIRED');
   const delta=verifyCopperDelta(prior.board,after,result.request);
   need(delta.ok&&delta.mergedExistingCopper===true
    &&stableStringify([...delta.createdLineIds].sort())===stableStringify([...ids(commit,'LINE')].sort())
    &&stableStringify([...delta.createdViaIds].sort())===stableStringify([...ids(commit,'VIA')].sort()),
    'Merged routing source fails its complete copper delta','RECOVERY_REQUIRED');
   created=[...after.lines.filter(l=>ids(commit,'LINE').includes(l.id)).map(({id,...requested})=>({kind:'line',id,requested})),
    ...after.vias.filter(v=>ids(commit,'VIA').includes(v.id)).map(({id,...requested})=>({kind:'via',id,requested}))];
  }
  const proof={created};proofs.set(commit,proof);return proof;
 };
 for(const object of raw.docs.find(d=>d.docType==='PCB').recs.filter(r=>owned[r.type]?.has(r.id))){
  const commit=creator(object.type,object.id);
  if(!commit||!['connect_path','create_segment','create_via','replace_copper'].includes(commit.action)
   ||commit.diff.mergedExistingCopper&&!includeVerifiedMerges)continue;
  const created=prove(commit).created.find(x=>x.id===object.id&&x.kind===(object.type==='LINE'?'line':'via'));
  if(!created?.requested)continue;
  const p=created.requested,b=object.body;
  const pairs=object.type==='LINE'?[[b.startX,p.x1],[b.startY,p.y1],[b.endX,p.x2],[b.endY,p.y2],[b.width,p.widthMil]]
   :[[b.centerX,p.x],[b.centerY,p.y],[b.viaDiameter,p.diameterMil],[b.holeDiameter,p.holeMil]];
  if(b.locked!==false||b.netName!==p.net||object.type==='LINE'&&b.layerId!==p.layerId
   ||!pairs.every(([a,b])=>Number.isFinite(a)&&Number.isFinite(b)&&Math.abs(a-b)<=.0002))continue;
  if(!(object.type==='LINE'?board.lines:board.vias).some(x=>x.id===object.id))continue;
  objects.push({id:object.id,type:object.type,body:object.body});
 }
 return objects;
}
export function attachedTransactionOwnership({taskId,commit,prepare,before,result,receipt,afterRaw,circuit,coordSources}){
 need(prepare?.action===action&&commit?.action===action&&prepare.operationId===commit.operationId
  &&prepare.observedRevision===commit.observedRevision&&commit.committedRevision===commit.observedRevision+1
  &&prepare.requestHash===commit.requestHash&&sha256(stableStringify(before.request))===commit.requestHash
  &&before.execution?.taskId===taskId&&before.execution.operationId===commit.operationId
  &&before.execution.requestHash===commit.requestHash&&before.request.operationId===commit.operationId
  &&before.request.observedRevision===commit.observedRevision&&before.request.expectedGeometryHash===geometryHash(before.board)
  &&physicalHash(before.board)===prepare.beforePhysicalHash
  &&result.ok===true&&result.proof?.ok===true&&physicalHash(result.board)===commit.afterPhysicalHash,
  'Attached copper transaction identity or board proof differs','RECOVERY_REQUIRED');
 need(before.plan.beforeGeometryHash===geometryHash(before.board)
  &&stableStringify(before.plan.paths)===stableStringify(before.request.paths)
  &&stableStringify(before.plan.region)===stableStringify(before.request.region)
  &&stableStringify(before.plan.objects.map(o=>o.id).sort())===stableStringify([...before.request.lineIds].sort())
  &&before.plan.poseRequest.target.ref===before.request.ref
  &&['x','y','rotationDeg','layerId'].every(k=>before.plan.poseRequest.parameters[k]===before.request.pose[k]),
  'Attached copper plan differs from the bound request','RECOVERY_REQUIRED');
 need(stableStringify((before.plan.viaMoves??[]).map(v=>({id:v.before.id,x:v.after.x,y:v.after.y})))
  ===stableStringify(before.request.viaMoves??[]),'Via move plan differs from the bound request','RECOVERY_REQUIRED');
 const created=result.dispatched?.value?.created??result.proof.createdLineIds;
 need(attachedReceiptState({receipt,execution:before.execution,dispatched:true})==='saved'
  &&Array.isArray(receipt.created)&&receipt.created.length>0&&new Set(receipt.created).size===receipt.created.length
  &&receipt.created.every(id=>!before.board.lines.some(l=>l.id===id))
  &&stableStringify([...receipt.created].sort())===stableStringify([...created].sort())
  &&stableStringify([...receipt.removed].sort())===stableStringify([...result.proof.removedLineIds].sort()),
  'Attached copper requires matching finished save and object inventories','RECOVERY_REQUIRED');
 const proof=verifyAttachedPlacement({before:before.board,raw:before.raw,after:result.board,afterRaw,plan:before.plan,circuit,taskId,coordSources,creationInventory:attachedCreationInventory(receipt,before.plan)});
 if(proof.protectedLineRestoration){
  const dirs=taskDirs(taskId),recovery=read(path.join(dirs.evidenceDir,'protected-lines-'+commit.operationId+'-before.json'));
  need(protectedRestorationReceipt(recovery,read(recovery.execution.finishedPath),readOperations(taskId),commit.operationId),
   'Historical protected restoration receipt differs','RECOVERY_REQUIRED');
 }
 need(proof.ok&&stableStringify([...result.proof.createdLineIds].sort())===stableStringify([...proof.createdLineIds].sort())
  &&stableStringify([...receipt.removed].sort())===stableStringify([...proof.removedLineIds].sort()),
  'Attached copper source image fails protected verification','RECOVERY_REQUIRED',proof);
 const createdVias=result.dispatched?.value?.createdVias??result.proof.createdViaIds??[];
 need(stableStringify([...(receipt.createdVias??[])].sort())===stableStringify([...createdVias].sort())
  &&stableStringify([...(receipt.removedVias??[])].sort())===stableStringify([...(proof.removedViaIds??[])].sort())
  &&stableStringify([...createdVias].sort())===stableStringify([...(proof.createdViaIds??[])].sort())
  &&createdVias.every(id=>!before.board.vias.some(v=>v.id===id)),
  'Via receipt and protected inventory differ','RECOVERY_REQUIRED');
 const ids=new Set(proof.createdLineIds);
 const objects=afterRaw.docs.find(d=>d.docType==='PCB').recs.filter(r=>r.type==='LINE'&&ids.has(r.id)).map(({id,type,body})=>({id,type,body}));
 need(objects.length===ids.size&&objects.every(o=>{
  const l=result.board.lines.find(l=>l.id===o.id),b=o.body;
  return l&&b.locked===false&&b.netName===l.net&&b.layerId===l.layerId
   &&[[b.startX,l.x1],[b.startY,l.y1],[b.endX,l.x2],[b.endY,l.y2],[b.width,l.widthMil]].every(([x,y])=>Math.abs(x-y)<=.00011);
 }),'Created copper source inventory is incomplete or differs from API proof','RECOVERY_REQUIRED');
 const viaIds=new Set(proof.createdViaIds??[]),viaObjects=afterRaw.docs.find(d=>d.docType==='PCB').recs
  .filter(r=>r.type==='VIA'&&viaIds.has(r.id)).map(({id,type,body})=>({id,type,body}));
 need(viaObjects.length===viaIds.size&&viaObjects.every(o=>{const v=result.board.vias.find(v=>v.id===o.id),b=o.body;
  return v&&b.locked===false&&b.netName===v.net&&[[b.centerX,v.x],[b.centerY,v.y],[b.viaDiameter,v.diameterMil],[b.holeDiameter,v.holeMil]]
   .every(([a,b])=>Math.abs(a-b)<=.00011);}), 'Created via source differs from API proof','RECOVERY_REQUIRED');
 const restoration=proof.protectedLineRestoration?.changes??[],aliases=proof.protectedLineRestoration?.aliases??[],
  restoredObjects=(aliases.length?aliases.map(c=>c.afterId):restoration.map(c=>c.id)).map(id=>afterRaw.docs.find(d=>d.docType==='PCB').recs.find(r=>r.type==='LINE'&&r.id===id));
 return {objects:[...objects,...viaObjects,...restoredObjects],removed:[...proof.removedLineIds,...(aliases.length?aliases.map(c=>c.beforeId):restoration.map(c=>c.omitted.id))],removedVias:proof.removedViaIds??[],partitions:proof.protectedLinePartitions??[]};
}

/** Re-prove legacy transactions from an exact post-save source image, without editing adoption. */
export function verifiedAttachedCopperOwnership(options){
 return replayAdoptedCopperOwnership(options).objects;
}
export function replayAdoptedCopperOwnership({taskId,adoption,board,raw,circuit,coordSources,operations,scoped=false}){
 const owned=new Map((adoption.copperOwnership?.objects||[]).map(o=>[o.type+':'+o.id,o]));
 const ledger=readOperations(taskId),ops=operations??ledger,dirs=taskDirs(taskId),prepares=ops.filter(o=>o.kind==='prepare'&&[action,'adopted-net-replacement'].includes(o.action));
 const initial=new Set(owned.keys()),history=new Map();
 const record=(type,id,commit,object)=>{
  const key=type+':'+id,events=history.get(key)??[];
  events.push({index:ops.indexOf(commit),object});history.set(key,events);
  if(object)owned.set(key,object);else owned.delete(key);
 };
 const adoptedAncestor=(type,value,prepare)=>{
  const key=type+':'+value.id,index=prepare===undefined?ops.length:ops.indexOf(prepare);
  if(index<0||initial.has(key))return false;
  const proof=history.get(key)?.findLast(e=>e.index<index),o=proof?.object;
  if(!o||o.body.locked!==false||!sameOwnedGeometry(o,value))return false;
  const suffix=type==='LINE'?'LineIds':'ViaIds';
  return !ops.slice(proof.index+1,index).some(r=>r.kind==='commit'
   &&['removed','created'].some(verb=>r.diff?.[verb+suffix]?.includes(value.id)));
 };
 // Replay with the original placement validation scope. Current copper admission uses its own circuit.
 const replayCircuit={...circuit,pcb:{...circuit.pcb,layoutOnly:true}};
 let circuitAt=()=>replayCircuit;
 if(ops.some(o=>o.kind==='adopted-input-revision')){
  const state=requireState(taskId),task=read(dirs.taskFile);
  need(task._sourceTaskFile&&task.constraints,'Current task input location is missing','RECOVERY_REQUIRED');
  const file=path.resolve(path.dirname(task._sourceTaskFile),task.constraints),currentText=fs.readFileSync(file,'utf8');
  need(sha256(currentText)===state.bindings.constraintsSha256,'Current constraints binding differs','RECOVERY_REQUIRED');
  const history=adoptedInputHistory({taskId,currentText,currentRevision:state.revision,operations:ledger,
   readEvidence:file=>read(path.join(dirs.evidenceDir,file))});
  circuitAt=revision=>historicalAdoptedCircuit(replayCircuit,history(revision));
 }
 const images=prepares.map(p=>({prepare:p,before:read(path.join(dirs.evidenceDir,p.beforeEvidence))}));
 // Scoped replay loads ordinary routing proof only for inputs needed by the adoption transactions.
 const dependencies=scoped?new Set(images.flatMap(({before:{plan}})=>[
  ...plan.objects.map(o=>o.id),...(plan.viaMoves??[]).map(v=>v.before.id),
  ...(plan.loadedSourceRepair?.partitions??[]).map(p=>p.ancestorId),
 ])):null;
 if(dependencies)for(const row of ops)for(const p of row.diff?.protectedLinePartitions??[])
  for(const o of p.before)dependencies.add(o.id);
 for(const commit of ops.filter(o=>o.kind==='commit'&&[action,'adopted-net-replacement'].includes(o.action))){
  const item=images.find(i=>i.prepare.operationId===commit.operationId);
  need(item&&commit.evidence,'Attached transaction evidence missing','RECOVERY_REQUIRED');
  const result=read(path.join(dirs.evidenceDir,commit.evidence));
  const transactionCircuit=historicalAttachedCircuit({taskId,adoption,circuit:circuitAt(commit.observedRevision),revision:commit.observedRevision,operations:ops});
  if(item.before.routingParent||item.before.reopenedRoutingRework)for(const o of routingCreatedOwnership({board:item.before.board,raw:item.before.raw,
   operations:ops.slice(0,ops.indexOf(item.prepare)),readEvidence:name=>read(path.join(dirs.evidenceDir,name)),adoptedAncestor,
   ...(dependencies?{selected:dependencies}:{})}))owned.set(o.type+':'+o.id,o);
  if(commit.action==='adopted-net-replacement'){
   if(result.ok!==true||!result.board){
    const row=ops.find(o=>o.kind==='uncertain'&&o.operationId===commit.operationId&&o.requestHash===commit.requestHash);
    need(row?.evidence,'Legacy saved dispatch evidence missing','RECOVERY_REQUIRED');
    let image=physicalHash(board)===commit.afterPhysicalHash?raw:null;
    if(!image)for(const p of ops.filter(o=>o.kind==='prepare'&&o.beforeEvidence&&o.placementContextHash)){
     const b=read(path.join(dirs.evidenceDir,p.beforeEvidence));
     if(b.board&&physicalHash(b.board)===commit.afterPhysicalHash&&b.placementContext?.raw
      &&sha256(stableStringify(b.placementContext))===p.placementContextHash
      &&b.placementSourceBinding?.sha256===p.placementSourceBindingHash){image=b.placementContext.raw;break;}
    }
    need(image,'No journal-bound legacy cold source image','RECOVERY_REQUIRED');
    const verified=adoptedColdSettlementOwnership({commit,prepare:item.prepare,before:item.before,result,afterRaw:image,
     failure:read(path.join(dirs.evidenceDir,row.evidence)),circuit:transactionCircuit,adoption,copperOwnership:[...owned.values()]});
    for(const o of verified.removed)record(o.type,o.id,commit);
    for(const o of verified.objects)record(o.type,o.id,commit,o);
    continue;
   }
   const afterRaw=result.afterRaw??(physicalHash(board)===commit.afterPhysicalHash?raw
    :images.find(i=>physicalHash(i.before.board)===commit.afterPhysicalHash)?.before.raw);
   need(afterRaw,'No exact post-save source image for net replacement ownership','RECOVERY_REQUIRED');
   const verified=adoptedNetTransactionOwnership({commit,prepare:item.prepare,before:item.before,result,afterRaw,circuit:transactionCircuit,adoption,copperOwnership:[...owned.values()],
    operations:ops.slice(0,ops.indexOf(item.prepare)),readEvidence:name=>read(path.join(dirs.evidenceDir,name))});
   for(const o of verified.removed)record(o.type,o.id,commit);
   for(const o of verified.objects)record(o.type,o.id,commit,o);
   continue;
  }
  const plan=planAttachedPlacement({board:item.before.board,raw:item.before.raw,circuit:transactionCircuit,adoption,request:item.before.request,
   taskId,coordSources,enforceRequiredRouting:item.before.plan.requiredRouting===true,copperOwnership:[...owned.values()]});
  need(stableStringify(plan.objects.map(o=>o.id).sort())===stableStringify(item.before.plan.objects.map(o=>o.id).sort())
   &&stableStringify(plan.paths)===stableStringify(item.before.plan.paths)
   &&stableStringify(plan.region)===stableStringify(item.before.plan.region)
   &&stableStringify(plan.poseRequest)===stableStringify(item.before.plan.poseRequest)
   &&stableStringify(plan.viaMoves??[])===stableStringify(item.before.plan.viaMoves??[])
   &&plan.beforeGeometryHash===item.before.plan.beforeGeometryHash,
   'Attached copper plan no longer matches verified ownership','RECOVERY_REQUIRED');
  const afterRaw=result.afterRaw??(physicalHash(board)===commit.afterPhysicalHash?raw
   :images.find(i=>physicalHash(i.before.board)===commit.afterPhysicalHash)?.before.raw);
  need(afterRaw,'No exact post-save source image for attached copper ownership','RECOVERY_REQUIRED');
  const receipt=fs.existsSync(item.before.execution.finishedPath)?read(item.before.execution.finishedPath):null;
  const verified=attachedTransactionOwnership({taskId,commit,prepare:item.prepare,before:item.before,result,receipt,afterRaw,circuit:transactionCircuit,coordSources});
  for(const partition of verified.partitions){
   const proven=partition.before.every(o=>stableStringify(owned.get('LINE:'+o.id)?.body)===stableStringify(o.body));
   for(const o of partition.before)record('LINE',o.id,commit);
   if(proven)for(const o of partition.after)record('LINE',o.id,commit,o);
  }
  for(const id of verified.removed)record('LINE',id,commit);
  for(const id of verified.removedVias)record('VIA',id,commit);
  for(const object of verified.objects)record(object.type,object.id,commit,object);
 }
 return {objects:[...owned.values()],adoptedAncestor};
}
function sameOwnedGeometry(o,api){
 const b=o.body;
 if(api.net!==b.netName||o.type==='LINE'&&api.layerId!==b.layerId)return false;
 const pairs=o.type==='LINE'?[[b.startX,api.x1],[b.startY,api.y1],[b.endX,api.x2],[b.endY,api.y2],[b.width,api.widthMil]]
  :[[b.centerX,api.x],[b.centerY,api.y],[b.viaDiameter,api.diameterMil],[b.holeDiameter,api.holeMil]];
 return pairs.every(([a,b])=>Number.isFinite(a)&&Number.isFinite(b)&&Math.abs(a-b)<=.0002);
}
/** Only committed replacement copper, never original adoption or a changed current record. */
export function selectCommittedAdoptedCopper({adoption,verified,board,raw}){
 const initial=new Set((adoption.copperOwnership?.objects??[]).map(o=>o.type+':'+o.id));
 return verified.filter(o=>{
  if(!['LINE','VIA'].includes(o.type)||initial.has(o.type+':'+o.id)||o.body.locked!==false)return false;
  const current=raw.docs.find(d=>d.docType==='PCB')?.recs.filter(r=>r.type===o.type&&r.id===o.id)??[];
  if(current.length!==1||stableStringify(current[0].body)!==stableStringify(o.body))return false;
  const api=(o.type==='LINE'?board.lines:board.vias).filter(x=>x.id===o.id);
  return api.length===1&&sameOwnedGeometry(o,api[0]);
 });
}

function filesUnchanged(prior,state,raw,nativeFile){
 const files=projectFiles(state.bindings.targetDir),meta=raw.docs.find(d=>d.docType==='PCB').meta;
 return files.length===prior.projectFiles.length&&prior.projectFiles.every(p=>files.some(f=>path.resolve(p.path)===path.resolve(f.path)))
  &&prior.projectFiles.every(p=>path.resolve(p.path)===path.resolve(nativeFile)||
   (path.resolve(p.path)===path.resolve(state.bindings.projectPath)
    ?adoptedSavedIndexMatches(prior.projectIndex,read(p.path),meta.uuid,meta):hash(p.path)===p.sha256));
}
function finishCommit({taskId,state,request,board,proof,evidence,requestHash}){
 const at=new Date().toISOString(),routedPlacement=state.workflow?.stage==='ROUTING'
  ?{kind:'attached',operationId:request.operationId,evidence,evidenceSha256:hash(path.join(taskDirs(taskId).evidenceDir,evidence))}:undefined;
 const next=markPlacementAccepted(updateLayoutStage(state,board,{routedPlacement}),'move_component',{ref:request.ref},board);
 appendOperation(taskId,{kind:'commit',action,operationId:request.operationId,requestHash,at,observedRevision:state.revision,
  committedRevision:state.revision+1,evidence,afterPhysicalHash:physicalHash(board),diff:proof});
 writeState(taskId,{...next,status:'PARTIAL_SAVED',revision:state.revision+1,geometryHash:geometryHash(board),lastOperationId:request.operationId,
  lastSavedRevision:state.revision+1,lastSavedAt:at,counts:{...state.counts,actions:state.counts.actions+1,accepted:state.counts.accepted+1}});
 return {ok:true,taskId,status:'ACCEPTED',stage:next.workflow.stage,revision:state.revision+1,geometryHash:geometryHash(board),evidence};
}
export async function reworkAttachedPlacement({taskId,paths,constraints,request}){return withWriterLease(taskId,async()=>{
 const state=requireState(taskId);assertNoPendingWrites(taskId);
 need(assertGeometryBudget(taskId).enforced,'Explicit task geometry budget required');
 const adoption=currentInputs(state,paths);
 need(request?.schema==='pcb-adopted-attached-placement/v1'&&request.observedRevision===state.revision&&request.expectedGeometryHash===state.geometryHash
  &&typeof request.operationId==='string'&&/^[a-zA-Z0-9_-]{1,100}$/.test(request.operationId)
  &&request.approvedBy==='agent-under-user-delegation'&&typeof request.source==='string'&&request.source.length>=20
  &&typeof request.reason==='string'&&request.reason.length>=20
  &&Object.keys(request).every(k=>['schema','observedRevision','expectedGeometryHash','operationId','ref','pose','lineIds','viaMoves','paths','region','approvedBy','source','reason'].includes(k)),
 'Exact current delegated attached-placement request required');
 need(!readOperations(taskId).some(o=>o.operationId===request.operationId),'Operation already recorded; reconcile instead','RECOVERY_REQUIRED');
 need((await openWriterSession(taskId,state.bindings.projectPath)).ok,'Writer unavailable','SESSION_LOST');
 const observed=await readBoard(taskId);need(observed.ok&&geometryHash(observed.board)===state.geometryHash,'Actual board changed','STALE_STATE');
 const board=observed.board,raw=nativePcbGeometry(adoption.nativeFile),circuit=layoutCircuitForState(taskId,constraints,state,{layoutOnly:true});
 const routing=state.workflow?.stage==='ROUTING';
 if(routing)need(!(constraints.pcb||constraints).boardThickness&&routingPermission(state,board,constraints).allowed,'Current supported routing review required');
 const operations=readOperations(taskId);
 const {objects:copperOwnership,adoptedAncestor}=replayAdoptedCopperOwnership({taskId,adoption,board,raw,circuit,coordSources:state.coordSources,operations});
 if(routing||state.workflow.reopenedRoutingRework){const map=new Map(copperOwnership.map(o=>[o.type+':'+o.id,o]));
  for(const o of routingCreatedOwnership({board,raw,operations,adoptedAncestor,selected:new Set([...(request.lineIds??[]),...(request.viaMoves??[]).map(v=>v.id)]),
   readEvidence:name=>read(path.join(taskDirs(taskId).evidenceDir,name))}))map.set(o.type+':'+o.id,o);
  copperOwnership.splice(0,copperOwnership.length,...map.values());}
 const plan=planAttachedPlacement({board,raw,circuit,adoption,request,taskId,coordSources:state.coordSources,copperOwnership,enforceRequiredRouting:true});
 const dirs=taskDirs(taskId),stem='attached-'+request.operationId,beforeEvidence=stem+'-before.json',requestHash=sha256(stableStringify(request));
 const execution={taskId,operationId:request.operationId,requestHash,finishedPath:path.join(dirs.evidenceDir,stem+'-finished.json')};
 const prior={board,raw,plan,request,execution,...(routing?{routingParent:{review:state.workflow.currentReview,approval:state.workflow.routingApproval}}:{}),projectFiles:projectFiles(state.bindings.targetDir),projectIndex:read(state.bindings.projectPath)};
 writeJson(path.join(dirs.evidenceDir,beforeEvidence),prior);
 const argsFile=path.join(dirs.evidenceDir,stem+'-args.json');writeJson(argsFile,{...plan,execution});
 appendOperation(taskId,{kind:'prepare',action,at:new Date().toISOString(),operationId:request.operationId,requestHash,beforeEvidence,
  beforePhysicalHash:physicalHash(board),beforeGeometryHash:geometryHash(board),observedRevision:state.revision});
 let dispatched;
 try{
  assertGeometryBudget(taskId);
  const writer=await requireWriterSession(taskId);need(writer.ok,'Writer lost','SESSION_LOST');
  appendOperation(taskId,{kind:'geometry-dispatch',action,operationId:request.operationId,at:new Date().toISOString()});
  dispatched=await invokeFileArgs(writer.sessionId,path.join(import.meta.dirname,'code/agent-attached-placement.js'),{argsFile,timeoutMs:180000,label:'interactive/attached-placement'});
  need(dispatched.ok&&dispatched.value?.ok===true,'Attached-placement completion uncertain','WRITE_UNCERTAIN');
  const actual=await readBoard(taskId);need(actual.ok,'Native readback unavailable','READBACK_MISMATCH');
  const afterRaw=nativePcbGeometry(adoption.nativeFile);
  const done=read(execution.finishedPath);
  need(attachedReceiptState({receipt:done,execution,dispatched:true})==='saved'
   &&['created','removed','createdVias','removedVias','creationInventory'].every(k=>stableStringify(done[k])===stableStringify(dispatched.value[k])),
   'Attached completion receipt differs','WRITE_UNCERTAIN');
  const proof=verifyAttachedPlacement({before:board,raw,after:actual.board,afterRaw,plan,circuit,taskId,coordSources:state.coordSources,creationInventory:attachedCreationInventory(done,plan)});
  need(proof.ok&&filesUnchanged(prior,state,afterRaw,adoption.nativeFile),'Attached-placement verification failed','READBACK_MISMATCH',proof);
  const evidence=stem+'-result.json';writeJson(path.join(dirs.evidenceDir,evidence),{ok:true,request,plan,dispatched,proof,board:actual.board,afterRaw,nativeSha256:hash(adoption.nativeFile)});
  return finishCommit({taskId,state,request,board:actual.board,proof,evidence,requestHash});
 }catch(e){
  const evidence=stem+'-failure.json';writeJson(path.join(dirs.evidenceDir,evidence),{ok:false,code:e.code,message:e.message,detail:e.details??e.detail,dispatched});
  appendOperation(taskId,{kind:'uncertain',action,operationId:request.operationId,requestHash,at:new Date().toISOString(),evidence});
  writeState(taskId,{...state,status:'RECOVERY_REQUIRED'});
  return {ok:false,code:e.code??'RECOVERY_REQUIRED',message:e.message,detail:e.details??e.detail,evidence};
 }
});}

/** Settle only a finished, saved, fully verified transaction; never resend it. */
export async function resolveAttachedPlacement({taskId,paths,constraints,restoreProtectedLines=false}){return withWriterLease(taskId,async()=>{
 const state=requireState(taskId),adoption=currentInputs(state,paths,{settlement:true}),ops=readOperations(taskId),pending=unresolvedWrites(ops);
 need(pending.length===1&&pending[0].action===action,'Expected one pending attached-placement transaction','RECOVERY_REQUIRED');
 const prep=pending[0],dirs=taskDirs(taskId),prior=read(path.join(dirs.evidenceDir,prep.beforeEvidence)),{request,execution,plan}=prior;
 need(sha256(stableStringify(request))===prep.requestHash&&physicalHash(prior.board)===prep.beforePhysicalHash,'Before evidence changed','RECOVERY_REQUIRED');
 const receipt=fs.existsSync(execution.finishedPath)?read(execution.finishedPath):null;
 const dispatched=ops.some(o=>o.kind==='geometry-dispatch'&&o.operationId===prep.operationId);
 const settlement=attachedReceiptState({receipt,execution,dispatched});
 need(settlement!=='uncertain','Operation may still run, receipt differs, or partial transaction requires recovery','RECOVERY_REQUIRED',receipt);
 let actual=await readBoard(taskId);need(actual.ok,'Readback unavailable','RECOVERY_REQUIRED');
 let raw=nativePcbGeometry(adoption.nativeFile);const circuit=layoutCircuitForState(taskId,constraints,state,{layoutOnly:true});
 if(['not-dispatched','not-executed'].includes(settlement)&&physicalHash(actual.board)===prep.beforePhysicalHash&&filesUnchanged(prior,state,raw,adoption.nativeFile)){
  appendOperation(taskId,{kind:'reject',action,operationId:prep.operationId,requestHash:prep.requestHash,at:new Date().toISOString(),reason:'Finished without geometry change',receipt});
  writeState(taskId,{...state,status:'PARTIAL_SAVED'});return {ok:true,status:'NOT_EXECUTED',revision:state.revision};
 }
 need(settlement==='saved','Before-write transaction has changed; retained for recovery','RECOVERY_REQUIRED',receipt);
 if(restoreProtectedLines){
  const recoveryFile=path.join(dirs.evidenceDir,'protected-lines-'+prep.operationId+'-before.json');
  const previous=fs.existsSync(recoveryFile)?read(recoveryFile):null;
  need(['new','prepared-not-dispatched'].includes(protectedRestorationDispatchState(previous,readOperations(taskId),physicalHash(actual.board))),
   'Restoration dispatched or source changed; reconcile without flag, never redispatch','RECOVERY_REQUIRED');
  const protectedRaw=structuredClone(prior.raw),selected=new Set(plan.objects.map(o=>o.id));
  protectedRaw.docs.find(d=>d.docType==='PCB').recs=protectedRaw.docs.find(d=>d.docType==='PCB').recs.filter(r=>r.type!=='LINE'||!selected.has(r.id));
  protectedRaw.lines=protectedRaw.lines.filter(l=>!selected.has(l.id));
  const restored=protectedLineRestoration(protectedRaw,raw),virtualRaw=structuredClone(raw),virtualBoard=structuredClone(actual.board);
  for(const c of restored.changes){
   virtualRaw.docs.find(d=>d.docType==='PCB').recs.find(r=>r.type==='LINE'&&r.id===c.id).body=structuredClone(c.after);
   const l=virtualRaw.lines.find(l=>l.id===c.id);Object.assign(l,{x1:c.after.startX,y1:c.after.startY,x2:c.after.endX,y2:c.after.endY});
   Object.assign(virtualBoard.lines.find(l=>l.id===c.id),{x1:c.after.startX,y1:c.after.startY,x2:c.after.endX,y2:c.after.endY});
  }
  const planned=verifyAttachedPlacement({before:prior.board,raw:prior.raw,after:virtualBoard,afterRaw:virtualRaw,plan,circuit,taskId,coordSources:state.coordSources,creationInventory:attachedCreationInventory(receipt,plan)});
  need(planned.ok&&filesUnchanged(prior,state,raw,adoption.nativeFile),'Restoration does not reproduce the complete protected transaction','RECOVERY_REQUIRED',planned);
  const recoveryExecution={taskId,operationId:'restore-'+prep.operationId,requestHash:sha256(stableStringify(restored)),finishedPath:path.join(dirs.evidenceDir,'protected-lines-'+prep.operationId+'-finished.json')};
  const argsFile=path.join(dirs.evidenceDir,'protected-lines-'+prep.operationId+'-args.json');
  assertGeometryBudget(taskId);const writer=await requireWriterSession(taskId);need(writer.ok,'Writer lost','SESSION_LOST');
  if(previous)need(stableStringify(previous.restoration)===stableStringify(restored)&&previous.nativeSha256===hash(adoption.nativeFile),
   'Prepared restoration source or plan differs','RECOVERY_REQUIRED');
  else writeJson(recoveryFile,{board:actual.board,raw,restoration:restored,planned,execution:recoveryExecution,nativeSha256:hash(adoption.nativeFile),beforePhysicalHash:physicalHash(actual.board)});
  writeJson(argsFile,{pcbUuid:plan.pcbUuid,restoration:restored,execution:recoveryExecution});
  appendOperation(taskId,{kind:'geometry-dispatch',action:'protected-line-restoration',operationId:recoveryExecution.operationId,at:new Date().toISOString(),parentOperationId:prep.operationId,beforeEvidence:path.basename(recoveryFile)});
  const result=await invokeFileArgs(writer.sessionId,path.join(import.meta.dirname,'code/agent-restore-protected-lines.js'),{argsFile,timeoutMs:180000,label:'interactive/restore-protected-lines'});
  writeJson(path.join(dirs.evidenceDir,'protected-lines-'+prep.operationId+'-dispatch.json'),result);
  need(result.ok&&result.value?.ok===true,'Restoration uncertain; reconcile, do not repeat','RECOVERY_REQUIRED',result);
  actual=await readBoard(taskId);need(actual.ok,'Restored readback unavailable','RECOVERY_REQUIRED');raw=nativePcbGeometry(adoption.nativeFile);
 }
 const proof=verifyAttachedPlacement({before:prior.board,raw:prior.raw,after:actual.board,afterRaw:raw,plan,circuit,taskId,coordSources:state.coordSources,creationInventory:attachedCreationInventory(receipt,plan)});
 need(proof.ok&&filesUnchanged(prior,state,raw,adoption.nativeFile),'Finished transaction does not match protected proof','RECOVERY_REQUIRED',proof);
 if(proof.protectedLineRestoration){
  const recovery=read(path.join(dirs.evidenceDir,'protected-lines-'+prep.operationId+'-before.json')),done=read(recovery.execution.finishedPath);
  const {aliases,...reproduced}=proof.protectedLineRestoration;
  need(stableStringify(recovery.restoration)===stableStringify(reproduced)
   &&protectedRestorationReceipt(recovery,done,readOperations(taskId),prep.operationId),
   'Exact restoration requires its finished journal-bound receipt','RECOVERY_REQUIRED');
 }
 const evidence='attached-'+prep.operationId+'-settlement-'+Date.now()+'.json';writeJson(path.join(dirs.evidenceDir,evidence),{ok:true,request,plan,receipt,proof,board:actual.board,afterRaw:raw,nativeSha256:hash(adoption.nativeFile)});
 return finishCommit({taskId,state,request,board:actual.board,proof,evidence,requestHash:prep.requestHash});
});}
