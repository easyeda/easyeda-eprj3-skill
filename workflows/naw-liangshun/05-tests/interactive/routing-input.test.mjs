import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {routingInputPreconditions,verifyRoutingInputReview} from '../../02-pcb-generator/assets/runtime/interactive/routing-input.mjs';
import {layoutFingerprint,approveReviewedLayout} from '../../02-pcb-generator/assets/runtime/interactive/stages.mjs';
import {geometryHash,physicalHash} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {sha256} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import {adoptedSignalNeckRevision} from '../../02-pcb-generator/assets/runtime/interactive/adopted-rework.mjs';

function fixture(){
 const board={copperLayers:2,readIntegrity:{complete:true},components:[{componentId:'c87',ref:'A87',x:200,y:300,
  rotationDeg:90,layerId:1,pads:[{padNumber:'1',net:'CONTROL_Z',x:240,y:300,layerId:1,w:40,h:12}]}],
  outline:{bbox:{x0:0,y0:0,x1:1000,y1:1000}},lines:[],vias:[],pours:[],solidFills:[]};
 const constraints={pcb:{layers:2,signalWidthMil:10}},bindings={sourceHash:'source',netlistSha256:'netlist',constraintsSha256:sha256(JSON.stringify(constraints))};
 const file=path.resolve('work/test-routing-input-'+process.pid+'.txt');fs.writeFileSync(file,'frozen prior review');
 const review={reviewId:'prior-87',layoutFingerprint:layoutFingerprint(board),bindings,files:[{path:file,sha256:sha256(fs.readFileSync(file))}]};
 const state={revision:12,lastSavedRevision:12,geometryHash:geometryHash(board),bindings,workflow:{stage:'ROUTING',reviewRequired:true,
  currentReview:review,routingApproval:{approved:true,reviewId:review.reviewId,layoutFingerprint:review.layoutFingerprint}}};
 const request={schema:'pcb-adopted-signal-neck-revision/v1',observedRevision:12,expectedGeometryHash:state.geometryHash,
  expectedConstraintsSha256:bindings.constraintsSha256,approvedBy:'agent-under-user-delegation',source:'User delegated complete routing and necessary workflow maintenance.',signalNeckExceptions:[],electricalEvidence:[]};
 return {state,board,constraints,request,file};
}
test('routing electrical preconditions retain original approval while requiring exact saved native identity',()=>{
 const f=fixture();try{const before=structuredClone(f.state),parent=routingInputPreconditions(f.state,f.board,f.constraints,f.request);
  assert.deepEqual(f.state,before);assert.deepEqual(parent.review,f.state.workflow.currentReview);
  for(const change of [x=>x.state.lastSavedRevision--,x=>x.request.observedRevision--,x=>x.request.expectedGeometryHash='stale',
   x=>x.request.expectedConstraintsSha256='stale',x=>x.request.approvedBy='user',x=>x.request.positions={},x=>x.request.budget={},
   x=>x.state.workflow.stage='ADOPTED_REWORK',x=>x.state.workflow.routingApproval=null,
   x=>x.board.components[0].pads[0].net='OTHER',x=>x.board.readIntegrity.complete=false,
   x=>x.state.workflow.currentReview.diagnosticException={},x=>x.constraints.pcb.boardThickness=1.6]){
    const copy=structuredClone(f);change(copy);assert.throws(()=>routingInputPreconditions(copy.state,copy.board,copy.constraints,copy.request),change.toString());
  }
 }finally{fs.unlinkSync(f.file);}
});
test('routing electrical review cannot reuse adopted approval or accept arbitrary proof / renew budget',()=>{
 const f=fixture();try{const review={...f.state.workflow.currentReview,routingElectrical:{evidence:f.file,sha256:'wrong'}};
  assert.throws(()=>verifyRoutingInputReview(f.state,review,f.board,f.constraints));
  assert.throws(()=>approveReviewedLayout(f.state,review,f.board,{approved:true,reviewId:review.reviewId,source:'delegated',budget:{}},f.constraints),/budget/);
  review.routingElectrical.sha256=sha256(fs.readFileSync(f.file));assert.throws(()=>verifyRoutingInputReview(f.state,review,f.board,f.constraints));
 }finally{fs.unlinkSync(f.file);}
});
test('additional signal pad necks preserve old declarations and reject overwrite on the same layer',()=>{
 const source={components:[{ref:'A87'},{ref:'B94'}],nets:[{name:'CONTROL_Z',pins:['A87.1','B94.2']}],pcb:{}};
 const prior={pcb:{layers:2,signalWidthMil:10,signalNeckExceptions:[{net:'CONTROL_Z',exceptions:[{pad:'A87.1',layer:1,
  minWidthMil:8,maxDistanceMil:45,maxLengthMil:45,reason:'Original finite peripheral signal escape'}]}]}};
 const request={signalNeckExceptions:[{net:'CONTROL_Z',exceptions:[{pad:'B94.2',layer:1,minWidthMil:8,maxDistanceMil:50,
  maxLengthMil:50,reason:'Additional finite peripheral source-pin escape'}]}],electricalEvidence:[{net:'CONTROL_Z',pins:source.nets[0].pins,
  maxCurrentA:.004,currentCapacity:'NOT_VERIFIED',basis:'The source identifies a logic input signal with a conservative assumed four milliampere design envelope.'}]};
 const next=adoptedSignalNeckRevision(prior,source,request);assert.equal(next.pcb.signalNeckExceptions.length,1);
 assert.deepEqual(next.pcb.signalNeckExceptions[0].exceptions[0],prior.pcb.signalNeckExceptions[0].exceptions[0]);
 assert.equal(next.pcb.signalNeckExceptions[0].exceptions.length,2);
 assert.throws(()=>adoptedSignalNeckRevision(next,source,request));
});
test('reopened native line direction and floating precision preserve full physical proof, material changes do not',()=>{
 const f=fixture();try{f.board.lines=[{id:'line-64',net:'CONTROL_Z',layerId:1,widthMil:10,x1:240,y1:300,x2:290,y2:300}];
  const b=structuredClone(f.board);b.lines[0].x1+=1e-10;
  assert.notEqual(physicalHash(b),physicalHash(f.board));
  assert.equal(physicalHash(b,{nativePrecision:true,canonicalAngles:true}),physicalHash(f.board,{nativePrecision:true,canonicalAngles:true}));
  b.lines[0].widthMil=8;
  assert.notEqual(physicalHash(b,{nativePrecision:true,canonicalAngles:true}),physicalHash(f.board,{nativePrecision:true,canonicalAngles:true}));
 }finally{fs.unlinkSync(f.file);}
});
