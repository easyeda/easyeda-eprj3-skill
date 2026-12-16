import assert from 'node:assert/strict';
import test from 'node:test';
import { pcbRules, clearanceMm } from '../pcb-rules.mjs';
import { pcbLocalCheck, pcbRoute, finishCopper } from '../p2-pcbmaze.mjs';
import { pcbRouteQuality } from '../pcb-route-quality.mjs';
import { padCenterMil } from '../p2-lib.mjs';

test('焊盘中心直接采用 EDA 的 0.1mil 精度，避免双重取整', () => {
  assert.equal(padCenterMil(2442.559), 2442.6);
  assert.equal(padCenterMil(-7255.049), -7255);
  assert.notEqual(padCenterMil(Math.round(1000.049 * 100) / 100), padCenterMil(1000.049));
});

test('导出的精确间距与尺寸输入可复算，矩阵对称查询', () => {
  assert.equal(clearanceMm('Track', 'Board Outline'), 0.29972);
  assert.equal(clearanceMm('Board Outline', 'Track'), 0.29972);
  assert.equal(pcbRules.dpGap, 8);
  assert.equal(pcbRules.trackMin, 5);
});

test('0.25mm 铜箔板边间距必须被新规则拒绝', () => {
  const result = pcbLocalCheck({ pads: [], vias: [], lines: [
    { net: 'A', layer: 1, x1: 20, y1: 12.4, x2: 80, y2: 12.4, w: 5 },
  ], outlineSegs: [{ x1: 0, y1: 0, x2: 100, y2: 0 }] });
  assert.equal(result.ok, false);
  assert.equal(result.byType['clr-line-edge'], 1);
});

test('焊盘边缘搭接即使物理连通也不能通过中心端点门禁', () => {
  const pads = [0, 100].map((x, i) => ({ k: `U${i + 1}:1`, net: 'A', x, y: 0,
    hw: 5, hh: 5, ang: 0, layer: 1, shape: 'RECT', multi: true }));
  const lines = [{ net: 'A', layer: 1, x1: 4, y1: 0, x2: 96, y2: 0, w: 5 }];
  assert.equal(pcbLocalCheck({ pads, lines, vias: [], outlineSegs: [] }).ok, true);
  assert.equal(pcbRouteQuality({ pads, lines, vias: [] }).missingCenters.length, 2);
});

test('锐角与任意斜线失败，正交及135度折角通过', () => {
  const line = (x1, y1, x2, y2) => ({ net: 'A', layer: 1, x1, y1, x2, y2, w: 5 });
  assert.equal(pcbRouteQuality({ pads: [], vias: [], lines: [line(0, 0, 10, 0), line(10, 0, 0, 10)] }).acuteCorners.length, 1);
  assert.equal(pcbRouteQuality({ pads: [], vias: [], lines: [line(0, 0, 10, 0), line(10, 0, 20, 10)] }).ok, true);
  assert.equal(pcbRouteQuality({ pads: [], vias: [], lines: [line(0, 0, 10, 0), line(10, 0, 10, 10)] }).ok, true);
  assert.equal(pcbRouteQuality({ pads: [], vias: [], lines: [line(0, 0, 10, 7)] }).ok, false);
});

test('铜焊盘内部的两段连接不误报为裸露锐角，盘外仍拒绝', () => {
  const p = { k: 'USB1:A5', net: 'A', x: 0.2, y: -0.2, hw: 5.9, hh: 28.55,
    shape: 'RECT', ang: 0, layer: 1, multi: false };
  const line = (x1, y1, x2, y2) => ({ net: 'A', layer: 1, x1, y1, x2, y2, w: 5 });
  const inside = [line(0, 0, 10, 0), line(0, 0, 10, 10)];
  const outside = inside.map(l => ({ ...l, x1: l.x1 + 50, x2: l.x2 + 50 }));
  assert.equal(pcbRouteQuality({ pads: [p], vias: [], lines: inside }).acuteCorners.length, 0);
  assert.equal(pcbRouteQuality({ pads: [p], vias: [], lines: outside }).acuteCorners.length, 1);
});

test('中心与斜向修正保留实际连通，不只改变验收读数', () => {
  const pads = [0.3, 100.3].map((x, i) => ({ k: `U${i + 1}:1`, net: 'A', x, y: 0.2,
    hw: 5, hh: 5, ang: 0, layer: 1, shape: 'RECT', multi: true }));
  const result = finishCopper({ pads, vias: [], outlineSegs: [], lines: [
    { net: 'A', layer: 1, x1: 4, y1: 0, x2: 96, y2: 0.2, w: 5 },
  ] });
  assert.equal(result.quality.ok, true);
  assert.equal(pcbLocalCheck({ pads, lines: result.lines, vias: [], outlineSegs: [] }).ok, true);
});

test('续跑时拆除 Inner1 信号路径，并在其余铜层重连', () => {
  const pads = [50, 250].map((x, i) => ({ k: `U${i + 1}:1`, net: 'A', x, y: 100,
    hw: 5, hh: 5, ang: 0, layer: 1, shape: 'RECT', multi: true }));
  const result = pcbRoute({ pads, nets: [{ name: 'A', pins: pads.map(p => p.k) }],
    outlineSegs: [], bounds: { minX: 0, minY: 0, maxX: 300, maxY: 200 },
    initialCopper: { lines: [{ net: 'A', layer: 15, x1: 50, y1: 100, x2: 250, y2: 100, w: 5 }],
      vias: [{ net: 'A', x: 50, y: 100 }, { net: 'A', x: 250, y: 100 }], failed: [] } });
  assert.deepEqual(result.report.groundLayerDisplaced, ['A']);
  assert.equal(result.report.failed.length, 0);
  assert.ok(result.lines.every(l => l.layer !== 15));
  assert.equal(pcbLocalCheck({ pads, ...result, outlineSegs: [] }).ok, true);
  assert.equal(result.report.finishing.quality.ok, true);
});

test('2 层板只在 TOP/BOTTOM 布线，被顶层墙挡住时经过孔走底层', () => {
  const pads = [50, 250].map((x, i) => ({ k: `U${i + 1}:1`, net: 'A', x, y: 100,
    hw: 5, hh: 5, ang: 0, layer: 1, shape: 'RECT', multi: true }));
  const wall = [];
  for (let y = 0; y <= 200; y += 20) wall.push({ k: `W${y}:1`, net: 'B', x: 150, y, hw: 6, hh: 10, ang: 0, layer: 1, shape: 'RECT', multi: false });
  const result = pcbRoute({ pads: [...pads, ...wall], nets: [{ name: 'A', pins: pads.map(p => p.k) }],
    outlineSegs: [], bounds: { minX: 0, minY: 0, maxX: 300, maxY: 200 }, copperLayers: 2 });
  assert.equal(result.report.failed.length, 0);
  assert.ok(result.lines.length > 0);
  assert.ok(result.lines.every(l => l.layer === 1 || l.layer === 2), JSON.stringify([...new Set(result.lines.map(l => l.layer))]));
  assert.ok(result.lines.some(l => l.layer === 2));
});

test('预留区内不出现信号铜，走线绕开', () => {
  const pads = [50, 250].map((x, i) => ({ k: `U${i + 1}:1`, net: 'A', x, y: 100,
    hw: 5, hh: 5, ang: 0, layer: 1, shape: 'RECT', multi: true }));
  const keep = { layer: 1, x: 150, y: 100, hw: 15, hh: 40 };
  const result = pcbRoute({ pads, nets: [{ name: 'A', pins: pads.map(p => p.k) }],
    outlineSegs: [], bounds: { minX: 0, minY: 0, maxX: 300, maxY: 200 }, copperLayers: 2, reserved: [keep] });
  assert.equal(result.report.failed.length, 0);
  const inside = (x, y) => Math.abs(x - keep.x) <= keep.hw && Math.abs(y - keep.y) <= keep.hh;
  for (const l of result.lines.filter(l => l.layer === 1)) for (let t = 0; t <= 1; t += 0.05) {
    assert.ok(!inside(l.x1 + (l.x2 - l.x1) * t, l.y1 + (l.y2 - l.y1) * t), `走线进入预留区 ${JSON.stringify(l)}`);
  }
  for (const v of result.vias) assert.ok(!inside(v.x, v.y));
});

test('同为 GND 的焊盘孔和缝合孔也必须保持钻孔间距', () => {
  const p = { k: 'SCREW4:1', net: 'GND', x: 0, y: 0, hw: 60, hh: 60, ang: 0,
    shape: 'ELLIPSE', layer: 1, through: true, hole: { width: 100, height: 100 }, multi: true };
  const check = pcbLocalCheck({ pads: [p], lines: [], outlineSegs: [],
    vias: [{ net: 'GND', x: 5, y: 5 }] });
  assert.equal(check.ok, false);
  assert.equal(check.byType['clr-hole-hole'], 1);
});

test('同网过孔的孔壁净距不足也必须失败', () => {
  const check = pcbLocalCheck({ pads: [], lines: [], outlineSegs: [],
    vias: [{ net: 'GND', x: 0, y: 0 }, { net: 'GND', x: 20, y: 0 }] });
  assert.equal(check.ok, false);
  assert.equal(check.byType['clr-hole-hole'], 1);
});
