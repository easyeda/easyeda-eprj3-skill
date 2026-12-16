/** Controlled manufacturing export bound to a current, closed cold audit. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { sha256, stableStringify } from './protocol.mjs';
import { requireState, taskDirs, readOperations, unresolvedWrites, writeState, writeJson, appendOperation, physicalHash } from './task.mjs';
import { withWriterLease, readSession, openWriterSession, closeWriterSession } from './session.mjs';
import { completeColdAudit, confirmedSessionClose } from './cold-audit.mjs';
import { readBoard } from './observe.mjs';
import { invokeFileArgs } from '../workflow/lib/lceda.mjs';
import { readBoundNative, finishClearanceOptions } from './finishing.mjs';
import { loadIndependentNetlist, verifyFinalNetlists } from './final-netlist.mjs';
import { buildRequiredPcbPolicy, verifyRequiredPcbFile, objectHash } from '../scripts/pcb-required-quality.mjs';
import { manufacturingModel, verifyManufacturingFiles } from './manufacturing-files.mjs';
import {verifyBoardThickness,verifyBoardThicknessReceipt} from '../workflow/lib/board-thickness.mjs';
import {currentProjectFiles} from './project-manifest.mjs';
import {evaluatePcbCompletion,verifyCompletionRequiredQuality,completionVerifierIdentity} from './completion.mjs';
export {currentProjectFiles} from './project-manifest.mjs';

const need=(condition,message)=>{if(!condition)throw Error(message);};
const readJson=file=>JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
const fileHash=file=>sha256(fs.readFileSync(file));
const inside=(root,file)=>{const relative=path.relative(path.resolve(root),path.resolve(file));return relative!==''&&!relative.startsWith('..'+path.sep)&&relative!=='..'&&!path.isAbsolute(relative);};
const CODE=path.join(import.meta.dirname,'code','agent-manufacture.js');
const completionReceipt=final=>!!final&&(final.target!==undefined||!!final.completion||!!final.completionVerifier||final.finalStatus==='PCB_VERIFIED');

export function manufacturingPreflight({state,final,session,operations=[],inputsCurrent,filesCurrent,constraints={},requiredQuality}) {
  const checks=[];const add=(rule,condition,reason)=>checks.push({rule,status:condition?'PASS':'NOT_VERIFIED',...(condition?{}:{reason})});
  const diagnostic=state?.workflow?.currentReview?.diagnosticException||state?.workflow?.currentReview?.diagnosticAcceptance
    ||state?.workflow?.currentReview?.diagnosticBinding||state?.workflow?.routingApproval?.diagnosticExceptionHash
    ||(constraints.pcb||constraints).diagnosticRouting;
  add('DIAGNOSTIC_ROUTING_EXCLUDED',!diagnostic,'Active diagnostic routing exceptions prohibit manufacturing, including when later native DRC is zero');
  add('PLACEMENT_ONLY_EXCLUDED',!state?.bindings?.placementOnly&&!Object.hasOwn(constraints.pcb||constraints,'placementOnly'),'Placement-only tasks prohibit manufacturing');
  add('DIAGNOSTIC_THICKNESS_ROUTING_EXCLUDED',!state?.bindings?.diagnosticThicknessRouting&&!Object.hasOwn(constraints.pcb||constraints,'diagnosticThicknessRouting')
    &&!state?.workflow?.currentReview?.diagnosticThicknessAcceptance&&!state?.workflow?.routingApproval?.diagnosticThicknessAuthorizationSha256,
    'Diagnostic thickness-routing admission prohibits manufacturing');
  const pcbTarget=final?.target==='pcb'||final?.finalStatus==='PCB_VERIFIED';
  const completionTracked=completionReceipt(final);
  add('CURRENT_FINALIZE',final?.ok===true&&['PARTIAL_VERIFIED','PCB_VERIFIED'].includes(final.finalStatus)&&final.revision===state?.revision
    &&final.geometryHash===state?.geometryHash&&final.projectPath===state?.bindings?.projectPath,'Finalize is missing, stale, or not verified');
  if(completionTracked){
    const completion=evaluatePcbCompletion({target:pcbTarget?'pcb':'partial',final,state,constraints,operations,requiredQuality,inputsCurrent,filesCurrent});
    const identity=completionVerifierIdentity(),keys=['artifactSha256','inputSha256','contractSha256','policySha256','verifierSha256'];
    add('CURRENT_COMPLETION_VERIFIER',['partial','pcb'].includes(final.target)&&identity.stable===true
      &&stableStringify(final.completionVerifier)===stableStringify(identity),'Completion validator is missing, changed or has an invalid target');
    add('CURRENT_COLD_BINDING',requiredQuality?.inputsCurrent===true&&requiredQuality.filesCurrent===true&&requiredQuality.frozenNativeCurrent===true
      &&completion.checks.find(check=>check.rule==='COLD_SESSION_LIFECYCLE')?.status==='PASS',
      'Current input, native bytes or writer-to-cold lifecycle preservation is missing');
    if(pcbTarget)add('PCB_COMPLETION',final.target==='pcb'&&final.finalStatus==='PCB_VERIFIED'&&final.completion?.eligible===true&&completion.eligible===true
      &&identity.stable===true&&stableStringify(final.completionVerifier)===stableStringify(identity)
      &&requiredQuality?.ok===true&&final.requiredQuality?.ok===true
      &&keys.every(key=>typeof requiredQuality[key]==='string'&&requiredQuality[key]===final.requiredQuality[key]),
      'Current PCB completion, validator identity, or independently recomputed copper evidence did not pass');
  }
  add('CLOSED_COLD_SESSION',confirmedSessionClose(final?.coldSessionClose,final?.coldSessionClose?.sessionId)
    &&session?.closedOk===true&&!!session.closedAt,'Cold audit session is not confirmed closed');
  add('INPUT_HASHES',inputsCurrent===true,'Task inputs no longer match their bindings');
  add('PROJECT_HASHES',filesCurrent===true,'Native project files no longer match cold-audit hashes');
  add('SETTLED_ACTIONS',state?.status!=='RECOVERY_REQUIRED'&&unresolvedWrites(operations).length===0,'Native actions require reconciliation');
  add('ROUTING_AUTHORIZED',state?.workflow?.stage==='ROUTING'&&state.workflow.routingApproval?.approved===true,'Current task has no routing-stage approval');
  add('COLD_GEOMETRY',final?.coldOpenConsistent===true&&final.countsConsistent===true&&final.readIntegrity?.complete===true
    &&final.fingerprintPrecisionMil===.0001&&typeof final.afterPhysicalHash==='string'&&final.afterPhysicalHash===final.beforePhysicalHash,'Cold object readback is incomplete or inconsistent');
  add('NATIVE_DRC_ZERO',final?.drc?.checked===true&&final.drc.total===0&&Object.values(final.drc.byType||{}).every(n=>n===0),'Fresh native DRC must report zero errors');
  add('CONNECTED_NETS',final?.unfinished?.totals?.unconnected===0&&Array.isArray(final.unfinished.unconnectedNets)&&final.unfinished.unconnectedNets.length===0,'Unconnected nets remain');
  for(const name of ['INDEPENDENT_NETLIST','NET_TOPOLOGY_READBACK','COMPONENT_IDENTITY','PROJECT_CONSTRAINTS'])add(name,final?.checks?.[name]?.status==='PASS','Required cold check did not pass: '+name);
  if(Object.hasOwn(constraints.pcb||constraints,'boardThickness')){
    const receipt=verifyBoardThicknessReceipt(constraints.pcb||constraints,final?.checks?.PROJECT_CONSTRAINTS?.project?.checks);
    add('BOARD_THICKNESS',receipt.ok,
    'A current cold BOARD_THICKNESS proof for the exact declaration is required; legacy project PASS is insufficient');
  }
  add('ROUTING_GEOMETRY',final?.checks?.ROUTING_GEOMETRY?.ok===true,'Routing geometry did not pass');
  add('UNVERIFIED_CHECKS',Array.isArray(final?.notVerified)&&final.notVerified.length===0,'Finalize contains unverified checks');
  return {ok:checks.every(c=>c.status==='PASS'),checks,completionScope:completionTracked?'current-completion-receipt':'legacy-partial-cold-receipt'};
}

function boundEvidence(reference,directory,{taskId,revision,sessionId}) {
  need(reference&&typeof reference.path==='string'&&inside(directory,reference.path)&&fileHash(reference.path)===reference.sha256,'Missing or changed cold evidence');
  const value=readJson(reference.path);
  need(value.taskId===taskId&&value.revision===revision&&value.sessionId===sessionId,'Cold evidence binding differs');
  return value;
}

export async function runManufacturingSession({previousSessionId,expectedPhysicalHash,open,read,exportFiles,close,hashFiles,recoverOpenedSession}) {
  const result=await completeColdAudit({previousSessionId,open,close,hashFiles,recoverOpenedSession,audit:async opened=>{
    const actual=await read();need(actual?.ok===true&&actual.board.readIntegrity?.complete===true,'Export session PCB readback failed');
    need(physicalHash(actual.board,{nativePrecision:true})===expectedPhysicalHash,'Export session differs from the cold-audited PCB');
    const exported=await exportFiles(opened,actual.board);
    need(exported?.ok===true&&exported.value?.ok===true,'Official export failed: '+JSON.stringify(exported?.error||exported?.value?.error||{}));
    const after=await read();need(after?.ok===true&&after.board.readIntegrity?.complete===true
      &&physicalHash(after.board,{nativePrecision:true})===expectedPhysicalHash,'Export changed or lost PCB geometry');
    return {ok:true,nativeExport:exported.value};
  }});
  return {...result,exportSessionClose:result.coldSessionClose};
}

export async function manufactureTask(taskId,{task,paths,constraints={}}) {
  return withWriterLease(taskId,async()=>{
    const dirs=taskDirs(taskId),state=requireState(taskId),session=readSession(taskId);
    const exportId='manufacture-'+state.revision+'-'+Date.now()+'-'+crypto.randomBytes(4).toString('hex');
    const evidencePath=path.join(dirs.evidenceDir,exportId+'.json');
    let report={schema:'pcb-manufacturing-export/v1',taskId,revision:state.revision,exportId,ok:false,finalStatus:'NOT_VERIFIED',productionReady:false,
      at:new Date().toISOString(),projectPath:state.bindings?.projectPath,checks:{},pendingChecks:[]};
    try{
      const finalFile=path.join(dirs.evidenceDir,'finalize.json'),final=readJson(finalFile);
      let filesCurrent=false;try{currentProjectFiles(state.bindings.projectPath,final.deliveryFiles);filesCurrent=true;}catch(error){report.projectHashError=String(error.message||error);}
      const external=loadIndependentNetlist(task,state.bindings?.netlistSha256);
      const completionQuality=completionReceipt(final)?verifyCompletionRequiredQuality(taskId,final,constraints):undefined;
      const inputsCurrent=external.status==='BOUND'&&paths.constraints&&fileHash(paths.constraints)===state.bindings?.constraintsSha256
        &&(!completionReceipt(final)||completionQuality?.inputsCurrent===true);
      const preflight=manufacturingPreflight({state,final,session,operations:readOperations(taskId),inputsCurrent,filesCurrent,constraints,requiredQuality:completionQuality});
      report.checks.PREFLIGHT={status:preflight.ok?'PASS':'NOT_VERIFIED',checks:preflight.checks,completionScope:preflight.completionScope};need(preflight.ok,'Manufacturing prerequisites did not pass');
      const boardEvidence=boundEvidence(final.coldBoardEvidence,dirs.evidenceDir,{taskId,revision:state.revision,sessionId:final.coldSessionClose.sessionId});
      const netlistEvidence=boundEvidence(final.netlistEvidence,dirs.evidenceDir,{taskId,revision:state.revision,sessionId:final.coldSessionClose.sessionId});
      const board=boardEvidence.board;need(physicalHash(board,{nativePrecision:true})===final.afterPhysicalHash,'Cold board evidence hash differs');
      const sourceRoot=fs.statSync(paths.source).isDirectory()?paths.source:path.dirname(paths.source);
      need(path.resolve(sourceRoot)!==path.dirname(state.bindings.projectPath)&&!inside(sourceRoot,state.bindings.projectPath),'Manufacturing must not open the read-only source project');
      const netlistChecks=verifyFinalNetlists(taskId,board,netlistEvidence.exported);
      report.checks.CURRENT_NETLISTS={status:Object.values(netlistChecks).every(c=>c.status==='PASS')?'PASS':'NOT_VERIFIED',checks:netlistChecks};
      need(report.checks.CURRENT_NETLISTS.status==='PASS','Current netlist bindings did not pass');
      const {file:nativeFile,raw}=readBoundNative(taskId,board),circuit={pcb:constraints.pcb||constraints,nets:external.nets};
      const thickness=verifyBoardThickness(circuit.pcb,{...raw,nativeStackup:board.nativeStackup});
      if(thickness.configured)report.checks.BOARD_THICKNESS={status:thickness.ok?'PASS':'NOT_VERIFIED',checks:thickness.checks};
      need(thickness.ok,'Current cold nominal board thickness did not pass; a historical project receipt cannot replace this check');
      const cold={pcb:{drcPassed:true,drcCount:final.drc.total,copperLayers:board.copperLayers,
        ground:(board.pours||[]).map(p=>({net:p.net,layer:p.layerId,fillCount:p.fillCount}))}};
      const teardropOptions=finishClearanceOptions(constraints,{requireExplicitClearance:false});
      const required=verifyRequiredPcbFile(nativeFile,circuit,{cold,coldBinding:{pcbSha256:fileHash(nativeFile),coldEvidenceSha256:objectHash(cold),
        inputSha256:objectHash(circuit),contractSha256:objectHash(buildRequiredPcbPolicy(circuit))},
        teardropOptions});
      report.checks.REQUIRED_PCB_QUALITY={...required,teardropOptions};need(required.ok===true&&required.status==='PASS','Required native copper checks did not pass');
      if(required.contract.ground.nets.length)need(final.checks.GROUND_POUR_CONNECTIVITY?.status==='PASS','Ground connectivity has no current cold proof');
      const model=manufacturingModel(raw,board);
      const exportDir=path.join(path.dirname(state.bindings.projectPath),'exports',exportId);fs.mkdirSync(path.dirname(exportDir),{recursive:true});fs.mkdirSync(exportDir,{recursive:false});
      report={...report,exportDir,finalizeEvidence:{path:finalFile,sha256:fileHash(finalFile)},coldBoardEvidence:final.coldBoardEvidence,
        netlistEvidence:final.netlistEvidence,bindings:state.bindings,sourcePhysicalHash:final.afterPhysicalHash,
        pendingChecks:[...new Set([...(final.notRun||[]),...(final.notVerified||[]),'GERBER_FULL_COPPER_EQUIVALENCE','DRILL_PLATING_AND_STACKUP','MANUFACTURING_DFM'])]};
      const argsFile=path.join(dirs.evidenceDir,exportId+'-args.json');writeJson(argsFile,{exportId,exportDir,pcbUuid:model.pcbUuid});
      appendOperation(taskId,{kind:'manufacture-start',at:new Date().toISOString(),exportId,revision:state.revision,exportDir,finalizeSha256:report.finalizeEvidence.sha256});
      const execution=await runManufacturingSession({previousSessionId:session.sessionId,expectedPhysicalHash:final.afterPhysicalHash,
        open:()=>openWriterSession(taskId,state.bindings.projectPath),read:()=>readBoard(taskId,{slice:'all'}),
        exportFiles:opened=>invokeFileArgs(opened.sessionId,CODE,{argsFile,timeoutMs:300_000,label:'interactive/manufacture'}),
        close:()=>closeWriterSession(taskId),recoverOpenedSession:()=>readSession(taskId),
        hashFiles:()=>currentProjectFiles(state.bindings.projectPath,final.deliveryFiles)});
      report.execution=execution;
      if(execution.code==='RECOVERY_REQUIRED')writeState(taskId,{...requireState(taskId),status:'RECOVERY_REQUIRED'});
      need(execution.ok===true,'Export execution/close/hash proof failed: '+(execution.message||execution.code||'unknown'));
      const completion=readJson(path.join(exportDir,'export-finished.json'));
      need(completion.finished===true&&completion.ok===true&&completion.exportId===exportId&&completion.pcbUuid===model.pcbUuid,'Export completion receipt is missing or mismatched');
      const files=verifyManufacturingFiles(exportDir,model);Object.assign(report.checks,files.checks);report.manifest=files.manifest;
      need(stableStringify(completion.files.map(f=>({name:f.name,bytes:f.bytes})).sort((a,b)=>a.name.localeCompare(b.name)))
        ===stableStringify(files.manifest.map(f=>({name:f.name,bytes:f.bytes})).sort((a,b)=>a.name.localeCompare(b.name))),'Export receipt/file sizes differ');
      const exportedNetlists=verifyFinalNetlists(taskId,board,{...netlistEvidence.exported,pcbNetlist:fs.readFileSync(path.join(exportDir,'pcb-netlist.net'),'utf8')});
      report.checks.EXPORTED_NETLIST={status:Object.values(exportedNetlists).every(c=>c.status==='PASS')?'PASS':'NOT_VERIFIED',checks:exportedNetlists};
      report.ok=files.ok&&report.checks.EXPORTED_NETLIST.status==='PASS';
      report.finalStatus=report.ok?'MANUFACTURING_FILES_VERIFIED':'NOT_VERIFIED';
      report.note='Export content is checked within the stated scopes. This is not PCB_VERIFIED or production readiness; pending engineering checks remain required.';
    }catch(error){report.error=String(error.message||error);}
    writeJson(evidencePath,report);writeJson(path.join(dirs.evidenceDir,'manufacture.json'),{...report,evidencePath});
    appendOperation(taskId,{kind:'manufacture-result',at:new Date().toISOString(),exportId,revision:state.revision,ok:report.ok,finalStatus:report.finalStatus,evidencePath,sha256:fileHash(evidencePath)});
    return {...report,evidencePath};
  });
}

export function manufacturingStatus(taskId,state,{inputsCurrent=false,constraints={}}={}) {
  if(state?.bindings?.diagnosticThicknessRouting||Object.hasOwn(constraints.pcb||constraints,'diagnosticThicknessRouting')
    ||state?.workflow?.currentReview?.diagnosticThicknessAcceptance||state?.workflow?.routingApproval?.diagnosticThicknessAuthorizationSha256)
    return {status:'NOT_VERIFIED',productionReady:false,current:false,scope:'diagnostic-routing',reason:'Diagnostic thickness-routing admission prohibits manufacturing'};
  if(state?.bindings?.placementOnly||Object.hasOwn(constraints.pcb||constraints,'placementOnly'))
    return {status:'NOT_VERIFIED',productionReady:false,current:false,scope:'placement-only',reason:'Placement-only tasks prohibit manufacturing'};
  if(state?.workflow?.currentReview?.diagnosticException||state?.workflow?.currentReview?.diagnosticAcceptance
    ||state?.workflow?.currentReview?.diagnosticBinding||state?.workflow?.routingApproval?.diagnosticExceptionHash)
    return {status:'NOT_VERIFIED',productionReady:false,current:false,reason:'Active diagnostic routing exceptions prohibit manufacturing'};
  const file=path.join(taskDirs(taskId).evidenceDir,'manufacture.json');
  if(!fs.existsSync(file))return {status:'NOT_RUN',productionReady:false};
  let report;
  try{
    report=readJson(file);
    const operations=readOperations(taskId),record=[...operations].reverse().find(r=>r.kind==='manufacture-result'&&r.exportId===report.exportId);
    need(record&&record.evidencePath===report.evidencePath&&inside(taskDirs(taskId).evidenceDir,report.evidencePath)
      &&fileHash(report.evidencePath)===record.sha256,'Manufacturing evidence hash is missing or changed');
    const {evidencePath,...body}=report;need(stableStringify(body)===stableStringify(readJson(evidencePath)),'Manufacturing status differs from its evidence');
    need(report.ok===true&&report.taskId===taskId&&report.revision===state?.revision&&inputsCurrent===true,'Manufacturing report is failed, stale, or has changed inputs');
    if(Object.hasOwn(constraints.pcb||constraints,'boardThickness')){
      const thickness=report.checks?.BOARD_THICKNESS;
      need(thickness?.status==='PASS'&&verifyBoardThicknessReceipt(constraints.pcb||constraints,thickness.checks).ok,
      'Manufacturing report has no nominal-thickness proof for the exact current declaration');
    }
    const session=readSession(taskId);need(state.status!=='RECOVERY_REQUIRED'&&unresolvedWrites(operations).length===0
      &&session?.closedOk===true&&!!session.closedAt,'Task has an open or unsettled native session');
    need(report.projectPath===state.bindings?.projectPath,'Manufacturing project differs');
    need(fileHash(report.finalizeEvidence.path)===report.finalizeEvidence.sha256,'Bound finalize evidence changed');
    const final=readJson(report.finalizeEvidence.path);
    if(completionReceipt(final)){
      const requiredQuality=verifyCompletionRequiredQuality(taskId,final,constraints);
      const preflight=manufacturingPreflight({state,final,session,operations,inputsCurrent:inputsCurrent&&requiredQuality.inputsCurrent===true,filesCurrent:true,constraints,requiredQuality});
      need(preflight.ok,'Current completion evidence no longer passes manufacturing prerequisites');
    }
    currentProjectFiles(report.projectPath,report.execution.deliveryFiles);
    need(confirmedSessionClose(report.execution.exportSessionClose,report.execution.exportSessionClose?.sessionId),'Export session close is not proven');
    need(Array.isArray(report.manifest)&&stableStringify(report.manifest.map(f=>f.name).sort())===stableStringify(['gerber.zip','bom.csv','pnp.csv','pcb-netlist.net'].sort()),'Incomplete manufacturing manifest');
    for(const item of report.manifest){need(inside(report.exportDir,path.join(report.exportDir,item.name)),'Invalid export manifest path');
      const bytes=fs.readFileSync(path.join(report.exportDir,item.name));need(bytes.length===item.bytes&&sha256(bytes)===item.sha256,'Manufacturing file changed: '+item.name);}
    return {status:'MANUFACTURING_FILES_VERIFIED',productionReady:false,current:true,completionScope:completionReceipt(final)?'current-completion-receipt':'legacy-partial-cold-receipt',
      exportDir:report.exportDir,evidencePath:report.evidencePath,pendingChecks:report.pendingChecks};
  }catch(error){return {status:'NOT_VERIFIED',productionReady:false,current:false,exportDir:report?.exportDir,reason:String(error.message||error),pendingChecks:report?.pendingChecks||[]};}
}
