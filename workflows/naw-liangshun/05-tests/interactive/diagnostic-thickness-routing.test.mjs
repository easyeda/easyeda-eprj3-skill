import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sha256} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import {nativePcbGeometry} from '../../02-pcb-generator/assets/runtime/scripts/pcb-native-geometry.mjs';
import {verifyBoardThickness} from '../../02-pcb-generator/assets/runtime/workflow/lib/board-thickness.mjs';
import {buildDiagnosticThicknessRepresentation,diagnosticThicknessRoutingDeclaration,diagnosticThicknessRoutingBinding,
  verifyDiagnosticThicknessRepresentation,diagnosticThicknessInitialization,diagnosticThicknessReview} from '../../02-pcb-generator/assets/runtime/interactive/diagnostic-thickness-routing.mjs';
import {buildInitialization,verifyInitialization} from '../../02-pcb-generator/assets/runtime/interactive/initialization.mjs';
import {verifyInitializationStackup,coldInitializationBaseline} from '../../02-pcb-generator/assets/runtime/interactive/initialization-cold.mjs';
import {buildDiagnosticRoutingException} from '../../02-pcb-generator/assets/runtime/interactive/diagnostic-routing.mjs';
import {diagnosticReviewAcceptance,layoutReviewAcceptance} from '../../02-pcb-generator/assets/runtime/interactive/review.mjs';
import {initialWorkflow,layoutFingerprint,approveReviewedLayout,routingPermission,reviewThicknessPermission} from '../../02-pcb-generator/assets/runtime/interactive/stages.mjs';
import {assertDiagnosticThicknessAction} from '../../02-pcb-generator/assets/runtime/interactive/executor.mjs';
import {evaluatePcbCompletion} from '../../02-pcb-generator/assets/runtime/interactive/completion.mjs';
import {manufacturingPreflight} from '../../02-pcb-generator/assets/runtime/interactive/manufacturing.mjs';

const instruction='Allow an independent diagnostic routing copy while preserving the failed 0.8 mm requirement.';
const close=sessionId=>({ok:true,closed:true,sessionId,raw:{sessionId,status:'closed'}});
const record=(type,id,body)=>({type,id,body});
const nativeText=docs=>docs.map(doc=>[record('DOCHEAD','header',doc.meta),...doc.recs]
  .map(({type,id,body})=>JSON.stringify({type,id})+'||'+JSON.stringify(body)+'|').join('\n')).join('\n')+'\n';
const json=(file,value)=>fs.writeFileSync(file,JSON.stringify(value));
const bound=file=>({path:file,sha256:sha256(fs.readFileSync(file))});

// Synthetic decision evidence exercises the gates; it is never native engineering acceptance.
function fixture(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-diagnostic-thickness-'));
  t.after(()=>{assert.ok(path.resolve(dir).startsWith(path.resolve(os.tmpdir())+path.sep));fs.rmSync(dir,{recursive:true,force:true});});
  const taskId='diagnostic-new',boardThickness={unit:'mm',totalThickness:.8,basis:'all-physical-layers',source:'Original project requirement'};
  const pcb={layers:4,boardThickness},original=path.join(dir,'original.epcb2'),file=path.join(dir,'pcb','PCB1.epcb2');
  fs.mkdirSync(path.dirname(file));
  const layers=[[1,'TOP','copper',1.4],[361,'SUBSTRATE','dielectric',59],[15,'SIGNAL','copper',1.4],
    [362,'SUBSTRATE','dielectric',.5],[16,'SIGNAL','copper',1.4],[363,'SUBSTRATE','dielectric',.5],[2,'BOTTOM','copper',1.4]]
    .map(([layerId,layerType,kind,thickness],i)=>({layerId,layerType,kind,thickness,layerName:'Layer '+layerId,
      material:kind==='dielectric'?'FR4':null,permittivity:kind==='dielectric'?4.5:0,lossTangent:0,isKeepIsland:true,zIndex:i}));
  const docs=[{meta:{docType:'PCB',uuid:'pcb'},recs:[
    ...layers.map(l=>record('LAYER',JSON.stringify(['LAYER',l.layerId]),{layerId:l.layerId,layerType:l.layerType,use:l.kind==='copper'})),
    ...layers.filter(l=>[1,361,2].includes(l.layerId)).map(l=>record('LAYER_PHYS',JSON.stringify(['LAYER_PHYS',l.layerId]),{thickness:l.thickness})),
    record('COMPONENT','connector',{x:50,y:50,angle:0,layerId:1,attrs:{Designator:'USB_TEST',Footprint:'footprint'}}),
    record('RULE','clearance',{clearance:4}),record('POLY','edge',{layerId:11,path:[0,0,'L',0,200,200,200,200,0,0,0]})]},
  {meta:{docType:'FOOTPRINT',uuid:'footprint'},recs:[
    record('PAD','pad',{layerId:1,num:'1',centerX:0,centerY:0,padAngle:0,padOffsetX:0,padOffsetY:0,relativeAngle:0,plated:true,hole:null,
      defaultPad:{padType:'RECT',width:5,height:8},netName:'SIG'}),
    record('POLY','cutout',{layerId:11,path:[0,-5,'L',0,5,10,5,10,-5,0,-5]})]}];
  fs.writeFileSync(original,nativeText(docs));fs.copyFileSync(original,file);
  const raw=nativePcbGeometry(file),pad=raw.pads[0];
  const board={readIntegrity:{complete:true},project:{pcbUuid:'pcb'},copperLayers:4,
    nativeStackup:{source:'PCB_Layer.getStackup',unit:'mil',layers,totalThickness:layers.reduce((n,l)=>n+l.thickness,0)},
    outline:{path:docs[0].recs.find(r=>r.id==='edge').body.path,bbox:{x0:0,y0:0,x1:200,y1:200}},lines:[],vias:[],pours:[],solidFills:[],
    components:[{componentId:'connector',ref:'USB_TEST',x:50,y:50,rotationDeg:0,layerId:1,pads:[{padNumber:'1',net:'SIG',x:pad.x,y:pad.y,
      w:5,h:8,hw:2.5,hh:4,layerId:1,through:false,nativeMechanical:{fields:{primitiveId:'connectorpad'}}}]}]};
  board.drc=[{name:'Clearance Error in the same footprint',count:1,list:[{errorType:'Clearance Error in the same footprint',
    errorObjType:'Board Outline to SMD Pad',ruleName:'test-rule',ruleTypeName:'Safe Spacing',objs:['connectorcutout','connectorpad'],
    obj1:{typeName:'Board Outline'},obj2:{typeName:'SMD Pad',suffix:': USB_TEST_1'},
    explanation:{param:{minDistance:'1mil',shouldBe:'>= 4mil'},errData:{obj1:'connectorcutout',obj2:'connectorpad',obj1Type:'Board Outline',obj2Type:'SMD Pad',name:'test-rule',
      errorType:'Safe Spacing',isInSameComponent:true,layerIds:[1],minDistance:1,clearance:4}}}]}];
  const numerical=verifyBoardThickness(pcb,board).checks[0],saved=verifyBoardThickness(pcb,{...board,docs:raw.docs}).checks[0];
  const failed={schema:'pcb-layout-review-lifecycle/v1',taskId:'source-layout-only',revision:30,beforeBoard:board,coldBoard:structuredClone(board),
    layout:{project:{checks:[saved]}},project:{project:{checks:[saved]},initialization:{checks:[numerical]}},
    writerSessionClose:close('original-writer'),coldSessionClose:close('original-cold'),
    steps:['save','close-writer','close-cold-audit','post-close-native'].map(step=>({step,ok:true})),
    postCloseNative:{file:original,coldNativeSha256:bound(original).sha256,closedNativeSha256:bound(original).sha256,sameFile:true},
    failureVersion:{originalFiles:[bound(original)]}};
  const failedFile=path.join(dir,'failed.json');json(failedFile,failed);
  const failedEvidence=bound(failedFile),nativeFile=bound(original);
  const seal=buildDiagnosticThicknessRepresentation({pcb,failedEvidence,nativeFile});
  const sealFile=path.join(dir,'representation.json');json(sealFile,seal);
  const authorization={schema:'pcb-diagnostic-thickness-routing-authorization/v1',taskId,approved:true,approvedBy:'user',source:instruction,
    at:'2026-11-09T00:00:00.000Z',scope:'diagnostic-routing',deferredRules:['BOARD_THICKNESS'],boardThickness,
    failedThicknessEvidence:failedEvidence,representationEvidence:bound(sealFile),pcbVerified:false,manufacturingAllowed:false,productionReady:false};
  const authFile=path.join(dir,'authorization.json');json(authFile,authorization);
  pcb.diagnosticThicknessRouting={authorizationFile:authFile,authorizationSha256:bound(authFile).sha256};
  const binding=diagnosticThicknessRoutingDeclaration(pcb,{taskId});
  const exception=buildDiagnosticRoutingException({board,raw,authorization:{approved:true,approvedBy:'user',source:instruction,at:authorization.at},
    scope:{ref:'USB_TEST',componentId:'connector',ruleName:'test-rule',outlineIds:['connectorcutout'],padIds:['connectorpad'],expectedLeafCount:1,
      expectedCounts:{'Clearance Error':0,'Clearance Error in the same footprint':1}}});
  const exceptionPath=path.join(dir,'exception.json');json(exceptionPath,exception);
  pcb.diagnosticRouting={exceptionPath,exceptionSha256:bound(exceptionPath).sha256};
  const constraints={pcb},diagnostic=diagnosticReviewAcceptance({board,raw,constraints,nativeFile:file});
  assert.equal(diagnostic.diagnosticAcceptance.ok,true,diagnostic.diagnosticAcceptance.reason);
  const state={authoringMode:'ai-single-object',bindings:{projectPath:path.join(dir,'project.eprj3'),diagnosticThicknessRouting:binding,
    sourceHash:'source',netlistSha256:null,constraintsSha256:'constraints'},workflow:initialWorkflow()};
  const layout={status:'FAIL',geometry:{ok:true},project:{ok:false,checks:[saved,{rule:'FIXED_OUTLINE',status:'PASS'}]}};
  const project={status:'FAIL',initialization:{ok:false,checks:[numerical]},project:{ok:false,checks:[saved]},routingQuality:{ok:true}};
  const diagnosticThicknessAcceptance=diagnosticThicknessReview({pcb,state,taskId,board,raw,layout,project,diagnosticAcceptance:diagnostic.diagnosticAcceptance});
  const archive=path.join(dir,'archive.json');json(archive,{sealed:true});
  const review={reviewId:'fresh-diagnostic-review',layoutFingerprint:layoutFingerprint(board),bindings:state.bindings,
    files:[bound(archive)],layout,project,...diagnostic,diagnosticThicknessAcceptance,nativeDrcGate:exception.nativeDrcGate,
    writerSessionClose:close('new-writer'),coldSessionClose:close('new-cold'),coldOpenConsistent:true,
    coldProof:{bothNativeReadbacksBound:true,postCloseNativeBound:true}};
  state.workflow.currentReview=review;
  const decision={approved:true,approvedBy:'user',source:instruction,reviewId:review.reviewId,scope:['diagnostic-routing'],
    diagnosticExceptionHash:exception.exceptionHash,diagnosticThicknessAuthorizationSha256:binding.authorizationSha256};
  return {dir,taskId,pcb,board,raw,docs,file,original,failed,failedFile,failedEvidence,nativeFile,seal,sealFile,authorization,authFile,binding,
    constraints,state,layout,project,review,decision,approve:()=>approveReviewedLayout(state,review,board,decision,constraints),
    rebuild:()=>buildDiagnosticThicknessRepresentation({pcb,failedEvidence:bound(failedFile),nativeFile:bound(original)})};
}

function rebindOriginal(f){
  fs.writeFileSync(f.original,nativeText(f.docs));
  const native=bound(f.original),raw=nativePcbGeometry(f.original);
  f.failed.postCloseNative={file:f.original,coldNativeSha256:native.sha256,closedNativeSha256:native.sha256,sameFile:true};
  f.failed.failureVersion.originalFiles=[native];
  const saved=verifyBoardThickness(f.pcb,{...f.failed.coldBoard,docs:raw.docs}).checks[0];
  f.failed.layout.project.checks=[saved];f.failed.project.project.checks=[saved];
  f.failed.project.initialization.checks=verifyBoardThickness(f.pcb,f.failed.coldBoard).checks;
  json(f.failedFile,f.failed);
}

test('exact sealed representation enables only fresh diagnostic admission and leaves all strict failures intact',t=>{
  const f=fixture(t),before=structuredClone(f.failed);
  assert.equal(f.seal.status,'NOT_VERIFIED');assert.equal(f.seal.representationEquivalence,'NOT_VERIFIED');
  assert.equal(f.seal.strictGetterThickness.status,'FAIL');assert.equal(f.seal.strictSavedThickness.status,'NOT_VERIFIED');
  assert.equal(f.review.diagnosticThicknessAcceptance.ok,true,f.review.diagnosticThicknessAcceptance.reason);
  assert.equal(layoutReviewAcceptance(f.review),true);
  const setup=buildInitialization(f.constraints,{taskId:f.taskId});
  for(const proof of [verifyInitialization(f.board,setup),verifyInitialization({...f.board,docs:f.raw.docs},setup),verifyInitializationStackup(f.board,setup)]){
    assert.equal(proof.ok,true);assert.equal(proof.strictOk,false);assert.equal(proof.scopeStatus,'DIAGNOSTIC_ROUTING_NOT_VERIFIED');
    assert.ok(proof.checks.some(check=>check.rule==='BOARD_THICKNESS'&&check.status!=='PASS'));
  }
  const next=f.approve();assert.equal(routingPermission(next,f.board,f.constraints).allowed,true);
  assert.equal(next.workflow.routingApproval.pcbVerified,false);assert.equal(next.workflow.routingApproval.manufacturingAllowed,false);
  assert.deepEqual(f.failed,before);
  assert.doesNotThrow(()=>assertDiagnosticThicknessAction(f.taskId,{action:'connect_path'},f.constraints,next,{board:f.board,raw:f.raw}));
});

for(const [label,mutate] of [
  ['getter layer',b=>b.nativeStackup.layers.pop()],['getter total',b=>b.nativeStackup.totalThickness++],
  ['getter material',b=>b.nativeStackup.layers[1].material='OTHER'],['getter order',b=>b.nativeStackup.layers.reverse()],
  ['getter loss',b=>b.nativeStackup.layers[1].lossTangent=.1],['getter extra property',b=>b.nativeStackup.layers[1].unknown=true],
  ['copper count',b=>b.copperLayers=2],['incomplete readback',b=>b.readIntegrity.complete=false]
])test('every admission rejects changed '+label,t=>{
  const f=fixture(t),next=f.approve(),board=structuredClone(f.board);mutate(board);
  assert.throws(()=>verifyDiagnosticThicknessRepresentation(f.pcb,f.binding,{board,raw:f.raw}));
  assert.equal(routingPermission(next,board,f.constraints).allowed,false);
  assert.throws(()=>assertDiagnosticThicknessAction(f.taskId,{action:'connect_path'},f.constraints,next,{board,raw:f.raw}));
  assert.equal(diagnosticThicknessInitialization(f.pcb,{ok:false,checks:f.project.initialization.checks},board,{taskId:f.taskId}).ok,false);
});

for(const [label,mutate] of [
  ['missing physical',d=>d[0].recs.splice(d[0].recs.findIndex(r=>r.type==='LAYER_PHYS'),1)],
  ['new physical',d=>d[0].recs.push(record('LAYER_PHYS',JSON.stringify(['LAYER_PHYS',999]),{thickness:1}))],
  ['changed layer',d=>d[0].recs.find(r=>r.type==='LAYER').body.layerType='SIGNAL'],
  ['changed physical',d=>d[0].recs.find(r=>r.type==='LAYER_PHYS').body.thickness++],
  ['new property',d=>d[0].recs.find(r=>r.type==='LAYER_PHYS').body.material='OTHER']
])test('every copper permission rejects '+label+' saved records',t=>{
  const f=fixture(t),next=f.approve();mutate(f.docs);fs.writeFileSync(f.file,nativeText(f.docs));
  assert.equal(routingPermission(next,f.board,f.constraints).allowed,false);
  assert.throws(()=>assertDiagnosticThicknessAction(f.taskId,{action:'connect_path'},f.constraints,next,{board:f.board,raw:nativePcbGeometry(f.file)}));
});

test('supported copper additions and isolated PCB UUIDs preserve exact layer representation',t=>{
  const f=fixture(t),next=f.approve();f.docs[0].recs.push(record('LINE','new-copper',{layerId:1,netName:'SIG',startX:50,startY:50,endX:55,endY:50,width:4}));
  f.docs[0].meta.uuid='isolated-pcb';fs.writeFileSync(f.file,nativeText(f.docs));
  const board=structuredClone(f.board);board.project.pcbUuid='isolated-pcb';board.lines.push({id:'new-copper'});
  assert.doesNotThrow(()=>verifyDiagnosticThicknessRepresentation(f.pcb,f.binding,{board,raw:nativePcbGeometry(f.file)}));
  assert.equal(routingPermission(next,board,f.constraints).allowed,true);
});

for(const [label,change] of [
  ['missing schema',f=>delete f.failed.schema],
  ['wrong schema',f=>f.failed.schema='fabricated-proof/v1'],
  ['missing writer PCB identity',f=>delete f.failed.beforeBoard.project.pcbUuid],
  ['missing cold PCB identity',f=>delete f.failed.coldBoard.project.pcbUuid],
  ['wrong writer PCB identity',f=>f.failed.beforeBoard.project.pcbUuid='other-pcb'],
  ['wrong cold PCB identity',f=>f.failed.coldBoard.project.pcbUuid='other-pcb'],
  ['unrelated native PCB identity',f=>{f.failed.beforeBoard.project.pcbUuid='other-pcb';f.failed.coldBoard.project.pcbUuid='other-pcb';}],
  ['writer close',f=>f.failed.writerSessionClose.raw.status='closing'],
  ['cold close',f=>f.failed.coldSessionClose.raw.status='closing'],
  ['same session',f=>f.failed.coldSessionClose=close('original-writer')],
  ['post-close hash',f=>f.failed.postCloseNative.closedNativeSha256='0'.repeat(64)],
  ['save step',f=>f.failed.steps.shift()],
  ['source archive hash',f=>f.failed.failureVersion.originalFiles[0].sha256='0'.repeat(64)],
  ['missing complete getter',f=>delete f.failed.beforeBoard.readIntegrity],
  ['different getter',f=>f.failed.beforeBoard.nativeStackup.totalThickness++]
])test('representation builder rejects incomplete original '+label,t=>{
  const f=fixture(t);change(f);json(f.failedFile,f.failed);assert.throws(f.rebuild);
});

for(const step of ['save','close-writer','close-cold-audit','post-close-native']){
  for(const ok of [true,false])test('representation builder rejects duplicate '+step+' '+ok,t=>{
    const f=fixture(t);f.failed.steps.push({step,ok});json(f.failedFile,f.failed);assert.throws(f.rebuild,/lifecycle/);
  });
}

for(const index of [0,1,2])test('representation builder rejects lifecycle order at '+index,t=>{
  const f=fixture(t);[f.failed.steps[index],f.failed.steps[index+1]]=[f.failed.steps[index+1],f.failed.steps[index]];
  json(f.failedFile,f.failed);assert.throws(f.rebuild,/out of order/);
});

for(const [label,change,reason] of [
  ['thickness',f=>f.docs[0].recs.find(r=>r.type==='LAYER_PHYS').body.thickness++,'shared saved/getter thickness'],
  ['negative thickness',f=>f.docs[0].recs.find(r=>r.type==='LAYER_PHYS').body.thickness=-1,'shared saved/getter thickness'],
  ['missing thickness',f=>delete f.docs[0].recs.find(r=>r.type==='LAYER_PHYS').body.thickness,'shared saved/getter thickness'],
  ['layer definition',f=>f.docs[0].recs.find(r=>r.type==='LAYER').body.layerType='SIGNAL','shared saved/getter physical-layer definitions'],
  ['missing definition',f=>f.docs[0].recs.splice(f.docs[0].recs.findIndex(r=>r.type==='LAYER'),1),'shared saved/getter physical-layer definitions'],
  ['duplicate definition',f=>f.docs[0].recs.push(record('LAYER','duplicate-definition',{layerId:1,layerType:'TOP'})),'shared saved/getter physical-layer definitions'],
  ['duplicate physical identity',f=>f.docs[0].recs.push(record('LAYER_PHYS','["LAYER_PHYS", 1]',{thickness:1.4})),'physical-layer identity'],
  ['saved-only physical layer',f=>f.docs[0].recs.push(record('LAYER_PHYS','["LAYER_PHYS",999]',{thickness:1})),'no corresponding getter layer'],
])test('representation builder rejects hidden shared '+label+' with rebound original hashes',t=>{
  const f=fixture(t);change(f);rebindOriginal(f);
  assert.equal(f.failed.layout.project.checks[0].reason,label==='duplicate physical identity'
    ?'Saved physical-layer identities are duplicated'
    :'Saved and getter physical-layer sets differ; representation equivalence is not verified');
  assert.throws(f.rebuild,new RegExp(reason));
});

test('shared saved thickness explicitly converts an mm getter to source mil quantization',t=>{
  const f=fixture(t);
  for(const board of [f.failed.beforeBoard,f.failed.coldBoard]){
    board.nativeStackup.unit='mm';board.nativeStackup.totalThickness*=.0254;
    for(const layer of board.nativeStackup.layers)layer.thickness*=.0254;
  }
  rebindOriginal(f);assert.equal(f.rebuild().getterStackup.unit,'mm');
});

test('a numeric failure without the bound native representation and cold lifecycle is never diagnostic authorization',t=>{
  const f=fixture(t),proof=structuredClone(f.failed.project.initialization.checks[0]);
  proof.savedPhysicalLayerIds=[...proof.physicalLayerIds];proof.getterOnlyPhysicalLayerIds=[];proof.savedOnlyPhysicalLayerIds=[];
  json(f.failedFile,{checks:[proof]});delete f.authorization.representationEvidence;f.authorization.failedThicknessEvidence=bound(f.failedFile);
  json(f.authFile,f.authorization);f.pcb.diagnosticThicknessRouting.authorizationSha256=bound(f.authFile).sha256;
  assert.throws(()=>diagnosticThicknessRoutingDeclaration(f.pcb,{taskId:f.taskId}),/cold lifecycle evidence/);
  assert.throws(()=>verifyDiagnosticThicknessRepresentation(f.pcb,{failedThicknessEvidence:bound(f.failedFile)}),/cold lifecycle evidence/);
});

test('delegated AI review keeps the original user authorization identity and exact instruction',t=>{
  const f=fixture(t);f.decision.approvedBy='agent-under-user-delegation';
  const next=f.approve();assert.equal(f.binding.approvedBy,'user');assert.equal(f.authorization.approvedBy,'user');
  assert.equal(next.workflow.routingApproval.approvedBy,'agent-under-user-delegation');
  assert.equal(next.workflow.routingApproval.source,instruction);assert.equal(routingPermission(next,f.board,f.constraints).allowed,true);
  for(const source of ['',instruction+' fabricated']){
    f.decision.source=source;assert.throws(f.approve);
    const tampered=structuredClone(next);tampered.workflow.routingApproval.source=source;
    assert.equal(routingPermission(tampered,f.board,f.constraints).allowed,false);
  }
  f.decision.source=instruction;f.decision.approvedBy='unauthorized-agent';assert.throws(f.approve);
  const tampered=structuredClone(next);tampered.workflow.routingApproval.approvedBy='unauthorized-agent';
  assert.equal(routingPermission(tampered,f.board,f.constraints).allowed,false);
});

test('authorization, source and seal bytes remain independently bound at every stage',t=>{
  const f=fixture(t),next=f.approve();
  for(const file of [f.authFile,f.sealFile,f.failedFile,f.original]){
    const bytes=fs.readFileSync(file);fs.appendFileSync(file,' ');
    assert.throws(()=>diagnosticThicknessRoutingBinding(f.pcb,next,{taskId:f.taskId}));
    assert.equal(routingPermission(next,f.board,f.constraints).allowed,false);
    fs.writeFileSync(file,bytes);
  }
  assert.equal(routingPermission(next,f.board,f.constraints).allowed,true);
});

test('new task binding cannot upgrade placement-only state or hide diagnostic markers',t=>{
  const f=fixture(t),next=f.approve();
  assert.throws(()=>diagnosticThicknessRoutingDeclaration(f.pcb,{taskId:'source-layout-only'}));
  assert.throws(()=>diagnosticThicknessRoutingDeclaration({...f.pcb,placementOnly:{}},{taskId:f.taskId}));
  assert.throws(()=>diagnosticThicknessRoutingBinding(f.pcb,{...next,bindings:{...next.bindings,placementOnly:{}}},{taskId:f.taskId}));
  const pcb={...f.pcb};delete pcb.diagnosticThicknessRouting;
  for(const marker of ['binding','review','approval']){
    const state=structuredClone(next);delete state.bindings.diagnosticThicknessRouting;
    delete state.workflow.currentReview.diagnosticThicknessAcceptance;delete state.workflow.routingApproval.diagnosticThicknessAuthorizationSha256;
    if(marker==='binding')state.bindings.diagnosticThicknessRouting=f.binding;
    if(marker==='review')state.workflow.currentReview.diagnosticThicknessAcceptance=f.review.diagnosticThicknessAcceptance;
    if(marker==='approval')state.workflow.routingApproval.diagnosticThicknessAuthorizationSha256=f.binding.authorizationSha256;
    assert.equal(routingPermission(state,f.board,{pcb}).allowed,false,marker);
  }
});

test('invalid active authorization never falls back to a passing strict receipt or legacy routing',t=>{
  const f=fixture(t),next=f.approve(),pcb=structuredClone(f.pcb);
  delete pcb.diagnosticThicknessRouting;
  const total=f.board.nativeStackup.totalThickness;pcb.boardThickness={...pcb.boardThickness,unit:'mil',totalThickness:total};
  const complete=f.raw.docs.map(doc=>({...doc,recs:doc.docType!=='PCB'?doc.recs:[...doc.recs.filter(r=>r.type!=='LAYER_PHYS'),
    ...f.board.nativeStackup.layers.map(l=>record('LAYER_PHYS',JSON.stringify(['LAYER_PHYS',l.layerId]),{thickness:l.thickness}))]}));
  const strict=verifyBoardThickness(pcb,{...f.board,docs:complete});assert.equal(strict.ok,true);
  next.workflow.currentReview.project.status='PASS';next.workflow.currentReview.project.project.checks=strict.checks;
  assert.equal(reviewThicknessPermission(next.workflow.currentReview,f.board,{pcb}).ok,true);
  assert.equal(routingPermission(next,f.board,{pcb}).allowed,false);
  assert.throws(()=>approveReviewedLayout(next,next.workflow.currentReview,f.board,f.decision,{pcb}));
  next.workflow.reviewRequired=false;assert.equal(routingPermission(next,f.board,{pcb}).allowed,false);
});

for(const [label,mutate] of [
  ['non-thickness failure',f=>f.project.project.checks.push({rule:'DECLARED_USB_GAP',status:'NOT_VERIFIED'})],
  ['layout geometry failure',f=>f.layout.geometry.ok=false],['routing quality failure',f=>f.project.routingQuality.ok=false],
  ['missing DRC exception',f=>f.review.diagnosticAcceptance.ok=false],
  ['writer not closed',f=>f.review.writerSessionClose.raw.status='closing'],
  ['cold not closed',f=>f.review.coldSessionClose.raw.status='closing'],
  ['same review session',f=>f.review.coldSessionClose=close('new-writer')],
  ['post-close missing',f=>delete f.review.coldProof.postCloseNativeBound],
  ['stale authorization approval',f=>f.decision.diagnosticThicknessAuthorizationSha256='0'.repeat(64)]
])test('diagnostic approval rejects '+label,t=>{const f=fixture(t);mutate(f);assert.throws(f.approve);});

test('diagnostic cold initialization closes failures and cannot bypass unrelated constraints',async t=>{
  const f=fixture(t),setup=buildInitialization(f.constraints,{taskId:f.taskId}),bad=structuredClone(f.board);bad.nativeStackup.layers[1].material='OTHER';
  let cleanup=0;
  const result=await coldInitializationBaseline({setup,importResult:{saved:true,componentCount:1},writerSessionId:'writer',
    closeWriter:async()=>close('writer'),openCold:async()=>({ok:true,sessionId:'cold'}),readCold:async()=>({ok:true,board:bad}),
    closeCold:async()=>{cleanup++;return close('cold');}});
  assert.equal(result.ok,false);assert.equal(cleanup,1);
  assert.equal(verifyInitialization(f.board,{...setup,lockedRefs:['MISSING'],positions:{MISSING:[1,2]}}).ok,false);
});

test('diagnostic scope permanently excludes PCB and manufacturing for every persisted marker',t=>{
  const f=fixture(t),next=f.approve();
  for(const marker of ['config','binding','review','approval']){
    const state={workflow:initialWorkflow(),bindings:{}},constraints={pcb:{}};
    if(marker==='config')constraints.pcb.diagnosticThicknessRouting=f.pcb.diagnosticThicknessRouting;
    if(marker==='binding')state.bindings.diagnosticThicknessRouting=f.binding;
    if(marker==='review')state.workflow.currentReview={diagnosticThicknessAcceptance:f.review.diagnosticThicknessAcceptance};
    if(marker==='approval')state.workflow.routingApproval=next.workflow.routingApproval;
    const result=evaluatePcbCompletion({target:'pcb',state,constraints});
    assert.equal(result.eligible,false);assert.equal(result.checks.find(c=>c.rule==='DIAGNOSTIC_THICKNESS_ROUTING_EXCLUDED').status,'NOT_VERIFIED');
    const manufacture=manufacturingPreflight({state,constraints});
    assert.equal(manufacture.ok,false);assert.equal(manufacture.checks.find(c=>c.rule==='DIAGNOSTIC_THICKNESS_ROUTING_EXCLUDED').status,'NOT_VERIFIED');
  }
});
