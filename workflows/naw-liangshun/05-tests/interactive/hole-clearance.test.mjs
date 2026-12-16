import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {buildRules,checkVia,checkSegment} from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';
import {bindFanoutRules} from '../../02-pcb-generator/assets/runtime/interactive/fanout.mjs';
import {geometryHash,physicalHash} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';

const outline=[0,0,'L',1000,0,1000,1000,0,1000,0,0];
const via=(changes={})=>({net:'N',x:400,y:400,diameterMil:24.0158,holeMil:12.0078,...changes});
const board=()=>({copperLayers:2,outline:{path:outline,bbox:{x0:0,y0:0,x1:1000,y1:1000}},
  readIntegrity:{complete:true},nativeHoleRules:{supported:true,holeClearanceMil:0.3/0.0254},
  components:[{ref:'A',componentId:'c',x:100,y:100,rotationDeg:0,layerId:1,pads:[{padNumber:'1',net:'N',x:100,y:100,w:24,h:24,hw:12,hh:12,layerId:1,through:false}]}],lines:[],vias:[]});
const status=(result,rule)=>result.checks.find(check=>check.rule===rule)?.status;

test('same-net and foreign vias both enforce native drill edge spacing',()=>{
  for(const net of ['N','OTHER']) {
    const b=board();b.vias=[{id:'existing',...via({x:423,net})}];
    const result=checkVia(b,via(),buildRules());
    assert.equal(status(result,'HOLE_CLEARANCE'),'FAIL');
    const conflict=result.checks.find(check=>check.rule==='HOLE_CLEARANCE').conflicts[0];
    assert.equal(conflict.id,'existing');assert.equal(conflict.gapMil,10.99);
    assert.equal(conflict.requiredMil,0.3/0.0254);
  }
});

test('native hole spacing accepts the exact boundary and refuses a real shortfall',()=>{
  const b=board(),gap=b.nativeHoleRules.holeClearanceMil;
  b.vias=[{id:'same-net',...via({x:400+12.0078+gap})}];
  assert.equal(status(checkVia(b,via(),buildRules()),'HOLE_CLEARANCE'),'PASS');
  b.vias[0].x-=0.0001;
  assert.equal(status(checkVia(b,via(),buildRules()),'HOLE_CLEARANCE'),'FAIL');
});

test('real/source-bound via admission refuses absent, invalid or overridden native rules',()=>{
  for(const nativeHoleRules of [undefined,{supported:false,error:'override'}, {supported:true,holeClearanceMil:NaN}]) {
    const b=board();b.nativeHoleRules=nativeHoleRules;
    assert.equal(checkVia(b,via(),buildRules()).ok,false);
    assert.equal(status(checkVia(b,via(),buildRules()),'NATIVE_HOLE_RULE'),'FAIL');
  }
  const synthetic=board();delete synthetic.readIntegrity;delete synthetic.nativeHoleRules;
  assert.equal(status(checkVia(synthetic,via(),buildRules()),'HOLE_CLEARANCE'),'PENDING');
  assert.equal(status(checkVia(synthetic,via(),{...buildRules(),requiredRouting:{}}),'NATIVE_HOLE_RULE'),'FAIL');
});

test('existing via drill dimensions cannot be guessed from copper diameter',()=>{
  const b=board();b.vias=[{id:'unknown',net:'N',x:800,y:800,diameterMil:24}];
  assert.equal(status(checkVia(b,via(),buildRules()),'HOLE_GEOMETRY'),'FAIL');
});

function throughFixture() {
  const b=board(),pad=b.components[0].pads[0];
  Object.assign(pad,{layerId:12,through:true,nativeMechanical:{fields:{primitiveId:'cp'}}});
  const body={attrs:{Designator:'A',Footprint:'fp'},x:100,y:100,angle:0,layerId:1};
  const raw={pads:[{id:'cp',k:'A:1',ref:'A',num:'1',net:'N',x:100,y:100,rx:100,ry:100,hw:12,hh:12,ang:0,shape:'ELLIPSE',through:true,layer:12,hole:{holeType:'ROUND',width:12,height:12}}],
    docs:[{docType:'PCB',recs:[{type:'COMPONENT',id:'c',body}]},{docType:'FOOTPRINT',meta:{uuid:'fp'},recs:[{type:'PAD',id:'p',body:{num:'1',centerX:0,centerY:0,padOffsetX:0,padOffsetY:0,padAngle:0,plated:true,layerId:12,
      defaultPad:{padType:'ELLIPSE',width:24,height:24},hole:{holeType:'ROUND',width:12,height:12}}}]}]};
  const circuit={components:[{ref:'A'}],nets:[{name:'N',pins:['A.1']}],pcb:{layers:2,outline,gndByPour:false,groundAccess:true}};
  const r=bindFanoutRules(b,buildRules(circuit),raw,circuit);
  return {b,raw,circuit,r};
}

test('current source-bound through-hole geometry enforces spacing regardless of net',()=>{
  const {b,r}=throughFixture();
  assert.equal(r.fanoutBinding.nativeHoleGeometry.supported,true);
  const near=checkVia(b,via({x:122,y:100}),r);
  assert.equal(status(near,'HOLE_GEOMETRY'),'PASS');
  assert.equal(status(near,'HOLE_CLEARANCE'),'FAIL');
  assert.equal(status(checkVia(b,via({x:160,y:100}),r),'HOLE_CLEARANCE'),'PASS');
  b.components[0].pads[0].x+=1;
  assert.equal(status(checkVia(b,via(),r),'HOLE_GEOMETRY'),'FAIL');
});

test('native drill binding remains required when both optional reservation planners are disabled',()=>{
  const {b,raw,circuit}=throughFixture();
  circuit.pcb.signalFanout=false;circuit.pcb.groundAccess=false;
  const base=buildRules(circuit),bound=bindFanoutRules(b,base,raw,circuit);
  assert.equal(base.signalFanout,false);assert.equal(base.groundAccess,false);
  assert.equal(status(checkVia(b,via(),base),'HOLE_GEOMETRY'),'FAIL');
  assert.equal(bound.fanoutBinding.ok,true);assert.equal(bound.fanoutBinding.plan,null);
  assert.equal(bound.fanoutBinding.groundAccessPlan,null);
  assert.equal(bound.fanoutBinding.nativeHoleGeometry.supported,true);
  assert.equal(checkVia(b,via({x:160,y:100}),bound).ok,true);
  assert.equal(status(checkVia(b,via({x:122,y:100}),bound),'HOLE_CLEARANCE'),'FAIL');
});

test('a native all-SMD board proves absence of source holes and refuses independent hole or pad primitives',()=>{
  const {b,raw,circuit}=throughFixture();
  Object.assign(b.components[0].pads[0],{layerId:1,through:false});
  Object.assign(raw.pads[0],{layer:1,through:false,hole:null});
  Object.assign(raw.docs[1].recs[0].body,{layerId:1,hole:null});
  circuit.pcb.signalFanout=false;circuit.pcb.groundAccess=false;
  const base=buildRules(circuit);
  assert.equal(status(checkVia(b,via(),base),'HOLE_GEOMETRY'),'FAIL');
  const bound=bindFanoutRules(b,base,raw,circuit);
  assert.equal(bound.fanoutBinding.nativeHoleGeometry.supported,true);
  assert.deepEqual(bound.fanoutBinding.nativeHoleGeometry.holes,[]);
  assert.equal(checkVia(b,via(),bound).ok,true);
  for(const type of ['HOLE','PAD']) {
    const independent=structuredClone(raw);
    independent.docs[0].recs.push({type,id:'independent',body:{centerX:900,centerY:900}});
    const denied=bindFanoutRules(b,base,independent,circuit);
    assert.equal(denied.fanoutBinding.nativeHoleGeometry.supported,false);
    assert.match(denied.fanoutBinding.nativeHoleGeometry.reason,/Independent native hole\/pad/);
    assert.equal(status(checkVia(b,via(),denied),'HOLE_GEOMETRY'),'FAIL');
  }
  const footprintHole=structuredClone(raw);
  footprintHole.docs[1].recs.push({type:'HOLE',id:'mechanical-hole',body:{centerX:900,centerY:900}});
  const denied=bindFanoutRules(b,base,footprintHole,circuit);
  assert.equal(denied.fanoutBinding.nativeHoleGeometry.supported,false);
  assert.equal(status(checkVia(b,via(),denied),'HOLE_GEOMETRY'),'FAIL');
});

test('missing or malformed through-hole source binding never reinterprets raw API arrays',()=>{
  const {b,raw,circuit}=throughFixture();
  b.components[0].pads[0].hole=['ROUND',1.2,1.2];
  assert.equal(status(checkVia(b,via(),buildRules()),'HOLE_GEOMETRY'),'FAIL');
  raw.docs[1].recs[0].body.hole.width=NaN;
  const malformed=bindFanoutRules(b,buildRules(circuit),raw,circuit);
  assert.equal(status(checkVia(b,via(),malformed),'HOLE_GEOMETRY'),'FAIL');
});

test('ROUND and vertical or horizontal SLOT holes use source-mil conservative envelopes only',()=>{
  for(const hole of [{holeType:'ROUND',width:12,height:12},{holeType:'SLOT',width:12,height:40},{holeType:'SLOT',width:40,height:12}]) {
    const {b,raw,circuit}=throughFixture(),pad=raw.docs[1].recs[0].body;
    Object.assign(pad,{hole,padOffsetX:3,padOffsetY:4,padAngle:90,relativeAngle:90});
    // This intentionally unusable API array must not supply source dimensions or units.
    b.components[0].pads[0].hole=['SLOT',0.1,0.4];
    const r=bindFanoutRules(b,buildRules(circuit),raw,circuit),geometry=r.fanoutBinding.nativeHoleGeometry;
    assert.equal(geometry.supported,true);
    assert.equal(geometry.holes[0].kind,'circle');
    const radius=Math.max(hole.width,hole.height)/2+5;
    assert.equal(geometry.holes[0].radiusMil,radius);
    assert.match(geometry.source,/conservative/);assert.match(geometry.scope,/no exact slot/);
    const limit=100+radius+12.0078/2+b.nativeHoleRules.holeClearanceMil;
    const at=checkVia(b,via({x:limit,y:100}),r);
    assert.equal(status(at,'HOLE_GEOMETRY'),'PASS');assert.equal(status(at,'HOLE_CLEARANCE'),'PASS');
    assert.match(at.checks.find(c=>c.rule==='HOLE_CLEARANCE').scope,/conservative/);
    const near=checkVia(b,via({x:limit-.01,y:100}),r);
    assert.equal(status(near,'HOLE_CLEARANCE'),'FAIL');
    assert.match(near.checks.find(c=>c.rule==='HOLE_CLEARANCE').conflicts[0].source,/conservative/);
  }
});

test('unknown source hole shape and changed actual pad identity remain refused',()=>{
  const {b,raw,circuit,r}=throughFixture();
  b.components[0].pads[0].nativeMechanical.fields.primitiveId='different';
  assert.equal(status(checkVia(b,via(),r),'HOLE_GEOMETRY'),'FAIL');
  raw.docs[1].recs[0].body.hole.holeType='UNSUPPORTED';
  const unsupported=bindFanoutRules(b,buildRules(circuit),raw,circuit);
  assert.equal(unsupported.fanoutBinding.nativeHoleGeometry.supported,false);
  assert.equal(status(checkVia(b,via(),unsupported),'HOLE_GEOMETRY'),'FAIL');
});

test('source drill binding subtracts CANVAS origin before component rotation and bottom mirroring',()=>{
  for(const layerId of [1,2]) {
    const {b,raw,circuit}=throughFixture();
    raw.docs[1].recs.push({type:'CANVAS',body:{originX:500,originY:600}});
    Object.assign(raw.docs[1].recs[0].body,{centerX:510,centerY:620});
    Object.assign(raw.docs[0].recs[0].body,{angle:90,layerId});
    const r=bindFanoutRules(b,buildRules(circuit),raw,circuit),hole=r.fanoutBinding.nativeHoleGeometry.holes[0];
    assert.deepEqual(hole.center,layerId===1?[80,110]:[120,110]);
  }
});

test('unnetted native MULTI circle fills protect their whole disk from traces and drills',()=>{
  const {b,raw,circuit}=throughFixture();
  raw.docs[1].recs.push({type:'FILL',id:'disk',body:{layerId:12,fillStyle:'SOLID',netName:'',isBridgingCopper:false,networkList:[],refs:[],width:.2,path:[['CIRCLE',200,200,15]]}});
  const r=bindFanoutRules(b,buildRules(circuit),raw,circuit),binding=r.fanoutBinding.nativeHoleGeometry;
  assert.equal(binding.supported,true);assert.equal(binding.obstacles.length,1);
  assert.deepEqual(binding.obstacles[0].center,[300,300]);
  assert.equal(binding.obstacles[0].radiusMil,15.1);
  assert.equal(status(checkVia(b,via({x:320,y:300}),r),'HOLE_CLEARANCE'),'FAIL');
  for(const layerId of [1,2,15,16]) {
    const trace={net:'N',x1:260,y1:300,x2:340,y2:300,widthMil:8,layerId};
    assert.equal(status(checkSegment(b,trace,r,{anchor:'none'}),'NATIVE_PRIMITIVE_EXCLUSION'),'FAIL');
  }
  assert.equal(status(checkVia(b,via({x:400,y:400}),r),'NATIVE_PRIMITIVE_EXCLUSION'),'PASS');
});

test('MULTI primitive support refuses nets, malformed paths and unsupported record types',()=>{
  for(const changes of [{netName:'N'},{path:[['CIRCLE',0,0,-1]]},{path:[['CIRCLE',0,0,10],['CIRCLE',0,0,5]]},{layerId:1},{fillStyle:'NONE'},{isBridgingCopper:true}]) {
    const {b,raw,circuit}=throughFixture();
    raw.docs[1].recs.push({type:'FILL',id:'disk',body:{layerId:12,fillStyle:'SOLID',netName:'',isBridgingCopper:false,networkList:[],refs:[],width:.2,path:[['CIRCLE',0,0,10]],...changes}});
    assert.equal(bindFanoutRules(b,buildRules(circuit),raw,circuit).fanoutBinding.nativeHoleGeometry.supported,false);
  }
});

test('flat and nested source circle paths preserve identical transformed drill exclusions',()=>{
  for(const layerId of [1,2])for(const nested of [false,true]){
    const {b,raw,circuit}=throughFixture();
    raw.docs[1].recs.push({type:'CANVAS',body:{originX:100,originY:100}});
    Object.assign(raw.docs[0].recs[0].body,{angle:90,layerId});
    const path=['CIRCLE',110,120,15];
    raw.docs[1].recs.push({type:'FILL',id:'flat-disk',body:{layerId:12,fillStyle:'SOLID',netName:'',isBridgingCopper:false,networkList:[],refs:[],width:.2,path:nested?[path]:path}});
    const r=bindFanoutRules(b,buildRules(circuit),raw,circuit),binding=r.fanoutBinding.nativeHoleGeometry;
    assert.equal(binding.supported,true);
    const disk=binding.obstacles[0];
    assert.deepEqual(disk.center,layerId===1?[80,110]:[120,110]);
    assert.equal(disk.radiusMil,15.1);
    assert.equal(status(checkVia(b,via({x:disk.center[0],y:disk.center[1]}),r),'NATIVE_PRIMITIVE_EXCLUSION'),'FAIL');
  }
  for(const path of [['CIRCLE',0,0,-1],['CIRCLE',0,0,10,20],['CIRCLE',0,NaN,10]]){
    const {b,raw,circuit}=throughFixture();
    raw.docs[1].recs.push({type:'FILL',id:'bad-flat',body:{layerId:12,fillStyle:'SOLID',netName:'',isBridgingCopper:false,networkList:[],refs:[],width:.2,path}});
    assert.equal(bindFanoutRules(b,buildRules(circuit),raw,circuit).fanoutBinding.nativeHoleGeometry.supported,false);
  }
});

async function readNativeRules(config,nets=[],pairs={},regions=[]) {
  const source=fs.readFileSync(new URL('../../02-pcb-generator/assets/runtime/interactive/code/agent-observe.js',import.meta.url),'utf8');
  const start=source.indexOf('  /* Read effective native copper spacing.');
  const end=source.indexOf('  /* 网络清单：',start);
  const run=Object.getPrototypeOf(async function(){}).constructor;
  const eda={pcb_Drc:{getCurrentRuleConfiguration:async()=>({name:'fixture',config}),getNetRules:async()=>nets,getNetByNetRules:async()=>pairs,getRegionRules:async()=>regions}};
  return new run('eda',"const out={},msg=String;"+source.slice(start,end)+"return out;")(eda);
}
const nativeConfig=()=>({Spacing:{'Other Spacing':{test:{isSetDefault:true,unit:'mm',form:{hole2Hole:0.3}}},
  'Safe Spacing':{test:{isSetDefault:true,unit:'mm',row:['Track','Copper/Plane Zone'],tables:{'1':{content:[[0.2],[0.2,0.2]]}}}}}});

test('observer converts explicit native mm hole rule and refuses overrides or missing units',async()=>{
  assert.equal((await readNativeRules(nativeConfig())).nativeHoleRules.holeClearanceMil,0.3/0.0254);
  for(const [nets,pairs,regions] of [[[{ 'Other Spacing':'custom'}],{},[]],[[],{test:[{}]},[]],[[],{},[{}]]])
    assert.equal((await readNativeRules(nativeConfig(),nets,pairs,regions)).nativeHoleRules.supported,false);
  const noUnit=nativeConfig();delete noUnit.Spacing['Other Spacing'].test.unit;
  assert.equal((await readNativeRules(noUnit)).nativeHoleRules.supported,false);
});

test('a fresh native observation supplies hole rules without changing established geometry hashes',async()=>{
  const saved=board();delete saved.nativeHoleRules;saved.sessionId='closed-writer';
  saved.vias=[{id:'too-close',...via({x:423})}];
  const fresh=structuredClone(saved);fresh.sessionId='new-cold-session';
  fresh.nativeHoleRules=(await readNativeRules(nativeConfig())).nativeHoleRules;
  assert.equal(geometryHash(fresh),geometryHash(saved));
  assert.equal(physicalHash(fresh),physicalHash(saved));
  assert.equal(status(checkVia(saved,via(),buildRules()),'NATIVE_HOLE_RULE'),'FAIL');
  assert.equal(status(checkVia(fresh,via(),buildRules()),'NATIVE_HOLE_RULE'),'PASS');
  assert.equal(status(checkVia(fresh,via(),buildRules()),'HOLE_CLEARANCE'),'FAIL');
});
