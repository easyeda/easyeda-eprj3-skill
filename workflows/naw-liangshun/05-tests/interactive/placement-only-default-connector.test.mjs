import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {nativePcbGeometry} from '../../02-pcb-generator/assets/runtime/scripts/pcb-native-geometry.mjs';
import {nativeCopperOutline} from '../../02-pcb-generator/assets/runtime/scripts/pcb-copper-boundary.mjs';
import {parseSimpleOutline} from '../../02-pcb-generator/assets/runtime/scripts/pcb-simple-outline.mjs';
import {predictPlacementGeometry} from '../../02-pcb-generator/assets/runtime/workflow/lib/layout-only.mjs';
import {nativePlacementNodes,geometryBox} from '../../02-pcb-generator/assets/runtime/workflow/lib/placement-geometry.mjs';
import {nativeFootprintFor} from '../../02-pcb-generator/assets/runtime/workflow/lib/native-mechanical-geometry.mjs';
import {verifyProjectConstraints} from '../../02-pcb-generator/assets/runtime/workflow/lib/project-constraints.mjs';
import {verifyIncrementalPlacementProject} from '../../02-pcb-generator/assets/runtime/interactive/layout.mjs';
import {sha256} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';

const fixtureDir=new URL('../fixtures/placement-native/concave-import-bootstrap/',import.meta.url);
const rectangle=[0,0,'L',3000,0,3000,2000,0,2000,0,0];
const main=raw=>raw.docs.find(doc=>doc.docType==='PCB');
const pending=result=>result.pending.filter(item=>item.rule==='UNCHANGED_USER_PREFERRED_DEFAULT_CONNECTOR_EDGE');
let serial=0;
function fixture(t,{inset=0,edge='min-x'}={}){
  const taskId='test-default-connector-'+process.pid+'-'+serial++;
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-default-connector-'));
  t.after(()=>{assert.ok(dir.startsWith(path.join(os.tmpdir(),'pcb-default-connector-')));fs.rmSync(dir,{recursive:true,force:true});});
  const circuit=JSON.parse(fs.readFileSync(new URL('source-contract.json',fixtureDir),'utf8'));
  const boardThickness={unit:'mm',totalThickness:.8,basis:'all-physical-layers',source:'Original project target; fabrication basis pending'};
  const file=path.join(dir,'authorization.json');
  fs.writeFileSync(file,JSON.stringify({schema:'pcb-placement-only-authorization/v1',taskId,source:'Explicit placement-only repair authorization',
    scope:'placement-only',deferredRules:['BOARD_THICKNESS'],boardThickness}));
  circuit.interactiveTaskId=taskId;
  circuit.pcb={layers:2,outline:rectangle,layoutOnly:true,authoringMode:'ai-single-object',boardThickness,
    connectors:[{ref:'R2',edge,matingAxis:'z'}],
    placementOnly:{authorizationFile:file,authorizationSha256:sha256(fs.readFileSync(file))}};
  let before=nativePcbGeometry(new URL('PCB1.epcb2',fixtureDir));
  main(before).recs.find(rec=>rec.type==='POLY'&&rec.body.layerId===11).body.path=rectangle;
  before=predictPlacementGeometry(before,Object.fromEntries(['C1','C2','R1','R2','R3','R4'].map((ref,index)=>[ref,
    {x:300+(index%3)*500,y:300+Math.floor(index/3)*600,rotation:0,layer:1}])));
  const node=nativePlacementNodes(before,circuit).find(item=>item.ref==='R2'),box=geometryBox(node.geometry,node);
  before=predictPlacementGeometry(before,{R2:{x:node.x-box.x0+inset,y:900,rotation:0,layer:1}});
  before.outline=parseSimpleOutline(nativeCopperOutline(before));
  const after=predictPlacementGeometry(before,{R1:{x:1500,y:600,rotation:90,layer:1}});
  const board={readIntegrity:{complete:true},copperLayers:2,components:circuit.components.map(component=>({ref:component.ref})),
    lines:[],vias:[],pours:[],solidFills:[]};
  const coordSources=Object.fromEntries(circuit.components.map(component=>[component.ref,'user_preferred']));
  return {taskId,circuit,before,after,board,coordSources};
}
const verify=(f,options={})=>verifyIncrementalPlacementProject(f.before,f.after,f.circuit,'R1',
  {board:f.board,coordSources:f.coordSources,taskId:f.taskId,...options});

test('authorized unchanged user-preferred connector keeps default20 target FAIL pending and thickness independent',t=>{
  const f=fixture(t),original=JSON.stringify(f.circuit),result=verify(f);
  assert.equal(result.ok,true,JSON.stringify(result));assert.equal(result.fullProjectVerified,false);
  assert.equal(result.project.ok,false);assert.equal(result.project.strictOk,false);
  assert.equal(result.project.checks.find(item=>item.rule==='CONNECTOR_EDGE:R2').status,'FAIL');
  assert.equal(result.pending.some(item=>item.rule==='PLACEMENT_ONLY_DEFERRED_BOARD_THICKNESS'),true);
  assert.equal(pending(result).length,1);
  assert.equal(pending(result)[0].edge,'left');assert.ok(Math.abs(pending(result)[0].insetMil)<1e-7);
  assert.match(pending(result)[0].nativeSnapshotSha256,/^[a-f0-9]{64}$/);
  assert.match(pending(result)[0].reason,/20mil/);assert.equal(JSON.stringify(f.circuit),original);
});

test('canonical max-x and auto edge support the nearest complete native body',t=>{
  for(const edge of ['max-x','right','auto']){
    const f=fixture(t,{edge}),node=nativePlacementNodes(f.before,f.circuit).find(item=>item.ref==='R2');
    const box=geometryBox(node.geometry,node),pose={x:node.x+3000-box.x1-9,y:node.y,rotation:0,layer:1};
    f.before=predictPlacementGeometry(f.before,{R2:pose});f.after=predictPlacementGeometry(f.after,{R2:pose});
    const result=verify(f);assert.equal(result.ok,true,JSON.stringify(result));assert.equal(pending(result)[0].edge,'right');
    assert.ok(Math.abs(pending(result)[0].distanceMil-9)<1e-7);
  }
});

test('default connector pending requires the full authorized single-object placement scope',t=>{
  for(const [name,change] of [
  ['explicit20',f=>{f.circuit.pcb.connectorInsetMil=20;}],
  ['explicit null',f=>{f.circuit.pcb.connectorInsetMil=null;}],
  ['no authorization',f=>{delete f.circuit.pcb.placementOnly;}],
  ['changed authorization',f=>fs.appendFileSync(f.circuit.pcb.placementOnly.authorizationFile,' ')],
  ['not layout only',f=>{f.circuit.pcb.layoutOnly=false;}],
  ['not single object',f=>{f.circuit.pcb.authoringMode='manual';}],
  ['agent choice',f=>{f.coordSources.R2='agent_choice';}],
  ['incomplete board',f=>{f.board.readIntegrity.complete=false;}],
  ['copper',f=>{f.board.lines.push({id:'line'});}],
  ['raw copper mismatch',f=>{f.after.lines.push({id:'line'});}],
  ['wrong declared edge',f=>{f.circuit.pcb.connectors[0].edge='max-x';}],
  ]){
    const f=fixture(t);change(f);
    let result;
    try{result=verify(f);}catch{continue;}
    assert.equal(result.ok,false,`${name}: ${JSON.stringify(result)}`);assert.equal(pending(result).length,0,name);
  }
});

test('full body outside cannot inherit the default distance exception',t=>{
  const f=fixture(t,{inset:-1}),result=verify(f);
  assert.equal(result.ok,false);assert.equal(pending(result).length,0);
});

test('connector target and other hard constraints remain violations',t=>{
  const f=fixture(t),target=verify(f,{beforeProject:verifyProjectConstraints(f.before,f.circuit)});
  assert.equal(target.ok,true);
  const result=verifyIncrementalPlacementProject(f.before,f.after,f.circuit,'R2',{board:f.board,coordSources:f.coordSources,taskId:f.taskId});
  assert.equal(result.ok,false);assert.equal(pending(result).length,0);
  f.circuit.pcb.componentLayers={R1:2};const hard=verify(f);
  assert.equal(hard.ok,false);assert.ok(hard.violations.some(item=>item.rule==='COMPONENT_LAYER:R1'));
});

test('direction and expected footprint checks still reject while old default edge is recorded',t=>{
  for(const connector of [
    {ref:'R2',edge:'min-x',matingAxis:'in-plane',matingDirection:[1,0],orientationEvidence:'Explicit direction'},
    {ref:'R2',edge:'min-x',matingAxis:'z',expectedFootprint:'other-footprint'},
  ]){
    const f=fixture(t);f.circuit.pcb.connectors=[connector];const result=verify(f);
    assert.equal(result.ok,false);assert.ok(result.violations.some(item=>item.rule==='CONNECTOR_ORIENTATION:R2'));
  }
});

test('complete native snapshots reject any changed component, footprint, pad or pad-net record',t=>{
  for(const [name,change] of [
  ['component',f=>{main(f.after).recs.find(rec=>rec.type==='COMPONENT'&&rec.body.attrs?.Designator==='R2').body.custom='changed';}],
  ['footprint graphic',f=>{const component=main(f.after).recs.find(rec=>rec.type==='COMPONENT'&&rec.body.attrs?.Designator==='R2');
    const {footprint:fp}=nativeFootprintFor(f.after,component);
    fp.recs.push({type:'ATTR',id:'untouched-candidate-record',body:{note:'changed'},idParsed:'untouched-candidate-record'});}],
  ['pad',f=>{f.after.pads.find(pad=>pad.ref==='R2').net='changed';}],
  ['pad net',f=>{const component=main(f.after).recs.find(rec=>rec.type==='COMPONENT'&&rec.body.attrs?.Designator==='R2');
    main(f.after).recs.find(rec=>rec.type==='PAD_NET'&&rec.idParsed?.[1]===component.id).body.padNet='changed';}],
  ['moved',f=>{const node=nativePlacementNodes(f.after,f.circuit).find(item=>item.ref==='R2');
    f.after=predictPlacementGeometry(f.after,{R2:{x:node.x,y:node.y+1,rotation:0,layer:1}});}],
  ]){
    const f=fixture(t);f.after=structuredClone(f.after);change(f);
    const project=verifyProjectConstraints(f.after,f.circuit),beforeProject=verifyProjectConstraints(f.before,f.circuit);
    const result=verify(f,{project,beforeProject});
    assert.equal(result.ok,false,`${name}: ${JSON.stringify(result)}`);assert.equal(pending(result).length,0,name);
  }
});

test('duplicated, missing or changed project failures cannot masquerade as one unchanged edge failure',t=>{
  for(const mode of ['duplicate','new','changed']){
    const f=fixture(t),project=verifyProjectConstraints(f.after,f.circuit),beforeProject=verifyProjectConstraints(f.before,f.circuit);
    const check=project.checks.find(item=>item.rule==='CONNECTOR_EDGE:R2');
    if(mode==='duplicate')project.checks.push(structuredClone(check));
    if(mode==='new')beforeProject.checks=beforeProject.checks.filter(item=>item.rule!==check.rule);
    if(mode==='changed')beforeProject.checks.find(item=>item.rule===check.rule).distanceMil+=1;
    const result=verify(f,{project,beforeProject});assert.equal(result.ok,false);assert.equal(pending(result).length,0);
  }
});
