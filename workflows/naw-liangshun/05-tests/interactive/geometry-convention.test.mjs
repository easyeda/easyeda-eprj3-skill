import test from 'node:test';
import assert from 'node:assert/strict';
import {
  auditGeometryConvention, predictPadPositions, toLocal, toWorld, isMirrorAsymmetric,
} from '../../02-pcb-generator/assets/runtime/interactive/geometry-convention.mjs';
import { moveApiPads } from '../../02-pcb-generator/assets/runtime/workflow/lib/placement-geometry.mjs';

const CONVENTION = { units: 'mil', yAxis: 'up', rotation: 'ccw', bottomMirror: 'y', originOffset: [0, 0] };
const ASYM = { pads: [{ num: '1', x: 0, y: 0 }, { num: '2', x: 40, y: 0 }, { num: '3', x: 20, y: 30 }] };
const SYM = { pads: [{ num: '1', x: -20, y: 0 }, { num: '2', x: 20, y: 0 }] };

test('asymmetric sample passes with exact readback and exposes a wrong mirror assumption', () => {
  const pose = { x: 100, y: 200, rotation: 90, layer: 2 };
  const readback = predictPadPositions(ASYM, pose, CONVENTION);
  const good = auditGeometryConvention([{ ref: 'U1', footprint: ASYM, pose, readback }], CONVENTION, { toleranceMil: 0.001 });
  assert.equal(good.ok, true);
  assert.equal(good.checks.find((c) => c.rule === 'CONVENTION:U1').status, 'PASS');
  assert.equal(good.checks.find((c) => c.rule === 'CONVENTION_MIRROR:U1').status, 'PASS');
  const wrong = auditGeometryConvention([{ ref: 'U1', footprint: ASYM, pose, readback }], { ...CONVENTION, bottomMirror: 'none' }, { toleranceMil: 0.001 });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.checks.find((c) => c.rule === 'CONVENTION:U1').status, 'FAIL');
  assert.ok(wrong.checks.find((c) => c.rule === 'CONVENTION:U1').maxDeviationMil > 0.001);
});

test('a symmetric footprint can never verify the bottom mirror', () => {
  assert.equal(isMirrorAsymmetric(SYM), false);
  assert.equal(isMirrorAsymmetric(ASYM), true);
  const pose = { x: 0, y: 0, rotation: 0, layer: 2 };
  const out = auditGeometryConvention([{ ref: 'R1', footprint: SYM, pose, readback: predictPadPositions(SYM, pose, CONVENTION) }], CONVENTION, { toleranceMil: 0.001 });
  assert.equal(out.checks.find((c) => c.rule === 'CONVENTION_MIRROR:R1').status, 'NOT_VERIFIED');
});

test('missing readback pad and undeclared options fail closed', () => {
  const pose = { x: 0, y: 0, rotation: 0, layer: 1 };
  const partial = auditGeometryConvention([{ ref: 'U1', footprint: ASYM, pose, readback: [{ num: '1', x: 0, y: 0 }] }], CONVENTION, { toleranceMil: 1 });
  assert.equal(partial.ok, false);
  assert.equal(partial.checks.find((c) => c.rule === 'CONVENTION:U1').worstPad, '2');
  assert.throws(() => auditGeometryConvention([{ ref: 'U1', footprint: ASYM, pose, readback: [] }], CONVENTION, {}), /toleranceMil/);
  assert.throws(() => auditGeometryConvention([], CONVENTION, { toleranceMil: 1 }), /sample/);
  assert.throws(() => predictPadPositions(ASYM, pose, { units: 'mm', yAxis: 'up', rotation: 'ccw', bottomMirror: 'y' }), /units/);
  assert.throws(() => predictPadPositions(ASYM, pose, { units: 'mil', yAxis: 'up', rotation: 'ccw' }), /bottomMirror/);
});

test('toLocal is the inverse of toWorld for top and bottom poses', () => {
  for (const layer of [1, 2]) {
    for (const rotation of [0, 90, 180, 270]) {
      const pose = { x: 120, y: -40, rotation, layer };
      const world = toWorld([17.5, -23.25], pose, CONVENTION);
      const local = toLocal(world, pose, CONVENTION);
      assert.ok(Math.abs(local.x - 17.5) < 1e-9 && Math.abs(local.y - -23.25) < 1e-9, `layer ${layer} rotation ${rotation}`);
    }
  }
});

test('predictor agrees with placement-geometry.moveApiPads on top and bottom', () => {
  for (const layer of [1, 2]) {
    const pose0 = { x: 300, y: 400, rotation: 0, layer };
    const pads = ASYM.pads.map((p) => {
      const w = toWorld([p.x, p.y], pose0, CONVENTION);
      return { padNumber: p.num, net: 'N', x: w.x, y: w.y, w: 20, h: 12 };
    });
    const component = { ref: 'U1', componentId: 'U1', x: pose0.x, y: pose0.y, rotationDeg: 0, layerId: layer, pads };
    const moved = moveApiPads(component, { x: 350, y: 380, rotationDeg: 90, layerId: layer });
    const predicted = predictPadPositions(ASYM, { x: 350, y: 380, rotation: 90, layer }, CONVENTION);
    for (const p of predicted) {
      const actual = moved.find((m) => String(m.padNumber) === p.num);
      assert.ok(Math.abs(actual.x - p.x) < 1e-6 && Math.abs(actual.y - p.y) < 1e-6, `pad ${p.num} on layer ${layer}`);
    }
  }
});
