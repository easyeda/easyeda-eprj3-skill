/** Source-bound electrical additions during an already approved routing stage. */
import fs from 'node:fs';
import path from 'node:path';
import {ProtocolError,sha256,stableStringify} from './protocol.mjs';
import {assertNoPendingWrites,requireState,geometryHash,physicalHash,writeState,writeJson,appendOperation,taskDirs,readOperations} from './task.mjs';
import {withWriterLease,readSession,closeWriterSession} from './session.mjs';
import {readBoard} from './observe.mjs';
import {saveProject} from './journal.mjs';
import {readBoundNative} from './finishing.mjs';
import {routingPermission,layoutFingerprint,reviewFilesCurrent} from './stages.mjs';
import {confirmedSessionClose} from './cold-audit.mjs';
import {projectFiles} from './versions.mjs';
import {sourceDigest} from './source-digest.mjs';
import {projectCircuit,bindNativeLayoutOutline,verifyNativePlacementGeometry} from './layout.mjs';
import {verifyProjectConstraints} from '../workflow/lib/project-constraints.mjs';
import {buildRules} from './guard.mjs';
import {bindFanoutRules} from './fanout.mjs';
import {bindRequiredRoutingRules} from './required-routing.mjs';
import {adoptedExistingCopperChecks} from './adopted-review.mjs';
import {adoptedSignalNeckRevision} from './adopted-rework.mjs';
import {adoptedElectricalRevision} from './adopted-electrical.mjs';
import {buildRequiredPcbPolicy} from '../scripts/pcb-required-quality.mjs';
const need=(ok,message)=>{if(!ok)throw new ProtocolError('CONSTRAINT_VIOLATION',message);};
const hash=file=>sha256(fs.readFileSync(file));
const same=(a,b)=>stableStringify(a)===stableStringify(b);

/** Add missing ground/finish configuration while preserving every prior electrical rule. */
export function routingSupportRevision(constraints,source,board,request){
 const next=structuredClone(constraints),pcb=next.pcb||next,old=constraints.pcb||constraints;
 const prior=buildRequiredPcbPolicy({...source,pcb:old});need(prior.ok,'Prior required routing contract invalid');
 need(request.schema==='pcb-routing-support-revision/v1'&&Object.keys(request).every(k=>[
  'schema','observedRevision','expectedGeometryHash','expectedConstraintsSha256','approvedBy','source',
  'groundPour','groundNets','gndByPour','groundAccess','finishing'].includes(k)),'Exact routing support fields required');
 const layers=board.copperLayers===2?[1,2]:board.copperLayers===4?[1,2,15,16]:null;
 const fields=['groundPour','groundNets','gndByPour','groundAccess','finishing'].filter(k=>Object.hasOwn(request,k));
 need(layers&&fields.length>0,'Explicit supported copper layers and additions required');
 for(const key of fields)need(!Object.hasOwn(old,key)||same(old[key],request[key]),'Cannot overwrite existing routing support: '+key);
 if(request.groundPour!==undefined){
  const g=request.groundPour;
  need(prior.ground.mode==='pour-only'&&prior.ground.nets.length===1&&request.gndByPour===true
   &&same(request.groundNets,prior.ground.nets),'Ground support must preserve the existing single pour-only ground');
  need(g&&typeof g==='object'&&!Array.isArray(g)&&Object.keys(g).every(k=>[
   'net','layers','insetMil','viaDiameterMil','viaHoleMil','accessWidthMil','minExtensionMil','maxExtensionMil','stepMil','accessVias','inPadVias'].includes(k))
   &&g.net===prior.ground.nets[0]&&Array.isArray(g.layers)&&same([...g.layers].sort((a,b)=>a-b),[...layers].sort((a,b)=>a-b)),'All actual ground copper layers required');
  need(['insetMil','viaDiameterMil','viaHoleMil','accessWidthMil','minExtensionMil','maxExtensionMil','stepMil'].every(k=>Number.isFinite(g[k])&&g[k]>0)
   &&g.insetMil>=(Number(old.edgeClearanceMil)||20)&&g.viaDiameterMil>g.viaHoleMil
   &&g.accessWidthMil>=(Number(old.signalWidthMil)||8)&&g.maxExtensionMil>=g.minExtensionMil&&g.maxExtensionMil/g.stepMil<=100
   &&['auto','none'].includes(g.accessVias)&&g.inPadVias===undefined,'Bounded native ground geometry required');
  need(request.groundAccess===undefined||request.groundAccess===false&&g.accessVias==='none'&&!old.groundAccess&&!old.groundPour,
   'Only an explicit no-automatic-access initial pour configuration may disable absent reservations');
  const vr=board.nativeViaRules;
  need(vr?.supported===true&&g.viaDiameterMil>=vr.diameterMinMil&&g.viaDiameterMil<=vr.diameterMaxMil
   &&g.viaHoleMil>=vr.holeMinMil&&g.viaHoleMil<=vr.holeMaxMil,'Ground via dimensions must satisfy current native rules');
 }else need(request.groundNets===undefined&&request.gndByPour===undefined&&request.groundAccess===undefined,'Ground strategy cannot change without its complete configuration');
 if(request.finishing!==undefined){const f=request.finishing;
  need(f&&typeof f==='object'&&!Array.isArray(f)&&Object.keys(f).sort().join(',')==='maxFills,teardrops'
   &&f.teardrops===true&&Number.isInteger(f.maxFills)&&f.maxFills>=1&&f.maxFills<=512,'Finite explicit teardrop finishing required');}
 for(const key of fields)pcb[key]=structuredClone(request[key]);
 const after=buildRequiredPcbPolicy({...source,pcb});need(after.ok&&same(prior.roles,after.roles)&&same(prior.routeWidths,after.routeWidths)
  &&same(prior.ground,after.ground),'Routing support cannot change ground identity, roles or widths');
 bindRequiredRoutingRules(board,buildRules(next),{...source,pcb});return next;
}
const revisedInput=(constraints,source,board,request)=>request.schema==='pcb-routing-support-revision/v1'
 ?routingSupportRevision(constraints,source,board,request):request.schema==='pcb-adopted-signal-neck-revision/v1'
 ?adoptedSignalNeckRevision(constraints,source,request):adoptedElectricalRevision(constraints,source,board,request);

export function routingInputPreconditions(state,board,constraints,request){
 need(state.lastSavedRevision===state.revision&&board.readIntegrity?.complete===true
  &&geometryHash(board)===state.geometryHash&&routingPermission(state,board,constraints).allowed,
 'Current saved and approved routing geometry required');
 need(!state.workflow.currentReview.diagnosticException&&!state.workflow.currentReview.diagnosticThicknessAcceptance
  &&!(constraints.pcb||constraints).boardThickness,'Diagnostic and explicit thickness reviews require their cold review lifecycle');
 const neck=request?.schema==='pcb-adopted-signal-neck-revision/v1';
 const support=request?.schema==='pcb-routing-support-revision/v1';
 need((support||neck||request?.schema==='pcb-adopted-electrical-revision/v1')&&request.observedRevision===state.revision
  &&request.expectedGeometryHash===state.geometryHash&&request.expectedConstraintsSha256===state.bindings.constraintsSha256
  &&request.approvedBy==='agent-under-user-delegation'&&typeof request.source==='string'&&request.source.length>=20
  &&Object.keys(request).every(k=>['schema','observedRevision','expectedGeometryHash','expectedConstraintsSha256','approvedBy','source',
   ...(support?['groundPour','groundNets','gndByPour','groundAccess','finishing']:neck?['signalNeckExceptions','electricalEvidence']:['netRoles','powerNets','powerNeckAdditions','groundNeckExceptions','netWidths','electricalEvidence'])].includes(k)),
 'Exact delegated electrical additions required');
 return {review:structuredClone(state.workflow.currentReview),approval:structuredClone(state.workflow.routingApproval)};
}
function readRoutingInputReviewEvidence(review){
 const binding=review.routingElectrical;need(binding?.evidence&&hash(binding.evidence)===binding.sha256,'Electrical review evidence changed');
 return JSON.parse(fs.readFileSync(binding.evidence,'utf8'));
}
function verifyRoutingInputEvidence(state,review,board,constraints,e,taskId=e.taskId){
 const binding=review.routingElectrical,p=e.routingInput;
 need(e.schema==='pcb-adopted-input-revision-evidence/v1'&&p?.schema==='pcb-routing-input-review-proof/v1'&&p.ok===true
  &&e.taskId===taskId&&p.taskId===taskId&&p.revision===state.revision&&review.revision===state.revision&&p.geometryHash===state.geometryHash
  &&p.physicalHash===physicalHash(e.board)&&physicalHash(e.board,{nativePrecision:true,canonicalAngles:true})
   ===physicalHash(board,{nativePrecision:true,canonicalAngles:true})&&geometryHash(board)===state.geometryHash
  &&e.budgetUnchanged===true&&e.nativeWriteDispatched===false&&p.budgetUnchanged===true&&p.nativeWriteDispatched===false
  &&e.beforeHash===sha256(e.beforeText)&&e.afterHash===sha256(e.afterText)&&e.afterHash===state.bindings.constraintsSha256
  &&same(JSON.parse(e.afterText),constraints)&&p.nativeSha256===e.nativeSha256&&p.nativeSha256===hash(p.nativeFile)
  &&same(e.projectFiles,projectFiles(state.bindings.targetDir)),'Electrical review is stale or incomplete');
 const row=readOperations(taskId).filter(o=>o.kind==='adopted-input-revision').at(-1);
 need(row?.committedRevision===state.revision&&row.observedRevision===e.request.observedRevision
  &&row.beforeHash===e.beforeHash&&row.afterHash===e.afterHash&&path.basename(binding.evidence)===row.evidence
  &&row.nativeWriteDispatched===false&&typeof p.writerSessionId==='string'&&p.writerSessionId.length>0
  &&confirmedSessionClose(p.writerSessionClose,p.writerSessionId),
 'Electrical review ledger or writer closure differs');
 const prior={...state,revision:state.revision-1,lastSavedRevision:state.revision-1,bindings:{...state.bindings,constraintsSha256:e.beforeHash},
  workflow:{...state.workflow,stage:'ROUTING',currentReview:p.parent.review,routingApproval:p.parent.approval}};
 routingInputPreconditions(prior,board,JSON.parse(e.beforeText),e.request);
 const source=projectCircuit(taskId,JSON.parse(e.beforeText),{layoutOnly:true});
 const next=revisedInput(JSON.parse(e.beforeText),source,board,e.request);
 need(same(next,constraints)&&p.geometry?.ok===true&&p.project?.ok===true&&p.copper?.ok===true
  &&review.layout?.status==='PASS'&&review.project?.status==='PASS','Electrical review requirements differ');
 const {raw,file}=readBoundNative(taskId,board),circuit={...source,pcb:{...(constraints.pcb||constraints),layoutOnly:true,authoringMode:state.authoringMode}};
 need(path.resolve(file)===path.resolve(p.nativeFile),'Electrical review native file differs');
 const bound=bindNativeLayoutOutline({...raw,nativeStackup:board.nativeStackup??raw.nativeStackup},circuit,board);
 need(verifyNativePlacementGeometry(bound.raw,bound.circuit,{allowExistingCopper:true}).ok
  &&verifyProjectConstraints(bound.raw,bound.circuit).ok
  &&adoptedExistingCopperChecks(board,bindRequiredRoutingRules(board,bindFanoutRules(board,buildRules(circuit),raw,circuit),circuit)).ok,
 'Electrical review current strict checks failed');
 return true;
}
export function verifyRoutingInputReview(state,review,board,constraints){
 return verifyRoutingInputEvidence(state,review,board,constraints,readRoutingInputReviewEvidence(review));
}

/** Verify the frozen electrical input transaction before using its complete saved board for repair only. */
export function pendingRoutingInputReworkBaseline({taskId,state,request,constraints}){
 const w=state.workflow,r=w?.currentReview,b=r?.routingElectrical,revision=state.adoptedInputRevision;
 need(w?.stage==='AWAITING_LAYOUT_REVIEW'&&w.reviewRequired===true&&w.routingApproval===null&&r?.revision===state.revision
  &&b?.evidence&&request?.baselineEvidence?.path===b.evidence&&request.baselineEvidence.sha256===b.sha256
  &&r.schema==='pcb-layout-review/v1'&&same(r.bindings,state.bindings)&&r.workingProjectPath===state.bindings.projectPath
  &&revision?.evidence===path.basename(b.evidence)&&reviewFilesCurrent(r),'Pending electrical repair requires the current review and transaction');
 const self=r.files.filter(f=>f.path===r.coordinatesPath);
 need(self.length===1&&hash(r.coordinatesPath)===self[0].sha256,'Electrical review document changed');
 const {board,...document}=JSON.parse(fs.readFileSync(r.coordinatesPath,'utf8'));
 const e=readRoutingInputReviewEvidence(r);
 need(same({...document,files:[...document.files,self[0]]},r)&&geometryHash(board)===state.geometryHash
  &&r.layoutFingerprint===layoutFingerprint(board)&&r.parentReviewId===e.routingInput?.parent?.review?.reviewId
  &&physicalHash(board)===physicalHash(e.board)&&revision.at===e.at&&revision.beforeHash===e.beforeHash&&revision.afterHash===e.afterHash,
 'Electrical review document and transaction differ');
 verifyRoutingInputEvidence(state,r,e.board,constraints,e,taskId);
 return e;
}

export async function reviseRoutingInput({taskId,paths,constraints,request}){return withWriterLease(taskId,async()=>{
 assertNoPendingWrites(taskId);const state=requireState(taskId);
 need(hash(paths.constraints)===state.bindings.constraintsSha256&&hash(paths.netlist)===state.bindings.netlistSha256
  &&sourceDigest(paths.source)===state.bindings.sourceHash,'Routing source bindings changed');
 const actual=await readBoard(taskId);need(actual.ok,'Current board unreadable');
 const parent=routingInputPreconditions(state,actual.board,constraints,request);
 const source=projectCircuit(taskId,constraints,{layoutOnly:true});
 const next=revisedInput(constraints,source,actual.board,request);
 const saved=await saveProject(taskId,{reason:'routing-electrical-input-revision'});need(saved.ok,'Routing input save failed');
 const current=await readBoard(taskId);need(current.ok&&geometryHash(current.board)===state.geometryHash,'Board changed during save');
 const board=current.board,{raw,file:nativeFile}=readBoundNative(taskId,board);
 const circuit={...source,pcb:{...(next.pcb||next),layoutOnly:true,authoringMode:state.authoringMode}};
 const bound=bindNativeLayoutOutline({...raw,nativeStackup:board.nativeStackup??raw.nativeStackup},circuit,board);
 const geometry=verifyNativePlacementGeometry(bound.raw,bound.circuit,{allowExistingCopper:true});
 const project=verifyProjectConstraints(bound.raw,bound.circuit);
 const copper=adoptedExistingCopperChecks(board,bindRequiredRoutingRules(board,bindFanoutRules(board,buildRules(circuit),raw,circuit),circuit));
 need(geometry.ok&&project.ok&&copper.ok,'Revised input fails strict current layout, project or copper checks');
 const files=projectFiles(state.bindings.targetDir),nativeSha256=hash(nativeFile),writer=readSession(taskId);
 const close=await closeWriterSession(taskId);
 if(!close.ok)writeState(taskId,{...requireState(taskId),status:'RECOVERY_REQUIRED'});
 need(close.ok&&readSession(taskId)?.closedOk===true&&readSession(taskId)?.closedAt,'Writer close not confirmed');
 need(same(files,projectFiles(state.bindings.targetDir))&&hash(nativeFile)===nativeSha256,'Saved project changed at close');
 const beforeText=fs.readFileSync(paths.constraints,'utf8'),afterText=JSON.stringify(next,null,2),beforeHash=sha256(beforeText),afterHash=sha256(afterText);
 const at=new Date().toISOString(),evidence='routing-input-revision-'+Date.now()+'.json',file=path.join(taskDirs(taskId).evidenceDir,evidence);
 const proof={schema:'pcb-routing-input-review-proof/v1',ok:true,taskId,revision:state.revision+1,geometryHash:state.geometryHash,
  physicalHash:physicalHash(board),parent,geometry,project,copper,nativeFile,nativeSha256,writerSessionId:writer.sessionId,
  writerSessionClose:close,budgetUnchanged:true,nativeWriteDispatched:false};
 writeJson(file,{schema:'pcb-adopted-input-revision-evidence/v1',at,taskId,request,beforeText,afterText,beforeHash,afterHash,
  projectFiles:files,nativeSha256,budgetUnchanged:true,nativeWriteDispatched:false,board,routingInput:proof});
 const reviewId='routing-electrical-'+Date.now(),reviewFile=path.join(taskDirs(taskId).evidenceDir,reviewId+'.json');
 const bindings={...state.bindings,constraintsSha256:afterHash};
 const review={schema:'pcb-layout-review/v1',reviewId,revision:state.revision+1,at,layoutFingerprint:layoutFingerprint(board),bindings,
  projectPath:state.bindings.projectPath,workingProjectPath:state.bindings.projectPath,coordinatesPath:reviewFile,
  parentReviewId:parent.review.reviewId,coldOpenConsistent:false,nativeDrcGate:{ok:false,status:'NOT_VERIFIED'},
  layout:{status:'PASS',geometry},project:{status:'PASS',project},routingElectrical:{evidence:file,sha256:hash(file)},
  notVerified:['FINAL_COLD_OPEN','FINAL_NATIVE_DRC','ROUTING','CURRENT_CAPACITY','MANUFACTURING'],board,
  files:[...parent.review.files,{path:file,sha256:hash(file)}]};
 writeJson(reviewFile,review);const stateReview={...review};delete stateReview.board;
 stateReview.files=[...review.files,{path:reviewFile,sha256:hash(reviewFile)}];
 let sealed=false;try{
  writeJson(paths.constraints,next);need(hash(paths.constraints)===afterHash,'Input serialization differs');
  writeState(taskId,{...requireState(taskId),revision:state.revision+1,lastSavedRevision:state.revision+1,bindings,
   workflow:{...state.workflow,stage:'AWAITING_LAYOUT_REVIEW',currentReview:stateReview,routingApproval:null},
   adoptedInputRevision:{at,evidence,beforeHash,afterHash}});sealed=true;
  appendOperation(taskId,{kind:'adopted-input-revision',at,observedRevision:state.revision,committedRevision:state.revision+1,
   evidence,beforeHash,afterHash,nativeWriteDispatched:false});
 }catch(error){if(!sealed)fs.writeFileSync(paths.constraints,beforeText);throw error;}
 return {ok:true,status:'AWAITING_LAYOUT_REVIEW',revision:state.revision+1,reviewId,coordinatesPath:reviewFile,
  evidence,nativeWriteDispatched:false,budgetUnchanged:true,finalStatus:'NOT_VERIFIED'};
});}
