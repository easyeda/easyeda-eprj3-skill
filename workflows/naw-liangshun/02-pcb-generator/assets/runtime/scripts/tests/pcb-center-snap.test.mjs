import test from 'node:test';
import assert from 'node:assert/strict';
import { finishPadConnections, pcbRouteQuality } from '../pcb-route-quality.mjs';

test('1mil网格出口移回实际盘心，不能在盘内追加极短拐折', () => {
  const pad = { k: 'C4:2', net: 'VBUS0', x: .4, y: 0, layer: 1,
    hw: 5, hh: 5, ang: 0, shape: 'RECT', multi: true };
  const result = finishPadConnections({ pads: [pad], vias: [],
    lines: [{ net: pad.net, layer: 1, x1: 0, y1: 0, x2: 0, y2: 30, w: 20 }], accepts: () => true });
  assert.equal(result.quality.ok, true);
  for (const l of result.lines) for (const [x, y] of [[l.x1, l.y1], [l.x2, l.y2]]) {
    if (Math.hypot(x - pad.x, y - pad.y) < .01) continue;
    assert.ok(Math.abs(x - pad.x) > pad.hw || Math.abs(y - pad.y) > pad.hh,
      `出现盘内偏心拐点 ${x},${y}`);
  }
});

test('原生删微段后盘心仍由真实出线锚定', () => {
  const p = { k: 'USB1:15', net: 'GND', x: 100.2, y: -.1, layer: 1,
    hw: 10, hh: 8, ang: 0, shape: 'RECT', multi: true };
  const line = (x1, y1, x2, y2) => ({ net: p.net, layer: 1, w: 10, x1, y1, x2, y2 });
  const r = finishPadConnections({ pads: [p], vias: [], accepts: () => true,
    lines: [line(0, 0, 100.2, 0), line(100.2, 0, 100.2, -.1)] });
  const saved = r.lines.filter(l => Math.hypot(l.x2 - l.x1, l.y2 - l.y1) >= .25);
  assert.equal(pcbRouteQuality({ pads: [p], vias: [], lines: saved }).missingCenters.length, 0);
});
