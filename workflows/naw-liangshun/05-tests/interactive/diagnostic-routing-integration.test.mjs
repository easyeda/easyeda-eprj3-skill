import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sha256} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import {nativePcbGeometry} from '../../02-pcb-generator/assets/runtime/scripts/pcb-native-geometry.mjs';
import {buildDiagnosticRoutingException} from '../../02-pcb-generator/assets/runtime/interactive/diagnostic-routing.mjs';
import {diagnosticReviewAcceptance,layoutReviewAcceptance} from '../../02-pcb-generator/assets/runtime/interactive/review.mjs';
import {initialWorkflow,layoutFingerprint,approveReviewedLayout,routingPermission,assertStageAllows,assertAuthoringAllows} from '../../02-pcb-generator/assets/runtime/interactive/stages.mjs';
import {manufacturingPreflight,manufacturingStatus} from '../../02-pcb-generator/assets/runtime/interactive/manufacturing.mjs';

const userSource='Defer the identified connector mechanical errors and continue diagnostic routing.';
const authorization={approved:true,approvedBy:'user',source:userSource,at:'2026-11-05T08:00:00.000Z'};
const record=(type,id,body)=>({type,id,body});
const row=({type,id,body})=>JSON.stringify({type,id})+'||'+JSON.stringify(body)+'|';
function writeNative(file,docs){
  fs.writeFileSync(file,docs.map(doc=>[row(record('DOCHEAD','dochead',doc.meta)),...doc.recs.map(row)].join('\n')).join('\n\n')+'\n');
}
function fixture(t,{withMap=false,footprintOnly=false}={}){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-diagnostic-integration-'));
  t.after(()=>{const target=path.resolve(dir),root=path.resolve(os.tmpdir())+path.sep;
    assert.ok(target.startsWith(root));fs.rmSync(target,{recursive:true,force:true});});
  const project=path.join(dir,'candidate.eprj3'),nativeFile=path.join(dir,'pcb','PCB1.epcb2');
  fs.mkdirSync(path.dirname(nativeFile));fs.writeFileSync(project,'synthetic isolated project');
  const componentId='connector',ref='J_TEST',fp='footprint';
  const pads=Array.from({length:12},(_,i)=>record('PAD','p'+(i+1),{layerId:1,num:String(i+1),centerX:i*10,centerY:0,
    padAngle:0,padOffsetX:0,padOffsetY:0,relativeAngle:0,plated:true,hole:null,
    defaultPad:{padType:'RECT',width:5,height:8},netName:'SIGNAL_'+i}));
  const docs=[{meta:{docType:'PCB',uuid:'pcb-current'},recs:[
    record('COMPONENT',componentId,{x:50,y:50,angle:0,layerId:1,attrs:{Designator:ref,Footprint:fp,Value:'connector'}}),
    record('LAYER','top',{layerId:1,layerType:'TOP',use:true}),record('LAYER','bottom',{layerId:2,layerType:'BOTTOM',use:true}),
    record('RULE','clearance',{clearance:4}),record('STACKUP','stackup',{totalThickness:40}),
    record('POLY','edge',{layerId:11,path:[0,0,'L',0,200,200,200,200,0,0,0]})]},
  {meta:{docType:'FOOTPRINT',uuid:fp},recs:[...pads,
    record('POLY','cutout',{layerId:11,path:[0,-5,'L',0,5,120,5,120,-5,0,-5]})]}];
  writeNative(nativeFile,docs);const raw=nativePcbGeometry(nativeFile);
  const board={project:{pcbUuid:'pcb-current'},readIntegrity:{complete:true},copperLayers:2,
    outline:{bbox:{x0:0,y0:0,x1:200,y1:200}},lines:[],vias:[],pours:[],solidFills:[],
    components:[{componentId,ref,x:50,y:50,rotationDeg:0,layerId:1,pads:raw.pads.map(p=>({
      padNumber:p.num,net:p.net,x:p.x,y:p.y,w:p.hw*2,h:p.hh*2,hw:p.hw,hh:p.hh,layerId:1,through:false,
      nativeMechanical:{fields:{primitiveId:p.id}}}))}]};
  const scope={ref,componentId,ruleName:'test-rule',outlineIds:['edge',componentId+'cutout'],
    padIds:pads.map(p=>componentId+p.id),expectedLeafCount:24};
  board.drc=['Clearance Error','Clearance Error in the same footprint'].map((name,g)=>({name,count:12,list:pads.map((pad,i)=>{
    const outline=scope.outlineIds[g],physical=scope.padIds[i];
    return {errorType:name,errorObjType:'Board Outline to SMD Pad',ruleName:scope.ruleName,ruleTypeName:'Safe Spacing',
      objs:[outline,physical],obj1:{typeName:'Board Outline'},obj2:{typeName:'SMD Pad',suffix:': '+ref+'_'+pad.body.num},
      explanation:{param:{minDistance:'1mil',shouldBe:'>= 4mil'},errData:{obj1:outline,obj2:physical,obj1Type:'Board Outline',obj2Type:'SMD Pad',name:scope.ruleName,
        errorType:'Safe Spacing',isInSameComponent:g===1,layerIds:[1],minDistance:1,clearance:4}}};
  })}));
  if(footprintOnly){
    board.drc.shift();scope.outlineIds.shift();scope.expectedLeafCount=12;
    scope.expectedCounts={'Clearance Error':0,'Clearance Error in the same footprint':12};
  }
  const exception=buildDiagnosticRoutingException({board,raw,scope,authorization});
  const exceptionPath=path.join(dir,'exception.json');fs.writeFileSync(exceptionPath,JSON.stringify(exception));
  const config={exceptionPath,exceptionSha256:sha256(fs.readFileSync(exceptionPath))};
  if(withMap){config.documentUuidMapPath=path.join(dir,'uuid-map.json');fs.writeFileSync(config.documentUuidMapPath,'[]');
    config.documentUuidMapSha256=sha256(fs.readFileSync(config.documentUuidMapPath));}
  const constraints={pcb:{diagnosticRouting:config}};
  const diagnostic=diagnosticReviewAcceptance({board,raw,constraints,nativeFile});
  assert.equal(diagnostic.diagnosticAcceptance.ok,true,diagnostic.diagnosticAcceptance.reason);
  const archive=path.join(dir,'saved-layout.txt');fs.writeFileSync(archive,'immutable saved native review');
  const state={authoringMode:'ai-single-object',bindings:{projectPath:project,sourceHash:'source',netlistSha256:'netlist',constraintsSha256:'constraints'},workflow:initialWorkflow()};
  const review={reviewId:'diagnostic-review',revision:0,bindings:state.bindings,layoutFingerprint:layoutFingerprint(board),
    files:[{path:archive,sha256:sha256(fs.readFileSync(archive))}],layout:{status:'PASS'},project:{status:'PASS'},
    nativeDrcGate:exception.nativeDrcGate,...diagnostic};
  state.workflow.currentReview=review;
  const decision={approved:true,reviewId:review.reviewId,source:userSource,approvedBy:'user',
    scope:['diagnostic-routing'],diagnosticExceptionHash:exception.exceptionHash};
  return {dir,board,raw,docs,nativeFile,exception,exceptionPath,config,constraints,state,review,decision,archive,
    approve:()=>approveReviewedLayout(state,review,board,decision),
    reviewNow:(currentBoard=board)=>diagnosticReviewAcceptance({board:currentBoard,raw:nativePcbGeometry(nativeFile),constraints,nativeFile})};
}

test('exact diagnostic review retains strict native failure and cannot bypass layout/project failures',t=>{
  const f=fixture(t),acceptance=f.review.diagnosticAcceptance;
  assert.equal(f.review.nativeDrcGate.ok,false);assert.equal(f.review.nativeDrcGate.status,'FAIL');
  assert.equal(acceptance.status,'EXCEPTION_ACCEPTED_NOT_VERIFIED');assert.equal(acceptance.manufacturingAllowed,false);
  const checks={layout:f.review.layout,project:f.review.project,nativeDrcGate:f.review.nativeDrcGate,diagnosticAcceptance:acceptance};
  assert.equal(layoutReviewAcceptance(checks),true);
  for(const key of ['layout','project'])for(const status of ['FAIL','NOT_RUN','NOT_VERIFIED'])
    assert.equal(layoutReviewAcceptance({...checks,[key]:{status}}),false,key+' '+status);
  assert.equal(layoutReviewAcceptance({...checks,nativeDrcGate:{ok:false,status:'NOT_VERIFIED'}}),false);
});

test('ordinary clean reviews retain their behavior while configured invalid exceptions never pass',t=>{
  const f=fixture(t),checks={layout:{status:'PASS'},project:{status:'PASS'},nativeDrcGate:{ok:true,status:'PASS'}};
  assert.equal(layoutReviewAcceptance(checks),true);
  assert.deepEqual(diagnosticReviewAcceptance({board:f.board,raw:f.raw,constraints:{pcb:{}},nativeFile:f.nativeFile}),{});
  assert.equal(layoutReviewAcceptance({...checks,diagnosticAcceptance:{ok:false,status:'NOT_VERIFIED'}}),false);
  assert.equal(layoutReviewAcceptance({...checks,diagnosticAcceptance:f.review.diagnosticAcceptance}),false);
  const normal=structuredClone(f.state);for(const key of ['diagnosticException','diagnosticAcceptance','diagnosticBinding'])delete normal.workflow.currentReview[key];
  normal.workflow.currentReview.nativeDrcGate={ok:true,status:'PASS'};
  const next=approveReviewedLayout(normal,normal.workflow.currentReview,f.board,{approved:true,reviewId:f.review.reviewId,source:'Ordinary routing approval'});
  assert.equal(routingPermission(next,f.board).allowed,true);
});

test('valid diagnostic approval uses the normal reviewed stage and remains single object only',t=>{
  const f=fixture(t);assert.equal(routingPermission(f.state,f.board).allowed,false);
  const next=f.approve(),permission=routingPermission(next,f.board);
  assert.equal(next.workflow.stage,'ROUTING');assert.equal(permission.allowed,true);
  assert.equal(permission.diagnostic.nativeDrcStatus,'FAIL');assert.equal(permission.diagnostic.manufacturingAllowed,false);
  assert.equal(next.workflow.routingApproval.diagnosticExceptionHash,f.exception.exceptionHash);
  for(const action of ['create_segment','connect_path','create_via','apply_pours','finish_copper'])
    assert.doesNotThrow(()=>{assertAuthoringAllows(next,{action});assertStageAllows(next,{action},f.board);});
  for(const action of ['plan_layout','apply_layout','plan_route','apply_route'])
    assert.throws(()=>assertAuthoringAllows(next,{action}),error=>error.code==='CONSTRAINT_VIOLATION');
});

test('twelve same-footprint leaves use current reviewed approval and preserve strict layout/project gates',t=>{
  const f=fixture(t,{footprintOnly:true}),acceptance=f.review.diagnosticAcceptance,next=f.approve();
  assert.equal(acceptance.acceptedDiagnosticLeaves,12);assert.equal(acceptance.nativeDrcGate.status,'FAIL');
  assert.equal(routingPermission(next,f.board).allowed,true);
  assert.equal(routingPermission(next,f.board).diagnostic.manufacturingAllowed,false);
  for(const key of ['layout','project']){
    const rejected={layout:f.review.layout,project:f.review.project,nativeDrcGate:f.review.nativeDrcGate,
      diagnosticAcceptance:acceptance,[key]:{status:'FAIL'}};
    assert.equal(layoutReviewAcceptance(rejected),false);
  }
  f.decision.diagnosticExceptionHash='0'.repeat(64);
  assert.throws(f.approve,error=>error.code==='CONSTRAINT_VIOLATION');
});

test('twelve-leaf routing rejects changed native design, artifact bytes and fresh DRC leaves',t=>{
  const f=fixture(t,{footprintOnly:true}),next=f.approve();
  for(const modify of [board=>board.drc[0].list.pop(),
    board=>board.drc[0].list.push(structuredClone(board.drc[0].list[0])),
    board=>board.drc[0].list[1]=structuredClone(board.drc[0].list[0]),
    board=>board.drc[0].list[0].explanation.errData.minDistance=2,
    board=>board.drc.push({name:'Short Circuit',list:[{errorType:'Short Circuit'}]})]){
    const board=structuredClone(f.board);modify(board);assert.equal(routingPermission(next,board).allowed,false);
  }
  fs.appendFileSync(f.exceptionPath,' ');assert.equal(routingPermission(next,f.board).allowed,false);
  fs.writeFileSync(f.exceptionPath,JSON.stringify(f.exception));assert.equal(routingPermission(next,f.board).allowed,true);
  f.docs[0].recs.find(r=>r.type==='STACKUP').body.totalThickness++;
  writeNative(f.nativeFile,f.docs);assert.equal(routingPermission(next,f.board).allowed,false);
});

for(const [label,change] of [
  ['missing exception hash',d=>delete d.diagnosticExceptionHash],
  ['wrong exception hash',d=>d.diagnosticExceptionHash='0'.repeat(64)],
  ['missing diagnostic scope',d=>delete d.scope],
  ['other diagnostic scope',d=>d.scope=['routing']],
  ['different source instruction',d=>d.source+=' changed'],
  ['agent approval',d=>d.approvedBy='agent-under-user-delegation'],
])test('diagnostic approval rejects '+label,t=>{
  const f=fixture(t);change(f.decision);
  assert.throws(f.approve,error=>error.code==='CONSTRAINT_VIOLATION');
});

test('diagnostic approval accepts explicit string scope and implied user but never non-single mode',t=>{
  const f=fixture(t);f.decision.scope='diagnostic-routing';delete f.decision.approvedBy;
  assert.equal(f.approve().workflow.routingApproval.approvedBy,'user');
  f.state.authoringMode='algorithm';assert.throws(f.approve,error=>error.code==='CONSTRAINT_VIOLATION');
});

test('negative decision remains unapproved and ordinary review cannot accept an exception hash',t=>{
  const f=fixture(t);f.decision.approved=false;assert.equal(f.approve().workflow.routingApproval,null);
  f.decision.approved=true;
  for(const key of ['diagnosticException','diagnosticAcceptance','diagnosticBinding'])delete f.review[key];
  assert.throws(f.approve,error=>error.code==='CONSTRAINT_VIOLATION');
});

test('missing current DRC rejects a fresh review but current bound routing uses no stale DRC',t=>{
  const f=fixture(t),next=f.approve(),board=structuredClone(f.board);delete board.drc;
  const evaluation=f.reviewNow(board).diagnosticAcceptance;
  assert.equal(evaluation.ok,false);assert.equal(evaluation.nativeDrcGate.status,'NOT_VERIFIED');
  assert.equal(routingPermission(next,board).allowed,true);
  const clean=structuredClone(board);clean.drc=[];assert.equal(f.reviewNow(clean).diagnosticAcceptance.ok,false);
});

test('a supplied current DRC failure is evaluated before allowing another copper action',t=>{
  const f=fixture(t),next=f.approve();
  for(const change of [board=>board.drc.push({name:'Short Circuit',list:[{errorType:'Short Circuit'}]}),
    board=>{board.drcError='native timeout';},board=>{board.drcUnavailable='native incomplete';},
    board=>{board.drc=[];},board=>{board.drc[0].list[0].explanation.errData.minDistance=2;}]){
    const board=structuredClone(f.board);change(board);
    assert.equal(routingPermission(next,board).allowed,false);
    assert.throws(()=>assertStageAllows(next,{action:'create_segment'},board),error=>error.code==='CONSTRAINT_VIOLATION');
  }
});

for(const [label,change] of [
  ['additional clearance',board=>board.drc[0].list.push(structuredClone(board.drc[0].list[0]))],
  ['omitted leaf',board=>board.drc[0].list.pop()],
  ['changed measured distance',board=>board.drc[0].list[0].explanation.errData.minDistance=2],
  ['new short circuit',board=>board.drc.push({name:'Short Circuit',list:[{errorType:'Short Circuit'}]})],
])test('fresh diagnostic review rejects '+label,t=>{
  const f=fixture(t),board=structuredClone(f.board);change(board);assert.equal(f.reviewNow(board).diagnosticAcceptance.ok,false);
});

for(const [label,change] of [
  ['component source pose',docs=>docs[0].recs.find(r=>r.type==='COMPONENT').body.x++],
  ['source footprint pad',docs=>docs[1].recs.find(r=>r.type==='PAD').body.defaultPad.width++],
  ['protected rule',docs=>docs[0].recs.find(r=>r.type==='RULE').body.clearance++],
  ['board outline',docs=>docs[0].recs.find(r=>r.id==='edge').body.path[0]++],
  ['footprint cutout',docs=>docs[1].recs.find(r=>r.id==='cutout').body.path[0]++],
  ['stackup',docs=>docs[0].recs.find(r=>r.type==='STACKUP').body.totalThickness++],
])test('every copper permission rejects changed '+label,t=>{
  const f=fixture(t),next=f.approve();change(f.docs);writeNative(f.nativeFile,f.docs);
  assert.equal(routingPermission(next,f.board).allowed,false);
  assert.throws(()=>assertStageAllows(next,{action:'create_segment'},f.board),error=>error.code==='CONSTRAINT_VIOLATION');
});

test('added valid copper leaves protected binding current but modified mechanical lines do not',t=>{
  const f=fixture(t),next=f.approve(),board=structuredClone(f.board);
  const copper=record('LINE','route',{layerId:1,netName:'SIGNAL_0',startX:50,startY:50,endX:55,endY:50,width:4});
  f.docs[0].recs.push(copper);writeNative(f.nativeFile,f.docs);board.lines.push({id:'route'});
  assert.equal(routingPermission(next,board).allowed,true);
  copper.body.layerId=11;writeNative(f.nativeFile,f.docs);assert.equal(routingPermission(next,board).allowed,false);
});

test('exception bytes, explicit map bytes and saved review artifacts are independently hash bound',t=>{
  const f=fixture(t,{withMap:true}),next=f.approve();
  for(const file of [f.exceptionPath,f.config.documentUuidMapPath,f.archive]){
    const before=fs.readFileSync(file);fs.appendFileSync(file,' ');
    assert.equal(routingPermission(next,f.board).allowed,false,path.basename(file));fs.writeFileSync(file,before);
    assert.equal(routingPermission(next,f.board).allowed,true,path.basename(file)+' restored');
  }
  const edited=JSON.parse(fs.readFileSync(f.exceptionPath,'utf8'));edited.authorization.source+=' different';
  fs.writeFileSync(f.exceptionPath,JSON.stringify(edited));f.review.diagnosticBinding.exceptionSha256=sha256(fs.readFileSync(f.exceptionPath));
  assert.equal(routingPermission(next,f.board).allowed,false,'updated file hash cannot replace the reviewed exception');
});

test('diagnostic state mutations cannot enable legacy bypass, change author mode or hide native failure',t=>{
  const f=fixture(t);
  for(const change of [s=>s.authoringMode='algorithm',s=>s.workflow.reviewRequired=false,
    s=>s.workflow.currentReview.nativeDrcGate={ok:true,status:'PASS'},s=>s.workflow.currentReview.diagnosticAcceptance.ok=false,
    s=>s.workflow.currentReview.diagnosticAcceptance.routingAllowed=false,s=>s.workflow.routingApproval.diagnosticExceptionHash='bad',
    s=>s.workflow.currentReview.diagnosticBinding.nativeFile=path.join(f.dir,'outside.epcb2')]){
    const next=structuredClone(f.approve());change(next);assert.equal(routingPermission(next,f.board).allowed,false);
  }
});

test('invalid configuration references and unknown options fail the diagnostic review explicitly',t=>{
  const f=fixture(t);
  for(const change of [c=>c.exceptionPath='relative.json',c=>c.exceptionSha256='wrong',c=>c.unknown=true,
    c=>c.documentUuidMapSha256='0'.repeat(64),c=>c.documentUuidMapPath=path.join(f.dir,'missing.json')]){
    const constraints=structuredClone(f.constraints);change(constraints.pcb.diagnosticRouting);
    const result=diagnosticReviewAcceptance({board:f.board,raw:f.raw,constraints,nativeFile:f.nativeFile});
    assert.equal(result.diagnosticAcceptance.ok,false);assert.equal(result.diagnosticAcceptance.status,'NOT_VERIFIED');
  }
});

function productionPrereqs(){
  const close={ok:true,closed:true,sessionId:'cold',raw:{status:'closed',sessionId:'cold'}};
  return {state:{revision:3,geometryHash:'geometry',status:'PARTIAL_SAVED',bindings:{projectPath:'project'},
    workflow:{stage:'ROUTING',routingApproval:{approved:true}}},
  final:{ok:true,finalStatus:'PARTIAL_VERIFIED',revision:3,geometryHash:'geometry',projectPath:'project',coldSessionClose:close,
    coldOpenConsistent:true,countsConsistent:true,readIntegrity:{complete:true},fingerprintPrecisionMil:.0001,
    beforePhysicalHash:'physical',afterPhysicalHash:'physical',drc:{checked:true,total:0,byType:{}},
    unfinished:{totals:{unconnected:0},unconnectedNets:[]},notVerified:[],
    checks:Object.fromEntries(['INDEPENDENT_NETLIST','NET_TOPOLOGY_READBACK','COMPONENT_IDENTITY','PROJECT_CONSTRAINTS','ROUTING_GEOMETRY'].map(name=>[name,{status:'PASS',ok:true}]))},
  session:{sessionId:'cold',closedOk:true,closedAt:'2026-11-05'},inputsCurrent:true,filesCurrent:true,operations:[]};
}

test('active diagnostic routing forbids manufacturing even with otherwise complete zero-DRC evidence',t=>{
  const f=fixture(t);assert.equal(manufacturingPreflight(productionPrereqs()).ok,true);
  for(const key of ['diagnosticException','diagnosticAcceptance','diagnosticBinding']){
    const prerequisites=productionPrereqs();prerequisites.state.workflow.currentReview={[key]:f.review[key]};
    const gate=manufacturingPreflight(prerequisites);assert.equal(gate.ok,false);
    assert.equal(gate.checks.find(check=>check.rule==='DIAGNOSTIC_ROUTING_EXCLUDED').status,'NOT_VERIFIED');
    const status=manufacturingStatus('unused-no-eda',prerequisites.state,{inputsCurrent:true});
    assert.equal(status.status,'NOT_VERIFIED');assert.equal(status.productionReady,false);
  }
  const approval=productionPrereqs();approval.state.workflow.routingApproval.diagnosticExceptionHash=f.exception.exceptionHash;
  assert.equal(manufacturingPreflight(approval).ok,false);
  const configured=productionPrereqs();configured.constraints=f.constraints;assert.equal(manufacturingPreflight(configured).ok,false);
});

test('twelve-leaf diagnostic approval remains excluded from manufacturing even after zero DRC',t=>{
  const f=fixture(t,{footprintOnly:true}),prerequisites=productionPrereqs();
  prerequisites.state=f.approve();prerequisites.constraints=f.constraints;
  const gate=manufacturingPreflight(prerequisites);
  assert.equal(gate.ok,false);
  assert.equal(gate.checks.find(check=>check.rule==='DIAGNOSTIC_ROUTING_EXCLUDED').status,'NOT_VERIFIED');
  const status=manufacturingStatus('unused-no-eda',prerequisites.state,{inputsCurrent:true});
  assert.equal(status.status,'NOT_VERIFIED');assert.equal(status.productionReady,false);
});
