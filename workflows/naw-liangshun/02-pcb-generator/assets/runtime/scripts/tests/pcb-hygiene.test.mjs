import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanCopperHygiene } from '../pcb-hygiene.mjs';
import { detailedCopperQuality } from '../pcb-detail-quality.mjs';
import { pcbLocalCheck } from '../p2-pcbmaze.mjs';
import { pcbRouteQuality } from '../pcb-route-quality.mjs';
test('清理偏移搭接与悬空短桩，仍保留靠真实铜宽连接的第三支路', () => {
  const p = (k, x, y) => ({ k, net: 'N', multi: true, x, y, hw: 4, hh: 4, shape: 'RECT', ang: 0, layer: 1 });
  const l = (x1, y1, x2, y2, w = 5) => ({ net: 'N', layer: 1, w, x1, y1, x2, y2 });
  const d = { pads: [p('A:1', 0, 0), p('B:1', 100, 0), p('C:1', 80, 30)], vias: [],
    lines: [l(0, 0, 100, 0, 10), l(20, 1, 80, 1, 10), l(80, 1, 80, 30), l(50, 0, 50, -20)] };
  const r = cleanCopperHygiene(d);
  assert.equal(detailedCopperQuality({ ...d, lines: r.lines }).r8.ok, true);
  assert.equal(pcbLocalCheck({ ...d, lines: r.lines, outlineSegs: [] }).unconnected.length, 0);
  assert.ok(r.lines.some(l => l.x2 === 80 && l.y2 === 30));
  assert.equal(r.lines.length, 2);
});

test('真实三分支保留，差分冗余回接支路在连通证明后删除', () => {
  const l = (net, x1, y1, x2, y2) => ({ net, layer: 1, w: 5, x1, y1, x2, y2 });
  const p = (k, net, x, y) => ({ k, net, x, y, multi: true, hw: 3, hh: 3, ang: 0, shape: 'RECT', layer: 1 });
  const net = 'SOC_USB0+';
  const d = { pads: [p('A:1', net, 0, 0), p('B:1', net, 100, 0)], vias: [],
    lines: [l(net, 0, 0, 50, 0), l(net, 50, 0, 100, 0), l(net, 50, 0, 50, 20)] };
  const r = cleanCopperHygiene(d);
  assert.equal(pcbRouteQuality({ ...d, lines: r.lines, differentialNets: [net] }).diffCorners.length, 0);
  assert.equal(pcbLocalCheck({ ...d, lines: r.lines, outlineSegs: [] }).unconnected.length, 0);
  const essential = { ...d, pads: [...d.pads, p('C:1', net, 50, 20)] };
  const kept = cleanCopperHygiene(essential);
  assert.equal(kept.lines.length, 3);
  assert.equal(pcbRouteQuality({ ...essential, lines: kept.lines, differentialNets: [net] }).diffCorners.length, 2);
});
