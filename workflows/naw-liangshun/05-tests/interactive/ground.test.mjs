import test from 'node:test';
import assert from 'node:assert/strict';
import { buildGroundPlan, verifyGroundCold, applyGroundConnectivityProof } from '../../02-pcb-generator/assets/runtime/interactive/ground.mjs';
import {groundBindingFixture} from './ground-binding-fixture.mjs';
const constraints = { pcb: { gndByPour: true, groundNets: ['RETURN'], layers: 2,
  signalWidthMil: 10, clearanceMil: 8, edgeClearanceMil: 20,
  outline:[0,0,'L',0,1000,1000,1000,1000,0,0,0],
  groundPour: { net: 'RETURN', layers: [1, 2], insetMil: 20, viaDiameterMil: 24,
    viaHoleMil: 12, accessWidthMil: 10, minExtensionMil: 16, maxExtensionMil: 80, stepMil: 8 } } };
const board = () => ({ copperLayers: 2, components: [{ ref: 'X9', x: 400, y: 400,
  pads: [{ padNumber: 'A', net: 'RETURN', x: 450, y: 400, hw: 10, hh: 10, layerId: 1 }] }],
  lines: [], vias: [], pours: [], outline: { bbox: { x0: 0, y0: 0, x1: 1000, y1: 1000 },
    path: [0, 0, 'L', 0, 1000, 1000, 1000, 1000, 0, 0, 0] },
  nativeGroundRules: { defaultsOnly: true, copperClearanceMil: 10 } });
const plan = (b = board(), c = constraints) => buildGroundPlan(b, c, { taskId: 'test-ground', revision: 3, net: 'RETURN',rules:groundBindingFixture(b,c).rules });
test('ground uses the declared independent net and plans vias without ground LINE', () => {
  const b = board(), before = JSON.stringify(b), p = plan(b);
  assert.equal(JSON.stringify(b), before); assert.equal(p.net, 'RETURN');
  assert.equal(p.vias.length, 1); assert.equal(p.vias[0].access.status, 'RESERVED_NOT_CONNECTED');
  assert.equal(p.status, 'PLANNED_NOT_CONNECTED'); assert.deepEqual(p.layers, [1, 2]);
});
test('ground rejects multiple grounds, missing declared copper layers, unavailable native clearance, and overrides', () => {
  const c = structuredClone(constraints); c.pcb.groundNets.push('AGND');
  assert.throws(() => plan(board(), c), /独立地网/);
  assert.throws(() => plan({ ...board(), copperLayers: 4 }), /全部铜层/);
  assert.throws(() => plan({ ...board(), nativeGroundRules: { defaultsOnly: true, copperClearanceMil: 6 } }), /间距/);
  assert.throws(() => plan({ ...board(), nativeGroundRules: { defaultsOnly: false, copperClearanceMil: 10 } }), /覆盖/);
});
test('four-layer ground planning requires all four explicit layers and cold readback on each',()=>{
  const b={...board(),copperLayers:4},c=structuredClone(constraints);c.pcb.layers=4;c.pcb.groundPour.layers=[1,2,15,16];
  const p=plan(b,c);assert.deepEqual(p.layers,[1,2,15,16]);
  b.vias=p.vias.map((v,i)=>({...v,id:'v'+i}));
  b.pours=p.layers.map(layerId=>({net:'RETURN',layerId,fillCount:1,preserveSilos:false,fillMethod:'solid',polygon:[p.polygon]}));
  assert.equal(verifyGroundCold(b,p,{checked:true,total:0},true).status,'PASS');
  b.pours.pop();assert.equal(verifyGroundCold(b,p,{checked:true,total:0},true).status,'NOT_VERIFIED');
});
test('a nonrectangular outline cannot be replaced by its bounding box', () => {
  const b = board(); b.outline.path[5] = 990;
  assert.throws(() => plan(b), /矩形|斜边/);
});
test('existing pours and ordinary ground lines cannot be silently replaced', () => {
  assert.throws(() => plan({ ...board(), pours: [{ net: 'RETURN' }] }), /既有/);
  assert.throws(() => plan({ ...board(), lines: [{ net: 'RETURN' }] }), /普通地线/);
});
test('POUR boundaries, filled copper, and clean DRC alone do not prove a cold-open check', () => {
  const b = board(), p = plan(b);
  b.vias = p.vias.map((v, i) => ({ ...v, id: 'v' + i }));
  b.pours = [1, 2].map((layerId) => ({ net: 'RETURN', layerId, fillCount: 1, preserveSilos: false, fillMethod: 'solid', polygon: [p.polygon] }));
  assert.equal(verifyGroundCold(b, p, { checked: true, total: 0 }, false).status, 'NOT_VERIFIED');
  assert.equal(verifyGroundCold(b, p, { checked: false, total: 0 }, true).status, 'NOT_VERIFIED');
  assert.equal(verifyGroundCold(b, p, { checked: true, total: 1 }, true).status, 'NOT_VERIFIED');
  assert.equal(verifyGroundCold(b, p, { checked: true, total: 0 }, true).status, 'PASS');
  b.lines = p.accessLines.map((l,i)=>({...l,id:'legacy-ground'+i}));
  assert.equal(verifyGroundCold(b, p, { checked: true, total: 0 }, true).status, 'NOT_VERIFIED');
  b.lines = [];
  b.pours[0].polygon = [[1, 2, 'L', 3, 4]];
  assert.equal(verifyGroundCold(b, p, { checked: true, total: 0 }, true).status, 'NOT_VERIFIED');
});
test('ground proof changes only its own net and carries the native evidence source', () => {
  const conn = { nets: [{ net: 'RETURN', padCount: 4, status: 'UNCONNECTED' }, { net: 'S', padCount: 2, status: 'UNCONNECTED' }], totals: {} };
  assert.equal(applyGroundConnectivityProof(conn, { status: 'NOT_VERIFIED' }), conn);
  const proved = applyGroundConnectivityProof(conn, { status: 'PASS', net: 'RETURN' });
  assert.equal(proved.totals.unconnectedPads, 2); assert.equal(proved.totals.connected, 1);
  assert.equal(proved.nets[0].proofSource, 'cold-native-DRC-with-POURED');
});

test('explicit accessVias none plans pure four-layer pours without inventing SMD ground vias',()=>{
  const b={...board(),copperLayers:4};const c=structuredClone(constraints);c.pcb.layers=4;c.pcb.groundPour.layers=[1,2,15,16];c.pcb.groundPour.accessVias='none';
  const p=plan(b,c);assert.equal(p.layers.length,4);assert.equal(p.vias.length,0);assert.ok(p.pads.length>0);
});
test('ground preserves source-bound footprint vias through application and cold proof',()=>{
  const b=board(),c=structuredClone(constraints);c.pcb.groundAccess=false;c.pcb.groundPour.accessVias='none';
  b.components[0].componentId='parent';b.components[0].rotationDeg=90;b.components[0].layerId=2;
  const v={id:'parentthermal',net:'RETURN',x:410,y:420,diameterMil:24,holeMil:12,viaType:0,locked:false,
    footprintVia:{schema:'native-footprint-via/v1',componentId:'parent',ref:'X9',footprintUuid:'fp',localId:'thermal',localX:20,localY:10}};
  b.vias=[v];b.footprintVias={ok:true,count:1};
  const p=buildGroundPlan(b,c,{taskId:'preserved-via',revision:0,net:'RETURN'});
  assert.deepEqual(p.preservedGroundVias,[v]);assert.equal(p.vias.length,0);
  b.pours=p.layers.map(layerId=>({net:'RETURN',layerId,fillCount:1,preserveSilos:false,fillMethod:'solid',polygon:[p.polygon]}));
  assert.equal(verifyGroundCold(b,p,{checked:true,total:0},true).status,'PASS');
  const changed=structuredClone(b);changed.vias[0].x++;assert.equal(verifyGroundCold(changed,p,{checked:true,total:0},true).status,'NOT_VERIFIED');
  for(const mutate of [x=>delete x.vias[0].footprintVia,x=>x.footprintVias.ok=false,x=>x.vias[0].x++,x=>x.vias.push({...v,id:'unowned',footprintVia:undefined})]){
    const invalid=structuredClone(b);invalid.pours=[];mutate(invalid);assert.throws(()=>buildGroundPlan(invalid,c,{taskId:'bad-via',revision:0,net:'RETURN'}),/地孔/);
  }
});
