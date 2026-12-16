import test from 'node:test';
import assert from 'node:assert/strict';
import { repairBareCorners } from '../pcb-corner-repair.mjs';
import { pcbRouteQuality } from '../pcb-route-quality.mjs';
import { pcbLocalCheck } from '../p2-pcbmaze.mjs';

test('真实三分支改为正交接入；净空不允许时保留失败且不删除功能支路', () => {
  const p = (k, x, y) => ({ k, net: 'N', multi: true, x, y, hw: 2, hh: 2, shape: 'RECT', ang: 0, layer: 1 });
  const l = (x1, y1, x2, y2) => ({ net: 'N', layer: 1, w: 5, x1, y1, x2, y2 });
  const data = { pads: [p('A:1', 0, 0), p('B:1', 30, 0), p('C:1', 20, 20)], vias: [],
    lines: [l(0, 0, 10, 0), l(10, 0, 30, 0), l(10, 0, 20, 10), l(20, 10, 20, 20)] };
  assert.equal(pcbRouteQuality(data).acuteCorners.length, 1);
  const fixed = repairBareCorners(data, () => true);
  assert.equal(fixed.changes.length, 1);
  assert.equal(pcbRouteQuality({ ...data, lines: fixed.lines }).acuteCorners.length, 0);
  assert.equal(pcbLocalCheck({ ...data, lines: fixed.lines, outlineSegs: [] }).unconnected.length, 0);
  const blocked = repairBareCorners(data, () => false);
  assert.deepEqual(blocked.lines, data.lines);
  assert.equal(blocked.skipped.length, 1);
});

test('45度锐角不能用22.5度斜线倒角伪装修复，无合法路径时保留失败', () => {
  const data = { pads: [], vias: [], lines: [
    { net: 'N', layer: 1, w: 5, x1: 0, y1: 0, x2: 30, y2: 0 },
    { net: 'N', layer: 1, w: 5, x1: 0, y1: 0, x2: 30, y2: 30 },
  ] };
  const fixed = repairBareCorners(data, parts => parts.length === 3);
  assert.deepEqual(fixed.lines, data.lines);
  assert.equal(fixed.skipped.length, 1);
  assert.equal(pcbRouteQuality({ ...data, lines: fixed.lines }).non45Lines.length, 0);
});
