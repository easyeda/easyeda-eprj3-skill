import test from 'node:test';
import assert from 'node:assert/strict';
import { insetOrthogonalOutline } from '../pcb-orthogonal-inset.mjs';
import { parseSimpleOutline, outlinePointInset, outlinePolygonInset } from '../pcb-simple-outline.mjs';
import { groundCorridorFits, planGroundAccess, verifyGroundAccess } from '../pcb-ground-access.mjs';
import { teardropClearanceContext, teardropClearanceFits } from '../pcb-teardrop-geometry.mjs';

const notch = [0,0,'L',400,0,400,300,250,300,250,150,150,150,150,300,0,300,0,0];
const outline = parseSimpleOutline(notch);
const boundary = { outline, bounds:{minX:0,minY:0,maxX:400,maxY:300}, outlineSegs:outline.segments };
const empty = () => ({...boundary,pads:[],lines:[],vias:[]});
const segment = (x1,y1,x2,y2) => ({net:'RETURN',layer:1,w:8,x1,y1,x2,y2});
const path = points => [...points[0],'L',...points.slice(1).flat(),...points[0]];

test('orthogonal inward offset follows the notch and preserves both orientations', () => {
  const before=JSON.stringify(outline),inset=insetOrthogonalOutline(outline,10);
  assert.equal(inset.ok,true,inset.reason);
  assert.equal(outlinePolygonInset(outline,inset.outline.points),10);
  assert(outlinePointInset(inset.outline,200,200)<0);
  assert(outlinePointInset(inset.outline,50,200)>0);
  const reversed=insetOrthogonalOutline(path([...outline.points].reverse()),10);
  assert.equal(reversed.ok,true,reversed.reason);
  const sorted=points=>points.map(point=>point.join(':')).sort();
  assert.deepEqual(sorted(inset.outline.points),sorted(reversed.outline.points));
  assert.equal(JSON.stringify(outline),before);
});

test('straight offset rejects edge collapse, narrow-neck split and slanted boundaries', () => {
  const neck=[0,0,'L',100,0,100,40,200,40,200,0,300,0,300,100,200,100,200,60,100,60,100,100,0,100,0,0];
  assert.equal(insetOrthogonalOutline(neck,9).ok,true);
  for(const width of [10,11,55]){
    const result=insetOrthogonalOutline(neck,width);
    assert.equal(result.ok,false);
    assert.equal(result.status,'NOT_VERIFIED');
  }
  assert.equal(insetOrthogonalOutline([0,0,'L',100,0,100,50,0,50,0,0],25).ok,false);
  assert.equal(insetOrthogonalOutline([0,0,'L',100,0,90,100,0,100,0,0],5).ok,false);
});

test('collinear orthogonal vertices remain supported without manufacturing extra regions', () => {
  const input=[0,0,'L',200,0,400,0,400,300,0,300,0,0];
  const result=insetOrthogonalOutline(input,10);
  assert.equal(result.ok,true,result.reason);
  assert.deepEqual(result.bbox,{x0:10,x1:390,y0:10,y1:290});
  assert.equal(result.outline.points.length,4);
});

test('ground corridors must lie inside the board, not merely far from its edges', () => {
  assert.equal(groundCorridorFits([segment(180,220,220,220)],empty()),false);
  assert.equal(groundCorridorFits([segment(100,220,300,220)],empty()),false);
  assert.equal(groundCorridorFits([segment(50,50,350,50)],empty()),true);
});

test('ground access chooses actual lobe space and never uses the notch', () => {
  const pad={k:'PORT:1',ref:'PORT',num:'1',net:'RETURN',x:120,y:240,rx:120,ry:240,layer:1,through:false,
    shape:'RECT',hw:10,hh:10,ang:0};
  const args={...empty(),pads:[pad],nets:[{name:'RETURN',pins:[]}],groundNet:'RETURN',copperLayers:2,
    groundAccess:{widthMil:8,minExtensionMil:24,maxExtensionMil:64,stepMil:8}};
  const plan=planGroundAccess(args);
  assert.equal(plan.status,'RESERVED_NOT_CONNECTED');
  assert.equal(plan.unplanned.length,0);
  assert.equal(plan.vias.length,1);
  assert(plan.vias.every(via=>outlinePointInset(outline,via.x,via.y)>via.diameter/2));
  assert.equal(verifyGroundAccess(plan,{lines:[],vias:plan.vias},args).ok,true);
  const outside={...args,pads:[{...pad,x:200,y:240,rx:200,ry:240}]};
  assert.equal(planGroundAccess(outside).unplanned.length,1);
});

test('teardrops wholly in a notch or spanning it fail even with all vertices in the bbox', () => {
  const context=teardropClearanceContext(empty());
  const inNotch=[[180,210],[220,210],[220,230],[180,230]];
  const spanning=[[100,210],[300,210],[300,230],[100,230]];
  assert.equal(teardropClearanceFits(inNotch.map(([x,y])=>({x,y})),{net:'S',layer:1},context),false);
  assert.equal(teardropClearanceFits(spanning.map(([x,y])=>({x,y})),{net:'S',layer:1},context),false);
  const inside=[[80,70],[120,60],[120,80]];
  assert.equal(teardropClearanceFits(inside.map(([x,y])=>({x,y})),{net:'S',layer:1},context),true);
});

test('legacy closed outline segments use the same true containment check', () => {
  const data=empty();delete data.outline;
  const outside=[{x:180,y:210},{x:220,y:210},{x:220,y:230},{x:180,y:230}];
  assert.equal(teardropClearanceFits(outside,{net:'S',layer:1},teardropClearanceContext(data)),false);
  data.outlineSegs=data.outlineSegs.map(e=>[e.x1,e.y1,e.x2,e.y2]);
  assert.equal(groundCorridorFits([segment(180,220,220,220)],data),false);
});

test('malformed declared boundaries do not fall back to bounding rectangles', () => {
  const data={...empty(),outline:{path:[0,0,'L',400,0,400,300]}};
  assert.equal(groundCorridorFits([segment(50,50,350,50)],data),false);
  assert.throws(()=>teardropClearanceContext(data),/not verified/);
  const badOffset=insetOrthogonalOutline(data.outline,10);
  assert.equal(badOffset.status,'NOT_VERIFIED');
});
