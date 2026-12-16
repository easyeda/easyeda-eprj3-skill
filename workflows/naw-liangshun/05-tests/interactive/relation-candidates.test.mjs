import test from 'node:test';
import assert from 'node:assert/strict';
import {
  relationCandidates, RELATION_CANDIDATES_SCHEMA,
} from '../../02-pcb-generator/assets/runtime/interactive/relation-candidates.mjs';
import { buildRules } from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';
import { moveApiPads } from '../../02-pcb-generator/assets/runtime/workflow/lib/placement-geometry.mjs';

const comp = (ref, x, y, pads) => ({
  ref, componentId: ref, x, y, rotationDeg: 0, layerId: 1,
  nativeEnvelope: { x0: x - 20, x1: x + 20, y0: y - 15, y1: y + 15 },
  pads: pads.map(([num, net, dx, dy]) => ({ padNumber: String(num), net, x: x + dx, y: y + dy, w: 20, h: 12 })),
});

const board = () => ({
  outline: { x0: 0, x1: 1000, y0: 0, y1: 1000 },
  components: [
    comp('U1', 500, 500, [[1, 'VCC', 0, 0], [2, 'GND', 40, 0]]),
    comp('C1', 100, 100, [[1, 'VCC', 0, 0], [2, 'GND', 30, 0]]),
  ],
});
const rules = () => buildRules({});
const near = (extra = {}) => ({
  schema: RELATION_CANDIDATES_SCHEMA, target: { ref: 'C1' }, gridMil: 50, count: 3,
  relation: { kind: 'near', anchor: 'U1.1', maxDistanceMil: 150, angles: [0, 90], ...extra },
});

test('near relation returns guard-checked candidates ordered by anchor distance and never mutates the board', () => {
  const b = board();
  const before = JSON.stringify(b);
  const out = relationCandidates(b, near(), rules());
  assert.equal(out.ok, true);
  assert.ok(out.candidates.length > 0 && out.candidates.length <= 3);
  for (const c of out.candidates) {
    assert.equal(c.hard.ok, true);
    assert.ok(c.checks.every((ch) => ch.status !== 'FAIL'));
    assert.ok(Math.hypot(c.pose.x - 500, c.pose.y - 500) <= 150 + 1e-6);
  }
  for (let i = 1; i < out.candidates.length; i += 1) assert.ok(out.candidates[i - 1].score <= out.candidates[i].score);
  assert.equal(JSON.stringify(b), before);
});

test('no legal candidate reports the nearest rejected pose with its failed rules', () => {
  const b = board();
  for (const [ref, x, y] of [['R1', 500, 430], ['R2', 500, 570], ['R3', 430, 500], ['R4', 570, 500]]) {
    b.components.push(comp(ref, x, y, [[1, 'N', 0, 0]]));
  }
  const out = relationCandidates(b, near({ maxDistanceMil: 60, angles: [0] }), rules());
  assert.equal(out.ok, false);
  assert.equal(out.failures.reason, 'NO_LEGAL_CANDIDATE');
  assert.ok(out.failures.nearestRejected.failedRules.length > 0);
  assert.equal(out.candidates.length, 0);
});

test('under relation puts the declared target pad exactly on the anchor pad', () => {
  const b = board();
  const out = relationCandidates(b, {
    schema: RELATION_CANDIDATES_SCHEMA, target: { ref: 'C1' }, gridMil: 50, count: 2,
    relation: { kind: 'under', anchor: 'U1.1', maxDistanceMil: 100, angles: [0, 90], targetPad: '1', layer: 2 },
  }, rules());
  assert.equal(out.ok, true);
  const target = b.components.find((c) => c.ref === 'C1');
  for (const c of out.candidates) {
    const moved = moveApiPads(target, { x: c.pose.x, y: c.pose.y, rotationDeg: c.pose.rotationDeg, layerId: 2 });
    const pad1 = moved.find((p) => String(p.padNumber) === '1');
    assert.ok(Math.hypot(pad1.x - 500, pad1.y - 500) < 1e-6, 'pad 1 must land on the anchor');
  }
});

test('declarations fail closed and the search stays bounded', () => {
  const b = board();
  assert.throws(() => relationCandidates(b, { ...near(), schema: 'wrong' }, rules()), /schema/);
  assert.throws(() => relationCandidates(b, { ...near(), relation: { kind: 'near', anchor: 'U1.1', angles: [0] } }, rules()), /maxDistanceMil/);
  assert.throws(() => relationCandidates(b, { ...near(), relation: { kind: 'near', anchor: 'U1.1', maxDistanceMil: 100 } }, rules()), /angles/);
  assert.throws(() => relationCandidates(b, { ...near(), gridMil: 0 }, rules()), /gridMil/);
  assert.throws(() => relationCandidates(b, { ...near(), target: { ref: 'NOPE' } }, rules()), /Unknown target/);
  assert.throws(() => relationCandidates(b, near({ anchor: 'U1.9' }), rules()), /Unknown anchor pad/);
  assert.throws(() => relationCandidates(b, { ...near({ maxDistanceMil: 500, angles: [0, 90, 180, 270] }), gridMil: 1 }, rules()), /search budget exceeded/);
  assert.throws(() => relationCandidates(b, {
    schema: RELATION_CANDIDATES_SCHEMA, target: { ref: 'C1' }, gridMil: 50, count: 1,
    relation: { kind: 'under', anchor: 'U1.1', maxDistanceMil: 100, angles: [0], layer: 2 },
  }, rules()), /targetPad/);
});
