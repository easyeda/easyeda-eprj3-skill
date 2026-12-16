import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {nativePcbGeometry} from '../../02-pcb-generator/assets/runtime/scripts/pcb-native-geometry.mjs';
import {nativeCopperOutline} from '../../02-pcb-generator/assets/runtime/scripts/pcb-copper-boundary.mjs';
import {parseSimpleOutline} from '../../02-pcb-generator/assets/runtime/scripts/pcb-simple-outline.mjs';
import {predictPlacementGeometry,verifyLayout} from '../../02-pcb-generator/assets/runtime/workflow/lib/layout-only.mjs';
import {nativePlacementNodes,geometryBox} from '../../02-pcb-generator/assets/runtime/workflow/lib/placement-geometry.mjs';
import {nativeFootprintFor} from '../../02-pcb-generator/assets/runtime/workflow/lib/native-mechanical-geometry.mjs';
import {verifyProjectConstraints} from '../../02-pcb-generator/assets/runtime/workflow/lib/project-constraints.mjs';
import {buildRules,checkPlacement} from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';
import {placementCandidates} from '../../02-pcb-generator/assets/runtime/interactive/candidates.mjs';
import {bindNativeLayoutOutline,bindPlacementProjectRules,verifyPlacementNativeApplication,nativePlacementView,
  layoutCircuitForState,buildLayoutPlan,loadLayoutPlan,verifyLayoutNative,verifyProjectNative,verifyIncrementalPlacementProject} from '../../02-pcb-generator/assets/runtime/interactive/layout.mjs';
import {taskDirs,writeState} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {nativeFootprintVias} from '../../02-pcb-generator/assets/runtime/scripts/pcb-footprint-vias.mjs';

const fixtureDir=new URL('../fixtures/placement-native/concave-import-bootstrap/',import.meta.url);
const legalPose={x:260,y:330,rotation:0,layer:1};
const rectangle=[0,0,'L',1200,0,1200,900,0,900,0,0];
let serial=0;
function fixture(){
  const raw=nativePcbGeometry(new URL('PCB1.epcb2',fixtureDir));
  raw.outline=parseSimpleOutline(nativeCopperOutline(raw));
  const sourceContract=JSON.parse(fs.readFileSync(new URL('source-contract.json',fixtureDir),'utf8'));
  const constraints={boardProfile:'general'};
  const circuit={...sourceContract,pcb:{...constraints,layoutOnly:true}};
  const coordSources=Object.fromEntries(circuit.components.map(c=>[c.ref,'generated_seed']));
  return {raw,circuit,constraints,sourceContract,coordSources};
}
const main=raw=>raw.docs.find(doc=>doc.docType==='PCB');
const outlineRec=raw=>main(raw).recs.find(rec=>rec.type==='POLY'&&rec.body.layerId===11);
const boardFor=raw=>({outline:nativeCopperOutline(raw),lines:[],vias:[],pours:[],solidFills:[],
  copperLayers:raw.copperLayers.length,readIntegrity:{complete:true},
  components:main(raw).recs.filter(rec=>rec.type==='COMPONENT').map(rec=>({
    componentId:rec.id,ref:rec.body.attrs.Designator,x:rec.body.x,y:rec.body.y,
    rotationDeg:rec.body.angle,layerId:rec.body.layerId,
    pads:raw.pads.filter(pad=>pad.ref===rec.body.attrs.Designator).map(pad=>({
      padNumber:String(pad.num),net:pad.net,x:pad.rx??pad.x,y:pad.ry??pad.y,w:pad.hw*2,h:pad.hh*2,
      hw:pad.hw,hh:pad.hh,rotationDeg:pad.ang,layerId:pad.layer,through:pad.through
    }))
  }))});
const request=pose=>({action:'move_component',target:{ref:'R1'},parameters:{
  x:pose.x,y:pose.y,rotationDeg:pose.rotation,layerId:pose.layer
}});
function placement(f,pose=legalPose,board=boardFor(f.raw)){
  const rules=bindPlacementProjectRules(buildRules(f.circuit),f.raw,f.circuit,board,{coordSources:f.coordSources});
  return rules.placementProjectCheck('R1',pose);
}
function nativeWriteback(f,after,pose=legalPose){
  return verifyPlacementNativeApplication(f.raw,after,f.circuit,request(pose),{
    coordSources:f.coordSources,beforeBoard:boardFor(f.raw),afterBoard:boardFor(after)
  });
}
function persist(t,f){
  const taskId='test-native-outline-'+process.pid+'-'+serial++;
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-native-outline-'));
  const d=taskDirs(taskId),nativeDir=path.join(root,'pcb'),file=path.join(nativeDir,'PCB1.epcb2');
  fs.mkdirSync(nativeDir,{recursive:true});fs.mkdirSync(d.evidenceDir,{recursive:true});
  fs.copyFileSync(new URL('PCB1.epcb2',fixtureDir),file);
  fs.writeFileSync(path.join(d.evidenceDir,'source-contract.json'),JSON.stringify(f.sourceContract));
  const projectPath=path.join(root,'fixture.eprj3'),uuid=main(f.raw).meta.uuid;
  fs.writeFileSync(projectPath,JSON.stringify({profile:{schematics:{sch:{uuid:'sch'}},boards:{},pcbs:{[uuid]:{uuid}}}}));
  writeState(taskId,{status:'READY',revision:0,authoringMode:'ai-single-object',coordSources:f.coordSources,
    bindings:{projectPath,targetDir:root}});
  t.after(()=>{
    assert.ok(root.startsWith(path.join(os.tmpdir(),'pcb-native-outline-')));
    assert.ok(d.base.startsWith(path.resolve('runtime/interactive')+path.sep));
    fs.rmSync(root,{recursive:true,force:true});fs.rmSync(d.base,{recursive:true,force:true});
  });
  return {taskId,d,file};
}
function saveNative(file,raw){
  const row=(type,id,body)=>JSON.stringify({type,id})+'||'+JSON.stringify(body)+'|\n';
  fs.writeFileSync(file,raw.docs.map(doc=>row('DOCHEAD','DOCHEAD',doc.meta)
    +doc.recs.map(rec=>row(rec.type,rec.id,rec.body)).join('')).join(''));
}

test('prepared native outline binds absent project outline without promoting generated geometry to mechanical intent',t=>{
  const f=fixture(),p=persist(t,f);
  const circuit=layoutCircuitForState(p.taskId,f.constraints,{authoringMode:'ai-single-object'},{layoutOnly:true});
  assert.equal(circuit.pcb.outline,undefined);
  assert.throws(()=>verifyLayout(f.raw,circuit),/Expected one closed board outline/);
  const before=JSON.stringify({raw:f.raw,circuit}),bound=bindNativeLayoutOutline(f.raw,circuit,boardFor(f.raw));
  assert.equal(bound.outline.rectangular,false);
  assert.equal(bound.circuit.pcb.outlineEstimated,true);
  assert.equal(bound.outlineBinding.projectMechanicalConstraint,false);
  assert.equal(bound.circuit.pcb.authoringMode,'ai-single-object');
  assert.equal(verifyProjectConstraints(bound.raw,bound.circuit).checks.some(check=>check.rule==='FIXED_OUTLINE'),false);
  assert.equal(placement({...f,circuit}).ok,true);
  assert.equal(JSON.stringify({raw:f.raw,circuit}),before);
});

test('suggest candidates, custom placement and native writeback share the actual concave outline without explicit outline',()=>{
  const f=fixture(),board=boardFor(f.raw),view=nativePlacementView(board,f.raw,f.circuit);
  const rules=bindPlacementProjectRules(buildRules(f.circuit),f.raw,f.circuit,board,{coordSources:f.coordSources});
  const target=view.components.find(component=>component.ref==='R1');
  const suggestions=placementCandidates(view,target,rules,{circuit:f.circuit,raw:f.raw,count:3,
    gridMil:150,rings:4,orientations:[0],coordSourceOf:ref=>f.coordSources[ref]});
  assert.ok(suggestions.candidates.length>0,JSON.stringify(suggestions));
  for(const candidate of suggestions.candidates){
    const pose={x:candidate.x,y:candidate.y,rotation:candidate.rotationDeg,layer:1};
    assert.equal(rules.placementProjectCheck('R1',pose).ok,true);
    const guard=checkPlacement(view,target,{x:pose.x,y:pose.y,rotationDeg:pose.rotation,layerId:1},rules,
      {coordSourceOf:ref=>f.coordSources[ref]});
    assert.equal(guard.ok,true);
    assert.equal(nativeWriteback(f,predictPlacementGeometry(f.raw,{R1:pose}),pose).status,'PASS');
  }
  const notch={...legalPose,x:600,y:70},outside={...legalPose,x:-100,y:300};
  for(const pose of [notch,outside]){
    assert.equal(rules.placementProjectCheck('R1',pose).ok,false);
    assert.equal(nativeWriteback(f,predictPlacementGeometry(f.raw,{R1:pose}),pose).status,'FAIL');
  }
  const c1=main(f.raw).recs.find(rec=>rec.type==='COMPONENT'&&rec.body.attrs.Designator==='C1').body;
  assert.equal(placement(f,{...legalPose,x:c1.x,y:c1.y}).ok,false);
});

test('derived placement nodes preserve exact geometry when an unchanged native component angle wraps',()=>{
  const f=fixture(),after=structuredClone(predictPlacementGeometry(f.raw,{R1:legalPose}));
  const other=main(after).recs.find(r=>r.type==='COMPONENT'&&r.body.attrs.Designator!=='R1');
  const ref=other.body.attrs.Designator;
  const baseline=nativePlacementNodes(after,f.circuit).find(n=>n.ref===ref);
  other.body.angle+=360;
  for(const pad of after.pads.filter(p=>p.ref===ref))pad.ang+=360;
  assert.deepEqual(nativePlacementNodes(after,f.circuit).find(n=>n.ref===ref),baseline);
  const result=nativeWriteback(f,after);
  assert.equal(result.incremental.violations.some(v=>v.rule==='PROTECTED_PLACEMENT'&&v.ref===ref),false);
  other.body.x+=.001;
  assert.equal(nativeWriteback(f,after).incremental.violations.some(v=>v.rule==='PROTECTED_PLACEMENT'&&v.ref===ref),true);
});

test('whole-layout plan, reload and final native checks use the same measured outline and remain strict for unfinished seeds',t=>{
  const f=fixture(),p=persist(t,f),board=boardFor(f.raw);
  const initial=verifyLayoutNative(p.taskId,board,f.constraints);
  assert.equal(initial.status,'FAIL');assert.ok(initial.geometry.outside.length>0);
  assert.equal(initial.outlineBinding.projectMechanicalConstraint,false);
  const plan=buildLayoutPlan(f.raw,board,f.circuit,{taskId:p.taskId,revision:0,constraints:f.constraints});
  assert.equal(plan.geometry.ok,true);assert.equal(plan.outlineBinding.projectMechanicalConstraint,false);
  fs.mkdirSync(p.d.candidatesDir,{recursive:true});
  fs.writeFileSync(path.join(p.d.candidatesDir,'layout-'+plan.planHash+'.json'),JSON.stringify(plan));
  assert.equal(loadLayoutPlan(p.taskId,plan.planHash,board,f.constraints).planHash,plan.planHash);
  const after=predictPlacementGeometry(f.raw,plan.layout.positions);saveNative(p.file,after);
  const measured=nativePcbGeometry(p.file),afterBoard=boardFor(measured);
  assert.equal(verifyLayoutNative(p.taskId,afterBoard,f.constraints).status,'PASS');
  const project=verifyProjectNative(p.taskId,afterBoard,f.constraints);
  assert.equal(project.status,'PASS',JSON.stringify(project));
  assert.equal(project.project.checks.some(check=>check.rule==='FIXED_OUTLINE'),false);
  const wrong={...f.constraints,outline:rectangle};
  assert.equal(verifyLayoutNative(p.taskId,afterBoard,wrong).status,'NOT_VERIFIED');
  assert.equal(verifyProjectNative(p.taskId,afterBoard,wrong).status,'NOT_VERIFIED');
});

test('explicit project outline stays fixed while estimated input binds to measured geometry',()=>{
  const f=fixture(),outline=outlineRec(f.raw).body.path;
  f.circuit.pcb.outline=outline;
  const bound=bindNativeLayoutOutline(f.raw,f.circuit,boardFor(f.raw));
  assert.equal(bound.circuit,f.circuit);assert.equal(bound.outlineBinding.projectMechanicalConstraint,true);
  assert.equal(placement(f).project.checks.find(check=>check.rule==='FIXED_OUTLINE').status,'PASS');
  f.circuit.pcb.outline=rectangle;
  assert.equal(placement(f).ok,false);
  f.circuit.pcb.outlineEstimated=true;
  const estimated=bindNativeLayoutOutline(f.raw,f.circuit,boardFor(f.raw));
  assert.equal(estimated.outlineBinding.projectMechanicalConstraint,false);
  assert.deepEqual(estimated.circuit.pcb.outline,parseSimpleOutline(nativeCopperOutline(f.raw)).path);
  assert.equal(placement(f).ok,true);
  assert.deepEqual(f.circuit.pcb.outline,rectangle);
});

test('PCB completion explicitly checks routing requirements even when the board has no LINE',t=>{
  const f=fixture(),p=persist(t,f),board=boardFor(f.raw);
  const constraints={...f.constraints,differentialPairs:[{name:'PAIR',positive:'$1N1',negative:'$1N2'}]};
  const layout=verifyProjectNative(p.taskId,board,constraints,{layoutOnly:true});
  assert.equal(layout.project.checks.some(check=>check.rule==='DIFF_SKEW:PAIR'),false);
  assert.ok(layout.project.pending.some(check=>check.rule==='DIFFERENTIAL:PAIR'));
  const pcb=verifyProjectNative(p.taskId,board,constraints,{layoutOnly:false});
  assert.equal(pcb.status,'FAIL');
  assert.equal(pcb.project.checks.find(check=>check.rule==='DIFF_SKEW:PAIR').status,'NOT_VERIFIED');
  assert.equal(pcb.project.checks.find(check=>check.rule==='DIFF_WIDTH:PAIR').status,'FAIL');
  assert.equal(verifyProjectNative(p.taskId,board,constraints,{layoutOnly:'false'}).status,'NOT_VERIFIED');
});

for(const kind of ['VIA','POUR','FILL'])test('non-LINE '+kind+' copper cannot select layout-only project verification',t=>{
  const f=fixture(),p=persist(t,f),id='stage-'+kind;
  const polygon=[1000,700,'L',1100,700,1100,800,1000,800,1000,700];
  const bodies={
    VIA:{netName:'$1N1',centerX:1050,centerY:750,viaDiameter:24,holeDiameter:12},
    POUR:{netName:'$1N1',layerId:1,path:polygon},
    FILL:{netName:'$1N1',layerId:1,path:polygon,fillStyle:'SOLID'},
  };
  main(f.raw).recs.push({type:kind,id,body:bodies[kind]});saveNative(p.file,f.raw);
  const board=boardFor(nativePcbGeometry(p.file));
  if(kind==='VIA')board.vias=[{id,net:'$1N1',x:1050,y:750,diameterMil:24,holeMil:12}];
  if(kind==='POUR')board.pours=[{id,net:'$1N1',layerId:1}];
  if(kind==='FILL')board.solidFills=[{id,net:'$1N1',layerId:1,polygon,fillMode:0,widthMil:.2}];
  const constraints={...f.constraints,differentialPairs:[{name:'PAIR',positive:'$1N1',negative:'$1N2'}]};
  const result=verifyProjectNative(p.taskId,board,constraints);
  assert.ok(result.project,JSON.stringify(result));
  assert.equal(result.project.checks.find(check=>check.rule==='DIFF_WIDTH:PAIR').status,'FAIL');
  assert.equal(result.project.checks.find(check=>check.rule==='DIFF_SKEW:PAIR').status,'NOT_VERIFIED');
});

for(const [name,mutate] of [
  ['missing main-document outline',f=>{main(f.raw).recs=main(f.raw).recs.filter(rec=>rec!==outlineRec(f.raw));}],
  ['multiple main-document outlines',f=>{main(f.raw).recs.push(structuredClone(outlineRec(f.raw)));}],
  ['multiple PCB documents',f=>{f.raw.docs.push(structuredClone(main(f.raw)));}],
  ['deleted PCB document',f=>{main(f.raw).recs.push({type:'DELETE_DOC',body:{isDelete:true}});}],
  ['open native outline',f=>{outlineRec(f.raw).body.path=[0,0,'L',1200,0,1200,900,0,900];}],
  ['curved native outline',f=>{outlineRec(f.raw).body.path=[0,0,'Q',1200,0,1200,900,0,900,0,0];}],
  ['self-intersecting native outline',f=>{outlineRec(f.raw).body.path=[0,0,'L',1200,900,1200,0,0,900,0,0];}],
  ['stale parsed outline cache',f=>{f.raw.outline=parseSimpleOutline(rectangle);}],
  ['invalid explicit project outline',f=>{f.circuit.pcb.outline=[0,0,'L',1200,0,1200,900];}],
])test('native binding rejects '+name+' despite valid cached bounds',()=>{
  const f=fixture();mutate(f);assert.equal(placement(f).ok,false);
  assert.throws(()=>bindNativeLayoutOutline(f.raw,f.circuit));
});

test('native binding checks API outline shape and uses only the existing 0.11 mil agreement tolerance',()=>{
  const f=fixture(),board=boardFor(f.raw),shift=delta=>({path:board.outline.path.map((value,i)=>
    typeof value==='number'&&board.outline.path.slice(0,i).filter(v=>typeof v==='number').length%2===0?value+delta:value)});
  assert.equal(placement(f,legalPose,{...board,outline:shift(.05)}).ok,true);
  for(const outline of [shift(.110001),{...board.outline,closed:false},{...board.outline,count:2},
    {...board.outline,error:'unreadable'},{path:rectangle}]){
    assert.equal(placement(f,legalPose,{...board,outline}).ok,false);
  }
});

test('native writeback rejects changed actual outline even when after-file and API agree and project outline was estimated',()=>{
  for(const estimated of [false,true]){
    const f=fixture();
    if(estimated)Object.assign(f.circuit.pcb,{outline:rectangle,outlineEstimated:true});
    const after=structuredClone(predictPlacementGeometry(f.raw,{R1:legalPose}));
    outlineRec(after).body.path=rectangle;delete after.outline;
    const result=nativeWriteback(f,after);
    assert.equal(result.status,'NOT_VERIFIED');assert.match(result.reason,/改变了原生板框/);
  }
});

test('footprint-local Board Outline records never substitute for or multiply the main PCB boundary',()=>{
  const f=fixture(),footprint=f.raw.docs.find(doc=>doc.docType==='FOOTPRINT');
  footprint.recs.push({type:'POLY',id:'local-e27',body:{layerId:11,polyType:'BOARD_OUTLINE',
    width:10,path:[-181.8898,72.4409,'L',181.8898,72.4409]}});
  assert.equal(placement(f).ok,true);
  main(f.raw).recs=main(f.raw).recs.filter(rec=>rec!==outlineRec(f.raw));
  assert.equal(placement(f).ok,false);
});

function inferredSeedFixture(){
  const f=fixture();
  f.circuit.pcb.authoringMode='ai-single-object';
  f.circuit.components.find(component=>component.ref==='C2').part='HEADER-2';
  return f;
}
const componentRec=(raw,ref)=>main(raw).recs.find(rec=>rec.type==='COMPONENT'&&rec.body.attrs.Designator===ref);

test('AI single-object placement defers only the unchanged inferred connector seed and preserves strict project failure',()=>{
  const f=inferredSeedFixture(),result=placement(f);
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.equal(result.project.ok,false);
  assert.equal(result.project.checks.find(check=>check.rule==='CONNECTOR_EDGE:C2').status,'FAIL');
  assert.equal(result.incrementalProject.ok,true);assert.equal(result.incrementalProject.fullProjectVerified,false);
  const pending=result.incrementalProject.pending;
  assert.equal(pending.length,1);assert.equal(pending[0].ref,'C2');assert.equal(pending[0].unchanged,true);
  assert.deepEqual(pending[0].beforeCheck,pending[0].actualCheck);
  assert.match(pending[0].nativeSnapshotSha256,/^[a-f0-9]{64}$/);
  assert.equal(result.pending.length,result.incremental.pending.length+1);
  const after=predictPlacementGeometry(f.raw,{R1:legalPose}),writeback=nativeWriteback(f,after);
  assert.equal(writeback.status,'PASS');assert.equal(writeback.fullLayoutVerified,false);
  assert.equal(writeback.project.ok,false);assert.deepEqual(writeback.incrementalProject.pending,pending);
  const board=boardFor(f.raw),view=nativePlacementView(board,f.raw,f.circuit),target=view.components.find(c=>c.ref==='R1');
  const rules=bindPlacementProjectRules(buildRules(f.circuit),f.raw,f.circuit,board,{coordSources:f.coordSources});
  const guard=checkPlacement(view,target,{x:260,y:330,rotationDeg:0,layerId:1},rules,{coordSourceOf:ref=>f.coordSources[ref]});
  assert.equal(guard.ok,true);
  const projectCheck=guard.checks.find(check=>check.rule==='PROJECT_PLACEMENT');
  assert.equal(projectCheck.project.ok,false);assert.equal(projectCheck.incrementalProject.ok,true);
  const suggestions=placementCandidates(view,target,rules,{circuit:f.circuit,raw:f.raw,count:2,
    gridMil:150,rings:4,orientations:[0],coordSourceOf:ref=>f.coordSources[ref]});
  assert.ok(suggestions.candidates.length>0);
});

test('the target inferred connector still requires the default 20 mil edge position',()=>{
  const f=inferredSeedFixture();f.circuit.components.find(component=>component.ref==='R1').part='HEADER-2';
  const wrong=placement(f);
  assert.equal(wrong.ok,false);assert.ok(wrong.incrementalProject.violations.some(check=>check.rule==='CONNECTOR_EDGE:R1'));
  assert.equal(wrong.incrementalProject.pending.some(check=>check.ref==='R1'),false);
  const node=nativePlacementNodes(f.raw,f.circuit).find(node=>node.ref==='R1');
  const local=geometryBox(node.geometry,{x:0,y:0,rotation:0,layer:1});
  const edgePose={...legalPose,x:20-local.x0};
  const correct=placement(f,edgePose);
  assert.equal(correct.ok,true,JSON.stringify(correct));
  assert.equal(correct.project.checks.find(check=>check.rule==='CONNECTOR_EDGE:R1').status,'PASS');
  assert.equal(correct.incrementalProject.pending.length,1);
  assert.equal(nativeWriteback(f,predictPlacementGeometry(f.raw,{R1:edgePose}),edgePose).status,'PASS');
});

test('inferred connector deferral requires AI single-object layout and absent original connector inputs',()=>{
  for(const change of [f=>{delete f.circuit.pcb.authoringMode;},f=>{f.circuit.pcb.authoringMode='algorithm';},
    f=>{f.circuit.pcb.layoutOnly=false;},f=>{f.circuit.pcb.connectors=[{ref:'C2',edge:'auto',inferred:true}];},
    f=>{f.circuit.pcb.connectors=null;},f=>{f.circuit.pcb.connectorInsetMil=20;}]){
    const f=inferredSeedFixture();change(f);const result=placement(f);
    assert.equal(result.ok,false);assert.equal(result.incrementalProject.pending.length,0);
  }
});

test('decided, unregistered and locked inferred connector seeds cannot be deferred',()=>{
  for(const change of [f=>{delete f.coordSources.C2;},f=>{f.coordSources.C2='ai_decided';},
    f=>{f.coordSources.C2='user_preferred';},f=>{f.coordSources.C2='mechanical_fixed';},
    f=>{componentRec(f.raw,'C2').body.locked=true;},f=>{f.circuit.pcb.lockedRefs=['C2'];
      const c=componentRec(f.raw,'C2').body;f.circuit.pcb.positions={C2:[c.x,c.y]};}]){
    const f=inferredSeedFixture();change(f);const result=placement(f);
    assert.equal(result.ok,false);assert.equal(result.incrementalProject.pending.length,0);
  }
});

test('inferred connector pending evidence binds native component identity, footprint, pad bodies and net records',()=>{
  for(const mutate of [
    (f,after)=>{componentRec(after,'C2').body.x+=1;},
    (f,after)=>{componentRec(after,'C2').body.attrs.Device='changed-device';},
    (f,after)=>{const component=componentRec(after,'C2'),fp=structuredClone(nativeFootprintFor(after,component).footprint);
      fp.meta.uuid='changed-footprint';after.docs.push(fp);component.body.attrs.Footprint=fp.meta.uuid;},
    (f,after)=>{nativeFootprintFor(after,componentRec(after,'C2')).footprint.recs.find(rec=>rec.type==='PAD').body.topSolderExpansion+=.01;},
    (f,after)=>{const id=componentRec(after,'C2').id;main(after).recs.find(rec=>rec.type==='PAD_NET'&&rec.idParsed[1]===id).body.padNet='CHANGED';},
    (f,after)=>{after.pads.find(pad=>pad.ref==='C2').id='changed-pad-id';},
    (f,after)=>{const current=componentRec(after,'C2');componentRec(after,'R2').id=current.id;},
  ]){
    const f=inferredSeedFixture(),bound=bindNativeLayoutOutline(f.raw,f.circuit),after=structuredClone(predictPlacementGeometry(bound.raw,{R1:legalPose}));
    mutate(f,after);
    const result=verifyIncrementalPlacementProject(bound.raw,after,bound.circuit,'R1',{coordSources:f.coordSources});
    assert.equal(result.ok,false,JSON.stringify(result));assert.equal(result.pending.length,0);
  }
});

test('only a unique byte-identical prior FAIL check qualifies as an unchanged inferred seed error',()=>{
  const f=inferredSeedFixture(),bound=bindNativeLayoutOutline(f.raw,f.circuit),after=predictPlacementGeometry(bound.raw,{R1:legalPose});
  const original=verifyProjectConstraints(bound.raw,bound.circuit);
  for(const change of [project=>{project.checks.find(check=>check.rule==='CONNECTOR_EDGE:C2').status='PASS';},
    project=>{project.checks.find(check=>check.rule==='CONNECTOR_EDGE:C2').status='NOT_VERIFIED';},
    project=>{project.checks.find(check=>check.rule==='CONNECTOR_EDGE:C2').distanceMil+=1;},
    project=>{project.checks=project.checks.filter(check=>check.rule!=='CONNECTOR_EDGE:C2');},
    project=>{project.checks.push({...project.checks.find(check=>check.rule==='CONNECTOR_EDGE:C2')});}]){
    const beforeProject=structuredClone(original);change(beforeProject);
    const result=verifyIncrementalPlacementProject(bound.raw,after,bound.circuit,'R1',{coordSources:f.coordSources,beforeProject});
    assert.equal(result.ok,false);assert.equal(result.pending.length,0);
  }
});

test('other declared project errors remain hard alongside an eligible inferred connector seed',()=>{
  const f=inferredSeedFixture();f.circuit.pcb.componentLayers={C1:2};
  const result=placement(f);
  assert.equal(result.ok,false);assert.equal(result.incrementalProject.pending.length,1);
  assert.ok(result.incrementalProject.violations.some(check=>check.rule==='COMPONENT_LAYER:C1'));
  const after=predictPlacementGeometry(f.raw,{R1:legalPose});
  assert.equal(nativeWriteback(f,after).status,'FAIL');
});

function declaredSeedFixture(){
  const f=inferredSeedFixture();
  f.circuit.pcb.connectors=[{ref:'C2',edge:'min-x',matingAxis:'z'}];
  f.circuit.pcb.connectorInsetMil=20;
  return f;
}

test('explicit requirement transition only defers the exact unchanged revised connector',async()=>{
  const {placementNativeSnapshot}=await import('../../02-pcb-generator/assets/runtime/interactive/layout.mjs');
  const {sha256,stableStringify}=await import('../../02-pcb-generator/assets/runtime/interactive/protocol.mjs');
  const f=declaredSeedFixture();f.coordSources.C2='agent_choice';
  const node=nativePlacementNodes(f.raw,f.circuit).find(n=>n.ref==='C2');
  const check=verifyProjectConstraints(f.raw,f.circuit).checks.find(c=>c.rule==='CONNECTOR_EDGE:C2');
  f.circuit.pcb.layoutRequirementsTransition=[{ref:'C2',check,nativeSnapshotSha256:sha256(stableStringify(placementNativeSnapshot(f.raw,node)))}];
  const after=predictPlacementGeometry(f.raw,{R1:legalPose});
  const result=verifyIncrementalPlacementProject(f.raw,after,f.circuit,'R1',{coordSources:f.coordSources});
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.equal(result.pending[0].rule,'REVISED_CONNECTOR_REQUIREMENT_PENDING');
  assert.equal(verifyIncrementalPlacementProject(f.raw,after,f.circuit,'C2',{coordSources:f.coordSources}).ok,false);
  const changed=structuredClone(after);componentRec(changed,'C2').body.x++;
  assert.equal(verifyIncrementalPlacementProject(f.raw,changed,f.circuit,'R1',{coordSources:f.coordSources}).ok,false);
  f.circuit.pcb.layoutRequirementsTransition[0].check={...check,distanceMil:check.distanceMil+1};
  assert.equal(placement(f).ok,false);
});

test('declared connector seeds defer their unchanged edge failure during other single-object placements',()=>{
  const f=declaredSeedFixture(),result=placement(f);
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.equal(result.project.ok,false);
  assert.equal(result.incrementalProject.fullProjectVerified,false);
  const pending=result.incrementalProject.pending;
  assert.equal(pending.length,1);assert.equal(pending[0].rule,'UNPLACED_SEED_DECLARED_CONNECTOR');
  assert.equal(pending[0].ref,'C2');assert.equal(pending[0].sourceRule,'CONNECTOR_EDGE:C2');
  assert.deepEqual(pending[0].beforeCheck,pending[0].actualCheck);
  assert.match(pending[0].nativeSnapshotSha256,/^[a-f0-9]{64}$/);
  assert.equal(nativeWriteback(f,predictPlacementGeometry(f.raw,{R1:legalPose})).status,'PASS');
});

test('declared connector target and independent project rules remain strict',()=>{
  const f=declaredSeedFixture();
  f.circuit.pcb.connectors.push({ref:'R1',edge:'min-x',matingAxis:'z'});
  const wrong=placement(f);
  assert.equal(wrong.ok,false);
  assert.ok(wrong.incrementalProject.violations.some(check=>check.rule==='CONNECTOR_EDGE:R1'));
  const node=nativePlacementNodes(f.raw,f.circuit).find(item=>item.ref==='R1');
  const box=geometryBox(node.geometry,{x:0,y:0,rotation:0,layer:1});
  assert.equal(placement(f,{...legalPose,x:20-box.x0}).ok,true);
  f.circuit.pcb.componentLayers={C1:2};
  const layer=placement(f,{...legalPose,x:20-box.x0});
  assert.equal(layer.ok,false);
  assert.ok(layer.incrementalProject.violations.some(check=>check.rule==='COMPONENT_LAYER:C1'));
});
test('declared connector seed deferral accepts proven embedded vias and rejects standalone or changed expansions',()=>{
  const f=declaredSeedFixture(),parent=componentRec(f.raw,'R1');
  parent.body.footprintPrimitives=true;
  const {footprint}=nativeFootprintFor(f.raw,parent);
  footprint.recs.push({type:'VIA',id:'thermal',body:{centerX:0,centerY:0,viaDiameter:16,holeDiameter:8,viaType:'NORMAL',locked:false,netName:'GND'}});
  f.raw.footprintVias=nativeFootprintVias(f.raw);f.raw.vias=structuredClone(f.raw.footprintVias);
  const after=structuredClone(f.raw);
  assert.equal(verifyIncrementalPlacementProject(f.raw,after,f.circuit,'R1',{coordSources:f.coordSources}).ok,true);
  after.vias.push({id:'standalone',net:'GND',x:20,y:20,diameter:16,holeDiameter:8});
  assert.equal(verifyIncrementalPlacementProject(f.raw,after,f.circuit,'R1',{coordSources:f.coordSources}).ok,false);
  after.vias=structuredClone(f.raw.vias);after.vias[0].x++;
  assert.throws(()=>verifyIncrementalPlacementProject(f.raw,after,f.circuit,'R1',{coordSources:f.coordSources}),/expansion differs/);
});

test('declared seed deferral refuses decided, fixed, locked, duplicate and malformed declarations',()=>{
  for(const mutate of [
    f=>{delete f.coordSources.C2;},f=>{f.coordSources.C2='ai_decided';},
    f=>{f.coordSources.C2='user_preferred';},f=>{f.coordSources.C2='mechanical_fixed';},
    f=>{componentRec(f.raw,'C2').body.locked=true;},
    f=>{f.circuit.pcb.connectors[0].matingAxis='invalid';},
    f=>{delete f.circuit.pcb.authoringMode;},f=>{f.circuit.pcb.layoutOnly=false;},
    f=>{f.raw.lines.push({id:'existing',net:'N',layer:1,x1:0,y1:0,x2:10,y2:0,w:8});},
  ]){
    const f=declaredSeedFixture();mutate(f);const result=placement(f);
    assert.equal(result.ok,false,JSON.stringify(result));
  }
  const duplicate=declaredSeedFixture();duplicate.circuit.pcb.connectors.push({...duplicate.circuit.pcb.connectors[0]});
  assert.throws(()=>placement(duplicate),/unique component refs/);
});

test('declared seed pending proof protects the complete footprint and native identity',()=>{
  for(const mutate of [
    after=>{componentRec(after,'C2').body.x+=1;},
    after=>{componentRec(after,'C2').body.attrs.Device='changed';},
    after=>{nativeFootprintFor(after,componentRec(after,'C2')).footprint.recs.push({type:'POLY',id:'new',body:{layerId:3,path:[0,0,'L',10,10]}});},
    after=>{const id=componentRec(after,'C2').id;main(after).recs.find(rec=>rec.type==='PAD_NET'&&rec.idParsed[1]===id).body.padNet='CHANGED';},
  ]){
    const f=declaredSeedFixture(),bound=bindNativeLayoutOutline(f.raw,f.circuit);
    const after=structuredClone(predictPlacementGeometry(bound.raw,{R1:legalPose}));mutate(after);
    const result=verifyIncrementalPlacementProject(bound.raw,after,bound.circuit,'R1',{coordSources:f.coordSources});
    assert.equal(result.ok,false,JSON.stringify(result));assert.equal(result.pending.length,0);
  }
});

test('native final project review keeps every inferred connector strict after complete geometric placement',t=>{
  const f=fixture(),plan=buildLayoutPlan(f.raw,boardFor(f.raw),f.circuit,{taskId:'full-layout',revision:0,constraints:f.constraints});
  const after=predictPlacementGeometry(f.raw,plan.layout.positions);
  f.circuit.components.find(component=>component.ref==='C2').part='HEADER-2';
  const p=persist(t,f);saveNative(p.file,after);
  const raw=nativePcbGeometry(p.file),board=boardFor(raw);
  const layout=verifyLayoutNative(p.taskId,board,f.constraints),project=verifyProjectNative(p.taskId,board,f.constraints);
  assert.equal(layout.geometry.ok,true);assert.equal(layout.status,'FAIL');assert.equal(project.status,'FAIL');
  assert.equal(layout.project.checks.find(check=>check.rule==='CONNECTOR_EDGE:C2').status,'FAIL');
  assert.equal(project.project.checks.find(check=>check.rule==='CONNECTOR_EDGE:C2').status,'FAIL');
  assert.equal(layout.incrementalProject,undefined);assert.equal(project.incrementalProject,undefined);
});

test('declared service failures reject custom, candidate, native readback and strict final review',t=>{
  const f=fixture(),plan=buildLayoutPlan(f.raw,boardFor(f.raw),f.circuit,{taskId:'services-test',revision:0,constraints:f.constraints});
  f.raw=predictPlacementGeometry(f.raw,plan.layout.positions);
  f.circuit.pcb.layoutServices=[{id:'renamed-reset-support',anchor:'C1',members:['C1','R1'],role:'button-support',reason:'Independent fixture exact signal relationship',links:[{from:'C1.1',to:'R1.2',maxDistanceMil:1}]}];
  const pose=plan.layout.positions.R1;assert.equal(placement(f,pose).ok,false);
  const board=boardFor(f.raw),view=nativePlacementView(board,f.raw,f.circuit),target=view.components.find(c=>c.ref==='R1');
  const rules=bindPlacementProjectRules(buildRules(f.circuit),f.raw,f.circuit,board,{coordSources:f.coordSources});
  const candidates=placementCandidates(view,target,rules,{circuit:f.circuit,raw:f.raw,count:2,gridMil:20,rings:1,orientations:[0],coordSourceOf:r=>f.coordSources[r]});
  assert.equal(candidates.candidates.length,0);
  const result=nativeWriteback(f,predictPlacementGeometry(f.raw,{R1:pose}),pose);assert.notEqual(result.status,'PASS');
  const saved=persist(t,f);saveNative(saved.file,f.raw);f.constraints.pcb={layoutServices:f.circuit.pcb.layoutServices};
  assert.equal(verifyProjectNative(saved.taskId,board,f.constraints).status,'FAIL');
});

test('planned label-only adjustment tolerates recomputed polygon floats while preserving pending service checks',()=>{
  const f=fixture(),plan=buildLayoutPlan(f.raw,boardFor(f.raw),f.circuit,{taskId:'label-plan',revision:0,constraints:f.constraints});
  f.raw=predictPlacementGeometry(f.raw,plan.layout.positions);const ns=nativePlacementNodes(f.raw,f.circuit),n=ns.find(n=>n.ref==='R1');
  f.circuit.pcb.layoutServiceTransition={poses:[{ref:'R1',before:{...n},final:{...n,x:n.x+100}}],protectedPoses:ns.filter(n=>n.ref!=='R1')};
  const same={...n,pads:n.pads.map(p=>({...p,x:p.x+1e-12}))};
  assert.equal(same.id,n.id);const result=placement(f,{x:n.x,y:n.y,rotation:n.rotation,layer:n.layer});assert.equal(result.ok,true,JSON.stringify(result));
});
