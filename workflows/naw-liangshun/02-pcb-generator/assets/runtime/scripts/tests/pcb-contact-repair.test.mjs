import test from 'node:test';
import assert from 'node:assert/strict';
import { repairCopperContacts } from '../pcb-contact-repair.mjs';
import { pcbLocalCheck } from '../p2-pcbmaze.mjs';
import { pcbRouteQuality } from '../pcb-route-quality.mjs';
const line = (x1, y1, x2, y2) => ({ net: 'SOC_USB0+', layer: 1, w: 5, x1, y1, x2, y2 });
const pad = (k, x, y) => ({ k, net: 'SOC_USB0+', layer: 1, multi: true, x, y, hw: 4, hh: 12, ang: 0, shape: 'RECT' });

test('圆头搭接的1mil间隙改为真实中线交点，并保留盘心与差分135度折角', () => {
  const d = { pads: [pad('A:1', 0, 0), pad('B:1', 100, -46.1)], vias: [],
    lines: [line(0, 0, 0, -40), line(0, -40, .1, -40.1), line(.1, -41.1, 5.1, -46.1), line(5.1, -46.1, 100, -46.1)] };
  const old = structuredClone(d);
  const r = repairCopperContacts(d, () => true), next = { ...d, ...r };
  assert.equal(r.changes.length, 1);
  assert.ok(r.lines.filter(l => [[l.x1, l.y1], [l.x2, l.y2]].some(([x, y]) => Math.abs(x) < .0001 && Math.abs(y + 41) < .0001)).length === 2);
  assert.equal(pcbRouteQuality(next).ok, true);
  assert.equal(pcbLocalCheck({ ...next, outlineSegs: [] }).ok, true);
  assert.deepEqual(d, old);
  assert.deepEqual(repairCopperContacts(d, () => false).lines, d.lines);
});

test('编辑器省略的0.1mil桥接段合并到两侧真实交点；孤立信号孔单列删除证明', () => {
  const d = { pads: [pad('A:1', 0, -30), pad('B:1', 70, 10)],
    lines: [line(0, -30, 0, 0), line(0, 0, .1, 0), line(.1, 0, 10.1, 10), line(10.1, 10, 70, 10)],
    vias: [{ net: 'SOC_USB0+', x: 200, y: 200 }] };
  const r = repairCopperContacts(d, () => true);
  assert.equal(r.vias.length, 0);
  assert.equal(r.islands.length, 1);
  assert.ok(r.changes.some(c => c.reason === 'micro-segment-to-intersection'));
  assert.ok(r.lines.every(l => Math.hypot(l.x2 - l.x1, l.y2 - l.y1) > .1));
  assert.equal(pcbRouteQuality({ ...d, ...r }).ok, true);
});
