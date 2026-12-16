import test from 'node:test';
import assert from 'node:assert/strict';
import { buildGroundPlan, buildGroundRepairPlan, groundPlannerGeometry, verifyGroundApplication } from '../../02-pcb-generator/assets/runtime/interactive/ground.mjs';
import { parseSimpleOutline, outlinePointInset, outlinePolygonInset } from '../../02-pcb-generator/assets/runtime/scripts/pcb-simple-outline.mjs';
import {groundBindingFixture} from './ground-binding-fixture.mjs';

const path=[0,0,'L',800,0,800,600,500,600,500,300,300,300,300,600,0,600,0,0];
const constraints={pcb:{layers:2,gndByPour:true,groundNets:['RETURN'],signalWidthMil:8,clearanceMil:6,edgeClearanceMil:12,outline:path,
  groundPour:{net:'RETURN',layers:[1,2],insetMil:20,viaDiameterMil:24,viaHoleMil:12.1,
    accessWidthMil:8,minExtensionMil:24,maxExtensionMil:64,stepMil:8,accessVias:'none'},
  groundAccess:{widthMil:8,minExtensionMil:24,maxExtensionMil:64,stepMil:8}}};
const board=()=>({copperLayers:2,components:[{ref:'P',x:100,y:100,pads:[{padNumber:'1',net:'RETURN',
  x:100,y:100,hw:10,hh:10,w:20,h:20,layerId:1,shape:'RECT',rotationDeg:0}]}],lines:[],vias:[],pours:[],solidFills:[],
  outline:{path,bbox:{x0:0,y0:0,x1:800,y1:600}},nativeGroundRules:{defaultsOnly:true,copperClearanceMil:10}});
const plan=(b=board(),c=constraints)=>buildGroundPlan(b,c,{taskId:'concave-ground',revision:1,net:'RETURN',rules:groundBindingFixture(b,c).rules});

test('ground plan uses the inset concave polygon and retains reservation-only semantics',()=>{
  const b=board(),before=JSON.stringify(b),p=plan(b),shape=parseSimpleOutline(p.polygon);
  assert.equal(shape.ok,true,shape.reason);
  assert.equal(shape.points.length,8);
  assert.equal(outlinePolygonInset(b.outline,shape.points),20);
  assert(outlinePointInset(shape,400,450)<0);
  assert.equal(p.accessMode,'reservation-only');
  assert.equal(p.status,'PLANNED_NOT_CONNECTED');
  assert.equal(p.vias.length,0);
  assert.equal(p.accessLines.length,0);
  assert.equal(JSON.stringify(b),before);
});

test('ground planner adapter carries the actual notch segments and rejects stale bbox',()=>{
  const b=board(),args=groundPlannerGeometry(b,constraints,'RETURN');
  assert.equal(args.outlineSegs.length,8);
  assert(outlinePointInset(args.outline,400,450)<0);
  b.outline.bbox.x1++;
  assert.throws(()=>groundPlannerGeometry(b,constraints,'RETURN'),/板框/);
});

test('ground vias use the inset polygon rather than its outer bounding rectangle',()=>{
  const b=board(),c=structuredClone(constraints);c.pcb.groundPour.accessVias='auto';
  const pad=b.components[0].pads[0];Object.assign(pad,{x:260,y:450});
  const p=plan(b,c),shape=parseSimpleOutline(p.polygon);
  assert.equal(p.vias.length,1);
  assert(p.vias.every(v=>outlinePointInset(shape,v.x,v.y)>=v.diameterMil/2));
});

test('concave ground readback still rejects protected object changes',()=>{
  const before=board(),p=plan(before),after=structuredClone(before);
  after.pours=p.layers.map((layerId,i)=>({id:'p'+i,net:'RETURN',layerId,fillCount:1,preserveSilos:false,fillMethod:'solid',polygon:[p.polygon]}));
  assert.equal(verifyGroundApplication(before,after,p).ok,true);
  after.components[0].x++;
  assert.equal(verifyGroundApplication(before,after,p).ok,false);
});

test('native reversed pour rings match only the same complete boundary',()=>{
  const before=board(),p=plan(before),after=structuredClone(before);
  const shape=parseSimpleOutline(p.polygon);
  const points=[...shape.points].reverse();
  const rotated=[...points.slice(3),...points.slice(0,3)];
  const polygon=[...rotated[0],'L',...rotated.slice(1).flat(),...rotated[0]];
  after.pours=p.layers.map((layerId,i)=>({id:'p'+i,net:'RETURN',layerId,fillCount:1,preserveSilos:false,fillMethod:'solid',polygon:structuredClone(polygon)}));
  assert.equal(verifyGroundApplication(before,after,p).ok,true);
  const noise=structuredClone(after);noise.pours[0].polygon[3]+=1e-10;
  assert.equal(verifyGroundApplication(before,noise,p).ok,true);
  const changed=structuredClone(after);changed.pours[0].polygon[3]+=.001;
  assert.equal(verifyGroundApplication(before,changed,p).ok,false);
  const bridge=structuredClone(after);bridge.pours[0].polygon=[20,20,'L',780,20,780,580,20,580,20,20];
  assert.equal(verifyGroundApplication(before,bridge,p).ok,false);
  const multi=structuredClone(after);multi.pours[0].polygon=[polygon,polygon];
  assert.equal(verifyGroundApplication(before,multi,p).ok,false);
  const open=structuredClone(after);open.pours[0].polygon=polygon.slice(0,-2);
  assert.equal(verifyGroundApplication(before,open,p).ok,false);
  const crossing=structuredClone(after);crossing.pours[0].polygon=[20,20,'L',780,580,780,20,20,580,20,20];
  assert.equal(verifyGroundApplication(before,crossing,p).ok,false);
});

test('unsupported offsets stop without replacing a narrow-neck board with a rectangle',()=>{
  const b=board();b.outline={path:[0,0,'L',100,0,100,40,200,40,200,0,300,0,300,100,200,100,200,60,100,60,100,100,0,100,0,0],
    bbox:{x0:0,y0:0,x1:300,y1:100}};
  assert.throws(()=>plan(b),/尚未验证/);
});

test('ground repair rejects existing pour boundaries that bridge the real notch',()=>{
  const b=board(),p=plan(b);
  b.pours=p.layers.map((layerId,i)=>({id:'p'+i,net:'RETURN',layerId,fillCount:1,preserveSilos:false,fillMethod:'solid',polygon:[p.polygon]}));
  const options={taskId:'concave-repair',revision:2,net:'RETURN',padKeys:['P:1']};
  assert.equal(buildGroundRepairPlan(b,constraints,options).accessMode,'reservation-only');
  b.pours[0].polygon=[[20,20,'L',780,20,780,580,20,580,20,20]];
  assert.throws(()=>buildGroundRepairPlan(b,constraints,options),/既有铺铜边界/);
});
