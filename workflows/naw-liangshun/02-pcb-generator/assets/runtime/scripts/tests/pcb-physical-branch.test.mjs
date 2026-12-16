import test from 'node:test';
import assert from 'node:assert/strict';
import { smoothCopper } from '../pcb-copper-style.mjs';
import { pcbLocalCheck } from '../p2-pcbmaze.mjs';

test('简化主线必须保留靠实际铜宽搭接的偏移T支路', () => {
  const p = (k, x, y) => ({ k, net: 'A', x, y, layer: 1, hw: 1, hh: 1, ang: 0, shape: 'RECT', multi: true });
  const l = (x1, y1, x2, y2) => ({ net: 'A', layer: 1, x1, y1, x2, y2, w: 5 });
  const d = { pads: [p('U1:1', 0, 0), p('U2:1', 40, 20), p('R1:1', 30, 10)], vias: [],
    lines: [l(0, 0, 20, 0), l(20, 0, 20, 20), l(20, 20, 40, 20), l(20.3, 10, 30, 10)] };
  assert.equal(pcbLocalCheck({ ...d, outlineSegs: [] }).ok, true);
  const styled = smoothCopper({ ...d, accepts: () => true });
  assert.equal(pcbLocalCheck({ ...d, lines: styled.lines, outlineSegs: [] }).ok, true);
});
