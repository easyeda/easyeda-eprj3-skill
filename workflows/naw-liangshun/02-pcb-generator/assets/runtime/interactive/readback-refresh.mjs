/** Journal a saved, fully committed board whose API numbers changed only by machine precision. */
import fs from 'node:fs';
import path from 'node:path';
import {ProtocolError,sha256,stableStringify,actionRequestHash} from './protocol.mjs';
import {requireState,readOperations,assertNoPendingWrites,geometryHash,physicalHash,taskDirs,writeEvidence,writeState,appendOperation} from './task.mjs';
import {withWriterLease,readSession,openWriterSession,closeWriterSession} from './session.mjs';
import {readBoard} from './observe.mjs';
import {readBoundNative} from './finishing.mjs';
import {verifyCopperDelta} from './copper-proof.mjs';
import {completeColdAudit} from './cold-audit.mjs';
import {currentProjectFiles} from './project-manifest.mjs';
import {preserveProjectVersion} from './versions.mjs';
import {sourceDigest} from './source-digest.mjs';
const need=(ok,message)=>{if(!ok)throw new ProtocolError('RECOVERY_REQUIRED',message);};
const same=(a,b)=>stableStringify(a)===stableStringify(b),read=f=>JSON.parse(fs.readFileSync(f,'utf8'));
const exact=b=>physicalHash(b,{nativePrecision:true,canonicalAngles:true});
const serializationFields=['components','lines','vias','pours','solidFills','outline','copperLayers','nativeStackup','nativeGroundRules','nativeHoleRules','nativeViaRules','footprintBoundaries','footprintVias','unsupportedCopper'];
const project=b=>Object.fromEntries(serializationFields.map(k=>[k,b[k]??null]));
export function machineSerializationEqual(a,b){
 if(typeof a==='number'&&typeof b==='number')return Number.isFinite(a)&&Number.isFinite(b)&&Math.abs(a-b)<=Number.EPSILON*Math.max(1,Math.abs(a),Math.abs(b))*4;
 if(a===b)return true;
 if(!a||!b||typeof a!=='object'||typeof b!=='object'||Array.isArray(a)!==Array.isArray(b))return false;
 const keys=Object.keys(a);return keys.length===Object.keys(b).length&&keys.every(k=>Object.hasOwn(b,k)&&machineSerializationEqual(a[k],b[k]));
}
export function nativeLineSerializationEqual(a,b){
 if(!Array.isArray(a.lines)||!Array.isArray(b.lines)||a.lines.length!==b.lines.length)return false;
 const coordinates=['x1','y1','x2','y2'];
 const strip=l=>Object.fromEntries(Object.entries(l).filter(([k])=>!coordinates.includes(k)));
 if(!machineSerializationEqual(project({...a,lines:[]}),project({...b,lines:[]})))return false;
 return a.lines.every((l,i)=>{
  const r=b.lines[i];if(!r||l.id!==r.id||!machineSerializationEqual(strip(l),strip(r)))return false;
  return coordinates.every(k=>Number.isFinite(l[k])&&Number.isFinite(r[k])
   &&Math.abs(l[k]-r[k])<=.0000501&&Math.round(l[k]*10000)===Math.round(r[k]*10000)
   &&machineSerializationEqual(r[k],Math.round(r[k]*10000)/10000));
 });
}
export function savedReadbackRefreshProof({taskId,state,operations,readEvidence,actual,save,done,committedReadback}){
 need(['ACTIVE','PARTIAL_SAVED'].includes(state.status)&&state.lastSavedRevision===state.revision
  &&actual?.readIntegrity?.complete===true&&!actual.pours?.length&&!actual.solidFills?.length&&!actual.unsupportedCopper?.length,
 'Current complete saved ordinary copper board required');
 need(!operations.some(o=>o.kind==='prepare'&&!operations.some(c=>c.kind==='commit'&&c.operationId===o.operationId||c.kind==='reject'&&c.operationId===o.operationId)),
 'Unresolved transactions cannot refresh readback');
 const commit=operations.findLast(o=>o.kind==='commit'),prep=operations.findLast(o=>o.kind==='prepare'&&o.operationId===commit?.operationId),image=prep&&readEvidence(prep.beforeEvidence),result=commit&&readEvidence(commit.evidence),request=image?.request;
 need(commit?.committedRevision===state.revision&&commit.observedRevision===state.revision-1&&prep?.observedRevision===commit.observedRevision
  &&prep.requestHash===commit.requestHash&&request?.taskId===taskId&&request.operationId===commit.operationId
  &&actionRequestHash(request)===commit.requestHash&&same(result?.request,request)&&result.verify?.ok===true&&result.act?.ok===true,
 'Latest complete transaction and original verified result required');
 need(['create_segment','connect_path'].includes(request.action)&&!(request.parameters.vias||[]).length
  &&commit.diff?.mergedExistingCopper===false&&commit.diff.undoSafe===true&&!commit.diff.createdViaIds?.length
  &&image.board?.readIntegrity?.complete===true&&physicalHash(image.board)===prep.beforePhysicalHash,
 'Only an exactly owned additive line/path transaction may establish the saved board');
 need(done?.finished===true&&done.ok===true&&done.rolledBack===false&&done.taskId===taskId&&done.operationId===commit.operationId
  &&done.requestHash===prep.requestHash&&done.dispatchId===prep.dispatchId&&same(done.created,result.act.created)
  &&operations.filter(o=>o.kind==='dispatch'&&o.operationId===commit.operationId&&o.dispatchId===prep.dispatchId).length===1,
 'Original matching finished native creation receipt required');
 const segments=request.action==='create_segment'?[request.parameters]:request.parameters.segments,ids=commit.diff.createdLineIds;
 need(Array.isArray(segments)&&segments.length>=1&&segments.length<=32&&Array.isArray(ids)&&ids.length===segments.length
  &&new Set(ids).size===ids.length&&done.created.length===ids.length&&done.created.every((o,i)=>o.kind==='line'&&o.id===ids[i]),
 'Unmerged one-to-one native line creation inventory required');
 let expected=structuredClone(image.board);
 if(committedReadback){
  need(committedReadback.schema==='pcb-current-connectivity-audit/v1'&&committedReadback.taskId===taskId
   &&committedReadback.revision===state.revision&&committedReadback.geometryHash===state.geometryHash
   &&committedReadback.board?.readIntegrity?.complete===true&&same(result.verify.diff,commit.diff)
   &&Number.isFinite(Date.parse(committedReadback.at))&&Date.parse(committedReadback.at)>=Date.parse(commit.at)
   &&Date.parse(committedReadback.at)<=Date.parse(save.at),'Exact original committed readback and save interval required');
  expected=structuredClone(committedReadback.board);
 }else for(const [i,segment]of segments.entries()){
  const a=actual.lines.find(l=>l.id===ids[i]);need(a,'Saved created line missing');
  expected.lines.push({...a,net:segment.net||request.parameters.net,layerId:segment.layerId,x1:segment.x1,y1:segment.y1,x2:segment.x2,y2:segment.y2,widthMil:segment.widthMil??request.parameters.widthMil});
 }
 need(physicalHash(expected)===commit.afterPhysicalHash&&geometryHash(expected)===state.geometryHash,
 'The entire expected board must exactly reproduce the original committed hashes');
 need(exact(expected)===exact(actual)&&(committedReadback?nativeLineSerializationEqual(expected,actual):machineSerializationEqual(project(expected),project(actual))),
 committedReadback?'Actual changes exceed exact saved native LINE coordinate serialization':'Actual changes exceed machine floating-point serialization');
 need(geometryHash(actual)!==state.geometryHash,'No stale saved readback hash needs refreshing');
 const delta=verifyCopperDelta(image.board,expected,request);
 need(delta.ok&&same(delta.createdLineIds,ids)&&save?.ok===true&&save.saveReturned===true&&save.revision===state.revision
  &&save.at===state.lastSavedAt&&save.projectPath===state.bindings.projectPath&&save.counts.components===actual.components.length
  &&save.counts.lines===actual.lines.length&&save.counts.vias===actual.vias.length&&save.counts.pours===0&&save.fileHashes?.length>0,
 'Saved checkpoint or complete additive delta proof differs');
 return {schema:'pcb-saved-readback-refresh-proof/v1',taskId,revision:state.revision,operationId:commit.operationId,requestHash:commit.requestHash,
  beforeGeometryHash:state.geometryHash,afterGeometryHash:geometryHash(actual),actualPhysicalHash:exact(actual),
  nativePrecisionGeometryEqual:true,machineSerializationOnly:!committedReadback,
  ...(committedReadback?{nativeLineSerializationOnly:true}:{}),createdLineIds:ids,expectedBoard:expected};
}
export async function refreshSavedReadback({taskId,paths,constraints,request}){return withWriterLease(taskId,async()=>{
 const state=requireState(taskId),session=readSession(taskId);assertNoPendingWrites(taskId);
 need(!session?.sessionId||session.closedAt&&session.closedOk===true,'Close the writer before saved readback refresh');
 const nativePrecision=request?.schema==='pcb-saved-native-precision-refresh/v1';
 const fields=['schema','approved','approvedBy','source','taskId','revision','expectedGeometryHash','actualGeometryHash','constraintsSha256','checkpointSha256',...(nativePrecision?['committedReadback']:[])];
 const saveFile=path.join(taskDirs(taskId).evidenceDir,'save-'+String(state.revision).padStart(4,'0')+'.json'),save=read(saveFile);
 need(request&&Object.keys(request).sort().join(',')===fields.sort().join(',')&&(nativePrecision||request.schema==='pcb-saved-readback-refresh/v1')
  &&request.approved===true&&request.approvedBy==='agent-under-user-delegation'&&typeof request.source==='string'&&request.source.length>=20
  &&request.taskId===taskId&&request.revision===state.revision&&request.expectedGeometryHash===state.geometryHash
  &&request.constraintsSha256===state.bindings.constraintsSha256&&sha256(fs.readFileSync(paths.constraints))===request.constraintsSha256
  &&sha256(fs.readFileSync(paths.netlist))===state.bindings.netlistSha256&&sourceDigest(paths.source)===state.bindings.sourceHash
  &&request.checkpointSha256===sha256(fs.readFileSync(saveFile)),'Exact delegated saved-readback request required');
 let committedReadback;
 if(nativePrecision){
  const ref=request.committedReadback,root=path.resolve(taskDirs(taskId).base,'../../..','tasks','agent',taskId);
  need(ref&&Object.keys(ref).sort().join(',')==='path,sha256'&&typeof ref.path==='string'
   &&path.isAbsolute(ref.path)&&path.resolve(ref.path).startsWith(root+path.sep)&&/^[a-f0-9]{64}$/.test(ref.sha256)
   &&sha256(fs.readFileSync(ref.path))===ref.sha256,'Native serialization requires an unchanged own-task committed readback');
  committedReadback=read(ref.path);
 }
 const operations=readOperations(taskId),dir=taskDirs(taskId).evidenceDir,readEvidence=n=>read(path.join(dir,n));
 const last=operations.findLast(o=>o.kind==='commit'),prep=operations.findLast(o=>o.kind==='prepare'&&o.operationId===last?.operationId),done=prep&&readEvidence(prep.executionFinished);
 currentProjectFiles(state.bindings.projectPath,save.fileHashes);
 let proof;
 const audit=await completeColdAudit({previousSessionId:session?.sessionId,recoverOpenedSession:()=>readSession(taskId),
  open:()=>openWriterSession(taskId,state.bindings.projectPath,{headless:true}),close:()=>closeWriterSession(taskId),
  audit:async()=>{const actual=await readBoard(taskId);need(actual.ok,'Fresh complete native readback required');
   const {file,raw}=readBoundNative(taskId,actual.board);
   if(nativePrecision){
    need(committedReadback.native?.path===file&&committedReadback.native.sha256===sha256(fs.readFileSync(file)),
     'Committed native file bytes differ from the independently opened saved file');
    need(actual.board.lines.every(l=>{const r=raw.lines.find(r=>r.id===l.id);return r&&r.net===l.net&&r.layer===l.layerId
     &&machineSerializationEqual(r.w,l.widthMil)&&['x1','y1','x2','y2'].every(k=>machineSerializationEqual(r[k],l[k]));}),
     'Independent LINE readback does not equal its exact saved native coordinates');
   }
   proof=savedReadbackRefreshProof({taskId,state,operations,readEvidence,actual:actual.board,save,done,committedReadback});
   need(proof.afterGeometryHash===request.actualGeometryHash,'Fresh readback differs from requested actual geometry');
   return {ok:true,board:actual.board,nativeFile:file,nativeSha256:sha256(fs.readFileSync(file))};},
  hashFiles:()=>currentProjectFiles(state.bindings.projectPath,save.fileHashes)});
 need(audit.ok===true,'Independent saved-readback cold proof/closure failed: '+stableStringify(audit));
 const version=preserveProjectVersion(taskId,state,{kind:'failure'}),at=new Date().toISOString(),name='saved-readback-refresh-'+Date.now()+'.json';
 writeEvidence(taskId,name,{schema:'pcb-saved-readback-refresh-evidence/v1',at,taskId,request,proof,audit,originalState:state,saveFile,
  checkpointSha256:request.checkpointSha256,failureVersion:version,nativeWriteDispatched:false,budgetUnchanged:true});
 writeState(taskId,{...state,revision:state.revision+1,lastSavedRevision:state.revision+1,geometryHash:proof.afterGeometryHash,
  savedReadbackRefresh:{evidence:name,at,fromRevision:state.revision,machineSerializationOnly:proof.machineSerializationOnly,
   ...(nativePrecision?{nativeLineSerializationOnly:true}:{}),budgetUnchanged:true}});
 appendOperation(taskId,{kind:'saved-readback-refresh',at,observedRevision:state.revision,committedRevision:state.revision+1,evidence:name,
  beforeGeometryHash:proof.beforeGeometryHash,afterGeometryHash:proof.afterGeometryHash,nativeWriteDispatched:false,budgetUnchanged:true});
 return {ok:true,status:state.status,revision:state.revision+1,geometryHash:proof.afterGeometryHash,evidence:name,writerClosed:true,nativeWriteDispatched:false,budgetUnchanged:true};
});}
