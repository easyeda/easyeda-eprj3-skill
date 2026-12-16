import test from 'node:test';
import assert from 'node:assert/strict';
import { probeReachability, evaluateExits } from '../../02-pcb-generator/assets/runtime/interactive/exits.mjs';
import { placementReachabilityGate } from '../../02-pcb-generator/assets/runtime/interactive/placement-probe.mjs';
import { pathCandidates } from '../../02-pcb-generator/assets/runtime/interactive/candidates.mjs';
import { buildRules } from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';
import { moveApiPads, moveNativePads } from '../../02-pcb-generator/assets/runtime/workflow/lib/placement-geometry.mjs';
const pad=(n,x,y,net='N'+n)=>({padNumber:String(n),net,x,y,w:10,h:10,hw:5,hh:5,rotationDeg:0,layerId:1,through:false});
function fixture(count=1){
  const a={ref:'A',componentId:'a',x:200,y:200,rotationDeg:0,layerId:1,pads:Array.from({length:count},(_,i)=>pad(i,200,100+i*60))};
  const b={ref:'B',componentId:'b',x:800,y:200,rotationDeg:0,layerId:1,pads:a.pads.map(p=>({...p,x:800}))};
  const board={components:[a,b],copperLayers:2,lines:[],vias:[],pours:[],solidFills:[],outline:{bbox:{x0:0,y0:0,x1:1000,y1:1000},path:[0,0,'L',1000,0,1000,1000,0,1000,0,0]}};
  const circuit={pcb:{layers:2,gndByPour:false,signalWidthMil:8,clearanceMil:6,edgeClearanceMil:12}};
  return {board,a,circuit,rules:buildRules(circuit)};
}
const probe=(f,opts={})=>probeReachability(f.board,f.a,{x:f.a.x,y:f.a.y},{rules:f.rules,circuit:f.circuit,routeSearch:pathCandidates,searchBudget:{maxShapes:2000,maxDurationMs:5000},...opts});
test('strict trial covers more than four networks with complete endpoint topology and no mutation',()=>{
  const f=fixture(5),before=JSON.stringify(f.board),r=probe(f);
  assert.equal(r.complete,true,JSON.stringify(r));assert.equal(r.reachable,5);assert.equal(r.totalTargets,5);assert.equal(placementReachabilityGate(r,{all:true}).ok,true);assert.equal(JSON.stringify(f.board),before);
  const omitted=probe(f,{maxTargets:4});assert.equal(omitted.complete,false);assert.equal(placementReachabilityGate(omitted,{all:true}).ok,false);assert.deepEqual(omitted.omittedNets,['N4']);
});
test('existing foreign copper and vias participate in the actual unified trial',()=>{
  const f=fixture();f.board.lines=[{id:'wall',net:'FOREIGN',layerId:1,x1:500,y1:0,x2:500,y2:1000,widthMil:20}];
  f.board.vias=[{id:'v',net:'FOREIGN',x:500,y:100,diameterMil:30,holeMil:12}];
  const r=probe(f);assert.equal(r.complete,false);assert.equal(r.reachable,0);assert.equal(r.perNet[0].status,'NOT_VERIFIED');assert.equal(placementReachabilityGate(r,{all:true}).ok,false);
});
test('successful outward stems alone never prove complete endpoint reachability',()=>{
  const f=fixture();let calls=0;
  const r=probe(f,{routeSearch:()=>++calls===1?{candidates:[{legal:true,goal:'COMPLETE_REQUIRED_OUTWARD_STEM',segments:[{net:'N0',layerId:1,widthMil:8,x1:200,y1:100,x2:230,y2:100}]}]}:{candidates:[],reason:'NO_ROUTE'}});
  assert.equal(r.complete,false);assert.equal(r.reachable,0);assert.equal(r.perNet[0].groupCount,2);assert.equal(placementReachabilityGate(r,{all:true}).ok,false);
});
test('search truncation is explicit and cannot pass all-net admission',()=>{
  const r=probe(fixture(5),{searchBudget:{maxShapes:1,maxDurationMs:5000}});
  assert.equal(r.complete,false);assert.ok(r.notVerified>=4);assert.ok(r.omittedNets.length>=4);assert.equal(placementReachabilityGate(r,{all:true}).ok,false);
});
test('ground strategy is separate and never routed as ordinary ground copper',()=>{
  const f=fixture();for(const c of f.board.components)c.pads[0].net='RETURN';
  f.circuit.pcb.groundNets=['RETURN'];f.circuit.pcb.gndByPour=true;f.rules=buildRules(f.circuit);
  let called=0;const r=probe(f,{routeSearch:()=>{called++;throw Error('must not route ground');}});
  assert.equal(called,0);assert.equal(r.ground.length,1);assert.equal(r.ground[0].connectivity,'NOT_VERIFIED');assert.equal(r.complete,false);assert.equal(placementReachabilityGate(r,{all:true}).ok,false);
});
test('rotation and bottom reflection use the same actual pad transform in exits and native prediction',()=>{
  const f=fixture(2);f.a.pads=[pad(0,180,200),pad(1,220,200)];
  f.board.components[1].pads=[pad('b',200,260,'OTHER')];
  const unrotated=evaluateExits(f.board,f.a,{x:200,y:200,rotationDeg:0});
  const rotated=evaluateExits(f.board,f.a,{x:200,y:200,rotationDeg:90});
  assert.ok(rotated.blocked>unrotated.blocked);
  const pose={x:300,y:300,rotationDeg:90,layerId:2},api=moveApiPads(f.a,pose);
  const native=moveNativePads(f.a.pads.map(p=>({...p,ang:p.rotationDeg,layer:p.layerId})),{x:200,y:200,angle:0,layerId:1},{x:300,y:300,rotation:90,layer:2});
  assert.deepEqual(native.map(p=>[p.x,p.y,p.layer]),api.map(p=>[p.x,p.y,p.layerId]));
  const bottom=evaluateExits(f.board,f.a,pose);assert.equal(bottom.blocked,0);
});
