import test from 'node:test';
import assert from 'node:assert/strict';
import { diagnoseServiceAxis } from '../../02-pcb-generator/assets/runtime/interactive/service-axis.mjs';

const comp = (ref, x, y) => ({
  ref, componentId: ref, x, y, rotationDeg: 0, layerId: 1,
  nativeEnvelope: { x0: x - 20, x1: x + 20, y0: y - 10, y1: y + 10 },
  pads: [{ padNumber: '1', net: 'N', x, y, w: 10, h: 10 }],
});

test('picks the tighter axis and names the member that leaves the baseline', () => {
  const board = { components: [comp('D1', 100, 200), comp('D2', 200, 200), comp('D3', 300, 208)] };
  const out = diagnoseServiceAxis(board, { refs: ['D1', 'D2', 'D3'], toleranceMil: 5 });
  assert.equal(out.axis, 'x');
  assert.equal(out.ok, false);
  assert.deepEqual(out.members.map((m) => m.status), ['PASS', 'PASS', 'FAIL']);
  assert.ok(out.candidates.find((c) => c.axis === 'x').spreadMil < out.candidates.find((c) => c.axis === 'y').spreadMil);
  const relaxed = diagnoseServiceAxis(board, { refs: ['D1', 'D2', 'D3'], toleranceMil: 6 });
  assert.equal(relaxed.ok, true);
});

test('an explicit axis is honoured even when it is the worse one', () => {
  const board = { components: [comp('D1', 100, 200), comp('D2', 200, 200), comp('D3', 300, 208)] };
  const out = diagnoseServiceAxis(board, { refs: ['D1', 'D2', 'D3'], axis: 'y', toleranceMil: 5 });
  assert.equal(out.axis, 'y');
  assert.equal(out.ok, false);
  assert.deepEqual(out.members.map((m) => m.status), ['FAIL', 'PASS', 'FAIL']);
});

test('declarations and geometry fail closed', () => {
  const board = { components: [comp('D1', 100, 200), comp('D2', 200, 200)] };
  assert.throws(() => diagnoseServiceAxis(board, { refs: ['D1', 'D2'] }), /toleranceMil/);
  assert.throws(() => diagnoseServiceAxis(board, { refs: ['D1'], toleranceMil: 5 }), /two refs/);
  assert.throws(() => diagnoseServiceAxis(board, { refs: ['D1', 'D1'], toleranceMil: 5 }), /Unique/);
  assert.throws(() => diagnoseServiceAxis(board, { refs: ['D1', 'D9'], toleranceMil: 5 }), /Unknown ref/);
  assert.throws(() => diagnoseServiceAxis(board, { refs: ['D1', 'D2'], axis: 'z', toleranceMil: 5 }), /axis/);
  const blind = { components: [comp('D1', 100, 200), { ref: 'D2', componentId: 'D2', x: 200, y: 200, rotationDeg: 0, layerId: 1, pads: [] }] };
  assert.throws(() => diagnoseServiceAxis(blind, { refs: ['D1', 'D2'], toleranceMil: 5 }), /外廓/);
});
