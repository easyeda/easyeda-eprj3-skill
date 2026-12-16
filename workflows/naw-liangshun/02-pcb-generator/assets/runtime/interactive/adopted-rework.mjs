/** Exact, journaled repair of an adopted board before normal routing review. */
import fs from 'node:fs';
import path from 'node:path';
import {ProtocolError,sha256,stableStringify} from './protocol.mjs';
import {geometryHash,physicalHash,requireState,writeState,taskDirs,writeJson,appendOperation,assertNoPendingWrites,readOperations,unresolvedWrites} from './task.mjs';
import {nativePcbGeometry} from '../scripts/pcb-native-geometry.mjs';
import {nativeMatchesBoard} from './finishing.mjs';
import {sourceDigest} from './source-digest.mjs';
import {buildRules,checkSegment,checkVia,endpointAnchored,postViaNeckBudgetChecks} from './guard.mjs';
import {bindFanoutRules,withLayoutKeyCache,fanoutProgress} from './fanout.mjs';
import {netConnectivity,pointSegmentDistance} from './geometry.mjs';
import {coveredLine,requestedViaMatches,linePartitionMatches} from './copper-proof.mjs';
import {readBoard} from './observe.mjs';
import {withWriterLease,openWriterSession,requireWriterSession,readSession,closeWriterSession} from './session.mjs';
import {completeColdAudit,confirmedSessionClose} from './cold-audit.mjs';
import {invokeFileArgs,invokeFile} from '../workflow/lib/lceda.mjs';
import {stageNativeDispatchArgs,preflightNativeDispatch,releaseNativeDispatchArgs,finishNativeDispatchArgs} from './native-dispatch-args.mjs';
import {writeNativeDispatchScript} from './native-dispatch-hash.mjs';
import {assertGeometryBudget} from './budget.mjs';
import {resolveProjectSource} from '../../../scripts/from-project.mjs';
import {isolateProjectDocuments} from '../scripts/p2-lib.mjs';
import {projectFiles,preserveProjectVersion} from './versions.mjs';
import {layoutCircuitForState} from './layout.mjs';
import {buildRequiredPcbPolicy} from '../scripts/pcb-required-quality.mjs';
import {verifyReworkTopology} from './attached-placement.mjs';
import {adoptedElectricalRevision} from './adopted-electrical.mjs';
import {loadedSourceRepairProjection,loadedPartitionOwnership,loadedSourceResidueProjection,loadedSourceReactivation,loadedSourceRecoveryReceipts,loadedRoutingReworkBaseline} from './loaded-source-repair.mjs';
import {routingPermission} from './stages.mjs';
import {bindRequiredRoutingRules} from './required-routing.mjs';

const need=(ok,message,code='CONSTRAINT_VIOLATION')=>{if(!ok)throw new ProtocolError(code,message);};
const hash=file=>sha256(fs.readFileSync(file));
const same=(a,b)=>stableStringify(a)===stableStringify(b);
const read=file=>JSON.parse(fs.readFileSync(file,'utf8'));
function measuredCopperLayers(board,raw){
 const layers=board.copperLayers===2?[1,2]:board.copperLayers===4?[1,2,15,16]:null;
 need(layers&&same([...raw.copperLayers].sort((a,b)=>a-b),layers),'Measured copper layer inventory differs');
 return layers;
}

export function adoptedPositionSourceRevision(constraints,refs){
 const next=structuredClone(constraints),pcb=next.pcb||next;
 need(refs.length>0&&new Set(refs).size===refs.length,'Unique current component identities required');
 need(pcb.positionSources&&same(Object.keys(pcb.positionSources).sort(),[...refs].sort())
  &&Object.values(pcb.positionSources).every(v=>v==='adopted_layout'),'Expected the complete legacy adopted position-source inventory');
 for(const ref of refs)pcb.positionSources[ref]='user_preferred';
 return next;
}
export function adoptedSignalNeckRevision(constraints,source,request){
 const next=structuredClone(constraints),pcb=next.pcb||next,list=request.signalNeckExceptions;
 need(Array.isArray(list)&&list.length>0&&list.length<=16,'Bounded source-bound signal neck declarations required');
 need(Array.isArray(request.electricalEvidence)&&request.electricalEvidence.length===list.length,'Each signal neck requires electrical evidence');
 const seen=new Set();
 for(const item of list){const e=request.electricalEvidence.find(e=>e.net===item.net);
  need(!seen.has(item.net)&&e&&typeof e.basis==='string'&&e.basis.length>=40&&Array.isArray(e.pins)
   &&same([...e.pins].sort(),[...source.nets.find(n=>n.name===item.net)?.pins??[]].sort())
   &&Number.isFinite(e.maxCurrentA)&&e.maxCurrentA>0&&typeof e.currentCapacity==='string'&&e.currentCapacity==='NOT_VERIFIED',
   'Signal neck must preserve source pins and record bounded electrical assumptions');seen.add(item.net);
  const old=pcb.signalNeckExceptions?.find(n=>n.net===item.net);
  need(Array.isArray(item.exceptions)&&item.exceptions.length>0&&item.exceptions.every(n=>!old?.exceptions.some(p=>p.pad===n.pad&&p.layer===n.layer)),
   'Cannot overwrite an existing signal neck');
  if(old)old.exceptions.push(...structuredClone(item.exceptions));
  else (pcb.signalNeckExceptions??=[]).push(structuredClone(item));
 }
 const policy=buildRequiredPcbPolicy({...source,pcb});need(policy.ok,'Invalid electrical input: '+policy.errors.join('; '));
 return next;
}
export function adoptedRotationRevision(constraints,board,items){
 const next=structuredClone(constraints),pcb=next.pcb||next,seen=new Set();
 need(Array.isArray(items)&&items.length>0&&items.length<=32,'Bounded exact rotation reconciliations required');
 for(const item of items){
  const c=board.components.find(c=>c.ref===item.ref),prior=pcb.rotations?.[item.ref];
  need(Object.keys(item).sort().join(',')==='afterDeg,beforeDeg,reason,ref'&&!seen.has(item.ref)
   &&c&&!c.locked&&!(pcb.lockedRefs??[]).includes(item.ref)&&pcb.positionSources?.[item.ref]==='user_preferred'
   &&[prior,item.beforeDeg,item.afterDeg,c.rotationDeg].every(Number.isFinite)&&prior===item.beforeDeg
   &&Math.abs((((c.rotationDeg-item.afterDeg)%360)+540)%360-180)<.000001
   &&typeof item.reason==='string'&&item.reason.length>=40,'Rotation revision must bind an unlocked adopted pose and its exact old declaration');
  seen.add(item.ref);pcb.rotations[item.ref]=item.afterDeg;
 }
 return next;
}

export async function reviseAdoptedPositionSources({taskId,paths,constraints,request}){return withWriterLease(taskId,async()=>{
 const state=requireState(taskId),session=readSession(taskId);assertNoPendingWrites(taskId);
 need(state.workflow?.stage==='ADOPTED_REWORK'&&!state.workflow.currentReview&&!state.workflow.routingApproval
  &&state.status==='PARTIAL_SAVED'&&state.lastSavedRevision===state.revision,'Saved unapproved adopted rework required');
 need(session?.closedOk===true&&!!session.closedAt,'Confirmed closed writer required');
 const neck=request?.schema==='pcb-adopted-signal-neck-revision/v1';
 const rotations=request?.schema==='pcb-adopted-rotation-revision/v1';
 const electrical=request?.schema==='pcb-adopted-electrical-revision/v1';
 need((neck||rotations||electrical||request?.schema==='pcb-adopted-input-revision/v1')&&request.observedRevision===state.revision
  &&request.expectedGeometryHash===state.geometryHash&&request.expectedConstraintsSha256===state.bindings.constraintsSha256
  &&request.approvedBy==='agent-under-user-delegation'&&typeof request.source==='string'&&request.source.length>=20
  &&Object.keys(request).every(k=>['schema','observedRevision','expectedGeometryHash','expectedConstraintsSha256','approvedBy','source',
   ...(neck?['signalNeckExceptions','electricalEvidence']:[]),...(rotations?['rotations']:[]),
   ...(electrical?['netRoles','powerNets','powerNeckAdditions','groundNeckExceptions','netWidths','electricalEvidence']:[])].includes(k)),
 'Exact current delegated input revision required');
 need(hash(paths.constraints)===state.bindings.constraintsSha256&&hash(paths.netlist)===state.bindings.netlistSha256
  &&sourceDigest(paths.source)===state.bindings.sourceHash,'Adopted input bindings changed');
 const binding=state.adoptedRouting;need(binding&&hash(binding.path)===binding.sha256,'Adoption binding changed');
 const adoption=read(binding.path),raw=nativePcbGeometry(adoption.nativeFile);
 const ops=readOperations(taskId),last=ops.filter(r=>r.kind==='commit'&&r.committedRevision<=state.revision).at(-1);
 need(last?.evidence,'Missing current saved board evidence');
 const inputRevisions=ops.filter(r=>r.committedRevision>last.committedRevision&&r.committedRevision<=state.revision);
 need(inputRevisions.length===state.revision-last.committedRevision&&inputRevisions.every((r,i)=>
  r.kind==='adopted-input-revision'&&r.nativeWriteDispatched===false&&r.observedRevision===last.committedRevision+i
  &&r.committedRevision===r.observedRevision+1),'Saved board evidence is separated by a non-input transaction');
 const saved=read(path.join(taskDirs(taskId).evidenceDir,last.evidence)),board=saved.board??saved.cold?.board;
 need(board?.readIntegrity?.complete===true&&geometryHash(board)===state.geometryHash&&nativeMatchesBoard(raw,board),
  'Current saved native geometry differs');
 const refs=raw.docs.find(d=>d.docType==='PCB').recs.filter(r=>r.type==='COMPONENT').map(r=>r.body.attrs?.Designator);
 need(neck||rotations||electrical||refs.every(ref=>state.coordSources[ref]==='adopted_reviewed_layout'),'Adopted coordinate provenance changed');
 const source=read(adoption.bindings.sourceContract.path);
 need(hash(adoption.bindings.sourceContract.path)===adoption.bindings.sourceContract.sha256,'Source contract changed');
 const beforeText=fs.readFileSync(paths.constraints,'utf8'),next=electrical?adoptedElectricalRevision(constraints,source,board,request)
  :neck?adoptedSignalNeckRevision(constraints,source,request)
  :rotations?adoptedRotationRevision(constraints,board,request.rotations):adoptedPositionSourceRevision(constraints,refs),afterText=JSON.stringify(next,null,2);
 const beforeFiles=projectFiles(state.bindings.targetDir),beforeHash=hash(paths.constraints),afterHash=sha256(afterText);
 const evidence='adopted-input-revision-'+Date.now()+'.json',at=new Date().toISOString();
 writeJson(path.join(taskDirs(taskId).evidenceDir,evidence),{schema:'pcb-adopted-input-revision-evidence/v1',at,taskId,request,beforeText,afterText,beforeHash,afterHash,
  projectFiles:beforeFiles,nativeSha256:hash(adoption.nativeFile),budgetUnchanged:true,nativeWriteDispatched:false});
 need(same(beforeFiles,projectFiles(state.bindings.targetDir)),'Native project changed during input revision');
 let sealed=false;
 try{
  writeJson(paths.constraints,next);need(hash(paths.constraints)===afterHash,'Input serialization differs');
  writeState(taskId,{...state,revision:state.revision+1,lastSavedRevision:state.revision+1,
   bindings:{...state.bindings,constraintsSha256:afterHash},adoptedInputRevision:{at,evidence,beforeHash,afterHash}});sealed=true;
  appendOperation(taskId,{kind:'adopted-input-revision',at,observedRevision:state.revision,committedRevision:state.revision+1,evidence,beforeHash,afterHash,nativeWriteDispatched:false});
 }catch(error){if(!sealed)fs.writeFileSync(paths.constraints,beforeText);throw error;}
 return {ok:true,status:'ADOPTED_REWORK',revision:state.revision+1,evidence,nativeWriteDispatched:false,budgetUnchanged:true};
});}

export function adoptedSavedIndexMatches(expected,actual,pcbUuid,pcbMeta){
 const prior=expected?.profile?.pcbs?.[pcbUuid],next=actual?.profile?.pcbs?.[pcbUuid];
 if(!prior||!next||String(next.version)!==String(pcbMeta.version)||next.updateTime!==pcbMeta.updateTime)return false;
 const normalized=structuredClone(actual);
 for(const key of ['version','updateTime']){
  if(Object.hasOwn(prior,key))normalized.profile.pcbs[pcbUuid][key]=prior[key];
  else delete normalized.profile.pcbs[pcbUuid][key];
 }
 return same(expected,normalized);
}

function adoptedFilesUnchanged({prior,projectPath,nativeFile,expectedIndex,raw}){
 const current=projectFiles(path.dirname(projectPath));
 if(current.length!==prior.length||!current.every(p=>prior.some(q=>path.resolve(p.path)===path.resolve(q.path))))return false;
 const meta=raw.docs.find(d=>d.docType==='PCB')?.meta;
 return prior.every(p=>path.resolve(p.path)===path.resolve(nativeFile)||
  (path.resolve(p.path)===path.resolve(projectPath)
   ? adoptedSavedIndexMatches(expectedIndex,read(projectPath),meta.uuid,meta)
   : hash(p.path)===p.sha256));
}

export function adoptedProtectedHash(raw,net,{includeVias=false,copperLayerIds=[1,2],viaIds=null}={}){
 const nets=new Set(Array.isArray(net)?net:[net]);
 const selectedViaIds=viaIds===null?null:new Set(viaIds);
 // Native save stamps all document heads and updates the working PCB version.
 return sha256(stableStringify(raw.docs.map(d=>({docType:d.docType,meta:Object.fromEntries(Object.entries(d.meta)
  .filter(([k])=>k!=='client'&&k!=='updateTime'&&!(d.docType==='PCB'&&k==='version'))),records:d.recs
  .filter(r=>{
   if(d.docType!=='PCB'||!nets.has(r.body.netName))return true;
   const line=['LINE','ARC'].includes(r.type)&&copperLayerIds.includes(r.body.layerId);
   const via=includeVias&&r.type==='VIA'&&(selectedViaIds?selectedViaIds.has(r.id):nets.has(r.body.netName));
   return !line&&!via;
  })
  .map(r=>({id:r.id,type:r.type,body:r.body})).sort((a,b)=>stableStringify(a).localeCompare(stableStringify(b)))}))));
}

export function planAdoptedNetReplacement({board,raw,adoption,circuit,net,segments,vias,lineIds,enforceRequiredRouting=false,copperOwnership=adoption?.copperOwnership?.objects}){
 need(adoption?.schema==='pcb-routed-source-adoption/v1'&&adoption.stage==='ADOPTED_REWORK','Missing adopted source inventory');
 need(nativeMatchesBoard(raw,board,{inventoryArcsOnly:!!raw.unsupportedCopper.length}),'Current native board differs from readback');
 if(lineIds!==undefined){const plan=planAdoptedCopperSubset({board,raw,adoption,circuit,net,segments,vias,lineIds,copperOwnership,enforceRequiredRouting});return enforceRequiredRouting?{...plan,requiredRouting:true}:plan;}
 need(typeof net==='string'&&net&&!new Set(circuit.pcb.groundNets||[]).has(net),'Replacement requires an explicit non-ground net');
 const layers=measuredCopperLayers(board,raw);
 const inner=segments?.some(s=>[15,16].includes(s.layerId))||raw.docs.find(d=>d.docType==='PCB').recs
  .some(r=>r.body.netName===net&&['LINE','ARC'].includes(r.type)&&[15,16].includes(r.body.layerId));
 const layerBinding=inner?{copperLayerIds:layers}:{};
 const includeVias=vias!==undefined;
 need(!board.pours?.length&&!board.solidFills?.length&&(includeVias||!board.vias.some(v=>v.net===net)),'Replacement supports no net vias or pours unless explicit complete-net via scope is supplied');
 const objects=raw.docs.find(d=>d.docType==='PCB').recs.filter(r=>r.body.netName===net
  &&(['LINE','ARC'].includes(r.type)&&layers.includes(r.body.layerId)||includeVias&&r.type==='VIA'));
 need(objects.length>0&&objects.filter(o=>o.type!=='VIA').length<=64&&objects.filter(o=>o.type==='VIA').length<=8
  &&objects.every(r=>r.body.locked===false),'Replacement needs bounded unlocked copper');
 need(!includeVias||objects.filter(o=>o.type==='VIA').every(o=>board.vias.some(v=>v.id===o.id&&!v.footprintVia)),'Footprint vias cannot be replaced');
 need(objects.every(r=>copperOwnership?.some(a=>a.id===r.id&&a.type===r.type&&same(a.body,r.body))),'Replacement copper lacks unchanged adopted ownership');
 need(raw.unsupportedCopper.every(r=>objects.some(x=>x.id===r.id&&x.type===r.type)),'Other unsupported copper must be resolved separately');
 need(Array.isArray(segments)&&segments.length>0&&segments.length<=128,'Replacement needs bounded segments');
 for(const s of segments)need(Object.keys(s).sort().join(',')==='layerId,net,widthMil,x1,x2,y1,y2'&&s.net===net
  &&[s.x1,s.y1,s.x2,s.y2,s.widthMil].every(Number.isFinite)&&layers.includes(s.layerId),'Invalid segment fields');
 const initialRules=bindFanoutRules(board,buildRules(circuit),raw,circuit),rules=enforceRequiredRouting?bindRequiredRoutingRules(board,initialRules,circuit):initialRules,base={...board,lines:board.lines.filter(l=>l.net!==net),
  ...(includeVias?{vias:board.vias.filter(v=>v.net!==net)}:{})};
 if(includeVias){
  need(Array.isArray(vias)&&vias.length<=8,'Replacement needs a bounded explicit via list');
  for(const v of vias)need(Object.keys(v).sort().join(',')==='diameterMil,holeMil,net,x,y'&&v.net===net
   &&[v.x,v.y,v.diameterMil,v.holeMil].every(Number.isFinite)&&v.holeMil>0&&v.diameterMil>v.holeMil,'Invalid replacement via fields');
  const finalBoard={...base,lines:[...base.lines,...segments],vias:[...base.vias,...vias]};
  const exits=fanoutProgress(finalBoard,rules,net);need(exits.ok&&!exits.missing.length,'Complete replacement must preserve required fanout');
  let virtual={...base,lines:[...base.lines],vias:[...base.vias]};
  const viaChecks=vias.map((v,i)=>{const result=checkVia(virtual,v,rules,{fanoutBoard:finalBoard});
   need(result.ok,'Replacement via failed shared checks: '+stableStringify(result.checks.filter(c=>c.status==='FAIL')));
   virtual.vias.push({...v,id:'virtual-via-'+i});return result;});
  const checks=withLayoutKeyCache(()=>segments.map((s,i)=>{const result=checkSegment(virtual,s,rules,{anchor:'none',fanoutBoard:finalBoard});
   need(result.ok,'Replacement failed shared checks: '+stableStringify(result.checks.filter(c=>c.status==='FAIL')));
   virtual.lines.push({...s,id:'virtual-'+i});return result;}));
  const topology=netConnectivity(virtual,net);
  need(topology.connected&&topology.padCount>=2&&topology.groups.every(g=>g.pads.length>0)
   &&topology.groups.reduce((n,g)=>n+g.segments.length,0)===segments.length
   &&topology.groups.reduce((n,g)=>n+g.vias.length,0)===vias.length,'Complete replacement must connect every pad and copper object');
  return {schema:'pcb-adopted-net-replacement/v2',...layerBinding,...(enforceRequiredRouting?{requiredRouting:true}:{}),net,pcbUuid:board.project.pcbUuid,objects,segments,vias,checks,viaChecks,
   beforeGeometryHash:geometryHash(board),beforePhysicalHash:physicalHash(board,{nativePrecision:true}),
   protectedSourceHash:adoptedProtectedHash(raw,net,{includeVias:true,...layerBinding}),topology};
 }
 let virtual={...base,lines:[...base.lines]};const checks=withLayoutKeyCache(()=>segments.map((s,i)=>{
  const result=checkSegment(virtual,s,rules,{anchor:i===0?'start':i===segments.length-1?'end':'none'});
  if(i)need(Math.hypot(segments[i-1].x2-s.x1,segments[i-1].y2-s.y1)<=.0002&&segments[i-1].layerId===s.layerId,'Replacement path is discontinuous');
  need(result.ok,'Replacement failed shared checks: '+stableStringify(result.checks.filter(c=>c.status==='FAIL')));
  virtual.lines.push({...s,id:'virtual-'+i});return result;
 }));
 const topology=netConnectivity(virtual,net);need(topology.connected&&topology.padCount>=2,'Replacement must connect the complete net');
 return {schema:'pcb-adopted-net-replacement/v1',...layerBinding,...(enforceRequiredRouting?{requiredRouting:true}:{}),net,pcbUuid:board.project.pcbUuid,objects,segments,checks,
  beforeGeometryHash:geometryHash(board),beforePhysicalHash:physicalHash(board,{nativePrecision:true}),
  protectedSourceHash:adoptedProtectedHash(raw,net,layerBinding),topology};
}

export function planAdoptedNetReplacementGroup({board,raw,adoption,circuit,net,nets,segments,vias,viaIds,enforceRequiredRouting=false,
 copperOwnership=adoption?.copperOwnership?.objects}){
 need(adoption?.schema==='pcb-routed-source-adoption/v1'&&adoption.stage==='ADOPTED_REWORK','Missing adopted source inventory');
 need(nativeMatchesBoard(raw,board,{inventoryArcsOnly:!!raw.unsupportedCopper.length}),'Current native board differs from readback');
 need(Array.isArray(nets)&&nets.length>=2&&nets.length<=8&&nets.every(n=>typeof n==='string'&&n)
  &&new Set(nets).size===nets.length&&net===nets[0],'Joint replacement requires 2..8 unique ordered signal nets');
 const grounds=new Set(circuit.pcb.groundNets||[]);need(nets.every(n=>!grounds.has(n)),'Ground networks cannot enter joint signal replacement');
 need(!board.pours?.length&&!board.solidFills?.length,'Joint replacement does not own pours or solid fills');
 const layers=measuredCopperLayers(board,raw),selected=new Set(nets),pcb=raw.docs.find(d=>d.docType==='PCB');
 need(Array.isArray(segments)&&segments.length>0&&segments.length<=128&&Array.isArray(vias)&&vias.length<=16
  &&Array.isArray(viaIds)&&viaIds.length<=16&&new Set(viaIds).size===viaIds.length,
  'Joint replacement exceeds its global line or via limit');
 for(const s of segments)need(Object.keys(s).sort().join(',')==='layerId,net,widthMil,x1,x2,y1,y2'&&selected.has(s.net)
  &&[s.x1,s.y1,s.x2,s.y2,s.widthMil].every(Number.isFinite)&&layers.includes(s.layerId),
  'Invalid joint replacement segment');
 for(const v of vias)need(Object.keys(v).sort().join(',')==='diameterMil,holeMil,net,x,y'&&selected.has(v.net)
  &&[v.x,v.y,v.diameterMil,v.holeMil].every(Number.isFinite)&&v.holeMil>0&&v.diameterMil>v.holeMil,
  'Invalid joint replacement via');
 const selectedViaIds=new Set(viaIds);
 need(viaIds.every(id=>board.vias.some(v=>v.id===id&&selected.has(v.net)&&!v.footprintVia)),
  'Joint via selection must name movable vias on selected nets');
 const objects=pcb.recs.filter(r=>selected.has(r.body.netName)
  &&(['LINE','ARC'].includes(r.type)&&layers.includes(r.body.layerId)||r.type==='VIA'&&selectedViaIds.has(r.id)));
 const oldLines=objects.filter(o=>o.type!=='VIA'),oldVias=objects.filter(o=>o.type==='VIA');
 need(oldLines.length>0&&oldLines.length<=128&&oldVias.length<=16&&objects.every(o=>o.body.locked===false),
  'Joint replacement needs bounded unlocked existing copper');
 need(oldVias.length===vias.length&&oldVias.every(o=>board.vias.some(v=>v.id===o.id&&!v.footprintVia)),
  'Selected joint vias must exactly match explicit replacements and cannot be footprint vias');
 need(objects.every(o=>copperOwnership?.some(a=>a.id===o.id&&a.type===o.type&&same(a.body,o.body))),
  'Joint replacement copper lacks unchanged adopted ownership');
 need(raw.unsupportedCopper.every(r=>objects.some(o=>o.id===r.id&&o.type===r.type)),
  'Other unsupported copper must be resolved separately');
 const beforeLinesByNet=Object.fromEntries(nets.map(n=>[n,board.lines.filter(l=>l.net===n)]));
 const beforeViasByNet=Object.fromEntries(nets.map(n=>[n,board.vias.filter(v=>v.net===n)]));
 for(const n of nets){
  const connected=netConnectivity(board,n);
  need(beforeLinesByNet[n].length>0&&connected.connected&&connected.padCount>=2,'Every joint net must be currently connected: '+n);
  need(oldLines.filter(o=>o.body.netName===n).length<=64&&oldVias.filter(o=>o.body.netName===n).length<=8,
   'Per-net joint copper limit exceeded: '+n);
  need(segments.some(s=>s.net===n),'Joint replacement is missing the complete route for '+n);
 }
 const inner=segments.some(s=>[15,16].includes(s.layerId))||oldLines.some(o=>[15,16].includes(o.body.layerId));
 const layerBinding=inner?{copperLayerIds:layers}:{};
 const base={...board,
  lines:board.lines.filter(l=>!selected.has(l.net)),
  vias:board.vias.filter(v=>!selectedViaIds.has(v.id)),
  unsupportedCopper:(board.unsupportedCopper||[]).filter(o=>!selected.has(o.netName))};
 const final={...base,lines:[...base.lines,...segments],vias:[...base.vias,...vias]};
 const initialRules=bindFanoutRules(board,buildRules(circuit),raw,circuit);
 const rules=enforceRequiredRouting?bindRequiredRoutingRules(board,initialRules,circuit):initialRules;
 const checksByNet={},viaChecksByNet={},topologyByNet={};
 for(const n of nets){
  const netSegments=segments.filter(s=>s.net===n),netVias=vias.filter(v=>v.net===n);
  if(enforceRequiredRouting){const exits=fanoutProgress(final,rules,n);need(exits.ok&&!exits.missing.length,'Joint route loses required fanout for '+n);}
  let virtual={...base,lines:[...base.lines,...segments.filter(s=>s.net!==n)],vias:[...base.vias,...vias.filter(v=>v.net!==n)]};
  viaChecksByNet[n]=netVias.map((v,i)=>{const result=checkVia(virtual,v,rules,{fanoutBoard:final});
   need(result.ok,'Joint via failed shared checks for '+n+': '+stableStringify(result.checks.filter(c=>c.status==='FAIL')));
   virtual.vias.push({...v,id:'joint-via-'+nets.indexOf(n)+'-'+i});return result;});
  checksByNet[n]=withLayoutKeyCache(()=>netSegments.map((s,i)=>{const result=checkSegment(virtual,s,rules,{anchor:'none',fanoutBoard:final});
   need(result.ok,'Joint segment failed shared checks for '+n+': '+stableStringify(result.checks.filter(c=>c.status==='FAIL')));
   virtual.lines.push({...s,id:'joint-line-'+nets.indexOf(n)+'-'+i});return result;}));
  topologyByNet[n]=netConnectivity(final,n);
  need(topologyByNet[n].connected&&topologyByNet[n].padCount>=2&&topologyByNet[n].groups.every(g=>g.pads.length>0)
   &&topologyByNet[n].groups.reduce((sum,g)=>sum+g.segments.length,0)===netSegments.length
   &&topologyByNet[n].groups.reduce((sum,g)=>sum+g.vias.length,0)
    ===beforeViasByNet[n].filter(v=>!selectedViaIds.has(v.id)).length+netVias.length,
   'Joint replacement must connect every pad and copper object for '+n);
 }
 return {schema:'pcb-adopted-net-replacement/v5',...layerBinding,...(enforceRequiredRouting?{requiredRouting:true}:{}),
  net,nets:[...nets],pcbUuid:board.project.pcbUuid,objects,segments,vias,checksByNet,viaChecksByNet,topologyByNet,
  beforeGeometryHash:geometryHash(board),beforePhysicalHash:physicalHash(board,{nativePrecision:true}),
  viaIds:[...viaIds],protectedSourceHash:adoptedProtectedHash(raw,nets,{includeVias:true,copperLayerIds:layers,viaIds})};
}

function planAdoptedReplacementRequest(args){
 return Array.isArray(args.nets)?planAdoptedNetReplacementGroup(args):planAdoptedNetReplacement(args);
}
export function adoptedSubsetProtectedHash(raw,lineIds,viaIds=[]){
 const ids=new Set(lineIds),holes=new Set(viaIds),copy={...raw,docs:raw.docs.map(d=>d.docType!=='PCB'?d:{...d,recs:d.recs.filter(r=>!(r.type==='LINE'&&ids.has(r.id)||r.type==='VIA'&&holes.has(r.id)))})};
 return adoptedProtectedHash(copy,{});
}
function adoptedSubsetHashWithoutActiveLayer(raw,lineIds,viaIds=[]){
 const withoutActive={...raw,docs:raw.docs.map(d=>d.docType!=='PCB'?d:{...d,recs:d.recs.filter(r=>r.type!=='ACTIVE_LAYER')})};
 return adoptedSubsetProtectedHash(withoutActive,lineIds,viaIds);
}
function activeLayerViewOnly(raw){
 const records=raw.docs.find(d=>d.docType==='PCB')?.recs.filter(r=>r.type==='ACTIVE_LAYER');
 return records?.length===1&&records[0].id==='ACTIVE_LAYER'&&Object.keys(records[0].body).join(',')==='layerId'
  &&[1,2,15,16].includes(records[0].body.layerId);
}
function subsetViasBridge(board,vias,layers=[1,2]){
 return vias.every(v=>layers.filter(layer=>endpointAnchored(v.x,v.y,v.net,{...board,lines:[],vias:[]},layer,.0002)
  ||board.lines.some(l=>l.net===v.net&&l.layerId===layer&&pointSegmentDistance(v.x,v.y,l.x1,l.y1,l.x2,l.y2)<=l.widthMil/2+.0002)).length>=2);
}
function planAdoptedCopperSubset({board,raw,circuit,net,segments,vias,lineIds,copperOwnership,enforceRequiredRouting=false}){
 need(!raw.unsupportedCopper.length&&!board.pours.length&&!board.solidFills.length,'Subset repair retains all existing vias and supports straight saved copper only');
 const addVias=vias!==undefined;
 if(addVias){
  need(Array.isArray(vias)&&vias.length>0&&vias.length<=8,'Bounded nonempty subset via additions required');
  for(const v of vias)need(Object.keys(v).sort().join(',')==='diameterMil,holeMil,net,x,y'&&v.net===net
   &&[v.x,v.y,v.diameterMil,v.holeMil].every(Number.isFinite)&&v.diameterMil>v.holeMil&&v.holeMil>0,'Invalid subset added via');
 }
 need(typeof net==='string'&&net&&Array.isArray(lineIds)&&lineIds.length>0&&lineIds.length<=16
  &&new Set(lineIds).size===lineIds.length&&Array.isArray(segments)&&segments.length>0&&segments.length<=32,'Bounded exact subset repair required');
 const ids=new Set(lineIds),selected=board.lines.filter(l=>ids.has(l.id));
 const layers=measuredCopperLayers(board,raw),inner=[...selected,...segments].some(s=>[15,16].includes(s.layerId));
 const layerBinding=inner?{copperLayerIds:layers}:{};
 const objects=raw.docs.find(d=>d.docType==='PCB').recs.filter(r=>r.type==='LINE'&&ids.has(r.id));
 need(objects.length===ids.size&&selected.length===ids.size&&objects.every(o=>o.body.netName===net&&o.body.locked===false
  &&copperOwnership?.some(a=>a.type===o.type&&a.id===o.id&&same(a.body,o.body))),'Subset copper lacks exact unlocked ownership');
 for(const s of segments)need(Object.keys(s).sort().join(',')==='layerId,net,widthMil,x1,x2,y1,y2'&&s.net===net
  &&[s.x1,s.y1,s.x2,s.y2,s.widthMil].every(Number.isFinite)&&layers.includes(s.layerId),'Invalid subset replacement segment');
 const all=[...selected,...segments],xs=all.flatMap(l=>[Math.min(l.x1,l.x2)-l.widthMil/2,Math.max(l.x1,l.x2)+l.widthMil/2]),ys=all.flatMap(l=>[Math.min(l.y1,l.y2)-l.widthMil/2,Math.max(l.y1,l.y2)+l.widthMil/2]);
 for(const v of vias??[]){xs.push(v.x-v.diameterMil/2,v.x+v.diameterMil/2);ys.push(v.y-v.diameterMil/2,v.y+v.diameterMil/2);}
 const spanX=Math.max(...xs)-Math.min(...xs),spanY=Math.max(...ys)-Math.min(...ys);
 need(spanX*spanY<=160000&&Math.max(spanX,spanY)<=800,'Subset repair region exceeds local bound');
 const base={...board,lines:board.lines.filter(l=>!ids.has(l.id))},addedVias=(vias??[]).map((v,i)=>({...v,id:'subset-added-via-'+i}));
 const final={...base,lines:[...base.lines,...segments],vias:[...base.vias,...addedVias]};
 need(subsetViasBridge(final,addedVias,layerBinding.copperLayerIds),'Every added subset via must serve copper on two actual layers');
 const initialRules=bindFanoutRules(board,buildRules(circuit),raw,circuit),rules=enforceRequiredRouting?bindRequiredRoutingRules(board,initialRules,circuit):initialRules,virtual={...base,lines:[...base.lines],vias:[...base.vias]};
 const viaChecks=addedVias.map(v=>{const result=checkVia(virtual,v,rules,{fanoutBoard:final});
  need(result.ok,'Subset added via failed shared checks: '+stableStringify(result.checks.filter(c=>c.status==='FAIL')));
  virtual.vias.push(v);return result;});
 const checks=withLayoutKeyCache(()=>segments.map((s,i)=>{const result=checkSegment(virtual,s,rules,{anchor:'none',fanoutBoard:final});
  need(result.ok,'Subset replacement failed shared checks: '+stableStringify(result.checks.filter(c=>c.status==='FAIL')));
  virtual.lines.push({...s,id:'subset-'+i});return result;}));
 const topology=verifyReworkTopology(board,{...base,vias:final.vias},segments,[net],Object.fromEntries(addedVias.map(v=>[v.id,v.id])));
 need(topology.ok,'Subset replacement loses connected pad/via groups or adds floating copper');
 return {schema:addVias?'pcb-adopted-net-replacement/v4':'pcb-adopted-net-replacement/v3',...layerBinding,net,pcbUuid:board.project.pcbUuid,objects,segments,checks,topology,
  ...(addVias?{vias,viaChecks}:{}),
  beforeGeometryHash:geometryHash(board),beforePhysicalHash:physicalHash(board,{nativePrecision:true}),
  protectedSourceHash:adoptedSubsetProtectedHash(raw,lineIds),scope:addVias?'local-owned-lines-add-vias-preserve-existing-groups':'local-owned-lines-preserve-pad-via-groups'};
}

export function verifyAdoptedNetReplacement({before,after,afterRaw,beforeRaw,plan}){
 if(plan.schema==='pcb-adopted-net-replacement/v5'){
  const nets=plan.nets,selected=new Set(nets),layers=plan.copperLayerIds??[1,2];
  const selectedViaIds=new Set(plan.viaIds??[]),allOldViaIds=new Set(before.vias.map(v=>v.id));
  const oldLineIds=new Set(before.lines.filter(l=>selected.has(l.net)).map(l=>l.id));
  const oldViaIds=selectedViaIds;
  const added=after.lines.filter(l=>!before.lines.some(o=>o.id===l.id));
  const addedVias=after.vias.filter(v=>!allOldViaIds.has(v.id));
  const beforeObjects=beforeRaw?.docs?.find(d=>d.docType==='PCB')?.recs
   .filter(r=>selected.has(r.body.netName)&&(['LINE','ARC'].includes(r.type)&&layers.includes(r.body.layerId)||r.type==='VIA'&&selectedViaIds.has(r.id)))
   .map(({id,type,body})=>({id,type,body}));
  const afterRecords=afterRaw?.docs?.find(d=>d.docType==='PCB')?.recs??[];
  const inventoryMatches=Array.isArray(beforeObjects)&&same(beforeObjects.slice().sort((a,b)=>a.id.localeCompare(b.id)),
   plan.objects.map(({id,type,body})=>({id,type,body})).sort((a,b)=>a.id.localeCompare(b.id)));
  const viaMatches=addedVias.length===plan.vias.length&&plan.vias.every(v=>addedVias.filter(a=>requestedViaMatches(v,a)).length===1)
   &&addedVias.every(a=>plan.vias.filter(v=>requestedViaMatches(v,a)).length===1);
  const protectedBoard=(b,excludedVias)=>({...b,lines:b.lines.filter(l=>!selected.has(l.net)),vias:b.vias.filter(v=>!excludedVias.has(v.id)),
   unsupportedCopper:(b.unsupportedCopper||[]).filter(o=>!selected.has(o.netName))});
  const protectedViaIds=[...new Set([...(plan.viaIds??[]),...addedVias.map(v=>v.id)])];
  const beforeProtected=beforeRaw?adoptedProtectedHash(beforeRaw,nets,{includeVias:true,copperLayerIds:layers,viaIds:plan.viaIds??[]}):null;
  const currentProtected=adoptedProtectedHash(afterRaw,nets,{includeVias:true,copperLayerIds:layers,viaIds:protectedViaIds});
  const withoutActive=raw=>({...raw,docs:raw.docs.map(d=>d.docType!=='PCB'?d:{...d,recs:d.recs.filter(r=>r.type!=='ACTIVE_LAYER')})});
  const protectedSourceMatches=beforeProtected===plan.protectedSourceHash&&(currentProtected===plan.protectedSourceHash||Boolean(beforeRaw&&activeLayerViewOnly(beforeRaw)&&activeLayerViewOnly(afterRaw)
   &&adoptedProtectedHash(withoutActive(beforeRaw),nets,{includeVias:true,copperLayerIds:layers,viaIds:plan.viaIds??[]})
    ===adoptedProtectedHash(withoutActive(afterRaw),nets,{includeVias:true,copperLayerIds:layers,viaIds:protectedViaIds})));
  const routesMatch=nets.every(net=>{
   const expected=plan.segments.filter(s=>s.net===net),actual=added.filter(s=>s.net===net),topology=netConnectivity(after,net);
   return expected.length>0&&actual.length>0&&linePartitionMatches(expected,actual)&&topology.connected&&topology.padCount>=2
    &&topology.groups.every(g=>g.pads.length>0)
    &&topology.groups.reduce((sum,g)=>sum+g.vias.length,0)
     ===before.vias.filter(v=>v.net===net&&!selectedViaIds.has(v.id)).length+plan.vias.filter(v=>v.net===net).length;
  });
  const noOldObjects=[...oldLineIds].every(id=>!after.lines.some(l=>l.id===id))&&[...oldViaIds].every(id=>!after.vias.some(v=>v.id===id))
   &&plan.objects.every(o=>!afterRecords.some(r=>r.type===o.type&&r.id===o.id));
  const noForeignAdds=added.every(l=>selected.has(l.net))&&addedVias.every(v=>selected.has(v.net));
  const checks={completeRead:after.readIntegrity?.complete===true,nativeAfter:nativeMatchesBoard(afterRaw,after),
   nativeBefore:Boolean(beforeRaw&&nativeMatchesBoard(beforeRaw,before)),inventoryMatches,noOldObjects,noForeignAdds,viaMatches,routesMatch,protectedSourceMatches,
   protectedGeometry:physicalHash(protectedBoard(before,selectedViaIds),{nativePrecision:true})
    ===physicalHash(protectedBoard(after,new Set(addedVias.map(v=>v.id))),{nativePrecision:true})};
  const ok=Object.values(checks).every(Boolean);
  return {ok,checks,affectedNets:[...nets],topology:Object.fromEntries(nets.map(net=>[net,netConnectivity(after,net)])),
   protectedSourceHash:currentProtected,beforeProtectedSourceHash:beforeProtected,expectedProtectedSourceHash:plan.protectedSourceHash,
   scope:'Atomic exact adopted replacement of a jointly planned connected-net group'};
 }
 if(['pcb-adopted-net-replacement/v3','pcb-adopted-net-replacement/v4'].includes(plan.schema)){
  const removed=new Set(plan.objects.map(o=>o.id)),old=new Set(before.lines.map(l=>l.id)),added=after.lines.filter(l=>!old.has(l.id));
  const oldVias=new Set(before.vias.map(v=>v.id)),addedVias=after.vias.filter(v=>!oldVias.has(v.id));
  const base={...before,lines:before.lines.filter(l=>!removed.has(l.id))},protectedAfter={...after,lines:after.lines.filter(l=>old.has(l.id)),vias:after.vias.filter(v=>oldVias.has(v.id))};
  const viaMatches=addedVias.length===(plan.vias??[]).length&&(plan.vias??[]).every(v=>addedVias.filter(a=>requestedViaMatches(v,a)).length===1)
   &&addedVias.every(a=>(plan.vias??[]).filter(v=>requestedViaMatches(v,a)).length===1);
  const topology=verifyReworkTopology(before,{...base,vias:[...base.vias,...addedVias]},added,[plan.net],Object.fromEntries(addedVias.map(v=>[v.id,v.id])));
  const protectedSourceMatches=Boolean(adoptedSubsetProtectedHash(afterRaw,added.map(l=>l.id),addedVias.map(v=>v.id))===plan.protectedSourceHash
   ||beforeRaw&&activeLayerViewOnly(beforeRaw)&&activeLayerViewOnly(afterRaw)
    &&adoptedSubsetProtectedHash(beforeRaw,plan.objects.map(o=>o.id))===plan.protectedSourceHash
    &&adoptedSubsetHashWithoutActiveLayer(beforeRaw,plan.objects.map(o=>o.id))
     ===adoptedSubsetHashWithoutActiveLayer(afterRaw,added.map(l=>l.id),addedVias.map(v=>v.id)));
  const ok=after.readIntegrity?.complete===true&&nativeMatchesBoard(afterRaw,after)&&added.length>0
   &&after.lines.every(l=>!removed.has(l.id))&&added.every(l=>l.net===plan.net)&&viaMatches&&subsetViasBridge(after,addedVias,plan.copperLayerIds)
   &&protectedSourceMatches
   &&physicalHash(base,{nativePrecision:true})===physicalHash(protectedAfter,{nativePrecision:true})
   &&plan.segments.every(s=>coveredLine(s,added))&&added.every(s=>coveredLine(s,plan.segments))
   &&linePartitionMatches(plan.segments,added)&&topology.ok;
  return {ok,topology,protectedSourceHash:adoptedSubsetProtectedHash(afterRaw,added.map(l=>l.id),addedVias.map(v=>v.id)),scope:plan.scope};
 }
 const includeVias=plan.schema==='pcb-adopted-net-replacement/v2';
 const protectedBoard=b=>({...b,lines:b.lines.filter(l=>l.net!==plan.net),...(includeVias?{vias:b.vias.filter(v=>v.net!==plan.net)}:{}),unsupportedCopper:(b.unsupportedCopper||[]).filter(a=>a.netName!==plan.net)});
 const actual=after.lines.filter(l=>l.net===plan.net);
 const actualVias=after.vias.filter(v=>v.net===plan.net);
 const viaMatches=!includeVias||actualVias.length===plan.vias.length
  &&plan.vias.every(v=>actualVias.filter(a=>requestedViaMatches(v,a)).length===1)
  &&actualVias.every(a=>plan.vias.filter(v=>requestedViaMatches(v,a)).length===1);
 const ok=after.readIntegrity?.complete===true&&nativeMatchesBoard(afterRaw,after)
  &&Boolean(adoptedProtectedHash(afterRaw,plan.net,{includeVias,copperLayerIds:plan.copperLayerIds})===plan.protectedSourceHash
   ||beforeRaw&&activeLayerViewOnly(beforeRaw)&&activeLayerViewOnly(afterRaw)
    &&adoptedProtectedHash(beforeRaw,plan.net,{includeVias,copperLayerIds:plan.copperLayerIds})===plan.protectedSourceHash
    &&(()=>{const withoutActive=raw=>({...raw,docs:raw.docs.map(d=>d.docType!=='PCB'?d:{...d,recs:d.recs.filter(r=>r.type!=='ACTIVE_LAYER')} )});
      return adoptedProtectedHash(withoutActive(beforeRaw),plan.net,{includeVias,copperLayerIds:plan.copperLayerIds})
       ===adoptedProtectedHash(withoutActive(afterRaw),plan.net,{includeVias,copperLayerIds:plan.copperLayerIds});})())&&viaMatches
  &&physicalHash(protectedBoard(before),{nativePrecision:true})===physicalHash(protectedBoard(after),{nativePrecision:true})
  &&plan.segments.every(s=>coveredLine(s,actual))&&actual.every(s=>coveredLine(s,plan.segments))
  &&linePartitionMatches(plan.segments,actual)
  &&netConnectivity(after,plan.net).connected;
 return {ok,protectedSourceHash:adoptedProtectedHash(afterRaw,plan.net,{includeVias,copperLayerIds:plan.copperLayerIds}),topology:netConnectivity(after,plan.net),
  scope:'Exact adopted-net replacement, preserved unrelated objects; full DRC remains pending'};
}

/** Historical v1 cold settlement has no finished receipt; re-prove its exact saved transaction. */
export function adoptedColdSettlementOwnership({commit,prepare,before,result,failure,afterRaw,circuit,adoption,copperOwnership}){
 need(commit?.reconciled===true&&commit.action==='adopted-net-replacement'&&prepare?.action===commit.action
  &&commit.operationId===prepare.operationId&&commit.requestHash===prepare.requestHash
  &&commit.observedRevision===prepare.observedRevision&&commit.committedRevision===commit.observedRevision+1
  &&before.plan?.schema==='pcb-adopted-net-replacement/v1'&&before.request.operationId===commit.operationId
  &&before.request.observedRevision===commit.observedRevision&&sha256(stableStringify(before.request))===commit.requestHash
  &&physicalHash(before.board)===prepare.beforePhysicalHash&&same(failure?.request,before.request)&&same(failure?.plan,before.plan)
  &&failure.dispatched?.ok===true&&failure.dispatched.value?.ok===true&&failure.dispatched.value.saved===true
  &&failure.dispatched.value.writeStarted===true&&result?.operationId===commit.operationId&&result.requestHash===commit.requestHash
  &&result.cold?.ok===true&&result.cold.proof?.ok===true&&physicalHash(result.cold.board)===commit.afterPhysicalHash
  &&confirmedSessionClose(result.closed,result.closed?.sessionId)
  &&confirmedSessionClose(result.cold.coldSessionClose,result.cold.coldSessionClose?.sessionId)
  &&result.closed.sessionId!==result.cold.coldSessionClose.sessionId,'Legacy cold settlement identity or lifecycle differs','RECOVERY_REQUIRED');
 const plan=planAdoptedNetReplacement({board:before.board,raw:before.raw,adoption,circuit,net:before.request.net,
  segments:before.request.segments,copperOwnership});
 const core=p=>({schema:p.schema,net:p.net,pcbUuid:p.pcbUuid,segments:p.segments,
  objects:p.objects.map(({id,type,body})=>({id,type,body})).sort((a,b)=>a.id.localeCompare(b.id))});
 need(same(core(plan),core(before.plan)),'Legacy replacement geometry or selected source changed','RECOVERY_REQUIRED');
 const proof=verifyAdoptedNetReplacement({before:before.board,after:result.cold.board,afterRaw,plan});
 need(proof.ok&&proof.protectedSourceHash===result.cold.proof.protectedSourceHash,'Legacy cold source proof differs','RECOVERY_REQUIRED');
 const old=new Set(before.board.lines.map(l=>l.id)),added=result.cold.board.lines.filter(l=>!old.has(l.id));
 const objects=afterRaw.docs.find(d=>d.docType==='PCB').recs.filter(r=>r.type==='LINE'&&added.some(l=>l.id===r.id))
  .map(({id,type,body})=>({id,type,body}));
 const equalIds=(a,b)=>Array.isArray(a)&&new Set(a).size===a.length&&same([...a].sort(),[...b].sort());
 need(added.length>0&&objects.length===added.length
  &&equalIds(failure.dispatched.value.created,added.map(l=>l.id))
  &&equalIds(failure.dispatched.value.removed,plan.objects.map(o=>o.id))
  &&plan.objects.every(o=>!afterRaw.docs.find(d=>d.docType==='PCB').recs.some(r=>r.id===o.id))
  &&objects.every(o=>{const l=added.find(l=>l.id===o.id),b=o.body;return b.locked===false&&b.netName===l.net&&b.layerId===l.layerId
   &&[[b.startX,l.x1],[b.startY,l.y1],[b.endX,l.x2],[b.endY,l.y2],[b.width,l.widthMil]].every(([a,b])=>Math.abs(a-b)<=.00011);}),
  'Legacy saved created/removed source inventory differs','RECOVERY_REQUIRED');
 return {objects,removed:plan.objects};
}
/** Re-prove a saved successful replacement before sharing its created copper. */
export function adoptedNetTransactionOwnership({commit,prepare,before,result,afterRaw,circuit,adoption,copperOwnership,operations,readEvidence}){
 need(commit?.action==='adopted-net-replacement'&&prepare?.action===commit.action
  &&prepare.operationId===commit.operationId&&prepare.requestHash===commit.requestHash
  &&prepare.observedRevision===commit.observedRevision&&commit.committedRevision===commit.observedRevision+1
  &&before.request.operationId===commit.operationId&&before.request.observedRevision===commit.observedRevision
  &&sha256(stableStringify(before.request))===commit.requestHash&&physicalHash(before.board)===prepare.beforePhysicalHash
  &&result.ok===true&&result.proof?.ok===true&&result.revision===commit.committedRevision
  &&same(result.request,before.request)&&same(result.plan,before.plan)
  &&result.dispatched?.ok===true&&result.dispatched.value?.ok===true&&result.dispatched.value.saved===true
  &&physicalHash(result.board)===commit.afterPhysicalHash,'Saved net replacement transaction differs','RECOVERY_REQUIRED');
 let projected;
 if(before.plan.loadedSourceRepair){
  projected=loadedSourceRepairProjection({baseline:before.board,raw:before.raw,actual:before.loadedActual,lineIds:before.request.lineIds});
  need(same(projected.missingSourceLines,before.plan.loadedSourceRepair.missingSourceLines)
   &&same(projected.liveSourceRecords,before.plan.loadedSourceRepair.liveSourceRecords),'Loaded repair omission proof differs','RECOVERY_REQUIRED');
  if(before.plan.loadedSourceRepair.partitions){
   const scope=loadedPartitionOwnership({taskId:adoption.taskId,projection:projected,raw:before.raw,request:before.request,copperOwnership,operations,readEvidence});
   need(scope.objects.length>0&&same(scope.partitions,before.plan.loadedSourceRepair.partitions),'Loaded repair partition ownership differs','RECOVERY_REQUIRED');
   copperOwnership=[...copperOwnership,...scope.objects];
  }
  if(result.loadedSourceRecovery)loadedSourceRecoveryReceipts(result.loadedSourceRecovery,commit.operationId,before.plan.loadedSourceRepair.missingSourceLines,adoption.taskId);
 }
 const plan=planAdoptedReplacementRequest({board:before.board,raw:before.raw,adoption,circuit,...before.request,
  enforceRequiredRouting:before.plan.requiredRouting===true,copperOwnership});
 if(projected)plan.loadedSourceRepair=before.plan.loadedSourceRepair;
 // Persisted JSON omits undefined diagnostic fields; compare the same encoding.
 need(same(JSON.parse(JSON.stringify(plan)),JSON.parse(JSON.stringify(before.plan)))&&verifyAdoptedNetReplacement({before:before.board,after:result.board,afterRaw,beforeRaw:before.raw,plan}).ok,
  'Saved net replacement no longer proves its exact plan','RECOVERY_REQUIRED');
 const oldIds=new Set(before.board.lines.map(l=>l.id)),added=result.board.lines.filter(l=>!oldIds.has(l.id));
 const objects=afterRaw.docs.find(d=>d.docType==='PCB').recs.filter(r=>r.type==='LINE'&&added.some(l=>l.id===r.id))
  .map(({id,type,body})=>({id,type,body}));
 need(added.length>0&&objects.length===added.length&&objects.every(o=>{const l=added.find(l=>l.id===o.id),b=o.body;
  return b.locked===false&&b.netName===l.net&&b.layerId===l.layerId
   &&[[b.startX,l.x1],[b.startY,l.y1],[b.endX,l.x2],[b.endY,l.y2],[b.width,l.widthMil]]
    .every(([a,b])=>Math.abs(a-b)<=.00011);}),
  'Saved net replacement source inventory incomplete','RECOVERY_REQUIRED');
 if(['pcb-adopted-net-replacement/v2','pcb-adopted-net-replacement/v3','pcb-adopted-net-replacement/v4','pcb-adopted-net-replacement/v5'].includes(plan.schema)){
  const receipt=result.receipt,returned=result.dispatched.value;
  need(adoptedReplacementReceiptState(receipt,before.execution)==='saved'
   &&['created','removed','createdVias','removedVias'].every(k=>Array.isArray(receipt[k])
    &&new Set(receipt[k]).size===receipt[k].length&&same(receipt[k],returned[k]))
   &&receipt.created.length>0&&same([...receipt.removed].sort(),plan.objects.filter(o=>o.type!=='VIA').map(o=>o.id).sort()),
   'Saved replacement line receipt differs','RECOVERY_REQUIRED');
  if(plan.schema==='pcb-adopted-net-replacement/v3')need(receipt.createdVias.length===0&&receipt.removedVias.length===0,
   'Subset receipt changed protected vias','RECOVERY_REQUIRED');
  if(plan.loadedSourceRepair)need(same([...(receipt.omittedLoadedLineIds??[])].sort(),plan.loadedSourceRepair.missingSourceLines.map(o=>o.id).sort())
   &&same(receipt.omittedLoadedLineIds,returned.omittedLoadedLineIds),'Loaded omitted line receipt differs','RECOVERY_REQUIRED');
 }
 if(['pcb-adopted-net-replacement/v2','pcb-adopted-net-replacement/v4','pcb-adopted-net-replacement/v5'].includes(plan.schema)){
  const selectedNets=plan.nets??[plan.net],afterVias=result.board.vias.filter(v=>selectedNets.includes(v.net)&&!before.board.vias.some(b=>b.id===v.id)),
   viaObjects=afterRaw.docs.find(d=>d.docType==='PCB').recs.filter(r=>r.type==='VIA'&&afterVias.some(v=>v.id===r.id));
  need(viaObjects.length===plan.vias.length&&afterVias.every(v=>!before.board.vias.some(b=>b.id===v.id))
   &&viaObjects.every(o=>{const v=afterVias.find(v=>v.id===o.id),b=o.body;return b.locked===false&&b.netName===v.net
    &&[[b.centerX,v.x],[b.centerY,v.y],[b.viaDiameter,v.diameterMil],[b.holeDiameter,v.holeMil]].every(([a,b])=>Math.abs(a-b)<=.00011);}),
   'Saved replacement via source inventory differs','RECOVERY_REQUIRED');
  const receipt=result.receipt;need(adoptedReplacementReceiptState(receipt,before.execution)==='saved'
   &&same([...receipt.createdVias].sort(),afterVias.map(v=>v.id).sort())
   &&same([...receipt.removedVias].sort(),plan.objects.filter(o=>o.type==='VIA').map(o=>o.id).sort()),
   'Saved replacement via receipt differs','RECOVERY_REQUIRED');
  objects.push(...viaObjects.map(({id,type,body})=>({id,type,body})));
 }
 return {objects,removed:plan.objects};
}
export function adoptedReplacementReceiptState(receipt,execution){
 if(!receipt||!execution||receipt.finished!==true||['taskId','operationId','requestHash','finishedPath'].some(k=>receipt[k]!==execution[k]))return 'uncertain';
 if(receipt.writeStarted===false&&receipt.ok===false&&receipt.phase==='before-write')return 'not-executed';
 return receipt.ok===true&&receipt.writeStarted===true&&receipt.phase==='saved'&&receipt.saved===true?'saved':'uncertain';
}
export function adoptedBeforeWriteUnchanged({before,after,beforeRaw,afterRaw}){
 return before?.readIntegrity?.complete===true&&after?.readIntegrity?.complete===true
  &&nativeMatchesBoard(beforeRaw,before)&&nativeMatchesBoard(afterRaw,after)
  &&physicalHash(before,{nativePrecision:true,canonicalAngles:true})===physicalHash(after,{nativePrecision:true,canonicalAngles:true})
  &&adoptedSubsetProtectedHash(beforeRaw,[])===adoptedSubsetProtectedHash(afterRaw,[]);
}

export async function resolveAdoptedReplacement({taskId,paths,purgeLoadedSource=false}){return withWriterLease(taskId,async()=>{
 const state=requireState(taskId),dirs=taskDirs(taskId),ops=readOperations(taskId),pending=unresolvedWrites(ops);
 const row=pending[0];
 need(pending.length===1&&row.action==='adopted-net-replacement'&&row.observedRevision===state.revision
  &&state.workflow?.stage==='ADOPTED_REWORK','Expected one current pending adopted replacement','RECOVERY_REQUIRED');
 const stem='adopted-'+row.operationId,before=read(path.join(dirs.evidenceDir,row.beforeEvidence));
 if(['pcb-adopted-net-replacement/v2','pcb-adopted-net-replacement/v3','pcb-adopted-net-replacement/v4','pcb-adopted-net-replacement/v5'].includes(before.plan.schema)){
  need(before.execution&&sha256(stableStringify(before.request))===row.requestHash
   &&geometryHash(before.board)===state.geometryHash&&physicalHash(before.board)===row.beforePhysicalHash,'Before evidence differs','RECOVERY_REQUIRED');
  const receipt=fs.existsSync(before.execution.finishedPath)?read(before.execution.finishedPath):null;
  const settlement=adoptedReplacementReceiptState(receipt,before.execution);
  need(settlement!=='uncertain','Write has no matching finished receipt; do not close or resend','RECOVERY_REQUIRED');
  if(before.dispatchArgs){
   need(same(before.dispatchArgs.execution,before.execution)
    &&path.resolve(before.dispatchArgs.projectDir)===path.resolve(state.bindings.targetDir)
    &&before.dispatchArgs.sha256===hash(path.join(dirs.evidenceDir,stem+'-args.json')),
    'Dispatch arguments belong to another execution or differ from archived evidence','RECOVERY_REQUIRED');
   finishNativeDispatchArgs(before.dispatchArgs,receipt,before.execution);
  }
  need(sourceDigest(paths.source)===state.bindings.sourceHash&&hash(paths.constraints)===state.bindings.constraintsSha256
   &&hash(paths.netlist)===state.bindings.netlistSha256,'Adopted inputs changed');
  const binding=state.adoptedRouting;need(binding&&hash(binding.path)===binding.sha256,'Adoption evidence changed');
  const adoption=read(binding.path);let actual=await readBoard(taskId,{includeFootprintSources:!!before.plan.loadedSourceRepair});need(actual.ok&&actual.board.readIntegrity?.complete===true,'Readback unavailable or incomplete','RECOVERY_REQUIRED');
  let afterRaw=nativePcbGeometry(adoption.nativeFile);
  if(purgeLoadedSource){
   need(settlement==='saved'&&before.plan.loadedSourceRepair,'Finished loaded repair required');
   const failedStem='loaded-residue-'+row.operationId,previousPurge=ops.find(o=>o.kind==='geometry-dispatch'&&o.operationId==='purge-'+row.operationId);
   if(previousPurge){const prior=read(path.join(dirs.evidenceDir,failedStem+'-before.json')),done=read(prior.execution.finishedPath),dispatch=read(path.join(dirs.evidenceDir,failedStem+'-dispatch.json'));
    need(done.finished===true&&done.ok===false&&done.error==='Residue source removal unconfirmed'
     &&same(done, {...prior.execution,...dispatch.value,finished:true})&&physicalHash(prior.actual.board)===physicalHash(actual.board)
     &&adoptedSubsetProtectedHash(prior.afterRaw,[])===adoptedSubsetProtectedHash(afterRaw,[]),'Prior source-format rejection does not prove unchanged state','RECOVERY_REQUIRED');
   }
   const priorRoundtrip=ops.find(o=>o.kind==='geometry-dispatch'&&o.operationId==='roundtrip-'+row.operationId);
   if(priorRoundtrip){const prior=read(path.join(dirs.evidenceDir,'loaded-roundtrip-'+row.operationId+'-before.json')),done=read(prior.execution.finishedPath);
    need(done.finished===true&&done.ok===true&&done.saved===true&&done.phase==='saved'
     &&adoptedSubsetProtectedHash(prior.afterRaw,[])===adoptedSubsetProtectedHash(afterRaw,[])&&physicalHash(prior.actual.board)===physicalHash(actual.board),'Saved roundtrip state changed','RECOVERY_REQUIRED');}
   const priorDelete=ops.find(o=>o.kind==='geometry-dispatch'&&o.operationId==='delete-loaded-'+row.operationId);
   if(priorDelete){const prior=read(path.join(dirs.evidenceDir,'loaded-delete-'+row.operationId+'-before.json')),done=read(prior.execution.finishedPath);
    need(adoptedReplacementReceiptState(done,prior.execution)==='saved'
     &&adoptedSubsetProtectedHash(prior.afterRaw,[])===adoptedSubsetProtectedHash(afterRaw,[])&&physicalHash(prior.actual.board)===physicalHash(actual.board),'Saved deletion state changed','RECOVERY_REQUIRED');}
   const priorReactivation=ops.find(o=>o.kind==='geometry-dispatch'&&o.operationId==='reactivate-loaded-'+row.operationId);
   if(priorReactivation){const prior=read(path.join(dirs.evidenceDir,'loaded-reactivate-'+row.operationId+'-before.json')),done=read(prior.execution.finishedPath),dispatch=read(path.join(dirs.evidenceDir,'loaded-reactivate-'+row.operationId+'-dispatch.json'));
    need(done.finished===true&&done.ok===false&&done.error==='Reactivation source unconfirmed'
     &&same(done,{...prior.execution,...dispatch.value,finished:true})&&adoptedSubsetProtectedHash(prior.afterRaw,[])===adoptedSubsetProtectedHash(afterRaw,[])
     &&physicalHash(prior.actual.board)===physicalHash(actual.board),'Rejected reactivation state changed','RECOVERY_REQUIRED');}
   const priorCanonical=ops.find(o=>o.kind==='geometry-dispatch'&&o.operationId==='canonical-loaded-'+row.operationId);
   if(priorCanonical){const prior=read(path.join(dirs.evidenceDir,'loaded-canonical-'+row.operationId+'-before.json')),done=read(prior.execution.finishedPath),dispatch=read(path.join(dirs.evidenceDir,'loaded-canonical-'+row.operationId+'-dispatch.json'));
    need(done.finished===true&&done.ok===false&&done.phase==='reactivated'&&done.error==='Reactivated exact identity missing'
     &&same(done,{...prior.execution,...dispatch.value,finished:true})&&adoptedSubsetProtectedHash(prior.afterRaw,[])===adoptedSubsetProtectedHash(afterRaw,[])
     &&physicalHash(prior.actual.board)===physicalHash(actual.board)&&actual.board.readIntegrity?.complete===true,'Canonical reload is not complete unchanged geometry','RECOVERY_REQUIRED');}
   const operationId=(priorCanonical?'save-canonical-':priorReactivation?'canonical-loaded-':priorDelete?'reactivate-loaded-':priorRoundtrip?'delete-loaded-':previousPurge?'roundtrip-':'purge-')+row.operationId,stem=(priorCanonical?'loaded-canonical-save-':priorReactivation?'loaded-canonical-':priorDelete?'loaded-reactivate-':priorRoundtrip?'loaded-delete-':previousPurge?'loaded-roundtrip-':'loaded-residue-')+row.operationId;
   need(!ops.some(o=>o.kind==='geometry-dispatch'&&o.operationId===operationId),'Residue purge already dispatched; reconcile without flag','RECOVERY_REQUIRED');
   const projected=loadedSourceResidueProjection(afterRaw,actual.board,before.plan.loadedSourceRepair.missingSourceLines);
   need(verifyAdoptedNetReplacement({before:before.board,after:projected.board,afterRaw:projected.raw,beforeRaw:before.raw,plan:before.plan}).ok,'Residue is not the sole failed proof','READBACK_MISMATCH');
   need(adoptedFilesUnchanged({prior:before.projectFiles,projectPath:state.bindings.projectPath,nativeFile:adoption.nativeFile,expectedIndex:before.projectIndex,raw:afterRaw}),'Protected files changed');
   const execution={taskId,operationId,requestHash:sha256(stableStringify(before.plan.loadedSourceRepair.missingSourceLines)),finishedPath:path.join(dirs.evidenceDir,stem+'-finished.json')},argsFile=path.join(dirs.evidenceDir,stem+'-args.json');
   const reactivation=priorDelete&&!priorCanonical?loadedSourceReactivation(afterRaw,actual.board,before.plan.loadedSourceRepair.missingSourceLines):null;
   writeJson(path.join(dirs.evidenceDir,stem+'-before.json'),{actual,afterRaw,projected,execution,parentOperationId:row.operationId,...(reactivation?{reactivation}:{})});
   writeJson(argsFile,{pcbUuid:before.plan.pcbUuid,purgeLoadedSource:before.plan.loadedSourceRepair.missingSourceLines,...(priorCanonical?{saveCanonicalLoadedSource:true}:reactivation?{reactivateLoadedSource:reactivation,...(priorReactivation?{canonicalLoadedSource:true}:{})}:priorRoundtrip?{deleteUnloadedIds:true}:previousPurge?{sourceRoundtrip:true}:{}),execution});
   assertGeometryBudget(taskId);const writer=await requireWriterSession(taskId);need(writer.ok,'Writer lost','SESSION_LOST');
   appendOperation(taskId,{kind:'geometry-dispatch',action:'loaded-source-residue-purge',operationId,parentOperationId:row.operationId,at:new Date().toISOString()});
   const dispatch=await invokeFileArgs(writer.sessionId,path.join(import.meta.dirname,'code/agent-adopted-replace.js'),{argsFile,timeoutMs:180000,label:'interactive/loaded-source-residue-purge'});
   writeJson(path.join(dirs.evidenceDir,stem+'-dispatch.json'),dispatch);
   need(dispatch.ok&&dispatch.value?.ok===true,'Residue purge uncertain; reconcile without flag','RECOVERY_REQUIRED');
   actual=await readBoard(taskId);need(actual.ok,'Purge readback unavailable','RECOVERY_REQUIRED');afterRaw=nativePcbGeometry(adoption.nativeFile);
  }
  need(adoptedFilesUnchanged({prior:before.projectFiles,projectPath:state.bindings.projectPath,nativeFile:adoption.nativeFile,
   expectedIndex:before.projectIndex,raw:afterRaw}),'Protected files differ','READBACK_MISMATCH');
  if(settlement==='not-executed'){
   if(before.plan.loadedSourceRepair){
    const projected=loadedSourceRepairProjection({baseline:before.board,raw:afterRaw,actual:actual.board,lineIds:before.request.lineIds});
    need(same(projected.missingSourceLines,before.plan.loadedSourceRepair.missingSourceLines),'Before-write loaded source changed','READBACK_MISMATCH');
   }else need(adoptedBeforeWriteUnchanged({before:before.board,after:actual.board,beforeRaw:before.raw,afterRaw}),
    'Before-write receipt but board or native source changed','READBACK_MISMATCH');
   appendOperation(taskId,{kind:'reject',action:row.action,operationId:row.operationId,requestHash:row.requestHash,at:new Date().toISOString(),receipt});
   writeState(taskId,{...state,status:'PARTIAL_SAVED'});return {ok:true,status:'NOT_EXECUTED',revision:state.revision};
  }
  const proof=verifyAdoptedNetReplacement({before:before.board,after:actual.board,afterRaw,beforeRaw:before.raw,plan:before.plan});
  need(proof.ok,'Finished replacement fails protected readback','READBACK_MISMATCH');
  const loadedSourceRecovery=[];
  if(before.plan.loadedSourceRepair)for(const prefix of ['loaded-residue-','loaded-roundtrip-','loaded-delete-','loaded-reactivate-','loaded-canonical-','loaded-canonical-save-']){
   const f=path.join(dirs.evidenceDir,prefix+row.operationId+'-before.json');if(!fs.existsSync(f))continue;const recovery=read(f);
   const dispatch=ops.some(o=>o.kind==='geometry-dispatch'&&o.operationId===recovery.execution.operationId)||readOperations(taskId).some(o=>o.kind==='geometry-dispatch'&&o.operationId===recovery.execution.operationId);
   need(dispatch,'Recovery evidence lacks dispatch','RECOVERY_REQUIRED');
   loadedSourceRecovery.push({before:recovery,receipt:read(recovery.execution.finishedPath),dispatch:read(path.join(dirs.evidenceDir,prefix+row.operationId+'-dispatch.json'))});
  }
  if(loadedSourceRecovery.length)loadedSourceRecoveryReceipts(loadedSourceRecovery,row.operationId,before.plan.loadedSourceRepair.missingSourceLines,taskId);
  const evidence=stem+'-settlement-'+Date.now()+'.json',result={ok:true,request:before.request,plan:before.plan,receipt,proof,board:actual.board,afterRaw,...(loadedSourceRecovery.length?{loadedSourceRecovery}:{}),
   dispatched:{ok:true,value:{...receipt}},revision:state.revision+1,nativeSha256:hash(adoption.nativeFile)};
  writeJson(path.join(dirs.evidenceDir,evidence),result);
  appendOperation(taskId,{kind:'commit',action:row.action,operationId:row.operationId,requestHash:row.requestHash,at:new Date().toISOString(),
   observedRevision:state.revision,committedRevision:state.revision+1,evidence,afterPhysicalHash:physicalHash(actual.board),reconciled:true});
  writeState(taskId,{...state,revision:state.revision+1,status:'PARTIAL_SAVED',geometryHash:geometryHash(actual.board),lastOperationId:row.operationId,
   lastSavedRevision:state.revision+1,lastSavedAt:new Date().toISOString()});
  return {ok:true,status:'ADOPTED_REWORK',revision:state.revision+1,evidence:path.join(dirs.evidenceDir,evidence),nativeSha256:result.nativeSha256};
 }
 const failure=read(path.join(dirs.evidenceDir,stem+'-failure.json')),session=readSession(taskId);
 need(failure.dispatched?.ok===true&&failure.dispatched.value?.ok===true&&failure.dispatched.value.saved===true,
  'No completion evidence; do not close or resend a possibly running write','RECOVERY_REQUIRED');
 need(sha256(stableStringify(before.request))===row.requestHash&&same(before.plan,failure.plan)
  &&geometryHash(before.board)===state.geometryHash&&physicalHash(before.board)===row.beforePhysicalHash,
  'Pre-dispatch evidence differs','RECOVERY_REQUIRED');
 const binding=state.adoptedRouting;need(hash(binding.path)===binding.sha256,'Adoption evidence changed');
 const adoption=read(binding.path),file=adoption.nativeFile;
 const prior=before.projectFiles||(state.revision===0?adoption.copy.files:null);
 need(prior,'Missing pre-write project file bindings','RECOVERY_REQUIRED');
 need(sourceDigest(paths.source)===state.bindings.sourceHash&&hash(paths.constraints)===state.bindings.constraintsSha256
  &&hash(paths.netlist)===state.bindings.netlistSha256,'Adopted inputs changed');
 const plan=before.plan.schema==='pcb-adopted-net-replacement/v5'
  ?{...before.plan,protectedSourceHash:adoptedProtectedHash(before.raw,before.plan.nets,
    {includeVias:true,copperLayerIds:before.plan.copperLayerIds??[1,2],viaIds:before.plan.viaIds??[]})}
  :{...before.plan,protectedSourceHash:adoptedProtectedHash(before.raw,before.plan.net)};
 const expectedIndex=before.projectIndex||isolateProjectDocuments(resolveProjectSource(paths.source).manifest,taskId).manifest;
 const check=board=>verifyAdoptedNetReplacement({before:before.board,after:board,afterRaw:nativePcbGeometry(file),plan});
 const extraFiles=()=>adoptedFilesUnchanged({prior,projectPath:state.bindings.projectPath,nativeFile:file,expectedIndex,raw:nativePcbGeometry(file)});
 let closed=null;
 if(session?.sessionId&&!session.closedAt){
  const live=await readBoard(taskId);need(live.ok&&check(live.board).ok&&extraFiles(),'Live saved replacement or protected files differ','READBACK_MISMATCH');
  closed=await closeWriterSession(taskId);need(confirmedSessionClose(closed,session.sessionId),'Writer close unconfirmed','RECOVERY_REQUIRED');
 }else need(session?.closedOk===true,'Missing prior writer closure','RECOVERY_REQUIRED');
 const savedHash=hash(file);
 const cold=await completeColdAudit({previousSessionId:session.sessionId,open:()=>openWriterSession(taskId,state.bindings.projectPath),
  close:()=>closeWriterSession(taskId),recoverOpenedSession:()=>readSession(taskId),
  audit:async()=>{const r=await readBoard(taskId,{includeDrc:true});if(!r.ok)return r;
   const proof=check(r.board);need(proof.ok&&hash(file)===savedHash&&extraFiles(),'Cold net or protected files differ','READBACK_MISMATCH');return {ok:true,proof,board:r.board};},
  hashFiles:()=>{need(hash(file)===savedHash&&extraFiles(),'Closed PCB or protected files changed','READBACK_MISMATCH');return [file,state.bindings.projectPath].map(path=>({path,sha256:hash(path)}));}});
 const evidence=stem+'-settlement-'+Date.now()+'.json';writeJson(path.join(dirs.evidenceDir,evidence),{operationId:row.operationId,requestHash:row.requestHash,closed,cold});
 if(!cold.ok)return {...cold,evidence};
 appendOperation(taskId,{kind:'commit',action:row.action,operationId:row.operationId,requestHash:row.requestHash,at:new Date().toISOString(),
  observedRevision:state.revision,committedRevision:state.revision+1,evidence,afterPhysicalHash:physicalHash(cold.board),reconciled:true});
 writeState(taskId,{...state,revision:state.revision+1,status:'PARTIAL_SAVED',geometryHash:geometryHash(cold.board),lastOperationId:row.operationId,lastSavedRevision:state.revision+1,lastSavedAt:new Date().toISOString()});
 return {ok:true,status:'ADOPTED_REWORK',revision:state.revision+1,evidence:path.join(dirs.evidenceDir,evidence),nativeSha256:savedHash};
});}

export function validateAdoptedReplacementRequest(request,{revision,repairLoadedSource=false}){
 const requestKeys=Object.keys(request).sort().join(','),joint=requestKeys==='net,nets,observedRevision,operationId,segments,viaIds,vias';
 need((joint||['net,observedRevision,operationId,segments','net,observedRevision,operationId,segments,vias',
  'lineIds,net,observedRevision,operationId,segments','lineIds,net,observedRevision,operationId,segments,vias'].includes(requestKeys))
  &&request.observedRevision===revision
  &&typeof request.operationId==='string'&&/^[a-zA-Z0-9_-]{1,100}$/.test(request.operationId),'Exact current replacement request required');
 if(joint)need(Array.isArray(request.nets)&&request.nets.length>=2&&request.nets.length<=8&&request.net===request.nets[0]
  &&request.nets.every(n=>typeof n==='string'&&n)&&new Set(request.nets).size===request.nets.length&&!repairLoadedSource,
  'Joint adopted rework requires 2..8 exact nets and cannot combine with loaded-source recovery');
 return {joint};
}
export async function reworkAdoptedTask({taskId,paths,constraints,request,repairLoadedSource=false}){return withWriterLease(taskId,async()=>{
 const state=requireState(taskId);assertNoPendingWrites(taskId);
 need(assertGeometryBudget(taskId).enforced,'Adopted rework requires an explicit current task budget','BUDGET_EXHAUSTED');
 need(state.workflow?.stage==='ADOPTED_REWORK'&&state.status!=='RECOVERY_REQUIRED','Adopted rework is not current');
 const {joint}=validateAdoptedReplacementRequest(request,{revision:state.revision,repairLoadedSource});
 need(!readOperations(taskId).some(r=>r.operationId===request.operationId),'Operation already exists; reconcile instead of resending','RECOVERY_REQUIRED');
 need(sourceDigest(paths.source)===state.bindings.sourceHash&&hash(paths.constraints)===state.bindings.constraintsSha256
  &&hash(paths.netlist)===state.bindings.netlistSha256,'Adopted source or input changed');
 const binding=state.adoptedRouting;need(binding&&hash(binding.path)===binding.sha256,'Adoption evidence changed');const adoption=read(binding.path);
 const opened=await openWriterSession(taskId,state.bindings.projectPath);need(opened.ok,'Cannot open adopted project','SESSION_LOST');
 const observed=await readBoard(taskId,{includeFootprintSources:repairLoadedSource});need(observed.ok&&observed.board.readIntegrity?.complete===true,'Current board unreadable or incomplete','STALE_STATE');
 const raw=nativePcbGeometry(adoption.nativeFile);let before=observed.board,loadedRepair=null;
 if(repairLoadedSource){
  const reopened=state.workflow.reopenedRoutingRework;
  need(reopened?.revision===state.revision&&state.lastSavedRevision===state.revision&&request.lineIds,'Current saved reopened baseline and exact subset required');
  const file=path.join(taskDirs(taskId).evidenceDir,reopened.evidence),baseline=read(file);
  need(baseline.state?.revision===state.revision&&baseline.nativeSha256===hash(adoption.nativeFile)
   &&geometryHash(baseline.board)===state.geometryHash,'Saved loaded repair baseline changed');
  if(reopened.parent?.pendingElectricalReview)need(same(projectFiles(state.bindings.targetDir),baseline.projectFiles)
   &&same([...request.lineIds].sort(),[...baseline.request.lineIds].sort()),'Electrical repair files or selected lines changed');
  loadedRepair=loadedSourceRepairProjection({baseline:baseline.board,raw,actual:observed.board,lineIds:request.lineIds});before=loadedRepair.board;
 }
 need(geometryHash(before)===state.geometryHash,'Current board changed','STALE_STATE');
 need(hash(adoption.bindings.sourceContract.path)===adoption.bindings.sourceContract.sha256,'Source contract changed');
 const circuit=layoutCircuitForState(taskId,constraints,state,{layoutOnly:true});
 const {replayAdoptedCopperOwnership,routingCreatedOwnership}=await import('./attached-placement-task.mjs');
 const dirs=taskDirs(taskId),operations=readOperations(taskId),readEvidence=n=>read(path.join(dirs.evidenceDir,n));
 const {objects:copperOwnership,adoptedAncestor}=replayAdoptedCopperOwnership({taskId,adoption,board:before,raw,circuit,coordSources:state.coordSources,operations});
 if(state.workflow.reopenedRoutingRework)for(const o of routingCreatedOwnership({board:before,raw,operations,readEvidence,adoptedAncestor}))
  if(!copperOwnership.some(a=>a.type===o.type&&a.id===o.id))copperOwnership.push(o);
 const partition=loadedRepair&&loadedPartitionOwnership({taskId,projection:loadedRepair,raw,request,copperOwnership,operations,readEvidence});
 if(partition)copperOwnership.push(...partition.objects);
 const plan=joint
  ?planAdoptedNetReplacementGroup({board:before,raw,adoption,circuit,...request,copperOwnership,enforceRequiredRouting:true})
  :planAdoptedNetReplacement({board:before,raw,adoption,circuit,...request,copperOwnership,enforceRequiredRouting:true});
 const selectedIds=new Set(plan.objects.filter(o=>o.type==='LINE').map(o=>o.id)),
  finalBoard={...before,lines:[...before.lines.filter(l=>!selectedIds.has(l.id)),...plan.segments]},
  finalRules=bindRequiredRoutingRules(before,buildRules(circuit),circuit),
  totalChecks=postViaNeckBudgetChecks(finalBoard,finalRules,plan.nets??[plan.net]);
 need(totalChecks.every(c=>c.status!=='FAIL'),'Replacement exceeds a shared all-layer power neck budget: '+stableStringify(totalChecks));
 if(loadedRepair)plan.loadedSourceRepair={missingSourceLines:loadedRepair.missingSourceLines,liveSourceRecords:loadedRepair.liveSourceRecords,
  ...(partition.partitions.length?{partitions:partition.partitions}:{})};
 const stem='adopted-'+request.operationId,beforeEvidence=stem+'-before.json',evidenceArgsFile=path.join(dirs.evidenceDir,stem+'-args.json');
 const projectBefore={projectFiles:projectFiles(state.bindings.targetDir),projectIndex:read(state.bindings.projectPath)};
 const requestHash=sha256(stableStringify(request));
 const execution={taskId,operationId:request.operationId,requestHash,finishedPath:path.join(dirs.evidenceDir,stem+'-finished.json')};
 const dispatchArgs=stageNativeDispatchArgs({projectDir:state.bindings.targetDir,operationId:request.operationId,args:{...plan,execution},evidenceFile:evidenceArgsFile});
 let preflight;
 try{
  const session=await requireWriterSession(taskId);need(session.ok,'Writer lost before preflight','SESSION_LOST');
  preflight=await preflightNativeDispatch(session.sessionId,dispatchArgs,{componentCount:observed.board.components.length});
  writeJson(path.join(dirs.evidenceDir,stem+'-preflight.json'),preflight);
  need(preflight.ok,'Native dispatch preflight failed; no geometry dispatched','RECOVERY_REQUIRED');
 }catch(error){if(preflight?.finished)releaseNativeDispatchArgs(dispatchArgs);throw error;}
 const codeFile=writeNativeDispatchScript(path.join(import.meta.dirname,'code/agent-adopted-replace.js'),
  path.join(dirs.evidenceDir,stem+'-native.js')).path;
 writeJson(path.join(dirs.evidenceDir,beforeEvidence),{board:before,raw,plan,request,execution,dispatchArgs,codeSha256:hash(codeFile),...projectBefore,...(loadedRepair?{loadedActual:observed.board}:{}),...(state.workflow.reopenedRoutingRework?{reopenedRoutingRework:state.workflow.reopenedRoutingRework}:{})});
 appendOperation(taskId,{kind:'prepare',operationId:request.operationId,requestHash,action:'adopted-net-replacement',at:new Date().toISOString(),beforeEvidence,beforePhysicalHash:physicalHash(before),observedRevision:state.revision});
 let dispatched,result;
 try{
  const session=await requireWriterSession(taskId);need(session.ok,'Writer lost','SESSION_LOST');
  assertGeometryBudget(taskId);
  appendOperation(taskId,{kind:'geometry-dispatch',operationId:request.operationId,at:new Date().toISOString(),action:'adopted-net-replacement'});
  dispatched=await invokeFile(session.sessionId,codeFile,{args:{__argsFile:dispatchArgs.path.split(path.sep).join('/'),__execution:execution,__argsSha256:dispatchArgs.sha256},timeoutMs:180000,label:'interactive/adopted-net-replacement'});
  const receipt=fs.existsSync(execution.finishedPath)?read(execution.finishedPath):null;
  finishNativeDispatchArgs(dispatchArgs,receipt,execution);
  need(dispatched.ok&&dispatched.value?.ok===true,'Adopted write/save not confirmed','WRITE_UNCERTAIN');
  need(adoptedReplacementReceiptState(receipt,execution)==='saved','Finished saved receipt unavailable','WRITE_UNCERTAIN');
  const actual=await readBoard(taskId);need(actual.ok,'Replacement readback unavailable','READBACK_MISMATCH');
  const afterRaw=nativePcbGeometry(adoption.nativeFile),proof=verifyAdoptedNetReplacement({before,after:actual.board,afterRaw,beforeRaw:raw,plan});
  need(proof.ok,'Adopted replacement proof failed','READBACK_MISMATCH');
  need(adoptedFilesUnchanged({prior:projectBefore.projectFiles,projectPath:state.bindings.projectPath,nativeFile:adoption.nativeFile,
   expectedIndex:projectBefore.projectIndex,raw:afterRaw}),'Protected project files differ','READBACK_MISMATCH');
  result={ok:true,request,plan,dispatched,receipt,board:actual.board,afterRaw,proof,revision:state.revision+1,nativeSha256:hash(adoption.nativeFile)};
  writeJson(path.join(dirs.evidenceDir,stem+'-result.json'),result);
  appendOperation(taskId,{kind:'commit',action:'adopted-net-replacement',operationId:request.operationId,requestHash,at:new Date().toISOString(),observedRevision:state.revision,committedRevision:state.revision+1,evidence:stem+'-result.json',afterPhysicalHash:physicalHash(actual.board)});
  writeState(taskId,{...state,revision:state.revision+1,status:'PARTIAL_SAVED',geometryHash:geometryHash(actual.board),lastOperationId:request.operationId,lastSavedRevision:state.revision+1,lastSavedAt:new Date().toISOString()});
  return {ok:true,taskId,revision:state.revision+1,status:'ADOPTED_REWORK',nativeSha256:result.nativeSha256,evidence:path.join(dirs.evidenceDir,stem+'-result.json')};
 }catch(error){
  result={ok:false,code:error.code||'RECOVERY_REQUIRED',message:error.message,request,plan,dispatched};
  writeJson(path.join(dirs.evidenceDir,stem+'-failure.json'),result);
  appendOperation(taskId,{kind:'uncertain',operationId:request.operationId,requestHash,at:new Date().toISOString(),evidence:stem+'-failure.json'});
  writeState(taskId,{...state,status:'RECOVERY_REQUIRED'});return result;
 }
});}

export function reopenRoutingReworkState(state,request,board,evidence,constraints={}){
 const w=state.workflow,pending=w?.stage==='LAYOUT'&&w.routedPlacementReview?.approval?.approved
  &&!w.currentReview&&!w.routingApproval;
 const approved=w?.stage==='ROUTING'&&w.reviewRequired===true&&w.currentReview&&w.routingApproval?.approved===true
  &&!w.currentReview.diagnosticException&&!w.currentReview.diagnosticAcceptance&&!w.currentReview.diagnosticBinding
  &&!w.currentReview.diagnosticThicknessAcceptance&&!w.routingApproval.diagnosticExceptionHash
  &&!w.routingApproval.diagnosticThicknessAuthorizationSha256&&!w.routingApproval.trialOnly
  &&board.readIntegrity?.complete===true&&!board.pours?.length&&!board.solidFills?.length&&!board.unsupportedCopper?.length
  &&routingPermission(state,board,constraints).allowed;
 need(state.adoptedRouting&&(pending||approved)&&['ACTIVE','PARTIAL_SAVED'].includes(state.status)
  &&state.lastSavedRevision===state.revision&&geometryHash(board)===state.geometryHash,'Current saved pending or strictly approved routing review required');
 need(request?.schema==='pcb-reopen-routing-rework/v1'&&request.observedRevision===state.revision
  &&request.expectedGeometryHash===state.geometryHash&&request.expectedConstraintsSha256===state.bindings.constraintsSha256
  &&request.approvedBy==='agent-under-user-delegation'&&typeof request.source==='string'&&request.source.length>=20
  &&typeof request.reason==='string'&&request.reason.length>=20
  &&Object.keys(request).every(k=>['schema','observedRevision','expectedGeometryHash','expectedConstraintsSha256','approvedBy','source','reason'].includes(k)),
 'Exact delegated rework reopening request required');
 return {...state,workflow:{...state.workflow,stage:'ADOPTED_REWORK',currentReview:null,routingApproval:null,routedPlacementReview:null,
  reopenedRoutingRework:{revision:state.revision,evidence,parent:pending?w.routedPlacementReview:{review:w.currentReview,approval:w.routingApproval},
   ...(approved?{fromApprovedRouting:true}:{}),source:request.source,approvedBy:request.approvedBy,budgetUnchanged:true}}};
}
export async function reopenLoadedRoutingRework({taskId,paths,constraints,request}){return withWriterLease(taskId,async()=>{
 const state=requireState(taskId);assertNoPendingWrites(taskId);assertGeometryBudget(taskId);
 need(sourceDigest(paths.source)===state.bindings.sourceHash&&hash(paths.constraints)===state.bindings.constraintsSha256
  &&hash(paths.netlist)===state.bindings.netlistSha256,'Loaded rework inputs changed');
 const binding=request.baselineEvidence;
 need(binding&&typeof binding.path==='string'&&hash(binding.path)===binding.sha256,'Loaded baseline evidence changed');
 const adopted=state.adoptedRouting;
 need(adopted&&hash(adopted.path)===adopted.sha256,'Adoption evidence changed');
 const adoption=read(adopted.path),raw=nativePcbGeometry(adoption.nativeFile);
 const pending=state.workflow?.stage==='AWAITING_LAYOUT_REVIEW'&&state.workflow.currentReview?.routingElectrical;
 let baseline,parent={review:state.workflow?.currentReview,approval:state.workflow?.routingApproval};
 if(pending){
  const {pendingRoutingInputReworkBaseline}=await import('./routing-input.mjs');
  baseline=pendingRoutingInputReworkBaseline({taskId,state,request,constraints});
  need(path.resolve(baseline.routingInput.nativeFile)===path.resolve(adoption.nativeFile),'Electrical repair native file differs');
  parent={...baseline.routingInput.parent,pendingElectricalReview:state.workflow.currentReview};
 }else{
  baseline=read(binding.path);
  need(routingPermission(state,baseline.board,constraints).allowed,'Current routing approval is invalid');
 }
 const observed=await readBoard(taskId,{includeFootprintSources:true});need(observed.ok,'Loaded rework board unreadable');
 const files=()=>projectFiles(state.bindings.targetDir),currentFiles=files();
 if(pending)need(same(currentFiles,baseline.projectFiles),'Electrical repair project files changed during observation');
 const physicalRevision=pending?state.revision-1:state.revision;
 const checkpoint=read(path.join(taskDirs(taskId).checkpointsDir,'rev-'+String(physicalRevision).padStart(4,'0')+'.json'));
 const commit=readOperations(taskId).filter(o=>o.kind==='commit').at(-1);
 const relativeFiles=currentFiles.map(f=>({...f,path:path.relative(state.bindings.targetDir,f.path).replaceAll('\\','/')}));
 const projection=loadedRoutingReworkBaseline({state,request,baseline,raw,actual:observed.board,commit,checkpoint,currentFiles:relativeFiles});
 const session=readSession(taskId),closed=await closeWriterSession(taskId);
 need(confirmedSessionClose(closed,session?.sessionId),'Loaded rework close unconfirmed','RECOVERY_REQUIRED');
 need(same(files(),currentFiles),'Closing loaded session changed saved project','READBACK_MISMATCH');
 const version=preserveProjectVersion(taskId,state,{kind:'before-loaded-repair'});
 need(same(files(),currentFiles),'Archiving loaded repair changed saved project','READBACK_MISMATCH');
 const name='reopen-loaded-routing-'+state.revision+'-'+Date.now()+'.json';
 writeJson(path.join(taskDirs(taskId).evidenceDir,name),{request,state,board:baseline.board,raw,observed,projection,closed,version,
  nativeSha256:hash(adoption.nativeFile),projectFiles:currentFiles,physicalRevision,commit,checkpoint});
 const next={...state,status:'PARTIAL_SAVED',workflow:{...state.workflow,stage:'ADOPTED_REWORK',currentReview:null,routingApproval:null,routedPlacementReview:null,
  reopenedRoutingRework:{revision:state.revision,evidence:name,parent,
   source:request.source,approvedBy:request.approvedBy,budgetUnchanged:true,loadedSource:true}}};
 writeState(taskId,next);appendOperation(taskId,{kind:'routing-loaded-rework-reopened',at:new Date().toISOString(),revision:state.revision,evidence:name,budgetUnchanged:true});
 return {ok:true,status:'ADOPTED_REWORK',revision:state.revision,evidence:name,savedVersionPath:version.projectPath,routingAllowed:false,budgetUnchanged:true};
});}
export async function reopenRoutingRework({taskId,paths,constraints,request}){return withWriterLease(taskId,async()=>{
 const state=requireState(taskId);assertNoPendingWrites(taskId);assertGeometryBudget(taskId);
 need(sourceDigest(paths.source)===state.bindings.sourceHash&&hash(paths.constraints)===state.bindings.constraintsSha256
  &&hash(paths.netlist)===state.bindings.netlistSha256,'Rework input bindings changed');
 const observed=await readBoard(taskId);need(observed.ok,'Rework current board unreadable');
 const name='reopen-routing-rework-'+state.revision+'-'+Date.now()+'.json';
 const next=reopenRoutingReworkState(state,request,observed.board,name,constraints);
 const {saveProject}=await import('./journal.mjs');const saved=await saveProject(taskId,{reason:'reopen-routing-rework'});need(saved.ok,'Rework save failed');
 const session=readSession(taskId),closed=await closeWriterSession(taskId);need(confirmedSessionClose(closed,session?.sessionId),'Rework writer close unconfirmed','RECOVERY_REQUIRED');
 const adoption=read(state.adoptedRouting.path),raw=nativePcbGeometry(adoption.nativeFile);
 need(nativeMatchesBoard(raw,observed.board),'Closed rework source differs','READBACK_MISMATCH');
 let version;
 if(next.workflow.reopenedRoutingRework.fromApprovedRouting){
  need(hash(state.adoptedRouting.path)===state.adoptedRouting.sha256,'Adoption evidence changed');
  version=preserveProjectVersion(taskId,state,{kind:'before-routing-rework'});
 }
 writeJson(path.join(taskDirs(taskId).evidenceDir,name),{request,state,board:observed.board,saved,closed,raw,...(version?{version}:{}),nativeSha256:hash(adoption.nativeFile),projectFiles:projectFiles(state.bindings.targetDir)});
 writeState(taskId,next);appendOperation(taskId,{kind:'routing-rework-reopened',at:new Date().toISOString(),revision:state.revision,evidence:name,budgetUnchanged:true});
 return {ok:true,status:'ADOPTED_REWORK',revision:state.revision,evidence:name,...(version?{savedVersionPath:version.projectPath}:{}),budgetUnchanged:true,routingAllowed:false};
});}
