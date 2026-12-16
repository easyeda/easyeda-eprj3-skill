import test from 'node:test';
import assert from 'node:assert/strict';
import { symbolBounds } from '../sch-layout.mjs';
import { selfCheck, validatePage, rec } from '../p2-lib.mjs';

test('颠倒的符号BBOX仍保留完整实体宽高', () => {
  assert.deepEqual(symbolBounds({ bbox: [-160, 140, 160, -140] }), [-160, -140, 160, 140]);
});

const pinAt = new Map([['U1.1', { x: 0, y: 0 }], ['R1.1', { x: 100, y: 0 }], ['U1.2', { x: 0, y: 100 }]]);
const expected = [{ pins: ['U1.1', 'R1.1'] }, { pins: ['U1.2'] }];
const a = { x1: 0, y1: 0, x2: 20, y2: 0 }, b = { x1: 100, y1: 0, x2: 120, y2: 0 };
test('分离短线须有同名NET标签才电气连通，孤立引脚不能误并', () => {
  const segs = new Map([['SIGNAL', [a, b]]]);
  assert.equal(selfCheck({ pinAt, expected, segs }).same, false);
  assert.equal(selfCheck({ pinAt, expected, segs, netLabels: new Set(['SIGNAL']) }).same, true);
  assert.equal(selfCheck({ pinAt, expected, segs: new Map([['SIGNAL', [a]], ['TYPO', [b]]]),
    netLabels: new Set(['SIGNAL', 'TYPO']) }).same, false);
});

test('实际输出NET值写错或缺失，不能以正确的计划通过静态验收', () => {
  const check = second => {
    const lines = [rec('DOCHEAD', 0, 'page', {}), rec('CANVAS', 1, 'CANVAS', {}),
      rec('WIRE', 2, 'w1', {}), rec('LINE', 3, 'l1', { startX: 0, startY: 0, endX: 20, endY: 0, lineGroup: 'w1' }),
      rec('ATTR', 4, 'n1', { parentId: 'w1', key: 'NET', value: 'SIGNAL' }),
      rec('WIRE', 5, 'w2', {}), rec('LINE', 6, 'l2', { startX: 100, startY: 0, endX: 120, endY: 0, lineGroup: 'w2' })];
    if (second) lines.push(rec('ATTR', 7, 'n2', { parentId: 'w2', key: 'NET', value: second }));
    lines.push(rec('META', 8, 'META', {}));
    return validatePage({ lines, comps: [], partIds: new Set(), docUuids: new Set(), expectedGroups: expected,
      pinAt, segsMap: new Map([['SIGNAL', [a, b]]]), netLabels: new Set(['SIGNAL']) });
  };
  assert.equal(check('SIGNAL').some(e => e.v === 'V9'), false);
  assert.equal(check('TYPO').some(e => e.v === 'V9'), true);
  assert.equal(check(null).some(e => e.v === 'V9'), true);
});
