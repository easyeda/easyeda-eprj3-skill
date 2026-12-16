/** Explicit non-copper mounting revision, confined to a new pure-layout branch. */
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {sha256,stableStringify,ProtocolError} from './protocol.mjs';
import {requireState,writeState,taskDirs,writeEvidence,appendOperation,assertNoPendingWrites,geometryHash,physicalHash,readOperations} from './task.mjs';
import {withWriterLease,openWriterSession,closeWriterSession,requireWriterSession,readSession} from './session.mjs';
import {readBoard} from './observe.mjs';
import {readBoundNative} from './finishing.mjs';
import {nativePcbGeometry,nativeRecords} from '../scripts/pcb-native-geometry.mjs';
import {invokeFile} from '../workflow/lib/lceda.mjs';
import {assertGeometryBudget} from './budget.mjs';
import {initialWorkflow} from './stages.mjs';
import {projectFiles} from './versions.mjs';
import {isolateProjectDocuments} from '../scripts/p2-lib.mjs';
import {resolveProjectSource} from '../../../scripts/from-project.mjs';

const equal=(a,b)=>stableStringify(a)===stableStringify(b);
const need=(v,m)=>{if(!v)throw new ProtocolError('CONSTRAINT_VIOLATION',m);};
const key=r=>r.type+':'+r.id;
const plain=r=>({type:r.type,id:r.id,body:r.body});
const records=d=>d.recs.map(plain).sort((a,b)=>key(a).localeCompare(key(b)));
export const footprintDocumentHash=d=>sha256(stableStringify(records(d)));
const empty=b=>!['lines','vias','pours','solidFills'].some(k=>b[k]?.length);
const manifest=dir=>projectFiles(dir).map(f=>({path:path.relative(dir,f.path),sha256:sha256(fs.readFileSync(f.path))}));
const meta=d=>{const m={...d.meta};for(const k of ['client','version','updateTime'])delete m[k];return m;};
const changedFields=(a,b)=>[...new Set([...Object.keys(a||{}),...Object.keys(b||{})])].filter(k=>!equal(a?.[k],b?.[k]));

export function verifyHeaderOnlySave(beforeText,afterText,{plan,beforeNative}={}){
  const a=nativeRecords(beforeText),b=nativeRecords(afterText);
  need(a.ok&&b.ok&&a.docs.length===b.docs.length,'Other native document parse incomplete');
  for(const d of a.docs){
    const qs=b.docs.filter(q=>q.docType===d.docType&&q.meta.uuid===d.meta.uuid);need(qs.length===1,'Other document identity changed');
    const q=qs[0];
    if(plan&&beforeNative&&d.docType==='FOOTPRINT'&&d.meta.uuid===plan.footprintUuid){
      const old={...beforeNative,docs:beforeNative.docs.map(doc=>doc.docType==='FOOTPRINT'&&doc.meta.uuid===plan.footprintUuid?d:doc)};
      const next={...old,docs:old.docs.map(doc=>doc===d?q:doc)};
      verifyFootprintRevision(old,next,plan);
    }else need(equal(records(d),records(q)),'Other document design records changed: '+d.docType+':'+d.meta.uuid);
    const fields=changedFields(d.meta,q.meta);need(fields.every(k=>['client','updateTime','version'].includes(k)),'Other document header semantics changed');
    for(const k of fields){const x=d.meta[k],y=q.meta[k];
      if(k==='client')need(/^[a-f0-9]{16}$/i.test(x)&&/^[a-f0-9]{16}$/i.test(y),'Invalid save client token');
      if(k==='updateTime')need(Number.isFinite(x)&&Number.isFinite(y)&&y>=x,'Invalid save timestamp');
      if(k==='version')need((typeof x==='string'||typeof x==='number')&&/^\d{13}$/.test(String(y))&&Number(y)===q.meta.updateTime,'Invalid save version');
    }
  }
  return {ok:true,scope:plan?'Exact records with declared footprint revision plus validated header save metadata':'Exact records with only validated native header save metadata'};
}
function verifyProjectFileStability(evidence,dir,nativePath){
  const after=manifest(dir),relative=path.relative(dir,nativePath),proof=[];
  need(evidence.beforeFiles.length===after.length,'Project file set changed');
  for(const f of evidence.beforeFiles){const q=after.find(q=>q.path===f.path);need(q,'Project file missing');
    if(f.path===relative||f.sha256===q.sha256)continue;
    const text=evidence.beforeTexts?.[f.path];need(typeof text==='string'&&sha256(text)===f.sha256,'Changed project file lacks exact before evidence');
    proof.push({path:f.path,...verifyHeaderOnlySave(text,fs.readFileSync(path.join(dir,f.path),'utf8'),{plan:evidence.plan,beforeNative:evidence.beforeNative})});
  }
  return {afterFiles:after,metadataOnlyFiles:proof};
}

/** Each allowed native save transition is exact and included in the plan hash. */
export function validateSerializationTransition(t){
  need(t&&t.type&&typeof t.id==='string','Invalid serialization transition');
  const a=t.before,b=t.after,fields=changedFields(a,b);
  if(t.type==='PRIMITIVE'){
    let id;try{id=JSON.parse(t.id);}catch{}
    need(Array.isArray(id)&&id[0]==='PRIMITIVE'&&id.length>=2&&id.length<=3,'Invalid display record identity');
    for(const body of [a,b])if(body!==null){
      need(body&&Object.keys(body).every(k=>['display','pick','color','layerId'].includes(k)),'Display transition includes design fields');
      need(Object.entries(body).every(([k,v])=>k==='color'?v===null||/^#[a-f0-9]{6}$/i.test(v):k==='layerId'?Number.isInteger(v)&&v>=0&&v<=60:typeof v==='boolean'),'Invalid display default');
    }
    return true;
  }
  need(a&&b,'Design record addition/deletion is not a save default');
  const allow={PAD:['relativeAngle','unusedInnerLayers','propagationDelay','attrsMap'],ATTR:['groupId','groupID','bold','italic','zIndex'],STRING:['bold','italic']}[t.type];
  need(allow&&fields.every(k=>allow.includes(k)),'Serialization transition changes protected geometry');
  for(const k of fields){
    const x=a[k],y=b[k];
    if(['bold','italic'].includes(k))need(x===false&&y===0,'Unknown text default');
    else if(k==='groupId')need(t.type==='ATTR'&&a.key==='Footprint'&&x===0&&y===undefined&&b.groupID===0,'Unknown group default');
    else if(k==='groupID')need(t.type==='ATTR'&&a.key==='Footprint'&&x===undefined&&y===0&&a.groupId===0,'Unknown group default');
    else if(k==='zIndex')need(t.type==='ATTR'&&a.key==='Footprint'&&x===0&&y===-1,'Unknown attribute index default');
    else if(k==='relativeAngle')need(x===0&&(y===null||y===undefined)&&a.padAngle===b.padAngle,'Nonzero pad angle cannot be discarded');
    else if(k==='unusedInnerLayers')need(x===undefined&&equal(y,[]),'Layer participation change');
    else if(k==='propagationDelay')need(x===undefined&&y===0,'Nonzero delay change');
    else if(k==='attrsMap')need(x===undefined&&equal(y,{}),'Pad attribute change');
  }
  return true;
}

export function validateFootprintRevision(raw,plan){
  need(raw.ok&&!raw.invalid?.length&&empty(raw),'Revision requires fully parsed pure layout');
  need(plan?.schema==='pcb-footprint-revision/v1'&&plan.approved===true&&plan.scope==='remove-noncopper-mounting-records','Explicit mounting revision required');
  need(typeof plan.reason==='string'&&plan.reason.length>=20&&typeof plan.authorizationSource==='string'&&plan.authorizationSource.length>=20,'Engineering reason and authorization required');
  need(plan.preserved?.pads===true&&plan.preserved?.nets===true&&plan.preserved?.componentPoses===true,'Pad/net/pose invariants required');
  const pcb=raw.docs.filter(d=>d.docType==='PCB');need(pcb.length===1,'PCB identity ambiguous');
  const components=pcb[0].recs.filter(r=>r.type==='COMPONENT');
  const matches=components.filter(r=>r.id===plan.componentId||r.body.attrs?.Designator===plan.ref);
  need(matches.length===1&&matches[0].id===plan.componentId&&matches[0].body.attrs.Designator===plan.ref,'Component identity mismatch');
  const devices=new Map(raw.docs.filter(d=>d.docType==='DEVICE').map(d=>[d.meta.uuid,d.recs.find(r=>r.type==='META')?.body.attributes]));
  const fp=r=>r.body.attrs?.Footprint??devices.get(r.body.attrs?.Device)?.Footprint;
  need(fp(matches[0])===plan.footprintUuid&&components.filter(r=>fp(r)===plan.footprintUuid).length===1,'Footprint must serve exactly one bound component');
  const docs=raw.docs.filter(d=>d.docType==='FOOTPRINT'&&d.meta.uuid===plan.footprintUuid);need(docs.length===1,'Local footprint missing or ambiguous');
  const doc=docs[0];need(footprintDocumentHash(doc)===plan.beforeFootprintSha256,'Footprint revision plan stale');
  need(doc.recs.filter(r=>r.type==='PAD').length===plan.padCount&&plan.padCount>0,'Pad count mismatch');
  need(Array.isArray(plan.remove)&&plan.remove.length>0&&plan.remove.length<=8,'Invalid mounting removal count');
  const ids=new Set();for(const r of plan.remove){
    need(!ids.has(key(r)),'Duplicate mounting target');ids.add(key(r));
    const hits=doc.recs.filter(q=>q.type===r.type&&q.id===r.id);
    need(hits.length===1&&equal(hits[0].body,r.body),'Exact mounting target mismatch');
    need((r.type==='POLY'&&r.body.layerId===11||r.type==='FILL'&&r.body.layerId===12)&&r.body.locked===false&&!r.body.netName,'Only unlocked unnetted outline/slot records may be removed');
  }
  const ts=new Set();for(const t of plan.serializationTransitions||[]){validateSerializationTransition(t);need(!ts.has(key(t))&&!ids.has(key(t)),'Conflicting serialization transition');ts.add(key(t));
    const old=doc.recs.find(r=>key(r)===key(t));need(equal(old?.body??null,t.before),'Serialization baseline differs');}
  return {doc,pcbUuid:pcb[0].meta.uuid,planHash:sha256(stableStringify(plan))};
}

export function verifyFootprintRevision(before,after,plan){
  validateFootprintRevision(before,plan);
  need(after.ok&&!after.invalid?.length&&empty(after),'Revised native parse incomplete or has copper');
  need(before.docs.length===after.docs.length,'Native document set changed');
  const changes=[];
  for(const d of before.docs){
    const hits=after.docs.filter(q=>q.docType===d.docType&&q.meta.uuid===d.meta.uuid);need(hits.length===1,'Native document identity changed');
    const q=hits[0];need(equal(meta(d),meta(q)),'Protected document header changed');
    if(d.docType!=='FOOTPRINT'||d.meta.uuid!==plan.footprintUuid){need(equal(records(d),records(q)),'Protected native document changed: '+d.docType);continue;}
    const by=new Map(q.recs.map(r=>[key(r),r]));need(by.size===q.recs.length,'Duplicate revised record');
    const transitions=new Map((plan.serializationTransitions||[]).map(t=>[key(t),t]));
    const removed=new Set(plan.remove.map(key));
    for(const r of d.recs){const k=key(r),a=by.get(k);by.delete(k);
      if(removed.has(k)){need(!a,'Mounting record retained');changes.push({key:k,removed:true});continue;}
      if(equal(a?.body,r.body))continue;
      const t=transitions.get(k);need(t&&equal(t.before,r.body)&&equal(t.after,a?.body??null),'Unexpected native serialization/design change: '+k);
      changes.push({key:k,serializationTransition:true});
    }
    for(const [k,r]of by){const t=transitions.get(k);need(t&&t.before===null&&equal(t.after,r.body),'Unexpected added record: '+k);changes.push({key:k,serializationTransition:true});}
  }
  need(equal(before.pads,after.pads),'Physical pads, identity, copper or net changed');
  return {ok:true,changes,beforeFootprintSha256:plan.beforeFootprintSha256,afterFootprintSha256:footprintDocumentHash(after.docs.find(d=>d.docType==='FOOTPRINT'&&d.meta.uuid===plan.footprintUuid)),padsUnchanged:true,otherDocumentsUnchanged:true};
}

export function verifyFootprintRevisionProvenance(state,raw){
  for(const revision of state.footprintRevisions||[]){
    need(fs.existsSync(revision.path)&&sha256(fs.readFileSync(revision.path))===revision.sha256,'Footprint revision evidence changed');
    const evidence=JSON.parse(fs.readFileSync(revision.path,'utf8'));
    need(evidence.ok===true&&evidence.coldClose?.ok===true&&sha256(stableStringify(evidence.plan))===revision.planHash,'Footprint revision cold proof missing');
    verifyFootprintRevision(evidence.beforeNative,evidence.afterNative,evidence.plan);
    const doc=raw.docs.find(d=>d.docType==='FOOTPRINT'&&d.meta.uuid===revision.footprintUuid);
    need(doc&&footprintDocumentHash(doc)===revision.afterSha256,'Revised footprint changed after acceptance');
  }
  return {ok:true,revisions:(state.footprintRevisions||[]).length};
}

export async function applyFootprintRevision(taskId,plan,{parentTaskId,parentRevision}={}){return withWriterLease(taskId,async()=>{
  const state=requireState(taskId);assertNoPendingWrites(taskId);assertGeometryBudget(taskId);
  need(state.branchedFrom?.taskId===parentTaskId&&state.branchedFrom?.revision===parentRevision&&state.status==='READY','Only a fresh isolated branch may revise a footprint');
  need(!state.workflow?.routingApproval&&readOperations(taskId).filter(r=>r.kind==='commit').length===state.counts.actions,'Branch operation history must be settled');
  const operationId='footprint-revision-'+Date.now(),file=operationId+'.json';
  const evidence={schema:'pcb-footprint-revision-evidence/v1',taskId,parentTaskId,parentRevision,operationId,plan,at:new Date().toISOString(),writeDispatched:false};
  const persist=()=>writeEvidence(taskId,file,evidence);
  let dispatched=false,closed=false;
  try{
    const opened=await openWriterSession(taskId,state.bindings.projectPath);need(opened.ok,'Revision session failed');
    const before=await readBoard(taskId);need(before.ok&&before.board.readIntegrity.complete&&empty(before.board)&&geometryHash(before.board)===state.geometryHash,'Revision requires fresh complete unchanged layout');
    const native=readBoundNative(taskId,before.board),binding=validateFootprintRevision(native.raw,plan);
    evidence.beforeBoard=before.board;evidence.beforeNative=native.raw;evidence.beforeFiles=manifest(state.bindings.targetDir);evidence.planHash=binding.planHash;
    evidence.beforeTexts=Object.fromEntries(evidence.beforeFiles.filter(f=>/\.(esch2|ecfg|epan2|evar)$/i.test(f.path)).map(f=>[f.path,fs.readFileSync(path.join(state.bindings.targetDir,f.path),'utf8')]));persist();
    appendOperation(taskId,{kind:'prepare',operationId,action:'revise_footprint',at:evidence.at,observedRevision:state.revision,requestHash:binding.planHash,beforeGeometryHash:state.geometryHash,evidence:file});
    assertGeometryBudget(taskId);appendOperation(taskId,{kind:'geometry-dispatch',operationId,action:'revise_footprint',at:new Date().toISOString()});
    dispatched=true;evidence.writeDispatched=true;persist();
    const session=await requireWriterSession(taskId);need(session.ok,'Revision session lost');
    evidence.execution=await invokeFile(session.sessionId,fileURLToPath(new URL('./code/agent-footprint-revision.js',import.meta.url)),{args:{pcbUuid:binding.pcbUuid,footprintUuid:plan.footprintUuid,remove:plan.remove},timeoutMs:90000,label:'interactive/footprint-revision'});
    persist();need(evidence.execution.ok&&evidence.execution.value?.ok===true,'Footprint writer did not confirm save');
    evidence.writerClose=await closeWriterSession(taskId);closed=evidence.writerClose.ok;persist();need(closed,'Revision writer close failed');
    evidence.afterNative=nativePcbGeometry(native.file);evidence.nativeProof=verifyFootprintRevision(native.raw,evidence.afterNative,plan);persist();
    evidence.coldOpen=await openWriterSession(taskId,state.bindings.projectPath);closed=false;need(evidence.coldOpen.ok&&!evidence.coldOpen.reused,'Independent revision cold session required');
    const cold=await readBoard(taskId);need(cold.ok&&cold.board.readIntegrity.complete,'Revision cold read failed');evidence.coldBoard=cold.board;
    need(physicalHash(before.board,{nativePrecision:true,canonicalAngles:true})===physicalHash(cold.board,{nativePrecision:true,canonicalAngles:true}),'Revision changed component/pad/board geometry');
    evidence.coldClose=await closeWriterSession(taskId);closed=evidence.coldClose.ok;need(closed,'Revision cold close failed');
    evidence.afterCloseProof=verifyFootprintRevision(native.raw,nativePcbGeometry(native.file),plan);
    Object.assign(evidence,verifyProjectFileStability(evidence,state.bindings.targetDir,native.file));
    const current=requireState(taskId);need(current.revision===state.revision&&current.geometryHash===state.geometryHash,'Revision changed concurrently');
    evidence.ok=true;evidence.committedRevision=state.revision+1;persist();
    const marker={path:path.join(taskDirs(taskId).evidenceDir,file),sha256:sha256(fs.readFileSync(path.join(taskDirs(taskId).evidenceDir,file))),planHash:binding.planHash,ref:plan.ref,footprintUuid:plan.footprintUuid,beforeSha256:plan.beforeFootprintSha256,afterSha256:evidence.nativeProof.afterFootprintSha256,assemblyDecision:plan.reason};
    appendOperation(taskId,{kind:'commit',operationId,action:'revise_footprint',at:new Date().toISOString(),requestHash:binding.planHash,committedRevision:evidence.committedRevision,geometryHash:state.geometryHash,evidence:file});
    writeState(taskId,{...current,revision:evidence.committedRevision,status:'ACTIVE',workflow:initialWorkflow(),lastOperationId:operationId,lastSavedRevision:evidence.committedRevision,lastSavedAt:new Date().toISOString(),footprintRevisions:[...(current.footprintRevisions||[]),marker],counts:{...current.counts,actions:current.counts.actions+1,accepted:current.counts.accepted+1}});
    return {ok:true,status:'FOOTPRINT_REVISED',revision:evidence.committedRevision,geometryHash:state.geometryHash,evidence:marker.path,writerClosed:true,routingApproved:false,nativeProof:evidence.nativeProof,assemblyVerified:false};
  }catch(error){
    evidence.ok=false;evidence.error=String(error.message||error);if(!closed)evidence.failureClose=await closeWriterSession(taskId).catch(e=>({ok:false,message:e.message}));persist();
    if(dispatched)writeState(taskId,{...requireState(taskId),status:'RECOVERY_REQUIRED',workflow:initialWorkflow(),footprintRevisionRecovery:{operationId,evidence:file,doNotRetry:true}});
    else appendOperation(taskId,{kind:'reject',operationId,action:'revise_footprint',at:new Date().toISOString(),message:evidence.error});
    return {ok:false,code:dispatched?'RECOVERY_REQUIRED':error.code||'CONSTRAINT_VIOLATION',message:evidence.error,evidence:path.join(taskDirs(taskId).evidenceDir,file),writeDispatched:dispatched,nextStep:dispatched?'reconcile':'fix-plan'};
  }
});}

/** Resolve a completed native write from immutable evidence; never redispatch. */
export async function recoverFootprintRevision(taskId){return withWriterLease(taskId,async()=>{
  const state=requireState(taskId),recovery=state.footprintRevisionRecovery,session=readSession(taskId);
  need(state.status==='RECOVERY_REQUIRED'&&recovery&&session?.closedOk===true&&session.closedAt,'Revision recovery requires a confirmed closed session');
  const original=path.join(taskDirs(taskId).evidenceDir,recovery.evidence),evidence=JSON.parse(fs.readFileSync(original,'utf8'));
  need(evidence.writeDispatched&&evidence.execution?.ok&&evidence.execution.value?.ok&&evidence.writerClose?.ok&&evidence.coldClose?.ok,'Native write and cold lifecycle not proven');
  need(state.revision===evidence.parentRevision&&state.geometryHash===evidence.plan.sourceGeometryHash,'Recovery revision changed');
  const pending=readOperations(taskId).filter(r=>r.operationId===recovery.operationId);
  need(pending.filter(r=>r.kind==='prepare').length===1&&pending.filter(r=>r.kind==='geometry-dispatch').length===1&&!pending.some(r=>r.kind==='commit'||r.kind==='reject'),'Revision operation is not uniquely pending');
  const parent=requireState(evidence.parentTaskId),source=resolveProjectSource(parent.bindings.projectPath);
  const isolated=isolateProjectDocuments(source.manifest,taskId);
  const recovered={...evidence,originalEvidence:{path:original,sha256:sha256(fs.readFileSync(original))},recoveryAt:new Date().toISOString(),beforeTexts:{...(evidence.beforeTexts||{})}};
  for(const f of evidence.beforeFiles.filter(f=>/\.(esch2|ecfg|epan2|evar)$/i.test(f.path))){
    const text=isolated.remap(fs.readFileSync(path.join(source.dir,f.path),'utf8'));
    need(sha256(text)===f.sha256,'Parent remap does not reproduce exact pre-write file');recovered.beforeTexts[f.path]=text;
  }
  const active=Object.values(resolveProjectSource(state.bindings.projectPath).manifest.profile.pcbs);need(active.length===1,'Recovery PCB ambiguous');
  const file=path.join(state.bindings.targetDir,'pcb','PCB1.epcb2'),raw=nativePcbGeometry(file);
  need(equal(manifest(state.bindings.targetDir),evidence.afterFiles),'Project changed after failed final check');
  recovered.nativeProof=verifyFootprintRevision(evidence.beforeNative,raw,evidence.plan);
  need(physicalHash(evidence.beforeBoard,{nativePrecision:true,canonicalAngles:true})===physicalHash(evidence.coldBoard,{nativePrecision:true,canonicalAngles:true}),'Recovery cold geometry mismatch');
  Object.assign(recovered,verifyProjectFileStability(recovered,state.bindings.targetDir,file));
  recovered.ok=true;recovered.committedRevision=state.revision+1;recovered.afterNative=raw;
  const name='footprint-revision-recovered-'+Date.now()+'.json',saved=writeEvidence(taskId,name,recovered);
  const marker={path:saved,sha256:sha256(fs.readFileSync(saved)),planHash:sha256(stableStringify(evidence.plan)),ref:evidence.plan.ref,footprintUuid:evidence.plan.footprintUuid,beforeSha256:evidence.plan.beforeFootprintSha256,afterSha256:recovered.nativeProof.afterFootprintSha256,assemblyDecision:evidence.plan.reason};
  appendOperation(taskId,{kind:'commit',operationId:recovery.operationId,action:'revise_footprint',at:new Date().toISOString(),requestHash:marker.planHash,committedRevision:recovered.committedRevision,recovered:true,evidence:name,geometryHash:state.geometryHash});
  const next={...state,revision:recovered.committedRevision,status:'ACTIVE',workflow:initialWorkflow(),lastOperationId:recovery.operationId,footprintRevisions:[...(state.footprintRevisions||[]),marker],counts:{...state.counts,actions:state.counts.actions+1,accepted:state.counts.accepted+1},lastSavedRevision:recovered.committedRevision,lastSavedAt:new Date().toISOString()};delete next.footprintRevisionRecovery;writeState(taskId,next);
  return {ok:true,status:'FOOTPRINT_REVISION_RECOVERED',revision:next.revision,geometryHash:next.geometryHash,writerClosed:true,writeRedispatched:false,evidence:saved,nativeProof:recovered.nativeProof,metadataOnlyFiles:recovered.metadataOnlyFiles};
});}
