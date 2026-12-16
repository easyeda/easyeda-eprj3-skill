import test from 'node:test';
import assert from 'node:assert/strict';
import {mazeMiddle,mazeMultilayer,createRoutingSearchBudget} from '../../02-pcb-generator/assets/runtime/interactive/bounded-route-search.mjs';
import {buildRules,checkVia} from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';
import {bindFanoutRules} from '../../02-pcb-generator/assets/runtime/interactive/fanout.mjs';
import {segmentSegmentDistance,pointSegmentDistance} from '../../02-pcb-generator/assets/runtime/interactive/geometry.mjs';
import {validateCustomPath} from '../../02-pcb-generator/assets/runtime/interactive/candidates.mjs';
import {checkSteps,layerChangeCandidates} from '../../02-pcb-generator/assets/runtime/interactive/group-plan.mjs';
const board=()=>({copperLayers:2,components:[],lines:[],vias:[],outline:{bbox:{x0:0,y0:0,x1:400,y1:320}},nativeHoleRules:{supported:true,holeClearanceMil:10}});
const rules=()=>buildRules({layers:2,signalWidthMil:8,clearanceMil:6,edgeClearanceMil:8});
const line=(id,net,p,q,L=1,w=8)=>({id,net,layerId:L,x1:p[0],y1:p[1],x2:q[0],y2:q[1],widthMil:w});
const isOctilinear=l=>Math.abs(l.x2-l.x1)<1e-6||Math.abs(l.y2-l.y1)<1e-6||Math.abs(Math.abs(l.x2-l.x1)-Math.abs(l.y2-l.y1))<1e-6;
function bind(b,r,plan=null){
  const pcb={layers:2,outline:[0,0,'L',400,0,400,320,0,320,0,0],signalFanout:false,groundAccess:false};
  const native=bindFanoutRules({...b,readIntegrity:{complete:true}},r,{pads:[],docs:[{docType:'PCB',recs:[]}]},{components:[],nets:[],pcb});
  if(!plan)return native;
  // Obtain the real binding key through the same binder, then supply a synthetic plan.
  const signalFanout={mode:'outward',minExtensionMil:20,maxExtensionMil:100,stepMil:80};
  const configured={...r,signalFanout};
  const bound=bindFanoutRules({...b,readIntegrity:{complete:true}},configured,{pads:[],docs:[{docType:'PCB',recs:[]}]},{components:[],nets:[],pcb:{...pcb,signalFanout}});
  return {...bound,fanoutBinding:{...bound.fanoutBinding,ok:true,plan:{enabled:true,options:{minExtensionMil:20},...plan}}};
}

test('renamed rotated pad geometry and explicit service anchors produce bounded octilinear suggestions',()=>{
  for(const angle of [0,45,90,180]){
    const b=board(),net='BUS_ALT_'+angle,rad=angle*Math.PI/180,ux=Math.cos(rad),uy=Math.sin(rad),
      a=[90,90],z=[300,230],pad=(p,n)=>({net,padNumber:'x'+n,x:p[0],y:p[1],layerId:1,hw:14,hh:5,
        polygonPoints:[[-14,-5],[14,-5],[14,5],[-14,5]].map(([x,y])=>[p[0]+ux*x-uy*y,p[1]+uy*x+ux*y])});
    b.components=[{ref:'RENAMED_'+angle,pads:[pad(a,1)]},{ref:'TARGET_'+angle,pads:[pad(z,2)]}];
    const denied=mazeMiddle(b,rules(),net,a,z,1,8,{grid:8});assert.equal(denied.ok,false);
    const result=mazeMiddle(b,rules(),net,a,z,1,8,{grid:8,anchors:[{kind:'pad',ref:b.components[0].ref,padNumber:'x1'},{kind:'pad',ref:b.components[1].ref,padNumber:'x2'}]});
    assert.equal(result.status,'FOUND',JSON.stringify(result));assert.ok(result.segments.every(isOctilinear));
    assert.equal(result.search.finalGuardRequired,true);assert.ok(result.segments.every(l=>Math.hypot(l.x2-l.x1,l.y2-l.y1)>=.6));
    assert.equal(validateCustomPath(b,{net,segments:result.segments,vias:[]},rules()).ok,true);
    assert.equal(checkSteps(b,result.segments.map((s,i)=>({action:'create_segment',parameters:{...s,anchorMode:i===result.segments.length-1?'both':'start'}})),rules()).ok,true);
  }
});

test('mandatory fanout geometry is reserved while preferred extension remains usable',()=>{
  const b=board(),stem={pad:'CORE_ALT:9',net:'RESERVED_ALT',kind:'SIGNAL_STEM',extensionMil:100,parts:[{net:'RESERVED_ALT',layer:1,w:8,x1:190,y1:80,x2:190,y2:180}]},
    r=bind(b,rules(),{stems:[stem]});
  const open=mazeMiddle(b,r,'TEST_ALT',[80,140],[300,140],1,8,{grid:8,extraFit:(a,z)=>a[1]===140&&z[1]===140});
  assert.equal(open.ok,true,JSON.stringify(open));assert.equal(open.stats.reservedParts,1);
  const blocked=mazeMiddle(b,r,'TEST_ALT',[80,90],[300,90],1,8,{grid:8,extraFit:(a,z)=>a[1]===90&&z[1]===90});
  assert.equal(blocked.status,'NO_PATH_ON_GRID');
  const changed={...r,fanoutBinding:{...r.fanoutBinding,plan:{...r.fanoutBinding.plan,options:{minExtensionMil:100}}}};
  const rechecked=mazeMiddle(b,changed,'TEST_ALT',[80,140],[300,140],1,8,{grid:8,extraFit:(a,z)=>a[1]===140&&z[1]===140});
  assert.equal(rechecked.ok,false,'a changed rule binding cannot reuse prior obstacle bins');
});

test('same-net trunk blocks cross-through and only named endpoint contact is permitted',()=>{
  const b=board(),net='SAME_ALT',obstacle=line('old-alt',net,[190,50],[190,270]);b.lines=[obstacle];
  const result=mazeMiddle(b,rules(),net,[60,150],[330,150],1,8,{grid:8});
  assert.equal(result.ok,true);assert.ok(result.segments.every(s=>segmentSegmentDistance(s,obstacle)>=14-1e-6));
  const absent=mazeMiddle(b,rules(),net,[190,50],[300,50],1,8,{grid:8});assert.equal(absent.ok,false);
  const anchored=mazeMiddle(b,rules(),net,[190,50],[300,50],1,8,{grid:8,anchors:[{kind:'line',id:'old-alt'}]});
  assert.equal(anchored.ok,true,JSON.stringify(anchored));
  const overlap=mazeMiddle(b,rules(),net,[190,50],[190,150],1,8,{grid:8,anchors:[{kind:'line',id:'old-alt'}],extraFit:(a,z)=>a[0]===190&&z[0]===190});
  assert.equal(overlap.ok,false,'explicit contact does not allow collinear overlap');
});

test('near aligned endpoints never emit sub-minimum stubs',()=>{
  const result=mazeMiddle(board(),rules(),'CLOSE_ALT',[70,80.1],[310,80],1,8,{grid:8});
  assert.equal(result.ok,true,JSON.stringify(result));assert.ok(result.segments.every(s=>isOctilinear(s)&&Math.hypot(s.x2-s.x1,s.y2-s.y1)>=.6));
  assert.deepEqual(result.points[0],[70,80.1]);assert.deepEqual(result.points.at(-1),[310,80]);
});

test('named via junctions can branch obliquely while nonlocal same-net copper remains blocked',()=>{
  for(const mirrored of [false,true]){
    const b=board(),net=mirrored?'RENAMED_BRANCH_B':'RENAMED_BRANCH_A',a=[100,120],z=[300,280];
    b.lines=[line('east-branch',net,a,[180,120],1,20),line('north-branch',net,a,[100,40],1,20)];
    if(mirrored)for(const l of b.lines){l.x1=400-l.x1;l.x2=400-l.x2;}
    const start=mirrored?[400-a[0],a[1]]:a,end=mirrored?[400-z[0],z[1]]:z;
    b.vias=[{id:'junction-via',net,x:start[0],y:start[1],diameterMil:24,holeMil:12}];
    b.components=[{ref:'DEST_ALT',pads:[{padNumber:'P',net,x:end[0],y:end[1],layerId:1,hw:8,hh:8}]}];
    const anchors=[...b.lines.map(l=>({kind:'line',id:l.id})),{kind:'via',id:'junction-via'},{kind:'pad',ref:'DEST_ALT',padNumber:'P'}];
    const spec={grid:10,anchors,extraFit:(p,q)=>(mirrored?p[0]>=q[0]:p[0]<=q[0])&&p[1]<=q[1]};
    assert.equal(mazeMiddle(b,rules(),net,start,end,1,8,{...spec,anchors:[]}).ok,false);
    const result=mazeMiddle(b,rules(),net,start,end,1,8,spec);
    assert.equal(result.ok,true,JSON.stringify(result));
    assert.equal(validateCustomPath(b,{net,segments:result.segments,vias:[]},rules()).ok,true);
    b.lines.push(line('remote-wall',net,[200,10],[200,310],1,20));
    const blocked=mazeMiddle(b,rules(),net,start,end,1,8,{...spec,extraFit:(p,q)=>spec.extraFit(p,q)&&p[1]>=120&&q[1]>=120&&p[1]<=280&&q[1]<=280});
    assert.equal(blocked.ok,false,'an unrelated same-net wall is still an obstacle');
  }
});

test('each search prepares current footprint boundaries once and rejects closed cutouts',()=>{
  const b=board(),net='CUTOUT_ALT';
  const segments=[[170,100,230,100],[230,100,230,220],[230,220,170,220],[170,220,170,100]]
    .map(([x1,y1,x2,y2])=>({x1,y1,x2,y2}));
  b.footprintBoundaries={ok:true,unit:'mil',items:[{id:'cut-alt',componentId:'body-alt',ref:'MOUNT_ALT',segments}]};
  const r=rules(),spec={grid:8,extraFit:(p,q)=>p[1]===160&&q[1]===160};
  const blocked=mazeMiddle(b,r,net,[60,160],[340,160],1,8,spec);
  assert.equal(blocked.status,'NO_PATH_ON_GRID');assert.equal(blocked.stats.boundaryPreparations,1);
  b.footprintBoundaries.items=[];
  const changed=mazeMiddle(b,r,net,[60,160],[340,160],1,8,spec);
  assert.equal(changed.status,'FOUND');assert.equal(changed.stats.boundaryPreparations,1);
});

test('explicit adjacent via banks use copper contact at the endpoint and remain obstacles elsewhere',()=>{
  const b=board(),net='RENAMED_VIA_BANK';
  b.vias=[{id:'bank-left',net,x:100,y:120,diameterMil:24,holeMil:12},
    {id:'bank-right',net,x:124,y:120,diameterMil:24,holeMil:12}];
  b.components=[{ref:'BANK_DEST',pads:[{padNumber:'P',net,x:300,y:240,hw:10,hh:10,layerId:1}]}];
  const spec={grid:10,anchors:[{kind:'via',id:'bank-left'},{kind:'pad',ref:'BANK_DEST',padNumber:'P'}],
    extraFit:(p,q)=>p[0]<=q[0]&&p[1]<=q[1]};
  assert.equal(mazeMiddle(b,rules(),net,[100,120],[300,240],1,30,spec).ok,false);
  const explicit={...spec,anchors:[...spec.anchors,{kind:'via',id:'bank-right'}]};
  const q=mazeMiddle(b,rules(),net,[100,120],[300,240],1,30,explicit);
  assert.equal(q.ok,true,JSON.stringify(q));
  assert.equal(validateCustomPath(b,{net,segments:q.segments,vias:[]},rules()).ok,true);
  b.lines=[line('bank-link',net,[124,120],[124,70],1,20)];
  const linked=mazeMiddle(b,rules(),net,[100,120],[300,240],1,30,
    {...explicit,anchors:[...explicit.anchors,{kind:'line',id:'bank-link'}]});
  assert.equal(linked.ok,true,JSON.stringify(linked));
  assert.equal(validateCustomPath(b,{net,segments:linked.segments,vias:[]},rules()).ok,true);
  b.vias[1].x=200;b.vias[1].y=180;
  const moved=mazeMiddle(b,rules(),net,[100,120],[300,240],1,30,explicit);
  assert.ok(!moved.ok||moved.segments.every(s=>pointSegmentDistance(200,180,s.x1,s.y1,s.x2,s.y2)>=33-1e-6));
});

test('node/time/caller limits are distinct from finite-grid exhaustion and capped at three',()=>{
  const b=board(),r=rules(),budget=createRoutingSearchBudget({maxCandidates:99});
  assert.equal(budget.maxCandidates,3);
  const one=mazeMiddle(b,r,'LIMIT_ALT',[50,50],[350,250],1,8,{budget,maxNodes:0,maxMs:9999});
  assert.equal(one.status,'SEARCH_BUDGET_EXHAUSTED');assert.equal(one.search.maxMs,500);
  const no=mazeMiddle(b,r,'LIMIT_ALT',[50,50],[350,250],1,8,{budget,extraFit:()=>false});
  assert.equal(no.status,'NO_PATH_ON_GRID');
  assert.equal(mazeMiddle(b,r,'LIMIT_ALT',[50,50],[350,250],1,8,{budget,maxMs:0}).status,'SEARCH_BUDGET_EXHAUSTED');
  assert.equal(mazeMiddle(b,r,'LIMIT_ALT',[50,50],[350,250],1,8,{budget}).status,'CANDIDATE_BUDGET_EXHAUSTED');
});

test('repeated layer changes at a costlier arrival do not consume the finite search space',()=>{
  const b=board(),r=bind(b,rules()),spec={grid:16,maxVias:16,startLayer:1,endLayer:2,
    diameterMil:20,holeMil:12,maxMs:500,maxNodes:1000,extraFit:(p,q)=>p[0]<=180&&q[0]<=180};
  const result=mazeMultilayer(b,r,'RENAMED_CLOSED_CHANNEL',[60,160],[340,160],8,spec);
  assert.equal(result.status,'NO_PATH_ON_GRID',JSON.stringify(result));
  assert.ok(result.stats.dominatedStates>0,'worse arrivals at a cell/layer are discarded');
  assert.ok(result.expanded<500,'switching back to the same layer cannot multiply the state space');
  assert.equal(result.search.maxCandidates,3);assert.equal(result.search.maxMs,500);
});

test('multilayer suggestions use requested drill/annulus and read bound holes once per search',()=>{
  const b=board(),r=bind(b,rules()),original=r.fanoutBinding.nativeHoleGeometry;let reads=0;
  Object.defineProperty(r.fanoutBinding,'nativeHoleGeometry',{get(){reads++;return original;}});
  const spec={grid:8,maxVias:1,startLayer:1,endLayer:2,diameterMil:30,holeMil:16,minViaEndpointDistanceMil:20};
  const result=mazeMultilayer(b,r,'VIA_ALT',[60,160],[340,160],8,spec);
  assert.equal(result.ok,true,JSON.stringify(result));assert.equal(reads,1);assert.equal(result.stats.holeGeometryReads,1);
  assert.equal(result.vias.length,1);assert.equal(result.vias[0].diameterMil,30);assert.equal(result.vias[0].holeMil,16);
  assert.ok(result.stats.viaSites>1);
  const v=result.vias[0],holes={supported:true,holes:[{center:[v.x+22,v.y],radiusMil:5}],obstacles:[]};
  const drilled={...r,fanoutBinding:{...r.fanoutBinding,nativeHoleGeometry:holes}},onlySite={...spec,extraViaFit:p=>Math.hypot(p[0]-v.x,p[1]-v.y)<1e-6};
  const small=mazeMultilayer(b,drilled,'VIA_ALT',[60,160],[340,160],8,{...onlySite,diameterMil:20,holeMil:8});
  assert.equal(small.ok,true,JSON.stringify(small));
  const large=mazeMultilayer(b,drilled,'VIA_ALT',[60,160],[340,160],8,{...onlySite,diameterMil:30,holeMil:16});
  assert.equal(large.ok,false,'actual16mil drill fails22-8-5=9mil hole gap');
});

test('a via remains clear of same-net SMD copper and opposite unrouted layers',()=>{
  const b=board(),r=bind(b,rules()),p={net:'VIA_PAD_ALT',padNumber:'1',x:204,y:160,hw:12,hh:12,layerId:2};
  b.components=[{ref:'SHARED_PAD_ALT',pads:[p]}];
  const result=mazeMultilayer(b,r,'VIA_PAD_ALT',[60,160],[340,160],8,{grid:8,maxVias:1,startLayer:1,endLayer:1,layers:[1],diameterMil:24,holeMil:12,extraViaFit:q=>Math.hypot(q[0]-p.x,q[1]-p.y)<1});
  assert.equal(result.ok,true);assert.equal(result.vias.length,0);
  const blocked=mazeMultilayer(b,r,'VIA_PAD_ALT',[60,160],[340,160],8,{grid:8,maxVias:1,startLayer:1,endLayer:2,diameterMil:24,holeMil:12,extraViaFit:q=>Math.hypot(q[0]-p.x,q[1]-p.y)<1});
  assert.equal(blocked.ok,false);
});

test('vias inspect inner copper layers even when the route only uses top and bottom',()=>{
  const b=board();b.copperLayers=4;b.components=[{ref:'INNER_ALT',pads:[{net:'INTERNAL_ALT',padNumber:'x',x:204,y:160,hw:16,hh:16,layerId:15}]}];
  const r=bind(b,rules()),result=mazeMultilayer(b,r,'INNER_ROUTE_ALT',[60,160],[340,160],8,
    {grid:8,maxVias:1,startLayer:1,endLayer:2,layers:[1,2],diameterMil:24,holeMil:12,extraViaFit:p=>Math.hypot(p[0]-204,p[1]-160)<1});
  assert.equal(result.ok,false,'through via annulus collides with the unselected inner layer');
});

test('via search and final guard use true circular copper at round pad corners',()=>{
  const b=board(),net='ROUND_CORNER_ROUTE_ALT';
  b.components=[{ref:'ROUND_OBSTACLE_ALT',pads:[{padNumber:'P9',net:'ROUND_OTHER_ALT',
    x:200,y:160,w:60,h:60,hw:30,hh:30,shape:'ELLIPSE',rotationDeg:0,layerId:2}]}];
  const r=bind(b,rules()),site=[236,192],via={net,x:site[0],y:site[1],diameterMil:20,holeMil:8};
  assert.equal(checkVia(b,via,r).checks.find(c=>c.rule==='VIA_CLEARANCE').status,'PASS');
  const result=mazeMultilayer(b,r,net,[60,160],[340,240],8,{grid:8,startLayer:1,endLayer:2,maxVias:1,
    diameterMil:20,holeMil:8,extraViaFit:p=>Math.hypot(p[0]-site[0],p[1]-site[1])<1e-6});
  assert.equal(result.ok,true,'the shared circular gap is available to search');
  const blocked=[232,184],other={...via,x:blocked[0],y:blocked[1]};
  assert.equal(checkVia(b,other,r).checks.find(c=>c.rule==='VIA_CLEARANCE').status,'FAIL');
  const rejected=mazeMultilayer(b,r,net,[60,160],[340,240],8,{grid:8,startLayer:1,endLayer:2,maxVias:1,
    diameterMil:20,holeMil:8,extraViaFit:p=>Math.hypot(p[0]-blocked[0],p[1]-blocked[1])<1e-6});
  assert.equal(rejected.ok,false,'a true circular spacing violation remains blocked');
});

test('unknown native drill binding fails explicitly and a real geometry change invalidates it',()=>{
  const b={...board(),readIntegrity:{complete:true}},r=rules(),spec={grid:8,maxVias:1,startLayer:1,endLayer:2,diameterMil:24,holeMil:12};
  assert.equal(mazeMultilayer(b,r,'BOUND_ALT',[60,160],[340,160],8,spec).status,'HOLE_GEOMETRY_UNVERIFIED');
  const bound=bind(b,r);assert.equal(mazeMultilayer(b,bound,'BOUND_ALT',[60,160],[340,160],8,spec).ok,true);
  b.components.push({ref:'NEW_ALT',pads:[]});
  assert.equal(mazeMultilayer(b,bound,'BOUND_ALT',[60,160],[340,160],8,spec).status,'HOLE_GEOMETRY_UNVERIFIED');
});

test('group fallback uses typed endpoint anchors and one three-candidate budget',()=>{
  const b=board(),net='GROUP_ALT',a=[60,80],z=[330,240];
  b.components=[{ref:'FROM_ALT',componentId:'a',x:a[0],y:a[1],layerId:1,pads:[{padNumber:'1',net,x:a[0],y:a[1],hw:10,hh:10,layerId:1}]},
    {ref:'TO_ALT',componentId:'z',x:z[0],y:z[1],layerId:1,pads:[{padNumber:'2',net,x:z[0],y:z[1],hw:10,hh:10,layerId:1}]}];
  const conn={net,from:{ref:'FROM_ALT',padNumber:'1'},to:{ref:'TO_ALT',padNumber:'2'},layerChange:{layerId:2}};
  const r=layerChangeCandidates(b,conn,rules(),{boundedFallback:true,budget:{maxShapes:0,maxDurationMs:500}});
  assert.equal(r.ok,true,JSON.stringify(r));assert.equal(r.candidates[0].kind,'bounded-maze');
  assert.ok(r.mazeAttempts.length<=3);assert.equal(checkSteps(b,r.candidates[0].steps,rules()).ok,true);
});

test('single-layer search respects native material disks and via search rejects out-of-range drills',()=>{
  const b=board(),r=bind(b,rules()),native={supported:true,holes:[],obstacles:[{kind:'circle',center:[190,160],radiusMil:35}]};
  r.fanoutBinding.nativeHoleGeometry=native;
  const result=mazeMiddle(b,r,'DISK_ALT',[60,160],[340,160],1,8);assert.equal(result.ok,true,JSON.stringify(result));
  assert.ok(result.segments.every(s=>pointSegmentDistance(190,160,s.x1,s.y1,s.x2,s.y2)>=47-1e-6));
  b.nativeViaRules={supported:true,diameterMinMil:20,diameterMaxMil:40,holeMinMil:10,holeMaxMil:20};
  assert.equal(mazeMultilayer(b,r,'DRILL_ALT',[60,160],[340,160],8,{holeMil:8,startLayer:1,endLayer:2}).status,'VIA_RULE_UNVERIFIED');
});
