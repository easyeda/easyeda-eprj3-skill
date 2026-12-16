/** Bounded compensation for the last, finished but geometrically incorrect signal-line write. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {ProtocolError,actionRequestHash,stableStringify,sha256} from './protocol.mjs';
import {physicalHash,geometryHash,requireState,readOperations,unresolvedWrites,taskDirs,writeEvidence,writeState,appendOperation} from './task.mjs';
import {coveredLine,requestedViaMatches,deletionRestoresBefore} from './copper-proof.mjs';
import {withWriterLease,closeWriterSession,openWriterSession,requireWriterSession,processAlive} from './session.mjs';
import {readBoard} from './observe.mjs';
import {preserveProjectVersion} from './versions.mjs';
import {assertGeometryBudget} from './budget.mjs';
import {invokeFileArgs} from '../workflow/lib/lceda.mjs';
import {readFault,faultPause} from './faults.mjs';
import {readBoundNative,nativeFile,nativeMatchesBoard} from './finishing.mjs';
import {nativePcbGeometry} from '../scripts/pcb-native-geometry.mjs';
import {assertDiagnosticThicknessAction} from './executor.mjs';
import {verifyLocal} from './local.mjs';
const read=f=>JSON.parse(fs.readFileSync(f,'utf8'));
const fail=m=>{throw new ProtocolError('RECOVERY_REQUIRED',m);};
const outside=(board,net)=>({...board,lines:(board.lines||[]).filter(l=>l.net!==net)});
const ADDITIVE_RESTORE='pcb-additive-path-restore/v1';
const REPLACEMENT_RESTORE='pcb-local-replacement-restore/v1';
const same=(a,b)=>stableStringify(a)===stableStringify(b);

/** A recovery-only cap never changes the task's bound design constraints. */
export function boundRestoreConstraints(constraints,declaration,binding){
  const keys=['schema','scope','approved','approvedBy','source','taskId','revision','operationId','requestHash','actualPhysicalHash','constraintsSha256','limits'];
  const digest=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
  if(!declaration||Object.keys(declaration).some(k=>!keys.includes(k))
    ||keys.some(k=>!Object.hasOwn(declaration,k))
    ||declaration.schema!=='pcb-additive-recovery-limits/v1'||declaration.scope!=='delete-failed-additions-only'
    ||declaration.approved!==true||!['user','agent-under-user-delegation'].includes(declaration.approvedBy)
    ||typeof declaration.source!=='string'||!declaration.source.trim()
    ||!Number.isInteger(declaration.revision)||declaration.revision<0
    ||!['requestHash','actualPhysicalHash','constraintsSha256'].every(k=>digest(declaration[k]))
    ||!['taskId','revision','operationId','requestHash','actualPhysicalHash','constraintsSha256'].every(k=>declaration[k]===binding[k]))fail('Recovery-only limits are not bound to the current failed action');
  const limits=declaration.limits,limitKeys=['maxRemovedLines','maxAddedLines','maxAreaMil2'];
  if(!limits||Object.keys(limits).length!==limitKeys.length||Object.keys(limits).some(k=>!limitKeys.includes(k))
    ||!Number.isInteger(limits.maxRemovedLines)||limits.maxRemovedLines<1
    ||!Number.isInteger(limits.maxAddedLines)||limits.maxAddedLines<1
    ||!Number.isFinite(limits.maxAreaMil2)||limits.maxAreaMil2<=0)fail('Recovery-only limits must be explicit and finite');
  const result=structuredClone(constraints),pcb=result.pcb||result,prior=pcb.localRepair;
  if(prior&&limitKeys.some(k=>!Number.isFinite(prior[k])||limits[k]>prior[k]))fail('Recovery-only limits cannot expand an existing repair budget');
  pcb.localRepair={...prior,...limits};return result;
}

export function singleViaRestoreSourceMatches(raw,before,current,request,act){
  if(request?.action!=='create_via')return false;
  const created=act?.created;
  if(created?.length!==1||created[0].kind!=='via'||raw.footprintVias?.some(v=>v.id===created[0].id))return false;
  const id=created[0].id,v=current.vias.filter(v=>v.id===id),source=raw.vias.filter(v=>v.id===id);
  if(v.length!==1||source.length!==1||before.vias.some(v=>v.id===id)
    ||!deletionRestoresBefore(before,current,{viaIds:[id]}))return false;
  const s=source[0],p=request.parameters;
  const sourceView={net:s.net,x:s.x,y:s.y,diameterMil:s.diameter,holeMil:s.holeDiameter};
  if(!requestedViaMatches(sourceView,p)&&!requestedViaMatches(sourceView,v[0]))return false;
  return nativeMatchesBoard({...raw,vias:raw.vias.filter(v=>v.id!==id)},
    {...current,vias:current.vias.filter(v=>v.id!==id)});
}

/** A failed single-via creation may be removed by its returned ID even when
 * native dimensions differ. No changed dimensions are accepted as routing. */
function buildViaRestorePlan(before,current,request,constraints,{operationId,act,unlocked}={}){
  const p=request.parameters,rules=constraints.pcb||constraints;
  if(!p?.net||(rules.groundNets||[]).includes(p.net)||p.net===rules.groundPour?.net)fail('Single-via restoration excludes ground');
  for(const b of [before,current]){
    if(b.readIntegrity?.complete!==true||!['components','lines','vias'].every(k=>Array.isArray(b[k]))
      ||b.pours?.length||b.solidFills?.length)fail('Single-via restoration requires a complete board without pours');
    const ids=[...b.lines,...b.vias].map(x=>x.id);
    if(ids.some(id=>typeof id!=='string'||!id)||new Set(ids).size!==ids.length)fail('Invalid restoration object IDs');
  }
  const added=current.vias.filter(v=>!before.vias.some(x=>x.id===v.id)),v=added[0];
  if(!act||act.created?.length!==1||act.created[0].kind!=='via'||act.created[0].id!==v?.id
    ||act.modified?.length||act.removedLineIds?.length||act.removedViaIds?.length||added.length!==1
    ||v.net!==p.net||v.locked===true||!unlocked?.viaIds?.includes(v.id)
    ||!deletionRestoresBefore(before,current,{viaIds:[v.id]}))fail('Single-via addition ownership is not proven');
  for(const x of [p,v])if(![x.x,x.y,x.diameterMil,x.holeMil].every(Number.isFinite)
    ||x.holeMil<=0||x.diameterMil<=x.holeMil)fail('Invalid single-via geometry');
  if(Math.hypot(v.x-p.x,v.y-p.y)>.0002)fail('Single-via location differs from its request');
  const radius=Math.max(p.diameterMil,v.diameterMil)/2;
  return {schema:ADDITIVE_RESTORE,net:p.net,originalOperationId:operationId,beforeLines:[],currentLines:[],currentVias:[v],
    bounds:{x0:v.x-radius,x1:v.x+radius,y0:v.y-radius,y1:v.y+radius},
    scope:'one-returned-via-deletion-only',requestedVia:p,targetBoard:before,
    targetPhysicalHash:physicalHash(before,{nativePrecision:true}),currentPhysicalHash:physicalHash(current,{nativePrecision:true})};
}

/** Partial paths may be removed only when every existing object survives unchanged. */
function buildAdditiveRestorePlan(before,current,request,constraints,{operationId,act,unlocked}={}){
  const p=request.parameters,net=p?.net,rules=constraints.pcb||constraints,limits=rules.localRepair;
  if(!net||(rules.groundNets||[]).includes(net)||net===rules.groundPour?.net
    ||!Array.isArray(p.segments)||!p.segments.length||!Array.isArray(p.vias||[]))fail('路径恢复仅支持单一非地网络的纯新增动作');
  for(const b of [before,current]){
    if(b.readIntegrity?.complete!==true||!['components','lines','vias'].every(k=>Array.isArray(b[k]))
      ||b.pours?.length||b.solidFills?.length)fail('路径恢复要求完整读回且尚无POUR/FILL');
    const ids=[...b.lines,...b.vias].map(x=>x.id);
    if(ids.some(id=>typeof id!=='string'||!id)||new Set(ids).size!==ids.length)fail('路径恢复对象ID缺失或重复');
  }
  const segments=p.segments.map(s=>({...s,net:s.net??net,widthMil:s.widthMil??p.widthMil}));
  const vias=(p.vias||[]).map(v=>({...v,net:v.net??net}));
  if([...segments,...vias].some(s=>s.net!==net))fail('路径恢复不能跨网络');
  if(!act||!Array.isArray(act.created)||act.modified?.length||act.removedLineIds?.length||act.removedViaIds?.length)fail('缺少纯新增执行证据');
  const currentLines=current.lines.filter(l=>!before.lines.some(x=>x.id===l.id));
  const currentVias=current.vias.filter(v=>!before.vias.some(x=>x.id===v.id));
  if(!currentLines.length&&!currentVias.length)fail('没有可归属的新增对象');
  const created=act.created,createdIds=created.map(x=>x.id);
  if(createdIds.some(id=>typeof id!=='string'||!id)||new Set(createdIds).size!==createdIds.length
    ||created.some(x=>!['line','via'].includes(x.kind)))fail('执行证据对象ID不唯一或类型不支持');
  if(!deletionRestoresBefore(before,current,{lineIds:currentLines.map(l=>l.id),viaIds:currentVias.map(v=>v.id)}))fail('既有对象改变，禁止按新增ID恢复');
  for(const l of currentLines){
    const e=created.find(x=>x.kind==='line'&&x.id===l.id);
    if(!e||l.net!==net||l.locked===true||!unlocked?.lineIds?.includes(l.id)
      ||!segments.some(s=>same(s,e.requested))||!coveredLine(l,[e.requested])||!coveredLine(e.requested,[l]))fail('新增导线缺少请求、执行归属或未锁定证明');
  }
  for(const v of currentVias){
    const e=created.find(x=>x.kind==='via'&&x.id===v.id);
    if(!e||v.net!==net||v.locked===true||!unlocked?.viaIds?.includes(v.id)
      ||!vias.some(x=>same(x,e.requested))||!requestedViaMatches(v,e.requested))fail('新增过孔缺少请求、执行归属或未锁定证明');
  }
  if(!limits||!Number.isInteger(limits.maxRemovedLines)||!Number.isInteger(limits.maxAddedLines)||!(limits.maxAreaMil2>0)
    ||currentLines.length>limits.maxRemovedLines||segments.length>limits.maxAddedLines||currentVias.length>vias.length)fail('路径恢复超出显式局部预算');
  const xs=segments.flatMap(l=>[l.x1-l.widthMil/2,l.x1+l.widthMil/2,l.x2-l.widthMil/2,l.x2+l.widthMil/2]);
  const ys=segments.flatMap(l=>[l.y1-l.widthMil/2,l.y1+l.widthMil/2,l.y2-l.widthMil/2,l.y2+l.widthMil/2]);
  for(const v of vias){xs.push(v.x-v.diameterMil/2,v.x+v.diameterMil/2);ys.push(v.y-v.diameterMil/2,v.y+v.diameterMil/2);}
  if(![...xs,...ys].every(Number.isFinite))fail('路径恢复几何无效');
  const bounds={x0:Math.min(...xs),x1:Math.max(...xs),y0:Math.min(...ys),y1:Math.max(...ys)};
  if((bounds.x1-bounds.x0)*(bounds.y1-bounds.y0)>limits.maxAreaMil2)fail('路径恢复超出显式面积预算');
  return {schema:ADDITIVE_RESTORE,net,originalOperationId:operationId,beforeLines:[],currentLines,currentVias,bounds,
    targetBoard:before,targetPhysicalHash:physicalHash(before,{nativePrecision:true}),currentPhysicalHash:physicalHash(current,{nativePrecision:true})};
}
/** Restore only a completed replacement's returned objects and its bound before image. */
function buildReplacementRestorePlan(before,current,request,constraints,{operationId,act,unlocked,localPlan}={}){
  const p=localPlan,rules=constraints.pcb||constraints;
  const nets=p?.nets??[p?.net];
  if(!p||p.schema!=='pcb-local-repair-plan/v1'||p.planHash!==request.parameters?.planHash
    ||sha256(stableStringify(Object.fromEntries(Object.entries(p).filter(([k])=>k!=='planHash'))))!==p.planHash
    ||p.physicalHash!==physicalHash(before)||p.constraintsHash!==sha256(stableStringify(constraints))
    ||!p.net||nets.some(net=>!net||(rules.groundNets||[]).includes(net)||net===rules.groundPour?.net)
    ||!act?.ok||act.rolledBack||act.modified?.length||!Array.isArray(act.created))fail('Replacement recovery lacks a bound successful execution');
  for(const b of [before,current]){
    const ids=[...(b.lines||[]),...(b.vias||[])].map(x=>x.id);
    if(b.readIntegrity?.complete!==true||!['components','lines','vias'].every(k=>Array.isArray(b[k]))
      ||b.pours?.length||b.solidFills?.length||ids.some(id=>typeof id!=='string'||!id)||new Set(ids).size!==ids.length)fail('Replacement recovery requires a complete board without pours');
  }
  const beforeLines=p.beforeLines,beforeVias=p.beforeVias||[],oldLineIds=beforeLines.map(x=>x.id),oldViaIds=beforeVias.map(x=>x.id);
  if(!same([...oldLineIds].sort(),[...(act.removedLineIds||[])].sort())
    ||!same([...oldViaIds].sort(),[...(act.removedViaIds||[])].sort())
    ||!same(before.lines.filter(l=>p.protectedNetLines?oldLineIds.includes(l.id):l.net===p.net),beforeLines)
    ||!same(before.vias.filter(v=>oldViaIds.includes(v.id)),beforeVias)
    ||current.lines.some(l=>oldLineIds.includes(l.id))||current.vias.some(v=>oldViaIds.includes(v.id)))fail('Replacement removal evidence differs from the before image');
  const currentLines=current.lines.filter(l=>!before.lines.some(x=>x.id===l.id));
  const currentVias=current.vias.filter(v=>!before.vias.some(x=>x.id===v.id));
  const base=(b,lineIds,viaIds)=>({...b,lines:b.lines.filter(l=>!lineIds.includes(l.id)),vias:b.vias.filter(v=>!viaIds.includes(v.id))});
  if(physicalHash(base(before,oldLineIds,oldViaIds))!==physicalHash(base(current,currentLines.map(l=>l.id),currentVias.map(v=>v.id))))fail('Protected replacement objects changed');
  const ids=act.created.map(x=>x.id);
  if(ids.some(id=>typeof id!=='string'||!id)||new Set(ids).size!==ids.length
    ||act.created.some(e=>!['line','via'].includes(e.kind)||!same(e.requested,(e.kind==='line'?p.segments:p.vias||[]).find(s=>same(s,e.requested)))))fail('Replacement additions lack unique request ownership');
  for(const l of currentLines){
    const e=act.created.find(e=>e.kind==='line'&&e.id===l.id);
    if(!e||!nets.includes(l.net)||l.locked===true||!unlocked?.lineIds?.includes(l.id)
      ||!coveredLine(l,[e.requested])||!coveredLine(e.requested,[l]))fail('Replacement line ownership or unlock proof missing');
  }
  for(const v of currentVias){
    const e=act.created.find(e=>e.kind==='via'&&e.id===v.id);
    if(!e||!nets.includes(v.net)||v.locked===true||!unlocked?.viaIds?.includes(v.id)||!requestedViaMatches(v,e.requested))fail('Replacement via ownership or unlock proof missing');
  }
  const limits=p.effectiveLimits||rules.localRepair;
  if(!limits||![limits.maxRemovedLines,limits.maxAddedLines].every(Number.isInteger)
    ||currentLines.length>limits.maxAddedLines||beforeLines.length>limits.maxRemovedLines
    ||currentVias.length>(limits.maxAddedVias||0)||beforeVias.length>(limits.maxRemovedVias||0)
    ||!Number.isFinite(limits.maxAreaMil2)||(p.parameters.x1-p.parameters.x0)*(p.parameters.y1-p.parameters.y0)>limits.maxAreaMil2)fail('Replacement recovery exceeds the original bounded plan');
  return {schema:REPLACEMENT_RESTORE,net:p.net,originalOperationId:operationId,beforeLines,beforeVias,currentLines,currentVias,
    localPlan:p,targetBoard:before,currentPhysicalHash:physicalHash(current,{nativePrecision:true})};
}
export function buildRestorePlan(before,current,request,constraints,options={}){
  const {operationId}=options;
  if(request.action==='create_via')return buildViaRestorePlan(before,current,request,constraints,options);
  if(request.action==='connect_path')return buildAdditiveRestorePlan(before,current,request,constraints,options);
  if(request.action==='replace_copper')return buildReplacementRestorePlan(before,current,request,constraints,options);
  const p=request.parameters,net=p?.net,rules=constraints.pcb||constraints,limits=rules.localRepair;
  if(request.action!=='create_segment'||!net||(rules.groundNets||[]).includes(net)||net===rules.groundPour?.net)fail('只补偿单段信号线写入，不接管地铜或其他动作');
  if(before.readIntegrity?.complete===false||current.readIntegrity?.complete===false
    ||[before,current].some(b=>b.vias?.length||b.pours?.length||b.solidFills?.length))fail('补偿要求完整读回、无过孔/POUR/FILL');
  if(physicalHash(outside(before,net),{nativePrecision:true})!==physicalHash(outside(current,net),{nativePrecision:true}))fail('请求网络以外的对象变化，禁止自动补偿');
  const beforeLines=(before.lines||[]).filter(l=>l.net===net),currentLines=(current.lines||[]).filter(l=>l.net===net);
  if(!limits||!Number.isInteger(limits.maxRemovedLines)||!Number.isInteger(limits.maxAddedLines)||!(limits.maxAreaMil2>0)
    ||currentLines.length>limits.maxRemovedLines||beforeLines.length>limits.maxAddedLines||!currentLines.length
    ||[...beforeLines,...currentLines].some(l=>l.locked===true||!l.id))fail('补偿范围缺少显式预算、有效ID，或包含锁定导线');
  const source=[...beforeLines,p],xs=source.flatMap(l=>[l.x1-l.widthMil/2,l.x1+l.widthMil/2,l.x2-l.widthMil/2,l.x2+l.widthMil/2]),ys=source.flatMap(l=>[l.y1-l.widthMil/2,l.y1+l.widthMil/2,l.y2-l.widthMil/2,l.y2+l.widthMil/2]);
  if(![...xs,...ys].every(Number.isFinite))fail('补偿写前几何无效');
  const bounds={x0:Math.min(...xs),x1:Math.max(...xs),y0:Math.min(...ys),y1:Math.max(...ys)};
  if((bounds.x1-bounds.x0)*(bounds.y1-bounds.y0)>limits.maxAreaMil2||currentLines.some(l=>Math.min(l.x1,l.x2)-l.widthMil/2<bounds.x0-.0002||Math.max(l.x1,l.x2)+l.widthMil/2>bounds.x1+.0002||Math.min(l.y1,l.y2)-l.widthMil/2<bounds.y0-.0002||Math.max(l.y1,l.y2)+l.widthMil/2>bounds.y1+.0002))fail('实际铜箔超出可解释的写入影响范围');
  return {schema:'pcb-signal-restore/v1',net,originalOperationId:operationId,beforeLines,currentLines,bounds,targetBoard:before,currentPhysicalHash:physicalHash(current,{nativePrecision:true})};
}
export function verifyRestore(board,plan){
  if(!plan||board.readIntegrity?.complete===false)return {ok:false};
  if(plan.schema===REPLACEMENT_RESTORE){
    const v=verifyLocal(plan.targetBoard,board,plan.localPlan,{rollback:true,protectedNativePrecision:true});
    return {ok:v.ok,diff:{restores:plan.originalOperationId,removedLineIds:plan.currentLines.map(l=>l.id),
      removedViaIds:plan.currentVias.map(v=>v.id),createdLineIds:v.diff.createdLineIds,createdViaIds:v.diff.createdViaIds,restoredGeometry:v.ok}};
  }
  if(plan.schema===ADDITIVE_RESTORE){
    const ok=board.readIntegrity?.complete===true&&physicalHash(plan.targetBoard,{nativePrecision:true})===plan.targetPhysicalHash
      &&physicalHash(board,{nativePrecision:true})===plan.targetPhysicalHash;
    return {ok,diff:{restores:plan.originalOperationId,removedLineIds:plan.currentLines.map(l=>l.id),
      removedViaIds:plan.currentVias.map(v=>v.id),createdLineIds:[],restoredGeometry:ok}};
  }
  const actual=(board.lines||[]).filter(l=>l.net===plan.net);
  const ok=physicalHash(outside(plan.targetBoard,plan.net),{nativePrecision:true})===physicalHash(outside(board,plan.net),{nativePrecision:true})
    &&plan.beforeLines.every(l=>coveredLine(l,actual))&&actual.every(l=>coveredLine(l,plan.beforeLines));
  return {ok,diff:{restores:plan.originalOperationId,removedLineIds:plan.currentLines.map(l=>l.id),createdLineIds:actual.map(l=>l.id),restoredGeometry:ok}};
}
export function settleRestoredOriginal(taskId,plan,board,evidence){
  const original=unresolvedWrites(readOperations(taskId)).find(p=>p.operationId===plan.originalOperationId);if(!original)return;
  const v=verifyRestore(board,plan);if(!v.ok)fail('恢复状态不符，不能结算原失败动作');
  appendOperation(taskId,{kind:'rollback',operationId:original.operationId,at:new Date().toISOString(),verified:true,removedLineIds:v.diff.removedLineIds,removedViaIds:v.diff.removedViaIds,restoredLineIds:v.diff.createdLineIds,restoredViaIds:v.diff.createdViaIds,evidence});
  appendOperation(taskId,{kind:'reject',operationId:original.operationId,requestHash:original.requestHash,action:original.action,at:new Date().toISOString(),code:'READBACK_MISMATCH',recovered:true,verdict:'ROLLED_BACK',evidence});
}
export async function restoreUncertain(taskId,operationId,constraints,{recoveryLimitsFile}={}){return withWriterLease(taskId,async()=>{
  const state=requireState(taskId),pending=unresolvedWrites(readOperations(taskId)),p=pending[0],d=taskDirs(taskId);
  if(state.status!=='RECOVERY_REQUIRED'||pending.length!==1||p.operationId!==operationId||processAlive(p.pid))fail('只允许补偿唯一未结算且原执行进程已结束的动作');
  const image=read(path.join(d.evidenceDir,p.beforeEvidence)),rec=read(path.join(d.evidenceDir,'reconcile-'+p.dispatchId+'.json')),done=read(path.join(d.evidenceDir,p.executionFinished));
  if(physicalHash(image.board)!==p.beforePhysicalHash||actionRequestHash(image.request)!==p.requestHash||image.request.operationId!==operationId
    ||image.request.action!==p.action||rec.operationId!==operationId||rec.verdict!=='PARTIAL_OR_UNKNOWN'||done.finished!==true
    ||done.operationId!==operationId||done.dispatchId!==p.dispatchId||done.requestHash!==p.requestHash||done.taskId!==taskId)fail('写前、对账或执行完成凭证不符');
  if(readOperations(taskId).some(x=>x.kind==='commit'&&x.at>p.at))fail('原失败动作之后存在提交，禁止异常恢复');
  const actual=await readBoard(taskId);if(!actual.ok)return actual;
  assertDiagnosticThicknessAction(taskId,null,constraints,state,{board:actual.board});
  if(physicalHash(actual.board)!==rec.actualHash)fail('实际板已变，请先重新reconcile --resolve');
  const {saveProject}=await import('./journal.mjs');const saved=await saveProject(taskId,{reason:'before-signal-compensation',recoveryEvidence:true});if(!saved.ok)return saved;
  let act;
  if(['connect_path','create_via','replace_copper'].includes(image.request.action)){
    const result=read(path.join(d.evidenceDir,'act-'+operationId+'.json'));
    if(actionRequestHash(result.request)!==p.requestHash||physicalHash(result.afterBoard)!==rec.actualHash)fail('路径执行证据与当前对账不匹配');
    act=result.act;
  }
  let raw;
  try{raw=readBoundNative(taskId,actual.board).raw;}
  catch(error){
    const candidate=nativePcbGeometry(nativeFile(taskId));
    if(!singleViaRestoreSourceMatches(candidate,image.board,actual.board,image.request,act))throw error;
    raw=candidate;
  }
  const docs=raw.docs.filter(x=>x.docType==='PCB');
  assertDiagnosticThicknessAction(taskId,null,constraints,state,{board:actual.board,raw});
  if(docs.length!==1)fail('恢复需要唯一且匹配实际读回的原生PCB');
  const unlocked={lineIds:[],viaIds:[]};
  for(const r of docs[0].recs)if(r.body?.locked===false){if(r.type==='LINE')unlocked.lineIds.push(r.id);if(r.type==='VIA')unlocked.viaIds.push(r.id);}
  let recoveryLimits=null,effectiveConstraints=constraints;
  if(recoveryLimitsFile){
    if(image.request.action!=='connect_path')fail('Recovery-only limits apply only to additive paths');
    const file=path.resolve(recoveryLimitsFile),bytes=fs.readFileSync(file),declaration=JSON.parse(bytes);
    effectiveConstraints=boundRestoreConstraints(constraints,declaration,{taskId,revision:state.revision,operationId,
      requestHash:p.requestHash,actualPhysicalHash:physicalHash(actual.board),constraintsSha256:state.bindings.constraintsSha256});
    recoveryLimits={file,sha256:sha256(bytes),declaration};
  }
  const plan=buildRestorePlan(image.board,actual.board,image.request,effectiveConstraints,{operationId,act,unlocked,localPlan:image.localPlan});
  const closed=await closeWriterSession(taskId);if(!closed.ok)fail('失败现场关闭writer未成功');
  const archive=preserveProjectVersion(taskId,state,{kind:'failure'});
  appendOperation(taskId,{kind:'failure-archive',at:new Date().toISOString(),operationId,archive});
  const opened=await openWriterSession(taskId,state.bindings.projectPath);if(!opened.ok)fail('失败副本重开失败');
  const current=await readBoard(taskId);if(!current.ok||physicalHash(current.board,{nativePrecision:true})!==plan.currentPhysicalHash)fail('归档重开后板变化，禁止补偿');
  assertDiagnosticThicknessAction(taskId,null,constraints,state,{board:current.board});
  assertGeometryBudget(taskId);
  const restoreId='op-restore-'+crypto.randomBytes(8).toString('hex'),dispatchId=crypto.randomUUID();
  const request={action:'restore_uncertain',taskId,operationId:restoreId,parameters:{restores:operationId}},requestHash=actionRequestHash(request),beforeEvidence='before-'+restoreId+'.json',executionFinished='execution-'+dispatchId+'-finished.json';
  writeEvidence(taskId,beforeEvidence,{request,board:current.board,constraints,restorePlan:plan,archive,...(recoveryLimits?{recoveryLimits}:{})});
  appendOperation(taskId,{kind:'prepare',at:new Date().toISOString(),operationId:restoreId,action:request.action,requestHash,beforeEvidence,beforePhysicalHash:physicalHash(current.board),beforeGeometryHash:geometryHash(current.board),dispatchId,executionFinished,observedRevision:state.revision,pid:process.pid});
  const fault=readFault(taskId);await faultPause(taskId,fault,'after-prepare');
  const argsFile=path.join(d.evidenceDir,restoreId+'-args.json');writeEvidence(taskId,path.basename(argsFile),{action:plan.schema===ADDITIVE_RESTORE?'restore_additions':plan.schema===REPLACEMENT_RESTORE?'restore_replacement':'restore_signal',restorePlan:plan,...(fault?{fault}:{}),execution:{taskId,operationId:restoreId,requestHash,dispatchId,finishedPath:path.join(d.evidenceDir,executionFinished)}});
  const sess=await requireWriterSession(taskId);if(!sess.ok)fail('补偿准备后写会话丢失，必须对账');
  appendOperation(taskId,{kind:'dispatch',at:new Date().toISOString(),operationId:restoreId,dispatchId,sessionId:sess.sessionId});
  appendOperation(taskId,{kind:'geometry-dispatch',at:new Date().toISOString(),operationId:restoreId,action:'restore_uncertain'});
  const r=await invokeFileArgs(sess.sessionId,path.join(import.meta.dirname,'code','agent-act.js'),{argsFile,timeoutMs:fault?.stage.endsWith('-delay')?2000:120000,label:'interactive/restore'});
  await faultPause(taskId,fault,'after-invoke');
  const after=await readBoard(taskId),v=after.ok?verifyRestore(after.board,plan):{ok:false},evidence=restoreId+'.json';
  writeEvidence(taskId,evidence,{act:r.value||r.error,verify:v,restorePlan:plan,archive,board:after.board});
  if(!r.ok||r.value?.ok!==true||!v.ok){appendOperation(taskId,{kind:'uncertain',at:new Date().toISOString(),operationId:restoreId,action:'restore_uncertain',evidence});return {ok:false,status:'RECOVERY_REQUIRED',message:'补偿未完整验证，继续阻断；禁止重发',archive,evidence};}
  appendOperation(taskId,{kind:'commit',at:new Date().toISOString(),operationId:restoreId,action:'restore_uncertain',requestHash,committedRevision:state.revision+1,diff:v.diff,evidence,afterPhysicalHash:physicalHash(after.board)});
  await faultPause(taskId,fault,'after-commit');
  settleRestoredOriginal(taskId,plan,after.board,evidence);
  const ops=readOperations(taskId),accepted=ops.filter(x=>x.kind==='commit').length,rejected=ops.filter(x=>x.kind==='reject').length,deduplicated=ops.filter(x=>x.kind==='deduplicated').length;
  const next={...state,status:'ACTIVE',revision:state.revision+1,geometryHash:geometryHash(after.board),lastOperationId:restoreId,counts:{accepted,rejected,deduplicated,actions:accepted+rejected+deduplicated}};writeState(taskId,next);
  return {ok:true,status:'RESTORED',revision:next.revision,restores:operationId,archive,verify:v,note:'失败工程已保留；恢复的是写前几何，原生ID可改变，原失败历史保留'};
});}
