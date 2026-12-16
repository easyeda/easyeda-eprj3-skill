import test from 'node:test';
import assert from 'node:assert/strict';
import { Board, copperChangeFits, distSegSeg } from '../p2-pcbmaze.mjs';

test('自家孔的核心不能隐藏异网孔的加粗走线禁区', () => {
  const bd = new Board(0, 0, 100, 100, [], 20);
  bd.paintVia(40, 50, 1); bd.paintVia(60, 50, 2);
  const k = bd.gy(50) * bd.W + bd.gx(58);
  assert.equal(bd.zLineOwn[k], 2);
  assert.deepEqual(bd.ownersAt(k, true).sort(), [1, 2]);
});

test('预留主干入口的零长代理仍按整条对侧线计算距离', () => {
  assert.equal(distSegSeg(0, 0, 100, 0, 50, 1, 50, 1), 1);
  assert.equal(distSegSeg(50, 1, 50, 1, 0, 0, 100, 0), 1);
});

test('加粗不能跨过线段中部的圆形异网焊盘', () => {
  const line = { net: 'P', layer: 1, x1: 0, y1: 0, x2: 100, y2: 0, w: 20 };
  const pad = { net: 'S', layer: 1, x: 50, y: 16, hw: 8, hh: 8, ang: 0, shape: 'ELLIPSE' };
  assert.equal(copperChangeFits([line], [], { pads: [pad], vias: [], outlineSegs: [] }), false);
});

test('局部改线不能用减少一处违规来抵消另一处新违规', () => {
  const line = { net: 'P', layer: 1, x1: 0, y1: 0, x2: 100, y2: 0, w: 5 };
  const obstacle = { ...line, net: 'S', y1: 8, y2: 8 };
  assert.equal(copperChangeFits([line], [obstacle], { pads: [], vias: [], outlineSegs: [] }), false);
  assert.equal(copperChangeFits([line], [{ ...obstacle, y1: 10, y2: 10 }],
    { pads: [], vias: [], outlineSegs: [] }), true);
});
