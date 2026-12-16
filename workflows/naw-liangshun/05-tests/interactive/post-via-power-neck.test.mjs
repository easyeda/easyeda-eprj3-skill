import test from 'node:test';
import assert from 'node:assert/strict';
import {bindRequiredRoutingRules,verifyRequiredRoutingRequest} from '../../02-pcb-generator/assets/runtime/interactive/required-routing.mjs';
import {buildRules,checkSegment,postViaNeckBudgetChecks} from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';
import {verifyPowerTargetWidth,buildRequiredPcbPolicy} from '../../02-pcb-generator/assets/runtime/scripts/pcb-required-quality.mjs';
import {adoptedElectricalRevision} from '../../02-pcb-generator/assets/runtime/interactive/adopted-electrical.mjs';
import {validateCustomPath} from '../../02-pcb-generator/assets/runtime/interactive/candidates.mjs';
import {checkSteps} from '../../02-pcb-generator/assets/runtime/interactive/group-plan.mjs';

const segment=(changes={})=>({net:'ACTUAL_RAIL',layerId:2,widthMil:8,x1:120,y1:220,x2:150,y2:220,...changes});
function fixture(){
  const original={pad:'IC72.1',layer:1,minWidthMil:8,maxDistanceMil:70,maxLengthMil:120,reason:'Explicit finite source supply pad exit'};
  const via={id:'via-77',net:'ACTUAL_RAIL',x:120,y:220,diameterMil:20,holeMil:12};
  const post={...original,layer:2,postVia:{sourceLayer:1,via:{x:120,y:220,diameterMil:20,holeMil:12}}};
  const source={components:[{ref:'IC72'},{ref:'J93'}],nets:[{name:'SUPPLY',pins:['IC72.1','J93.1']}],
    pcb:{layers:4,planeLayers:[15],signalWidthMil:6,netRoles:{SUPPLY:'power'},powerNets:[{name:'SUPPLY',widthMil:20,neckExceptions:[original,post]}]}};
  const pad=(ref,x)=>({ref,componentId:ref,x,y:200,layerId:1,rotationDeg:0,pads:[{padNumber:'1',net:'ACTUAL_RAIL',
    x,y:200,w:17.7,h:17.7,hw:8.85,hh:8.85,shape:'ELLIPSE',rotationDeg:0,layerId:1,through:false}]});
  const board={copperLayers:4,readIntegrity:{complete:true},components:[pad('IC72',100),pad('J93',400)],
    outline:{path:[0,0,'L',700,0,700,600,0,600,0,0],bbox:{x0:0,y0:0,x1:700,y1:600}},
    lines:[segment({id:'source-neck',layerId:1,x1:100,y1:200,x2:120,y2:220})],vias:[via],pours:[],solidFills:[]};
  return {source,board,original,post,via};
}
const bind=f=>bindRequiredRoutingRules(f.board,buildRules(f.source),f.source);
const width=(f,s=segment())=>checkSegment(f.board,s,bind(f),{anchor:'none'}).checks.find(c=>c.rule==='TRACE_WIDTH');
function final(f,segments=[segment()]){
  const data={copperLayers:[1,2,15,16],planeLayers:[15],pads:f.board.components.flatMap(c=>c.pads.map(p=>
    ({...p,ref:c.ref,num:p.padNumber,layer:p.layerId,ang:p.rotationDeg}))),
    lines:[...f.board.lines,...segments].map(l=>({...l,layer:l.layerId,w:l.widthMil})),
    vias:f.board.vias.map(v=>({...v,diameter:v.diameterMil,holeDiameter:v.holeMil}))};
  return verifyPowerTargetWidth(data,{name:'ACTUAL_RAIL',widthMil:20,targetSource:'project',neckExceptions:f.source.pcb.powerNets[0].neckExceptions});
}
test('post-via neck binds real renamed pad, exact via and shared all-layer budget in admission and final',()=>{
  const f=fixture(),before=structuredClone(f),r=width(f);
  assert.equal(r.status,'PASS');assert.equal(r.neckException.scope,'all-layer-pad-total');
  assert.ok(Math.abs(r.neckException.usedMil-Math.sqrt(800))<1e-8);
  assert.equal(final(f).status,'PASS');assert.deepEqual(f,before);
});
for(const [name,mutate] of [
  ['missing via',f=>f.board.vias=[]],
  ['wrong via network',f=>f.board.vias[0].net='OTHER'],
  ['nearby not exact via',f=>f.board.vias[0].x+=.01],
  ['wrong drill',f=>f.board.vias[0].holeMil=10],
  ['wrong annulus',f=>f.board.vias[0].diameterMil=18],
  ['ambiguous via',f=>f.board.vias.push({...f.board.vias[0],id:'other-id'})],
  ['footprint via',f=>f.board.vias[0].footprintVia={ref:'IC72'}],
  ['missing native via identity',f=>delete f.board.vias[0].id],
  ['no source fanout',f=>f.board.lines=[]],
  ['source fanout on wrong layer',f=>f.board.lines[0].layerId=16],
  ['source fanout disconnected',f=>Object.assign(f.board.lines[0],{x1:110,y1:190,x2:130,y2:190})],
])test('post-via neck refuses '+name,()=>{const f=fixture(),rules=bind(f);mutate(f);
  assert.equal(checkSegment(f.board,segment(),rules,{anchor:'none'}).checks.find(c=>c.rule==='TRACE_WIDTH').status,'FAIL');
  assert.notEqual(final(f).status,'PASS');});
for(const [name,s] of [
  ['below minimum',segment({widthMil:6})],
  ['outside radius',segment({x2:180})],
  ['undeclared layer',segment({layerId:16})],
  ['unattached destination line',segment({x1:150,y1:240,x2:160,y2:240})],
])test('post-via neck refuses '+name,()=>{const f=fixture();assert.equal(width(f,s).status,'FAIL');assert.notEqual(final(f,[s]).status,'PASS');});
test('same pad limit is cumulative across all layers and cannot reset per exception',()=>{
  const f=fixture();
  f.board.lines.push(segment({id:'third-layer-neck',layerId:16,x1:100,y1:200,x2:100,y2:265}));
  assert.equal(width(f).status,'FAIL');assert.equal(final(f).status,'FAIL');
  const s=segment({layerId:1,x1:120,y1:220,x2:150,y2:220});
  assert.equal(width(f,s).status,'FAIL','original layer must not fall back to its old independent budget');
  assert.equal(final(f,[s]).status,'FAIL');
});
function neighboringFixture(){
 const f=fixture(),pad={...f.board.components[0].pads[0],x:140,y:200,padNumber:'2'};
 f.board.components[0].pads.push(pad);f.source.nets[0].pins.push('IC72.2');
 f.source.pcb.powerNets[0].neckExceptions.push({...f.original,pad:'IC72.2'});
 f.board.lines.push(segment({id:'destination-neck',x1:120,y1:220,x2:150,y2:220}));
 return f;
}
test('neighbor pad escape cannot invalidate an existing post-via all-layer total',()=>{
 const f=neighboringFixture(),rules=bind(f),s=segment({layerId:1,x1:140,y1:200,x2:140,y2:265});
 const checked=checkSegment(f.board,s,rules,{anchor:'none'});
 assert.equal(checked.checks.find(c=>c.rule==='TRACE_WIDTH').status,'PASS','neighbor pad alone is within its own limit');
 const total=postViaNeckBudgetChecks({...f.board,lines:[...f.board.lines,s]},rules,[s.net]).find(c=>c.rule==='POST_VIA_NECK_TOTAL');
 assert.equal(total.status,'FAIL');assert.equal(total.pads[0].pad,'IC72.1');
 assert.ok(total.pads[0].usedMil>120);
 assert.equal(final(f,[s]).status,'FAIL');
 assert.equal(verifyRequiredRoutingRequest(f.board,{action:'create_segment',parameters:s},rules).ok,false);
 assert.equal(validateCustomPath(f.board,{net:s.net,segments:[s]},rules).ok,false);
 assert.equal(checkSteps(f.board,[{action:'create_segment',parameters:{...s,anchorMode:'start'}}],rules).ok,false);
});
test('neighbor total is checked across a whole ordered path and before execution',()=>{
 const f=neighboringFixture(),rules=bind(f),segments=[segment({layerId:1,x1:140,y1:200,x2:165,y2:225}),
  segment({layerId:1,x1:165,y1:225,x2:165,y2:260})],request={action:'connect_path',parameters:{net:'ACTUAL_RAIL',segments}};
 const result=verifyRequiredRoutingRequest(f.board,request,rules);
 assert.equal(result.ok,false);assert.equal(result.checks.at(-1).rule,'POST_VIA_NECK_TOTAL');
 assert.equal(result.checks.at(-1).status,'FAIL');
});
test('neighbor total preserves exact cap, different-net exclusion and geometry immutability',()=>{
 const f=neighboringFixture(),rules=bind(f),remaining=120-Math.sqrt(800)-30,
  s=segment({layerId:1,x1:140,y1:200,x2:140,y2:200+remaining});
 f.board.lines.push(segment({id:'other-net',net:'OTHER',x1:100,y1:240,x2:160,y2:240}));
 const before=structuredClone(f),checked=checkSegment(f.board,s,rules,{anchor:'none'});
 assert.equal(postViaNeckBudgetChecks({...f.board,lines:[...f.board.lines,s]},rules,[s.net]).every(c=>c.status==='PASS'),true);
 assert.equal(final(f,[s]).status,'PASS');assert.deepEqual(f,before);
 const outside=segment({layerId:1,x1:300,y1:300,x2:330,y2:300,widthMil:20});
 assert.equal(postViaNeckBudgetChecks({...f.board,lines:[...f.board.lines,outside]},rules,[s.net]).every(c=>c.status==='PASS'),true);
});
test('legacy neighboring pad declarations cannot leave an earlier accepted neck over its own limit',()=>{
 const f=neighboringFixture();f.source.pcb.powerNets[0].neckExceptions=[f.original,{...f.original,pad:'IC72.2'}];
 f.board.lines=[segment({id:'first-leg',layerId:1,x1:100,y1:200,x2:100,y2:260}),
   segment({id:'second-leg',layerId:1,x1:100,y1:260,x2:140,y2:240})];
 const s=segment({layerId:1,x1:140,y1:240,x2:140,y2:200}),rules=bind(f),
  result=verifyRequiredRoutingRequest(f.board,{action:'create_segment',parameters:s},rules);
 assert.equal(result.checks.find(c=>c.rule==='TRACE_WIDTH').status,'PASS');
 assert.equal(result.ok,false);assert.equal(result.checks.at(-1).rule,'NECK_FINAL_WIDTH');
});
test('post-via reach follows actual connected local segments, not endpoint ordering',()=>{
  const f=fixture();
  f.board.lines=[segment({id:'local-a',layerId:1,x1:120,y1:220,x2:120,y2:200}),
    segment({id:'local-b',layerId:1,x1:120,y1:200,x2:100,y2:200}),
    segment({id:'local-c',x1:120,y1:220,x2:130,y2:230})];
  const s=segment({x1:130,y1:230,x2:150,y2:230});
  assert.equal(width(f,s).status,'PASS');assert.equal(final(f,[s]).status,'PASS');
  f.board.lines[1].y1=170;f.board.lines[1].y2=170;
  assert.equal(width(f,s).status,'FAIL');assert.equal(final(f,[s]).status,'FAIL');
});
for(const [name,mutate] of [
  ['missing original exit',f=>f.source.pcb.powerNets[0].neckExceptions.shift()],
  ['different layer budget',f=>f.post.maxLengthMil=121],
  ['different radius',f=>f.post.maxDistanceMil=71],
  ['different minimum',f=>f.post.minWidthMil=7],
  ['same source layer',f=>f.post.postVia.sourceLayer=2],
  ['inactive layer',f=>f.post.layer=9],
  ['reserved plane',f=>f.post.layer=15],
  ['foreign pad',f=>f.post.pad='J93.2'],
  ['unknown bypass flag',f=>f.post.postVia.skipChecks=true],
  ['invalid site',f=>f.post.postVia.via.x=NaN],
  ['null binding',f=>f.post.postVia=null],
])test('post-via declaration rejects '+name,()=>{
  const f=fixture();mutate(f);
  assert.throws(()=>bind(f));
  assert.notEqual(final(f).status,'PASS');
});
test('source layer and unique SMD identity are checked against current pads',()=>{
  for(const mutate of [f=>f.board.components[0].pads[0].layerId=2,
    f=>f.board.components[0].pads[0].through=true,
    f=>f.board.components[0].pads.push({...f.board.components[0].pads[0]})]){
    const f=fixture();mutate(f);assert.throws(()=>bind(f));
  }
});
test('electrical append allows explicit binding but preserves old exits and role/width rules',()=>{
  const f=fixture(),constraints={pcb:structuredClone(f.source.pcb)};constraints.pcb.powerNets[0].neckExceptions=[f.original];
  const request={schema:'pcb-adopted-electrical-revision/v1',powerNeckAdditions:[{net:'SUPPLY',exceptions:[f.post]}],
    electricalEvidence:[{net:'SUPPLY',pins:['IC72.1','J93.1'],maxCurrentA:.1,currentCapacity:'NOT_VERIFIED',
      basis:'Explicit finite post-via source pad escape; trunk width, clearance and all native geometry gates remain unchanged.'}]};
  const next=adoptedElectricalRevision(constraints,f.source,f.board,request);
  assert.equal(next.pcb.powerNets[0].neckExceptions.length,2);
  assert.deepEqual(next.pcb.powerNets[0].neckExceptions[0],f.original);
  assert.equal(next.pcb.powerNets[0].widthMil,20);
  assert.equal(constraints.pcb.powerNets[0].neckExceptions.length,1);
  assert.equal(buildRequiredPcbPolicy({...f.source,pcb:next.pcb}).ok,true);
});
