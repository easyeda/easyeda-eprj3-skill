import test from 'node:test';
import assert from 'node:assert/strict';
import { routeLocal } from '../pcb-local-repair.mjs';

test('电源局部改道保持10mil，避开已预留信号而不修改输入', () => {
  const p = (k, net, x, y) => ({ k, net, x, y, layer: 1, hw: 2, hh: 2, shape: 'RECT', ang: 0 });
  const d = { pads: [p('P:1', '3V3', 30, 50), p('P:2', '3V3', 90, 50), p('S:1', 'SIG', 60, 35)],
    lines: [{ net: 'SIG', layer: 1, x1: 60, y1: 35, x2: 60, y2: 65, w: 5 }], vias: [] };
  const original = JSON.stringify(d);
  const r = routeLocal(d, '3V3', 10, [{ layer: 1, x: 30, y: 50 }], [{ layer: 1, x: 90, y: 50 }],
    { minX: 0, minY: 0, maxX: 120, maxY: 100 });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(r.lines.every(l => l.w === 10 && l.layer !== 15));
  assert.equal(JSON.stringify(d), original);
});

test('信号不能在GND专层起步', () => {
  const d = { pads: [{ k: 'S:1', net: 'SIG', x: 30, y: 30, layer: 1, hw: 2, hh: 2, shape: 'RECT', ang: 0 }], lines: [], vias: [] };
  const r = routeLocal(d, 'SIG', 5, [{ layer: 15, x: 30, y: 30 }], [{ layer: 15, x: 80, y: 30 }],
    { minX: 0, minY: 0, maxX: 110, maxY: 80 });
  assert.equal(r.ok, false);
});

test('保留的同网过孔可换层，不重复钻孔', () => {
  const d = { pads: [{ k: 'P:1', net: '3V3', x: 40, y: 40, layer: 1, hw: 2, hh: 2, shape: 'RECT', ang: 0 }],
    lines: [], vias: [{ net: '3V3', x: 40, y: 40 }] };
  const r = routeLocal(d, '3V3', 10, [{ layer: 1, x: 40, y: 40 }], [{ layer: 16, x: 75, y: 40 }],
    { minX: 0, minY: 0, maxX: 110, maxY: 85 });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.vias.length, 0);
  assert.ok(r.lines.some(l => l.layer === 16));
});
