import test from 'node:test';
import assert from 'node:assert/strict';
import { auditPairConstraints, routedLength, PAIR_CONSTRAINTS_SCHEMA } from '../../02-pcb-generator/assets/runtime/interactive/pair-constraints.mjs';

const base = (extra = {}) => ({
  schema: PAIR_CONSTRAINTS_SCHEMA,
  mode: 'routed',
  nets: [{ name: 'DP', padCount: 2 }, { name: 'DM', padCount: 2 }, { name: 'DQ0', padCount: 2 }, { name: 'DQ1', padCount: 2 }, { name: 'SINGLE', padCount: 1 }],
  tracks: [
    { net: 'DP', layer: 1, points: [[0, 0], [100, 0]] },
    { net: 'DM', layer: 1, points: [[0, 10], [100, 10], [100, 20]] },
    { net: 'DQ0', layer: 1, points: [[0, 30], [80, 30]] },
    { net: 'DQ1', layer: 1, points: [[0, 40], [100, 40]] },
  ],
  declarations: { pairs: [{ a: 'DP', b: 'DM', maxSkewMil: 15 }], lengthGroups: [{ name: 'byte0', nets: ['DQ0', 'DQ1'], toleranceMil: 10 }] },
  ...extra,
});

test('routedLength sums polyline segments', () => {
  assert.equal(routedLength({ net: 'N', layer: 1, points: [[0, 0], [3, 4], [3, 14]] }), 15);
  assert.throws(() => routedLength({ net: 'N', layer: 1, points: [[0, 0]] }), /two points/);
});

test('a declared pair inside its skew limit passes and reports both lengths', () => {
  const out = auditPairConstraints(base());
  const pair = out.checks.find((c) => c.rule === 'PAIR:DP/DM');
  assert.equal(pair.status, 'PASS');
  assert.equal(pair.lengthMil.DP, 100);
  assert.equal(pair.lengthMil.DM, 110);
  assert.equal(pair.skewMil, 10);
  const group = out.checks.find((c) => c.rule === 'LENGTH_GROUP:byte0');
  assert.equal(group.status, 'FAIL');
  assert.deepEqual(group.nets.map((n) => n.status), ['FAIL', 'PASS']);
  assert.equal(group.nets[0].addMil, 20);
  assert.equal(out.ok, false);
});

test('a pair outside its skew limit fails, an undeclared skew stays NOT_VERIFIED', () => {
  const tight = auditPairConstraints(base({ declarations: { pairs: [{ a: 'DP', b: 'DM', maxSkewMil: 5 }] } }));
  assert.equal(tight.checks.find((c) => c.rule === 'PAIR:DP/DM').status, 'FAIL');
  const loose = auditPairConstraints(base({ declarations: { pairs: [{ a: 'DP', b: 'DM' }] } }));
  assert.equal(loose.checks.find((c) => c.rule === 'PAIR:DP/DM').status, 'NOT_VERIFIED');
});

test('single-pad nets, unknown nets and missing copper can never be a pair', () => {
  const single = auditPairConstraints(base({ declarations: { pairs: [{ a: 'DP', b: 'SINGLE' }] } }));
  assert.equal(single.checks[0].status, 'FAIL');
  assert.match(single.checks[0].reason, /焊盘数不足 2/);
  const unknown = auditPairConstraints(base({ declarations: { pairs: [{ a: 'DP', b: 'NOPE' }] } }));
  assert.equal(unknown.checks[0].status, 'FAIL');
  const noCopper = auditPairConstraints(base({ tracks: [{ net: 'DP', layer: 1, points: [[0, 0], [10, 0]] }], declarations: { pairs: [{ a: 'DP', b: 'DM' }] } }));
  assert.equal(noCopper.checks[0].status, 'FAIL');
  assert.match(noCopper.checks[0].reason, /没有声明铜/);
});

test('placed-only and undeclared groups never claim a pass', () => {
  const draft = auditPairConstraints(base({ mode: 'placed-only' }));
  assert.ok(draft.checks.every((c) => c.status === 'NOT_VERIFIED'));
  const none = auditPairConstraints(base({ declarations: {} }));
  assert.equal(none.checks.length, 0);
  assert.equal(none.ok, true);
  const noTracks = auditPairConstraints(base({ tracks: [], declarations: { lengthGroups: [{ name: 'byte0', nets: ['DQ0', 'DQ1'], toleranceMil: 10 }] } }));
  assert.equal(noTracks.checks[0].status, 'NOT_VERIFIED');
});

test('declarations fail closed', () => {
  assert.throws(() => auditPairConstraints({ ...base(), schema: 'wrong' }), /schema/);
  assert.throws(() => auditPairConstraints({ ...base(), mode: 'draft' }), /mode/);
  assert.throws(() => auditPairConstraints({ ...base(), nets: [{ name: 'DP', padCount: -1 }] }), /padCount/);
  assert.throws(() => auditPairConstraints(base({ declarations: { pairs: [{ a: 'DP', b: 'DP' }] } })), /different nets/);
  assert.throws(() => auditPairConstraints(base({ declarations: { lengthGroups: [{ name: 'g', nets: ['DQ0'] }] } })), /two nets/);
  assert.throws(() => auditPairConstraints(base({ declarations: { lengthGroups: [{ name: 'g', nets: ['DQ0', 'DQ1'] }] } })), /toleranceMil/);
});
