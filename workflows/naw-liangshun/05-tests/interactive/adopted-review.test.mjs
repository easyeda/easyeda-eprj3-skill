import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {adoptedCopperInventory,assertSavedAdoptedReviewState} from '../../02-pcb-generator/assets/runtime/interactive/adopted-review.mjs';
import {reopenRoutingReworkState} from '../../02-pcb-generator/assets/runtime/interactive/adopted-rework.mjs';
import {geometryHash} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {approveReviewedLayout,layoutFingerprint} from '../../02-pcb-generator/assets/runtime/interactive/stages.mjs';
import {sha256} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
const object={id:'trace-92',type:'LINE',body:{netName:'CONTROL_X',layerId:2,width:9,startX:100,startY:200,endX:160,endY:200}};
const raw=()=>({docs:[{docType:'PCB',recs:[structuredClone(object)]}]});
test('saved adopted source can enter strict review without a copper rewrite',()=>{
 const state={revision:0,lastSavedRevision:0,status:'ACTIVE',workflow:{stage:'ADOPTED_REWORK',currentReview:null,routingApproval:null}};
 for(const status of ['READY','ACTIVE','PARTIAL_SAVED'])assert.deepEqual(assertSavedAdoptedReviewState({...state,status},[]),{ok:true,revision:0});
 for(const patch of [{lastSavedRevision:undefined},{lastSavedRevision:1},{revision:1},{revision:-1,lastSavedRevision:-1},
  {status:'RECOVERY_REQUIRED'},{status:'FINALIZING'},{status:'PCB_VERIFIED'},
  {workflow:{stage:'ROUTING'}},{workflow:{stage:'ADOPTED_REWORK',currentReview:{}}},
  {workflow:{stage:'ADOPTED_REWORK',routingApproval:{approved:true}}}])assert.throws(()=>assertSavedAdoptedReviewState({...state,...patch},[]));
 const prepare={kind:'prepare',operationId:'pending-write',requestHash:'request',observedRevision:0};
 assert.throws(()=>assertSavedAdoptedReviewState(state,[prepare]),/reconciliation/);
 assert.deepEqual(assertSavedAdoptedReviewState(state,[prepare,{kind:'reject',operationId:'pending-write'}]),{ok:true,revision:0});
 assert.throws(()=>assertSavedAdoptedReviewState(state,null));
});
test('strict adopted inventory requires exact current source bodies and identity set',()=>{
 assert.equal(adoptedCopperInventory(raw(),[object]).count,1);
 for(const owned of [[],[object,object],[{...object,id:'foreign'}],[{...object,body:{...object.body,netName:'FOREIGN'}}],
  [object,{...object,id:'stale'}]])assert.throws(()=>adoptedCopperInventory(raw(),owned));
});
test('routing placement repair reopening preserves original authority, current geometry and budget',()=>{
 const board={components:[],lines:[],vias:[],pours:[]},hash=geometryHash(board),parent={approval:{approved:true},review:{reviewId:'old-review'}},
 state={adoptedRouting:{path:'inventory'},revision:17,geometryHash:hash,status:'PARTIAL_SAVED',lastSavedRevision:17,bindings:{constraintsSha256:'bound-input'},
  workflow:{stage:'LAYOUT',currentReview:null,routingApproval:null,routedPlacementReview:parent}},
 request={schema:'pcb-reopen-routing-rework/v1',observedRevision:17,expectedGeometryHash:hash,expectedConstraintsSha256:'bound-input',
  approvedBy:'agent-under-user-delegation',source:'User delegates local repair and stage review',reason:'Repair current strict saved copper findings before resuming routing'};
 const next=reopenRoutingReworkState(state,request,board,'reopen-proof');
 assert.equal(next.workflow.stage,'ADOPTED_REWORK');assert.equal(next.revision,17);assert.equal(next.geometryHash,hash);
 assert.deepEqual(next.workflow.reopenedRoutingRework.parent,parent);assert.equal(next.workflow.reopenedRoutingRework.budgetUnchanged,true);
 assert.throws(()=>approveReviewedLayout(next,{},board,{budget:{}},{}),/cannot renew/);
 for(const patch of [{observedRevision:16},{expectedConstraintsSha256:'other'},{approvedBy:'user'}])assert.throws(()=>reopenRoutingReworkState(state,{...request,...patch},board,'proof'));
 assert.throws(()=>reopenRoutingReworkState({...state,status:'RECOVERY_REQUIRED'},request,board,'proof'));
});
test('saved strictly approved routing reopens with retained parent evidence and no new authority',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'routing-reopen-')),file=path.join(dir,'review.json');
 t.after(()=>{assert(path.resolve(dir).startsWith(path.resolve(os.tmpdir())+path.sep));fs.rmSync(dir,{recursive:true,force:true});});
 fs.writeFileSync(file,'bound review');
 const board={copperLayers:4,outline:{},components:[],lines:[],vias:[],pours:[],solidFills:[],unsupportedCopper:[],readIntegrity:{complete:true}},
 bindings={sourceHash:'source',netlistSha256:'nets',constraintsSha256:'rules'},fingerprint=layoutFingerprint(board),
 review={reviewId:'strict-owned-review',layoutFingerprint:fingerprint,bindings:structuredClone(bindings),files:[{path:file,sha256:sha256(fs.readFileSync(file))}]},
 approval={approved:true,reviewId:review.reviewId,layoutFingerprint:fingerprint},
 state={adoptedRouting:{path:'adoption'},revision:12,lastSavedRevision:12,status:'PARTIAL_SAVED',geometryHash:geometryHash(board),bindings,
  workflow:{stage:'ROUTING',reviewRequired:true,currentReview:review,routingApproval:approval}},
 request={schema:'pcb-reopen-routing-rework/v1',observedRevision:12,expectedGeometryHash:state.geometryHash,expectedConstraintsSha256:'rules',
  approvedBy:'agent-under-user-delegation',source:'User explicitly permits this saved copper rework',reason:'Replan current chip bus while keeping all other copper protected'};
 const next=reopenRoutingReworkState(state,request,board,'proof',{});
 assert.equal(next.workflow.stage,'ADOPTED_REWORK');assert.equal(next.workflow.currentReview,null);assert.equal(next.workflow.routingApproval,null);
 assert.equal(next.revision,12);assert.equal(next.geometryHash,state.geometryHash);assert.equal(next.workflow.reopenedRoutingRework.budgetUnchanged,true);
 assert.deepEqual(next.workflow.reopenedRoutingRework.parent,{review,approval});assert.equal(next.workflow.reopenedRoutingRework.fromApprovedRouting,true);
 assert.equal(reopenRoutingReworkState({...state,status:'ACTIVE'},request,board,'saved-active-proof',{}).workflow.stage,'ADOPTED_REWORK');
 assert.throws(()=>reopenRoutingReworkState({...state,status:'ACTIVE',lastSavedRevision:11},request,board,'unsaved-active-proof',{}));
 for(const status of ['RECOVERY_REQUIRED','FINALIZING','READY','PCB_VERIFIED'])
  assert.throws(()=>reopenRoutingReworkState({...state,status},request,board,'invalid-status-proof',{}));
 assert.throws(()=>approveReviewedLayout(next,{},board,{budget:{}},{}),/cannot renew/);
 const variants=[s=>s.lastSavedRevision=11,s=>s.workflow.routingApproval.reviewId='other',s=>s.workflow.reviewRequired=false,
  s=>s.workflow.routingApproval.trialOnly=true,s=>s.workflow.currentReview.diagnosticBinding={},
  s=>s.workflow.routingApproval.diagnosticExceptionHash='hash',s=>s.workflow.routingApproval.diagnosticThicknessAuthorizationSha256='hash',
  s=>s.workflow.currentReview.files[0].sha256='0'.repeat(64),s=>s.workflow.currentReview.bindings.sourceHash='changed'];
 for(const mutate of variants){const bad=structuredClone(state);mutate(bad);assert.throws(()=>reopenRoutingReworkState(bad,request,board,'proof',{}));}
 for(const patch of [{readIntegrity:{complete:false}},{pours:[{id:'pour'}]},{solidFills:[{id:'fill'}]},{unsupportedCopper:[{}]}])
  assert.throws(()=>reopenRoutingReworkState(state,request,{...board,...patch},'proof',{}));
 assert.throws(()=>reopenRoutingReworkState(state,{...request,budget:{}},board,'proof',{}));
});
