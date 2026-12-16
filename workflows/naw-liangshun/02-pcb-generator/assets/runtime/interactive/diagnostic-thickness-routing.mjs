/** Explicit diagnostic admission preserves the failed nominal-thickness result. */
import fs from 'node:fs';
import path from 'node:path';
import {ProtocolError,sha256,stableStringify} from './protocol.mjs';
import {boardThicknessDeclaration,verifyBoardThickness} from '../workflow/lib/board-thickness.mjs';
import {nativeRecords} from '../scripts/pcb-native-geometry.mjs';
import {confirmedSessionClose} from './cold-audit.mjs';

const object=value=>value&&typeof value==='object'&&!Array.isArray(value);
const text=value=>typeof value==='string'&&value.trim().length>0;
const same=(a,b)=>stableStringify(a)===stableStringify(b);
const STATUS='DIAGNOSTIC_ROUTING_NOT_VERIFIED';
const mismatchReason='Native nominal board thickness differs from the declared target beyond 0.001 mil source quantization';
const representationReason='Saved and getter physical-layer sets differ; representation equivalence is not verified';
const need=(condition,message)=>{if(!condition)throw new ProtocolError('CONSTRAINT_VIOLATION','diagnosticThicknessRouting: '+message);};
const readBound=(file,digest)=>{
  need(text(file)&&path.isAbsolute(file),'bound evidence path must be absolute');
  need(typeof digest==='string'&&/^[a-f0-9]{64}$/i.test(digest),'bound evidence requires a SHA-256 digest');
  const bytes=fs.readFileSync(file);
  need(sha256(bytes)===digest.toLowerCase(),'bound evidence bytes changed');
  return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,''));
};

function layerRecords(raw){
  need(raw?.ok!==false&&!raw?.invalid?.length,'native records are invalid');
  const pcbs=raw?.docs?.filter(doc=>doc.docType==='PCB');
  need(pcbs?.length===1&&Array.isArray(pcbs[0].recs),'a unique active native PCB is required');
  need(!pcbs[0].recs.some(record=>record.type==='DELETE_DOC'&&record.body?.isDelete),'native PCB is deleted');
  const records=pcbs[0].recs.filter(record=>['LAYER','LAYER_PHYS'].includes(record.type))
    .map(({type,id,body})=>({type,id,body})).sort((a,b)=>stableStringify(a).localeCompare(stableStringify(b)));
  need(records.some(record=>record.type==='LAYER')&&records.some(record=>record.type==='LAYER_PHYS'),'complete saved layer records are required');
  need(new Set(records.map(record=>record.type+'|'+record.id)).size===records.length,'saved layer identities are duplicated');
  return records;
}

function verifySharedPhysicalLayers(records,stackup){
  const physical=records.filter(record=>record.type==='LAYER_PHYS'),seen=new Set();
  const factor=stackup.unit==='mm'?1/.0254:1;
  for(const record of physical){
    let id;
    try{id=JSON.parse(record.id);}catch{/* Invalid identities fail below. */}
    need(Array.isArray(id)&&id.length===2&&id[0]==='LAYER_PHYS'&&Number.isInteger(id[1])&&id[1]>0&&!seen.has(id[1]),
      'saved physical-layer identity is invalid or duplicated');
    seen.add(id[1]);
    const layer=stackup.layers.find(row=>row.layerId===id[1]);
    need(layer,'saved physical layer has no corresponding getter layer: '+id[1]);
    const definitions=records.filter(row=>row.type==='LAYER'&&row.body?.layerId===id[1]);
    need(definitions.length===1&&definitions[0].body.layerType===layer.layerType,
      'shared saved/getter physical-layer definitions differ: '+id[1]);
    need(Number.isFinite(record.body?.thickness)&&record.body.thickness>=0
      &&Math.abs(Math.round(layer.thickness*factor*1000)/1000-record.body.thickness)<=1e-7,
      'shared saved/getter thickness differs beyond source serialization: '+id[1]);
  }
}

/** Seal an observed representation discrepancy without claiming representation equivalence. */
export function buildDiagnosticThicknessRepresentation({pcb,failedEvidence,nativeFile}={}){
  need(object(failedEvidence)&&object(nativeFile),'failed evidence and original native file bindings are required');
  const failed=readBound(failedEvidence.path,failedEvidence.sha256),bytes=fs.readFileSync(nativeFile.path);
  need(path.isAbsolute(nativeFile.path)&&sha256(bytes)===nativeFile.sha256,'original native file bytes changed');
  const raw=nativeRecords(bytes.toString('utf8')),records=layerRecords(raw);
  need(failed?.schema==='pcb-layout-review-lifecycle/v1','original failure schema is unsupported');
  need(text(failed.taskId)&&Number.isInteger(failed.revision)&&failed.revision>=0,'original task and revision are required');
  const before=failed.beforeBoard,cold=failed.coldBoard;
  const pcbUuid=raw.docs.find(doc=>doc.docType==='PCB').meta?.uuid;
  need(text(pcbUuid)&&before?.project?.pcbUuid===pcbUuid&&cold?.project?.pcbUuid===pcbUuid,
    'original writer and cold readbacks must bind the saved PCB identity');
  need(before?.readIntegrity?.complete===true&&cold?.readIntegrity?.complete===true,'both original readbacks must be complete');
  need(same(before.nativeStackup,cold.nativeStackup)&&before.copperLayers===cold.copperLayers,'original writer/cold getter stackups differ');
  const numeric=verifyBoardThickness(pcb,cold).checks[0];
  need(diagnosticThicknessMismatch(pcb,numeric),'original complete getter must prove only the nominal-thickness mismatch');
  verifySharedPhysicalLayers(records,cold.nativeStackup);
  const saved=verifyBoardThickness(pcb,{...cold,docs:raw.docs}).checks[0];
  need(saved?.status==='NOT_VERIFIED'&&saved.reason===representationReason,'original saved/getter discrepancy is not the observed representation mismatch');
  need(same(failed.layout?.project?.checks?.filter(check=>check.rule==='BOARD_THICKNESS'),[saved])
    &&same(failed.project?.project?.checks?.filter(check=>check.rule==='BOARD_THICKNESS'),[saved])
    &&same(failed.project?.initialization?.checks?.filter(check=>check.rule==='BOARD_THICKNESS'),[numeric]),
    'original strict thickness checks do not bind the actual saved/getter representations');
  const writer=failed.writerSessionClose,coldClose=failed.coldSessionClose,closed=failed.postCloseNative;
  need(confirmedSessionClose(writer,writer?.sessionId)&&confirmedSessionClose(coldClose,coldClose?.sessionId)
    &&writer.sessionId!==coldClose.sessionId,'original writer and independent cold sessions must be natively closed');
  need(Array.isArray(failed.steps),'original save/close/cold lifecycle is incomplete');
  let previous=-1;
  for(const step of ['save','close-writer','close-cold-audit','post-close-native']){
    const indices=failed.steps.flatMap((row,index)=>row?.step===step?[index]:[]);
    need(indices.length===1&&failed.steps[indices[0]].ok===true&&indices[0]>previous,
      'original save/close/cold lifecycle is incomplete, contradictory or out of order');
    previous=indices[0];
  }
  need(closed?.sameFile===true&&path.resolve(closed.file)===path.resolve(nativeFile.path)
    &&closed.coldNativeSha256===nativeFile.sha256&&closed.closedNativeSha256===nativeFile.sha256,
    'original native file is not bound after cold close');
  need(failed.failureVersion?.originalFiles?.filter(file=>path.resolve(file.path)===path.resolve(nativeFile.path)&&file.sha256===nativeFile.sha256).length===1,
    'original source bytes must be bound separately from the UUID-isolated failure archive');
  return {schema:'pcb-diagnostic-thickness-representation/v1',sourceTaskId:failed.taskId,sourceRevision:failed.revision,
    failedEvidence:structuredClone(failedEvidence),nativeFile:structuredClone(nativeFile),
    nativeLayerRecords:records,nativeLayerSha256:sha256(stableStringify(records)),getterStackup:structuredClone(cold.nativeStackup),
    getterSha256:sha256(stableStringify(cold.nativeStackup)),copperLayers:cold.copperLayers,
    strictGetterThickness:numeric,strictSavedThickness:saved,writerSessionClose:writer,coldSessionClose:coldClose,
    postCloseNative:closed,status:'NOT_VERIFIED',representationEquivalence:'NOT_VERIFIED',pcbVerified:false,manufacturingAllowed:false};
}

export function diagnosticThicknessRoutingActive(pcb={},state={}){
  return Object.hasOwn(pcb,'diagnosticThicknessRouting')||!!(state?.bindings?.diagnosticThicknessRouting
    ||state?.workflow?.currentReview?.diagnosticThicknessAcceptance||state?.workflow?.routingApproval?.diagnosticThicknessAuthorizationSha256);
}

export function verifyDiagnosticThicknessRepresentation(pcb,binding,{board,raw}={}){
  need(binding?.representationEvidence,'complete saved representation and cold lifecycle evidence is required');
  const seal=readBound(binding.representationEvidence.path,binding.representationEvidence.sha256);
  const derived=buildDiagnosticThicknessRepresentation({pcb,failedEvidence:binding.failedThicknessEvidence,nativeFile:seal.nativeFile});
  need(same(seal,derived),'representation seal does not reproduce the original evidence');
  if(board!==undefined){
    need(board?.readIntegrity?.complete===true&&board.copperLayers===seal.copperLayers,'current diagnostic readback is incomplete or copper layers changed');
    need(same(board.nativeStackup,seal.getterStackup),'current full getter stackup differs from the sealed observation');
  }
  if(raw!==undefined)need(same(layerRecords(raw),seal.nativeLayerRecords),'current saved LAYER/LAYER_PHYS records differ from the sealed observation');
  return seal;
}

export function diagnosticThicknessMismatch(pcb,proof,{requireSaved=false}={}){
  const declaration=boardThicknessDeclaration(pcb),ids=proof?.physicalLayerIds;
  return !!declaration&&proof?.rule==='BOARD_THICKNESS'&&proof.status==='FAIL'&&proof.reason===mismatchReason
    &&same(proof.declaration,declaration)&&Array.isArray(ids)&&ids.length>0&&new Set(ids).size===ids.length
    &&Array.isArray(proof.copperLayerIds)&&[[1,2],[1,2,15,16]].some(expected=>same(proof.copperLayerIds,expected))
    &&Number.isFinite(proof.actualMil)&&proof.actualMil>0&&Number.isFinite(proof.layerSumMil)
    &&Math.abs(proof.actualMil-proof.layerSumMil)<=1e-7
    &&proof.serializationToleranceMil===ids.length*.000500001
    &&Math.abs(proof.actualMil-declaration.totalThicknessMil)>proof.serializationToleranceMil
    &&(!requireSaved||Array.isArray(proof.savedPhysicalLayerIds)&&same(ids,proof.savedPhysicalLayerIds)
      &&same(proof.getterOnlyPhysicalLayerIds,[])&&same(proof.savedOnlyPhysicalLayerIds,[]));
}

export function diagnosticThicknessRoutingDeclaration(pcb={}, {taskId}={}){
  need(object(pcb),'PCB constraints must be an object');
  if(!Object.hasOwn(pcb,'diagnosticThicknessRouting'))return null;
  need(!Object.hasOwn(pcb,'placementOnly'),'a placement-only task cannot be converted into diagnostic routing');
  const config=pcb.diagnosticThicknessRouting;
  need(object(config)&&Object.keys(config).sort().join(',')==='authorizationFile,authorizationSha256',
    'requires only authorizationFile and authorizationSha256');
  const authorization=readBound(config.authorizationFile,config.authorizationSha256);
  need(authorization?.schema==='pcb-diagnostic-thickness-routing-authorization/v1','authorization schema is unsupported');
  need(text(authorization.taskId)&&(!taskId||authorization.taskId===taskId),'authorization taskId does not match');
  need(authorization.approved===true&&['user','agent-under-user-delegation'].includes(authorization.approvedBy),
    'a current user instruction or explicit delegated approval is required');
  need(text(authorization.source)&&text(authorization.at)&&Number.isFinite(Date.parse(authorization.at)),
    'authorization source and timestamp are required');
  if(authorization.approvedBy==='agent-under-user-delegation')need(text(authorization.delegationSource),'delegated approval requires the actual user instruction');
  need(authorization.scope==='diagnostic-routing'&&same(authorization.deferredRules,['BOARD_THICKNESS']),
    'only BOARD_THICKNESS may be deferred for diagnostic routing');
  need(authorization.pcbVerified===false&&authorization.manufacturingAllowed===false&&authorization.productionReady===false,
    'diagnostic scope must explicitly prohibit PCB and manufacturing acceptance');
  need(boardThicknessDeclaration(pcb)&&same(authorization.boardThickness,pcb.boardThickness),
    'the exact original boardThickness requirement must remain');
  const failedEvidence=authorization.failedThicknessEvidence;
  need(object(failedEvidence)&&Object.keys(failedEvidence).sort().join(',')==='path,sha256','original failed evidence must be hash-bound');
  const representation=authorization.representationEvidence;
  need(object(representation)&&Object.keys(representation).sort().join(',')==='path,sha256',
    'complete saved representation and cold lifecycle evidence must be hash-bound');
  const seal=readBound(representation.path,representation.sha256);
  need(same(seal,buildDiagnosticThicknessRepresentation({pcb,failedEvidence,nativeFile:seal.nativeFile})),
    'representation evidence does not reproduce its original source, readbacks and close lifecycle');
  need(seal.sourceTaskId!==authorization.taskId,'diagnostic routing requires a new independent task');
  return {schema:'pcb-diagnostic-thickness-routing-binding/v1',authorizationFile:config.authorizationFile,
    authorizationSha256:config.authorizationSha256.toLowerCase(),taskId:authorization.taskId,source:authorization.source,
    approvedBy:authorization.approvedBy,...(authorization.delegationSource?{delegationSource:authorization.delegationSource}:{}),
    scope:'diagnostic-routing',deferredRules:['BOARD_THICKNESS'],boardThickness:structuredClone(pcb.boardThickness),
    failedThicknessEvidence:structuredClone(failedEvidence),representationEvidence:structuredClone(representation),
    pcbVerified:false,manufacturingAllowed:false,productionReady:false};
}

export function diagnosticThicknessRoutingBinding(pcb,state,{taskId}={}){
  need(!state?.bindings?.placementOnly&&!state?.placementOnly,'an existing placement-only task cannot be upgraded to diagnostic routing');
  const persisted=state?.bindings?.diagnosticThicknessRouting;
  const declaration=diagnosticThicknessRoutingDeclaration(pcb,{taskId:taskId??persisted?.taskId});
  need(!diagnosticThicknessRoutingActive(pcb,state)||declaration,'diagnostic scope cannot be hidden by removing its declaration');
  need(!persisted||declaration&&same(persisted,declaration),'persisted diagnostic scope cannot be removed or changed');
  return declaration;
}

/** This admission is used only to establish a fresh diagnostic task, never as strict acceptance. */
export function diagnosticThicknessInitialization(pcb,result,board,{taskId}={}){
  const binding=diagnosticThicknessRoutingDeclaration(pcb,{taskId});
  if(!binding)return result;
  const checks=Array.isArray(result?.checks)?result.checks:[],failed=checks.filter(check=>check?.status!=='PASS');
  const measured=verifyBoardThickness(pcb,board),scopeChecks=[];
  if(board?.readIntegrity?.complete!==true||!Array.isArray(board.components)||!board.components.length)
    scopeChecks.push({rule:'DIAGNOSTIC_THICKNESS_READ_INTEGRITY',status:'FAIL',reason:'Complete nonempty board readback is required'});
  let seal;
  try{seal=verifyDiagnosticThicknessRepresentation(pcb,binding,{board,...(board?.docs?{raw:{docs:board.docs}}:{})});}
  catch(error){scopeChecks.push({rule:'DIAGNOSTIC_THICKNESS_REPRESENTATION',status:'FAIL',reason:String(error.message||error)});}
  const strictOk=result?.ok===true&&failed.length===0&&scopeChecks.length===0;
  const allowed=check=>diagnosticThicknessMismatch(pcb,check)||seal&&same(check,seal.strictSavedThickness);
  const admitted=scopeChecks.length===0&&failed.length>0&&failed.every(allowed)
    &&measured.checks.some(allowed);
  return {...result,ok:strictOk||admitted,strictOk,scopeStatus:STATUS,diagnosticThicknessRouting:binding,
    checks:[...checks,...scopeChecks],deferredChecks:admitted?structuredClone(failed):[],pcbVerified:false,manufacturingAllowed:false};
}

/** All non-thickness checks stay mandatory; a FAIL summary alone is never enough. */
export function diagnosticThicknessReview({pcb,state,taskId,board,raw,layout,project,diagnosticAcceptance}={}){
  try{
    const binding=diagnosticThicknessRoutingBinding(pcb||{},state,{taskId});
    if(!binding)return null;
    need(diagnosticAcceptance?.ok===true&&diagnosticAcceptance.routingAllowed===true
      &&diagnosticAcceptance.status==='EXCEPTION_ACCEPTED_NOT_VERIFIED','current exact diagnostic DRC exception is required');
    need(board?.readIntegrity?.complete===true,'complete current board readback is required');
    if(binding.representationEvidence)need(raw!==undefined,'current saved layer records are required for the representation scope');
    const seal=verifyDiagnosticThicknessRepresentation(pcb,binding,{board,raw});
    need(layout?.geometry?.ok===true&&project?.routingQuality?.ok===true,'layout and native routing geometry must pass');
    const parts=[layout.project,project.initialization,project.project];
    need(parts.every(part=>Array.isArray(part?.checks)&&part.checks.length>0),'complete strict layout/project check sets are required');
    const checks=parts.flatMap(part=>part.checks),failed=checks.filter(check=>check?.status!=='PASS');
    const allowed=check=>diagnosticThicknessMismatch(pcb,check)||seal&&same(check,seal.strictSavedThickness);
    need(failed.length>0&&failed.every(allowed),
      'all failures must be the authorized nominal-thickness mismatch');
    need(project.project.checks.some(check=>diagnosticThicknessMismatch(pcb,check,{requireSaved:true})||seal&&same(check,seal.strictSavedThickness)),
      'current project must bind complete saved/getter physical layers');
    const measured=verifyBoardThickness(pcb,board),current=measured.checks[0];
    need(diagnosticThicknessMismatch(pcb,current),'current stackup has another or unreadable failure');
    need(failed.every(check=>check.actualMil===current.actualMil&&same(check.physicalLayerIds,current.physicalLayerIds)),
      'current and reviewed physical stackup differ');
    return {ok:true,status:STATUS,routingAllowed:true,strictOk:false,binding,deferredChecks:structuredClone(failed),
      currentThickness:measured,pcbVerified:false,manufacturingAllowed:false,productionReady:false};
  }catch(error){return {ok:false,status:'NOT_VERIFIED',routingAllowed:false,strictOk:false,pcbVerified:false,
    manufacturingAllowed:false,reason:String(error.message||error)};}
}
