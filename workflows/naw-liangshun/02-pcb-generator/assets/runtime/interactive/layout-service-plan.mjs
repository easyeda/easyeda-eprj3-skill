/** Bind a complete, valid service refinement before serial component actions. */
import fs from 'node:fs';
import path from 'node:path';
import {ProtocolError,sha256,stableStringify} from './protocol.mjs';
import {requireState,writeState,writeJson,writeEvidence,appendOperation,assertNoPendingWrites,geometryHash,taskDirs} from './task.mjs';
import {withWriterLease,readSession} from './session.mjs';
import {layoutCircuitForState,bindNativeLayoutOutline,verifyIncrementalPlacement,verifyIncrementalPlacementProject} from './layout.mjs';
import {readBoundLayoutNative} from './finishing.mjs';
import {verifyLayout,predictPlacementGeometry} from '../workflow/lib/layout-only.mjs';
import {verifyProjectConstraints} from '../workflow/lib/project-constraints.mjs';
import {nativePlacementNodes,sameComponentAngle} from '../workflow/lib/placement-geometry.mjs';
import {layoutServiceOptions} from '../workflow/lib/layout-services.mjs';
import {projectFileManifest} from './project-manifest.mjs';
const need=(ok,message)=>{if(!ok)throw new ProtocolError('CONSTRAINT_VIOLATION',message);};
export const POSE_REVISION_SCHEMA='pcb-layout-service-plan/v2';

export function servicePlanProgress(nodes,transition){
  if(!transition)return {ok:false,reason:'No bound refinement plan'};
  const by=new Map(nodes.map(n=>[n.ref,n])),same=(n,p)=>n&&n.id===p.id&&Math.abs(n.x-p.x)<.00011&&Math.abs(n.y-p.y)<.00011&&sameComponentAngle(n.rotation,p.rotation,.00011)&&n.layer===p.layer;
  const pending=[],invalid=[];
  for(const p of transition.poses){const n=by.get(p.ref);if(same(n,p.final))continue;if(same(n,p.before))pending.push(p.ref);else invalid.push(p.ref);}
  for(const p of transition.protectedPoses||[])if(!same(by.get(p.ref),p))invalid.push(p.ref);
  return {ok:!invalid.length,pending,invalid,complete:!pending.length&&!invalid.length};
}

/** Pending, exactly matched old poses must still pass the project checks for their old face. */
export function pendingServicePoseConstraints(pcb,progress){
  const transition=pcb.layoutServiceTransition;
  if(transition?.poseDeclarations!==true||!progress?.ok||!progress.pending.length)return pcb;
  const pending=new Set(progress.pending);
  const changed=transition.poses.filter(p=>pending.has(p.ref)
    &&(p.before.layer!==p.final.layer||!sameComponentAngle(p.before.rotation,p.final.rotation,.00011)));
  if(!changed.length)return pcb;
  const result={...pcb,componentLayers:{...pcb.componentLayers},rotations:{...pcb.rotations}};
  for(const p of changed){
    if(pcb.componentLayers?.[p.ref]===p.final.layer)result.componentLayers[p.ref]=p.before.layer;
    if(sameComponentAngle(pcb.rotations?.[p.ref],p.final.rotation,.00011))result.rotations[p.ref]=p.before.rotation;
  }
  return result;
}

export async function bindLayoutServicePlan({task,paths,constraints,request}){return withWriterLease(task.taskId,async()=>{
  const taskId=task.taskId,state=requireState(taskId),session=readSession(taskId);assertNoPendingWrites(taskId);
  const revisePoses=request?.schema===POSE_REVISION_SCHEMA;
  need((request?.schema==='pcb-layout-service-plan/v1'||revisePoses)&&request.approved===true,'Explicit approved service plan required');
  need(Object.keys(request).every(k=>['schema','approved','reason','authorizationSource','observedRevision','expectedGeometryHash','expectedConstraintsSha256','boardEvidence','layoutServices','escapeCorridors','poses'].includes(k)),'Unknown plan field');
  need(typeof request.reason==='string'&&request.reason.length>=20&&typeof request.authorizationSource==='string'&&request.authorizationSource.length>=20,'Reason and authorization evidence required');
  need(['READY','ACTIVE'].includes(state.status)&&state.authoringMode==='ai-single-object'&&state.workflow?.reviewRequired===true&&['LAYOUT','AWAITING_LAYOUT_REVIEW'].includes(state.workflow.stage)&&!state.workflow.routingApproval,'Unapproved single-object layout required');
  need(!session?.sessionId||session.closedAt,'Close writer before plan binding');
  need(state.lastSavedRevision===state.revision&&state.revision===request.observedRevision&&state.geometryHash===request.expectedGeometryHash,'Saved current revision required');
  const oldText=fs.readFileSync(paths.constraints,'utf8'),oldHash=sha256(oldText);
  need(oldHash===request.expectedConstraintsSha256&&oldHash===state.bindings.constraintsSha256,'Stale constraints');
  const file=path.resolve(request.boardEvidence),boardText=fs.readFileSync(file,'utf8'),payload=JSON.parse(boardText),board=payload.board;
  need(payload.taskId===taskId&&payload.revision===state.revision&&board?.readIntegrity?.complete===true&&geometryHash(board)===state.geometryHash,'Current complete board evidence required');
  const {raw}=readBoundLayoutNative(taskId,board),oldCircuit=layoutCircuitForState(taskId,constraints,state,{layoutOnly:true});
  if(revisePoses)need(session?.closedOk===true&&['lines','vias','pours','fills','solidFills','unsupportedCopper','tears']
    .every(key=>Array.isArray(raw[key])&&!raw[key].length),'Pose revisions require confirmed closure and a completely unrouted layout');
  const bound=bindNativeLayoutOutline({...raw,nativeStackup:board.nativeStackup},oldCircuit,board);
  const previousPlan=state.layoutServicePlan;
  if(previousPlan){
    const progress=servicePlanProgress(nativePlacementNodes(bound.raw,bound.circuit),bound.circuit.pcb.layoutServiceTransition);
    const ref=bound.circuit.pcb.layoutServiceTransition.poses[0].ref;
    need(progress.ok&&verifyIncrementalPlacement(bound.raw,bound.raw,bound.circuit,ref).ok
      &&verifyIncrementalPlacementProject(bound.raw,bound.raw,bound.circuit,ref).ok,'Existing bound plan has unrelated or invalid changes');
  }else need(verifyLayout(bound.raw,bound.circuit).ok&&verifyProjectConstraints(bound.raw,bound.circuit).ok,'Old layout must pass strict checks');
  const next=structuredClone(constraints),pcb=next.pcb||next;
  need(!Object.hasOwn(pcb,'layoutServiceTransition'),'Internal transition cannot be supplied');
  pcb.layoutServices=request.layoutServices;pcb.escapeCorridors=request.escapeCorridors;
  const nodes=nativePlacementNodes(bound.raw,bound.circuit),refs=nodes.map(n=>n.ref);layoutServiceOptions(pcb,refs);
  const nativeLocked=new Set(bound.raw.docs.filter(d=>d.docType==='PCB').flatMap(d=>d.recs.filter(r=>r.type==='COMPONENT'&&r.body.locked===true).map(r=>r.body.attrs?.Designator)));
  need(Array.isArray(request.poses)&&request.poses.length>0&&new Set(request.poses.map(p=>p.ref)).size===request.poses.length,'Unique complete poses required');
  if(revisePoses)need(request.poses.length<=16,'Pose revision must be limited to at most 16 components');
  const poses=request.poses.map(p=>{const n=nodes.find(n=>n.ref===p.ref);
    need(n&&!nativeLocked.has(n.ref)&&!(pcb.lockedRefs||[]).includes(n.ref)&&Object.keys(p).every(k=>['ref','x','y','rotation','layer','reason'].includes(k))&&[p.x,p.y,p.rotation].every(Number.isFinite)&&[1,2].includes(p.layer)&&(revisePoses||p.layer===n.layer)&&typeof p.reason==='string'&&p.reason.length>=20,'Valid justified pose required');
    if(p.layer!==n.layer)need(!n.through&&n.pads.length>0&&n.pads.every(pad=>pad.layer===n.layer&&!pad.through&&pad.hole==null)
      &&!(pcb.edgeMountAllowances||[]).some(a=>a.ref===n.ref),'Face changes require a surface-only, non-edge-mounted footprint');
    return {ref:p.ref,before:{id:n.id,x:n.x,y:n.y,rotation:n.rotation,layer:n.layer},final:{id:n.id,x:p.x,y:p.y,rotation:p.rotation,layer:p.layer},reason:p.reason};});
  if(revisePoses){
    pcb.positions={...pcb.positions};pcb.rotations={...pcb.rotations};pcb.componentLayers={...pcb.componentLayers};
    for(const {ref,final:p} of poses){pcb.positions[ref]=[p.x,p.y];pcb.rotations[ref]=p.rotation;pcb.componentLayers[ref]=p.layer;}
  }
  const circuit={...bound.circuit,pcb:{...pcb,layoutOnly:true,authoringMode:state.authoringMode}},positions=Object.fromEntries(poses.map(p=>[p.ref,p.final]));
  const final=predictPlacementGeometry(bound.raw,positions),geometry=verifyLayout(final,circuit),project=verifyProjectConstraints(final,circuit);
  need(geometry.ok&&project.ok,'Final group plan fails strict checks: '+stableStringify({overlaps:geometry.overlaps,outside:geometry.outside,exits:geometry.escapeCorridors,checks:project.checks.filter(c=>c.status!=='PASS')}));
  const at=new Date().toISOString(),name='layout-service-plan-'+Date.now()+'.json',text=JSON.stringify(next,null,2),hash=sha256(text),manifest=projectFileManifest(state.bindings.projectPath);
  const protectedPoses=nodes.filter(n=>!positions[n.ref]).map(n=>({ref:n.ref,id:n.id,x:n.x,y:n.y,rotation:n.rotation,layer:n.layer}));
  const evidence={schema:'pcb-bound-layout-service-plan/v1',taskId,at,request,beforeConstraints:oldText,beforeHash:oldHash,afterHash:hash,poses,protectedPoses,geometry,project,previousPlan:previousPlan||null,boardEvidence:{path:file,sha256:sha256(boardText)},projectFiles:manifest,nativeWriteDispatched:false};
  writeEvidence(taskId,name,evidence);need(stableStringify(manifest)===stableStringify(projectFileManifest(state.bindings.projectPath)),'Native files changed during preflight');
  let committed=false;try{writeJson(paths.constraints,next);
    writeState(taskId,{...state,revision:state.revision+1,lastSavedRevision:state.revision+1,bindings:{...state.bindings,constraintsSha256:hash},
      workflow:{...state.workflow,stage:'LAYOUT',currentReview:null,routingApproval:null,lastInvalidatedReview:state.workflow.currentReview?.reviewId||state.workflow.lastInvalidatedReview},
      layoutServicePlan:{file:path.join(taskDirs(taskId).evidenceDir,name),sha256:sha256(JSON.stringify(evidence,null,2)),constraintsSha256:hash}});committed=true;
  }finally{if(!committed)fs.writeFileSync(paths.constraints,oldText);}
  appendOperation(taskId,{kind:'layout-service-plan',at,committedRevision:state.revision+1,evidence:name,nativeWriteDispatched:false});
  return {ok:true,status:'LAYOUT_SERVICE_PLAN_BOUND',revision:state.revision+1,components:poses.length,evidence:name,nativeWriteDispatched:false};
});}
