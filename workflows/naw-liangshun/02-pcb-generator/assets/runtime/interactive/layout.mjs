/** Version-bound whole-layout planning using actual native footprints and original project preferences. */
import fs from 'node:fs';
import path from 'node:path';
import { planLayout, predictPlacementGeometry, verifyLayout } from '../workflow/lib/layout-only.mjs';
import { verifyProjectConstraints } from '../workflow/lib/project-constraints.mjs';
import {projectPlan} from '../workflow/lib/project-plan.mjs';
import {nativeFootprintFor} from '../workflow/lib/native-mechanical-geometry.mjs';
import { ProtocolError, sha256, stableStringify, COORD_SOURCE_VALUES, COORD_SOURCES } from './protocol.mjs';
import { assertNoPendingWrites, assertRevision, assertWritable, requireState, physicalHash, geometryHash,
  taskDirs, writeJson, appendOperation, readOperations } from './task.mjs';
import { withWriterLease } from './session.mjs';
import { readBoard } from './observe.mjs';
import { saveForFinishing, readBoundNative, readBoundLayoutNative, readNativeLayoutFile } from './finishing.mjs';
import { buildInitialization, verifyInitialization } from './initialization.mjs';
import {nativePlacementNodes,geometryBox,placementPolicy,evaluatePlacement,sameComponentAngle,boxInset,PLACEMENT_EPS} from '../workflow/lib/placement-geometry.mjs';
import {nativeCopperOutline} from '../scripts/pcb-copper-boundary.mjs';
import {parseSimpleOutline,sameSimpleOutline} from '../scripts/pcb-simple-outline.mjs';
import {inspectNativeRoutingQuality} from './routing-quality.mjs';
import {placementOnlyDeclaration,placementOnlyResult} from './placement-only.mjs';
import {diagnosticThicknessRoutingActive} from './diagnostic-thickness-routing.mjs';
import {canonicalEdge} from '../workflow/lib/connector-orientation.mjs';
import {verifyFootprintRevisionProvenance} from './footprint-revision.mjs';
import {nativeStandaloneVias} from '../scripts/pcb-footprint-vias.mjs';
import {pendingServicePoseConstraints,POSE_REVISION_SCHEMA,servicePlanProgress} from './layout-service-plan.mjs';
import {routingStylePolicy} from '../workflow/lib/routing-style-policy.mjs';
import {padSegmentDistance,rectSegmentDistance,circleRectDistance} from './geometry.mjs';
import {reviewFilesCurrent,reviewLayoutCurrent} from './stages.mjs';
import {confirmedSessionClose} from './cold-audit.mjs';

const fail=m=>{throw new ProtocolError('CONSTRAINT_VIOLATION',m);};
function unroutedTargetCopperCheck(before,after,circuit,ref,board,coordSources){
  const bad=reason=>({ok:false,reason});
  if(board?.readIntegrity?.complete!==true||circuit.pcb.placementOnly
    ||circuit.components.some(c=>!COORD_SOURCE_VALUES.includes(coordSources[c.ref])||coordSources[c.ref]===COORD_SOURCES.GENERATED_SEED))
    return bad('Complete readback and a fully decided layout are required');
  if([before,after].some(raw=>raw.ok!==true||raw.invalid?.length||!Array.isArray(raw.lines)||!Array.isArray(raw.vias)
    ||!Array.isArray(raw.pours)||!Array.isArray(raw.solidFills)||raw.pours.length||raw.solidFills.length
    ||raw.fills?.length||raw.tears?.length||raw.unsupportedCopper?.length))return bad('Unsupported or derived copper cannot be moved around');
  const projection=raw=>({lines:raw.lines,vias:raw.vias,footprintVias:raw.footprintVias??[]});
  if(stableStringify(projection(before))!==stableStringify(projection(after)))return bad('Protected copper changed');
  const old=nativePlacementNodes(before,circuit).find(n=>n.ref===ref),next=nativePlacementNodes(after,circuit).find(n=>n.ref===ref);
  if(!old||!next||before.footprintVias?.some(v=>v.ref===ref))return bad('Target geometry or footprint via unsupported');
  if(stableStringify(old)===stableStringify(next)
    &&stableStringify(before.pads.filter(p=>p.ref===ref))===stableStringify(after.pads.filter(p=>p.ref===ref)))
    return {ok:true,scope:'Exact unchanged component geometry and unchanged protected copper; no placement displacement'};
  const pads=before.pads.filter(p=>p.ref===ref).map(p=>({...p,x:p.rx??p.x,y:p.ry??p.y,w:p.hw*2,h:p.hh*2,rotationDeg:p.ang}));
  const clearance=Number(circuit.pcb.clearanceMil)||6,box=geometryBox(next.geometry,next);
  if(!pads.length||!box||!Number.isFinite(clearance)||clearance<0)return bad('Target geometry or clearance unverified');
  if(pads.some(p=>![p.x,p.y,p.w,p.h,p.rotationDeg].every(Number.isFinite)||p.w<=0||p.h<=0))return bad('Target pad geometry incomplete');
  for(const l of before.lines){
    if(!l.id||![l.x1,l.y1,l.x2,l.y2,l.w,l.layer].every(Number.isFinite)||l.w<=0)return bad('Line geometry incomplete');
    for(const p of pads)if(p.net===l.net&&(p.through||p.layer===l.layer)
      &&padSegmentDistance(p,l)<=l.w/2+.0002)return bad('Target still touches existing copper');
    if(rectSegmentDistance(box,l)<l.w/2+clearance-.0002)return bad('Destination obstructs protected copper');
  }
  for(const v of before.vias){
    if(!v.id||![v.x,v.y,v.diameter,v.holeDiameter].every(Number.isFinite)||v.diameter<=v.holeDiameter||v.holeDiameter<=0)return bad('Via geometry incomplete');
    for(const p of pads)if(p.net===v.net&&padSegmentDistance(p,{x1:v.x,y1:v.y,x2:v.x,y2:v.y})<=v.diameter/2+.0002)return bad('Target still touches existing via');
    if(circleRectDistance(v.x,v.y,v.diameter/2,box)<clearance-.0002)return bad('Destination obstructs protected via');
  }
  return {ok:true,scope:'Unrouted target only; all existing copper unchanged; no pours, FILL or teardrops'};
}
/** Bind measured material geometry without promoting a generated frame to a mechanical requirement. */
export function bindNativeLayoutOutline(raw,circuit,board,{referenceOutline}={}){
  if(raw.ok===false||raw.invalid?.length||raw.docs?.some(doc=>doc.docType==='PCB'
    &&doc.recs.some(rec=>rec.type==='DELETE_DOC'&&rec.body?.isDelete)))fail('原生 PCB 主文档无效或已删除');
  const native=nativeCopperOutline(raw),outline=parseSimpleOutline(native);
  if(!outline.ok)fail('布局需要唯一有效的原生板框: '+outline.reason);
  for(const [label,reported] of [['缓存',raw.outline],['EDA',board?.outline]]){
    if(reported!==undefined&&!sameSimpleOutline(native,reported,.11))fail(label+'板框与原生主文档不一致');
  }
  if(referenceOutline!==undefined&&!sameSimpleOutline(native,referenceOutline,.11))fail('布局动作改变了原生板框');
  const pcb=circuit.pcb||{},fixed=pcb.outline!==undefined&&pcb.outlineEstimated!==true;
  if(fixed&&!sameSimpleOutline(pcb.outline,native,.11))fail('原生板框与显式工程板框不一致');
  const outlineBinding={source:'native-pcb-main-document',unit:'mil',
    pcbUuid:raw.docs.find(doc=>doc.docType==='PCB').meta?.uuid??null,
    primitiveId:native.id??null,path:outline.path,projectMechanicalConstraint:fixed};
  return {raw:{...raw,outline},outline,outlineBinding,
    circuit:fixed?circuit:{...circuit,pcb:{...pcb,outline:outline.path,outlineEstimated:true}}};
}
export function nativePlacementView(board,raw,circuit){
  const nodes=new Map(nativePlacementNodes({...raw,nativeStackup:board.nativeStackup??raw.nativeStackup},circuit).map(x=>[x.ref,x]));
  const boxes=new Map([...nodes].map(([ref,n])=>[ref,geometryBox(n.geometry,n)]));
  if(board.components.some(c=>!boxes.has(c.ref)))fail('原生封装外廓未覆盖全部实际器件，禁止退回仅焊盘检查');
  return {...board,components:board.components.map(c=>({...c,nativeEnvelope:boxes.get(c.ref),nativePlacementGeometry:nodes.get(c.ref).geometry,
    ...(nodes.get(c.ref).mechanical?{nativeMechanicalGeometry:nodes.get(c.ref).mechanical}:{})}))};
}
/** Initialization needs the same native body/hole evidence as later placement checks. */
export function verifyPreparedInitialization(board,{file,circuit,setup}){
  const {raw}=readNativeLayoutFile(file,board);
  const result=verifyInitialization({...nativePlacementView(board,raw,circuit),docs:raw.docs},setup);
  return {...result,nativeFile:file,nativeSha256:sha256(fs.readFileSync(file))};
}
/** Authoring selects the decision maker, never the project's validation scope. */
export function authoringCircuitPolicy(circuit,state,{layoutOnly=false}={}){
  if(state?.authoringMode!=='ai-single-object'||!layoutOnly)return circuit;
  return {...circuit,pcb:{...circuit.pcb,authoringMode:state.authoringMode,layoutStrategySource:'ai-single-object'}};
}
/** A completed and approved cold review retires transition poses, never service constraints. */
export function servicePlanReviewComplete(review,record,evidence,bindings,pcb){
  try{
    const b=review?.board;
    if(evidence?.schema!=='pcb-bound-layout-service-plan/v1'||record?.kind!=='layout-review'
      ||review?.schema!=='pcb-layout-review/v1'||review.reviewId!==record.reviewId||review.revision!==record.revision
      ||record.layoutFingerprint!==review.layoutFingerprint||record.projectPath!==review.projectPath
      ||review.bindings?.constraintsSha256!==evidence.afterHash
      ||!['sourceHash','netlistSha256'].every(k=>review.bindings?.[k]===bindings?.[k])
      ||review.layout?.status!=='PASS'||review.project?.status!=='PASS'||review.nativeDrcGate?.ok!==true
      ||review.coldOpenConsistent!==true||review.coldProof?.bothNativeReadbacksBound!==true
      ||review.coldProof?.postCloseNativeBound!==true||!b||b.readIntegrity?.complete!==true
      ||!Array.isArray(b.components)||!b.components.length||b.lines?.length||b.vias?.some(v=>!v.footprintVia)
      ||b.pours?.length||b.solidFills?.length||!reviewFilesCurrent(review)||!reviewLayoutCurrent(review,b)
      ||!confirmedSessionClose(review.writerSessionClose,review.writerSessionClose?.sessionId)
      ||!confirmedSessionClose(review.coldSessionClose,review.coldSessionClose?.sessionId)
      ||review.writerSessionClose.sessionId===review.coldSessionClose.sessionId
      ||stableStringify(pcb.layoutServices)!==stableStringify(evidence.request.layoutServices)
      ||stableStringify(pcb.escapeCorridors)!==stableStringify(evidence.request.escapeCorridors))return false;
    const expected=[...(evidence.poses||[]).map(p=>p.ref),...(evidence.protectedPoses||[]).map(p=>p.ref)];
    if(!evidence.poses?.length||expected.length!==b.components.length||new Set(expected).size!==expected.length
      ||new Set(b.components.map(c=>c.ref)).size!==b.components.length||b.components.some(c=>!expected.includes(c.ref)))return false;
    return servicePlanProgress(b.components.map(c=>({ref:c.ref,id:c.componentId,x:c.x,y:c.y,
      rotation:c.rotationDeg,layer:c.layerId})),evidence).complete;
  }catch{return false;}
}
function hasCompletedServicePlanReview(taskId,state,pcb,evidence){
  const ops=readOperations(taskId);
  const approved=new Set(ops.filter(o=>{
    if(o.kind!=='routing-approval'||o.approved!==true||!o.decisionFile||!o.decisionSha256)return false;
    try{const bytes=fs.readFileSync(o.decisionFile),decision=JSON.parse(bytes);
      return sha256(bytes)===o.decisionSha256&&decision.approved===true&&decision.reviewId===o.reviewId;
    }catch{return false;}
  }).map(o=>o.reviewId));
  for(const row of ops.filter(o=>o.kind==='layout-review'&&approved.has(o.reviewId)).reverse()){
    try{
      const review=JSON.parse(fs.readFileSync(path.join(path.dirname(row.projectPath),'layout-review.json'),'utf8'));
      if(servicePlanReviewComplete(review,row,evidence,state.bindings,pcb))return true;
    }catch{/* Missing historical evidence cannot retire a transition. */}
  }
  return false;
}
export function layoutCircuitForState(taskId,constraints,state,options={}){
  let circuit=authoringCircuitPolicy(projectCircuit(taskId,constraints,options),state,options);
  if(options.layoutOnly&&state?.workflow?.stage==='ADOPTED_REWORK'){
    const binding=state.adoptedRouting;
    if(!binding||sha256(fs.readFileSync(binding.path))!==binding.sha256)fail('Adopted placement inventory changed');
    const adoption=JSON.parse(fs.readFileSync(binding.path,'utf8')),defects=adoption.bindings?.baselineDefects;
    if(adoption.taskId!==taskId||!defects||sha256(fs.readFileSync(defects.path))!==defects.sha256)fail('Adopted defect inventory changed');
    const inventory=JSON.parse(fs.readFileSync(defects.path,'utf8'));
    circuit={...circuit,pcb:{...circuit.pcb,adoptedPlacementTransition:{taskId,adoptionSha256:binding.sha256,defects:inventory.defects}}};
  }
  const service=state?.layoutServicePlan;
  if(options.layoutOnly&&service){
    const text=fs.readFileSync(service.file,'utf8');
    if(sha256(text)!==service.sha256)fail('服务组布局计划证据已改变');
    const evidence=JSON.parse(text);
    if(hasCompletedServicePlanReview(taskId,state,circuit.pcb,evidence)){
      // Strict current layout/copper checks still run; there are no pending-pose exemptions.
    }else if(service.constraintsSha256===state.bindings?.constraintsSha256){
      circuit={...circuit,pcb:{...circuit.pcb,layoutServiceTransition:{poses:evidence.poses,protectedPoses:evidence.protectedPoses,evidence:service.file,
        ...(evidence.request?.schema===POSE_REVISION_SCHEMA?{poseDeclarations:true}:{})}}};
    }else if(!completedInheritedServicePlan(state,circuit.pcb,evidence))fail('服务组布局计划约束绑定已改变');
  }
  const revision=state?.layoutRequirementsRevision;
  if(options.layoutOnly&&revision&&revision.constraintsSha256===state.bindings?.constraintsSha256
    &&sha256(fs.readFileSync(revision.constraintsPath))===revision.constraintsSha256)
    return {...circuit,pcb:{...circuit.pcb,layoutRequirementsTransition:revision.pending}};
  return circuit;
}

// A completed parent transition is provenance only. The child must pass strict layout checks under its own constraints.
export function completedInheritedServicePlan(state,pcb,evidence){
  const branch=state.branchedFrom,adopted=state.adoptedLayout,service=state.layoutServicePlan,source=state.workflow?.continuationSource;
  if(adopted?.schema!=='pcb-adopted-layout/v1'||adopted.identityEqual!==true||!branch?.savedLayoutId||!source
    ||branch.savedLayoutId!==adopted.sourceReviewId||evidence?.schema!=='pcb-bound-layout-service-plan/v1'||evidence.taskId!==branch.taskId
    ||service.constraintsSha256!==evidence.afterHash||sha256(stableStringify(source.constraints))!==source.constraintsHash)return false;
  const original=source.constraints.pcb||source.constraints;
  if(['layoutServices','escapeCorridors'].some(k=>stableStringify(pcb[k])!==stableStringify(original[k])))return false;
  const review=JSON.parse(fs.readFileSync(adopted.sourceReviewPath,'utf8'));
  if(review.reviewId!==adopted.sourceReviewId||review.revision!==branch.revision||review.bindings?.constraintsSha256!==service.constraintsSha256
    ||review.layout?.status!=='PASS'||review.project?.status!=='PASS'||review.coldOpenConsistent!==true
    ||!reviewFilesCurrent(review)||!reviewLayoutCurrent(review,review.board))return false;
  return servicePlanProgress(review.board.components.map(c=>({ref:c.ref,id:c.componentId,x:c.x,y:c.y,
    rotation:c.rotationDeg,layer:c.layerId})),evidence).complete;
}
/** Imported seeds may remain unfinished, but a single action cannot inherit their defects. */
export function verifyIncrementalPlacement(before,after,circuit,ref,{coordSources={},beforeGeometry,geometry,board,taskId}={}){
  const baselineOutline=bindNativeLayoutOutline(before,circuit);
  const actualOutline=bindNativeLayoutOutline(after,circuit,undefined,{referenceOutline:baselineOutline.outline});
  before=baselineOutline.raw;after=actualOutline.raw;circuit=actualOutline.circuit;
  beforeGeometry??=verifyLayout(before,circuit);geometry??=verifyLayout(after,circuit);
  const baseline=nativePlacementNodes(before,circuit),actual=nativePlacementNodes(after,circuit),pending=[],violations=[];
  const baseByRef=new Map(baseline.map(n=>[n.ref,n])),actualByRef=new Map(actual.map(n=>[n.ref,n]));
  const expected=circuit.components.map(c=>c.ref).sort(),actualRefs=actual.map(n=>n.ref).sort();
  const sameRefs=stableStringify(expected)===stableStringify(actualRefs)&&actualByRef.size===actual.length
    &&stableStringify(baseline.map(n=>n.ref).sort())===stableStringify(actualRefs);
  if(!sameRefs)violations.push({rule:'COMPONENT_IDENTITY',reason:'Component set is missing, duplicated or different'});
  const nativeLocked=after.docs.filter(d=>d.docType==='PCB').flatMap(d=>d.recs.filter(r=>r.type==='COMPONENT'&&r.body.locked===true).map(r=>r.body.attrs?.Designator));
  const locked=new Set([...(circuit.pcb.lockedRefs||[]),...nativeLocked]),eligible=new Set(actual.filter(n=>n.ref!==ref&&coordSources[n.ref]==='generated_seed'&&!locked.has(n.ref)).map(n=>n.ref));
  const placementOnly=circuit.pcb.layoutOnly===true&&circuit.pcb.placementOnly
    ? placementOnlyResult(circuit.pcb,{ok:true,checks:[]},board,{taskId:taskId??circuit.interactiveTaskId}) : null;
  const manualEligible=new Set(placementOnly?.ok===true?actual.filter(n=>n.ref!==ref&&coordSources[n.ref]==='user_preferred'&&!locked.has(n.ref)).map(n=>n.ref):[]);
  const manualBoundaryEligible=new Set(placementOnly?.ok===true?actual.filter(n=>n.ref!==ref&&coordSources[n.ref]==='user_preferred').map(n=>n.ref):[]);
  const unchanged=new Set();
  for(const node of actual){
    if(node.ref===ref)continue;
    if(stableStringify(node)===stableStringify(baseByRef.get(node.ref)))unchanged.add(node.ref);
    else violations.push({rule:'PROTECTED_PLACEMENT',ref:node.ref,reason:'An unrequested component changed'});
  }
  const target=actualByRef.get(ref),policy=placementPolicy(circuit.pcb),outline=nativeCopperOutline(after);
  if(!target||target.id!==baseByRef.get(ref)?.id)violations.push({rule:'COMPONENT_IDENTITY',ref});
  const targetCheck=target?evaluatePlacement(actual.map(n=>({...n,box:geometryBox(n.geometry,n)})),target,target,outline,policy):null;
  if(!targetCheck?.ok)violations.push({rule:'TARGET_PLACEMENT',ref,detail:targetCheck});
  if(locked.has(ref))violations.push({rule:'LOCKED_OBJECT',ref});
  const permitted=refs=>refs.every(r=>eligible.has(r)&&unchanged.has(r));
  const untouchedManual=refs=>refs.every(r=>(eligible.has(r)||manualEligible.has(r))&&unchanged.has(r))&&refs.some(r=>manualEligible.has(r));
  const untouchedAdopted=refs=>{
    const transition=circuit.pcb.adoptedPlacementTransition;
    if(!transition||transition.taskId!==taskId||refs.includes(ref)||!refs.every(r=>unchanged.has(r))
      ||!transition.defects.some(d=>d.rule==='componentGap'&&stableStringify([...d.objects].sort())===stableStringify([...refs].sort())))return false;
    return refs.every(r=>{const a=placementNativeSnapshot(before,baseByRef.get(r)),b=placementNativeSnapshot(after,actualByRef.get(r));
      return a&&b&&samePlacementNativeSnapshot(a,b);});
  };
  const pairDistance=(nodes,refs)=>{
    const a=nodes.find(n=>n.ref===refs[0]),b=nodes.find(n=>n.ref===refs[1]);
    if(!a||!b)return null;
    return evaluatePlacement([{...b,box:geometryBox(b.geometry,b)}],a,a,outline,policy).conflicts.find(c=>c.ref===b.ref)??null;
  };
  const oldOutside=new Set(beforeGeometry.outside),oldPairs=new Set(beforeGeometry.overlaps.map(pair=>stableStringify([...pair].sort())));
  for(const other of geometry.outside){
    if(oldOutside.has(other)&&permitted([other]))pending.push({rule:'UNPLACED_SEED_BOARD_EDGE',ref:other,status:'PENDING',unchanged:true});
    else if(oldOutside.has(other)&&manualBoundaryEligible.has(other)&&unchanged.has(other)){
      const prior=baseByRef.get(other),current=actualByRef.get(other);
      const beforeInsetMil=boxInset(geometryBox(prior.geometry,prior),outline),actualInsetMil=boxInset(geometryBox(current.geometry,current),outline);
      if(beforeInsetMil!==null&&actualInsetMil!==null&&beforeInsetMil>=-PLACEMENT_EPS&&actualInsetMil>=-PLACEMENT_EPS
        &&actualInsetMil>=beforeInsetMil-PLACEMENT_EPS)
        pending.push({rule:'UNCHANGED_USER_PREFERRED_BOARD_EDGE',ref:other,status:'PENDING',unchanged:true,
          beforeInsetMil,actualInsetMil,requiredMil:policy.edgeClearanceMil,improvementMil:actualInsetMil-beforeInsetMil});
      else violations.push({rule:'BOARD_EDGE',ref:other});
    }
    else violations.push({rule:'BOARD_EDGE',ref:other});
  }
  for(const pair of geometry.overlaps){
    if(oldPairs.has(stableStringify([...pair].sort()))&&untouchedAdopted(pair))pending.push({rule:'UNCHANGED_ADOPTED_GAP',refs:pair,status:'PENDING',unchanged:true,finalReviewAccepted:false});
    else if(oldPairs.has(stableStringify([...pair].sort()))&&permitted(pair))pending.push({rule:'UNPLACED_SEED_OVERLAP',refs:pair,status:'PENDING',unchanged:true});
    else if(oldPairs.has(stableStringify([...pair].sort()))&&untouchedManual(pair)){
      const prior=pairDistance(baseline,pair),current=pairDistance(actual,pair);
      if(prior?.reason==='GAP_TOO_SMALL'&&current?.reason==='GAP_TOO_SMALL'&&current.distanceMil>=prior.distanceMil-1e-7)
        pending.push({rule:'UNCHANGED_USER_PREFERRED_GAP',refs:pair,status:'PENDING',unchanged:true,
          beforeDistanceMil:prior.distanceMil,actualDistanceMil:current.distanceMil,requiredMil:policy.componentGapMil,
          improvementMil:current.distanceMil-prior.distanceMil});
      else violations.push({rule:'COMPONENT_COLLISION',refs:pair});
    }
    else violations.push({rule:'COMPONENT_COLLISION',refs:pair});
  }
  const serviceProgress=circuit.pcb.layoutServiceTransition?servicePlanProgress(actual,circuit.pcb.layoutServiceTransition):null;
  const transitionExit=serviceProgress?.ok&&!geometry.escapeCorridors.unsupported?.length&&geometry.escapeCorridors.violations.every(v=>serviceProgress.pending.includes(v.core)||serviceProgress.pending.includes(v.component));
  if(serviceProgress){
    const planned=circuit.pcb.layoutServiceTransition.poses.find(p=>p.ref===ref);
    const a=actualByRef.get(ref),b=baseByRef.get(ref);
    const unchangedTarget=a&&b&&a.id===b.id&&a.x===b.x&&a.y===b.y&&sameComponentAngle(a.rotation,b.rotation,.00011)&&a.layer===b.layer;
    if(!serviceProgress.ok||planned&&serviceProgress.pending.includes(ref)&&!unchangedTarget)violations.push({rule:'SERVICE_PLAN_POSE',ref,progress:serviceProgress});
    if(transitionExit&&!geometry.escapeCorridors.ok)pending.push({rule:'SERVICE_PLAN_EXIT_PENDING',status:'PENDING',refs:serviceProgress.pending});
  }
  if(geometry.fixedViolations.length||geometry.escapeBandViolations.length||!geometry.placementIntent.ok||(!geometry.escapeCorridors.ok&&!transitionExit)
    ||geometry.edgeMountChecks?.some(c=>c.status!=='PASS'))violations.push({rule:'DECLARED_PLACEMENT_CONSTRAINT',reason:'A declared placement constraint is not verified'});
  const hasCopper=[before,after].some(raw=>nativeStandaloneVias(raw).length||['lines','pours','solidFills','fills','tears','unsupportedCopper'].some(key=>raw[key]?.length));
  const copperPlacement=hasCopper?unroutedTargetCopperCheck(before,after,circuit,ref,board,coordSources):null;
  if(hasCopper&&!copperPlacement.ok)violations.push({rule:'LAYOUT_HAS_COPPER',reason:copperPlacement.reason});
  const manualGapProgress=placementOnly?{beforePairs:beforeGeometry.overlaps,remainingPairs:geometry.overlaps,
    resolvedPairs:beforeGeometry.overlaps.filter(pair=>!geometry.overlaps.some(current=>stableStringify([...current].sort())===stableStringify([...pair].sort()))),
    beforeCount:beforeGeometry.overlaps.length,remainingCount:geometry.overlaps.length,
    resolvedCount:beforeGeometry.overlaps.length-geometry.overlaps.length}:null;
  const manualBoundaryProgress=placementOnly?{beforeRefs:beforeGeometry.outside,remainingRefs:geometry.outside,
    resolvedRefs:beforeGeometry.outside.filter(other=>!geometry.outside.includes(other)),
    beforeCount:beforeGeometry.outside.length,remainingCount:geometry.outside.length,
    resolvedCount:beforeGeometry.outside.length-geometry.outside.length}:null;
  return {ok:!violations.length,status:violations.length?'FAIL':pending.length?'INCREMENTAL_PLACEMENT_PENDING':'PASS',pending,violations,
    ...(placementOnly?{scopeStatus:'PLACEMENT_ONLY_NOT_VERIFIED',strictOk:false,manualGapProgress,manualBoundaryProgress}:{}),
    outlineBinding:actualOutline.outlineBinding,...(copperPlacement?{copperPlacement}:{}),
    targetVerified:targetCheck?.ok===true,fullLayoutVerified:geometry.ok,
    scope:'Untouched generated seed defects may remain pending. Authorized placement-only scope also records unchanged positive user-preferred gaps and nonnegative board-edge clearance deficits. Targets, new or worsened defects, mechanical constraints and final review remain strict.'};
}
function placementSeedSnapshot(raw,node){
  const rows=raw.docs.filter(doc=>doc.docType==='PCB').flatMap(doc=>doc.recs.filter(rec=>rec.type==='COMPONENT'));
  const matches=rows.filter(rec=>rec.id===node.id||rec.body.attrs?.Designator===node.ref);
  if(matches.length!==1||matches[0].id!==node.id||matches[0].body.attrs?.Designator!==node.ref)return null;
  const component=matches[0],{uuid,footprint}=nativeFootprintFor(raw,component);
  if(!footprint)return null;
  const records=footprint.recs.filter(rec=>rec.type==='PAD').map(rec=>({id:rec.id,body:rec.body}));
  const pads=raw.pads.filter(pad=>pad.ref===node.ref);
  if(!records.length||records.length!==pads.length||new Set(records.map(rec=>rec.id)).size!==records.length
    ||new Set(pads.map(pad=>pad.id)).size!==pads.length
    ||records.some(rec=>!pads.some(pad=>pad.id===component.id+rec.id)))return null;
  const padNets=raw.docs.find(doc=>doc.docType==='PCB').recs.filter(rec=>rec.type==='PAD_NET'&&rec.idParsed?.[1]===component.id)
    .map(rec=>({id:rec.id,body:rec.body}));
  const sorted=items=>[...items].sort((a,b)=>String(a.id).localeCompare(String(b.id)));
  return {node,component:{id:component.id,body:component.body},footprintUuid:uuid,
    padRecords:sorted(records),padNets:sorted(padNets),pads:sorted(pads)};
}
export function samePlacementNativeSnapshot(a,b){
  const next=structuredClone(b);
  const angle=(old,current,key)=>{
    if(old&&current&&Number.isFinite(old[key])&&Number.isFinite(current[key])&&sameComponentAngle(old[key],current[key],.00011))current[key]=old[key];
  };
  angle(a?.component?.body,next?.component?.body,'angle');
  for(const p of next?.pads||[]){const prior=a?.pads?.find(q=>q.id===p.id);angle(prior,p,'ang');}
  return stableStringify(a)===stableStringify(next);
}
export function placementNativeSnapshot(raw,node){
  const pcbDocs=raw.docs.filter(doc=>doc.docType==='PCB');
  if(pcbDocs.length!==1)return null;
  const rows=pcbDocs[0].recs.filter(rec=>rec.type==='COMPONENT'&&rec.body.attrs?.Designator===node.ref);
  if(rows.length!==1||rows[0].id!==node.id)return null;
  const component=rows[0],{uuid,footprint}=nativeFootprintFor(raw,component);
  if(!footprint)return null;
  const padRecords=footprint.recs.filter(rec=>rec.type==='PAD');
  const pads=raw.pads.filter(pad=>pad.ref===node.ref);
  if(!padRecords.length||padRecords.length!==pads.length
    ||new Set(padRecords.map(rec=>rec.id)).size!==padRecords.length
    ||new Set(pads.map(pad=>pad.id)).size!==pads.length
    ||padRecords.some(rec=>!pads.some(pad=>pad.id===component.id+rec.id)))return null;
  const padNets=pcbDocs[0].recs.filter(rec=>rec.type==='PAD_NET'&&rec.idParsed?.[1]===component.id);
  if(new Set(padNets.map(rec=>rec.id)).size!==padNets.length
    ||padNets.some(rec=>!padRecords.some(pad=>pad.id===rec.idParsed?.[3])))return null;
  const sorted=(items,key)=>[...items].sort((a,b)=>key(a).localeCompare(key(b)));
  const footprintRecords=sorted(footprint.recs.map(rec=>({type:rec.type,id:rec.id,body:rec.body})),rec=>rec.type+'|'+String(rec.id));
  return {node,component:{id:component.id,body:component.body},footprintUuid:uuid,footprintRecords,
    pads:sorted(pads,pad=>String(pad.id)),padNets:sorted(padNets.map(rec=>({id:rec.id,body:rec.body})),rec=>String(rec.id))};
}
function defaultConnectorEdgeProof(raw,circuit,ref,check,nodes){
  try{
    const matches=projectPlan(circuit).connectors.filter(item=>item.ref===ref);
    if(matches.length!==1)return null;
    const item=matches[0],declared=canonicalEdge(item.edge??'auto');
    const outline=parseSimpleOutline(nativeCopperOutline(raw));
    const node=nodes.filter(candidate=>candidate.ref===ref);
    if(!outline.ok||node.length!==1)return null;
    const box=geometryBox(node[0].geometry,node[0]),inset=boxInset(box,outline);
    if(inset===null||inset < -PLACEMENT_EPS)return null;
    const {x0,x1,y0,y1}=outline.bbox;
    const distances={left:box.x0-x0,right:x1-box.x1,top:box.y0-y0,bottom:y1-box.y1};
    const nearestDistance=Math.min(...Object.values(distances));
    const edge=declared==='auto'?Object.keys(distances).find(key=>distances[key]===nearestDistance):declared;
    if(!Object.hasOwn(distances,edge)||distances[edge]>nearestDistance+PLACEMENT_EPS)return null;
    if(canonicalEdge(check.edge??'auto')!==declared||!Number.isFinite(check.distanceMil)
      ||Math.abs(check.distanceMil-distances[edge])>.2)return null;
    return {edge,distanceMil:distances[edge],insetMil:inset,nearestDistanceMil:nearestDistance};
  }catch{return null;}
}
/** Preserve project failures while unchanged connector seeds await their own strict single-object action. */
export function verifyIncrementalPlacementProject(before,after,circuit,ref,{coordSources={},beforeProject,project,board,taskId}={}){
  const pcb=circuit.pcb||{},serviceProgress=pcb.layoutServiceTransition?servicePlanProgress(nativePlacementNodes(after,circuit),pcb.layoutServiceTransition):null;
  const interim=pendingServicePoseConstraints(pcb,serviceProgress);
  if(interim!==pcb)project=verifyProjectConstraints(after,{...circuit,pcb:interim},{includeArrangementDiagnostics:false});
  else project??=verifyProjectConstraints(after,circuit);
  if(circuit.pcb?.layoutOnly===true&&circuit.pcb.placementOnly)
    project=placementOnlyResult(circuit.pcb,project,board,{taskId:taskId??circuit.interactiveTaskId});
  const pending=[],violations=[],failures=project.checks.filter(check=>check.status!=='PASS');
  if(interim!==pcb)pending.push({rule:'SERVICE_POSE_DECLARATIONS_PENDING',status:'PENDING',
    refs:serviceProgress.pending,evidence:pcb.layoutServiceTransition.evidence});
  const placementScope=pcb.layoutOnly===true&&pcb.placementOnly
    ?placementOnlyResult(pcb,{ok:true,checks:[]},board,{taskId:taskId??circuit.interactiveTaskId}):null;
  const placementScopeValid=placementScope?.ok===true&&placementScope.scopeStatus==='PLACEMENT_ONLY_NOT_VERIFIED';
  const enabled=pcb.authoringMode==='ai-single-object'&&pcb.layoutOnly===true
    &&!Object.hasOwn(pcb,'connectors')&&!Object.hasOwn(pcb,'connectorInsetMil');
  const explicitSeedEnabled=pcb.authoringMode==='ai-single-object'&&pcb.layoutOnly===true
    &&Array.isArray(pcb.connectors)&&[before,after].every(raw=>raw.ok===true&&!raw.invalid?.length
      &&['lines','pours','solidFills'].every(key=>Array.isArray(raw[key])&&raw[key].length===0)&&nativeStandaloneVias(raw).length===0);
  const userPreferredDefaultEdgeEnabled=placementScopeValid&&pcb.authoringMode==='ai-single-object'
    &&Array.isArray(pcb.connectors)&&!Object.hasOwn(pcb,'connectorInsetMil')&&[before,after].every(raw=>raw.ok===true&&!raw.invalid?.length
      &&['lines','pours','solidFills'].every(key=>Array.isArray(raw[key])&&raw[key].length===0)&&nativeStandaloneVias(raw).length===0);
  const inferred=enabled?new Set(projectPlan(circuit).connectors.filter(connector=>connector.inferred===true).map(connector=>connector.ref)):new Set();
  let baseline,actual;
  const transitions=pcb.layoutRequirementsTransition||[];
  const serviceTarget=pcb.layoutServiceTransition?.poses.find(p=>p.ref===ref);
  const oldTarget=nativePlacementNodes(before,circuit).find(n=>n.ref===ref),newTarget=nativePlacementNodes(after,circuit).find(n=>n.ref===ref);
  const serviceTargetUnchanged=oldTarget&&newTarget&&oldTarget.id===newTarget.id&&oldTarget.x===newTarget.x&&oldTarget.y===newTarget.y&&sameComponentAngle(oldTarget.rotation,newTarget.rotation,.00011)&&oldTarget.layer===newTarget.layer;
  if(serviceProgress&&(!serviceProgress.ok||(!serviceTarget&&!serviceTargetUnchanged)))violations.push({rule:'SERVICE_PLAN_POSE',ref,progress:serviceProgress});
  if((enabled||explicitSeedEnabled||userPreferredDefaultEdgeEnabled||transitions.length)&&failures.length){
    beforeProject??=verifyProjectConstraints(before,circuit);
    baseline=nativePlacementNodes(before,circuit);actual=nativePlacementNodes(after,circuit);
  }
  const locked=new Set([...(pcb.lockedRefs||[]),...[before,after].flatMap(raw=>raw.docs.filter(doc=>doc.docType==='PCB')
    .flatMap(doc=>doc.recs.filter(rec=>rec.type==='COMPONENT'&&rec.body.locked===true).map(rec=>rec.body.attrs?.Designator)))]);
  for(const check of failures){
    if(serviceProgress?.ok&&(!serviceTarget||!serviceProgress.pending.includes(ref)||serviceTargetUnchanged)&&check.status==='FAIL'){
      const serviceRule=check.rule.startsWith('SERVICE_')&&check.refs?.some(r=>serviceProgress.pending.includes(r));
      const exitRule=check.rule==='ESCAPE_CORRIDORS'&&!check.unsupported?.length&&check.violations?.every(v=>serviceProgress.pending.includes(v.core)||serviceProgress.pending.includes(v.component));
      if(serviceRule||exitRule){pending.push({rule:'SERVICE_PLAN_PENDING',status:'PENDING',sourceRule:check.rule,refs:serviceProgress.pending,evidence:pcb.layoutServiceTransition.evidence});continue;}
    }
    if(placementScopeValid&&check.rule==='BOARD_THICKNESS'&&['FAIL','NOT_VERIFIED'].includes(check.status)){
      pending.push({rule:'PLACEMENT_ONLY_DEFERRED_BOARD_THICKNESS',status:'PENDING',sourceCheck:check});
      continue;
    }
    const other=check.rule.startsWith('CONNECTOR_EDGE:')?check.rule.slice('CONNECTOR_EDGE:'.length):null;
    const explicitRef=/^CONNECTOR_(?:EDGE|ORIENTATION):(.+)$/.exec(check.rule)?.[1];
    const prior=beforeProject?.checks.filter(old=>old.rule===check.rule)||[];
    const transition=transitions.filter(item=>item.ref===other&&item.check.rule===check.rule);
    if(explicitSeedEnabled&&other&&other!==ref&&!locked.has(other)&&transition.length===1
      &&check.status==='FAIL'&&prior.length===1&&stableStringify(prior[0])===stableStringify(check)
      &&stableStringify(transition[0].check)===stableStringify(check)){
      const old=baseline.filter(node=>node.ref===other),current=actual.filter(node=>node.ref===other);
      if(old.length===1&&current.length===1){
        const a=placementNativeSnapshot(before,old[0]),b=placementNativeSnapshot(after,current[0]);
        if(a&&b&&stableStringify(a)===stableStringify(b)
          &&sha256(stableStringify(a))===transition[0].nativeSnapshotSha256){
          pending.push({rule:'REVISED_CONNECTOR_REQUIREMENT_PENDING',ref:other,status:'PENDING',unchanged:true,sourceRule:check.rule});
          continue;
        }
      }
    }
    let explicitSnapshot=null;
    if(explicitSeedEnabled&&check.status==='FAIL'&&explicitRef&&explicitRef!==ref&&!locked.has(explicitRef)
      &&coordSources[explicitRef]==='generated_seed'
      &&pcb.connectors.filter(item=>item?.ref===explicitRef&&item.inferred!==true).length===1
      &&pcb.connectors.filter(item=>item?.ref===explicitRef).length===1
      &&circuit.components.filter(component=>component.ref===explicitRef).length===1
      &&project.checks.filter(item=>item.rule===check.rule).length===1&&prior.length===1&&prior[0].status==='FAIL'
      &&stableStringify(prior[0])===stableStringify(check)){
      const old=baseline.filter(node=>node.ref===explicitRef),current=actual.filter(node=>node.ref===explicitRef);
      if(old.length===1&&current.length===1&&old[0].id===current[0].id
        &&baseline.filter(node=>node.id===old[0].id).length===1&&actual.filter(node=>node.id===current[0].id).length===1){
        const a=placementNativeSnapshot(before,old[0]),b=placementNativeSnapshot(after,current[0]);
        if(a&&b&&stableStringify(a)===stableStringify(b))explicitSnapshot=a;
      }
    }
    let snapshot=null;
    if(enabled&&check.status==='FAIL'&&other&&other!==ref&&inferred.has(other)&&!locked.has(other)
      &&coordSources[other]==='generated_seed'&&circuit.components.filter(component=>component.ref===other).length===1
      &&project.checks.filter(item=>item.rule===check.rule).length===1&&prior.length===1&&prior[0].status==='FAIL'
      &&stableStringify(prior[0])===stableStringify(check)){
      const old=baseline.filter(node=>node.ref===other),current=actual.filter(node=>node.ref===other);
      if(old.length===1&&current.length===1&&old[0].id===current[0].id
        &&baseline.filter(node=>node.id===old[0].id).length===1&&actual.filter(node=>node.id===current[0].id).length===1){
        const a=placementSeedSnapshot(before,old[0]),b=placementSeedSnapshot(after,current[0]);
        if(a&&b&&stableStringify(a)===stableStringify(b))snapshot=a;
      }
    }
    let userPreferredSnapshot=null,edgeProof=null;
    if(!snapshot&&userPreferredDefaultEdgeEnabled&&check.status==='FAIL'&&other&&other!==ref&&!locked.has(other)
      &&coordSources[other]==='user_preferred'&&pcb.connectors.filter(connector=>connector?.ref===other).length===1
      &&circuit.components.filter(component=>component.ref===other).length===1
      &&project.checks.filter(item=>item.rule===check.rule).length===1&&prior.length===1&&prior[0].status==='FAIL'
      &&stableStringify(prior[0])===stableStringify(check)){
      const old=baseline.filter(node=>node.ref===other),current=actual.filter(node=>node.ref===other);
      if(old.length===1&&current.length===1&&old[0].id===current[0].id
        &&baseline.filter(node=>node.id===old[0].id).length===1&&actual.filter(node=>node.id===current[0].id).length===1){
        const a=placementNativeSnapshot(before,old[0]),b=placementNativeSnapshot(after,current[0]);
        edgeProof=defaultConnectorEdgeProof(after,circuit,other,check,actual);
        if(a&&b&&stableStringify(a)===stableStringify(b)&&edgeProof)userPreferredSnapshot=a;
      }
    }
    if(explicitSnapshot)pending.push({rule:'UNPLACED_SEED_DECLARED_CONNECTOR',ref:explicitRef,componentId:explicitSnapshot.node.id,
      status:'PENDING',unchanged:true,sourceRule:check.rule,beforeCheck:prior[0],actualCheck:check,
      nativeSnapshotSha256:sha256(stableStringify(explicitSnapshot))});
    else if(snapshot)pending.push({rule:'UNPLACED_SEED_INFERRED_CONNECTOR_EDGE',ref:other,componentId:snapshot.node.id,
      status:'PENDING',unchanged:true,sourceRule:check.rule,beforeCheck:prior[0],actualCheck:check,
      nativeSnapshotSha256:sha256(stableStringify(snapshot))});
    else if(userPreferredSnapshot)pending.push({rule:'UNCHANGED_USER_PREFERRED_DEFAULT_CONNECTOR_EDGE',ref:other,
      componentId:userPreferredSnapshot.node.id,status:'PENDING',unchanged:true,sourceRule:check.rule,
      reason:'未声明 connectorInsetMil 时仅将软件默认20mil布局目标差异保留为旧缺陷；该默认值不是用户指定的制造净空依据。',
      beforeCheck:prior[0],actualCheck:check,...edgeProof,
      nativeSnapshotSha256:sha256(stableStringify(userPreferredSnapshot))});
    else violations.push(check);
  }
  if(project.ok!==true&&!failures.length)violations.push({rule:'PROJECT_EVIDENCE',status:'NOT_VERIFIED'});
  return {ok:!violations.length,status:violations.length?'FAIL':pending.length?'INCREMENTAL_PROJECT_PENDING':'PASS',
    pending,violations,project,fullProjectVerified:interim===pcb&&project.ok===true&&project.strictOk!==false,
    ...(project.placementOnly?{placementOnly:project.placementOnly,scopeStatus:project.scopeStatus,strictOk:project.strictOk}:{}),
    scope:'Only identity-proven unchanged generated-seed connector position/orientation failures, plus authorized placement-only user-preferred default connector inset differences with the full envelope still inside the board, may remain pending during a single-object action. Declared connector seed deferral requires a copper-free board. Unknown evidence, other constraints, the target and final project review remain strict.'};
}
export function bindPlacementProjectRules(rules,raw,circuit,board,{coordSources={},taskId}={}){
  raw={...raw,nativeStackup:board?.nativeStackup??raw.nativeStackup};
  let beforeGeometry,beforeProject,bound;
  return {...rules,regularityCircuit:circuit,placementProjectCheck:(ref,pose)=>{
    try{
      bound??=bindNativeLayoutOutline(raw,circuit,board);
      const predicted=predictPlacementGeometry(bound.raw,{[ref]:{x:pose.x,y:pose.y,rotation:pose.rotation,layer:pose.layer}});
      const geometry=verifyLayout(predicted,bound.circuit),project=verifyProjectConstraints(predicted,bound.circuit,{includeArrangementDiagnostics:false});
      beforeGeometry??=verifyLayout(bound.raw,bound.circuit);
      const incremental=verifyIncrementalPlacement(bound.raw,predicted,bound.circuit,ref,{coordSources,beforeGeometry,geometry,board,taskId});
      beforeProject??=verifyProjectConstraints(bound.raw,bound.circuit,{includeArrangementDiagnostics:false});
      const incrementalProject=verifyIncrementalPlacementProject(bound.raw,predicted,bound.circuit,ref,{coordSources,beforeProject,project,board,taskId});
      return {ok:incremental.ok&&incrementalProject.ok,geometry,project:incrementalProject.project,incremental,incrementalProject,
        pending:[...incremental.pending,...incrementalProject.pending],outlineBinding:bound.outlineBinding};
    }catch(e){return {ok:false,status:'NOT_VERIFIED',reason:String(e.message||e)};}
  }};
}
/** Re-evaluate saved native readback; source identity/protected-record proof remains a separate prerequisite. */
export function verifyPlacementNativeApplication(beforeRaw,afterRaw,circuit,request,{coordSources={},beforeBoard,afterBoard,taskId}={}){
  try{
    if(!['move_component','place_component'].includes(request?.action))throw Error('Single-component placement request required');
    if(circuit.pcb?.layoutOnly===true&&circuit.pcb.placementOnly){
      const scope=placementOnlyResult(circuit.pcb,{ok:true,checks:[]},beforeBoard,{taskId:taskId??circuit.interactiveTaskId});
      if(!scope.ok)throw Error('Placement-only baseline must be complete and copper-free: '+stableStringify(scope.checks));
    }
    const measured=(raw,board)=>{
      if(raw?.ok!==true||raw.invalid?.length||!board||board.readIntegrity?.complete!==true)throw Error('Complete native and API readback required');
      if(['pads','lines','vias','pours','solidFills'].some(k=>!Array.isArray(raw[k])))throw Error('Native geometry collections are incomplete');
      const docs=raw.docs.filter(d=>d.docType==='PCB');
      if(docs.length!==1)throw Error('Native PCB identity is not unique');
      const components=docs[0].recs.filter(r=>r.type==='COMPONENT'),seen=new Set();
      if(components.length!==board.components.length)throw Error('Native/API component sets differ');
      for(const r of components){
        const b=r.body,matches=board.components.filter(c=>c.componentId===r.id||c.ref===b.attrs?.Designator);
        if(matches.length!==1||matches[0].componentId!==r.id||matches[0].ref!==b.attrs?.Designator||seen.has(r.id))throw Error('Native/API component identity differs');
        const c=matches[0];seen.add(r.id);
        if(![b.x,b.y,c.x,c.y].every(Number.isFinite)||Math.abs(b.x-c.x)>.00011||Math.abs(b.y-c.y)>.00011
          ||!sameComponentAngle(b.angle??0,c.rotationDeg,.00011)||b.layerId!==c.layerId)throw Error('Native/API component pose differs');
      }
      return {...raw,nativeStackup:board.nativeStackup??raw.nativeStackup};
    };
    const baselineOutline=bindNativeLayoutOutline(measured(beforeRaw,beforeBoard),circuit,beforeBoard);
    const actualOutline=bindNativeLayoutOutline(measured(afterRaw,afterBoard),circuit,afterBoard,{referenceOutline:baselineOutline.outline});
    const before=baselineOutline.raw,after=actualOutline.raw,target=request.target||{};
    circuit=actualOutline.circuit;
    const unique=raw=>{
      const rows=raw.docs.find(d=>d.docType==='PCB').recs.filter(r=>r.type==='COMPONENT'
        &&((target.ref&&r.body.attrs?.Designator===target.ref)||(target.componentId&&r.id===target.componentId)));
      return rows.length===1&&(!target.ref||rows[0].body.attrs?.Designator===target.ref)
        &&(!target.componentId||rows[0].id===target.componentId)?rows[0]:null;
    };
    const old=unique(before),actual=unique(after);
    if(!old||!actual||old.id!==actual.id||old.body.attrs.Designator!==actual.body.attrs.Designator)throw Error('Placement target identity differs');
    const p=request.parameters||{},pose={x:p.x,y:p.y,rotation:p.rotationDeg??old.body.angle??0,layer:p.layerId??old.body.layerId};
    if(![pose.x,pose.y,pose.rotation].every(Number.isFinite)||![1,2].includes(pose.layer))throw Error('Complete requested pose required');
    const poseVerified=Math.abs(actual.body.x-pose.x)<=.00011&&Math.abs(actual.body.y-pose.y)<=.00011
      &&sameComponentAngle(actual.body.angle??0,pose.rotation,.00011)&&actual.body.layerId===pose.layer;
    const geometry=verifyLayout(after,circuit),project=verifyProjectConstraints(after,circuit);
    const incremental=verifyIncrementalPlacement(before,after,circuit,actual.body.attrs.Designator,{coordSources,geometry,board:afterBoard,taskId});
    const incrementalProject=verifyIncrementalPlacementProject(before,after,circuit,actual.body.attrs.Designator,{coordSources,project,board:afterBoard,taskId});
    const ok=poseVerified&&incremental.ok&&incrementalProject.ok;
    const scoped=incrementalProject.project;
    return {status:ok?(scoped.scopeStatus??'PASS'):'FAIL',ok,poseVerified,geometry,project:scoped,incremental,incrementalProject,
      ...(scoped.placementOnly?{placementOnly:scoped.placementOnly,scopeStatus:scoped.scopeStatus,strictOk:false}:{}),
      pending:[...incremental.pending,...incrementalProject.pending],
      outlineBinding:actualOutline.outlineBinding,
      fullLayoutVerified:geometry.ok&&project.ok&&scoped.strictOk!==false,scope:'Native single-component readback only; pending imported seeds do not satisfy final layout review.'};
  }catch(e){return {status:'NOT_VERIFIED',ok:false,reason:String(e.message||e)};}
}
export function projectCircuit(taskId,constraints,{layoutOnly=false}={}) {
  const d=taskDirs(taskId),file=['source-contract.json','circuit.json'].map(n=>path.join(d.evidenceDir,n)).find(f=>fs.existsSync(f));
  if(!file)fail('缺少源电路契约');
  const c=JSON.parse(fs.readFileSync(file,'utf8'));
  // Overwrite normalized seed positions with the actual, unchanged project input.
  const pcb=constraints.pcb||constraints;
  if(Object.hasOwn(pcb,'layoutServiceTransition'))fail('服务过渡记录仅由受控布局计划入口生成');
  if(Object.hasOwn(pcb,'layoutRequirementsTransition'))fail('布局要求过渡记录仅由受控约束修订入口生成');
  if(Object.hasOwn(pcb,'adoptedPlacementTransition'))fail('Adopted placement transition is internal to the bound rework stage');
  return {...c,...(pcb.placementOnly?{interactiveTaskId:taskId}:{}),pcb:{...pcb,layoutOnly}};
}
export function buildLayoutPlan(raw,board,circuit,{taskId,revision,constraints}) {
  if(board.lines.length||board.vias.some(v=>!v.footprintVia)||board.pours?.length||board.solidFills?.length)fail('整板布局仅开放无铜箔的初始化工程');
  raw={...raw,nativeStackup:board.nativeStackup??raw.nativeStackup};
  const bound=bindNativeLayoutOutline(raw,circuit,board);raw=bound.raw;circuit=bound.circuit;
  const layout=planLayout(raw,circuit),predicted=predictPlacementGeometry(raw,layout.positions);
  const geometry=verifyLayout(predicted,circuit),project=verifyProjectConstraints(predicted,circuit);
  if(!geometry.ok||!project.ok)fail('布局候选未通过完整外廓、机械或项目约束：'+stableStringify({geometry,project}));
  const body=JSON.parse(JSON.stringify({schema:'pcb-interactive-layout-plan/v1',taskId,revision,physicalHash:physicalHash(board),
    constraintsHash:sha256(stableStringify(constraints)),outlineBinding:bound.outlineBinding,layout,geometry,project}));
  return {...body,planHash:sha256(stableStringify(body))};
}
export async function planLayoutAction(taskId,request,constraints) {
  return withWriterLease(taskId,async()=>{
    const state=requireState(taskId);assertWritable(taskId,state);assertNoPendingWrites(taskId);assertRevision(state,request.observedRevision);
    const r=await readBoard(taskId);if(!r.ok)return r;
    if(geometryHash(r.board)!==state.geometryHash)throw new ProtocolError('STALE_STATE','板几何未登记');
    await saveForFinishing(taskId);const {raw}=readBoundLayoutNative(taskId,r.board);
    const plan=buildLayoutPlan(raw,r.board,projectCircuit(taskId,constraints,{layoutOnly:true}),{taskId,revision:state.revision,constraints});
    writeJson(path.join(taskDirs(taskId).candidatesDir,'layout-'+plan.planHash+'.json'),plan);
    appendOperation(taskId,{kind:'layout-plan',at:new Date().toISOString(),operationId:request.operationId,revision:state.revision,planHash:plan.planHash});
    return {ok:true,status:'PLANNED',revision:state.revision,planHash:plan.planHash,
      components:Object.keys(plan.layout.positions).length,project:plan.project,geometry:plan.geometry,
      note:'只生成基于实际封装的布局候选；固定件与全部显式约束已核对，尚未写入位置'};
  });
}
export function loadLayoutPlan(taskId,hash,board,constraints) {
  if(!/^[a-f0-9]{64}$/.test(hash))fail('非法 layout planHash');
  const plan=JSON.parse(fs.readFileSync(path.join(taskDirs(taskId).candidatesDir,'layout-'+hash+'.json'),'utf8'));
  const {planHash,...body}=plan;
  if(planHash!==hash||sha256(stableStringify(body))!==hash||plan.taskId!==taskId)fail('布局计划内容不符');
  if(plan.revision!==requireState(taskId).revision||plan.physicalHash!==physicalHash(board)
    ||plan.constraintsHash!==sha256(stableStringify(constraints)))throw new ProtocolError('STALE_STATE','布局计划已过期');
  const {raw}=readBoundLayoutNative(taskId,board),circuit=layoutCircuitForState(taskId,constraints,requireState(taskId),{layoutOnly:true});
  const bound=bindNativeLayoutOutline({...raw,nativeStackup:board.nativeStackup??raw.nativeStackup},circuit,board);
  const proposed=predictPlacementGeometry(bound.raw,plan.layout.positions);
  if(!verifyLayout(proposed,bound.circuit).ok||!verifyProjectConstraints(proposed,bound.circuit).ok)fail('布局计划不能从当前原生几何复验');
  return plan;
}
export function verifyLayoutApplication(before,after,plan) {
  if(!plan)return {ok:false,message:'缺少绑定布局计划'};
  const P=plan.layout.positions,empty=b=>!(b.lines?.length||b.vias?.length||b.pours?.length||b.solidFills?.length);
  const pads=c=>(c.pads||[]).map(p=>p.padNumber+':'+p.net).sort().join('|');
  const target=before.components.length===after.components.length&&after.components.every(c=>{
    const old=before.components.find(x=>x.componentId===c.componentId&&x.ref===c.ref),p=P[c.ref];
    return old&&p&&Math.hypot(c.x-p.x,c.y-p.y)<=.11
      &&Math.abs((((c.rotationDeg-p.rotation)%360)+540)%360-180)<=.11&&c.layerId===p.layer&&pads(c)===pads(old);
  });
  const protectedBefore={...before,components:[]},protectedAfter={...after,components:[]};
  const ok=after.readIntegrity?.complete!==false&&empty(before)&&empty(after)&&target
    &&physicalHash(protectedBefore)===physicalHash(protectedAfter);
  return {ok,message:ok?null:'布局位置、角度、面别、器件身份或保护对象读回不符',diff:{planHash:plan.planHash,
    movedRefs:Object.keys(P),status:'LAYOUT_READBACK_PENDING_NATIVE_PROJECT_PROOF'}};
}
export function verifyNativePlacementGeometry(data,circuit,{allowExistingCopper=false}={}){
  if(typeof allowExistingCopper!=='boolean')throw Error('Existing-copper placement scope must be explicit');
  const copperCounts={tracks:data.lines?.length||0,vias:data.vias?.length||0,pours:data.pours?.length||0,
    solidFills:data.solidFills?.length||0};
  const placementData=allowExistingCopper?{...data,lines:[],vias:data.footprintVias??[],pours:[],solidFills:[]}:data;
  const result=verifyLayout(placementData,circuit);
  return allowExistingCopper?{...result,status:'PLACEMENT_GEOMETRY_ONLY',
    scope:'Component placement is checked; existing copper is excluded from this predicate and requires separate routing checks',
    copperExcludedFromPlacementPredicate:true,actualCopperCounts:copperCounts}:result;
}
export function verifyLayoutNative(taskId,board,constraints,{allowExistingCopperForPlacement=false}={}) {
  try {
    const state=requireState(taskId);
    if(typeof allowExistingCopperForPlacement!=='boolean')throw Error('Existing-copper placement scope must be explicit');
    if(allowExistingCopperForPlacement&&!diagnosticThicknessRoutingActive(constraints.pcb||constraints,state))
      throw Error('Existing copper may be excluded from placement geometry only under active diagnostic routing scope');
    const {raw}=readBoundLayoutNative(taskId,board),circuit=layoutCircuitForState(taskId,constraints,state,{layoutOnly:true});
    verifyFootprintRevisionProvenance(state,raw);
    const bound=bindNativeLayoutOutline({...raw,nativeStackup:board.nativeStackup??raw.nativeStackup},circuit,board);
    const geometry=verifyNativePlacementGeometry(bound.raw,bound.circuit,{allowExistingCopper:allowExistingCopperForPlacement});
    const project=verifyProjectConstraints(bound.raw,bound.circuit);
    const transition=bound.circuit.pcb.layoutServiceTransition;
    const progress=transition?.poseDeclarations===true?servicePlanProgress(nativePlacementNodes(bound.raw,bound.circuit),transition):null;
    return {status:geometry.ok&&project.ok&&(!progress||progress.complete)?'PASS':'FAIL',geometry,project,
      ...(progress?{servicePlanProgress:progress}:{}),outlineBinding:bound.outlineBinding};
  }catch(e){return {status:'NOT_VERIFIED',reason:e.message};}
}
export function verifyProjectNative(taskId,board,constraints,{groundAccessPlan,layoutOnly}={}) {
  try {
    const state=requireState(taskId);
    const hasCopper=Boolean(board.lines?.length||board.vias?.some(v=>!v.footprintVia)||board.pours?.length||board.solidFills?.length);
    const {raw}=(layoutOnly===true||layoutOnly===undefined&&!hasCopper?readBoundLayoutNative:readBoundNative)(taskId,board);
    verifyFootprintRevisionProvenance(state,raw);
    if(layoutOnly!==undefined&&typeof layoutOnly!=='boolean')throw Error('Project verification stage must be an explicit boolean');
    const bound=bindNativeLayoutOutline({...raw,nativeStackup:board.nativeStackup??raw.nativeStackup},
      layoutCircuitForState(taskId,constraints,state,{layoutOnly:layoutOnly??!hasCopper}),board),circuit=bound.circuit;
    let setup=buildInitialization(constraints,{refs:board.components.map(c=>c.ref),taskId});
    if(layoutOnly===true&&placementOnlyDeclaration(circuit.pcb,{taskId})){
      const scope=placementOnlyResult(circuit.pcb,{ok:true,checks:[]},board,{taskId});
      if(scope.ok){
        const fixed=new Set([...setup.lockedRefs,...(setup.edgeMountPolicy?.items||[]).map(item=>item.ref),
          ...bound.raw.docs.filter(doc=>doc.docType==='PCB').flatMap(doc=>doc.recs
            .filter(rec=>rec.type==='COMPONENT'&&rec.body.locked===true).map(rec=>rec.body.attrs?.Designator))]);
        setup={...setup,rotations:Object.fromEntries(Object.entries(setup.rotations)
          .filter(([ref])=>fixed.has(ref)))};
      }
    }
    const initialization=verifyInitialization(setup.edgeMountPolicy?nativePlacementView(board,bound.raw,circuit):board,setup,{includeSeeds:false});
    const project=verifyProjectConstraints(bound.raw,circuit,{groundAccessPlan});
    const routingQuality=inspectNativeRoutingQuality(bound.raw,{edgeClearanceMil:placementPolicy(constraints.pcb||constraints).edgeClearanceMil,
      routingStyle:routingStylePolicy(constraints.pcb||constraints)});
    const strictOk=initialization.ok&&project.ok&&routingQuality.ok;
    const result={status:strictOk?'PASS':'FAIL',ok:strictOk,initialization,project,routingQuality,outlineBinding:bound.outlineBinding};
    if(layoutOnly!==true||!circuit.pcb?.placementOnly)return result;
    const scoped=placementOnlyResult(circuit.pcb,{...result,checks:[...initialization.checks,...project.checks,
      {rule:'NATIVE_ROUTING_GEOMETRY',status:routingQuality.ok?'PASS':'FAIL'}]},board,{taskId});
    return {...scoped,status:scoped.ok?scoped.scopeStatus:result.status};
  }catch(e){return {status:'NOT_VERIFIED',reason:e.message};}
}
