import test from 'node:test';
import assert from 'node:assert/strict';
import { fullPcbQuality } from '../pcb-quality-verify.mjs';

test('API缺微段不能使有效原生泪滴引用误失效，原生解析失败则不得通过R5', () => {
  const native = { ok: true, pads: [], pours: [], invalid: [], deletions: [],
    lines: [{ id: 'line', net: 'N', layer: 1, w: 5, x1: 0, y1: 0, x2: 50, y2: 0 }],
    vias: [{ id: 'via', net: 'N', x: 0, y: 0, diameter: 24 }],
    tears: [{ net: 'N', layer: 1, refs: ['line', 'via'], path: [7.2,9.6,'L',20,2.5,20,-2.5,7.2,-9.6,7.2,9.6] }],
  };
  const api = { pads: [], lines: [], vias: native.vias };
  const actual = fullPcbQuality(api, { native });
  assert.equal(actual.gates.find(g => g.id === 'R5').status, 'PASS');
  assert.equal(actual.ok, false);
  assert.equal(fullPcbQuality(api, { native: { ...native, ok: false } }).gates.find(g => g.id === 'R5').status, 'NOT_VERIFIED');
});
