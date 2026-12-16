import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {buildGroundBridgePlan,verifyGroundBridgeRepair} from '../../02-pcb-generator/assets/runtime/interactive/ground-bridges.mjs';
import {verifyOutcome} from '../../02-pcb-generator/assets/runtime/interactive/executor.mjs';
const constraints={pcb:{gndByPour:true,groundNets:['RETURN'],signalWidthMil:8,clearanceMil:6,edgeClearanceMil:12,
  groundPour:{net:'RETURN',layers:[1,2],accessWidthMil:8}}};
function fixture(){return {copperLayers:2,readIntegrity:{complete:true},components:[{componentId:'part',ref:'A',x:200,y:200,rotationDeg:0,layerId:1,
  pads:[{id:'pad',padNumber:'1',net:'RETURN',x:200,y:200,w:30,h:30,hw:15,hh:15,rotationDeg:0,layerId:1}]}],
  outline:{path:[0,0,'L',1000,0,1000,1000,0,1000,0,0]},nativeGroundRules:{defaultsOnly:true,copperClearanceMil:10},
  footprintBoundaries:{ok:true,unit:'mil',items:[],regions:[]},lines:[],
  vias:[{id:'via',net:'RETURN',x:300,y:200,diameterMil:24,holeMil:12}],
  solidFills:[{id:'existing',net:'S',layerId:1,widthMil:.2,fillMode:0,polygon:[500,500,'L',510,500,510,510,500,510,500,500]}],
  pours:[1,2].map(layerId=>({id:'pour'+layerId,net:'RETURN',layerId,fillCount:1,fillMethod:'solid',preserveSilos:false,polygon:[12,12,'L',988,12,988,988,12,988,12,12]}))};}
const bridges=[{fromId:'pad',toId:'via',layerId:1,widthMil:8}];
const make=b=>buildGroundBridgePlan(b,constraints,{taskId:'bridge',revision:1,net:'RETURN',bridges});
const after=(b,p)=>({...structuredClone(b),solidFills:[...structuredClone(b.solidFills),...p.fills.map((f,i)=>({id:'new'+i,net:f.net,layerId:f.layerId,polygon:f.polygon,fillMode:0,widthMil:.2}))]});
test('bounded ground paths clear actual obstacles and require every segment in readback',()=>{
  const b=fixture();b.lines.push({id:'wall',net:'S',layerId:1,x1:250,y1:180,x2:250,y2:220,widthMil:8});
  assert.throws(()=>make(b),/clearance/);
  const path=[[200,200],[200,240],[220,260],[280,260],[300,240],[300,200]];
  const request={taskId:'path',revision:1,net:'RETURN',bridges:[{...bridges[0],path}]};
  const p=buildGroundBridgePlan(b,constraints,request);
  assert.equal(p.fills.length,5);assert.deepEqual(buildGroundBridgePlan(b,constraints,request),p);
  const a=after(b,p);assert.equal(verifyGroundBridgeRepair(b,a,p).ok,true);
  a.solidFills.splice(2,1);assert.equal(verifyGroundBridgeRepair(b,a,p).ok,false);
  b.lines.push({id:'turn-wall',net:'S',layerId:1,x1:250,y1:250,x2:250,y2:280,widthMil:8});
  assert.throws(()=>buildGroundBridgePlan(b,constraints,request),/clearance/);
});
test('ground paths reject stale endpoints, invalid segments, loops and total FILL scope overflow',()=>{
  for(const path of [[],[[200,200]],[[200,200],[300,200],[NaN,200]],
    [[201,200],[300,200]],[[200,200],[301,200]],[[200,200],[200.1,200],[300,200]],
    [[200,200],[240,210],[300,200]],[[200,200],[260,200],[240,200],[300,200]],
    [[200,200],[260,200],[260,260],[200,260],[200,220],[300,220],[300,200]],
    [[200,200],[200,500],[300,500],[300,200]],Array.from({length:10},(_,i)=>[200+i*100/9,200])])
    assert.throws(()=>buildGroundBridgePlan(fixture(),constraints,{net:'RETURN',bridges:[{...bridges[0],path}]}));
  const b=fixture(),paths=[0,1,2].map(i=>{
    const x=200+i*200;b.components.push({...structuredClone(b.components[0]),componentId:'part'+i,ref:'B'+i,
      pads:[{...structuredClone(b.components[0].pads[0]),id:'p'+i,x,y:400}]});
    b.vias.push({...b.vias[0],id:'v'+i,x:x+100,y:400});
    return {fromId:'p'+i,toId:'v'+i,layerId:1,widthMil:8,path:[[x,400],[x,420],[x+20,440],[x+40,440],[x+60,440],[x+80,420],[x+100,420],[x+100,400]]};
  });
  assert.throws(()=>buildGroundBridgePlan(b,constraints,{net:'RETURN',bridges:paths}),/16 FILL/);
});
test('a continuous folded ground path binds one native FILL and checks the real concave outline',()=>{
  const b=fixture(),path=[[200,200],[220,220],[280,220],[300,200]],request={net:'RETURN',sourceSha256:'a'.repeat(64),bridges:[{...bridges[0],path,continuous:true}]};
  assert.throws(()=>buildGroundBridgePlan(b,constraints,request),/native exit evidence/);
  const c={pcb:{...constraints.pcb,groundAccess:false}},p=buildGroundBridgePlan(b,c,request);
  assert.equal(p.fills.length,1);assert.equal(p.fills[0].segments.length,3);
  assert.equal(verifyGroundBridgeRepair(b,after(b,p),p).ok,true);
  b.lines.push({id:'clear-inside',net:'S',layerId:1,x1:230,y1:200,x2:270,y2:200,widthMil:8});
  assert.equal(buildGroundBridgePlan(b,c,request).fills.length,1);
  b.lines.push({id:'hit-corner',net:'S',layerId:1,x1:220,y1:224,x2:220,y2:240,widthMil:8});
  assert.throws(()=>buildGroundBridgePlan(b,c,request),/clearance/);
  assert.throws(()=>buildGroundBridgePlan(fixture(),constraints,{net:'RETURN',sourceSha256:'a'.repeat(64),bridges:[{...bridges[0],continuous:true}]}),/explicit bounded path/);
});
test('ground FILL repair is deterministic, bound to endpoints and preserves existing copper',()=>{
  const b=fixture(),p=make(b),a=after(b,p);assert.deepEqual(make(b),p);
  assert.equal(verifyGroundBridgeRepair(b,a,p).ok,true);assert.deepEqual(verifyGroundBridgeRepair(b,a,p).diff.createdFillIds,['new0']);
  assert.equal(verifyOutcome(b,a,{action:'repair_ground_access'},{groundPlan:p}).ok,false);
  assert.equal(verifyOutcome(b,a,{action:'repair_ground_access'},{groundPlan:p,groundRebuilt:true}).ok,true);
  for(const change of [x=>x.vias[0].x++,x=>x.components[0].pads[0].net='OTHER',x=>x.solidFills[0].polygon[0]++,
    x=>x.solidFills[1].polygon[0]++,x=>x.solidFills[1].net='S',x=>x.solidFills[1].id='existing',
    x=>x.pours[0].fillCount=0,x=>x.pours[0].polygon[0]++,x=>x.lines.push({id:'bad',net:'RETURN'}),x=>x.readIntegrity.complete=false]){
    const changed=structuredClone(a);change(changed);assert.equal(verifyGroundBridgeRepair(b,changed,p).ok,false);
  }
});
test('ground FILL planning rejects other nets, layers, stale anchors, excessive scope and obstructing FILLs',()=>{
  for(const change of [x=>x.vias[0].net='S',x=>x.vias[0].id='other',x=>x.nativeGroundRules.defaultsOnly=false,
    x=>x.pours[0].fillCount=0,x=>x.readIntegrity.complete=false,
    x=>x.solidFills[0].polygon=[240,180,'L',260,180,260,220,240,220,240,180],
    x=>x.lines.push({id:'wall',net:'S',layerId:1,x1:250,y1:150,x2:250,y2:250,widthMil:8})]){
    const b=fixture();change(b);assert.throws(()=>make(b));
  }
  for(const request of [[{...bridges[0],toId:'pad'}],[{...bridges[0],layerId:15}],[{...bridges[0],widthMil:7}],
    [{...bridges[0],widthMil:9}],[{...bridges[0],extra:true}],[],[...bridges,...bridges]])assert.throws(()=>buildGroundBridgePlan(fixture(),constraints,{net:'RETURN',bridges:request}));
  const b=fixture();b.footprintBoundaries.items=[{id:'slot',segments:[{x1:250,y1:100,x2:250,y2:300}]}];assert.throws(()=>make(b),/boundary/);
});
test('native ground FILL dispatch creates only planned regions, rebuilds and records completion',async()=>{
  const run=new (Object.getPrototypeOf(async function(){}).constructor)('__CLI__','eda','setTimeout',fs.readFileSync('02-pcb-generator/assets/runtime/interactive/code/agent-act.js','utf8'));
  for(const rebuildOk of [true,false]){
    const events=[],receipts=[],primitive=id=>({getState_PrimitiveId:()=>id,getState_Net:()=> 'RETURN'});
    const p=make(fixture());
    const eda={dmt_Project:{getCurrentProjectInfo:async()=>({data:[{pcb:{uuid:'pcb'}}]})},dmt_EditorControl:{openDocument:async()=>true},
      pcb_PrimitiveComponent:{getAll:async()=>[primitive('part')]},pcb_PrimitiveLine:{getAll:async()=>[]},pcb_PrimitiveVia:{getAll:async()=>[]},
      pcb_MathPolygon:{createPolygon:x=>x},pcb_PrimitiveFill:{create:async(...args)=>{events.push('fill');assert.deepEqual(args,[1,p.fills[0].polygon,'RETURN',0,.2,false]);return primitive('fill');}},
      pcb_PrimitivePour:{getAll:async()=>[1,2].map(i=>({rebuildCopperRegion:async()=>{events.push('rebuild'+i);if(!rebuildOk)throw Error('rebuild failed');return {getState_PourFills:()=>[{}]};}}))},
      sys_FileSystem:{saveFileToFileSystem:async(file,blob)=>{receipts.push(JSON.parse(await blob.text()));return true;}}};
    const result=await run({args:{action:'repair_ground_access',groundPlan:p,execution:{finishedPath:'finished.json'}}},eda,resolve=>resolve());
    assert.equal(result.ok,rebuildOk);assert.equal(receipts[0].finished,true);assert.equal(receipts[0].groundRebuilt,rebuildOk);
    assert.equal(events[0],'fill');assert.ok(events.includes('rebuild1'));assert.deepEqual(result.created,[{kind:'fill',id:'fill'}]);
  }
});
