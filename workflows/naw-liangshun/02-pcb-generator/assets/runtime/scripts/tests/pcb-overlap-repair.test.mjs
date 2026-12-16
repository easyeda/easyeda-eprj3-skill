import test from 'node:test';
import assert from 'node:assert/strict';
import { repairOffsetOverlaps } from '../pcb-overlap-repair.mjs';
import { detailedCopperQuality } from '../pcb-detail-quality.mjs';
import { pcbLocalCheck } from '../p2-pcbmaze.mjs';
import { pcbRouteQuality } from '../pcb-route-quality.mjs';

test('偏移搭接合并为盘心之间一条主线，保留实体铜宽T连接；净空不足不改线', () => {
  const p = (k, x, y) => ({ k, net: 'N', multi: true, x, y, hw: 4, hh: 4, shape: 'RECT', ang: 0, layer: 1 });
  const l = (x1, y1, x2, y2) => ({ net: 'N', layer: 1, w: 10, x1, y1, x2, y2 });
  const d = { pads: [p('A:1', .3, .4), p('B:1', 100.3, .4), p('C:1', 50, 30)], vias: [],
    lines: [l(.3, .4, 70, .4), l(1, 0, 100.3, 0), l(100.3, 0, 100.3, .4), l(50, 0, 50, 30)] };
  const fixed = repairOffsetOverlaps(d, () => true), result = { ...d, lines: fixed.lines };
  assert.ok(fixed.changes.length);
  assert.equal(detailedCopperQuality(result).r8.overlaps.length, 0);
  assert.equal(pcbRouteQuality(result).missingCenters.length, 0);
  assert.equal(pcbLocalCheck({ ...result, outlineSegs: [] }).unconnected.length, 0);
  assert.deepEqual(repairOffsetOverlaps(d, () => false).lines, d.lines);
});
