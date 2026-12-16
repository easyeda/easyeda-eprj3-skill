/** Strict first review of journal-owned adopted copper; no transition exemptions. */
import fs from 'node:fs';
import path from 'node:path';
import {ProtocolError,sha256,stableStringify} from './protocol.mjs';
import {geometryHash,physicalHash} from './task.mjs';
import {sourceDigest} from './source-digest.mjs';
import {nativeMatchesBoard} from './finishing.mjs';
import {replayAdoptedCopperOwnership,routingCreatedOwnership} from './attached-placement-task.mjs';
import {readOperations,taskDirs,unresolvedWrites} from './task.mjs';
import {projectCircuit,authoringCircuitPolicy,layoutCircuitForState,bindNativeLayoutOutline,verifyNativePlacementGeometry,nativePlacementView} from './layout.mjs';
import {verifyFootprintRevisionProvenance} from './footprint-revision.mjs';
import {verifyProjectConstraints} from '../workflow/lib/project-constraints.mjs';
import {buildInitialization,verifyInitialization} from './initialization.mjs';
import {inspectNativeRoutingQuality} from './routing-quality.mjs';
import {buildRules,checkSegment,checkVia} from './guard.mjs';
import {bindFanoutRules,withLayoutKeyCache} from './fanout.mjs';
import {bindRequiredRoutingRules} from './required-routing.mjs';
const need=(ok,message)=>{if(!ok)throw new ProtocolError('CONSTRAINT_VIOLATION',message);};
const hash=f=>sha256(fs.readFileSync(f)),read=f=>JSON.parse(fs.readFileSync(f,'utf8'));
export function adoptedCopperInventory(raw,owned){
 const objects=raw.docs.find(d=>d.docType==='PCB')?.recs.filter(r=>['LINE','ARC','VIA'].includes(r.type)
  &&(r.type==='VIA'||[1,2,15,16].includes(r.body.layerId))).map(({id,type,body})=>({id,type,body}))??[];
 const key=o=>o.type+':'+o.id,sort=a=>a.map(({id,type,body})=>({id,type,body})).sort((a,b)=>key(a).localeCompare(key(b)));
 need(Array.isArray(owned)&&new Set(owned.map(key)).size===owned.length
  &&new Set(objects.map(key)).size===objects.length&&stableStringify(sort(objects))===stableStringify(sort(owned)),
 'Current adopted copper ownership has missing, stale or changed source records');
 return {ok:true,count:objects.length,sha256:sha256(stableStringify(sort(objects)))};
}
export function adoptedExistingCopperChecks(board,rules){
 // Creation-only merge/anchor/short-segment predicates do not describe saved copper.
 const operationOnly=new Set(['NATIVE_MERGE_RISK','SEGMENT_ANCHOR','NATIVE_SEGMENT_LENGTH']);
 const failures=withLayoutKeyCache(()=>[...board.lines.map(line=>({kind:'line',id:line.id,checks:checkSegment(
  {...board,lines:board.lines.filter(l=>l!==line)},line,rules,{anchor:'none',fanoutBoard:board}).checks})),
 ...board.vias.map(via=>({kind:'via',id:via.id,checks:checkVia(
  {...board,vias:board.vias.filter(v=>v!==via)},via,rules,{fanoutBoard:board}).checks}))]
 .map(x=>({...x,checks:x.checks.filter(c=>c.status==='FAIL'&&!operationOnly.has(c.rule))})).filter(x=>x.checks.length));
 return {ok:!failures.length,status:failures.length?'FAIL':'PASS',failures,
  scope:'All saved lines/vias against current source-bound physical rules; no connectivity or finishing claim',
  operationOnlyRules:[...operationOnly]};
}
export function assertSavedAdoptedReviewState(state,operations){
 need(state.workflow?.stage==='ADOPTED_REWORK'&&!state.workflow.currentReview&&!state.workflow.routingApproval
  &&['READY','ACTIVE','PARTIAL_SAVED'].includes(state.status)&&Number.isInteger(state.revision)&&state.revision>=0
  &&state.lastSavedRevision===state.revision,'Saved unapproved adopted stage required');
 need(Array.isArray(operations)&&!unresolvedWrites(operations).length,'Unsettled adopted writes require reconciliation');
 return {ok:true,revision:state.revision};
}
export function adoptedReviewCopperOwnership(options){
 const {taskId,board,raw,reopenedRoutingRework}=options,operations=options.operations??readOperations(taskId);
 const {objects,adoptedAncestor}=replayAdoptedCopperOwnership({...options,operations});
 if(reopenedRoutingRework)for(const o of routingCreatedOwnership({board,raw,operations,adoptedAncestor,
  readEvidence:n=>read(path.join(taskDirs(taskId).evidenceDir,n)),includeVerifiedMerges:true}))
  if(!objects.some(a=>a.type===o.type&&a.id===o.id))objects.push(o);
 return objects;
}
export function verifyAdoptedReviewBoard(taskId,constraints,state,board,raw,paths){
 const operations=readOperations(taskId);
 assertSavedAdoptedReviewState(state,operations);
 need(paths&&hash(paths.constraints)===state.bindings.constraintsSha256&&hash(paths.netlist)===state.bindings.netlistSha256
  &&sourceDigest(paths.source)===state.bindings.sourceHash,'Adopted task input bindings changed');
 const binding=state.adoptedRouting;need(binding&&hash(binding.path)===binding.sha256,'Adoption binding changed');
 const adoption=read(binding.path);
 need(adoption.schema==='pcb-routed-source-adoption/v1'&&adoption.taskId===taskId&&adoption.stage==='ADOPTED_REWORK'
  &&path.resolve(adoption.projectPath)===path.resolve(state.bindings.projectPath),'Adoption project identity differs');
 for(const b of Object.values(adoption.bindings))need(b?.path&&hash(b.path)===b.sha256,'Historical adoption input changed');
 need(board.readIntegrity?.complete===true&&geometryHash(board)===state.geometryHash&&nativeMatchesBoard(raw,board)
  &&!raw.unsupportedCopper.length&&!raw.pours.length&&!raw.solidFills.length&&!raw.footprintVias.length,
 'First adopted review needs complete supported native/API copper');
 const circuit=authoringCircuitPolicy(projectCircuit(taskId,constraints,{layoutOnly:true}),state,{layoutOnly:true});
 verifyFootprintRevisionProvenance(state,raw);
 const bound=bindNativeLayoutOutline({...raw,nativeStackup:board.nativeStackup??raw.nativeStackup},circuit,board);
 const geometry=verifyNativePlacementGeometry(bound.raw,bound.circuit,{allowExistingCopper:true});
 const project=verifyProjectConstraints(bound.raw,bound.circuit);
 const setup=buildInitialization(constraints,{refs:board.components.map(c=>c.ref),taskId});
 const initialization=verifyInitialization(setup.edgeMountPolicy?nativePlacementView(board,bound.raw,bound.circuit):board,setup,{includeSeeds:false});
 const rules=bindRequiredRoutingRules(board,bindFanoutRules(board,buildRules(circuit),raw,circuit),circuit);
 const minWidths=Object.fromEntries([...(rules.gpio?.fine??[])].map(net=>[net,rules.gpio.paths.get(net).widthMil]));
 const routingQuality=inspectNativeRoutingQuality(bound.raw,{edgeClearanceMil:buildRules(circuit).edgeClearanceMil,routingStyle:buildRules(circuit).routingStyle,minWidths});
 const allOwned=adoptedReviewCopperOwnership({taskId,adoption,board,raw,operations,
  circuit:layoutCircuitForState(taskId,constraints,state,{layoutOnly:true}),coordSources:state.coordSources,
  reopenedRoutingRework:state.workflow.reopenedRoutingRework});
 const currentIds=new Set(raw.docs.find(d=>d.docType==='PCB').recs.filter(r=>['LINE','ARC','VIA'].includes(r.type)).map(r=>r.type+':'+r.id));
 const ownership=adoptedCopperInventory(raw,allOwned.filter(o=>currentIds.has(o.type+':'+o.id)));
 const copper=adoptedExistingCopperChecks(board,rules);
 return {schema:'pcb-adopted-routing-review-proof/v1',taskId,revision:state.revision,adoption:binding,
  geometryHash:geometryHash(board),physicalHash:physicalHash(board,{nativePrecision:true,canonicalAngles:true}),ownership,copper,
  layout:{status:geometry.ok&&project.ok?'PASS':'FAIL',geometry,project,outlineBinding:bound.outlineBinding},
  project:{status:initialization.ok&&project.ok&&routingQuality.ok?'PASS':'FAIL',initialization,project,routingQuality},
  strictTransitionsExcluded:true,ok:geometry.ok&&project.ok&&initialization.ok&&routingQuality.ok&&copper.ok&&ownership.ok};
}
