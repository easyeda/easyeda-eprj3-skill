import {nativeRecords} from '../scripts/pcb-native-geometry.mjs';
import {pcbBinding,resolveSourceFootprintDocuments,nativeFootprintBoundaries} from '../scripts/pcb-footprint-boundary.mjs';
import {bindFootprintVias} from '../scripts/pcb-footprint-vias.mjs';
import {protectedLineRestoration} from './protected-line-restoration.mjs';
import {geometryHash,physicalHash} from './task.mjs';
import {nativeMatchesBoard} from './finishing.mjs';
import {stableStringify,sha256,actionRequestHash} from './protocol.mjs';
import {verifyCopperDelta,linePartitionMatches} from './copper-proof.mjs';
const need=(ok,message)=>{if(!ok)throw Error(message);};
const main=raw=>raw.docs.find(d=>d.docType==='PCB');
const same=(a,b)=>stableStringify(a)===stableStringify(b);
const segment=b=>({net:b.netName,layerId:b.layerId,widthMil:b.width,x1:b.startX,y1:b.startY,x2:b.endX,y2:b.endY});
const ids=(a,b)=>same([...a].sort(),[...b].sort());
export function loadedSourceRecords(text){
 const parsed=nativeRecords(text);need(parsed.ok&&parsed.docs.length===1&&main(parsed),'One complete PCB source required');
 const records=new Map();for(const line of text.split(/\r?\n/)){if(!line.trim())continue;const i=line.indexOf('||'),h=JSON.parse(line.slice(0,i)),p=line.slice(i+2).trim(),body=JSON.parse(p.endsWith('|')?p.slice(0,-1):p);
  if(h.type==='DOCHEAD')for(const k of ['client','version','updateTime'])delete body[k];
  if(body===null)records.delete(h.type+':'+h.id);else records.set(h.type+':'+h.id,body);}
 return [...records].sort(([a],[b])=>a.localeCompare(b));
}
/** Temporarily reload exact omitted identities wholly inside existing same-width copper. */
export function loadedSourceReactivation(raw,actual,missing){
 const projected=loadedSourceResidueProjection(raw,actual,missing),doc=main(projected.raw),changes=[];
 const text=Buffer.from(actual.footprintBoundarySources.documentSourceBase64,'base64').toString('utf8');
 const properties=b=>Object.fromEntries(Object.entries(b).filter(([k])=>!['startX','startY','endX','endY'].includes(k)));
 for(const row of missing){const b=row.body,choices=doc.recs.filter(r=>r.type==='LINE'&&stableStringify(properties(r.body))===stableStringify(properties(b))).flatMap(r=>{
  const h=r.body;if(h.locked!==false)return [];const points=[[h.startX,h.startY],[h.endX,h.endY]];
  return points.flatMap((p,i)=>{if(p[0]!==b.endX||p[1]!==b.endY)return [];const q=points[1-i],dx=q[0]-p[0],dy=q[1]-p[1],length=Math.hypot(dx,dy);
   const ox=b.startX-b.endX,oy=b.startY-b.endY;
   if(length<2||Math.abs(dx*oy-dy*ox)>1e-7||dx*ox+dy*oy>=0)return [];
   // One mil on the native grid, wholly within the unchanged host capsule.
   const scale=1/Math.max(Math.abs(dx),Math.abs(dy)),end=[p[0]+dx*scale,p[1]+dy*scale].map(x=>Math.round(x*10000)/10000);
   if(Math.abs(dx*(end[1]-p[1])-dy*(end[0]-p[0]))>1e-7)return [];
   return [{id:row.id,hostId:r.id,body:{...b,startX:p[0],startY:p[1],endX:end[0],endY:end[1]}}];});});
  need(choices.length===1,'Residue requires one exact host for contained reactivation');changes.push(choices[0]);
 }
 return {schema:'pcb-loaded-source-reactivation/v1',changes,liveSourceRecords:loadedSourceRecords(text)};
}
export function loadedSourceRecoveryReceipts(entries,parentOperationId,missing,taskId){
 const prefixes=['purge-','roundtrip-','delete-loaded-','reactivate-loaded-','canonical-loaded-','save-canonical-'];
 need(typeof taskId==='string'&&taskId.length>0&&Array.isArray(entries)&&entries.length>0&&entries.length<=6,'Bounded task-bound loaded recovery history required');
 for(const [i,entry] of entries.entries()){const {before,receipt,dispatch}=entry,e=before.execution;
  need(e.taskId===taskId&&e.operationId===prefixes[i]+parentOperationId&&before.parentOperationId===parentOperationId
   &&e.requestHash===sha256(stableStringify(missing))&&dispatch.ok===true
   &&['taskId','operationId','requestHash','finishedPath'].every(k=>typeof e[k]==='string'&&e[k].length>0&&receipt[k]===e[k]
    &&(!Object.hasOwn(dispatch.value,k)||dispatch.value[k]===e[k]))
   &&stableStringify(receipt)===stableStringify({...e,...dispatch.value,finished:true})
   &&receipt.writeStarted===true,'Loaded recovery receipt binding differs');
  need(i===0&&receipt.ok===false&&receipt.error==='Residue source removal unconfirmed'
   ||i===3&&receipt.ok===false&&receipt.error==='Reactivation source unconfirmed'
   ||i===4&&receipt.ok===false&&receipt.phase==='reactivated'&&receipt.error==='Reactivated exact identity missing'
   ||receipt.ok===true&&receipt.saved===true&&receipt.phase==='saved','Loaded recovery is unfinished');
  if(i===3||i===4){const expected=loadedSourceReactivation(before.afterRaw,before.actual.board,missing);
   need(stableStringify(expected)===stableStringify(before.reactivation)
    &&(receipt.ok===false||stableStringify([...(receipt.reactivated??[])].sort())===stableStringify(missing.map(r=>r.id).sort())),'Reactivation evidence differs');}
 }
 return true;
}
export function loadedSourceResidueProjection(raw,actual,missing){
 need(Array.isArray(missing)&&missing.length>0&&missing.length<=8,'Exact bounded loaded residue required');
 const copy=structuredClone(raw),doc=main(copy);
 for(const row of missing){const got=doc.recs.find(r=>r.type==='LINE'&&r.id===row.id);
  need(got&&stableStringify(got.body)===stableStringify(row.body)&&!actual.lines.some(l=>l.id===row.id),'Loaded residue differs');}
 const ids=new Set(missing.map(r=>r.id));doc.recs=doc.recs.filter(r=>r.type!=='LINE'||!ids.has(r.id));copy.lines=copy.lines.filter(l=>!ids.has(l.id));
 const text=Buffer.from(actual.footprintBoundarySources.documentSourceBase64,'base64').toString('utf8'),live=nativeRecords(text);
 need(live.ok&&main(live)?.meta.uuid===doc.meta.uuid&&pcbBinding(main(live))===pcbBinding(doc),'Other loaded source differs');
 const board=structuredClone(actual),boundaries=nativeFootprintBoundaries(copy);need(boundaries.ok,'Residue footprint geometry unreadable');
 const vias=bindFootprintVias(copy,board,{requireCompleteInventory:true});board.vias=vias.vias;
 board.footprintBoundaries=boundaries;board.footprintVias={ok:true,count:vias.items.length};
 need(actual.readIntegrity?.lines?.failed===0&&actual.readIntegrity?.vias?.failed===0,'Incomplete residue API');
 board.readIntegrity={...board.readIntegrity,complete:true};delete board.footprintBoundarySources;
 need(nativeMatchesBoard(copy,board),'Loaded residue API differs from remaining native geometry');
 return {board,raw:copy};
}

/** A repair before-image only: omitted copper is never accepted as live copper. */
export function loadedSourceRepairProjection({baseline,raw,actual,lineIds}){
 need(baseline?.readIntegrity?.complete===true&&nativeMatchesBoard(raw,baseline),'Missing complete saved repair baseline');
 need(stableStringify(actual.nativeHoleRules)===stableStringify(baseline.nativeHoleRules),'Loaded native hole rules changed');
 const sources=actual.footprintBoundarySources;
 need(sources?.documentSourceBase64&&sources.documentFile&&actual.readIntegrity?.lines?.failed===0
  &&actual.readIntegrity?.vias?.failed===0,'Complete actual primitive inventories and source/export required');
 const text=Buffer.from(sources.documentSourceBase64,'base64').toString('utf8'),live=nativeRecords(text);
 need(live.ok&&live.docs.length===1&&main(live)?.meta.uuid===main(raw).meta.uuid,'Live repair source identity differs');
 const restoration=protectedLineRestoration(raw,live),missing=restoration.changes.map(c=>c.omitted);
 const selected=new Set(lineIds);
 need(restoration.changes.every(c=>selected.has(c.id)&&selected.has(c.omitted.id)),'Select every omitted edge and its exact collinear host');
 const projected=structuredClone(actual);
 for(const row of missing){
  need(!actual.lines.some(l=>l.id===row.id),'Omitted line remains in API');
  const line=baseline.lines.find(l=>l.id===row.id);need(line,'Missing saved API counterpart');projected.lines.push(structuredClone(line));
 }
 const projectedSource=text+'\n'+missing.map(r=>JSON.stringify({type:r.type,id:r.id})+'||'+JSON.stringify(r.body)+'|').join('\n');
 const parsed=nativeRecords(projectedSource);
 need(parsed.ok&&pcbBinding(main(parsed))===pcbBinding(main(raw)),'Unexpected live source geometry changed');
 const footprints=resolveSourceFootprintDocuments({...sources,documentSourceBase64:Buffer.from(projectedSource).toString('base64')},
  {pcbUuid:projected.project.pcbUuid,components:projected.components});
 need(footprints.ok,'Projected repair source/export mismatch: '+footprints.reason);
 projected.footprintBoundaries={...nativeFootprintBoundaries(footprints),reader:footprints.reader};
 need(projected.footprintBoundaries.ok,'Repair footprint geometry incomplete');
 const vias=bindFootprintVias(footprints,projected,{requireCompleteInventory:true});projected.vias=vias.vias;
 projected.footprintVias={ok:true,count:vias.items.length,reader:footprints.reader};
 projected.readIntegrity={...projected.readIntegrity,complete:true};delete projected.footprintBoundarySources;
 need(physicalHash(projected,{nativePrecision:true,canonicalAngles:true})===physicalHash(baseline,{nativePrecision:true,canonicalAngles:true})
  &&geometryHash(projected)===geometryHash(baseline)&&nativeMatchesBoard(raw,projected),'Unselected API geometry changed');
 const records=new Map();for(const line of text.split(/\r?\n/)){if(!line.trim())continue;const i=line.indexOf('||'),h=JSON.parse(line.slice(0,i)),p=line.slice(i+2).trim(),body=JSON.parse(p.endsWith('|')?p.slice(0,-1):p);
  if(h.type==='DOCHEAD')for(const k of ['client','version','updateTime'])delete body[k];
  if(body===null)records.delete(h.type+':'+h.id);else records.set(h.type+':'+h.id,body);}
 return {board:baseline,missingSourceLines:missing,liveSourceRecords:[...records].sort(([a],[b])=>a.localeCompare(b)),restoration,liveSourceShaScope:'Exact selected omitted subminimum lines only; repair before-image, never acceptance'};
}

/** Transfer edit ownership only for a loaded-source repair of an exactly proven native split. */
export function loadedPartitionOwnership({taskId,projection,raw,request,copperOwnership,operations,readEvidence}){
 const changes=projection.restoration.changes;
 const known=new Set(copperOwnership.map(o=>o.type+':'+o.id+':'+stableStringify(o.body)));
 const current=id=>main(raw).recs.find(r=>r.type==='LINE'&&r.id===id);
 const owns=o=>known.has(o.type+':'+o.id+':'+stableStringify(o.body));
 const split=changes.filter(c=>!owns(current(c.id))||!owns(current(c.omitted.id)));
 if(!split.length)return {objects:[],partitions:[]};
 need(request.vias===undefined&&ids(request.lineIds,changes.flatMap(c=>[c.id,c.omitted.id]))
  &&request.segments.length===changes.length&&changes.every(c=>request.segments.filter(s=>
   same(s,segment(c.after))||same(s,segment(c.before))).length===1),
 'Loaded partition repair must keep the exact loaded host or restore its original extent');
 const objects=[],partitions=[];
 for(const c of split){
  const pair=[current(c.id),current(c.omitted.id)];
  need(same(pair.map(o=>o.body),[c.before,c.omitted.body]),'Loaded partition source identities changed');
  const creator=id=>operations.findLast(o=>o.kind==='commit'&&o.diff?.createdLineIds?.includes(id));
  const commit=creator(c.id);
  need(commit&&commit===creator(c.omitted.id)&&commit.action==='connect_path'&&commit.diff.mergedExistingCopper===true,
   'Loaded partition lacks a shared native creation commit');
  const index=operations.indexOf(commit),priorRows=operations.slice(0,index);
  const prepare=priorRows.findLast(o=>o.kind==='prepare'&&o.operationId===commit.operationId&&o.requestHash===commit.requestHash);
  const dispatch=prepare&&priorRows.find(o=>o.kind==='dispatch'&&o.operationId===prepare.operationId&&o.dispatchId===prepare.dispatchId);
  const before=prepare&&readEvidence(prepare.beforeEvidence),result=readEvidence(commit.evidence);
  const receipt=prepare?.executionFinished&&readEvidence(prepare.executionFinished);
  need(before?.board&&physicalHash(before.board)===prepare.beforePhysicalHash&&geometryHash(before.board)===prepare.beforeGeometryHash
   &&commit.observedRevision===prepare.observedRevision&&commit.committedRevision===commit.observedRevision+1
   &&dispatch&&result?.verify?.ok===true&&result.act?.ok===true&&same(result.verify.diff,commit.diff)
   &&[before.request,result.request].every(r=>r?.taskId===taskId&&r.operationId===commit.operationId
    &&r.action===commit.action&&r.observedRevision===commit.observedRevision&&actionRequestHash(r)===commit.requestHash)
   &&receipt?.ok===true&&receipt.finished===true&&receipt.rolledBack===false&&receipt.taskId===taskId
   &&receipt.operationId===commit.operationId&&receipt.requestHash===commit.requestHash&&receipt.dispatchId===prepare.dispatchId
   &&receipt.finishedPath?.split(/[\\/]/).at(-1)===prepare.executionFinished&&same(receipt.created,result.act.created),
  'Loaded partition creation transaction or receipt differs');
  let after=physicalHash(projection.board)===commit.afterPhysicalHash?projection.board:null;
  if(!after)for(const row of operations.slice(index+1).filter(o=>o.kind==='prepare'&&o.observedRevision===commit.committedRevision&&o.beforeEvidence)){
   const image=readEvidence(row.beforeEvidence);
   if(image?.board&&row.beforePhysicalHash===commit.afterPhysicalHash&&physicalHash(image.board)===commit.afterPhysicalHash){after=image.board;break;}
  }
  const delta=after&&verifyCopperDelta(before.board,after,result.request);
  need(delta?.ok&&delta.mergedExistingCopper&&ids(delta.createdLineIds,commit.diff.createdLineIds)
   &&ids(delta.createdViaIds,commit.diff.createdViaIds)&&pair.every(o=>{
    const prior=after.lines.find(l=>l.id===o.id),now=projection.board.lines.find(l=>l.id===o.id);
    return prior&&now&&same(prior,now)&&!before.board.lines.some(l=>l.id===o.id);
   }),'Loaded partition is not the committed native delta');
  const restored=segment(c.after),ancestry=copperOwnership.filter(o=>o.type==='LINE'&&o.body.locked===false&&same(o.body,c.after)
   &&!after.lines.some(l=>l.id===o.id)&&before.board.lines.some(l=>l.id===o.id&&linePartitionMatches([l],[restored])));
  need(ancestry.length===1&&linePartitionMatches([restored],pair.map(o=>segment(o.body))),
   'Loaded partition does not reconstruct one previously owned line');
  objects.push(...pair);partitions.push({operationId:commit.operationId,requestHash:commit.requestHash,ancestorId:ancestry[0].id,hostId:c.id,omittedId:c.omitted.id});
 }
 return {objects,partitions};
}

/** Bind a cold omission to the last committed, saved board before reopening repair. */
export function loadedRoutingReworkBaseline({state,request,baseline,raw,actual,commit,checkpoint,currentFiles}){
 const w=state.workflow,r=w?.currentReview,a=w?.routingApproval;
 const pending=w?.stage==='AWAITING_LAYOUT_REVIEW'&&a===null&&r?.routingElectrical;
 const physicalRevision=pending?state.revision-1:state.revision;
 need(state.adoptedRouting&&(pending||w?.stage==='ROUTING'&&a?.approved===true&&r?.reviewId===a.reviewId)
  &&state.status!=='RECOVERY_REQUIRED'&&state.lastSavedRevision===state.revision,'Saved approved routing or pending electrical review baseline required');
 need(request?.schema==='pcb-reopen-loaded-routing/v1'&&request.observedRevision===state.revision
  &&request.expectedGeometryHash===state.geometryHash&&request.expectedConstraintsSha256===state.bindings.constraintsSha256
  &&request.approvedBy==='agent-under-user-delegation'&&typeof request.source==='string'&&request.source.length>=20
  &&typeof request.reason==='string'&&request.reason.length>=20,'Exact delegated loaded routing reopening request required');
 // Pending electrical reviews advance only the input revision; use the immediately preceding physical commit.
 const recordedRevision=pending?baseline.request?.observedRevision:baseline.state?.revision;
 need(recordedRevision===physicalRevision&&(!pending||baseline.routingInput?.revision===state.revision
  &&baseline.nativeWriteDispatched===false&&baseline.routingInput.nativeWriteDispatched===false
  &&baseline.beforeHash===state.adoptedInputRevision?.beforeHash&&baseline.afterHash===state.bindings.constraintsSha256
  &&request.baselineEvidence?.path===r.routingElectrical.evidence&&request.baselineEvidence.sha256===r.routingElectrical.sha256)
  &&geometryHash(baseline.board)===state.geometryHash
  &&commit?.kind==='commit'&&commit.committedRevision===physicalRevision&&commit.operationId===state.lastOperationId
  &&commit.afterPhysicalHash===physicalHash(baseline.board),'Saved baseline lacks the current committed physical proof');
 need(checkpoint?.revision===physicalRevision&&checkpoint.geometryHash===state.geometryHash
  &&Array.isArray(checkpoint.projectFiles)&&checkpoint.projectFiles.length>0&&Array.isArray(currentFiles)
  &&new Set(currentFiles.map(f=>f.path)).size===currentFiles.length
  &&checkpoint.projectFiles.every(f=>currentFiles.some(c=>c.path===f.path&&c.sha256===f.sha256))
  &&new Set(checkpoint.projectFiles.map(f=>f.path)).size===checkpoint.projectFiles.length,
  'Saved checkpoint or protected project files changed');
 const projection=loadedSourceRepairProjection({baseline:baseline.board,raw,actual,lineIds:request.lineIds});
 need(projection.missingSourceLines.length>0,'Actual omitted source lines required');
 if(pending)need(stableStringify([...request.lineIds].sort())===stableStringify(projection.restoration.changes
  .flatMap(c=>[c.id,c.omitted.id]).sort()),'Electrical repair must select only the omitted lines and their hosts');
 return projection;
}
