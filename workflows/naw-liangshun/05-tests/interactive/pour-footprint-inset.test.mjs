import test from 'node:test';
import assert from 'node:assert/strict';
import {excludeFootprintBoundaries} from '../../02-pcb-generator/assets/runtime/scripts/pcb-pour-footprint-inset.mjs';
import {insetOrthogonalOutline} from '../../02-pcb-generator/assets/runtime/scripts/pcb-orthogonal-inset.mjs';
import {outlinePointInset} from '../../02-pcb-generator/assets/runtime/scripts/pcb-simple-outline.mjs';
import {copperPolygonClearsKeepouts} from '../../02-pcb-generator/assets/runtime/scripts/pcb-copper-boundary.mjs';
const outline=[0,0,'L',1000,0,1000,1000,0,1000,0,0];
const inset=()=>insetOrthogonalOutline(outline,20);
const boundaries=segments=>({ok:true,unit:'mil',items:[{id:'connector-edge',segments}]});
test('footprint strokes connected to board edge produce a conservative simple pour notch',()=>{
  const b=boundaries([{x1:0,y1:300,x2:200,y2:300},{x1:200,y1:300,x2:200,y2:700},{x1:200,y1:700,x2:0,y2:700}]);
  const p=excludeFootprintBoundaries(inset(),b,20);assert.equal(p.ok,true);
  assert.ok(outlinePointInset(p.outline,150,500)<0);assert.ok(outlinePointInset(p.outline,250,500)>0);
  assert.ok(outlinePointInset(p.outline,10,900)<0);assert.ok(outlinePointInset(p.outline,100,100)>0);
});
test('interior holes, separated regions, invalid metadata and complex boundaries fail closed',()=>{
  assert.equal(excludeFootprintBoundaries(inset(),boundaries([{x1:400,y1:400,x2:600,y2:400}]),20).ok,false);
  assert.equal(excludeFootprintBoundaries(inset(),boundaries([{x1:500,y1:0,x2:500,y2:1000}]),20).ok,false);
  assert.equal(excludeFootprintBoundaries(inset(),{ok:false,reason:'missing source'},20).ok,false);
  assert.equal(excludeFootprintBoundaries(inset(),boundaries([{x1:0,y1:NaN,x2:200,y2:300}]),20).ok,false);
});
test('slanted stroke AABB is excluded without claiming exact curved geometry',()=>{
  const p=excludeFootprintBoundaries(inset(),boundaries([{x1:0,y1:300,x2:200,y2:320}]),20);
  assert.equal(p.ok,true);assert.ok(outlinePointInset(p.outline,100,315)<0);
  assert.match(p.method,/conservative/);
});
test('one conservative pour ring avoids all footprint prohibitions',()=>{
  const b={ok:true,unit:'mil',items:[],copperKeepouts:[{id:'R',layers:[1,15],bounds:{x0:40,y0:470,x1:120,y1:530}}]};
  const p=excludeFootprintBoundaries(inset(),b,20);
  assert.equal(p.ok,true,JSON.stringify(p));
  assert.ok(outlinePointInset(p.outline,110,500)<0);
  assert.ok(outlinePointInset(p.outline,150,500)>0);
  assert.equal(copperPolygonClearsKeepouts(p.outline.points,15,b,20),true);
});
