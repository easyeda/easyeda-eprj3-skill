import test from 'node:test';
import assert from 'node:assert/strict';
import { repairPadBends, repairPadJunctions } from '../pcb-pad-style.mjs';
import { pcbRouteQuality } from '../pcb-route-quality.mjs';
import { detailedCopperQuality } from '../pcb-detail-quality.mjs';
import { pcbLocalCheck } from '../p2-pcbmaze.mjs';
test('三路非中心盘内汇合整体移至盘心，保留各支路、线宽和物理连通', () => {
  const p = (k, x, y) => ({ k, net: 'N', multi: true, x, y, hw: 8, hh: 4, ang: 0, shape: 'RECT', layer: 1 });
  const l = (x1, y1, x2, y2, w = 5) => ({ net: 'N', layer: 1, w, x1, y1, x2, y2 });
  const d = { pads: [p('A:1', 0, 0), p('B:1', 40, 0), p('C:1', 2, 30)], vias: [],
    lines: [l(0, 0, 2, 0), l(2, 0, 40, 0), l(2, 0, 2, 30, 10)] };
  assert.equal(detailedCopperQuality(d).r4.bendsInPad.length, 1);
  const r = repairPadJunctions(d, () => true);
  assert.equal(r.quality.r4.bendsInPad.length, 0);
  assert.equal(pcbRouteQuality({ ...d, lines: r.lines }).missingCenters.length, 0);
  assert.equal(pcbLocalCheck({ ...d, lines: r.lines, outlineSegs: [] }).unconnected.length, 0);
  assert.ok(r.lines.some(l => l.w === 10));
});
test('45度弯点移到长盘外，仍保留实际中心和连通', () => {
  const p = (k, x, y) => ({ k, net: 'N', multi: true, x, y, hw: 20, hh: 15, ang: 0, shape: 'RECT', layer: 1 });
  const l = (x1, y1, x2, y2) => ({ net: 'N', layer: 1, w: 5, x1, y1, x2, y2 });
  const d = { pads: [p('A:1', 0, 0), p('B:1', 60, -14)], vias: [], lines: [l(0, 0, 14, -14), l(14, -14, 60, -14)] };
  const r = repairPadBends(d, () => true);
  assert.equal(r.changes.length, 1);
  assert.equal(r.quality.r4.bendsInPad.length, 0);
  assert.ok(r.lines.some(l => l.x1 === 0 && l.y1 === 0 || l.x2 === 0 && l.y2 === 0));
});

test('修形不能吞掉折点上的第三个焊盘中心；其他网络的缺线不影响此门禁', () => {
  const p = (k, x, y) => ({ k, net: 'N', multi: true, x, y, hw: 20, hh: 15, ang: 0, shape: 'RECT', layer: 1 });
  const l = (x1, y1, x2, y2) => ({ net: 'N', layer: 1, w: 5, x1, y1, x2, y2 });
  const d = { pads: [p('A:1', 0, 0), p('B:1', 60, -14), p('C:1', 14, -14), { ...p('X:1', 100, 100), net: 'OTHER' }],
    vias: [], lines: [l(0, 0, 14, -14), l(14, -14, 60, -14)] };
  const r = repairPadBends(d, () => true);
  assert.equal(pcbRouteQuality({ ...d, pads: d.pads.filter(p => p.net === 'N'), lines: r.lines }).missingCenters.length, 0);
});
test('没有净空的盘内弯点保留失败现场，不能删线制造假绿', () => {
  const p = { k: 'A:1', net: 'N', multi: true, x: 0, y: 0, hw: 20, hh: 15, ang: 0, shape: 'RECT', layer: 1 };
  const line = (x1, y1, x2, y2) => ({ net: 'N', layer: 1, w: 5, x1, y1, x2, y2 });
  const d = { pads: [p], vias: [], lines: [line(0, 0, 14, -14), line(14, -14, 60, -14)] };
  const r = repairPadBends(d, () => false);
  assert.equal(r.changes.length, 0);
  assert.equal(r.quality.r4.bendsInPad.length, 1);
});

test('孔铜只搭接焊盘角部时，盘心必须直接进入真实孔铜，不能保留向外的假短桩', () => {
  const p = (k, x, y) => ({ k, net: 'N', multi: true, x, y, hw: 16, hh: 17, ang: 0, shape: 'RECT', layer: 1 });
  const l = (layer, x1, y1, x2, y2) => ({ net: 'N', layer, w: 5, x1, y1, x2, y2 });
  const d = { pads: [p('A:1', 0, 0), p('B:1', 100, 0)],
    vias: [{ net: 'N', x: 15.3, y: -17 }, { net: 'N', x: 100, y: -25 }],
    lines: [l(1, 0, 0, -19, -19), l(1, 100, 0, 100, -25), l(2, 15.3, -17, 100, -17), l(2, 100, -17, 100, -25)] };
  const r = repairPadJunctions(d, () => true);
  assert.equal(r.quality.r4.ok, true);
  assert.equal(r.quality.r8.ok, true);
  assert.equal(pcbLocalCheck({ ...d, lines: r.lines, outlineSegs: [] }).unconnected.length, 0);
  assert.ok(!r.lines.some(l => l.x1 === -19 || l.x2 === -19));
});
