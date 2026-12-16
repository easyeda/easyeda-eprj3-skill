import test from 'node:test';
import assert from 'node:assert/strict';
import { brokenSignalNets, padCenterDeviation, healEndpointGaps } from '../pcb-connectivity.mjs';

test('1mil 端点缺口：共线延伸、拐角补桥后连通', () => {
  const pads = [pad('R1:1', 'A', 0, 0), pad('R2:1', 'A', 100, 50)];
  const lines = [line('a', 'A', 0, 0, 50, 0), line('b', 'A', 51, 0, 100, 0), line('c', 'A', 100, 1, 100, 50)];
  assert.equal(brokenSignalNets({ pads, vias: [], lines }).length, 1);
  const h = healEndpointGaps(lines, { pads, vias: [] });
  assert.ok(h.healed.length >= 2);
  assert.deepEqual(brokenSignalNets({ pads, vias: [], lines: h.lines }), []);
});

test('缺口超过上限不补，异网不补', () => {
  const pads = [pad('R1:1', 'A', 0, 0), pad('R2:1', 'A', 100, 0)];
  const lines = [line('a', 'A', 0, 0, 40, 0), line('b', 'A', 50, 0, 100, 0), line('x', 'B', 41, 0, 49, 0)];
  const h = healEndpointGaps(lines, { pads, vias: [] });
  assert.equal(h.healed.length, 0);
});
test('非共线小缺口用支撑线交点连接，避免在焊盘旁追加无法做泪滴的碎桥',()=>{
  const pads=[pad('A:1','N',50.3,100),pad('B:1','N',100.6,200)];
  const lines=[line('a','N',50.3,100,50.3,150,20),line('b','N',50.6,150,100.6,200,20)];
  assert.equal(brokenSignalNets({pads,lines,vias:[]}).length,1);
  const before=JSON.stringify(lines),h=healEndpointGaps(lines,{pads});
  assert.equal(h.lines.length,2);assert.equal(h.healed[0].mode,'intersection');assert.equal(JSON.stringify(lines),before);
  assert.equal(brokenSignalNets({pads,lines:h.lines,vias:[]}).length,0);
  assert.ok(Math.abs(h.lines[0].x2-h.lines[1].x1)<1e-7 && Math.abs(h.lines[0].y2-h.lines[1].y1)<1e-7);
  const rejected=healEndpointGaps(lines,{pads,accepts:()=>false});assert.deepEqual(rejected.lines,lines);assert.equal(rejected.healed.length,0);
});
test('T支路的亚mil缺口连接到长线中部，不能只搜索长线的两个端点',()=>{
  const pads=[pad('A:1','N',50.3,100),pad('B:1','N',50.3,200),pad('C:1','N',150,150)];
  const lines=[line('trunk','N',50.3,100,50.3,200,20),line('branch','N',50.8,150,150,150,20)];
  assert.equal(brokenSignalNets({pads,lines,vias:[]}).length,1);
  const h=healEndpointGaps(lines,{pads});assert.equal(h.lines.length,2);assert.equal(h.healed[0].mode,'intersection');
  assert.deepEqual(h.lines[0],lines[0]);assert.equal(brokenSignalNets({pads,lines:h.lines,vias:[]}).length,0);
});

const pad = (k, net, x, y, extra = {}) => ({ k, net, x, y, rx: x, ry: y, hw: 5, hh: 5, ang: 0, layer: 1, through: false, multi: true, ...extra });
const line = (id, net, x1, y1, x2, y2, w = 5, layer = 1) => ({ id, net, layer, x1, y1, x2, y2, w });

test('原生合并后的长线中部穿过过孔仍能跨层连接，异网孔不能连接',()=>{
  const pads=[pad('A:1','BUS',-100,0),pad('B:1','BUS',0,100,{layer:2})],lines=[line('long','BUS',-100,0,100,0,8),line('bottom','BUS',0,0,0,100,8,2)],via={net:'BUS',x:0,y:0,diameter:24.02,holeDiameter:12.01};
  assert.deepEqual(brokenSignalNets({pads,lines,vias:[via]}),[]);
  assert.equal(brokenSignalNets({pads,lines,vias:[]}).length,1);
  assert.equal(brokenSignalNets({pads,lines,vias:[{...via,net:'OTHER'}]}).length,1);
});

test('两段走线经 1mil 桥接段相连：连通', () => {
  const g = { pads: [pad('R1:1', 'A', 0, 0), pad('R2:1', 'A', 100, 0)], vias: [],
    lines: [line('a', 'A', 0, 0, 50, 0), line('bridge', 'A', 50, 0, 51, 0), line('b', 'A', 51, 0, 100, 0)] };
  assert.deepEqual(brokenSignalNets(g), []);
});

test('删掉桥接段后两端各自成岛：报断网', () => {
  const g = { pads: [pad('R1:1', 'A', 0, 0), pad('R2:1', 'A', 100, 0)], vias: [],
    lines: [line('a', 'A', 0, 0, 50, 0), line('b', 'A', 52, 0, 100, 0)] };
  const r = brokenSignalNets(g);
  assert.equal(r.length, 1);
  assert.equal(r[0].net, 'A');
  assert.equal(r[0].islands, 2);
});

test('换层经过孔相连；GND 不参与判定', () => {
  const g = { pads: [pad('U1:1', 'B', 0, 0), pad('U2:1', 'B', 100, 0, { layer: 2 }), pad('C1:2', 'GND', 0, 50), pad('C2:2', 'GND', 100, 50)],
    vias: [{ net: 'B', x: 50, y: 0, diameter: 24 }],
    lines: [line('t', 'B', 0, 0, 50, 0), line('b', 'B', 50, 0, 100, 0, 5, 2)] };
  assert.deepEqual(brokenSignalNets(g), []);
});

test('2 层板上经内层走线的网络判为断开', () => {
  const g = { pads: [pad('U1:1', 'D', 0, 0), pad('U2:1', 'D', 100, 0)],
    vias: [{ net: 'D', x: 0, y: 0, diameter: 24 }, { net: 'D', x: 100, y: 0, diameter: 24 }],
    lines: [line('i', 'D', 0, 0, 100, 0, 5, 16)] };
  assert.deepEqual(brokenSignalNets(g, { copperLayers: 4 }), []);
  assert.equal(brokenSignalNets(g, { copperLayers: 2 }).length, 1);
});

test('异层焊盘不与走线相连', () => {
  const g = { pads: [pad('U1:1', 'C', 0, 0), pad('U2:1', 'C', 100, 0, { layer: 2 })], vias: [],
    lines: [line('t', 'C', 0, 0, 100, 0)] };
  assert.equal(brokenSignalNets(g).length, 1);
});

test('盘心偏差使用未取整坐标，0.1mil 网格量化不超过 0.0707', () => {
  const g = { pads: [pad('R1:1', 'A', 0, 0, { rx: 10.05, ry: 20.05 }), pad('R2:1', 'A', 100, 0)], vias: [],
    lines: [line('a', 'A', 10.1, 20.1, 100, 0)] };
  const r = padCenterDeviation(g);
  assert.ok(r.maxMil <= 0.071, String(r.maxMil));
  assert.equal(r.worst.pad, 'R1:1');
});
