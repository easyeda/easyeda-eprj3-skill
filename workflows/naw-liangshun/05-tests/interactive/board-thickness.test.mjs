import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {boardThicknessDeclaration,verifyBoardThickness,verifyBoardThicknessReceipt} from '../../02-pcb-generator/assets/runtime/workflow/lib/board-thickness.mjs';
import {projectPlan} from '../../02-pcb-generator/assets/runtime/workflow/lib/project-plan.mjs';
import {verifyProjectConstraints} from '../../02-pcb-generator/assets/runtime/workflow/lib/project-constraints.mjs';
import {buildInitialization,verifyInitialization} from '../../02-pcb-generator/assets/runtime/interactive/initialization.mjs';
import {verifyPreparedInitialization} from '../../02-pcb-generator/assets/runtime/interactive/layout.mjs';
import {coldInitializationBaseline,verifyInitializationStackup} from '../../02-pcb-generator/assets/runtime/interactive/initialization-cold.mjs';
import {projectBranchConstraints,carryReviewedLayout} from '../../02-pcb-generator/assets/runtime/interactive/continuation.mjs';
import {manufacturingPreflight} from '../../02-pcb-generator/assets/runtime/interactive/manufacturing.mjs';
import {initialWorkflow,layoutFingerprint,approveReviewedLayout,routingPermission,assertStageAllows} from '../../02-pcb-generator/assets/runtime/interactive/stages.mjs';
import {sha256} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';

const declaration=()=>({unit:'mm',totalThickness:.8,basis:'all-physical-layers',source:'Explicit user target for this project; manufacturing process remains unconfirmed'});
const pcb=()=>({boardThickness:declaration()});
const fixtureCircuit=()=>({components:[],nets:[],pcb:{layers:4,gndByPour:false,connectors:[],...pcb()}});
const closed=sessionId=>({ok:true,closed:true,sessionId,raw:{status:'closed',sessionId}});

function measured(count=4,unit='mil'){
  const rows=[[3,'TOP_SILK','other',0],[7,'TOP_PASTE_MASK','other',0],[5,'TOP_SOLDER_MASK','other',.394],
    [1,'TOP','copper',1.378],[361,'SUBSTRATE','dielectric',1],
    ...(count===4?[[15,'SIGNAL','copper',1.378],[362,'SUBSTRATE','dielectric',.465],
      [16,'SIGNAL','copper',1.378],[363,'SUBSTRATE','dielectric',.465]]:[]),
    [2,'BOTTOM','copper',1.378],[6,'BOT_SOLDER_MASK','other',.394],[8,'BOT_PASTE_MASK','other',0],[4,'BOT_SILK','other',0]];
  const layers=rows.map(([layerId,layerType,kind,thickness],index)=>({layerId,layerType,kind,thickness,zIndex:index}));
  layers.find(layer=>layer.layerId===361).thickness=.8/.0254-layers.filter(layer=>layer.layerId!==361).reduce((sum,layer)=>sum+layer.thickness,0);
  if(count===4){layers.find(layer=>layer.layerId===361).zIndex=1001;layers.find(layer=>layer.layerId===15).zIndex=1001;}
  if(unit==='mm')for(const layer of layers)layer.thickness*=.0254;
  const board={copperLayers:count,components:[],readIntegrity:{complete:true},nativeStackup:{source:'PCB_Layer.getStackup',unit,layers,
    totalThickness:layers.reduce((sum,layer)=>sum+layer.thickness,0)}};
  return board;
}

function sourceData(board=measured()){
  const factor=board.nativeStackup.unit==='mm'?1/.0254:1;
  const layers=board.nativeStackup.layers;
  return {pads:[],lines:[],vias:[],copperLayers:layers.filter(layer=>layer.kind==='copper').map(layer=>layer.layerId),
    nativeStackup:structuredClone(board.nativeStackup),docs:[{docType:'PCB',recs:layers.flatMap(layer=>[
      {type:'LAYER',body:{layerId:layer.layerId,layerType:layer.layerType}},
      {type:'LAYER_PHYS',id:JSON.stringify(['LAYER_PHYS',layer.layerId]),body:{thickness:Math.round(layer.thickness*factor*1000)/1000}},
    ])}]};
}

function changeThickness(board,deltaMil){
  board.nativeStackup.layers.find(layer=>layer.kind==='dielectric').thickness+=deltaMil*(board.nativeStackup.unit==='mm'?.0254:1);
  board.nativeStackup.totalThickness=board.nativeStackup.layers.reduce((sum,layer)=>sum+layer.thickness,0);
}

test('an optional thickness target stays absent, and explicit mm or mil converts without manufacturing assumptions',()=>{
  assert.equal(boardThicknessDeclaration({}),null);
  assert.deepEqual(verifyBoardThickness({},{}),{ok:true,configured:false,checks:[]});
  const target=boardThicknessDeclaration(pcb());assert.ok(Math.abs(target.totalThicknessMil-.8/.0254)<1e-12);
  const mil={boardThickness:{...declaration(),unit:'mil',totalThickness:.8/.0254}};
  assert.ok(Math.abs(boardThicknessDeclaration(mil).totalThicknessMil-target.totalThicknessMil)<1e-12);
  for(const count of [2,4])for(const unit of ['mm','mil']){
    const proof=verifyBoardThickness(pcb(),measured(count,unit));
    assert.equal(proof.ok,true,JSON.stringify(proof));assert.equal(proof.checks[0].manufacturing,'NOT_VERIFIED');
    assert.equal(verifyBoardThickness(mil,sourceData(measured(count,unit))).ok,true);
  }
});

test('thickness declarations reject unknown units, missing provenance, invalid totals and undeclared tolerance fields',()=>{
  const invalid=[undefined,null,false,[],{},.8,...['totalThickness','source','basis','unit'].map(key=>{
    const value=declaration();delete value[key];return value;
  }),{...declaration(),source:' '},{...declaration(),basis:'substrate-only'},{...declaration(),unit:'MM'},
  {...declaration(),unit:'inch'},{...declaration(),toleranceMil:1},
  ...[null,undefined,'0.8',true,0,-1,NaN,Infinity,Number.MAX_VALUE].map(totalThickness=>({...declaration(),totalThickness}))];
  for(const value of invalid){
    assert.throws(()=>boardThicknessDeclaration({boardThickness:value}),undefined,JSON.stringify(value));
    assert.equal(projectPlan({...fixtureCircuit(),pcb:{...fixtureCircuit().pcb,boardThickness:value}}).ok,false);
  }
});

test('project planning records the target as planned and keeps finished thickness pending',()=>{
  const plan=projectPlan(fixtureCircuit());assert.equal(plan.ok,true,JSON.stringify(plan.errors));
  assert.equal(plan.boardThickness.status,'PLANNED_NATIVE_READBACK_REQUIRED');
  assert.ok(Math.abs(plan.boardThickness.totalThicknessMil-.8/.0254)<1e-12);
  assert.ok(plan.pending.some(item=>item.rule==='FINISHED_BOARD_THICKNESS'&&item.status==='NOT_VERIFIED'));
});

test('a claimed target total never replaces measured layers, actual copper identities or native getter provenance',()=>{
  const mutations=[b=>delete b.nativeStackup,b=>b.nativeStackup.source='plan',b=>delete b.nativeStackup.source,
    b=>b.nativeStackup.unit='inch',b=>delete b.copperLayers,b=>b.copperLayers=2,b=>b.copperLayers=[1,2,15,15],
    b=>b.nativeStackup.layers.push({...b.nativeStackup.layers[0]}),
    b=>b.nativeStackup.layers.find(layer=>layer.kind==='copper').thickness=0,
    b=>b.nativeStackup.layers.find(layer=>layer.kind==='dielectric').thickness=0,
    b=>b.nativeStackup.layers[0].thickness=-.1,b=>b.nativeStackup.layers[0].thickness=NaN,
    b=>b.nativeStackup.layers[0].kind='unknown',b=>b.nativeStackup.layers[0].layerType='TOP',
    b=>b.nativeStackup.layers.splice(4,1),b=>b.nativeStackup.layers[5].layerId=17,
    b=>b.nativeStackup.totalThickness+=.01,b=>b.nativeStackup.totalThickness=Infinity,
    b=>{changeThickness(b,20);b.nativeStackup.totalThickness=.8/.0254;},
  ];
  for(const mutate of mutations){const board=measured();mutate(board);const proof=verifyBoardThickness(pcb(),board);assert.equal(proof.ok,false,mutate.toString());}
});

test('source quantization permits tiny serialized rounding but cannot become a configurable manufacturing tolerance',()=>{
  const board=measured();
  for(const layer of board.nativeStackup.layers)layer.thickness=Math.round(layer.thickness*1000)/1000;
  board.nativeStackup.totalThickness=board.nativeStackup.layers.reduce((sum,layer)=>sum+layer.thickness,0);
  assert.equal(verifyBoardThickness(pcb(),sourceData(board)).ok,true);
  changeThickness(board,.02);
  const proof=verifyBoardThickness(pcb(),sourceData(board));assert.equal(proof.ok,false);
  assert.equal(proof.checks[0].status,'FAIL');assert.match(proof.checks[0].reason,/quantization/);
});

test('saved/source physical layers are independently bound and a getter13/source9 mismatch remains unverified',()=>{
  const data=sourceData();assert.equal(verifyBoardThickness(pcb(),data).ok,true);
  for(const mutation of [d=>d.docs=[],d=>d.docs.push(structuredClone(d.docs[0])),
    d=>d.docs[0].recs.push(structuredClone(d.docs[0].recs.find(row=>row.type==='LAYER_PHYS'))),
    d=>d.docs[0].recs.find(row=>row.type==='LAYER_PHYS').id='malformed',
    d=>d.docs[0].recs.find(row=>row.type==='LAYER_PHYS').body.thickness+=.01,
    d=>d.docs[0].recs.find(row=>row.type==='LAYER').body.layerType='OTHER']){
    const copy=structuredClone(data);mutation(copy);assert.equal(verifyBoardThickness(pcb(),copy).ok,false,mutation.toString());
  }
  data.docs[0].recs=data.docs[0].recs.filter(row=>row.type!=='LAYER_PHYS'||![15,16,362,363].includes(JSON.parse(row.id)[1]));
  const proof=verifyBoardThickness(pcb(),data);assert.equal(proof.ok,false);
  assert.equal(proof.checks[0].status,'NOT_VERIFIED');
  assert.deepEqual(proof.checks[0].getterOnlyPhysicalLayerIds,[15,16,362,363]);
  assert.equal(proof.checks[0].physicalLayerIds.length,13);assert.equal(proof.checks[0].savedPhysicalLayerIds.length,9);
});

test('layout-only and routed project checks enforce the same nominal thickness gate, including missing getter in the older flow',()=>{
  for(const layoutOnly of [true,false]){
    const circuit=fixtureCircuit();circuit.pcb.layoutOnly=layoutOnly;
    assert.equal(verifyProjectConstraints(sourceData(),circuit).ok,true);
    const wrong=measured();changeThickness(wrong,35);
    const rejected=verifyProjectConstraints(sourceData(wrong),circuit);
    assert.equal(rejected.ok,false);assert.equal(rejected.checks.find(check=>check.rule==='BOARD_THICKNESS').status,'FAIL');
    const absent=sourceData();delete absent.nativeStackup;
    assert.equal(verifyProjectConstraints(absent,circuit).checks.find(check=>check.rule==='BOARD_THICKNESS').status,'NOT_VERIFIED');
    assert.equal(verifyProjectConstraints(undefined,circuit).checks.find(check=>check.rule==='BOARD_THICKNESS').status,'NOT_VERIFIED');
  }
});

test('initialization retains and validates the declaration before a cold baseline can be established',async()=>{
  const setup=buildInitialization({pcb:{layers:4,...pcb()}}),board=measured();
  assert.deepEqual(setup.boardThickness,declaration());assert.equal(verifyInitialization(board,setup).ok,true);
  assert.equal(verifyInitializationStackup(board,setup).ok,true);
  const calls=[],wrong=measured();changeThickness(wrong,35);wrong.components=[{ref:'PORT'}];
  assert.equal(verifyInitialization(wrong,setup).ok,false);
  const result=await coldInitializationBaseline({importResult:{saved:true,componentCount:1},writerSessionId:'writer',setup,
    closeWriter:async()=>{calls.push('close-writer');return closed('writer');},
    openCold:async()=>{calls.push('open-cold');return {ok:true,sessionId:'cold'};},
    readCold:async()=>{calls.push('read-cold');return {ok:true,board:wrong};},
    closeCold:async()=>{calls.push('close-cold');return closed('cold');}});
  assert.equal(result.ok,false);assert.equal(result.board,undefined);assert.equal(result.code,'READBACK_MISMATCH');
  assert.deepEqual(calls,['close-writer','open-cold','read-cold','close-cold']);
  assert.throws(()=>buildInitialization({pcb:{boardThickness:{...declaration(),toleranceMil:1}}}),/unsupported/);
});

test('prepared initialization binds saved physical layers even when the getter total meets its target',t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-thickness-prepare-'));
  t.after(()=>{const resolved=path.resolve(directory),root=path.resolve(os.tmpdir())+path.sep;assert.ok(resolved.startsWith(root));fs.rmSync(resolved,{recursive:true,force:true});});
  const outline=[0,0,'L',300,0,300,300,0,300,0,0];
  const row=(type,id,body)=>JSON.stringify({type,id})+'||'+JSON.stringify(body)+'|\n';
  for(const count of [2,4]){
    const board={...measured(count),outline:{path:outline},lines:[],vias:[],pours:[],solidFills:[]};
    const circuit={...fixtureCircuit(),pcb:{...pcb(),layers:count,outline}},setup=buildInitialization(circuit);
    const records=sourceData(board).docs[0].recs.map(record=>record.type==='LAYER'
      ?{...record,id:'layer-'+record.body.layerId,body:{...record.body,use:true}}:record);
    const file=path.join(directory,'prepare-'+count+'.epcb2');
    const write=rows=>fs.writeFileSync(file,row('DOCHEAD','pcb',{docType:'PCB',uuid:'synthetic-prepare'})
      +rows.map(record=>row(record.type,record.id,record.body)).join('')+row('POLY','outline',{layerId:11,path:outline}));
    const verify=()=>verifyPreparedInitialization(board,{file,circuit,setup});
    write(records);
    const accepted=verify();assert.equal(accepted.ok,true,JSON.stringify(accepted));
    assert.equal(accepted.nativeSha256,sha256(fs.readFileSync(file)));
    const proof=accepted.checks.find(check=>check.rule==='BOARD_THICKNESS');
    assert.deepEqual(proof.savedPhysicalLayerIds,proof.physicalLayerIds);
    if(count===4){
      write(records.filter(record=>record.type!=='LAYER_PHYS'||![15,16,362,363].includes(JSON.parse(record.id)[1])));
      const rejected=verify();assert.equal(rejected.ok,false);
      const failure=rejected.checks.find(check=>check.rule==='BOARD_THICKNESS');
      assert.equal(failure.status,'NOT_VERIFIED');
      assert.deepEqual(failure.getterOnlyPhysicalLayerIds,[15,16,362,363]);
      assert.equal(failure.savedPhysicalLayerIds.length,9);
      assert.equal(failure.physicalLayerIds.length,13);
    }
  }
});

test('a project parameter branch can add one explicit target and cannot replace its value, basis, units or provenance',()=>{
  const source={components:[{ref:'U1'}],nets:[{name:'GND',pins:['U1.1','U1.2']}],pcb:{layers:4}},base={pcb:structuredClone(source.pcb)};
  const before=JSON.stringify({source,base}),parameters=pcb(),first=projectBranchConstraints(base,parameters,source);
  assert.equal(JSON.stringify({source,base}),before);assert.deepEqual(first.constraints.pcb.boardThickness,declaration());
  assert.deepEqual(projectBranchConstraints(first.constraints,parameters,source).constraints,first.constraints);
  for(const change of [{totalThickness:1.6},{totalThickness:.79},{unit:'mil',totalThickness:.8/.0254},{source:'other source'},
    {basis:'substrate-only'},{toleranceMil:.1}])
    assert.throws(()=>projectBranchConstraints(first.constraints,{boardThickness:{...declaration(),...change}},source));
  assert.throws(()=>projectBranchConstraints(first.constraints,{boardThickness:undefined},source));
});

test('legacy manufacturing project PASS cannot stand in for a current proof of the exact nominal-thickness target',()=>{
  const input={state:{},final:{checks:{PROJECT_CONSTRAINTS:{status:'PASS'}}},constraints:{pcb:pcb()}};
  const nominal=()=>manufacturingPreflight(input).checks.find(check=>check.rule==='BOARD_THICKNESS');
  assert.equal(nominal().status,'NOT_VERIFIED');
  input.final.checks.PROJECT_CONSTRAINTS.project={checks:verifyBoardThickness(pcb(),sourceData()).checks};
  assert.equal(nominal().status,'PASS');
  input.constraints.pcb.boardThickness.source='a changed user requirement';assert.equal(nominal().status,'NOT_VERIFIED');
  input.constraints.pcb=pcb();input.final.checks.PROJECT_CONSTRAINTS.project.checks.push(structuredClone(input.final.checks.PROJECT_CONSTRAINTS.project.checks[0]));
  assert.equal(nominal().status,'NOT_VERIFIED');
});

function reviewed(t){
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-thickness-review-')),file=path.join(directory,'native.txt');
  t.after(()=>{const resolved=path.resolve(directory),root=path.resolve(os.tmpdir())+path.sep;assert.ok(resolved.startsWith(root));fs.rmSync(resolved,{recursive:true,force:true});});
  fs.writeFileSync(file,'bound synthetic native project');
  const board={...measured(),lines:[],vias:[],pours:[]},raw={...sourceData(board),ok:true};
  const state={bindings:{sourceHash:'source',constraintsSha256:'constraints',netlistSha256:'netlist'},workflow:initialWorkflow()};
  const review={reviewId:'nominal-review',bindings:state.bindings,layoutFingerprint:layoutFingerprint(board),coldOpenConsistent:true,
    coldProof:{bothNativeReadbacksBound:true},files:[{path:file,sha256:sha256(fs.readFileSync(file))}],
    project:{status:'PASS',project:{checks:verifyBoardThickness(pcb(),raw).checks}}};
  state.workflow.currentReview=review;
  return {state,review,board,raw,decision:{approved:true,reviewId:review.reviewId,source:'Explicit synthetic routing authorization'}};
}

test('saved review approval and every copper gate require exact thickness proof and the current native getter',t=>{
  const f=reviewed(t),constraints={pcb:pcb()};
  assert.equal(verifyBoardThicknessReceipt(pcb(),f.review.project.project.checks).ok,true);
  const approved=approveReviewedLayout(f.state,f.review,f.board,f.decision,constraints);
  assert.equal(routingPermission(approved,f.board,constraints).allowed,true);
  assert.equal(routingPermission(approved,{...f.board,lines:[{id:'new-copper'}]},constraints).allowed,true);
  for(const action of ['create_segment','connect_path','create_via','plan_ground','apply_pours','finish_copper','ripup_local',
    'replace_copper','plan_route','apply_route','restore_route_partial','repair_ground_access','finalize'])
    assert.doesNotThrow(()=>assertStageAllows(approved,{action},f.board,constraints));
  const wrong=structuredClone(f.board);changeThickness(wrong,35);
  const wrongReview={...f.review,layoutFingerprint:layoutFingerprint(wrong)};
  const alreadyApproved={...approved,workflow:{...approved.workflow,currentReview:wrongReview,
    routingApproval:{...approved.workflow.routingApproval,layoutFingerprint:wrongReview.layoutFingerprint}}};
  assert.throws(()=>approveReviewedLayout(f.state,wrongReview,wrong,f.decision,constraints),error=>error.code==='STALE_STATE');
  assert.equal(routingPermission(alreadyApproved,wrong,constraints).allowed,false);
  for(const action of ['create_segment','create_via','plan_ground','finish_copper','finalize'])
    assert.throws(()=>assertStageAllows(alreadyApproved,{action},wrong,constraints),error=>error.code==='CONSTRAINT_VIOLATION');
});

test('legacy project PASS, duplicate proofs, altered provenance and missing cold binding cannot renew routing authorization',t=>{
  const f=reviewed(t),constraints={pcb:pcb()};
  for(const mutate of [review=>delete review.project.project,
    review=>review.project.project.checks.push(structuredClone(review.project.project.checks[0])),
    review=>review.project.project.checks[0].declaration.source='changed target source',
    review=>delete review.coldOpenConsistent,review=>delete review.coldProof,
    review=>review.project.project.checks[0].savedPhysicalLayerIds.pop()]){
    const review=structuredClone(f.review);mutate(review);
    const state={...f.state,workflow:{...f.state.workflow,stage:'ROUTING',currentReview:review,
      routingApproval:{approved:true,reviewId:review.reviewId,layoutFingerprint:review.layoutFingerprint}}};
    assert.throws(()=>approveReviewedLayout(state,review,f.board,f.decision,constraints),error=>error.code==='STALE_STATE',mutate.toString());
    assert.equal(routingPermission(state,f.board,constraints).allowed,false,mutate.toString());
  }
  assert.equal(routingPermission({bindings:f.state.bindings},f.board,constraints).allowed,false);
  assert.doesNotThrow(()=>assertStageAllows(f.state,{action:'move_component'},f.board,constraints));
});

test('layout continuation cannot transplant an old thickness proof onto a changed getter or saved stackup',t=>{
  const f=reviewed(t),constraints={pcb:pcb()};
  f.state.branchedFrom={taskId:'parent'};
  f.state.workflow.continuationApproval={approved:true,reviewId:f.review.reviewId};
  assert.equal(carryReviewedLayout(f.state,f.board,f.raw,structuredClone(f.raw),f.board,constraints,constraints).continuedFrom.nativeGeometryEqual,true);
  const changed=structuredClone(f.board);changeThickness(changed,35);
  assert.throws(()=>carryReviewedLayout(f.state,changed,sourceData(changed),f.raw,f.board,constraints,constraints),/名义板厚/);
  const missing=structuredClone(f.raw);missing.docs[0].recs=missing.docs[0].recs.filter(row=>row.type!=='LAYER_PHYS'||![15,16,362,363].includes(JSON.parse(row.id)[1]));
  assert.throws(()=>carryReviewedLayout(f.state,f.board,missing,f.raw,f.board,constraints,constraints),/名义板厚/);
  f.review.project={status:'PASS'};
  assert.throws(()=>carryReviewedLayout(f.state,f.board,f.raw,f.raw,f.board,constraints,constraints),/名义板厚/);
});
