/** Audited edge-requirement changes on a saved, copper-free working layout. */
import fs from 'node:fs';
import path from 'node:path';
import {ProtocolError,sha256,stableStringify} from './protocol.mjs';
import {requireState,writeState,writeJson,writeEvidence,appendOperation,assertNoPendingWrites,geometryHash,taskDirs} from './task.mjs';
import {withWriterLease,readSession} from './session.mjs';
import {layoutCircuitForState,placementNativeSnapshot,bindNativeLayoutOutline} from './layout.mjs';
import {readBoundLayoutNative} from './finishing.mjs';
import {verifyLayout} from '../workflow/lib/layout-only.mjs';
import {verifyProjectConstraints} from '../workflow/lib/project-constraints.mjs';
import {nativePlacementNodes} from '../workflow/lib/placement-geometry.mjs';
import {nativeStandaloneVias} from '../scripts/pcb-footprint-vias.mjs';
import {projectFileManifest} from './project-manifest.mjs';

const need=(value,message)=>{if(!value)throw new ProtocolError('CONSTRAINT_VIOLATION',message);};
const equal=(a,b)=>stableStringify(a)===stableStringify(b);
export function revisedConnectorRequirements(constraints,request,refs){
  need(request?.schema==='pcb-layout-requirements/v1'&&request.approved===true,'Explicit layout requirement request required');
  need(Object.keys(request).every(k=>['schema','approved','observedRevision','expectedGeometryHash','expectedConstraintsSha256','reason','authorizationSource','connectors','boardEvidence'].includes(k)),'Unsupported requirement request field');
  need(typeof request.reason==='string'&&request.reason.length>=20&&typeof request.authorizationSource==='string'&&request.authorizationSource.length>=20,'Reason and user authorization source required');
  need(Array.isArray(request.connectors)&&request.connectors.length>0,'Connector edge changes required');
  const result=structuredClone(constraints),pcb=result.pcb||result;
  need(!Object.hasOwn(pcb,'layoutRequirementsTransition'),'Internal transition metadata cannot be declared in constraints');
  need(Array.isArray(pcb.connectors),'Explicit connector inventory required');
  const seen=new Set();
  for(const change of request.connectors){
    need(change&&Object.keys(change).every(k=>['ref','edge','matingAxis'].includes(k)),'Only connector edge and new z-access declarations are supported');
    need(typeof change.ref==='string'&&refs.filter(ref=>ref===change.ref).length===1&&!seen.has(change.ref),'Unknown or duplicated connector identity');seen.add(change.ref);
    need(['min-x','max-x','min-y','max-y'].includes(change.edge),'Explicit board edge required');
    const hits=pcb.connectors.filter(c=>c.ref===change.ref);need(hits.length<=1,'Ambiguous connector declaration');
    need(!(pcb.lockedRefs||[]).includes(change.ref),'Locked connector cannot be revised');
    if(hits.length){
      need(change.matingAxis===undefined,'Existing mating evidence cannot be replaced');
      need(hits[0].matingAxis!=='in-plane','In-plane edge changes require new mechanical evidence and a separate task');
      need(hits[0].edge!==change.edge,'Requirement is unchanged');hits[0].edge=change.edge;
    }else{need(change.matingAxis==='z','A new service header requires explicit top access');pcb.connectors.push({...change});}
  }
  return result;
}

export async function reviseLayoutRequirements({task,paths,constraints,request}){return withWriterLease(task.taskId,async()=>{
  const taskId=task.taskId,state=requireState(taskId),session=readSession(taskId);assertNoPendingWrites(taskId);
  need(['READY','ACTIVE'].includes(state.status)&&state.authoringMode==='ai-single-object'
    &&state.workflow?.reviewRequired===true&&['LAYOUT','AWAITING_LAYOUT_REVIEW'].includes(state.workflow.stage)
    &&!state.workflow.routingApproval,'Unapproved single-object layout task required');
  need(!session?.sessionId||!!session.closedAt,'Close the writer before revising requirements');
  need(state.lastSavedRevision===state.revision,'Save the current layout before revising requirements');
  need(state.revision===request.observedRevision&&state.geometryHash===request.expectedGeometryHash,'Stale layout revision or geometry');
  const beforeText=fs.readFileSync(paths.constraints,'utf8'),beforeHash=sha256(beforeText);
  need(beforeHash===state.bindings.constraintsSha256&&beforeHash===request.expectedConstraintsSha256,'Stale constraint binding');
  const boardFile=path.resolve(request.boardEvidence),boardText=fs.readFileSync(boardFile,'utf8'),payload=JSON.parse(boardText),board=payload.board;
  need(payload.taskId===taskId&&payload.revision===state.revision&&board?.readIntegrity?.complete===true
    &&geometryHash(board)===state.geometryHash,'Current complete board evidence required');
  need(typeof board.project?.pcbUuid==='string','PCB identity missing');
  const {raw}=readBoundLayoutNative(taskId,board);
  need(raw.ok===true&&!raw.invalid?.length&&raw.docs.filter(d=>d.docType==='PCB'&&d.meta.uuid===board.project.pcbUuid).length===1
    &&['lines','pours','solidFills'].every(k=>Array.isArray(raw[k])&&raw[k].length===0)&&nativeStandaloneVias(raw).length===0,'Complete copper-free native layout required');
  const oldCircuit=layoutCircuitForState(taskId,constraints,state,{layoutOnly:true});
  const oldBound=bindNativeLayoutOutline({...raw,nativeStackup:board.nativeStackup},oldCircuit,board);
  need(verifyLayout(oldBound.raw,oldBound.circuit).ok&&verifyProjectConstraints(oldBound.raw,oldBound.circuit).ok,'Existing layout must pass before requirements change');
  const next=revisedConnectorRequirements(constraints,request,board.components.map(c=>c.ref));
  const circuit={...oldBound.circuit,pcb:{...(next.pcb||next),layoutOnly:true,authoringMode:state.authoringMode}};
  const project=verifyProjectConstraints(oldBound.raw,circuit),nodes=nativePlacementNodes(oldBound.raw,circuit),pending=[];
  need(verifyLayout(oldBound.raw,circuit).ok,'Requirement change cannot invalidate placement geometry');
  for(const check of project.checks.filter(c=>c.status!=='PASS')){
    const ref=check.rule.startsWith('CONNECTOR_EDGE:')?check.rule.slice('CONNECTOR_EDGE:'.length):null;
    need(ref&&request.connectors.some(c=>c.ref===ref)&&check.status==='FAIL','Only revised connector edge failures may await placement');
    const node=nodes.filter(n=>n.ref===ref);need(node.length===1,'Connector native identity ambiguous');
    const snapshot=placementNativeSnapshot(oldBound.raw,node[0]);need(snapshot,'Connector native identity incomplete');
    pending.push({ref,check,nativeSnapshotSha256:sha256(stableStringify(snapshot))});
  }
  const at=new Date().toISOString(),name='layout-requirements-'+Date.now()+'.json',afterText=JSON.stringify(next,null,2),afterHash=sha256(afterText);
  const manifest=projectFileManifest(state.bindings.projectPath);
  const evidence={schema:'pcb-layout-requirements-change/v1',at,taskId,request,beforeText,beforeHash,afterText,afterHash,
    boardEvidence:{path:boardFile,sha256:sha256(boardText)},pending,projectFiles:manifest,revision:state.revision,committedRevision:state.revision+1,nativeWriteDispatched:false};
  writeEvidence(taskId,name,evidence);
  need(equal(manifest,projectFileManifest(state.bindings.projectPath)),'Native project changed during requirement review');
  let sealed=false;
  try{
    writeJson(paths.constraints,next);
    need(sha256(fs.readFileSync(paths.constraints))===afterHash,'Constraint serialization differs');
    writeState(taskId,{...state,revision:state.revision+1,lastSavedRevision:state.revision+1,bindings:{...state.bindings,constraintsSha256:afterHash},
      workflow:{...state.workflow,stage:'LAYOUT',currentReview:null,routingApproval:null,lastInvalidatedReview:state.workflow.currentReview?.reviewId||state.workflow.lastInvalidatedReview},
      layoutRequirementsRevision:{at,evidence:path.join(taskDirs(taskId).evidenceDir,name),constraintsPath:paths.constraints,constraintsSha256:afterHash,pending}});
    sealed=true;
    appendOperation(taskId,{kind:'layout-requirements-revision',at,committedRevision:state.revision+1,evidence:name,beforeHash,afterHash,nativeWriteDispatched:false});
  }catch(error){if(!sealed)fs.writeFileSync(paths.constraints,beforeText);throw error;}
  return {ok:true,status:'LAYOUT_REQUIREMENTS_REVISED',revision:state.revision+1,pending:pending.map(p=>p.ref),evidence:name,writerClosed:true,routingApproved:false};
});}
