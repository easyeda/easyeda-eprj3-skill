import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {runAgentCommand} from '../../pcb-agent.mjs';
import {nativePcbGeometry} from '../../02-pcb-generator/assets/runtime/scripts/pcb-native-geometry.mjs';
import {nativeCopperOutline} from '../../02-pcb-generator/assets/runtime/scripts/pcb-copper-boundary.mjs';
import {parseSimpleOutline} from '../../02-pcb-generator/assets/runtime/scripts/pcb-simple-outline.mjs';
import {geometryHash,ensureTaskDirs,taskDirs,writeJson,writeState,readState} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {projectBranchConstraints,verifyProjectBranchLayout,projectBranchWorkflow,inspectProjectBranchSource,carryReviewedLayout} from '../../02-pcb-generator/assets/runtime/interactive/continuation.mjs';

const root=new URL('../fixtures/placement-native/concave-import-bootstrap/',import.meta.url);
function fixture(){
  const source=JSON.parse(fs.readFileSync(new URL('source-contract.json',root),'utf8'));
  const raw=nativePcbGeometry(new URL('PCB1.epcb2',root));
  const components=raw.docs.find(doc=>doc.docType==='PCB').recs.filter(row=>row.type==='COMPONENT');
  const board={copperLayers:2,outline:parseSimpleOutline(nativeCopperOutline(raw)),readIntegrity:{complete:true},
    lines:[],vias:[],pours:[],solidFills:[],components:components.map(row=>({componentId:row.id,ref:row.body.attrs.Designator,
      x:row.body.x,y:row.body.y,rotationDeg:row.body.angle??0,layerId:row.body.layerId,
      pads:raw.pads.filter(pad=>pad.ref===row.body.attrs.Designator).map(pad=>({padNumber:String(pad.num),net:pad.net,
        x:pad.rx??pad.x,y:pad.ry??pad.y,w:pad.hw*2,h:pad.hh*2,rotationDeg:pad.ang,layerId:pad.layer,through:pad.through,
        ...(pad.polygonPoints?{polygonPoints:pad.polygonPoints}:{})}))}))};
  const state={revision:9,status:'ACTIVE',geometryHash:geometryHash(board),coordSources:{R1:'agent_choice',R2:'generated_seed'},
    workflow:{stage:'ROUTING',reviewRequired:true,currentReview:{reviewId:'old'},routingApproval:{approved:true},
      continuationApproval:{approved:true},continuationSource:{constraints:{}}}};
  return {source,raw,board,state,constraints:{pcb:structuredClone(source.pcb)}};
}
const pair={name:'explicit-pair',positive:'$1N1',negative:'$1N2',
  positivePath:{source:'R1.2',target:'C1.1'},negativePath:{source:'R3.2',target:'C2.1'}};
const parameters={netRoles:{VIN_A:'power','$1N1':'clock'},powerNets:['VIN_A']};
const prepare=f=>projectBranchConstraints(f.constraints,parameters,f.source);

test('branch writes one consistent public and stored task declaration including authoring mode and changed constraints',async t=>{
  // No native project is present: this exercises task creation without starting EDA.
  const parentId='test-branch-declarations-'+process.pid,childId=parentId+'-child',dirs=ensureTaskDirs(parentId);
  const taskFile=path.resolve('tasks/agent',parentId+'.json'),childFile=path.resolve('tasks/agent',childId+'.json');
  t.after(()=>{
    for(const id of [parentId,childId])fs.rmSync(taskDirs(id).base,{recursive:true,force:true});
    for(const file of [taskFile,childFile,path.resolve('tasks/agent',childId+'-constraints.json')])if(fs.existsSync(file))fs.unlinkSync(file);
  });
  const netlist=path.join(dirs.base,'input.json'),constraints=path.join(dirs.base,'constraints.json');
  writeJson(netlist,{nets:[]});writeJson(constraints,{pcb:{layers:2}});
  const sha=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  writeJson(taskFile,{schema:'pcb-interactive-task/v1',taskId:parentId,mode:'interactive',
    source:path.resolve('05-tests/fixtures/eprj3/schematic-only-filter'),netlist,constraints,
    output:path.resolve('output'),layers:2,notes:'Synthetic branch declaration test'});
  writeState(parentId,{revision:1,status:'READY',attemptId:'attempt-0001',bindings:{netlistSha256:sha(netlist),constraintsSha256:sha(constraints)}});
  const branch=await runAgentCommand('branch',{task:taskFile,name:childId,'authoring-mode':'ai-single-object',
    'routing-params':JSON.stringify({finishing:{teardrops:true}})});
  assert.equal(branch.ok,true,JSON.stringify(branch));
  const stored=JSON.parse(fs.readFileSync(taskDirs(childId).taskFile,'utf8')),publicTask=JSON.parse(fs.readFileSync(childFile,'utf8'));
  assert.equal(stored._sourceTaskFile,childFile);delete stored._sourceTaskFile;assert.deepEqual(publicTask,stored);
  assert.equal(publicTask.authoringMode,'ai-single-object');assert.equal(readState(childId).authoringMode,'ai-single-object');
  assert.equal(publicTask.constraints,childId+'-constraints.json');
  assert.equal(JSON.parse(fs.readFileSync(path.resolve(path.dirname(childFile),publicTask.constraints),'utf8')).pcb.finishing.teardrops,true);
});
const connector=(ref,expectedFootprint)=>({ref,edge:'min-x',matingAxis:'z',expectedFootprint,
  orientationEvidence:'Source-bound mechanical drawing shows mating perpendicular to the PCB'});
function connectorFixture(){
  const source={components:[{ref:'USB1',role:'connector',footprintUuid:'usb-source-footprint'},
    {ref:'CN1',role:'connector',footprintUuid:'cn-source-footprint'}],
    nets:[{name:'GND',pins:['USB1.1','CN1.1']},{name:'DATA',pins:['USB1.2','CN1.2']}],pcb:{boardProfile:'general',layers:2}};
  return {source,constraints:{pcb:structuredClone(source.pcb)}};
}

test('project declaration branch rebuilds the project circuit without changing source identities or poses',()=>{
  const f=fixture(),before=JSON.stringify(f),p=prepare(f),proof=verifyProjectBranchLayout(f.state,f.board,f.raw,p);
  assert.equal(JSON.stringify(f),before);
  assert.deepEqual(p.circuit.components,f.source.components);assert.deepEqual(p.circuit.nets,f.source.nets);
  assert.deepEqual(p.constraints.pcb.positions,f.constraints.pcb.positions);
  assert.equal(p.required.roles.VIN_A.role,'power');assert.equal(p.required.roles['$1N1'].role,'clock');
  assert.equal(p.required.routeWidths.VIN_A,20);
  assert.equal(proof.status,'LAYOUT_REVIEW_REQUIRED');assert.equal(proof.sourceRevision,9);
  assert.deepEqual(proof.coordSources,f.state.coordSources);assert.match(proof.constraintsSha256,/^[a-f0-9]{64}$/);
});

test('project branch always clears all previous review and routing continuation approvals',()=>{
  const f=fixture(),old=JSON.stringify(f.state),workflow=projectBranchWorkflow(f.state);
  assert.equal(JSON.stringify(f.state),old);assert.equal(workflow.stage,'LAYOUT');assert.equal(workflow.reviewRequired,true);
  assert.equal(workflow.currentReview,null);assert.equal(workflow.routingApproval,null);
  assert.equal(workflow.lastInvalidatedReview,'old');assert.equal(workflow.continuationApproval,undefined);
  assert.equal(workflow.continuationSource,undefined);
  assert.throws(()=>carryReviewedLayout({...f.state,workflow},f.board,f.raw,f.raw,f.board,f.constraints,prepare(f).constraints),/父布局/);
});

function nominalThicknessFixture(f,totalMil=.8/.0254){
  const recs=f.raw.docs.find(doc=>doc.docType==='PCB').recs,physical=recs.filter(row=>row.type==='LAYER_PHYS');
  const layers=physical.map(row=>{
    const layerId=row.idParsed[1],definition=recs.find(item=>item.type==='LAYER'&&item.body.layerId===layerId).body;
    const kind=definition.layerType==='SUBSTRATE'?'dielectric':['TOP','BOTTOM','SIGNAL'].includes(definition.layerType)?'copper':'other';
    return {...definition,...row.body,layerId,kind};
  });
  const core=layers.find(layer=>layer.kind==='dielectric');
  core.thickness=totalMil-layers.filter(layer=>layer!==core).reduce((sum,layer)=>sum+layer.thickness,0);
  for(const row of physical)row.body.thickness=Math.round(layers.find(layer=>layer.layerId===row.idParsed[1]).thickness*1000)/1000;
  f.board.nativeStackup={source:'PCB_Layer.getStackup',unit:'mil',layers,totalThickness:layers.reduce((sum,layer)=>sum+layer.thickness,0)};
  f.state.geometryHash=geometryHash(f.board);
  return f;
}

test('a nominal thickness branch binds complete measured and saved layers before any new review may exist',()=>{
  const f=nominalThicknessFixture(fixture()),parameters={boardThickness:{unit:'mm',totalThickness:.8,basis:'all-physical-layers',source:'Explicit project nominal target'}};
  const prepared=projectBranchConstraints(f.constraints,parameters,f.source),proof=verifyProjectBranchLayout(f.state,f.board,f.raw,prepared);
  assert.equal(proof.boardThickness.ok,true);assert.equal(proof.boardThickness.checks[0].status,'PASS');
  assert.deepEqual(projectBranchWorkflow(f.state).currentReview,null);
  for(const wrong of [nominalThicknessFixture(fixture(),1.69/.0254),fixture()]){
    const candidate=projectBranchConstraints(wrong.constraints,parameters,wrong.source);
    assert.throws(()=>verifyProjectBranchLayout(wrong.state,wrong.board,wrong.raw,candidate),/nominal board thickness/);
  }
});

test('unknown keys, identity overrides, implicit routes and empty declarations are rejected',()=>{
  const f=fixture();
  for(const extra of [{},{positions:{}},{components:[]},{nets:[]},{layers:4},{priorityNets:['VIN_A']},
    {routeFirstNets:['VIN_A']},{groundPour:{}},{netRoles:{}},{netRoles:[]},{netRoles:{VIN_A:'supply'}},
    {netRoles:{MISSING:'power'}},{powerNets:[]},{powerNets:['MISSING']},{powerNets:['VIN_A','VIN_A']},
    {powerNets:[{name:'VIN_A',widthMil:0}]},{powerNets:[{name:'VIN_A',widthMil:20,skipChecks:true}]},
    {differentialPairs:[{...pair,skipChecks:true}]},{differentialPairs:[{...pair,positive:'missing'}]},
    {differentialPairs:[{...pair,positivePath:{source:'R1.2',target:'R3.2'}}]}])
    assert.throws(()=>projectBranchConstraints(f.constraints,extra,f.source),undefined,JSON.stringify(extra));
});

test('project parameters cannot be combined with approval carry or other branch parameter modes',()=>{
  const f=fixture();
  for(const key of ['from-layout','adopt-reviewed-layout','carry-layout','routing-params','repair-limits'])
    assert.throws(()=>projectBranchConstraints(f.constraints,parameters,f.source,{options:{[key]:true}}),/cannot carry/);
});

test('existing explicit electrical declarations cannot be weakened, replaced or dropped',()=>{
  const f=fixture();f.constraints.pcb.netRoles={VIN_A:'power'};f.constraints.pcb.powerNets=[{name:'VIN_A',widthMil:24}];
  f.constraints.pcb.differentialPairs=[{...pair,maxSkewMil:12}];
  assert.throws(()=>projectBranchConstraints(f.constraints,{netRoles:{VIN_A:'signal'}},f.source),/replace/);
  assert.throws(()=>projectBranchConstraints(f.constraints,{powerNets:[{name:'VIN_A',widthMil:8}]},f.source),/replace/);
  assert.throws(()=>projectBranchConstraints(f.constraints,{differentialPairs:[{...pair,maxSkewMil:1000}]},f.source),/replace/);
  const p=projectBranchConstraints(f.constraints,{netRoles:{VIN_A:'power'},powerNets:[{name:'VIN_A',widthMil:24}],differentialPairs:f.constraints.pcb.differentialPairs},f.source);
  assert.deepEqual(p.constraints,f.constraints);
});

test('native or observed copper, unsupported geometry, incomplete readback and stale state reject before copying',()=>{
  for(const mutate of [f=>{f.board.lines.push({net:'VIN_A'});},f=>{f.raw.lines.push({net:'VIN_A'});},
    f=>{f.board.vias.push({});},f=>{f.raw.vias.push({});},f=>{f.board.pours.push({});},f=>{f.raw.pours.push({});},
    f=>{f.board.solidFills.push({});},f=>{f.raw.solidFills.push({});},f=>{delete f.board.pours;},
    f=>{f.raw.unsupportedCopper=[{}];},f=>{f.board.readIntegrity.complete=false;},f=>{f.state.geometryHash='stale';},
    f=>{f.state.status='RECOVERY_REQUIRED';}]){
    const f=fixture();mutate(f);assert.throws(()=>verifyProjectBranchLayout(f.state,f.board,f.raw,prepare(f)));
  }
});

test('source component, device, footprint, unique identity, pad nets and native pose remain protected',()=>{
  for(const mutate of [f=>{f.source.components.pop();},f=>{f.source.components[0].uniqueId='wrong';},
    f=>{f.source.components[0].deviceUuid='wrong';},f=>{f.source.components[0].footprintUuid='wrong';},
    f=>{f.raw.pads[0].net='wrong';},f=>{f.board.components[0].componentId='wrong';},
    f=>{f.raw.docs.find(doc=>doc.docType==='PCB').recs.find(row=>row.type==='COMPONENT').body.x+=1;}]){
    const f=fixture();mutate(f);assert.throws(()=>verifyProjectBranchLayout(f.state,f.board,f.raw,prepare(f)));
  }
});

test('a missing component Footprint attribute resolves through its unique native device definition',()=>{
  const f=fixture(),component=f.source.components[0];
  const row=f.raw.docs.find(doc=>doc.docType==='PCB').recs.find(row=>row.type==='COMPONENT'&&row.body.attrs.Designator===component.ref);
  delete row.body.attrs.Footprint;
  const proof=verifyProjectBranchLayout(f.state,f.board,f.raw,prepare(f));
  assert.equal(proof.status,'LAYOUT_REVIEW_REQUIRED');
  assert.equal(row.body.attrs.Device,component.deviceUuid);
});

test('native device and footprint dependencies must exist uniquely for direct and indirect references',()=>{
  for(const indirect of [false,true])for(const mutation of ['missing-device','duplicate-device','duplicate-device-meta','missing-footprint','duplicate-footprint','missing-device-footprint','wrong-device-footprint']){
    const f=fixture(),component=f.source.components[0];
    const row=f.raw.docs.find(doc=>doc.docType==='PCB').recs.find(row=>row.type==='COMPONENT'&&row.body.attrs.Designator===component.ref);
    if(indirect)delete row.body.attrs.Footprint;
    const device=f.raw.docs.find(doc=>doc.docType==='DEVICE'&&doc.meta.uuid===component.deviceUuid);
    const footprint=f.raw.docs.find(doc=>doc.docType==='FOOTPRINT'&&doc.meta.uuid===component.footprintUuid);
    if(mutation==='missing-device')f.raw.docs=f.raw.docs.filter(doc=>doc!==device);
    if(mutation==='duplicate-device')f.raw.docs.push(structuredClone(device));
    if(mutation==='duplicate-device-meta')device.recs.push(structuredClone(device.recs.find(record=>record.type==='META')));
    if(mutation==='missing-footprint')f.raw.docs=f.raw.docs.filter(doc=>doc!==footprint);
    if(mutation==='duplicate-footprint')f.raw.docs.push(structuredClone(footprint));
    if(mutation==='missing-device-footprint')delete device.recs.find(record=>record.type==='META').body.attributes.Footprint;
    if(mutation==='wrong-device-footprint')device.recs.find(record=>record.type==='META').body.attributes.Footprint='wrong';
    // An explicit per-component footprint overrides the device default by design.
    if(!indirect&&['missing-device-footprint','wrong-device-footprint'].includes(mutation))
      assert.equal(verifyProjectBranchLayout(f.state,f.board,f.raw,prepare(f)).status,'LAYOUT_REVIEW_REQUIRED');
    else assert.throws(()=>verifyProjectBranchLayout(f.state,f.board,f.raw,prepare(f)),/device definition|footprint definition/,indirect+':'+mutation);
  }
});

test('explicit original two-layer choice survives a new differential declaration with pending electrical checks',()=>{
  const f=fixture(),p=projectBranchConstraints(f.constraints,{differentialPairs:[pair]},f.source,{layers:2});
  assert.equal(p.plan.layerPlan.selected,2);assert.equal(verifyProjectBranchLayout(f.state,f.board,f.raw,p).projectPlan.layerPlan.selected,2);
  assert.ok(p.plan.pending.some(row=>row.rule==='DIFF_SKEW'));assert.ok(p.plan.pending.some(row=>row.rule==='IMPEDANCE'));
  assert.equal(p.circuit.pcb.differentialPairs[0].widthMil,undefined);assert.equal(p.circuit.pcb.differentialPairs[0].maxSkewMil,undefined);
});

test('automatic planning cannot silently change the existing native copper layer count',()=>{
  const f=fixture(),p=projectBranchConstraints(f.constraints,{differentialPairs:[pair]},f.source,{layers:'auto'});
  assert.equal(p.plan.layerPlan.selected,4);
  assert.throws(()=>verifyProjectBranchLayout(f.state,f.board,f.raw,p),/copper layers/);
});

test('project circuit binds explicit task layers even when the stored constraints requested auto',()=>{
  const f=fixture();f.constraints.pcb.layers='auto';
  const p=projectBranchConstraints(f.constraints,{differentialPairs:[pair]},f.source,{layers:2});
  assert.equal(p.constraints.pcb.layers,'auto');assert.equal(p.circuit.pcb.layers,2);
  assert.equal(verifyProjectBranchLayout(f.state,f.board,f.raw,p).projectPlan.layerPlan.selected,2);
});

test('refining one connector retains every other inferred interface including USB',()=>{
  const f=connectorFixture(),before=JSON.stringify(f),cn=connector('CN1','cn-source-footprint');
  const p=projectBranchConstraints(f.constraints,{connectors:[cn]},f.source);
  assert.equal(JSON.stringify(f),before);
  assert.deepEqual(p.constraints.pcb.connectors,[{ref:'USB1',edge:'auto',inferred:true},cn]);
  assert.deepEqual(p.plan.connectors,p.constraints.pcb.connectors);
  assert.equal(p.circuit.components[1].footprintUuid,'cn-source-footprint');
});

test('new connector declarations require a unique source footprint and nonempty direction evidence',()=>{
  const f=connectorFixture(),cn=connector('CN1','cn-source-footprint');
  for(const connectors of [[],[null],[{...cn,ref:'MISSING'}],[{...cn,expectedFootprint:'wrong'}],
    [{...cn,expectedFootprint:undefined}],[{...cn,orientationEvidence:''}],[{...cn,orientationEvidence:'  '}],
    [cn,cn],[{...cn,skipChecks:true}],[{...cn,x:100}],[{...cn,matingDirection:[1,0]}],
    [{...cn,matingAxis:'other'}],[{...cn,edge:'middle'}],[{...cn,rotation:'0'}],
    [{...cn,signalPads:['1','1']}],[{...cn,signalPads:[1]}]])
    assert.throws(()=>projectBranchConstraints(f.constraints,{connectors},f.source),undefined,JSON.stringify(connectors));
  const duplicate=structuredClone(f.source);duplicate.components.push(duplicate.components[1]);
  assert.throws(()=>projectBranchConstraints(f.constraints,{connectors:[cn]},duplicate),/unique|duplicated/);
});

test('existing explicit connectors are immutable while remaining inferred interfaces can be refined',()=>{
  const f=connectorFixture(),cn=connector('CN1','cn-source-footprint');
  const first=projectBranchConstraints(f.constraints,{connectors:[cn]},f.source);
  assert.throws(()=>projectBranchConstraints(first.constraints,{connectors:[{...cn,edge:'min-y'}]},f.source),/replace/);
  const same=projectBranchConstraints(first.constraints,{connectors:[cn]},f.source);
  assert.deepEqual(same.constraints,first.constraints);
  const usb={...connector('USB1','usb-source-footprint'),matingAxis:'in-plane',matingDirection:[0,1]};
  const refined=projectBranchConstraints(first.constraints,{connectors:[usb]},f.source);
  assert.deepEqual(refined.constraints.pcb.connectors,[usb,cn]);
});

test('connector terminal declarations bind actual native pads even for perpendicular mating',()=>{
  const f=fixture(),r=f.source.components[0],declaration={...connector(r.ref,r.footprintUuid),signalPads:['1','2']};
  const p=projectBranchConstraints(f.constraints,{connectors:[declaration]},f.source);
  assert.equal(verifyProjectBranchLayout(f.state,f.board,f.raw,p).status,'LAYOUT_REVIEW_REQUIRED');
  const bad=projectBranchConstraints(f.constraints,{connectors:[{...declaration,signalPads:['missing']}]},f.source);
  assert.throws(()=>verifyProjectBranchLayout(f.state,f.board,f.raw,bad),/native terminal pads/);
});

test('project branch writer closes before returning a successful source proof',async()=>{
  const order=[];
  const operations=Object.fromEntries(['open','save','inspect','close'].map(name=>[name,async()=>{
    order.push(name);return name==='inspect'?{schema:'proof'}:{ok:true};
  }]));
  assert.deepEqual(await inspectProjectBranchSource(operations),{schema:'proof',writerClose:{ok:true}});
  assert.deepEqual(order,['open','save','inspect','close']);
});

test('project branch closes a partly opened writer when readiness, save or native inspection fails',async()=>{
  for(const [failed,mode] of [['open','false'],['open','throw'],['save','false'],['save','throw'],['inspect','throw']]){
    const order=[],original=new Error(failed+' failed');
    const operations=Object.fromEntries(['open','save','inspect','close'].map(name=>[name,async()=>{
      order.push(name);
      if(name===failed){if(mode==='throw')throw original;return {ok:false};}
      return {ok:true};
    }]));
    await assert.rejects(inspectProjectBranchSource(operations),mode==='throw'?error=>error===original:/Cannot open|Cannot save/);
    const visited=['open','save','inspect'].slice(0,['open','save','inspect'].indexOf(failed)+1);
    assert.deepEqual(order,[...visited,'close']);
  }
});

test('unconfirmed or throwing writer closure always prohibits project copying and requires recovery',async()=>{
  for(const priorFailure of [false,true])for(const closeFailure of ['false','throw']){
    const original=new Error('native inspection failed');
    const operations={open:async()=>({ok:true}),save:async()=>({ok:true}),inspect:async()=>{if(priorFailure)throw original;return {};},
      close:async()=>{if(closeFailure==='throw')throw Error('close failed');return {ok:false};}};
    await assert.rejects(inspectProjectBranchSource(operations),error=>error.code==='RECOVERY_REQUIRED'
      &&(!priorFailure||error.detail.originalError===original.message));
  }
});
