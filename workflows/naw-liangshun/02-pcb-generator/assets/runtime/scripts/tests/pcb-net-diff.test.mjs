import test from 'node:test';
import assert from 'node:assert/strict';
import { compareNetCopper } from '../pcb-net-diff.mjs';

const pads = [0, 100].map((x, i) => ({ k: `U${i + 1}:1`, ref: `U${i + 1}`, net: 'SIG',
  x, y: 0, hw: 5, hh: 5, ang: 0, shape: 'RECT', layer: 1, multi: true }));
const line = (x1, x2) => ({ net: 'SIG', layer: 1, x1, y1: 0, x2, y2: 0, w: 5 });

test('合并100段为1段，仍连通且路径不变，不误报铜丢失', () => {
  const before = { pads, vias: [], lines: Array.from({ length: 100 }, (_, i) => line(i, i + 1)) };
  const after = { pads, vias: [], lines: [line(0, 100)] };
  const r = compareNetCopper(before, after);
  assert.equal(r.inventoryComplete, true);
  assert.equal(r.nets[0].status, 'connected');
  assert.equal(r.nets[0].segmentDelta, -99);
  assert.equal(r.unconnected.length, 0);
});

test('有导线但两个焊盘分岛，登记断路且允许完成修复前的清点', () => {
  const before = { pads, vias: [], lines: [line(0, 100)] };
  const r = compareNetCopper(before, { pads, vias: [], lines: [line(0, 25)] });
  assert.equal(r.inventoryComplete, true);
  assert.equal(r.nets[0].status, 'unconnected');
  assert.deepEqual(r.unconnected, ['SIG']);
});

test('焊盘网络身份变化时清点不通过', () => {
  const before = { pads, vias: [], lines: [line(0, 100)] };
  const r = compareNetCopper(before, { ...before, pads: [pads[0], { ...pads[1], net: 'OTHER' }] });
  assert.equal(r.inventoryComplete, false);
  assert.ok(r.identityDifferences.length);
});
