/**
 * 原生合并风险（F407 实测 READBACK_MISMATCH 回归）：
 * 同网同层、平行且铜宽重叠的段写前拒绝；首尾相接、异层、异网、错开足够距离的不拦。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRules, checkSegment, parallelOverlap } from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';

const rules = buildRules({ signalWidthMil: 8, clearanceMil: 6 });
const pad = (n, x, y) => ({ padNumber: n, net: 'S', x, y, layerId: 1, hw: 5, hh: 5 });
const board = { copperLayers: 4, outline: { bbox: { x0: 0, y0: 0, x1: 3000, y1: 3000 } },
  components: [{ ref: 'J', componentId: 'j', x: 0, y: 0, pads: [pad('1', 900, 895), pad('2', 1100, 895)] }],
  lines: [{ id: 'old', net: 'S', layerId: 1, x1: 973.9, y1: 895, x2: 915.9, y2: 895, widthMil: 8 }], vias: [] };
const risk = (seg) => checkSegment(board, { net: 'S', layerId: 1, widthMil: 8, ...seg }, rules, { anchor: 'none' })
  .checks.find((c) => c.rule === 'NATIVE_MERGE_RISK').status;

test('实测场景：与既有同网线共线重叠 58mil → 拒绝', () => {
  assert.equal(risk({ x1: 906.9, y1: 895, x2: 973.9, y2: 895 }), 'FAIL');
});
test('首尾相接的共线延伸也拒绝（任务 e 实测原生合并删除旧线）', () => {
  assert.equal(risk({ x1: 973.9, y1: 895, x2: 1100, y2: 895 }), 'FAIL');
});
test('首尾相接但转折（非共线）不算风险', () => {
  assert.equal(risk({ x1: 973.9, y1: 895, x2: 1050, y2: 970 }), 'PASS');
});
test('平行但错开超过两半宽之和不算风险', () => {
  assert.equal(risk({ x1: 906.9, y1: 905, x2: 973.9, y2: 905 }), 'PASS');
});
test('异层或异网不算合并风险', () => {
  assert.equal(risk({ x1: 906.9, y1: 895, x2: 973.9, y2: 895, layerId: 2 }), 'PASS');
  assert.equal(checkSegment(board, { net: 'T', layerId: 1, widthMil: 8, x1: 906.9, y1: 895, x2: 973.9, y2: 895 }, rules,
    { requireNetMembership: false, anchor: 'none' }).checks.find((c) => c.rule === 'NATIVE_MERGE_RISK').status, 'PASS');
});
test('相交（非平行）不算合并风险', () => {
  assert.equal(risk({ x1: 940, y1: 850, x2: 940, y2: 940 }), 'PASS');
});
test('parallelOverlap 口径', () => {
  assert.equal(parallelOverlap({ x1: 0, y1: 0, x2: 10, y2: 0 }, { x1: 10, y1: 0, x2: 20, y2: 0 }), null);
  const r = parallelOverlap({ x1: 0, y1: 0, x2: 10, y2: 0 }, { x1: 5, y1: 1, x2: 20, y2: 1 });
  assert.ok(Math.abs(r.overlapMil - 5) < 1e-9 && Math.abs(r.offsetMil - 1) < 1e-9);
});
