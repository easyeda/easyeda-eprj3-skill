/** Explicit, cold-audited continuation of an unchanged diagnostic board for bounded repairs. */
import fs from 'node:fs';
import path from 'node:path';
import {ProtocolError,sha256,stableStringify} from './protocol.mjs';
import {geometryHash,physicalHash} from './task.mjs';
import {layoutFingerprint,reviewFilesCurrent,reviewLayoutCurrent,routingPermission} from './stages.mjs';
import {completeColdAudit,confirmedSessionClose} from './cold-audit.mjs';
import {diagnosticThicknessRoutingDeclaration,diagnosticThicknessRoutingBinding,
  diagnosticThicknessReview,verifyDiagnosticThicknessRepresentation} from './diagnostic-thickness-routing.mjs';
import {diagnosticReviewAcceptance} from './review.mjs';
import {nativeMatchesBoard} from './finishing.mjs';
import {nativePcbGeometry} from '../scripts/pcb-native-geometry.mjs';
import {nativeDiagnosticDesignHash} from './diagnostic-routing.mjs';
import {isolateProjectDocuments} from '../scripts/p2-lib.mjs';
import {resolveProjectSource} from '../../../scripts/from-project.mjs';
import {projectFiles} from './versions.mjs';
import {validLocalRepairLimits} from './local-limits.mjs';

const fail=(message,code='CONSTRAINT_VIOLATION',detail)=>{throw new ProtocolError(code,message,detail);};
const need=(ok,message,code)=>{if(!ok)fail(message,code);};
const same=(a,b)=>stableStringify(a)===stableStringify(b);
const hash=file=>sha256(fs.readFileSync(file));
const read=file=>JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
const bound=file=>({path:path.resolve(file),sha256:hash(file)});
const physical=board=>physicalHash(board,{nativePrecision:true,canonicalAngles:true});
const write=(file,value)=>fs.writeFileSync(file,JSON.stringify(value,null,2)+'\n',{flag:'wx'});
const keys=(object,names)=>object&&typeof object==='object'&&!Array.isArray(object)
  &&Object.keys(object).sort().join(',')===names.slice().sort().join(',');

function verifyBound(ref){
  need(keys(ref,['path','sha256'])&&typeof ref.path==='string'&&path.isAbsolute(ref.path)
    &&/^[a-f0-9]{64}$/.test(ref.sha256)&&fs.existsSync(ref.path)&&hash(ref.path)===ref.sha256,
  'Diagnostic repair evidence is missing or its hash changed');
  return ref.path;
}
const readBound=ref=>read(verifyBound(ref));
function diagnosticMap(pcb){
  const config=pcb.diagnosticRouting;
  if(!config?.documentUuidMapPath)return [];
  const value=readBound({path:config.documentUuidMapPath,sha256:config.documentUuidMapSha256});
  return value.pairs||value;
}
function validateLimits(limits){
  need(validLocalRepairLimits(limits),'Diagnostic repair needs finite explicit repair limits and paired via budgets');
}

export function prepareDiagnosticRepairBranch({parentState,parentTaskId,childTaskId,constraints,limits,authorizationFile}){
  validateLimits(limits);
  need(parentState&&parentState.status!=='RECOVERY_REQUIRED'&&parentState.authoringMode==='ai-single-object'
    &&parentState.workflow?.stage==='ROUTING'&&parentState.workflow.routingApproval?.approved===true,
  'Diagnostic repair requires a settled, approved single-object diagnostic parent');
  const review=parentState.workflow.currentReview,approval=parentState.workflow.routingApproval;
  need(review?.schema==='pcb-layout-review/v1'&&reviewFilesCurrent(review)&&approval.reviewId===review.reviewId
    &&approval.layoutFingerprint===review.layoutFingerprint,'Diagnostic repair requires the unchanged original layout review');
  need(typeof childTaskId==='string'&&childTaskId!==parentTaskId,'Diagnostic repair requires a new taskId');
  const pcb=constraints.pcb||constraints,parent=diagnosticThicknessRoutingBinding(pcb,parentState,{taskId:parentTaskId});
  need(parent&&pcb.diagnosticRouting&&approval.diagnosticThicknessAuthorizationSha256===parent.authorizationSha256,
    'Diagnostic repair requires current explicit thickness and DRC diagnostic scope');
  need(typeof authorizationFile==='string'&&path.isAbsolute(authorizationFile)&&fs.existsSync(authorizationFile),
    'Diagnostic repair requires an explicit authorization file');
  const authorization=read(authorizationFile),from=authorization.continuationFrom;
  need(keys(from,['taskId','revision','reviewId','geometryHash','constraintsSha256','authorizationFile','authorizationSha256','repairLimitsSha256'])
    &&from.taskId===parentTaskId&&from.revision===parentState.revision&&from.reviewId===review.reviewId
    &&from.geometryHash===parentState.geometryHash&&from.constraintsSha256===parentState.bindings.constraintsSha256
    &&typeof from.authorizationFile==='string'&&path.resolve(from.authorizationFile)===path.resolve(parent.authorizationFile)
    &&from.authorizationSha256===parent.authorizationSha256&&from.repairLimitsSha256===sha256(stableStringify(limits)),
  'Diagnostic repair authorization does not bind this exact parent, review, inputs and limits');
  const child=structuredClone(constraints),next=child.pcb||child;
  next.localRepair=structuredClone(limits);
  next.diagnosticThicknessRouting={authorizationFile,authorizationSha256:hash(authorizationFile)};
  const binding=diagnosticThicknessRoutingDeclaration(next,{taskId:childTaskId});
  need(binding.source===parent.source&&same(binding.boardThickness,parent.boardThickness)
    &&same(binding.failedThicknessEvidence,parent.failedThicknessEvidence)
    &&same(binding.representationEvidence,parent.representationEvidence),
  'Diagnostic repair must preserve the exact original thickness failure and representation scope');
  return {constraints:child,binding,authorization:bound(authorizationFile),parentBinding:parent,
    parentTaskId,childTaskId,limits:structuredClone(limits),parentConstraints:structuredClone(constraints)};
}

function completeBoard(state,board,raw){
  need(board?.readIntegrity?.complete===true&&geometryHash(board)===state.geometryHash
    &&nativeMatchesBoard(raw,board),'Diagnostic repair native board differs from its registered complete readback','READBACK_MISMATCH');
  need(!board.pours?.length&&!board.solidFills?.length,'Diagnostic repair is limited to boards without POUR/FILL');
  need(reviewLayoutCurrent(state.workflow?.currentReview,board),'Diagnostic repair cannot adopt changed component, pad or stackup geometry');
}

function unchangedProjectFiles(saved,current,nativeFile){
  const index=files=>{
    need(Array.isArray(files)&&files.length>0,'Diagnostic repair needs a complete project file manifest','READBACK_MISMATCH');
    const result=new Map();
    for(const entry of files){
      need(typeof entry?.path==='string'&&path.isAbsolute(entry.path)&&/^[a-f0-9]{64}$/.test(entry.sha256)
        &&!result.has(path.resolve(entry.path)),'Diagnostic repair file manifest is invalid','READBACK_MISMATCH');
      result.set(path.resolve(entry.path),entry.sha256);
    }
    return result;
  };
  const before=index(saved),after=index(current),active=path.resolve(nativeFile);
  need(before.has(active)&&after.has(active)&&before.size===after.size
    &&[...before].every(([file,digest])=>after.has(file)&&(file===active||after.get(file)===digest)),
  'Diagnostic repair project file set or non-PCB bytes changed during the cold lifecycle','READBACK_MISMATCH');
}

/** The caller provides the same official session/save/read wrappers used by the normal review path. */
export async function auditDiagnosticRepairLifecycle({taskId,state,constraints,io,requirePermission=true,expectedBoard}){
  const lifecycle={schema:'pcb-diagnostic-repair-cold-audit/v1',taskId,revision:state.revision,
    geometryHash:state.geometryHash,constraintsSha256:state.bindings.constraintsSha256,at:new Date().toISOString(),steps:[]};
  let writerId,writerCloseAttempted=false,result,frozen,saveUncertain=false;
  const closeWriter=async()=>{
    writerCloseAttempted=true;
    try{lifecycle.writerSessionClose=await io.close();}
    catch(error){lifecycle.writerSessionClose={ok:false,message:String(error.message||error)};}
    const ok=confirmedSessionClose(lifecycle.writerSessionClose,writerId);
    lifecycle.steps.push({step:'close-writer',ok});return ok;
  };
  try{
    const opened=await io.open();writerId=opened?.sessionId;
    need(opened?.ok&&writerId,'Cannot open diagnostic repair writer','SESSION_LOST');
    const before=await io.read();need(before?.ok,'Cannot read diagnostic repair writer','READBACK_MISMATCH');
    lifecycle.beforeBoard=before.board;
    need(before.board?.readIntegrity?.complete===true&&geometryHash(before.board)===state.geometryHash,
      'Diagnostic repair writer geometry is incomplete or stale','READBACK_MISMATCH');
    if(expectedBoard)need(physical(before.board)===physical(expectedBoard),'Diagnostic repair copy changed before cold audit','READBACK_MISMATCH');
    if(requirePermission)need(routingPermission(state,before.board,constraints).allowed,'Parent diagnostic routing permission is no longer current');
    saveUncertain=true;
    const saved=await io.save();need(saved?.ok,'Diagnostic repair save was not confirmed','RECOVERY_REQUIRED');
    saveUncertain=false;
    lifecycle.steps.push({step:'save',ok:true});
    const initial=io.bound(before.board);completeBoard(state,before.board,initial.raw);
    lifecycle.savedFiles=await io.files();unchangedProjectFiles(lifecycle.savedFiles,lifecycle.savedFiles,initial.file);
    const savedNativeSha256=hash(initial.file),map=diagnosticMap(constraints.pcb||constraints);
    const savedDesign=nativeDiagnosticDesignHash(initial.raw,{documentUuidMap:map});
    if(!await closeWriter())fail('Diagnostic repair writer close was not confirmed','RECOVERY_REQUIRED');
    result=await completeColdAudit({previousSessionId:writerId,open:io.open,
      recoverOpenedSession:io.session,close:async()=>{
        const closed=await io.close();lifecycle.steps.push({step:'close-cold-audit',ok:confirmedSessionClose(closed,closed?.sessionId)});return closed;
      },
      audit:async()=>{
        const actual=await io.read();need(actual?.ok,'Cannot cold-read diagnostic repair board','READBACK_MISMATCH');
        const {raw,file}=io.bound(actual.board);completeBoard(state,actual.board,raw);
        need(physical(actual.board)===physical(before.board)
          &&nativeDiagnosticDesignHash(raw,{documentUuidMap:map})===savedDesign,
        'Diagnostic repair cold geometry or protected native design changed','READBACK_MISMATCH');
        const strict=await io.verify(actual.board,raw,file);
        const diagnostic=diagnosticReviewAcceptance({board:actual.board,raw,constraints,nativeFile:file});
        need(diagnostic.diagnosticAcceptance?.ok===true&&diagnostic.diagnosticAcceptance.routingAllowed===true,
          'Diagnostic repair DRC differs from the exact authorized exception');
        const diagnosticThicknessAcceptance=diagnosticThicknessReview({pcb:constraints.pcb||constraints,state,taskId,
          board:actual.board,raw,layout:strict.layout,project:strict.project,diagnosticAcceptance:diagnostic.diagnosticAcceptance});
        need(diagnosticThicknessAcceptance?.ok===true,'Diagnostic repair thickness or another project hard check is not eligible');
        const coldNativeSha256=hash(file);
        lifecycle.coldFiles=await io.files();unchangedProjectFiles(lifecycle.savedFiles,lifecycle.coldFiles,file);
        const coldProof={savedNativeSha256,coldNativeSha256,exactNativeConsistent:savedNativeSha256===coldNativeSha256,
          sameComponents:true,bothNativeReadbacksBound:true};
        frozen={file,sha256:coldNativeSha256,board:actual.board};
        return {ok:true,board:actual.board,layout:strict.layout,project:strict.project,...diagnostic,
          nativeDrcGate:diagnostic.diagnosticException.nativeDrcGate,diagnosticThicknessAcceptance,coldProof};
      },
      hashFiles:()=>{
        const current=io.bound(frozen.board),closedNativeSha256=hash(current.file);
        need(path.resolve(current.file)===path.resolve(frozen.file)&&closedNativeSha256===frozen.sha256,
          'Diagnostic repair native bytes changed when the cold session closed','READBACK_MISMATCH');
        lifecycle.steps.push({step:'post-close-native',ok:true});
        lifecycle.postCloseNative={file:current.file,coldNativeSha256:frozen.sha256,closedNativeSha256,sameFile:true};
        const closedFiles=io.files();
        return Promise.resolve(closedFiles).then(files=>{
          unchangedProjectFiles(lifecycle.savedFiles,files,current.file);
          unchangedProjectFiles(lifecycle.coldFiles,files,current.file);
          return files;
        });
      }});
  }catch(error){result={ok:false,code:saveUncertain?'RECOVERY_REQUIRED':error.code||'READBACK_MISMATCH',message:String(error.message||error),detail:error.detail};}
  finally{
    if(!writerId){const current=io.session?.();if(current?.sessionId&&!current.closedAt)writerId=current.sessionId;}
    if(writerId&&!writerCloseAttempted&&!await closeWriter())result={ok:false,code:'RECOVERY_REQUIRED',
      message:'Diagnostic repair audit failed and writer close was not confirmed',auditFailure:result};
  }
  if(!result?.ok)return {...lifecycle,...result};
  Object.assign(result.coldProof,{postCloseNativeSha256:lifecycle.postCloseNative.closedNativeSha256,postCloseNativeBound:true});
  return {...lifecycle,...result,pcbVerified:false,manufacturingAllowed:false,productionReady:false};
}

export function diagnosticRepairAuditFailureState(state,result){
  return result?.code==='RECOVERY_REQUIRED'?{...state,status:'RECOVERY_REQUIRED'}:state;
}

/** Reproduce copyAndIsolate exactly, including its native-document mapping, before accepting a child. */
export function verifyDiagnosticRepairCopy({parentProject,childProject,childTaskId,parentAudit,constraints}){
  const parent=resolveProjectSource(parentProject),child=resolveProjectSource(childProject);
  need(path.resolve(parent.dir)!==path.resolve(child.dir),'Diagnostic repair copy must use an independent directory');
  const isolated=isolateProjectDocuments(parent.manifest,childTaskId);
  need(same(isolated.manifest,child.manifest),'Diagnostic repair copy index is not the supported isolated manifest');
  need(same(projectFiles(parent.dir),parentAudit.deliveryFiles),'Parent files changed after the closed cold audit','READBACK_MISMATCH');
  const expected=new Set([path.resolve(child.index)]),files=[];
  const add=(target,source,bytes)=>{
    need(fs.existsSync(target)&&fs.readFileSync(target).equals(bytes),'Diagnostic repair copy bytes differ: '+path.relative(child.dir,target));
    expected.add(path.resolve(target));files.push({path:path.resolve(target),sha256:hash(target),sourcePath:source,sourceSha256:hash(source)});
  };
  add(child.index,parent.index,Buffer.from(JSON.stringify(isolated.manifest,null,2)));
  for(const source of parentAudit.deliveryFiles){
    const rel=path.relative(parent.dir,source.path);
    if(path.resolve(source.path)===path.resolve(parent.index)||/^(?:exports|reports)(?:[\\/]|$)/i.test(rel))continue;
    const bytes=fs.readFileSync(source.path),target=path.join(child.dir,rel);
    add(target,source.path,/\.(esch2|epcb2|ecfg|epan2|evar)$/i.test(rel)?Buffer.from(isolated.remap(bytes.toString('utf8'))):bytes);
  }
  const current=projectFiles(child.dir);
  need(current.length===expected.size&&current.every(f=>expected.has(path.resolve(f.path))),'Diagnostic repair copy has missing or additional files');
  const parentFile=parentAudit.postCloseNative.file,parentRaw=nativePcbGeometry(parentFile);
  const pcbIds=Object.values(child.manifest.profile.pcbs||{});
  need(pcbIds.length===1,'Diagnostic repair child needs one active PCB');
  const targetFile=files.find(f=>f.sourcePath===parentFile)?.path;
  need(targetFile,'Diagnostic repair copy is missing its active native PCB');
  const raw=nativePcbGeometry(targetFile),oldMap=diagnosticMap(constraints.pcb||constraints);
  const oldSources=new Map(oldMap.map(pair=>[pair.currentUuid,pair.sourceUuid]));
  const actualDocs=new Set(raw.docs.map(doc=>doc.meta?.uuid));
  const pairs=parentRaw.docs.map(doc=>doc.meta?.uuid).filter(Boolean).flatMap(source=>{
    const target=isolated.ids[source]??source,original=oldSources.get(source)??source;
    return actualDocs.has(target)&&original!==target?[{sourceUuid:original,currentUuid:target}]:[];
  });
  need(nativeDiagnosticDesignHash(parentRaw,{documentUuidMap:oldMap})===nativeDiagnosticDesignHash(raw,{documentUuidMap:pairs}),
    'Diagnostic repair protected design changed during document isolation');
  const board={...parentAudit.board,project:{...parentAudit.board.project,pcbUuid:pcbIds[0].uuid}};
  need(nativeMatchesBoard(raw,board),'Diagnostic repair isolated copper or component identities differ');
  return {schema:'pcb-diagnostic-repair-copy/v1',files,documentUuidMap:pairs,nativeFile:targetFile,board,
    parentNativeFile:parentFile,parentNativeSha256:hash(parentFile),childNativeSha256:hash(targetFile),
    protectedDesignHash:nativeDiagnosticDesignHash(raw,{documentUuidMap:pairs})};
}

export function sealDiagnosticRepairBranch({plan,parentState,parentAudit,parentAuditFile,copy,evidenceDir}){
  const stem='diagnostic-repair-'+plan.childTaskId;
  const parentSnapshot=path.join(evidenceDir,stem+'-parent-native.epcb2'),childSnapshot=path.join(evidenceDir,stem+'-copied-native.epcb2');
  for(const [source,target,expected] of [[copy.parentNativeFile,parentSnapshot,copy.parentNativeSha256],[copy.nativeFile,childSnapshot,copy.childNativeSha256]]){
    need(!fs.existsSync(target)&&hash(source)===expected,'Diagnostic repair native source changed before sealing');
    fs.copyFileSync(source,target,fs.constants.COPYFILE_EXCL);need(hash(target)===expected,'Diagnostic repair native snapshot failed');
  }
  const mapFile=path.join(evidenceDir,stem+'-uuid-map.json');
  write(mapFile,{schema:'pcb-diagnostic-repair-document-map/v1',pairs:copy.documentUuidMap});
  const constraints=structuredClone(plan.constraints),pcb=constraints.pcb||constraints;
  pcb.diagnosticRouting={...pcb.diagnosticRouting,documentUuidMapPath:mapFile,documentUuidMapSha256:hash(mapFile)};
  const file=path.join(evidenceDir,stem+'-branch.json');
  const proof={schema:'pcb-diagnostic-repair-branch/v1',parentTaskId:plan.parentTaskId,childTaskId:plan.childTaskId,
    parentRevision:parentState.revision,parentGeometryHash:parentState.geometryHash,limits:plan.limits,
    parentBindings:parentState.bindings,parentReview:parentState.workflow.currentReview,parentApproval:parentState.workflow.routingApproval,
    parentConstraints:plan.parentConstraints,authorization:plan.authorization,parentAudit:bound(parentAuditFile),
    parentNativeSnapshot:bound(parentSnapshot),copiedNativeSnapshot:bound(childSnapshot),documentMap:bound(mapFile),copy,
    childConstraints:constraints,childBinding:plan.binding,pcbVerified:false,manufacturingAllowed:false,productionReady:false};
  need(parentAudit.ok===true,'Cannot seal an unsuccessful diagnostic repair source');
  write(file,proof);
  return {constraints,binding:plan.binding,marker:{schema:'pcb-diagnostic-repair-branch-binding/v1',...bound(file),childTaskId:plan.childTaskId}};
}

export function carryDiagnosticRepairLayout({state,board,currentRaw,sourceRaw,sourceReviewBoard,priorConstraints,constraints,audit,auditFile}){
  const marker=state.diagnosticRepairBranch,proof=readBound(marker&&{path:marker.path,sha256:marker.sha256});
  need(proof.schema==='pcb-diagnostic-repair-branch/v1'&&proof.childTaskId===marker.childTaskId
    &&proof.childTaskId===state.bindings?.diagnosticThicknessRouting?.taskId&&proof.parentTaskId===state.branchedFrom?.taskId,
  'Diagnostic repair branch identity is inconsistent');
  const review=state.workflow?.currentReview,approved=state.workflow?.continuationApproval;
  need(review&&approved?.approved===true&&same(approved,proof.parentApproval)&&same(review,proof.parentReview)
    &&reviewFilesCurrent(review)&&reviewLayoutCurrent(review,sourceReviewBoard)
    &&nativeMatchesBoard(sourceRaw,sourceReviewBoard),'Diagnostic repair original pure-layout evidence changed');
  need(!sourceReviewBoard.lines?.length&&!sourceReviewBoard.vias?.length&&!sourceReviewBoard.pours?.length&&!sourceReviewBoard.solidFills?.length,
    'Diagnostic repair must retain an original pure-layout review');
  need(same(priorConstraints,proof.parentConstraints)&&same(constraints,proof.childConstraints),
    'Diagnostic repair constraints changed outside the explicitly sealed migration');
  const reconstructed=prepareDiagnosticRepairBranch({parentState:{status:'ACTIVE',authoringMode:'ai-single-object',revision:proof.parentRevision,
    geometryHash:proof.parentGeometryHash,bindings:proof.parentBindings,workflow:{stage:'ROUTING',currentReview:proof.parentReview,routingApproval:proof.parentApproval}},
    parentTaskId:proof.parentTaskId,childTaskId:proof.childTaskId,constraints:priorConstraints,limits:proof.limits,authorizationFile:proof.authorization.path});
  need(same(reconstructed.binding,proof.childBinding)&&same(reconstructed.authorization,proof.authorization),'Diagnostic repair authorization changed');
  readBound(proof.documentMap);verifyBound(proof.parentNativeSnapshot);verifyBound(proof.copiedNativeSnapshot);
  const parentAudit=readBound(proof.parentAudit),childAudit=readBound(bound(auditFile));
  need(same(childAudit,audit)&&audit?.schema==='pcb-diagnostic-repair-cold-audit/v1'&&audit.ok===true
    &&audit.taskId===proof.childTaskId&&audit.revision===state.revision&&audit.geometryHash===state.geometryHash
    &&audit.constraintsSha256===state.bindings.constraintsSha256&&physical(audit.board)===physical(board)
    &&physical(board)===physical(parentAudit.board),'Diagnostic repair current cold board does not reproduce the sealed parent');
  need(same(projectFiles(path.dirname(state.bindings.projectPath)),audit.deliveryFiles),
    'Diagnostic repair child project files changed after its closed cold audit','READBACK_MISMATCH');
  for(const value of [parentAudit,audit])need(value.ok===true&&confirmedSessionClose(value.writerSessionClose,value.writerSessionClose?.sessionId)
    &&confirmedSessionClose(value.coldSessionClose,value.coldSessionClose?.sessionId)
    &&value.writerSessionClose.sessionId!==value.coldSessionClose.sessionId&&value.coldProof?.bothNativeReadbacksBound===true
    &&value.coldProof.postCloseNativeBound===true,'Diagnostic repair requires confirmed independent closed cold lifecycles');
  const copied=nativePcbGeometry(proof.copiedNativeSnapshot.path),map=diagnosticMap(constraints.pcb||constraints);
  need(nativeMatchesBoard(currentRaw,board)&&nativeDiagnosticDesignHash(currentRaw,{documentUuidMap:map})===proof.copy.protectedDesignHash
    &&nativeDiagnosticDesignHash(copied,{documentUuidMap:map})===proof.copy.protectedDesignHash,
  'Diagnostic repair current protected native design differs from the exact isolated copy');
  verifyDiagnosticThicknessRepresentation(constraints.pcb||constraints,reconstructed.binding,{board,raw:currentRaw});
  need(audit.diagnosticAcceptance?.ok===true&&audit.diagnosticThicknessAcceptance?.ok===true
    &&same(audit.diagnosticThicknessAcceptance.binding,reconstructed.binding),'Diagnostic repair current diagnostics are not eligible');
  const files=[...review.files,bound(marker.path),proof.authorization,proof.documentMap,proof.parentAudit,
    proof.parentNativeSnapshot,proof.copiedNativeSnapshot,bound(auditFile)];
  return {...review,schema:'pcb-layout-continuation/v1',bindings:state.bindings,layoutFingerprint:layoutFingerprint(board),
    workingProjectPath:state.bindings.projectPath,originLayout:{reviewId:review.reviewId,coordinatesPath:review.coordinatesPath,
      sha256:hash(review.coordinatesPath),coldProof:review.coldProof,writerSessionClose:review.writerSessionClose,coldSessionClose:review.coldSessionClose},
    continuedFrom:{taskId:proof.parentTaskId,revision:proof.parentRevision,reviewId:review.reviewId,sourceCoordinatesPath:review.coordinatesPath,
      nativeGeometryEqual:true,diagnosticRepairBranch:{path:marker.path,sha256:marker.sha256},scope:'Unchanged reviewed layout and sealed diagnostic copper; local repairs require fresh approval'},
    layout:audit.layout,project:audit.project,nativeDrcGate:audit.nativeDrcGate,diagnosticException:audit.diagnosticException,
    diagnosticAcceptance:audit.diagnosticAcceptance,diagnosticBinding:audit.diagnosticBinding,diagnosticThicknessAcceptance:audit.diagnosticThicknessAcceptance,
    writerSessionClose:audit.writerSessionClose,coldSessionClose:audit.coldSessionClose,coldProof:audit.coldProof,
    coldOpenConsistent:true,deliveryFiles:audit.deliveryFiles,files,pcbVerified:false,manufacturingAllowed:false,productionReady:false};
}
