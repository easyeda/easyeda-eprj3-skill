import test from 'node:test';import assert from 'node:assert/strict';
import {autoPlace} from '../pcb-auto-place.mjs';
import {normalizeCircuit} from '../../workflow/lib/normalize.mjs';
import {planLayout,predictPlacementGeometry,verifyLayout} from '../../workflow/lib/layout-only.mjs';
import {placementPolicy,boundedPlacementStep,placementConflict,rectangularKeepoutConflict,nativePlacementNodes,geometryBox,graphicEnvelope,pointsBox} from '../../workflow/lib/placement-geometry.mjs';
import {classifyCircuit,classifyBoard} from '../../workflow/lib/component-roles.mjs';
import {checkPlacement,buildRules} from '../../interactive/guard.mjs';
import {nativePlacementView} from '../../interactive/layout.mjs';
import {placementCandidates} from '../../interactive/candidates.mjs';
import {layoutDrcEvidence} from '../../workflow/lib/quality.mjs';
const frame=[0,0,'L',1000,0,1000,800,0,800,0,0];
function circuit(){return {name:'generic',project:{slug:'generic',friendlyName:'generic'},components:['A','B','C'].map(ref=>({ref,part:'generic',lcsc:'C1',value:'test',x:100,y:100})),nets:[{name:'DATA',pins:['A.1','B.1','C.1']}],pcb:{layers:2,outline:frame,connectors:[],componentGapMil:40,edgeClearanceMil:12}};}
const fp={A:{w:80,h:40},B:{w:80,h:40},C:{w:80,h:40}};
function nativeFixture(){
 const refs=['A','B','C'],pads=refs.map((ref,i)=>({ref,k:ref+':1',num:'1',net:'DATA',x:200+i*250,y:300,rx:200+i*250,ry:300,hw:10,hh:5,ang:0,layer:1,through:false,shape:'RECT'}));
 const raw={ok:true,pads,lines:[],vias:[],pours:[],solidFills:[],docs:[{docType:'PCB',recs:refs.map((ref,i)=>({id:ref,type:'COMPONENT',body:{x:200+i*250,y:300,angle:0,layerId:1,attrs:{Designator:ref,Footprint:'fp-'+ref}}}))},...refs.map(ref=>({docType:'FOOTPRINT',meta:{uuid:'fp-'+ref},recs:[{type:'POLY',body:{layerId:3,width:0,path:[-30,-20,'L',30,-20,30,20,-30,20,-30,-20]}}]}))]};
 const board={copperLayers:2,outline:{bbox:{x0:0,y0:0,x1:1000,y1:800}},lines:[],vias:[],pours:[],components:refs.map((ref,i)=>({ref,componentId:ref,x:200+i*250,y:300,rotationDeg:0,layerId:1,locked:false,pads:[{padNumber:'1',net:'DATA',x:200+i*250,y:300,w:20,h:10,hw:10,hh:5,rotationDeg:0,layerId:1,through:false}]}))};
 return {raw,board,c:circuit()};
}
test('fixed positions participate before packing; they are never overlaid afterwards',()=>{
 const c=circuit();const first=normalizeCircuit(c,{footprints:fp});const locked=first.circuit.pcb.positions.B;
 c.pcb.positions={A:locked};c.pcb.lockedRefs=['A'];
 const r=normalizeCircuit(c,{footprints:fp});assert.deepEqual(r.errors||[],[]);assert.deepEqual(r.circuit.pcb.positions.A,locked);
 assert.notDeepEqual(r.circuit.pcb.positions.B,locked);assert.equal(r.circuit.pcb.positionSources.A,'mechanical_fixed');assert.equal(r.circuit.pcb.positionSources.B,'generated_seed');
});
test('a tiny fixed frame fails without outside pushing or missing-part success',()=>{
 const r=autoPlace({comps:[{ref:'A'},{ref:'B'},{ref:'C'}],nets:[],footprints:fp,outline:{minX:0,minY:0,maxX:50,maxY:50}});
 assert.equal(r.ok,false);assert.equal(r.positions.size,0);assert.equal(r.diagnostics.unplacedRefs.length,3);assert.equal(r.diagnostics.outlineTries,1);assert.equal(r.diagnostics.outlineExpanded,false);
 assert.ok(r.diagnostics.conflicts.every(x=>x.reason==='SINGLE_ENVELOPE_EXCEEDS_BOARD'));
});
test('fixed anchors cannot be displaced by other fixed anchors, preferences or grid snapping',()=>{
 const c=circuit();c.pcb.lockedRefs=['A','B'];c.pcb.positions={A:[200.125,200.625],B:[200.125,200.625]};
 const r=normalizeCircuit(c,{footprints:fp});assert.ok(r.errors?.some(x=>x.includes('FIXED_PLACEMENT_CONFLICT')));
 assert.deepEqual(r.circuit.pcb.positions.A,[200.125,200.625]);assert.equal(r.circuit.pcb.seedLayout.ok,false);
});
test('fully supplied conflicting preferences are rechecked and adjusted explicitly',()=>{
 const c=circuit();c.pcb.positions={A:[300,300],B:[300,300],C:[300,300]};
 const r=normalizeCircuit(c,{footprints:fp});assert.deepEqual(r.errors||[],[]);assert.equal(r.circuit.pcb.seedLayout.ok,true);assert.equal(r.circuit.pcb.seedLayout.diagnostics.adjustments.length,2);
 assert.equal(new Set(Object.values(r.circuit.pcb.positions).map(p=>p.join(':'))).size,3);
 assert.deepEqual(r.circuit.pcb.positionPreferences,c.pcb.positions);
});
test('seeds remain seeds through repeated normalization and cannot replace functional targets',()=>{
 const c=circuit(),r=normalizeCircuit(c,{footprints:fp}),again=normalizeCircuit(r.circuit,{footprints:fp});
 assert.ok(Object.values(again.circuit.pcb.positionSources).every(x=>x==='generated_seed'));
 const f=nativeFixture(),base=planLayout(f.raw,f.c),seeded=planLayout(f.raw,{...f.c,pcb:{...f.c.pcb,positions:{A:[900,700]},positionSources:{A:'generated_seed'}}});
 assert.deepEqual(base.positions,seeded.positions);
 const locking=JSON.parse(JSON.stringify(r.circuit));locking.pcb.lockedRefs=['A'];
 const locked=normalizeCircuit(locking,{footprints:fp});assert.deepEqual(locked.errors||[],[]);assert.deepEqual(locked.circuit.pcb.positions.A,r.circuit.pcb.positions.A);assert.equal(locked.circuit.pcb.positionSources.A,'mechanical_fixed');
});
test('normalization propagates deterministic failure and defers uncertain native-import estimates',()=>{
 const c=circuit();c.pcb.outline=[0,0,'L',30,0,30,30,0,30,0,0];
 assert.ok(normalizeCircuit(c,{footprints:fp}).errors?.length);
 c._provenance={source:'existing-schematic-netlist'};
 const deferred=normalizeCircuit(c);assert.deepEqual(deferred.errors||[],[]);assert.equal(deferred.circuit.pcb.seedLayout.status,'DEFERRED_NATIVE_GEOMETRY');assert.deepEqual(deferred.circuit.pcb.positions,{});
});
test('fixed bounds do not grow from an inherited outlineEstimated flag',()=>{
 const c=circuit();c.pcb.outlineEstimated=true;const r=normalizeCircuit(c,{footprints:fp});assert.deepEqual(r.circuit.pcb.outline,frame);assert.equal(r.circuit.pcb.outlineEstimated,false);
});
test('one policy preserves explicit zero and rejects malformed dimensions and spacing',()=>{
 assert.equal(placementPolicy({componentGapMil:0,edgeClearanceMil:0}).componentGapMil,0);
 assert.equal(buildRules({}).componentGapMil,40);assert.equal(buildRules({}).edgeClearanceMil,12);
 for(const n of [-1,NaN,Infinity,'20'])assert.throws(()=>placementPolicy({componentGapMil:n}));
 assert.throws(()=>autoPlace({comps:[{ref:'A'}],nets:[],footprints:{A:{w:-1,h:20}}}),/尺寸/);
});
test('AABB spacing uses Euclidean distance and native precision consistently',()=>{
 const a={x0:0,y0:0,x1:10,y1:10};assert.equal(placementConflict(a,{x0:40,y0:40,x1:50,y1:50},40),false);
 assert.equal(placementConflict(a,{x0:50-3e-12,y0:0,x1:60,y1:10},40),false);
 assert.equal(placementConflict(a,{x0:49.9999,y0:0,x1:60,y1:10},40),true);
});
test('native axis-aligned rectangle graphics include stroke and agree with explicit paths',()=>{
 const rect=pointsBox(graphicEnvelope(['R',-245,140,490,235,0,0],10));
 const explicit=pointsBox(graphicEnvelope([-245,140,'L',245,140,245,-95,-245,-95,-245,140],10));
 assert.deepEqual(rect,explicit);
 assert.deepEqual(rect,{x0:-250,x1:250,y0:-100,y1:145});
 const f=nativeFixture();
 const graphic=f.raw.docs.find(d=>d.docType==='FOOTPRINT').recs[0];
 graphic.body.path=['R',-30,20,60,40,0,0];
 const zero=nativePlacementNodes(f.raw,f.c)[0];
 assert.deepEqual(geometryBox(zero.geometry,zero),{x0:170,x1:230,y0:280,y1:320});
 const rotated=nativePlacementNodes(f.raw,f.c,{A:90})[0];
 assert.deepEqual(geometryBox(rotated.geometry,rotated),{x0:180,x1:220,y0:270,y1:330});
});
test('unsupported rectangle options and malformed paths remain rejected',()=>{
 for(const path of [
  ['R',0,0,20,10,90,0],['R',0,0,20,10,0,2],['R',0,0,0,10,0,0],
  ['R',0,0,20,-10,0,0],['R',0,0,20,10,0],['R',0,0,20,10,0,0,3],
  ['R',0,0,Infinity,10,0,0],['R',0,0,20,10,'0',0],
 ])assert.deepEqual(graphicEnvelope(path,2),[]);
 const f=nativeFixture();f.raw.docs.find(d=>d.docType==='FOOTPRINT').recs[0].body.path=['R',0,0,20,10,0,1];
 assert.throws(()=>nativePlacementNodes(f.raw,f.c),/不支持的原生器件外廓/);
});
test('explicit rectangular keepouts retain rectangular corners; fine grids remain bounded',()=>{
 const a={x0:0,y0:0,x1:10,y1:10},b={x0:40,y0:40,x1:50,y1:50};
 assert.equal(placementConflict(a,b,40),false);assert.equal(rectangularKeepoutConflict(a,b,40),true);
 const step=boundedPlacementStep(.000001,6000,6000);assert.ok(Math.ceil(6000/step)**2<=50000);
 assert.ok(Number.isFinite(boundedPlacementStep(Number.MIN_VALUE,6000,6000)));
 const f=nativeFixture();for(const n of [0,-1,NaN,Infinity]){f.c.pcb.placementGridMil=n;assert.throws(()=>planLayout(f.raw,f.c),/placementGridMil/);}
});
test('native planning preserves legal off-grid preferences and audits fixed poses after movement',()=>{
 const f=nativeFixture();f.c.pcb.positions={A:[101.125,120.625]};
 const plan=planLayout(f.raw,f.c);assert.deepEqual([plan.positions.A.x,plan.positions.A.y],f.c.pcb.positions.A);assert.equal(plan.audit.ok,true);
 f.c.pcb.lockedRefs=['A'];f.c.pcb.rotations={A:90};f.c.pcb.componentLayers={A:1};
 const fixed=planLayout(f.raw,f.c),saved=predictPlacementGeometry(f.raw,fixed.positions);assert.equal(verifyLayout(saved,f.c).ok,true);
 for(const patch of [{x:200,y:200,rotation:90,layer:1},{...fixed.positions.A,rotation:0}]){
  const changed=verifyLayout(predictPlacementGeometry(saved,{A:patch}),f.c);assert.equal(changed.ok,false);assert.deepEqual(changed.fixedViolations,['A']);
 }
});
test('incremental and whole-board checks agree at exact native-envelope gaps',()=>{
 const f=nativeFixture(),view=nativePlacementView(f.board,f.raw,f.c),t=view.components[0],rules=buildRules(f.c.pcb);
 for(const x of [380,379.9999,450]){
   const moved=predictPlacementGeometry(f.raw,{A:{x,y:300,rotation:0,layer:1}});
   const one=checkPlacement(view,t,{x,y:300,rotationDeg:0,layerId:1},rules);
   assert.equal(one.ok,verifyLayout(moved,f.c).ok,'x='+x);
 }
});
test('unknown geometry or board bounds fail rather than becoming a hard PASS',()=>{
 const f=nativeFixture();f.board.components.push({ref:'UNKNOWN',componentId:'unknown',x:0,y:0,pads:[]});
 const r=checkPlacement(f.board,f.board.components[0],{x:100,y:100},buildRules(f.c.pcb));
 assert.equal(r.ok,false);assert.deepEqual(r.checks.find(c=>c.rule==='COMPONENT_COLLISION').unknown,['UNKNOWN']);
 delete f.board.outline;assert.equal(checkPlacement(f.board,f.board.components[0],{x:100,y:100},buildRules(f.c.pcb)).ok,false);
});
test('native local geometry rotates around a noncentral origin and flips at the bottom face',()=>{
 const f=nativeFixture(),row=f.raw.docs[1].recs[0];row.body.path=[10,0,'L',80,0,80,20,10,20,10,0];
 const node=nativePlacementNodes(f.raw,f.c)[0],box=geometryBox(node.geometry,{x:100,y:100,rotation:90,layer:2});
 assert.ok(Math.abs(box.x1-120)<1e-7);assert.ok(Math.abs(box.y1-180)<1e-7);
 const view=nativePlacementView(f.board,f.raw,f.c),r=checkPlacement(view,view.components[0],{x:100,y:100,rotationDeg:90,layerId:2},buildRules(f.c.pcb));assert.deepEqual(r.box,box);
});
test('compound native arcs are enclosed, unsupported curve grammar is rejected',()=>{
 const points=graphicEnvelope([-100,0,'ARC',-180,100,0,'ARC',-180,-100,0],2),b=pointsBox(points);
 assert.ok(b.x0<=-101&&b.x1>=101&&b.y0<=-101&&b.y1>=101);
 assert.deepEqual(graphicEnvelope([0,0,'BEZIER',1,2,3,4],1),[]);
});
test('opposite-face SMT projections may coincide; a through hole blocks both faces',()=>{
 const f=nativeFixture(),view=nativePlacementView(f.board,f.raw,f.c),t=view.components[0];
 assert.equal(checkPlacement(view,t,{x:450,y:300,layerId:2},buildRules(f.c.pcb)).ok,true);
 view.components[1].pads[0].through=true;
 assert.equal(checkPlacement(view,t,{x:450,y:300,layerId:2},buildRules(f.c.pcb)).ok,false);
});
test('renamed supply and ground nets retain functional service; custom headers are not ICs',()=>{
 const c={components:[{ref:'CORE_A',role:'ic'},{ref:'BYPASS_A'},{ref:'PORT_A',part:'CONN_2X30'}],nets:[{name:'SUPPLY_A',pins:['CORE_A.1','BYPASS_A.1','PORT_A.1']},{name:'RETURN_A',pins:['CORE_A.2','BYPASS_A.2']},{name:'DATA',pins:['CORE_A.3',...Array.from({length:30},(_,i)=>'PORT_A.'+(i+2))]}],pcb:{netRoles:{SUPPLY_A:'power',RETURN_A:'ground'}}};
 const r=classifyCircuit(c);assert.equal(r.byRef.get('BYPASS_A').role,'decoupling');assert.equal(r.byRef.get('BYPASS_A').servedBy.ref,'CORE_A');assert.equal(r.byRef.get('PORT_A').role,'connector');
});
test('two equivalent ICs on one rail do not create a guessed decoupling owner',()=>{
 const c={components:[{ref:'CORE_A',role:'ic'},{ref:'CORE_B',role:'ic'},{ref:'BYPASS'}],nets:[{name:'3V3',pins:['CORE_A.1','CORE_B.1','BYPASS.1']},{name:'GND',pins:['CORE_A.2','CORE_B.2','BYPASS.2']},{name:'DATA',pins:['CORE_A.3','CORE_B.3']}],pcb:{}};
 const uncertain=classifyCircuit(c).byRef.get('BYPASS');assert.equal(uncertain.servedBy,null);assert.equal(uncertain.serviceCandidates.length,2);
 c.components[2].servedBy={ref:'CORE_B',rail:'3V3'};assert.equal(classifyCircuit(c).byRef.get('BYPASS').servedBy.ref,'CORE_B');
 c.components[2].servedBy={ref:'MISSING',rail:'3V3'};assert.equal(classifyCircuit(c).byRef.get('BYPASS').role,'UNKNOWN');
});
test('explicit ordinary capacitors and partially connected ICs retain distinct roles',()=>{
 const c={components:[{ref:'CORE',role:'ic'},{ref:'FILTER',role:'capacitor'}],nets:[{name:'RESET',pins:['CORE.1','FILTER.1']},{name:'GND',pins:['CORE.2','FILTER.2']}],pcb:{}};
 assert.equal(classifyCircuit(c).byRef.get('FILTER').role,'capacitor');
 const board={components:[{ref:'CORE',pads:Array.from({length:16},(_,i)=>({padNumber:String(i+1),net:i===0?'3V3':i===1?'GND':''}))},{ref:'FILTER',pads:[{padNumber:'1',net:'3V3'},{padNumber:'2',net:'GND'}]}]};
 const roles=classifyBoard(board);assert.equal(roles.byRef.get('CORE').role,'ic');assert.equal(roles.byRef.get('FILTER').servedBy.ref,'CORE');
});
test('no-net and unknown-role parts get checked geometry candidates only',()=>{
 const f=nativeFixture();f.board.components[0].pads[0].net='NC';
 const r=placementCandidates(f.board,f.board.components[0],buildRules(f.c.pcb),{count:3});assert.equal(r.ok,true);assert.equal(r.electricalAssessment,'NOT_VERIFIED');assert.ok(r.candidates.every(c=>checkPlacement(f.board,f.board.components[0],c,buildRules(f.c.pcb)).ok));
});
test('review DRC admits only complete connection leaves; nested clearance, malformed and missing evidence fail',()=>{
 const leaf={errorType:'Connection Error'},row={name:'Connection Error',list:[{list:[leaf]}]};
 assert.equal(layoutDrcEvidence({drc:[]}).ok,true);assert.equal(layoutDrcEvidence({drc:[row]}).ok,true);
 assert.equal(layoutDrcEvidence({drc:[{...row,list:[leaf,{errorType:'Clearance Error'}]}]}).ok,false);
 for(const drc of [null,{},[{name:'Connection Error'}],['invalid']])assert.equal(layoutDrcEvidence({drc}).ok,false);
 assert.equal(layoutDrcEvidence({drc:[],drcError:'failed'}).ok,false);
});
test('layout DRC counts each violation once without trusting nested explanation duplicates',()=>{
 const leaf={errorType:'Connection Error',explanation:{errData:{errorType:'No Connection'}}};
 const row={name:'Connection Error',list:[{list:[leaf,structuredClone(leaf)]}]};
 assert.equal(layoutDrcEvidence({drc:[row]}).connectionErrors,2);
 const changed=structuredClone(row);changed.list[0].list[0].explanation.errData.errorType='Clearance Error';
 assert.equal(layoutDrcEvidence({drc:[changed]}).ok,false);
});
test('bounded packing stays legal after designator renaming, ordering and negative translation',()=>{
 for(const count of [4,17,41])for(const reverse of [false,true]){
  const comps=Array.from({length:count},(_,i)=>({ref:'PART_'+i}));if(reverse)comps.reverse();
  const dimensions=Object.fromEntries(comps.map((c,i)=>[c.ref,{w:30+(i%3)*20,h:20+(i%2)*15}]));
  const r=autoPlace({comps,nets:[],footprints:dimensions,outline:{minX:-500,minY:-700,maxX:500,maxY:500}});
  assert.equal(r.ok,true,JSON.stringify(r.diagnostics));assert.equal(r.positions.size,count);assert.deepEqual(r.diagnostics.outside,[]);assert.deepEqual(r.diagnostics.remainingConflicts,[]);
 }
});
