import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {buildGroundViaFillPlan,buildGroundPlan,verifyGroundAccessRepair,loadGroundPlan} from '../../02-pcb-generator/assets/runtime/interactive/ground.mjs';
import {buildGroundBridgePlan} from '../../02-pcb-generator/assets/runtime/interactive/ground-bridges.mjs';
import {verifyGroundRepairReplay,verifyGroundRepairHistory} from '../../02-pcb-generator/assets/runtime/interactive/ground-replay.mjs';
import {nativeMatchesBoard,assertFinishFillHistory,verifyFinish,buildFinishPlan} from '../../02-pcb-generator/assets/runtime/interactive/finishing.mjs';
import {verifyOutcome,executeAction} from '../../02-pcb-generator/assets/runtime/interactive/executor.mjs';
import {unaffectedObjectsMatch} from '../../02-pcb-generator/assets/runtime/interactive/recovery.mjs';
import {groundBindingFixture} from './ground-binding-fixture.mjs';
import {sha256,stableStringify,actionRequestHash} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import {physicalHash,geometryHash,ensureTaskDirs,writeState,writeJson} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {writeSession} from '../../02-pcb-generator/assets/runtime/interactive/session.mjs';
import {withCliTransport} from '../../02-pcb-generator/assets/runtime/workflow/lib/lceda.mjs';
import {projectCircuit} from '../../02-pcb-generator/assets/runtime/interactive/layout.mjs';
import {nativeRecords} from '../../02-pcb-generator/assets/runtime/scripts/pcb-native-geometry.mjs';

const outline=[0,0,'L',1000,0,1000,1000,0,1000,0,0];
const constraints={pcb:{layers:2,gndByPour:true,groundNets:['RETURN'],signalWidthMil:8,clearanceMil:6,edgeClearanceMil:12,
  finishing:{teardrops:true,maxFills:512},
  outline,groundAccess:false,groundPour:{net:'RETURN',layers:[1,2],insetMil:20,viaDiameterMil:24,viaHoleMil:12.1,
    accessWidthMil:8,accessVias:'none',minExtensionMil:24,maxExtensionMil:80,stepMil:8}}};
const viaAccess=[{key:'service-return',fromId:'pad',x:300,y:200,layerId:1,widthMil:8}];
const digest=x=>sha256(stableStringify(x));
const rehash=p=>{delete p.planHash;p.planHash=digest(p);return p;};
function fixture(){return {copperLayers:2,readIntegrity:{complete:true},components:[{componentId:'part',ref:'A',x:200,y:200,rotationDeg:0,layerId:1,
  pads:[{id:'pad',padNumber:'1',net:'RETURN',x:200,y:200,w:30,h:30,hw:15,hh:15,rotationDeg:0,layerId:1,through:false}]}],
  outline:{path:outline},nativeGroundRules:{defaultsOnly:true,copperClearanceMil:10},
  nativeHoleRules:{supported:true,holeClearanceMil:12},
  nativeViaRules:{supported:true,diameterMinMil:20,diameterMaxMil:40,holeMinMil:12,holeMaxMil:20},
  footprintBoundaries:{ok:true,unit:'mil',items:[],regions:[]},lines:[],vias:[],solidFills:[],
  pours:[1,2].map(layerId=>({id:'pour'+layerId,net:'RETURN',layerId,fillCount:1,fillMethod:'solid',preserveSilos:false,
    polygon:[20,20,'L',980,20,980,980,20,980,20,20]}))};}
function make(board=fixture(),sites=viaAccess,c=constraints,extra={}){
  const {rules,raw}=groundBindingFixture(board,c);
  return buildGroundViaFillPlan(board,c,{taskId:'explicit-ground',revision:4,net:'RETURN',viaAccess:sites,rules,sourceSha256:digest(raw),...extra});
}
function after(board,plan){return {...structuredClone(board),
  vias:[...structuredClone(board.vias),...plan.vias.map((v,i)=>({...v,id:'added-via-'+i}))],
  solidFills:[...structuredClone(board.solidFills),...plan.fills.map((f,i)=>({id:'added-fill-'+i,net:f.net,layerId:f.layerId,polygon:f.polygon,fillMode:0,widthMil:.2}))]};}
function task(t){const taskId='test-ground-via-fill-'+process.pid+'-'+Math.random().toString(16).slice(2),d=ensureTaskDirs(taskId);
  t.after(()=>{const target=path.resolve(d.base),root=path.resolve('runtime/interactive')+path.sep;
    if(!target.startsWith(root))throw Error('unsafe test cleanup');fs.rmSync(target,{recursive:true,force:true});});return {taskId,d};}

test('explicit ground vias use actual pad anchors and native dimensions while automatic access stays disabled',()=>{
  const b=fixture(),original=stableStringify({b,constraints}),p=make(b);
  assert.equal(p.accessMode,'anchored-ground-via-fill');assert.equal(p.vias.length,1);assert.equal(p.fills.length,1);
  assert.deepEqual(p.accessLines,[]);assert.equal(p.vias[0].holeMil,12.1);assert.equal(p.vias[0].diameterMil,24);
  assert.equal(make(b).planHash,p.planHash);assert.equal(stableStringify({b,constraints}),original);
  assert.equal(verifyGroundAccessRepair(b,after(b,p),p).ok,true);
  const renamed=structuredClone(b),c=structuredClone(constraints);renamed.components[0].ref='JX';renamed.components[0].pads[0].net='G_RETURN';
  c.pcb.groundNets=['G_RETURN'];c.pcb.groundPour.net='G_RETURN';renamed.pours.forEach(x=>x.net='G_RETURN');
  assert.equal(make(renamed,viaAccess,c,{net:'G_RETURN'}).vias[0].net,'G_RETURN');
});
test('explicit smaller barrel retains declared drill and native limits with exact readback and replay',t=>{
  const sites=[{...viaAccess[0],diameterMil:20,holeMil:12.1}],b=fixture(),p=make(b,sites);
  assert.equal(p.vias[0].diameterMil,20);assert.equal(p.vias[0].holeMil,12.1);
  assert.equal(verifyGroundAccessRepair(b,after(b,p),p).ok,true);
  const a=after(b,p);a.vias[0].diameterMil=24;assert.equal(verifyGroundAccessRepair(b,a,p).ok,false);
  for(const size of [{diameterMil:19},{diameterMil:25},{diameterMil:NaN},{holeMil:12},{diameterMil:18}])
    assert.throws(()=>make(b,[{...sites[0],...size}]));
  const f=replayFixture(t,{diameterMil:20});assert.equal(f.run().status,'PASS',f.run().reason);
  f.evidence['before.json'].groundPlan.viaAccess[0].diameterMil=24;assert.equal(f.run().status,'NOT_VERIFIED');
});

test('explicit via paths survive renaming, rotation and history replay without skipping any FILL',t=>{
  const b=fixture(),sites=[{...viaAccess[0],path:[[200,200],[200,240],[220,260],[280,260],[300,240],[300,200]]}];
  b.lines.push({id:'wall',net:'OTHER',layerId:1,x1:250,y1:180,x2:250,y2:220,widthMil:8});
  assert.throws(()=>make(b),/clearance/);
  const p=make(b,sites),a=after(b,p);assert.equal(p.fills.length,5);
  assert.equal(verifyGroundAccessRepair(b,a,p).ok,true);a.solidFills.pop();
  assert.equal(verifyGroundAccessRepair(b,a,p).ok,false);
  const c=structuredClone(constraints),renamed=fixture();renamed.components[0].ref='UNRELATED';
  renamed.components[0].rotationDeg=90;renamed.components[0].pads[0].rotationDeg=90;
  renamed.components[0].pads[0].net='CHASSIS';c.pcb.groundNets=['CHASSIS'];c.pcb.groundPour.net='CHASSIS';
  renamed.pours.forEach(x=>x.net='CHASSIS');
  const rotated=[{...viaAccess[0],x:200,y:300,path:sites[0].path.map(([x,y])=>[400-y,x])}];
  assert.equal(make(renamed,rotated,c,{net:'CHASSIS'}).fills.length,5);
  const f=replayFixture(t,{path:sites[0].path});assert.equal(f.run().status,'PASS',f.run().reason);
  f.evidence['before.json'].groundPlan.viaAccess[0].path[1][0]++;
  assert.equal(f.run().status,'NOT_VERIFIED');
  const continuous=make(b,[{...sites[0],continuous:true}]);
  assert.equal(continuous.fills.length,1);
  assert.equal(verifyGroundAccessRepair(b,after(b,continuous),continuous).ok,true);
  const replay=replayFixture(t,{path:sites[0].path,continuous:true});
  assert.equal(replay.run().status,'PASS',replay.run().reason);
  const bridgeReplay=replayFixture(t,{bridgeOnly:true,path:sites[0].path,continuous:true});
  assert.equal(bridgeReplay.run().status,'PASS',bridgeReplay.run().reason);
  delete bridgeReplay.evidence['before.json'].groundSourceBefore;
  assert.equal(bridgeReplay.run().status,'NOT_VERIFIED');
});

test('explicit sites reject malformed, ambiguous, off-net, stale, obstructed and excessive scope',()=>{
  for(const sites of [[],Array(9).fill(viaAccess[0]),[...viaAccess,...viaAccess],
    [{...viaAccess[0],fromId:'absent'}],[{...viaAccess[0],fromId:4}],[{...viaAccess[0],layerId:2}],[{...viaAccess[0],widthMil:7}],
    [{...viaAccess[0],widthMil:9}],[{...viaAccess[0],key:'bad key'}],[{...viaAccess[0],extra:true}],
    [{...viaAccess[0],x:NaN}],[{...viaAccess[0],x:200}],[{...viaAccess[0],x:15}]])assert.throws(()=>make(fixture(),sites));
  for(const change of [b=>b.components[0].pads[0].net='OTHER',b=>b.components[0].pads[0].through=true,
    b=>b.components[0].pads.push({...b.components[0].pads[0]}),b=>delete b.readIntegrity,
    b=>delete b.nativeHoleRules,b=>b.nativeHoleRules.supported=false,b=>b.nativeViaRules.holeMinMil=13,
    b=>b.nativeGroundRules.defaultsOnly=false,
    b=>b.vias.push({id:'obstacle',net:'OTHER',x:330,y:200,diameterMil:24,holeMil:12.1}),
    b=>b.vias.push({id:'drill-conflict',net:'RETURN',x:320,y:200,diameterMil:24,holeMil:12.1}),
    b=>b.lines.push({id:'wall',net:'OTHER',layerId:2,x1:300,y1:150,x2:300,y2:250,widthMil:8}),
    b=>b.lines.push(...[1,2].map(layerId=>({id:'landing-wall-'+layerId,net:'OTHER',layerId,x1:325,y1:150,x2:325,y2:250,widthMil:8}))),
    b=>b.solidFills.push({id:'wall',net:'OTHER',layerId:1,widthMil:.2,fillMode:0,polygon:[245,150,'L',255,150,255,250,245,250,245,150]})]){
    const b=fixture();change(b);assert.throws(()=>make(b),undefined,String(change));
  }
  const b=fixture(),binding=groundBindingFixture(b,constraints);
  assert.throws(()=>buildGroundViaFillPlan(b,constraints,{net:'RETURN',viaAccess,sourceSha256:digest(binding.raw)}),/native size, hole/);
  assert.throws(()=>make(b,viaAccess,constraints,{sourceSha256:'unbound'}),/source binding/);
  const stale=structuredClone(binding.rules);b.components[0].x++;
  assert.throws(()=>make(b,viaAccess,constraints,{rules:stale}),/native size, hole/);
});

test('readback preserves all prior objects and matches added vias and FILLs exactly once',()=>{
  const b=fixture(),p=make(b),a=after(b,p);
  assert.equal(verifyOutcome(b,a,{action:'repair_ground_access'},{groundPlan:p,groundRebuilt:true}).ok,true);
  assert.equal(verifyOutcome(b,a,{action:'repair_ground_access'},{groundPlan:p}).ok,false);
  assert.equal(unaffectedObjectsMatch(b,a,{action:'repair_ground_access'},{groundPlan:p}),false);
  assert.equal(unaffectedObjectsMatch(b,a,{action:'repair_ground_access'},{groundPlan:p,groundRebuilt:true}),true);
  const partial=structuredClone(a);partial.solidFills=[];
  assert.equal(unaffectedObjectsMatch(b,partial,{action:'repair_ground_access'},{groundPlan:p,groundRebuilt:true}),false);
  for(const mutate of [x=>x.vias[0].diameterMil+=.1,x=>x.vias[0].holeMil+=.1,x=>x.vias[0].x+=.001,
    x=>x.vias[0].id='',x=>x.vias[0].net='OTHER',x=>x.vias.pop(),x=>x.vias.push({...x.vias[0],id:'extra'}),
    x=>x.solidFills.pop(),x=>x.solidFills[0].id='',x=>x.solidFills[0].polygon[0]++,
    x=>x.components[0].rotationDeg=90,x=>x.components[0].pads[0].net='OTHER',
    x=>x.pours[0].polygon[0]++,x=>x.pours[0].fillCount=0,x=>delete x.readIntegrity,
    x=>x.nativeHoleRules.holeClearanceMil++,x=>x.nativeViaRules.holeMinMil++,
    x=>x.lines.push({id:'extra',net:'RETURN',layerId:1,x1:200,y1:200,x2:300,y2:200,widthMil:8})]){
    const changed=structuredClone(a);mutate(changed);assert.equal(verifyGroundAccessRepair(b,changed,p).ok,false);
  }
});

test('native dispatch records partial writes and rebuild failures without retries or deletion',async()=>{
  const run=new (Object.getPrototypeOf(async function(){}).constructor)('__CLI__','eda','setTimeout',fs.readFileSync('02-pcb-generator/assets/runtime/interactive/code/agent-act.js','utf8'));
  for(const mode of ['success','fill-failure','rebuild-failure']){
    const p=make(),events=[],receipts=[],vias=[],fills=[],primitive=id=>({getState_PrimitiveId:()=>id,getState_Net:()=> 'RETURN'});
    const pours=[1,2].map(i=>({rebuildCopperRegion:async()=>{events.push('rebuild'+i);if(mode==='rebuild-failure')throw Error('failed rebuild');return {getState_PourFills:()=>[{}]};}}));
    const eda={dmt_Project:{getCurrentProjectInfo:async()=>({data:[{pcb:{uuid:'pcb'}}]})},dmt_EditorControl:{openDocument:async()=>true},
      pcb_PrimitiveComponent:{getAll:async()=>[primitive('part')]},pcb_PrimitiveLine:{getAll:async()=>[]},
      pcb_PrimitiveVia:{getAll:async()=>vias,create:async(...args)=>{events.push('via');assert.deepEqual(args,['RETURN',300,200,12.1,24,0]);const v=primitive('new-via');vias.push(v);return v;},delete:async()=>{events.push('DELETE');}},
      pcb_MathPolygon:{createPolygon:x=>x},pcb_PrimitiveFill:{create:async(...args)=>{events.push('fill');assert.deepEqual(args,[1,p.fills[0].polygon,'RETURN',0,.2,false]);if(mode==='fill-failure')throw Error('failed fill');const f=primitive('new-fill');fills.push(f);return f;}},
      pcb_PrimitivePour:{getAll:async()=>pours},sys_FileSystem:{saveFileToFileSystem:async(file,blob)=>{receipts.push(JSON.parse(await blob.text()));return true;}}};
    const out=await run({args:{action:'repair_ground_access',groundPlan:p,execution:{finishedPath:'finished.json'}}},eda,resolve=>resolve());
    assert.equal(out.ok,mode==='success');assert.equal(receipts[0].finished,true);assert.equal(receipts[0].groundRebuilt,mode==='success');
    assert.deepEqual(events.slice(0,2),['via','fill']);assert.equal(events.filter(x=>x==='via').length,1);assert.equal(events.includes('DELETE'),false);
    assert.equal(out.created.filter(x=>x.kind==='via').length,1);if(mode==='fill-failure')assert.equal(out.partialAfter.counts.vias,1);
  }
});

function replayFixture(t,{bridgeOnly=false,signal=false,path:accessPath,diameterMil,continuous}={}){
  const {taskId,d}=task(t),b=fixture();
  if(signal){
    b.components.push({componentId:'signal-part',ref:'SIG',x:600,y:600,rotationDeg:0,layerId:1,pads:[
      {id:'signal-pad',padNumber:'1',net:'SIGNAL',x:600,y:600,w:30,h:30,hw:15,hh:15,rotationDeg:0,layerId:1,through:false}]});
    b.components.push({componentId:'signal-other',ref:'SIG_OTHER',x:750,y:600,rotationDeg:0,layerId:1,pads:[
      {id:'other-pad',padNumber:'1',net:'SIGNAL',x:750,y:600,w:30,h:30,hw:15,hh:15,rotationDeg:0,layerId:1,through:false}]});
    b.lines.push({id:'signal-line',net:'SIGNAL',layerId:1,x1:600,y1:600,x2:750,y2:600,widthMil:8});
  }
  const base={...structuredClone(b),pours:[]};
  const initial=buildGroundPlan(base,constraints,{taskId,revision:1,net:'RETURN'});
  b.pours.forEach(x=>x.polygon=[initial.polygon]);
  const {raw,circuit}=groundBindingFixture(b,constraints);
  raw.ok=true;raw.invalid=[];raw.unsupportedCopper=[];raw.tears=[];raw.copperLayers=[1,2];
  raw.lines=b.lines.map(l=>({id:l.id,net:l.net,layer:l.layerId,x1:l.x1,y1:l.y1,x2:l.x2,y2:l.y2,w:l.widthMil}));
  raw.solidFills=[];raw.pours=b.pours.map(p=>({id:p.id,netName:p.net,layerId:p.layerId}));
  writeJson(path.join(d.evidenceDir,'source-contract.json'),circuit);
  const boundCircuit=projectCircuit(taskId,constraints);
  let p;
  if(bridgeOnly){b.vias.push({id:'existing-via',net:'RETURN',x:300,y:200,diameterMil:24,holeMil:12.1});
    raw.vias=b.vias.map(v=>({id:v.id,net:v.net,x:v.x,y:v.y,diameter:v.diameterMil,holeDiameter:v.holeMil}));
    p=buildGroundBridgePlan(b,constraints,{taskId,revision:4,net:'RETURN',sourceSha256:digest(raw),rules:groundBindingFixture(b,constraints).rules,
      bridges:[{fromId:'pad',toId:'existing-via',layerId:1,widthMil:8,...(accessPath?{path:accessPath}:{}),...(continuous?{continuous:true}:{})}]});
    // The initial proof must own every existing ground via.
    initial.vias=[{net:'RETURN',x:300,y:200,diameterMil:24,holeMil:12.1}];rehash(initial);
  }else p=make(b,[{...viaAccess[0],...(accessPath?{path:accessPath}:{}),...(diameterMil?{diameterMil}:{}),...(continuous?{continuous:true}:{})}],constraints,{taskId,sourceSha256:digest(raw)});
  const a=after(b,p),request={taskId,operationId:'repair-1',action:'repair_ground_access',observedRevision:4,parameters:{planHash:p.planHash}};
  const requestHash=actionRequestHash(request),before={request,board:b,constraints,groundPlan:p,groundSourceBefore:raw,groundCircuit:boundCircuit};
  const act={request,act:{ok:true,groundRebuilt:true},verify:{ok:true},afterBoard:a};
  const records=[{kind:'commit',action:'apply_pours',committedRevision:2,diff:{planHash:initial.planHash}},
    {kind:'prepare',operationId:request.operationId,requestHash,observedRevision:4,beforePhysicalHash:physicalHash(b),beforeEvidence:'before.json'},
    {kind:'commit',action:'repair_ground_access',operationId:request.operationId,requestHash,committedRevision:5,afterPhysicalHash:physicalHash(a),evidence:'after.json'}];
  const evidence={'before.json':before,'after.json':act};
  return {taskId,d,b,a,p,initial,records,evidence,raw,run:(board=a,drc={checked:true,total:0},consistent=true)=>
    verifyGroundRepairReplay(taskId,board,constraints,initial,drc,consistent,{records,readEvidence:name=>evidence[name]})};
}

test('cold replay requires exact native source, circuit, plan, committed after-image and current clean DRC',t=>{
  const f=replayFixture(t);assert.equal(nativeMatchesBoard(f.raw,f.b),true);
  const proof=f.run();assert.equal(proof.status,'PASS',proof.reason);assert.equal(proof.appliedPlanHashes.length,2);
  assert.equal(f.run(f.a,{checked:true,total:1}).status,'NOT_VERIFIED');assert.equal(f.run(f.a,{checked:false,total:0}).status,'NOT_VERIFIED');
  assert.equal(f.run(f.a,{checked:true,total:0},false).status,'NOT_VERIFIED');
  for(const mutate of [x=>delete x.evidence['after.json'].afterBoard,x=>x.evidence['after.json'].act.ok=false,
    x=>delete x.evidence['after.json'].act.groundRebuilt,
    x=>x.evidence['before.json'].groundCircuit.components[0].ref='injected',
    x=>x.evidence['before.json'].groundSourceBefore.pads[0].net='OTHER',
    x=>x.evidence['before.json'].groundPlan.vias[0].diameterMil++,
    x=>x.records[1].beforePhysicalHash='0'.repeat(64),x=>x.records[2].afterPhysicalHash='0'.repeat(64),
    x=>x.records.splice(1,1),x=>x.records.push({...x.records[2]}),
    x=>x.records.push({kind:'undo',committedRevision:6}),x=>x.initial.planHash='0'.repeat(64),
    x=>x.records[0].diff.planHash='0'.repeat(64)]){
    const g=replayFixture(t);mutate(g);assert.equal(g.run().status,'NOT_VERIFIED');
  }
  const changed=structuredClone(f.a);changed.vias[0].holeMil+=.1;assert.equal(f.run(changed).status,'NOT_VERIFIED');
});

test('recovered cold replay requires the bound successful renderer completion receipt',t=>{
  const f=replayFixture(t),prep=f.records[1],commit=f.records[2],act=f.evidence['after.json'];
  prep.dispatchId='dispatch-1';commit.recovered=true;
  assert.equal(f.run().status,'NOT_VERIFIED');
  act.executionReceipt={finished:true,ok:true,taskId:f.taskId,requestHash:commit.requestHash,dispatchId:prep.dispatchId,groundRebuilt:true};
  assert.equal(f.run().status,'PASS');act.executionReceipt.dispatchId='other';assert.equal(f.run().status,'NOT_VERIFIED');
});

test('ordinary bridge-only repairs also replay against initial ground proof',t=>{
  const f=replayFixture(t,{bridgeOnly:true}),proof=f.run();assert.equal(proof.status,'PASS',proof.reason);
});

test('owned ground repair FILLs permit checked finishing without claiming cold connectivity',t=>{
  const f=replayFixture(t),options={initial:f.initial,records:f.records,readEvidence:name=>f.evidence[name]};
  writeState(f.taskId,{status:'ACTIVE',revision:5});
  const history=verifyGroundRepairHistory(f.taskId,f.a,constraints,options);
  assert.equal(history.status,'PASS',history.reason);assert.equal(history.groundConnectivity,'NOT_VERIFIED');
  assert.equal(assertFinishFillHistory(f.taskId,f.a,constraints,options).status,'PASS');
  const changed=structuredClone(f.a);changed.solidFills.push({...changed.solidFills[0],id:'unowned'});
  assert.throws(()=>assertFinishFillHistory(f.taskId,changed,constraints,options),/ownership/);
  writeState(f.taskId,{status:'ACTIVE',revision:5,reconstruction:{sha256:'retained'}});
  assert.throws(()=>assertFinishFillHistory(f.taskId,f.a,constraints,options),/Reconstructed/);
});

test('finish planning and controlled execution preserve replayed ground FILLs in native proof',async t=>{
  const f=replayFixture(t,{signal:true}),root=path.join(f.d.base,'synthetic-project'),pcbDir=path.join(root,'pcb');fs.mkdirSync(pcbDir,{recursive:true});
  const project=path.join(root,'synthetic.eprj3');
  writeJson(project,{profile:{schematics:{sch:{uuid:'sch'}},boards:{board:{uuid:'board'}},pcbs:{pcb:{uuid:'pcb'}}}});
  const docs=structuredClone(f.raw.docs),main=docs.find(d=>d.docType==='PCB');main.meta={docType:'PCB',uuid:'pcb'};
  main.recs.push(...[1,2].map(layerId=>({type:'LAYER',id:'layer'+layerId,body:{layerId,layerType:layerId===1?'TOP':'BOTTOM',use:true}})),
    {type:'POLY',id:'outline',body:{layerId:11,path:outline}},
    ...f.a.lines.map(l=>({type:'LINE',id:l.id,body:{netName:l.net,layerId:l.layerId,startX:l.x1,startY:l.y1,endX:l.x2,endY:l.y2,width:l.widthMil}})),
    ...f.a.vias.map(v=>({type:'VIA',id:v.id,body:{netName:v.net,centerX:v.x,centerY:v.y,viaDiameter:v.diameterMil,holeDiameter:v.holeMil}})),
    ...f.a.solidFills.map(v=>({type:'FILL',id:v.id,body:{netName:v.net,layerId:v.layerId,fillStyle:'SOLID',path:v.polygon}})),
    ...f.a.pours.map(v=>({type:'POUR',id:v.id,body:{netName:v.net,layerId:v.layerId}})));
  for(const doc of docs.filter(d=>d.docType==='FOOTPRINT'))for(const p of doc.recs.filter(r=>r.type==='PAD')){
    const component=main.recs.find(r=>r.type==='COMPONENT'&&r.body.attrs.Footprint===doc.meta.uuid),part=f.a.components.find(c=>c.componentId===component.id);
    p.body.netName=part.pads.find(x=>String(x.padNumber)===String(p.body.num)).net;
  }
  const record=(type,id,body)=>JSON.stringify({type,id})+'||'+JSON.stringify(body)+'|'+String.fromCharCode(10);
  const file=path.join(pcbDir,'synthetic.epcb2');
  fs.writeFileSync(file,docs.map((d,i)=>record('DOCHEAD','doc'+i,{...d.meta,docType:d.docType})+d.recs.map(r=>record(r.type,r.id,r.body)).join('')).join(''));
  const parsed=nativeRecords(fs.readFileSync(file,'utf8'));assert.equal(parsed.ok,true,JSON.stringify(parsed.invalid));
  writeState(f.taskId,{status:'ACTIVE',revision:5,attemptId:'synthetic-attempt',geometryHash:geometryHash(f.a),counts:{},bindings:{projectPath:project,targetDir:root}});
  fs.writeFileSync(f.d.operationsFile,f.records.map(r=>JSON.stringify(r)).join(String.fromCharCode(10))+String.fromCharCode(10));
  for(const [name,evidence] of Object.entries(f.evidence))writeJson(path.join(f.d.evidenceDir,name),evidence);
  writeJson(path.join(f.d.candidatesDir,'ground-'+f.initial.planHash+'.json'),f.initial);
  const plan=buildFinishPlan(f.taskId,f.a,constraints);
  assert.ok(plan.tears.length>0);assert.equal(plan.quantizedProof.status,'PASS');
  assert.deepEqual(plan.preservedFills,f.a.solidFills);assert.equal(plan.preservedFillHistory.groundConnectivity,'NOT_VERIFIED');
  let actual=structuredClone(f.a),writes=0;writeSession(f.taskId,{sessionId:'synthetic-only'});
  const transport={execute:async args=>{
    const code=args[args.indexOf('--code-file')+1];
    if(code.endsWith('agent-observe.js'))return {ok:true,value:{ok:true,...structuredClone(actual)}};
    if(code.endsWith('agent-save.js'))return {ok:true,value:{ok:true}};
    assert.ok(code.endsWith('agent-act.js'),'only synthetic source and transport are permitted');
    const arg=JSON.parse(args[args.indexOf('--args')+1]),payload=JSON.parse(fs.readFileSync(arg.__argsFile,'utf8'));
    assert.equal(payload.action,'finish_copper');writes++;
    const added=payload.finishPlan.tears.map((t,i)=>({id:'synthetic-tear-'+i,net:t.net,layerId:t.layer,polygon:t.path,fillMode:0,widthMil:.2}));
    actual.solidFills.push(...added);
    main.recs.push(...added.map(v=>({type:'FILL',id:v.id,body:{netName:v.net,layerId:v.layerId,fillStyle:'SOLID',path:v.polygon}})));
    fs.writeFileSync(file,docs.map((d,i)=>record('DOCHEAD','doc'+i,{...d.meta,docType:d.docType})+d.recs.map(r=>record(r.type,r.id,r.body)).join('')).join(''));
    return {ok:true,value:{ok:true,groundRebuilt:true}};
  }};
  const request={taskId:f.taskId,operationId:'synthetic-finish',attemptId:'synthetic-attempt',observedRevision:5,action:'finish_copper',parameters:{unit:'mil'}};
  const result=await withCliTransport(transport,()=>executeAction(f.taskId,request,{constraints}));
  assert.equal(result.ok,true,JSON.stringify(result));assert.equal(result.revision,6);assert.equal(writes,1);
  assert.deepEqual(actual.solidFills.slice(0,f.a.solidFills.length),f.a.solidFills);
  const cold=verifyGroundRepairReplay(f.taskId,actual,constraints,f.initial,{checked:true,total:0},true);
  assert.equal(cold.status,'PASS',cold.reason);
  const rounded=structuredClone(actual);rounded.solidFills.at(-1).polygon[0]+=.00001;
  assert.equal(verifyGroundRepairReplay(f.taskId,rounded,constraints,f.initial,{checked:true,total:0},true).status,'PASS');
  rounded.solidFills.at(-1).polygon[0]+=.001;
  assert.equal(verifyGroundRepairReplay(f.taskId,rounded,constraints,f.initial,{checked:true,total:0},true).status,'NOT_VERIFIED');
});

test('repair then finishing preserves each ground FILL and replays current cold proof',t=>{
  const f=replayFixture(t),prior=structuredClone(f.a),tear={net:'SIGNAL',layer:1,path:[600,600,'L',620,604,620,596,600,600]};
  const plan=rehash({schema:'pcb-interactive-finish-plan/v1',taskId:f.taskId,revision:5,physicalHash:physicalHash(prior),
    constraintsHash:digest(constraints),tears:[tear],preservedFills:structuredClone(prior.solidFills)});
  const final={...structuredClone(prior),solidFills:[...structuredClone(prior.solidFills),{id:'tear',net:tear.net,layerId:tear.layer,polygon:tear.path,fillMode:0,widthMil:.2}]};
  const request={taskId:f.taskId,operationId:'finish-1',action:'finish_copper',observedRevision:5,parameters:{unit:'mil'}},requestHash=actionRequestHash(request);
  f.evidence['before-finish.json']={request,board:prior,constraints,finishPlan:plan};
  f.evidence['after-finish.json']={request,act:{ok:true,groundRebuilt:true},verify:verifyFinish(prior,final,plan),afterBoard:final};
  f.records.push({kind:'prepare',operationId:request.operationId,requestHash,dispatchId:'finish-dispatch',observedRevision:5,beforePhysicalHash:physicalHash(prior),beforeEvidence:'before-finish.json'},
    {kind:'commit',action:'finish_copper',operationId:request.operationId,requestHash,committedRevision:6,afterPhysicalHash:physicalHash(final),evidence:'after-finish.json'});
  assert.equal(f.run(final).status,'PASS',f.run(final).reason);
  assert.equal(verifyOutcome(prior,final,request,{finishPlan:plan}).ok,false);
  assert.equal(verifyOutcome(prior,final,request,{finishPlan:plan,groundRebuilt:true}).ok,true);
  assert.equal(unaffectedObjectsMatch(prior,final,request,{finishPlan:plan,groundRebuilt:true}),true);
  delete f.evidence['after-finish.json'].act.groundRebuilt;assert.equal(f.run(final).status,'NOT_VERIFIED');
  f.evidence['after-finish.json'].act.groundRebuilt=true;f.records.at(-1).recovered=true;
  assert.equal(f.run(final).status,'NOT_VERIFIED');
  f.evidence['after-finish.json'].executionReceipt={finished:true,ok:true,taskId:f.taskId,requestHash,dispatchId:'finish-dispatch',groundRebuilt:true};
  assert.equal(f.run(final).status,'PASS');
  f.evidence['after-finish.json'].executionReceipt.dispatchId='other';assert.equal(f.run(final).status,'NOT_VERIFIED');
});

test('finishing native dispatch records rebuilt pours and preserves failure receipts',async()=>{
  const run=new (Object.getPrototypeOf(async function(){}).constructor)('__CLI__','eda','setTimeout',fs.readFileSync('02-pcb-generator/assets/runtime/interactive/code/agent-act.js','utf8'));
  for(const failed of [false,true]){
    const receipts=[],created=[],primitive=id=>({getState_PrimitiveId:()=>id,getState_Net:()=> 'SIGNAL'});
    const eda={dmt_Project:{getCurrentProjectInfo:async()=>({data:[{pcb:{uuid:'pcb'}}]})},dmt_EditorControl:{openDocument:async()=>true},
      pcb_PrimitiveComponent:{getAll:async()=>[]},pcb_PrimitiveLine:{getAll:async()=>[]},pcb_PrimitiveVia:{getAll:async()=>[]},
      pcb_MathPolygon:{createPolygon:x=>x},pcb_PrimitiveFill:{create:async()=>{created.push('fill');return primitive('tear');}},
      pcb_PrimitivePour:{getAll:async()=>[{rebuildCopperRegion:async()=>{if(failed)throw Error('rebuild failed');return {getState_PourFills:()=>[{}]};}}]},
      sys_FileSystem:{saveFileToFileSystem:async(file,blob)=>{receipts.push(JSON.parse(await blob.text()));return true;}}};
    const out=await run({args:{action:'finish_copper',finishPlan:{tears:[{net:'SIGNAL',layer:1,path:[600,600,'L',620,604,620,596,600,600]}]},execution:{finishedPath:'done.json'}}},eda,resolve=>resolve());
    assert.equal(out.ok,!failed);assert.equal(out.groundRebuilt===true,!failed);assert.equal(receipts[0].groundRebuilt,!failed);assert.equal(created.length,1);
  }
});

test('plan loader rejects stale and malformed explicit plans before native dispatch',t=>{
  const {taskId,d}=task(t),b=fixture(),p=make(b,viaAccess,constraints,{taskId});writeState(taskId,{revision:4,status:'READY'});
  const store=x=>writeJson(path.join(d.candidatesDir,'ground-'+x.planHash+'.json'),x);store(p);
  // Native source/cache are intentionally absent: there is no legacy unbound fallback.
  assert.throws(()=>loadGroundPlan(taskId,p.planHash,b,constraints));
  const changed=structuredClone(p);changed.vias[0].holeMil++;store(changed);assert.throws(()=>loadGroundPlan(taskId,p.planHash,b,constraints),/绑定/);
  const selfHashed=rehash(changed);store(selfHashed);assert.throws(()=>loadGroundPlan(taskId,selfHashed.planHash,b,constraints));
  store(p);b.components[0].x++;assert.throws(()=>loadGroundPlan(taskId,p.planHash,b,constraints),/过期/);
});
