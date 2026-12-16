import test from 'node:test';
import assert from 'node:assert/strict';
import { corridorCapacity, CORRIDOR_CAPACITY_SCHEMA } from '../../02-pcb-generator/assets/runtime/interactive/corridor-capacity.mjs';

const request = (extra = {}) => ({
  schema: CORRIDOR_CAPACITY_SCHEMA, availableMil: 100, wallClearanceMil: 10, betweenClearanceMil: 8,
  demand: [{ net: 'A', widthMil: 20 }, { net: 'B', widthMil: 20 }], ...extra,
});

test('a corridor that fits reports the exact required width', () => {
  const out = corridorCapacity(request());
  // 20 + 20 + (2-1)*8 + 2*10 = 68
  assert.equal(out.ok, true);
  assert.equal(out.requiredMil, 68);
  assert.equal(out.shortfallMil, 0);
  assert.deepEqual(out.fits, ['A', 'B']);
  assert.deepEqual(out.overflow, []);
});

test('an over-subscribed corridor names the nets that must give way by declared priority', () => {
  const out = corridorCapacity(request({
    availableMil: 60,
    demand: [{ net: 'LOW', widthMil: 20, priority: 2 }, { net: 'HIGH', widthMil: 20, priority: 1 }, { net: 'MID', widthMil: 20, priority: 3 }],
  }));
  assert.equal(out.ok, false);
  assert.deepEqual(out.fits, ['HIGH']);
  assert.deepEqual(out.overflow, ['LOW', 'MID']);
  assert.ok(out.shortfallMil > 0);
  assert.deepEqual(out.perNet.map((n) => n.net), ['HIGH', 'LOW', 'MID']);
});

test('declarations fail closed', () => {
  assert.throws(() => corridorCapacity({ ...request(), schema: 'wrong' }), /schema/);
  assert.throws(() => corridorCapacity({ ...request(), availableMil: 0 }), /availableMil/);
  assert.throws(() => corridorCapacity({ ...request(), wallClearanceMil: undefined }), /wallClearanceMil/);
  assert.throws(() => corridorCapacity({ ...request(), betweenClearanceMil: undefined }), /betweenClearanceMil/);
  assert.throws(() => corridorCapacity({ ...request(), demand: [] }), /demand/);
  assert.throws(() => corridorCapacity({ ...request(), demand: [{ net: 'A', widthMil: 0 }] }), /widthMil/);
  assert.throws(() => corridorCapacity({ ...request(), demand: [{ net: 'A', widthMil: 10 }, { net: 'A', widthMil: 10 }] }), /duplicate/);
  assert.throws(() => corridorCapacity({ ...request(), demand: [{ net: 'A', widthMil: 10, priority: 1.5 }] }), /priority/);
});
