/** Product stages are independent of write/recovery status. Old receipts remain historical. */
import fs from 'node:fs';
import path from 'node:path';
import {ProtocolError,sha256,stableStringify} from './protocol.mjs';
import {canonicalBoardAngles,canonicalNativeStackup,physicalHash} from './task.mjs';
import {nativePcbGeometry} from '../scripts/pcb-native-geometry.mjs';
import {verifyDiagnosticRoutingBinding,evaluateDiagnosticRoutingException} from './diagnostic-routing.mjs';
import {diagnosticThicknessRoutingBinding,diagnosticThicknessReview,diagnosticThicknessRoutingActive} from './diagnostic-thickness-routing.mjs';
import {confirmedSessionClose} from './cold-audit.mjs';
import {verifyBoardThickness,verifyBoardThicknessReceipt} from '../workflow/lib/board-thickness.mjs';
import {verifyRoutingInputReview} from './routing-input.mjs';
const copper=new Set(['create_segment','connect_path','create_via','plan_ground','apply_pours','finish_copper','ripup_local','replace_copper','plan_route','apply_route','restore_route_partial','repair_ground_access','modify_pad_heatwelding']);
export function initialWorkflow(){return {schema:'pcb-review-workflow/v1',stage:'LAYOUT',reviewRequired:true,currentReview:null,routingApproval:null};}
export function layoutFingerprint(board){
  board=canonicalBoardAngles(board);
  const n=x=>typeof x==='number'?Math.round(x*10000)/10000:Array.isArray(x)?x.map(n):x&&typeof x==='object'?Object.fromEntries(Object.entries(x).map(([k,v])=>[k,n(v)])):x;
  return sha256(stableStringify(canonicalBoardAngles(n({copperLayers:board.copperLayers,outline:board.outline,
    ...(board.nativeStackup?{nativeStackup:canonicalNativeStackup(board.nativeStackup)}:{}),
    components:(board.components||[]).map(c=>({...c,pads:[...(c.pads||[])].sort((a,b)=>stableStringify(a).localeCompare(stableStringify(b)))})).sort((a,b)=>a.componentId.localeCompare(b.componentId))}))));
}
/** Historical layout identity, used only to revalidate an already-signed review. */
export function legacyLayoutFingerprint(board){
  const n=x=>typeof x==='number'?Math.round(x*10000)/10000:Array.isArray(x)?x.map(n):x&&typeof x==='object'?Object.fromEntries(Object.entries(x).map(([k,v])=>[k,n(v)])):x;
  return sha256(stableStringify(n({copperLayers:board.copperLayers,outline:board.outline,
    components:(board.components||[]).map(c=>({...c,pads:[...(c.pads||[])].sort((a,b)=>stableStringify(a).localeCompare(stableStringify(b)))})).sort((a,b)=>a.componentId.localeCompare(b.componentId))})));
}
/** A current review may be old; a legacy fingerprint is accepted only when it
 * reproduces the signed review. Live copper still requires the current
 * fingerprint, so legacy compatibility cannot authorize a changed board. */
export function reviewLayoutCurrent(review,board){
  if(!review)return false;
  if(layoutFingerprint(board)===review.layoutFingerprint)return true;
  // Historical receipts cannot discard newly available thickness or stackup evidence.
  return !board.nativeStackup&&!review.board?.nativeStackup&&legacyLayoutFingerprint(board)===review.layoutFingerprint;
}
export function reviewFilesCurrent(review){
  /* The review JSON cannot contain its own post-write hash. New reviews omit
     that self entry; older archives may list it, so ignore only the exact
     review file itself. Every captured project/artifact file remains bound. */
  const self=review?.coordinatesPath;
  return !!review&&Array.isArray(review.files)&&review.files.length>0&&review.files.every(f=>
    (!!self&&f?.path===self)||(!!f?.path&&fs.existsSync(f.path)&&sha256(fs.readFileSync(f.path))===f.sha256));
}
/** Every copper permission reopens the explicitly hash-bound exception and design facts. */
export function diagnosticRoutingPermission(state,board){
  const review=state.workflow?.currentReview,approval=state.workflow?.routingApproval;
  const active=!!(review?.diagnosticException||review?.diagnosticAcceptance||review?.diagnosticBinding||approval?.diagnosticExceptionHash);
  if(!active)return {active:false,allowed:true};
  try{
    const binding=review.diagnosticBinding,exception=review.diagnosticException;
    if(state.authoringMode!=='ai-single-object'||review.diagnosticAcceptance?.ok!==true
      ||review.diagnosticAcceptance.routingAllowed!==true||review.diagnosticAcceptance.status!=='EXCEPTION_ACCEPTED_NOT_VERIFIED'
      ||review.nativeDrcGate?.ok!==false||review.nativeDrcGate.status!=='FAIL'||!exception?.exceptionHash
      ||approval?.diagnosticExceptionHash!==exception.exceptionHash||!binding||binding.exceptionHash!==exception.exceptionHash)
      throw Error('诊断布线例外没有与当前审阅及批准同时绑定');
    const readBound=(file,expected)=>{
      if(typeof file!=='string'||!path.isAbsolute(file)||!/^([a-f0-9]{64})$/.test(expected)
        ||!fs.existsSync(file)||sha256(fs.readFileSync(file))!==expected)throw Error('诊断布线绑定文件缺失或哈希改变');
      return JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
    };
    const actualException=readBound(binding.exceptionPath,binding.exceptionSha256);
    if(stableStringify(actualException)!==stableStringify(exception))throw Error('诊断布线审阅例外与文件不一致');
    const map=binding.documentUuidMapPath?readBound(binding.documentUuidMapPath,binding.documentUuidMapSha256):[];
    const reviewedBoard=review.files.map(f=>{
      if(typeof f?.path!=='string'||!f.path.toLowerCase().endsWith('.json'))return null;
      try{const payload=JSON.parse(fs.readFileSync(f.path,'utf8').replace(/^\uFEFF/,''));
        return payload?.schema==='pcb-cold-board/v1'&&payload.board?payload.board:null;}catch{return null;}
    }).find(Boolean)||null;
    if(typeof binding.nativeFile!=='string'||!path.isAbsolute(binding.nativeFile)
      ||path.dirname(path.resolve(binding.nativeFile))!==path.resolve(path.dirname(state.bindings.projectPath),'pcb'))
      throw Error('诊断布线原生文件不属于当前独立工程');
    const raw=nativePcbGeometry(binding.nativeFile);
    if(board.project?.pcbUuid&&raw.docs.filter(d=>d.docType==='PCB'&&d.meta.uuid===board.project.pcbUuid).length!==1)
      throw Error('诊断布线原生 PCB 身份与当前实际读回不符');
    const hasDrc=['drc','drcError','drcUnavailable'].some(key=>Object.hasOwn(board,key));
    const verify=hasDrc?evaluateDiagnosticRoutingException:verifyDiagnosticRoutingBinding;
    const proof=verify({board,raw,exception:actualException,documentUuidMap:map.pairs||map,nativeReferenceFiles:review.files,reviewedBoard});
    return {active:true,allowed:proof.ok===true&&proof.routingAllowed===true,exceptionHash:exception.exceptionHash,proof,
      nativeDrcStatus:review.nativeDrcGate?.status,manufacturingAllowed:false};
  }catch(error){return {active:true,allowed:false,manufacturingAllowed:false,reason:String(error.message||error)};}
}
export function reviewThicknessPermission(review,board,constraints={}){
  const pcb=constraints.pcb||constraints;
  const receipt=verifyBoardThicknessReceipt(pcb,review?.project?.project?.checks);
  if(!receipt.configured||!receipt.ok)return receipt;
  if(review?.project?.status!=='PASS'||review.coldOpenConsistent!==true||review.coldProof?.bothNativeReadbacksBound!==true)
    return {ok:false,configured:true,reason:'Nominal thickness requires the current saved, cold-open project review'};
  const measured=verifyBoardThickness(pcb,board);
  return {ok:measured.ok,configured:true,receipt,measured};
}
const diagnosticThicknessDecisionCurrent=(binding,decision)=>decision?.source===binding.source
  &&(decision.approvedBy===binding.approvedBy
    ||binding.approvedBy==='user'&&decision.approvedBy==='agent-under-user-delegation');
export function diagnosticThicknessRoutingPermission(state,board,constraints={}){
  const pcb=constraints.pcb||constraints,review=state?.workflow?.currentReview;
  if(!diagnosticThicknessRoutingActive(pcb,state))
    return {active:false,allowed:false};
  try{
    const binding=diagnosticThicknessRoutingBinding(pcb,state,{taskId:state?.bindings?.diagnosticThicknessRouting?.taskId});
    const approval=state?.workflow?.routingApproval;
    if(review?.diagnosticThicknessAcceptance?.ok!==true
      ||stableStringify(review.diagnosticThicknessAcceptance.binding)!==stableStringify(binding)
      ||review.coldOpenConsistent!==true||review.coldProof?.bothNativeReadbacksBound!==true
      ||review.coldProof?.postCloseNativeBound!==true
      ||!confirmedSessionClose(review.writerSessionClose,review.writerSessionClose?.sessionId)
      ||!confirmedSessionClose(review.coldSessionClose,review.coldSessionClose?.sessionId)
      ||review.writerSessionClose.sessionId===review.coldSessionClose.sessionId)
      throw Error('诊断板厚布线要求当前关闭确认及独立冷开的完整审阅');
    if(approval?.diagnosticThicknessAuthorizationSha256!==binding.authorizationSha256)
      throw Error('诊断板厚授权哈希未绑定到当前布线批准');
    if(!diagnosticThicknessDecisionCurrent(binding,approval))
      throw Error('诊断板厚批准来源或审阅身份与当前授权不符');
    const raw=diagnosticThicknessNativeRaw(state,board);
    const result=diagnosticThicknessReview({pcb,state,taskId:binding.taskId,board,raw,layout:review?.layout,project:review?.project,diagnosticAcceptance:review?.diagnosticAcceptance});
    return {active:true,allowed:result?.ok===true&&result.routingAllowed===true,binding,...result};
  }catch(error){return {active:true,allowed:false,reason:String(error.message||error)};}
}
function diagnosticThicknessNativeRaw(state,board){
  const file=state?.workflow?.currentReview?.diagnosticBinding?.nativeFile;
  if(typeof file!=='string'||!path.isAbsolute(file)||!state?.bindings?.projectPath
    ||path.dirname(path.resolve(file))!==path.resolve(path.dirname(state.bindings.projectPath),'pcb'))
    throw Error('诊断板厚的原生文件必须属于当前独立工程');
  const raw=nativePcbGeometry(file),pcbs=raw.docs.filter(doc=>doc.docType==='PCB');
  if(pcbs.length!==1||!board?.project?.pcbUuid||pcbs[0].meta.uuid!==board.project.pcbUuid)
    throw Error('诊断板厚的当前原生 PCB 身份与读回不符');
  return raw;
}
export function routingPermission(state,board,constraints={}, {allowTrialOnly=false}={}){
  if(state?.bindings?.placementOnly||Object.hasOwn(constraints.pcb||constraints,'placementOnly'))
    return {enforced:true,allowed:false,stage:state?.workflow?.stage||'LAYOUT',scope:'placement-only',status:'NOT_VERIFIED',reason:'Placement-only authorization prohibits routing and full PCB acceptance'};
  const w=state.workflow;
  if(w?.routingApproval?.trialOnly===true&&!allowTrialOnly)
    return {enforced:true,allowed:false,stage:w.stage,scope:'native-routing-trial',reason:'Trial approval does not authorize writes to the working PCB'};
  const diagnostic=diagnosticRoutingPermission(state,board);
  const thickness=reviewThicknessPermission(w?.currentReview,board,constraints);
  const diagnosticThickness=diagnosticThicknessRoutingPermission(state,board,constraints);
  if(!w?.reviewRequired)return diagnostic.active||thickness.configured||diagnosticThickness.active?{enforced:true,allowed:false,stage:'LEGACY_UNSTAGED',diagnostic,thickness,diagnosticThickness}
    :{enforced:false,allowed:true,stage:'LEGACY_UNSTAGED'};
  const r=w.currentReview,a=w.routingApproval;
  const inputs=r&&['sourceHash','netlistSha256','constraintsSha256'].every(k=>r.bindings?.[k]===state.bindings?.[k]);
  const layoutCurrent=reviewLayoutCurrent(r,board);
  const thicknessAllowed=diagnosticThickness.active?diagnosticThickness.allowed:thickness.ok;
  const allowed=!!r&&w.stage==='ROUTING'&&a?.approved===true&&a.reviewId===r.reviewId&&a.layoutFingerprint===r.layoutFingerprint&&inputs&&layoutCurrent&&reviewFilesCurrent(r)&&diagnostic.allowed&&thicknessAllowed;
  return {enforced:true,allowed:!!allowed,stage:w.stage,reviewId:r?.reviewId||null,layoutCurrent,inputsCurrent:!!inputs,
    ...(diagnostic.active?{diagnostic}: {}),...(thickness.configured?{thickness}:{}),...(diagnosticThickness.active?{diagnosticThickness}: {})};
}
const wholeBoardActions=new Set(['plan_layout','apply_layout','plan_route','apply_route']);
export function assertAuthoringAllows(state,request){
  if(state?.authoringMode!=='ai-single-object')return;
  if(wholeBoardActions.has(request.action))throw new ProtocolError('CONSTRAINT_VIOLATION',
    '当前任务为 AI 单对象作者模式：禁止 '+request.action+' 整板批量决策；请一次一个 place_component/move_component 或一条连接，算法候选只能作为参考');
}
export function assertAuthoringLayoutComplete(state){
  if(state?.authoringMode!=='ai-single-object')return {enforced:false,ok:true,seededRefs:[]};
  const seededRefs=Object.entries(state.coordSources||{}).filter(([,source])=>source==='generated_seed').map(([ref])=>ref).sort();
  if(state.adoptedLayout?.schema==='pcb-adopted-layout/v1'&&state.adoptedLayout.identityEqual===true&&state.adoptedLayout.lineCount===0&&state.adoptedLayout.viaCount===0&&state.adoptedLayout.pourCount===0){if(seededRefs.length)throw new ProtocolError('CONSTRAINT_VIOLATION','采用已审阅布局仍含未声明来源的 generated_seed',{seededRefs});return {enforced:true,ok:true,seededRefs:[],adopted:true,sourceReviewId:state.adoptedLayout.sourceReviewId};}
  if(seededRefs.length)throw new ProtocolError('CONSTRAINT_VIOLATION',
    'AI 单对象作者模式禁止把算法初始布局提交审阅：仍有 '+seededRefs.length+' 个器件为 generated_seed（'+seededRefs.slice(0,12).join(',')+(seededRefs.length>12?'…':'')+'）；必须逐个 place_component/move_component 并由 AI 明确取舍',
    {seededRefs});
  return {enforced:true,ok:true,seededRefs:[]};
}
export function assertStageAllows(state,request,board,constraints={}){
  if(!copper.has(request.action)&&request.action!=='finalize')return;
  const s=routingPermission(state,board,constraints);
  if(!s.allowed)throw new ProtocolError('CONSTRAINT_VIOLATION','尚无对当前布局有效的用户布线确认；先 save --for-review，等待用户确认该版本后 approve --stage routing',s);
}
export function updateLayoutStage(state,board,{routedPlacement}={}){
  const w=state.workflow;if(!w?.reviewRequired||!w.currentReview)return state;
  if(!reviewLayoutCurrent(w.currentReview,board))return {...state,workflow:{...w,stage:'LAYOUT',routingApproval:null,currentReview:null,lastInvalidatedReview:w.currentReview.reviewId,
    routedPlacementReview:routedPlacement&&w.stage==='ROUTING'&&w.routingApproval?.approved===true
      ?{review:w.currentReview,approval:w.routingApproval,revision:state.revision,...routedPlacement}:null}};
  return state;
}
export function approveReviewedLayout(state,review,board,decision,constraints={}){
  if(state.workflow?.reopenedRoutingRework&&decision.budget!==undefined)throw new ProtocolError('CONSTRAINT_VIOLATION','Reopened routing review cannot renew the existing budget');
  if(state?.bindings?.placementOnly||Object.hasOwn(constraints.pcb||constraints,'placementOnly'))
    throw new ProtocolError('CONSTRAINT_VIOLATION','仅布局授权禁止布线批准；原板厚及其他工程阻断仍保留');
  if(!state.workflow?.reviewRequired||!review||decision.reviewId!==review.reviewId||!reviewFilesCurrent(review)
    ||!reviewLayoutCurrent(review,board)||!['sourceHash','netlistSha256','constraintsSha256'].every(k=>review.bindings?.[k]===state.bindings?.[k]))
    throw new ProtocolError('STALE_STATE','布局审阅版本、输入或审阅工程已改变；重新保存当前布局供用户确认');
  if(decision.approved!==true)return {...state,workflow:{...state.workflow,stage:'AWAITING_LAYOUT_REVIEW',routingApproval:null}};
  if(review.routingElectrical){
    if(decision.budget!==undefined)throw new ProtocolError('CONSTRAINT_VIOLATION','Electrical review cannot renew the routing budget');
    verifyRoutingInputReview(state,review,board,constraints);
  }
  if(state.adoptedRouting&&!review.routedPlacement&&!review.routingElectrical){
    const p=review.adoptedRoutingReview,netlists=review.adoptedNetlists?.checks;
    const current=state.adoptedRouting;
    if(p?.schema!=='pcb-adopted-routing-review-proof/v1'||p.ok!==true||p.strictTransitionsExcluded!==true
      ||p.revision!==state.revision||review.revision!==state.revision||p.adoption?.sha256!==current.sha256
      ||p.adoption?.path!==current.path||!fs.existsSync(current.path)||sha256(fs.readFileSync(current.path))!==current.sha256
      ||p.physicalHash!==physicalHash(board,{nativePrecision:true,canonicalAngles:true})
      ||p.ownership?.ok!==true||p.copper?.ok!==true||review.layout?.status!=='PASS'||review.project?.status!=='PASS'
      ||review.nativeDrcGate?.ok!==true||review.coldOpenConsistent!==true||review.coldProof?.postCloseNativeBound!==true
      ||!confirmedSessionClose(review.writerSessionClose,review.writerSessionClose?.sessionId)
      ||!confirmedSessionClose(review.coldSessionClose,review.coldSessionClose?.sessionId)
      ||review.writerSessionClose.sessionId===review.coldSessionClose.sessionId
      ||!['COMPONENT_IDENTITY','NET_TOPOLOGY_READBACK','INDEPENDENT_NETLIST'].every(k=>netlists?.[k]?.status==='PASS'))
      throw new ProtocolError('STALE_STATE','Adopted routing approval requires current strict owned-copper cold review and fresh netlists');
    const adopted=JSON.parse(fs.readFileSync(current.path,'utf8'));
    if(!adopted.nativeFile||sha256(fs.readFileSync(adopted.nativeFile))!==review.coldProof.postCloseNativeSha256)
      throw new ProtocolError('STALE_STATE','Adopted native bytes changed after cold review');
  }
  const thickness=reviewThicknessPermission(review,board,constraints);
  const diagnosticThicknessActive=diagnosticThicknessRoutingActive(constraints.pcb||constraints,{...state,workflow:{...state.workflow,currentReview:review}});
  let thicknessDiagnostic=null;
  if(diagnosticThicknessActive){
    try{thicknessDiagnostic=diagnosticThicknessReview({pcb:constraints.pcb||constraints,state,taskId:state.bindings?.diagnosticThicknessRouting?.taskId,
      board,raw:diagnosticThicknessNativeRaw({...state,workflow:{...state.workflow,currentReview:review}},board),layout:review.layout,project:review.project,diagnosticAcceptance:review.diagnosticAcceptance});}
    catch(error){thicknessDiagnostic={ok:false,reason:String(error.message||error)};}
  }
  if(diagnosticThicknessActive?!thicknessDiagnostic?.ok:!thickness.ok)throw new ProtocolError('STALE_STATE','当前名义板厚或审阅板厚证明不满足声明；重新冷开验收并生成布局审阅',thicknessDiagnostic||thickness);
  if(typeof decision.source!=='string'||!decision.source.trim())throw new ProtocolError('PROTOCOL_INVALID','布线确认需要记录用户明确指令来源');
  const diagnostic=review.diagnosticException||review.diagnosticAcceptance||review.diagnosticBinding;
  let diagnosticExceptionHash;
  if(diagnostic){
    const scope=Array.isArray(decision.scope)?decision.scope:[decision.scope];
    if(state.authoringMode!=='ai-single-object'||(!thicknessDiagnostic?.ok&&(review.layout?.status!=='PASS'||review.project?.status!=='PASS'))
      ||review.diagnosticAcceptance?.status!=='EXCEPTION_ACCEPTED_NOT_VERIFIED'||review.nativeDrcGate?.ok!==false||review.nativeDrcGate?.status!=='FAIL'
      ||!scope.includes('diagnostic-routing')||decision.diagnosticExceptionHash!==review.diagnosticException?.exceptionHash
      ||decision.source!==review.diagnosticException.authorization?.source
      ||decision.approvedBy&&decision.approvedBy!=='user'&&!(thicknessDiagnostic?.ok&&diagnosticThicknessDecisionCurrent(thicknessDiagnostic.binding,decision)))
      throw new ProtocolError('CONSTRAINT_VIOLATION','诊断布线须保留原生DRC失败，绑定明确用户指令、diagnostic-routing范围及当前例外哈希');
    diagnosticExceptionHash=decision.diagnosticExceptionHash;
    const trial={...state,workflow:{...state.workflow,currentReview:review,routingApproval:{diagnosticExceptionHash}}};
    const current=diagnosticRoutingPermission(trial,board);
    if(!current.allowed)throw new ProtocolError('STALE_STATE','诊断布线例外绑定已过期，重新审阅当前工程',current);
  }else if(decision.diagnosticExceptionHash)throw new ProtocolError('CONSTRAINT_VIOLATION','当前审阅没有可批准的诊断布线例外');
  if(thicknessDiagnostic?.ok===true){
    if(!Array.isArray(decision.scope)?decision.scope!=='diagnostic-routing':!decision.scope.includes('diagnostic-routing'))
      throw new ProtocolError('CONSTRAINT_VIOLATION','诊断板厚布线须绑定 diagnostic-routing 范围');
    if(decision.diagnosticThicknessAuthorizationSha256!==thicknessDiagnostic.binding.authorizationSha256)
      throw new ProtocolError('CONSTRAINT_VIOLATION','诊断板厚授权哈希与当前授权文件不符');
    if(!diagnosticThicknessDecisionCurrent(thicknessDiagnostic.binding,decision))
      throw new ProtocolError('CONSTRAINT_VIOLATION','诊断板厚批准必须如实绑定授权来源及委托身份');
    const trial={...state,workflow:{...state.workflow,currentReview:review,routingApproval:{source:decision.source,approvedBy:decision.approvedBy,
      diagnosticThicknessAuthorizationSha256:decision.diagnosticThicknessAuthorizationSha256}}};
    const current=diagnosticThicknessRoutingPermission(trial,board,constraints);
    if(!current.allowed)throw new ProtocolError('STALE_STATE','诊断板厚授权或冷开审阅已过期',current);
  }else if(decision.diagnosticThicknessAuthorizationSha256)
    throw new ProtocolError('CONSTRAINT_VIOLATION','当前审阅没有可批准的诊断板厚授权');
  return {...state,workflow:{...state.workflow,stage:'ROUTING',routingApproval:{approved:true,reviewId:review.reviewId,layoutFingerprint:review.layoutFingerprint,approvedAt:new Date().toISOString(),source:decision.source,approvedBy:decision.approvedBy||'user',
    ...(Array.isArray(decision.scope)&&decision.scope.includes('native-routing-trial')?{trialOnly:true}:{}),
    ...(diagnosticExceptionHash?{diagnosticExceptionHash,scope:['diagnostic-routing'],manufacturingAllowed:false}: {}),
    ...(thicknessDiagnostic?.ok?{diagnosticThicknessAuthorizationSha256:thicknessDiagnostic.binding.authorizationSha256,scope:['diagnostic-routing'],manufacturingAllowed:false,pcbVerified:false}: {})}}};
}
