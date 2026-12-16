import test from 'node:test';
import assert from 'node:assert/strict';
import { powerWidths } from '../pcb-power-widths.mjs';
const fixture = length => ({ pads: [{ k: 'U1:1', net: '+5V', x: 0, y: 0, layer: 1 }], vias: [],
  lines: [{ net: '+5V', layer: 1, x1: 0, y1: 0, x2: length, y2: 0, w: 5 },
    { net: '+5V', layer: 1, x1: length, y1: 0, x2: length + 100, y2: 0, w: 20 }] });
test('实际宽度验收接受必要短颈，拒绝把长细线登记成已通过的neck', () => {
  assert.equal(powerWidths(fixture(30)).ok, true);
  const d = fixture(100); d.powerRouting = { ok: true, necks: [] };
  assert.equal(powerWidths(d).ok, false);
});
test('分成两条短线也必须累计，孤立窄线不能以线宽计划掩盖', () => {
  const d = fixture(45); d.lines.splice(0, 1, { ...d.lines[0], x2: 20 }, { ...d.lines[0], x1: 20 });
  assert.equal(powerWidths(d).necks[0].lengthMil, 45);
  assert.equal(powerWidths(d).ok, false);
  const orphan = fixture(30); orphan.pads = [];
  assert.equal(powerWidths(orphan).ok, false);
});
