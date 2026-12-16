import test from 'node:test';
import assert from 'node:assert/strict';
import { trimRedundantCorners } from '../pcb-corner-clean.mjs';
test('剪掉宽铜内冗余短折返，同时保留盘心及主连线', () => {
  const pad = (k, x, y) => ({ k, net: 'N', multi: true, x, y, hw: 5, hh: 5, ang: 0, shape: 'RECT', layer: 1 });
  const line = (x1, y1, x2, y2) => ({ net: 'N', layer: 1, w: 10, x1, y1, x2, y2 });
  const d = { pads: [pad('A:1', 0, 0), pad('B:1', 30, 30)], vias: [],
    lines: [line(0, 0, 20, 20), line(20, 20, 30, 30), line(20, 20, 21, 20)] };
  const r = trimRedundantCorners(d);
  assert.equal(r.removed.length, 1); // 铜宽内的第三条短桩不能隐藏锐角；删除后仍保留真实主通路。
  assert.equal(r.quality.acuteCorners.length, 0);
  assert.equal(r.quality.missingCenters.length, 0);
  d.lines = [line(0, 0, 20, 20), line(20, 20, 19, 20), line(0, 0, 30, 30)];
  const fixed = trimRedundantCorners(d);
  assert.equal(fixed.removed.length, 1);
  assert.equal(fixed.quality.acuteCorners.length, 0);
  assert.equal(fixed.quality.missingCenters.length, 0);
});
