import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sha256,stableStringify} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import {geometryHash} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {nativePcbGeometry} from '../../02-pcb-generator/assets/runtime/scripts/pcb-native-geometry.mjs';
import {verifyBoardThickness} from '../../02-pcb-generator/assets/runtime/workflow/lib/board-thickness.mjs';
import {buildDiagnosticThicknessRepresentation,diagnosticThicknessRoutingDeclaration,diagnosticThicknessReview} from '../../02-pcb-generator/assets/runtime/interactive/diagnostic-thickness-routing.mjs';
import {buildDiagnosticRoutingException} from '../../02-pcb-generator/assets/runtime/interactive/diagnostic-routing.mjs';
import {diagnosticReviewAcceptance} from '../../02-pcb-generator/assets/runtime/interactive/review.mjs';
import {layoutFingerprint,approveReviewedLayout,routingPermission} from '../../02-pcb-generator/assets/runtime/interactive/stages.mjs';
import {prepareDiagnosticRepairBranch,auditDiagnosticRepairLifecycle,diagnosticRepairAuditFailureState,verifyDiagnosticRepairCopy,sealDiagnosticRepairBranch,carryDiagnosticRepairLayout} from '../../02-pcb-generator/assets/runtime/interactive/diagnostic-repair-branch.mjs';
import {verifyNativePlacementGeometry} from '../../02-pcb-generator/assets/runtime/interactive/layout.mjs';
import {carryReviewedLayout} from '../../02-pcb-generator/assets/runtime/interactive/continuation.mjs';
import {projectFiles} from '../../02-pcb-generator/assets/runtime/interactive/versions.mjs';
import {copyAndIsolate} from '../../02-pcb-generator/scripts/from-project.mjs';

const instruction='Continue the independent diagnostic board, retaining the exact USB and thickness failures.';
const close=sessionId=>({ok:true,closed:true,sessionId,raw:{sessionId,status:'closed'}});
const record=(type,id,body)=>({type,id,body});
const nativeText=docs=>docs.map(doc=>[record('DOCHEAD','header',doc.meta),...doc.recs]
  .map(({type,id,body})=>JSON.stringify({type,id})+'||'+JSON.stringify(body)+'|').join('\n')).join('\n')+'\n';
const json=(file,value)=>fs.writeFileSync(file,JSON.stringify(value,null,2)+'\n');
const bound=file=>({path:file,sha256:sha256(fs.readFileSync(file))});
const limits={maxRemovedLines:128,maxAddedLines:256,maxAreaMil2:16000000};

// Synthetic native bytes exercise evidence/lifecycle gates without opening EDA.
function fixture(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-diagnostic-repair-'));
  t.after(()=>{assert.ok(path.resolve(dir).startsWith(path.resolve(os.tmpdir())+path.sep));fs.rmSync(dir,{recursive:true,force:true});});
  const parentId='diagnostic-parent',childId='diagnostic-child',pcbUuid='a'.repeat(16),sch='b'.repeat(16),sheet='c'.repeat(16);
  const projectDir=path.join(dir,'parent'),project=path.join(projectDir,'parent.eprj3'),file=path.join(projectDir,'pcb','PCB1.epcb2');
  const evidenceDir=path.join(dir,'evidence');fs.mkdirSync(path.dirname(file),{recursive:true});fs.mkdirSync(evidenceDir);
  json(project,{name:'parent',default_sheet:sheet,profile:{boards:{},schematics:{[sch]:{uuid:sch}},sheets:{[sheet]:{uuid:sheet}},pcbs:{[pcbUuid]:{uuid:pcbUuid}}}});
  const boardThickness={unit:'mm',totalThickness:.8,basis:'all-physical-layers',source:'Original project requirement'};
  const pcb={layers:4,boardThickness};
  const layers=[[1,'TOP','copper',1.4],[361,'SUBSTRATE','dielectric',59],[15,'SIGNAL','copper',1.4],
    [362,'SUBSTRATE','dielectric',.5],[16,'SIGNAL','copper',1.4],[363,'SUBSTRATE','dielectric',.5],[2,'BOTTOM','copper',1.4]]
    .map(([layerId,layerType,kind,thickness],i)=>({layerId,layerType,kind,thickness,layerName:'Layer '+layerId,
      material:kind==='dielectric'?'FR4':null,permittivity:kind==='dielectric'?4.5:0,lossTangent:0,isKeepIsland:true,zIndex:i}));
  const docs=[{meta:{docType:'PCB',uuid:pcbUuid},recs:[
    ...layers.map(l=>record('LAYER',JSON.stringify(['LAYER',l.layerId]),{layerId:l.layerId,layerType:l.layerType,use:l.kind==='copper'})),
    ...layers.filter(l=>[1,361,2].includes(l.layerId)).map(l=>record('LAYER_PHYS',JSON.stringify(['LAYER_PHYS',l.layerId]),{thickness:l.thickness})),
    record('COMPONENT','connector',{x:50,y:50,angle:0,layerId:1,attrs:{Designator:'USB_TEST',Footprint:'footprint'}}),
    record('RULE','clearance',{clearance:4}),record('POLY','edge',{layerId:11,path:[0,0,'L',0,200,200,200,200,0,0,0]})]},
  {meta:{docType:'FOOTPRINT',uuid:'footprint'},recs:[
    record('PAD','pad',{layerId:1,num:'1',centerX:0,centerY:0,padAngle:0,padOffsetX:0,padOffsetY:0,relativeAngle:0,plated:true,hole:null,
      defaultPad:{padType:'RECT',width:5,height:8},netName:'SIG'}),
    record('POLY','cutout',{layerId:11,path:[0,-5,'L',0,5,10,5,10,-5,0,-5]})]}];
  const original=path.join(evidenceDir,'original.epcb2');fs.writeFileSync(original,nativeText(docs));
  const sourceRaw=nativePcbGeometry(original),pad=sourceRaw.pads[0];
  const pureBoard={readIntegrity:{complete:true},project:{pcbUuid},copperLayers:4,
    nativeStackup:{source:'PCB_Layer.getStackup',unit:'mil',layers,totalThickness:layers.reduce((n,l)=>n+l.thickness,0)},
    outline:{path:docs[0].recs.find(r=>r.id==='edge').body.path,bbox:{x0:0,y0:0,x1:200,y1:200}},lines:[],vias:[],pours:[],solidFills:[],
    components:[{componentId:'connector',ref:'USB_TEST',x:50,y:50,rotationDeg:0,layerId:1,pads:[{padNumber:'1',net:'SIG',x:pad.x,y:pad.y,
      w:5,h:8,hw:2.5,hh:4,rotationDeg:0,layerId:1,through:false,nativeMechanical:{fields:{primitiveId:'connectorpad'}}}]}]};
  pureBoard.drc=[{name:'Clearance Error in the same footprint',count:1,list:[{errorType:'Clearance Error in the same footprint',
    errorObjType:'Board Outline to SMD Pad',ruleName:'test-rule',ruleTypeName:'Safe Spacing',objs:['connectorcutout','connectorpad'],
    obj1:{typeName:'Board Outline'},obj2:{typeName:'SMD Pad',suffix:': USB_TEST_1'},
    explanation:{param:{minDistance:'1mil',shouldBe:'>= 4mil'},errData:{obj1:'connectorcutout',obj2:'connectorpad',obj1Type:'Board Outline',obj2Type:'SMD Pad',name:'test-rule',
      errorType:'Safe Spacing',isInSameComponent:true,layerIds:[1],minDistance:1,clearance:4}}}]}];
  const numerical=verifyBoardThickness(pcb,pureBoard).checks[0],saved=verifyBoardThickness(pcb,{...pureBoard,docs:sourceRaw.docs}).checks[0];
  const failedFile=path.join(evidenceDir,'failed.json');
  json(failedFile,{schema:'pcb-layout-review-lifecycle/v1',taskId:'original-layout-only',revision:30,beforeBoard:pureBoard,coldBoard:structuredClone(pureBoard),
    layout:{project:{checks:[saved]}},project:{project:{checks:[saved]},initialization:{checks:[numerical]}},
    writerSessionClose:close('original-writer'),coldSessionClose:close('original-cold'),
    steps:['save','close-writer','close-cold-audit','post-close-native'].map(step=>({step,ok:true})),
    postCloseNative:{file:original,coldNativeSha256:bound(original).sha256,closedNativeSha256:bound(original).sha256,sameFile:true},failureVersion:{originalFiles:[bound(original)]}});
  const failedEvidence=bound(failedFile),sealFile=path.join(evidenceDir,'representation.json');
  json(sealFile,buildDiagnosticThicknessRepresentation({pcb,failedEvidence,nativeFile:bound(original)}));
  const authorization={schema:'pcb-diagnostic-thickness-routing-authorization/v1',taskId:parentId,approved:true,approvedBy:'user',source:instruction,
    at:'2026-11-09T00:00:00.000Z',scope:'diagnostic-routing',deferredRules:['BOARD_THICKNESS'],boardThickness,
    failedThicknessEvidence:failedEvidence,representationEvidence:bound(sealFile),pcbVerified:false,manufacturingAllowed:false,productionReady:false};
  const authFile=path.join(evidenceDir,'parent-authorization.json');json(authFile,authorization);
  pcb.diagnosticThicknessRouting={authorizationFile:authFile,authorizationSha256:bound(authFile).sha256};
  const binding=diagnosticThicknessRoutingDeclaration(pcb,{taskId:parentId});
  const exception=buildDiagnosticRoutingException({board:pureBoard,raw:sourceRaw,authorization:{approved:true,approvedBy:'user',source:instruction,at:authorization.at},
    scope:{ref:'USB_TEST',componentId:'connector',ruleName:'test-rule',outlineIds:['connectorcutout'],padIds:['connectorpad'],expectedLeafCount:1,
      expectedCounts:{'Clearance Error':0,'Clearance Error in the same footprint':1}}});
  const exceptionPath=path.join(evidenceDir,'exception.json');json(exceptionPath,exception);pcb.diagnosticRouting={exceptionPath,exceptionSha256:bound(exceptionPath).sha256};
  const constraints={pcb},layout={status:'FAIL',geometry:{ok:true},project:{ok:false,checks:[saved,{rule:'FIXED_OUTLINE',status:'PASS'}]}},
    strictProject={status:'FAIL',initialization:{ok:false,checks:[numerical]},project:{ok:false,checks:[saved]},routingQuality:{ok:true}};
  const board=structuredClone(pureBoard),workingDocs=structuredClone(docs);
  workingDocs[0].recs.push(record('LINE','route',{layerId:1,netName:'SIG',startX:50,startY:50,endX:65,endY:50,width:4}));
  board.lines.push({id:'route',net:'SIG',layerId:1,x1:50,y1:50,x2:65,y2:50,widthMil:4});fs.writeFileSync(file,nativeText(workingDocs));
  const state={status:'ACTIVE',revision:47,geometryHash:geometryHash(board),authoringMode:'ai-single-object',
    bindings:{projectPath:project,diagnosticThicknessRouting:binding,sourceHash:'source',netlistSha256:null,constraintsSha256:'constraints'},
    workflow:{schema:'pcb-review-workflow/v1',stage:'LAYOUT',reviewRequired:true,currentReview:null,routingApproval:null}};
  const diagnostic=diagnosticReviewAcceptance({board:pureBoard,raw:nativePcbGeometry(file),constraints,nativeFile:file});
  const acceptance=diagnosticThicknessReview({pcb,state,taskId:parentId,board:pureBoard,raw:sourceRaw,layout,project:strictProject,diagnosticAcceptance:diagnostic.diagnosticAcceptance});
  assert.equal(acceptance.ok,true,acceptance.reason);
  const reviewFile=path.join(evidenceDir,'layout.json');
  const review={schema:'pcb-layout-review/v1',reviewId:'original-layout-review',layoutFingerprint:layoutFingerprint(pureBoard),bindings:state.bindings,
    coordinatesPath:reviewFile,files:[bound(original)],board:pureBoard,layout,project:strictProject,...diagnostic,diagnosticThicknessAcceptance:acceptance,nativeDrcGate:exception.nativeDrcGate,
    writerSessionClose:close('layout-writer'),coldSessionClose:close('layout-cold'),coldOpenConsistent:true,coldProof:{bothNativeReadbacksBound:true,postCloseNativeBound:true}};
  json(reviewFile,review);review.files.push(bound(reviewFile));state.workflow.currentReview=review;
  const decision={approved:true,approvedBy:'user',source:instruction,reviewId:review.reviewId,scope:['diagnostic-routing'],
    diagnosticExceptionHash:exception.exceptionHash,diagnosticThicknessAuthorizationSha256:binding.authorizationSha256};
  const parentState=approveReviewedLayout(state,review,board,decision,constraints);
  assert.equal(routingPermission(parentState,board,constraints).allowed,true);
  const childAuthorization={...authorization,taskId:childId,approvedBy:'agent-under-user-delegation',delegationSource:'Continue these exact diagnostic repairs.',
    continuationFrom:{taskId:parentId,revision:47,reviewId:review.reviewId,geometryHash:parentState.geometryHash,constraintsSha256:parentState.bindings.constraintsSha256,
      authorizationFile:authFile,authorizationSha256:binding.authorizationSha256,repairLimitsSha256:sha256(stableStringify(limits))}};
  const childAuthFile=path.join(evidenceDir,'child-authorization.json');json(childAuthFile,childAuthorization);
  return {dir,parentId,childId,projectDir,project,file,evidenceDir,original,pureBoard,board,docs:workingDocs,sourceRaw,layout,strictProject,
    diagnosticAcceptance:diagnostic.diagnosticAcceptance,constraints,parentState,review,decision,childAuthorization,childAuthFile,authFile,
    plan:()=>prepareDiagnosticRepairBranch({parentState,parentTaskId:parentId,childTaskId:childId,constraints,limits,authorizationFile:childAuthFile})};
}

test('diagnostic placement geometry may inspect a full native board while copper remains separately counted',t=>{
  const f=fixture(t),raw=structuredClone(f.sourceRaw),circuit={components:[{ref:'USB_TEST'}],pcb:{outline:f.pureBoard.outline.path}};
  raw.lines=[{id:'route',net:'SIG',layerId:1,x1:50,y1:50,x2:65,y2:50,widthMil:4}];
  raw.vias=[{id:'via',net:'SIG',x:65,y:50,diameter:20,drill:10}];
  const strict=verifyNativePlacementGeometry(raw,circuit);
  assert.equal(strict.ok,false,'ordinary layout verification still rejects copper');
  const diagnostic=verifyNativePlacementGeometry(raw,circuit,{allowExistingCopper:true});
  assert.equal(diagnostic.ok,true,JSON.stringify(diagnostic));
  assert.equal(diagnostic.status,'PLACEMENT_GEOMETRY_ONLY');
  assert.equal(diagnostic.copperExcludedFromPlacementPredicate,true);
  assert.deepEqual(diagnostic.actualCopperCounts,{tracks:1,vias:1,pours:0,solidFills:0});
});

test('copper-aware placement scope still requires strict project routing quality',t=>{
  const f=fixture(t),raw=structuredClone(f.sourceRaw),circuit={components:[{ref:'USB_TEST'}],pcb:{outline:f.pureBoard.outline.path}};
  raw.lines=[{id:'route',net:'SIG',layerId:1,x1:50,y1:50,x2:65,y2:50,widthMil:4}];
  const geometry=verifyNativePlacementGeometry(raw,circuit,{allowExistingCopper:true});
  const args={pcb:f.constraints.pcb,state:f.parentState,taskId:f.parentId,board:f.pureBoard,raw:f.sourceRaw,
    layout:{...f.layout,geometry},diagnosticAcceptance:f.diagnosticAcceptance};
  assert.equal(diagnosticThicknessReview({...args,project:f.strictProject}).ok,true);
  assert.equal(diagnosticThicknessReview({...args,project:{...f.strictProject,routingQuality:{ok:false}}}).ok,false);
});

for(const [label,options,calls] of [
  ['initial read',{throwReadAt:1,failCloseAt:1},['open-1','read-1','close-1']],
  ['initial open after ownership',{openThrowsAt:1,failCloseAt:1},['open-1','close-1']],
])test('failed diagnostic '+label+' cleanup escalates to recovery status',async t=>{
  const f=fixture(t),run=lifecycle(f,options),failed=await run.run();
    assert.equal(failed.ok,false);assert.equal(failed.code,'RECOVERY_REQUIRED');
    assert.deepEqual(run.calls,calls);
    assert.equal(diagnosticRepairAuditFailureState({status:'READY'},failed).status,'RECOVERY_REQUIRED');
    assert.equal(diagnosticRepairAuditFailureState({status:'READY'},{code:'READBACK_MISMATCH'}).status,'READY');
});

function lifecycle(f,{taskId=f.parentId,state=f.parentState,constraints=f.constraints,board=f.board,file=f.file,requirePermission=true,expectedBoard,
  changeBoard,changeFile,onClose,failSave=false,throwSave=false,failCloseAt,throwReadAt,reuse=false,openThrowsAt}={}){
  let opened=0,reads=0,closes=0,current,session;const calls=[];
  const io={
    open:async()=>{opened++;session={sessionId:taskId+'-'+(reuse?'writer':opened===1?'writer':'cold')};current=structuredClone(board);calls.push('open-'+opened);
      if(openThrowsAt===opened)throw Error('open failed after session persisted');return {ok:true,...session};},
    session:()=>session,
    read:async()=>{reads++;calls.push('read-'+reads);if(throwReadAt===reads)throw Error('read failed');
      if(changeBoard)changeBoard(current,reads);if(changeFile)changeFile(file,reads);return {ok:true,board:structuredClone(current)};},
    save:async()=>{calls.push('save');if(throwSave)throw Error('uncertain save');return {ok:!failSave};},
    bound:()=>({file,raw:nativePcbGeometry(file)}),
    close:async()=>{closes++;calls.push('close-'+closes);if(onClose)onClose(closes);return failCloseAt===closes?{ok:false,closed:false,sessionId:session.sessionId}:close(session.sessionId);},
    files:()=>projectFiles(path.dirname(path.dirname(file))),
    verify:()=>({layout:structuredClone(f.layout),project:structuredClone(f.strictProject)})};
  return {run:()=>auditDiagnosticRepairLifecycle({taskId,state,constraints,io,requirePermission,expectedBoard}),calls,io};
}

async function branch(f){
  const plan=f.plan(),parentAudit=await lifecycle(f).run();assert.equal(parentAudit.ok,true,parentAudit.message);
  const auditFile=path.join(f.evidenceDir,'parent-audit.json');json(auditFile,parentAudit);
  const childDir=path.join(f.dir,'child');copyAndIsolate(f.projectDir,childDir,f.childId);
  const childProject=path.join(childDir,f.childId+'.eprj3');
  const copy=verifyDiagnosticRepairCopy({parentProject:f.project,childProject,childTaskId:f.childId,parentAudit,constraints:f.constraints});
  const sealed=sealDiagnosticRepairBranch({plan,parentState:f.parentState,parentAudit,parentAuditFile:auditFile,copy,evidenceDir:f.evidenceDir});
  const state={...f.parentState,status:'READY',branchedFrom:{taskId:f.parentId,revision:47},diagnosticRepairBranch:sealed.marker,
    bindings:{...f.parentState.bindings,projectPath:childProject,constraintsSha256:sha256(stableStringify(sealed.constraints)),diagnosticThicknessRouting:sealed.binding},
    workflow:{...f.parentState.workflow,stage:'LAYOUT',routingApproval:null,continuationApproval:f.parentState.workflow.routingApproval}};
  const childAudit=await lifecycle(f,{taskId:f.childId,state,constraints:sealed.constraints,board:copy.board,file:copy.nativeFile,requirePermission:false,expectedBoard:copy.board}).run();
  assert.equal(childAudit.ok,true,childAudit.message);const childAuditFile=path.join(f.evidenceDir,'child-audit.json');json(childAuditFile,childAudit);
  const args={state,board:childAudit.board,currentRaw:nativePcbGeometry(copy.nativeFile),sourceRaw:f.sourceRaw,sourceReviewBoard:f.pureBoard,
    priorConstraints:f.constraints,constraints:sealed.constraints,audit:childAudit,auditFile:childAuditFile};
  return {plan,parentAudit,auditFile,childDir,childProject,copy,sealed,state,childAudit,childAuditFile,args,carry:()=>carryDiagnosticRepairLayout(args)};
}

test('unchanged diagnostic copper branches through both closed cold lifecycles and requires a fresh child approval',async t=>{
  const f=fixture(t),originalReviewBytes=fs.readFileSync(f.review.coordinatesPath),b=await branch(f),review=b.carry();
  assert.equal(review.schema,'pcb-layout-continuation/v1');assert.equal(review.originLayout.reviewId,f.review.reviewId);
  assert.equal(review.originLayout.sha256,sha256(originalReviewBytes));assert.equal(review.nativeDrcGate.status,'FAIL');
  assert.equal(review.diagnosticThicknessAcceptance.strictOk,false);assert.equal(review.pcbVerified,false);assert.equal(review.manufacturingAllowed,false);
  assert.notEqual(b.copy.board.project.pcbUuid,f.board.project.pcbUuid);assert.ok(b.copy.documentUuidMap.length);
  assert.equal(review.diagnosticBinding.nativeFile,b.copy.nativeFile);assert.equal(fs.readFileSync(f.review.coordinatesPath).equals(originalReviewBytes),true);
  assert.deepEqual(f.review.board.lines,[]);assert.equal(routingPermission(b.state,b.copy.board,b.sealed.constraints).allowed,false);
  const state={...b.state,workflow:{...b.state.workflow,currentReview:review}};
  const decision={...f.decision,approvedBy:'agent-under-user-delegation',diagnosticThicknessAuthorizationSha256:b.sealed.binding.authorizationSha256};
  const approved=approveReviewedLayout(state,review,b.copy.board,decision,b.sealed.constraints),permission=routingPermission(approved,b.copy.board,b.sealed.constraints);
  assert.equal(permission.allowed,true,JSON.stringify(permission));assert.equal(approved.workflow.routingApproval.pcbVerified,false);
  assert.equal(approved.workflow.routingApproval.manufacturingAllowed,false);
  assert.deepEqual(carryReviewedLayout(b.state,b.copy.board,b.args.currentRaw,f.sourceRaw,f.pureBoard,f.constraints,b.sealed.constraints,
    {diagnosticContinuation:{audit:b.childAudit,auditFile:b.childAuditFile}}),review);
});

for(const [label,change] of [
  ['recovery parent',f=>f.parentState.status='RECOVERY_REQUIRED'],['algorithm parent',f=>f.parentState.authoringMode='algorithm'],
  ['unapproved parent',f=>f.parentState.workflow.routingApproval.approved=false],['missing original review',f=>f.parentState.workflow.currentReview.schema='pcb-layout-continuation/v1'],
  ['stale review bytes',f=>fs.appendFileSync(f.original,' ')],['changed authorization parent',f=>f.childAuthorization.continuationFrom.taskId='other'],
  ['changed revision',f=>f.childAuthorization.continuationFrom.revision++],['changed geometry',f=>f.childAuthorization.continuationFrom.geometryHash='0'.repeat(64)],
  ['changed limits binding',f=>f.childAuthorization.continuationFrom.repairLimitsSha256='0'.repeat(64)],['wrong child',f=>f.childAuthorization.taskId='other'],
  ['extra authorization binding key',f=>f.childAuthorization.continuationFrom.extra=true],['changed original thickness',f=>f.childAuthorization.boardThickness={...f.childAuthorization.boardThickness,totalThickness:1}],
  ['source changed',f=>f.childAuthorization.source+=' altered'],['missing delegation',f=>delete f.childAuthorization.delegationSource]
])test('repair preparation rejects '+label,t=>{const f=fixture(t);change(f);json(f.childAuthFile,f.childAuthorization);assert.throws(f.plan);});

test('diagnostic via budgets remain bound to exact authorization and original thickness failure',t=>{
  const f=fixture(t),viaLimits={...limits,maxRemovedVias:4,maxAddedVias:0};
  const args={parentState:f.parentState,parentTaskId:f.parentId,childTaskId:f.childId,constraints:f.constraints,limits:viaLimits,authorizationFile:f.childAuthFile};
  assert.throws(()=>prepareDiagnosticRepairBranch(args),/bind/);
  f.childAuthorization.continuationFrom.repairLimitsSha256=sha256(stableStringify(viaLimits));json(f.childAuthFile,f.childAuthorization);
  const p=prepareDiagnosticRepairBranch(args);assert.deepEqual(p.constraints.pcb.localRepair,viaLimits);
  assert.deepEqual(p.binding.failedThicknessEvidence,p.parentBinding.failedThicknessEvidence);
});
for(const invalid of [{...limits,maxRemovedLines:129},{...limits,maxAddedLines:257},{...limits,maxAreaMil2:Infinity},{...limits,maxRemovedLines:0},{...limits,extra:true},
  {...limits,maxRemovedVias:1},{...limits,maxRemovedVias:1,maxAddedVias:129},{...limits,maxRemovedVias:-1,maxAddedVias:0}])
  test('repair limits require the exact bounded declaration '+JSON.stringify(invalid),t=>{
    const f=fixture(t);assert.throws(()=>prepareDiagnosticRepairBranch({parentState:f.parentState,parentTaskId:f.parentId,childTaskId:f.childId,constraints:f.constraints,limits:invalid,authorizationFile:f.childAuthFile}));
  });

test('successful parent audit saves, closes the writer, uses a distinct cold session and hashes after both close calls',async t=>{
  const f=fixture(t),run=lifecycle(f),result=await run.run();assert.equal(result.ok,true,result.message);
  assert.deepEqual(run.calls,['open-1','read-1','save','close-1','open-2','read-2','close-2']);
  assert.equal(result.coldProof.postCloseNativeBound,true);assert.equal(result.pcbVerified,false);assert.equal(result.manufacturingAllowed,false);
  assert.equal(result.writerSessionClose.sessionId,f.parentId+'-writer');assert.equal(result.coldSessionClose.sessionId,f.parentId+'-cold');
});

test('cold-audit carry evidence uses the same JSON serialization boundary as its persisted file',async t=>{
  const f=fixture(t),b=await branch(f),memoryResult={...b.childAudit,nested:{kept:true,optional:undefined}};
  json(b.childAuditFile,memoryResult);
  const persisted=JSON.parse(fs.readFileSync(b.childAuditFile,'utf8'));
  assert.notEqual(stableStringify(memoryResult),stableStringify(persisted),'fixture must reproduce undefined-key drift');
  assert.throws(()=>carryDiagnosticRepairLayout({...b.args,audit:memoryResult}),/does not reproduce the sealed parent/);
  assert.doesNotThrow(()=>carryDiagnosticRepairLayout({...b.args,audit:persisted}));
});

for(const [label,options,code,closes] of [
  ['save refused',{failSave:true},'RECOVERY_REQUIRED',1],['save threw',{throwSave:true},'RECOVERY_REQUIRED',1],
  ['writer close failed',{failCloseAt:1},'RECOVERY_REQUIRED',1],['cold close failed',{failCloseAt:2},'RECOVERY_REQUIRED',2],
  ['writer read threw',{throwReadAt:1},'READBACK_MISMATCH',1],['cold read threw',{throwReadAt:2},'READBACK_MISMATCH',2],
  ['reused cold session',{reuse:true},'READBACK_MISMATCH',2],['writer open threw after ownership',{openThrowsAt:1},'READBACK_MISMATCH',1],
  ['cold open threw after ownership',{openThrowsAt:2},'READBACK_MISMATCH',2]
])test('repair lifecycle rejects '+label+' and closes each owned session',async t=>{
  const f=fixture(t),run=lifecycle(f,options),result=await run.run();assert.equal(result.ok,false);assert.equal(result.code,code,JSON.stringify(result));
  assert.equal(run.calls.filter(c=>c.startsWith('close-')).length,closes);assert.equal(result.deliveryFiles,undefined);
});

for(const [label,mutate] of [
  ['incomplete cold read',b=>b.readIntegrity.complete=false],['changed component pose',b=>b.components[0].x++],
  ['changed copper',b=>b.lines[0].x2++],['changed stackup',b=>b.nativeStackup.layers[1].material='OTHER'],
  ['additional DRC leaf',b=>{b.drc[0].list.push(structuredClone(b.drc[0].list[0]));b.drc[0].count++;}]
])test('repair cold audit rejects '+label,async t=>{
  const f=fixture(t),run=lifecycle(f,{changeBoard:(b,n)=>{if(n===2)mutate(b);}}),result=await run.run();
  assert.equal(result.ok,false);assert.equal(run.calls.filter(c=>c.startsWith('close-')).length,2);assert.equal(result.deliveryFiles,undefined);
});

for(const [label,mutate] of [
  ['rule',d=>d[0].recs.find(r=>r.type==='RULE').body.clearance++],['pad shape',d=>d[1].recs.find(r=>r.type==='PAD').body.defaultPad.width++],
  ['saved stackup',d=>d[0].recs.find(r=>r.type==='LAYER_PHYS').body.thickness++],
  ['copper line',d=>d[0].recs.find(r=>r.type==='LINE').body.endX++]
])test('repair cold audit rejects changed native '+label,async t=>{
  const f=fixture(t),run=lifecycle(f,{changeFile:(file,n)=>{if(n===2){mutate(f.docs);fs.writeFileSync(file,nativeText(f.docs));}}}),result=await run.run();
  assert.equal(result.ok,false);assert.equal(result.deliveryFiles,undefined);assert.equal(run.calls.filter(c=>c.startsWith('close-')).length,2);
});

test('exact copy proof refuses parent drift, changed copy bytes and added child files',async t=>{
  const f=fixture(t),parentAudit=await lifecycle(f).run(),childDir=path.join(f.dir,'copy');copyAndIsolate(f.projectDir,childDir,f.childId);
  const childProject=path.join(childDir,f.childId+'.eprj3'),check=()=>verifyDiagnosticRepairCopy({parentProject:f.project,childProject,childTaskId:f.childId,parentAudit,constraints:f.constraints});
  assert.doesNotThrow(check);const copied=path.join(childDir,'pcb','PCB1.epcb2'),bytes=fs.readFileSync(copied);
  fs.appendFileSync(copied,' ');assert.throws(check);fs.writeFileSync(copied,bytes);
  const extra=path.join(childDir,'additional.txt');fs.writeFileSync(extra,'unexpected');assert.throws(check);fs.unlinkSync(extra);
  fs.appendFileSync(f.file,' ');assert.throws(check,/Parent files changed/);
});

for(const [kind,mutate] of [
  ['modified',dir=>fs.appendFileSync(path.join(dir,'source.esch2'),' changed')],
  ['added',dir=>fs.writeFileSync(path.join(dir,'late.txt'),'unexpected')],
  ['removed',dir=>fs.unlinkSync(path.join(dir,'source.esch2'))],
])test('diagnostic carry rejects child project file '+kind+' after cold close',async t=>{
  const f=fixture(t);fs.writeFileSync(path.join(f.projectDir,'source.esch2'),'schematic bytes');
  const b=await branch(f);mutate(b.childDir);assert.throws(b.carry,/project files changed/);
});

for(const phase of ['cold-read','cold-close'])for(const kind of ['changed','added','removed'])
  test('full native manifest rejects '+kind+' schematic bytes at '+phase,async t=>{
    const f=fixture(t),schematic=path.join(f.projectDir,'source.esch2');fs.writeFileSync(schematic,'unchanged source schematic');
    const mutate=()=>{if(kind==='changed')fs.appendFileSync(schematic,' drift');else if(kind==='added')fs.writeFileSync(path.join(f.projectDir,'added.esch2'),'new');else fs.unlinkSync(schematic);};
    const options=phase==='cold-read'?{changeBoard:(_b,n)=>{if(n===2)mutate();}}:{onClose:n=>{if(n===2)mutate();}};
    const run=lifecycle(f,options),result=await run.run();assert.equal(result.ok,false);assert.equal(result.code,'READBACK_MISMATCH');
    assert.equal(result.deliveryFiles,undefined);assert.equal(run.calls.filter(c=>c.startsWith('close-')).length,2);
  });

for(const [label,mutate] of [
  ['child constraints',b=>b.args.constraints.pcb.layers=2],['parent constraints',b=>b.args.priorConstraints.pcb.layers=2],
  ['child task identity',b=>b.state.bindings.diagnosticThicknessRouting.taskId='other'],['branch origin',b=>b.state.branchedFrom.taskId='other'],
  ['original layout copper',b=>b.args.sourceReviewBoard.lines.push({id:'fabricated'})],['child cold proof',b=>b.args.audit.coldProof.postCloseNativeBound=false],
  ['missing child audit',b=>fs.unlinkSync(b.childAuditFile)],['changed branch bytes',b=>fs.appendFileSync(b.sealed.marker.path,' ')],
  ['changed sealed original bytes',b=>fs.appendFileSync(JSON.parse(fs.readFileSync(b.sealed.marker.path,'utf8')).parentNativeSnapshot.path,' ')],
  ['changed child authorization',b=>fs.appendFileSync(b.plan.authorization.path,' ')]
])test('diagnostic carry rejects '+label,async t=>{const f=fixture(t),b=await branch(f);mutate(b);assert.throws(b.carry);});

test('strict carry cannot receive diagnostic evidence and a diagnostic branch cannot omit it',async t=>{
  const f=fixture(t),b=await branch(f),args=[b.state,b.copy.board,b.args.currentRaw,f.sourceRaw,f.pureBoard,f.constraints,b.sealed.constraints];
  assert.throws(()=>carryReviewedLayout(...args),/current closed cold/);
  const strict=structuredClone(b.state);delete strict.diagnosticRepairBranch;args[0]=strict;
  assert.throws(()=>carryReviewedLayout(...args,{diagnosticContinuation:{audit:b.childAudit,auditFile:b.childAuditFile}}),/strict branch/);
});
