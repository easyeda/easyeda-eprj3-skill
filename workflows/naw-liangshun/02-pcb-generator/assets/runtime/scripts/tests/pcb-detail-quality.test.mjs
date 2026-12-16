import test from 'node:test';
import assert from 'node:assert/strict';
import { detailedCopperQuality, junctionTeardropCoverage } from '../pcb-detail-quality.mjs';
const pad = { k: 'A:1', id: 'pad-a', net: 'N', multi: true, layer: 1, x: 0, y: 0, hw: 20, hh: 5, ang: 45, shape: 'RECT' };
const line = (id, x1, y1, x2, y2) => ({ id, net: 'N', layer: 1, w: 5, x1, y1, x2, y2 });
test('R4按实际旋转长盘识别盘内拐点，中心锚点不能掩盖', () => {
  const d = { pads: [pad], vias: [], lines: [line('a', 0, 0, 10, 10), line('b', 10, 10, 10, 40)] };
  const q = detailedCopperQuality(d);
  assert.equal(q.r4.bendsInPad.length, 1);
  assert.equal(q.r4.bendsInPad[0].pad, 'A:1');
});
test('R4允许盘心同网汇合，仍单列旧严格计数并拒绝非中心汇合', () => {
  const q = detailedCopperQuality({ pads: [pad], vias: [], lines: [line('a', 0, 0, 30, 30),
    line('b', 0, 0, -30, 30), line('c', 0, 0, -30, -30)] });
  assert.equal(q.r4.bendsInPad.length, 0);
  assert.equal(q.r4.centerJunctions.length, 1);
  assert.equal(q.r4.strictBendsInPad.length, 1);
});
test('R8铜宽搭接的T接不能误报悬空，重复与实体重叠仍拒绝', () => {
  const d = { pads: [], vias: [], lines: [line('a', 0, 0, 50, 0), line('b', 25, 1, 25, 20), line('c', 0, 0, 50, 0)] };
  const q = detailedCopperQuality(d);
  assert.equal(q.r8.dangling.some(p => p.x === 25 && p.y === 1), false);
  assert.equal(q.r8.duplicates.length, 1);
  assert.equal(q.r8.overlaps.length, 1);
});

test('R8完整平行段重叠不受记录顺序或远端起点影响', () => {
  const a = line('a', 30, 0, 50, 0), b = line('b', 0, .1, 100, .1);
  for (const lines of [[a, b], [b, a]]) {
    const q = detailedCopperQuality({ pads: [], vias: [], lines });
    assert.equal(q.r8.overlaps.length, 1);
    assert.equal(q.r8.overlaps[0].lengthMil, 20);
  }
});
test('R5逐线逐孔逐层覆盖；平面孔可豁免，有出线的GND孔不可豁免', () => {
  const d = { pads: [], lines: [line('a', 0, 0, 50, 0), { ...line('b', 0, 0, 50, 0), layer: 2 }],
    vias: [{ id: 'v1', net: 'N', x: 0, y: 0, diameter: 24 }, { id: 'v2', net: 'GND', x: 100, y: 100, diameter: 24 }] };
  const tears = [{ net: 'N', layer: 1, refs: ['v1', 'a'], path: [7.2, 9.6, 'L', 20, 2.5, 20, -2.5, 7.2, -9.6, 7.2, 9.6] }];
  const q = junctionTeardropCoverage(d, tears);
  assert.equal(q.covered.length, 1);
  assert.equal(q.missing.length, 1);
  assert.deepEqual(q.planeOnlyVias, ['v2']);
  d.lines.push({ ...line('c', 100, 100, 150, 100), net: 'GND' });
  assert.equal(junctionTeardropCoverage(d, tears).missing.length, 2);
});
test('R5必须识别长铜段经过焊盘的交界，不能只查端点或中点', () => {
  const q = junctionTeardropCoverage({ pads: [{ ...pad, x: 10, y: 0, hw: 3, hh: 3, ang: 0 }], vias: [],
    lines: [line('a', 0, 0, 100, 0)] }, []);
  assert.equal(q.missing.length, 2);
});
test('R5同宽豁免必须按旋转方向铜宽证明，不能用最小盘半径', () => {
  const narrow = { ...line('a', 0, 0, 60, 60), w: 10 };
  const wide = { ...line('b', 0, 0, 60, -60), w: 10 };
  const d = { pads: [pad], vias: [], lines: [narrow, wide] };
  const q = junctionTeardropCoverage(d, []);
  assert.equal(q.notApplicable.length, 1);
  assert.equal(q.notApplicable[0].lineId, 'a');
  assert.ok(Math.abs(q.notApplicable[0].geometry.requiredWidthMil - 10) < .001);
  assert.equal(q.missing.length, 1);
  assert.equal(q.missing[0].lineId, 'b');
  assert.equal(q.allJunctionsMissing.length, 2);
});
test('R5缺实际孔径/盘形不得按默认值判不适用，也不能以空间不足豁免', () => {
  const d = { pads: [], lines: [{ ...line('a', 0, 0, 50, 0), w: 24 }],
    vias: [{ id: 'v', net: 'N', x: 0, y: 0, diameter: NaN }] };
  assert.equal(junctionTeardropCoverage(d, []).ok, false);
  assert.equal(junctionTeardropCoverage(d, []).notVerified.length, 1);
});

test('R5引用正确仍须真实渐宽铜形；缺路径、远离交界或仅重复走线不能冒充覆盖', () => {
  const d = { pads: [], vias: [{ id: 'v1', net: 'N', x: 0, y: 0, diameter: 24 }], lines: [line('a', 0, 0, 50, 0)] };
  const tear = { net: 'N', layer: 1, refs: ['v1', 'a'] };
  assert.equal(junctionTeardropCoverage(d, [tear]).notVerified.length, 1);
  for (const path of [[40, 5, 'L', 50, 2.5, 50, -2.5, 40, -5, 40, 5],
    [0, 2.5, 'L', 20, 2.5, 20, -2.5, 0, -2.5, 0, 2.5]]) {
    const q = junctionTeardropCoverage(d, [{ ...tear, path }]);
    assert.equal(q.ok, false);
    assert.equal(q.covered.length, 0);
    assert.equal(q.invalidTeardrops.length, 1);
  }
});
