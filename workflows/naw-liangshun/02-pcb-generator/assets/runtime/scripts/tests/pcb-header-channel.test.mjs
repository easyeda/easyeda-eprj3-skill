import test from 'node:test';
import assert from 'node:assert/strict';
import { headerChannelAudit } from '../pcb-header-channel.mjs';

const header = (ref, y, n = 20) => Array.from({ length: n }, (_, i) => ({ ref, k: `${ref}:${i + 1}`, x: i * 100, y,
  rx: i * 100, ry: y, hw: 35, hh: 35, ang: 0, through: true, layer: 12 }));
const smd = (ref, x, y, hw = 10, hh = 25) => [1, 2].map((n) => ({ ref, k: `${ref}:${n}`, x: x + (n === 1 ? -20 : 20), y,
  rx: x + (n === 1 ? -20 : 20), ry: y, hw, hh, ang: 0, through: false, layer: 1 }));

test('器件都在两排针之间：无越界', () => {
  const g = { pads: [...header('H5', 0), ...header('H2', 600), ...smd('R1', 500, 300), ...smd('C1', 1000, 200)] };
  const r = headerChannelAudit(g);
  assert.deepEqual(r.pair.sort(), ['H2', 'H5']);
  assert.equal(r.parallel, true);
  assert.equal(r.spacingMil, 600);
  assert.deepEqual(r.outside, []);
});

test('器件在排针外侧或越出两端：报出位号', () => {
  const g = { pads: [...header('H5', 0), ...header('H2', 600), ...smd('R1', 500, 800), ...smd('C1', 2300, 300), ...smd('R2', 500, 300)] };
  assert.deepEqual(headerChannelAudit(g).outside.sort(), ['C1', 'R1']);
});

test('两排不平行：parallel=false', () => {
  const v = Array.from({ length: 20 }, (_, i) => ({ ref: 'H2', k: `H2:${i + 1}`, x: 3000, y: i * 100, rx: 3000, ry: i * 100,
    hw: 35, hh: 35, ang: 0, through: true, layer: 12 }));
  const r = headerChannelAudit({ pads: [...header('H5', 0), ...v] });
  assert.equal(r.parallel, false);
});

test('没有排针对：不判定', () => {
  const r = headerChannelAudit({ pads: [...header('H1', 0, 4), ...smd('R1', 0, 300)] });
  assert.equal(r.pair, null);
  assert.deepEqual(r.outside, []);
});
