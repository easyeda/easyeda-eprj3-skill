import test from 'node:test';
import assert from 'node:assert/strict';
import { chamferPolylineVariants, routeStyleMetrics, routeStyleScore, createRouteStyleContext } from '../../02-pcb-generator/assets/runtime/interactive/route-style.mjs';
import { pathCandidates, validateCustomPath } from '../../02-pcb-generator/assets/runtime/interactive/candidates.mjs';
import { buildRules } from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';
import { pcbRouteQuality } from '../../02-pcb-generator/assets/runtime/scripts/pcb-route-quality.mjs';
import { inspectRoutingQuality } from '../../02-pcb-generator/assets/runtime/interactive/routing-quality.mjs';

const segment = (a,b,extra={}) => ({net:'DATA',layerId:1,x1:a[0],y1:a[1],x2:b[0],y2:b[1],widthMil:8,...extra});
const segments = (points) => points.slice(1).map((p,i) => segment(points[i],p));
const fixture = () => ({copperLayers:2,readIntegrity:{complete:true},
  components:[{ref:'A',x:80,y:80,pads:[{net:'DATA',padNumber:'1',x:80,y:80,hw:10,hh:10,layerId:1}]},
    {ref:'B',x:340,y:240,pads:[{net:'DATA',padNumber:'1',x:340,y:240,hw:10,hh:10,layerId:1}]}],
  outline:{bbox:{x0:0,y0:0,x1:500,y1:400},polygon:[[0,0],[500,0],[500,400],[0,400]]},lines:[],vias:[],pours:[]});
const rules=buildRules({signalWidthMil:8,clearanceMil:6,edgeClearanceMil:12,layers:2});

test('route style distinguishes orientation from a right-angle bend and breaks at vias/layers',()=>{
  const path=segments([[0,0],[100,0],[100,100]]);
  assert.equal(routeStyleMetrics(path).rightAngleBends,1);
  assert.equal(routeStyleMetrics(segments([[0,0],[100,0],[200,100]])).rightAngleBends,0);
  assert.equal(routeStyleMetrics([path[0],{action:'create_via',parameters:{x:100,y:0}},path[1]]).bends,0);
  assert.equal(routeStyleMetrics([path[0],{...path[1],layerId:2}]).bends,0);
  assert.equal(routeStyleMetrics([path[0],{...path[1],net:'OTHER'}]).bends,0);
});

test('bounded chamfer keeps endpoints, uses 45-degree segments and handles adjacent short bends',()=>{
  const points=[[0,0],[100,0],[100,6],[200,6]],variants=chamferPolylineVariants(points);
  assert.ok(variants.length>0&&variants.length<=5);
  for(const v of variants){
    assert.deepEqual(v.points[0],points[0]);assert.deepEqual(v.points.at(-1),points.at(-1));
    const lines=segments(v.points);
    assert.ok(lines.every(s=>Math.hypot(s.x2-s.x1,s.y2-s.y1)>.01));
    assert.ok(lines.every(s=>Math.abs(s.x2-s.x1)<1e-6||Math.abs(s.y2-s.y1)<1e-6
      ||Math.abs(Math.abs(s.x2-s.x1)-Math.abs(s.y2-s.y1))<1e-6));
  }
  assert.ok(variants.some(v=>routeStyleMetrics(segments(v.points)).rightAngleBends===0));
});

test('45-degree preference has a finite, explicit cost and cannot outweigh arbitrary length',()=>{
  const right=routeStyleScore(segments([[0,0],[100,0],[100,100]]));
  const chamfer=routeStyleScore(segments([[0,0],[92,0],[100,8],[100,100]]));
  assert.ok(chamfer.scoreMil<right.scoreMil);
  const long=routeStyleScore(segments([[0,0],[300,300],[100,100]]));
  assert.ok(long.scoreMil>right.scoreMil);
  assert.equal(right.penaltyMil,25);
});

test('path suggestions prefer legal 45-degree geometry and every variant retains unified checks',()=>{
  const b=fixture(),result=pathCandidates(b,{net:'DATA',from:{ref:'A',padNumber:'1'},to:{ref:'B',padNumber:'1'},
    searchBudget:{maxShapes:300,maxDurationMs:1000}},rules,{count:8});
  assert.ok(result.ok);assert.equal(result.candidates[0].style.rightAngleBends,0);
  assert.ok(result.candidates.every(c=>c.score>=c.lengthMil));
  assert.equal(result.scoring.rightAnglePenaltyMil,24);
  for(const c of result.candidates) assert.ok(validateCustomPath(b,{net:'DATA',segments:c.segments},rules).ok);
  const block={net:'BLOCK',layerId:1,x1:100,y1:90,x2:310,y2:90,widthMil:20};
  const bad=validateCustomPath({...b,lines:[block]},{net:'DATA',segments:segments([[80,80],[320,80],[340,100],[340,240]])},rules);
  assert.equal(bad.ok,false);assert.ok(bad.failed.some(f=>f.rule.includes('CLEARANCE')));
});

test('near-aligned pad centers do not produce native-discarded tiny stubs',()=>{
  const b=fixture();
  b.components[0].pads[0].y=80.1;
  b.components[1].pads[0].y=80;
  for(const reverse of [false,true]){
    const result=pathCandidates(b,{net:'DATA',from:{ref:reverse?'B':'A',padNumber:'1'},
      to:{ref:reverse?'A':'B',padNumber:'1'},searchBudget:{maxShapes:300,maxDurationMs:1000}},rules,{count:8});
    assert.ok(result.ok);
    for(const c of result.candidates){
      assert.ok(c.segments.every(s=>Math.hypot(s.x2-s.x1,s.y2-s.y1)>=0.6));
      assert.ok(validateCustomPath(b,{net:'DATA',segments:c.segments},rules).ok);
      const first=c.segments[0],last=c.segments.at(-1);
      assert.equal(first.y1,reverse?80:80.1);assert.equal(last.y2,reverse?80.1:80);
    }
  }
});

test('actual-copper angle reporting separates simple exposed bends from pad/via/branch junctions',()=>{
  const lines=segments([[100,100],[200,100],[200,200]]).map(l=>({...l,layer:1,w:8}));
  const a=pcbRouteQuality({pads:[],lines,vias:[]});assert.equal(a.rightAngleBends.length,1);
  const branch=pcbRouteQuality({pads:[],lines:[...lines,{...segment([200,100],[300,100]),layer:1,w:8}],vias:[]});
  assert.equal(branch.rightAngleBends.length,0);assert.ok(branch.protectedRightAngleJunctions.length>=1);
  const via=pcbRouteQuality({pads:[],lines,vias:[{net:'DATA',x:200,y:100,diameter:24,holeDiameter:12}]});
  assert.equal(via.rightAngleBends.length,0);assert.equal(via.protectedRightAngleJunctions[0].reason,'pad-or-via-anchor');
  const b=fixture(),inspection=inspectRoutingQuality({...b,lines:lines.map(({layer,w,...l})=>l)},rules);
  assert.equal(inspection.routeStyle.status,'OPTIMIZATION_RECOMMENDED');
});

const joinedBoard=()=>({...fixture(),components:[
  {ref:'A',x:80,y:80,pads:[{net:'DATA',padNumber:'1',x:80,y:80,hw:10,hh:10,layerId:1}]},
  {ref:'B',x:180,y:180,pads:[{net:'DATA',padNumber:'1',x:180,y:180,hw:10,hh:10,layerId:1}]}],
  lines:[{...segment([80,80],[180,80]),id:'existing'}]});

test('legal candidate and custom path score an exposed right-angle join with existing copper',()=>{
  const b=joinedBoard(),request={net:'DATA',from:{x:180,y:80},to:{ref:'B',padNumber:'1'}};
  const result=pathCandidates(b,request,rules,{count:5}),straight=result.candidates.find(c=>c.id==='straight');
  assert.ok(straight?.legal);assert.equal(straight.style.pathMetrics.rightAngleBends,0);
  assert.equal(straight.style.rightAngleBends,1);assert.equal(straight.styleStatus,'RIGHT_ANGLE_FALLBACK');
  assert.equal(straight.style.newExposedRightAngleBends[0].x,180);
  assert.equal(straight.style.scoreMil,straight.style.lengthMil+24);
  const custom=validateCustomPath(b,{net:'DATA',segments:straight.segments},rules);
  assert.ok(custom.ok);assert.equal(custom.style.rightAngleBends,1);
  assert.equal(custom.style.scoreMil,straight.style.scoreMil);
});

test('board-aware score exempts existing and proposed via anchors without losing the via cost',()=>{
  const b=joinedBoard(),line=segment([180,80],[180,180]);
  const via={net:'DATA',x:180,y:80,diameterMil:24,holeMil:12};
  const existing=routeStyleScore([line],{board:{...b,vias:[via]}});
  assert.equal(existing.rightAngleBends,0);assert.ok(existing.protectedRightAngleJunctions.length>0);
  const added=routeStyleScore([{action:'create_via',parameters:via},{action:'create_segment',parameters:line}],
    {board:b,viaPenaltyMil:80});
  assert.equal(added.rightAngleBends,0);assert.equal(added.vias,1);assert.equal(added.scoreMil,180);
  assert.ok(added.protectedRightAngleJunctions.every(c=>c.reason==='pad-or-via-anchor'));
});

test('board-aware score preserves pad anchors and same-net branch junctions',()=>{
  const b=joinedBoard(),line=segment([180,80],[180,180]);
  const pad={ref:'P',x:180,y:80,pads:[{net:'DATA',padNumber:'1',x:180,y:80,hw:12,hh:12,layerId:1}]};
  const anchored=routeStyleScore([line],{board:{...b,components:[...b.components,pad]}});
  assert.equal(anchored.rightAngleBends,0);
  assert.ok(anchored.protectedRightAngleJunctions.every(c=>c.reason==='pad-or-via-anchor'));
  const branch=routeStyleScore([line],{board:{...b,lines:[segment([80,80],[280,80])]}});
  assert.equal(branch.rightAngleBends,0);
  assert.ok(branch.protectedRightAngleJunctions.every(c=>c.reason==='branch-junction'));
});

test('board-aware score charges new bends only and keeps path-only metrics explicit',()=>{
  const b=joinedBoard();b.lines.push(...segments([[300,100],[320,100],[320,120]]));
  const line=segment([180,80],[180,180]),context=createRouteStyleContext(b);
  const scored=routeStyleScore([line],{board:b,context});
  assert.equal(scored.rightAngleBends,1);assert.equal(scored.newExposedRightAngleBends.length,1);
  assert.equal(scored.pathMetrics.rightAngleBends,0);
  assert.equal(routeStyleScore([line]).rightAngleBends,0);
  assert.match(routeStyleScore([line]).metricsScope,/existing copper joins are not inspected/);
  assert.equal(routeStyleScore([line],{board:b,context}).scoreMil,scored.scoreMil);
});

test('board-aware score counts internal exposed bends once and separates other layers and nets',()=>{
  const b=fixture(),path=segments([[80,80],[180,80],[180,180]]);
  const scored=routeStyleScore(path,{board:b});
  assert.equal(scored.rightAngleBends,1);assert.equal(scored.pathMetrics.rightAngleBends,1);
  assert.equal(scored.penaltyMil,25);
  const joined=joinedBoard(),line=segment([180,80],[180,180]);
  assert.equal(routeStyleScore([line],{board:{...joined,lines:joined.lines.map(l=>({...l,layerId:2}))}}).rightAngleBends,0);
  assert.equal(routeStyleScore([line],{board:{...joined,lines:joined.lines.map(l=>({...l,net:'OTHER'}))}}).rightAngleBends,0);
});
