import test from 'node:test';
import assert from 'node:assert/strict';
import { pcbLocalCheck } from '../p2-pcbmaze.mjs';

test('焊盘全连通仍须拒绝断开的信号孔和铜岛；无出线GND缝合孔交给铺铜验收', () => {
  const pads = [0, 100].map((x, i) => ({ k: `A${i}:1`, net: 'N', x, y: 0, hw: 5, hh: 5,
    ang: 0, shape: 'RECT', layer: 1, multi: true }));
  const line = (x1, y1, x2, y2) => ({ net: 'N', layer: 1, w: 5, x1, y1, x2, y2 });
  const d = { pads, lines: [line(0, 0, 100, 0), line(300, 300, 330, 300)],
    vias: [{ net: 'N', x: 400, y: 400 }, { net: 'GND', x: 500, y: 500 }], outlineSegs: [] };
  const q = pcbLocalCheck(d);
  assert.equal(q.unconnected.length, 0);
  assert.equal(q.ok, false);
  assert.deepEqual(q.orphanCopper, [{ net: 'N', lineIndices: [1], vias: [{ x: 400, y: 400 }] }]);
  assert.equal(pcbLocalCheck({ ...d, lines: d.lines.slice(0, 1), vias: d.vias.slice(1) }).ok, true);
});
