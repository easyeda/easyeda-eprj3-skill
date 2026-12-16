import test from 'node:test';
import assert from 'node:assert/strict';
import { nativeTeardrops } from '../pcb-plane.mjs';
import { teardropClearanceContext, teardropClearanceFits } from '../pcb-teardrop-geometry.mjs';
import { teardropGeometryProof, tearPolygon } from '../pcb-junctions.mjs';
import { junctionTeardropCoverage } from '../pcb-detail-quality.mjs';

const line = (x1, y1, x2, y2, net = 'N') => ({ net, layer: 1, w: 5, x1, y1, x2, y2 });
const via = { net: 'N', x: 0, y: 0, diameter: 24 };
const polygon = [{ x: 0, y: 10 }, { x: 20, y: 2.5 }, { x: 20, y: -2.5 }, { x: 0, y: -10 }];

test('泪滴净空按渐缩多边形计算，宽基部不能污染细端距离', () => {
  const data = { pads: [], vias: [via], lines: [line(0, 0, 50, 0), line(15, 14, 40, 14, 'OTHER')] };
  assert.equal(teardropClearanceFits(polygon, { net: 'N', layer: 1 }, teardropClearanceContext(data)), true);
  data.lines[1] = line(0, 13, 5, 13, 'OTHER');
  assert.equal(teardropClearanceFits(polygon, { net: 'N', layer: 1 }, teardropClearanceContext(data)), false);
});

test('旋转长焊盘泪滴必须延伸到真实盘外，不能全藏在焊盘内', () => {
  const pad = { k: 'A:1', net: 'N', multi: true, layer: 1, x: 0, y: 0,
    hw: 5.9, hh: 28.55, ang: 90, shape: 'RECT' };
  const data = { pads: [pad], vias: [], lines: [line(0, 0, 80, 0)] };
  const plan = nativeTeardrops(data);
  assert.equal(plan.ok, true);
  assert.equal(plan.tears.length, 1);
  assert.equal(teardropGeometryProof(plan.tears[0], pad, data.lines[0]).ok, true);
});

test('穿过过孔的长线两侧均生成泪滴，无法避障时留下失败证据', () => {
  const data = { pads: [], vias: [via], lines: [line(-60, 0, 60, 0)] };
  const plan = nativeTeardrops(data);
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.tears.map(t => t.direction).sort(), [-1, 1]);
  data.lines.push(line(-60, 8, 60, 8, 'OTHER'), line(-60, -8, 60, -8, 'OTHER'));
  const blocked = nativeTeardrops(data);
  assert.equal(blocked.ok, false);
  assert.ok(blocked.missing.length);
  assert.equal(blocked.notApplicable.length, 0);
});

test('单侧泪滴不能冒充穿孔走线另一侧的覆盖，按真实铜形逐侧复算', () => {
  const source = { ...line(-60, 0, 60, 0), id: 'line' };
  const joint = { ...via, id: 'via' };
  const data = { pads: [], vias: [joint], lines: [source] };
  const tears = nativeTeardrops(data).tears.map(t => ({ ...t, refs: ['line', 'via'] }));
  const one = junctionTeardropCoverage(data, tears.slice(0, 1));
  assert.equal(one.covered.length, 1);
  assert.equal(one.missing.length, 1);
  assert.equal(junctionTeardropCoverage(data, tears).ok, true);
});

test('EDA拆分LINE后，泪滴覆盖按实际同一出口验证，不能被新记录ID误报缺失', () => {
  const data = { pads: [], vias: [{ ...via, id: 'via' }], lines: [{ ...line(0, 0, 50, 0), id: 'original' }] };
  const tears = nativeTeardrops(data).tears.map(t => ({ ...t, refs: ['via', 'original'] }));
  assert.equal(junctionTeardropCoverage(data, tears).ok, true);
  data.lines = [{ ...line(0, 0, 10, 0), id: 'original' }, { ...line(10, 0, 50, 0), id: 'split' }];
  const actual = junctionTeardropCoverage(data, tears);
  assert.equal(actual.ok, true);
  assert.equal(actual.covered[0].lineId, 'split');
  // 真正的另一个方向仍必须独立覆盖，不能靠共享孔引用通过。
  data.lines.push({ ...line(0, 0, 0, 50), id: 'branch' });
  assert.equal(junctionTeardropCoverage(data, tears).missing.length, 1);
});

test('圆盘斜向出口受邻线限制时，按真实射线铜边界寻找短泪滴并保留全部几何门禁', () => {
  const pad = { k: 'PORT:1', net: 'N', multi: true, layer: 1, through: true,
    x: 80, y: 80, hw: 29.53, hh: 29.53, ang: 90, shape: 'ELLIPSE' };
  const track = { ...line(80, 80, 110.191, 49.809), w: 8 };
  const neighbor = { ...line(81.655, 37.726, 388.493, 37.726, 'OTHER'), w: 8 };
  const data = { pads: [pad], vias: [], lines: [track, neighbor] };
  const plan = nativeTeardrops(data);
  assert.equal(plan.ok, true);
  assert.equal(plan.tears.length, 1);
  const tear = plan.tears[0], points = tearPolygon(tear.path);
  assert.equal(teardropGeometryProof(tear, pad, track).ok, true);
  assert.equal(teardropClearanceFits(points, tear, teardropClearanceContext(data)), true);
  const projections = points.map(p => ((p.x - pad.x) - (p.y - pad.y)) / Math.SQRT2);
  assert.ok(Math.max(...projections) > pad.hw, '实际渐缩铜必须伸出圆盘');
  assert.ok(Math.max(...projections) < Math.hypot(pad.hw, pad.hh), '不能只尝试外接半径后的长泪滴');
});

test('short, diagonal and grazing exits retain physical taper proof after native quantization', () => {
  const cases = [
    { hw: 10.4725, hh: 21.1025, ang: 0, shape: 'RECT', track: [0, .04, 0, -26.965] },
    { hw: 7.1655, hh: 21.3975, ang: -90, shape: 'OVAL', track: [1, 1.01, 39.1, 39.11] },
    { hw: 5.9055, hh: 25.5905, ang: 0, shape: 'RECT', track: [5.89, .04, 5.89, 47.04] },
  ];
  for (const example of cases) for (const angle of [0, 90, 180, 270]) for (const reverse of [false, true]) {
    const th = angle * Math.PI / 180, point = (x, y) => [200 + x * Math.cos(th) - y * Math.sin(th),
      300 + x * Math.sin(th) + y * Math.cos(th)];
    const pad = { ...example, id: 'pad', k: 'CUSTOM:1', net: 'N', multi: true, layer: 1,
      x: 200, y: 300, ang: example.ang + angle };
    const [a, b] = [point(...example.track.slice(0, 2)), point(...example.track.slice(2))];
    const [start, end] = reverse ? [b, a] : [a, b];
    const track = { ...line(...start, ...end), id: 'track', w: 20 };
    const data = { pads: [pad], vias: [], lines: [track] }, plan = nativeTeardrops(data);
    assert.equal(plan.ok, true, JSON.stringify({ example, angle, reverse, missing: plan.missing }));
    const tears = plan.tears.map(t => ({ ...t, source: 'FILL',
      path: t.path.map(v => typeof v === 'number' ? Math.round(v * 10000) / 10000 : v) }));
    assert.equal(junctionTeardropCoverage(data, tears).ok, true);
    const context = teardropClearanceContext(data, { minimumClearanceMil: 6.1001 });
    for (const t of tears) assert.equal(teardropClearanceFits(tearPolygon(t.path), t, context), true);
    const blocked = { ...data, pads: [...data.pads, { ...pad, id: 'foreign', k: 'OTHER:1', net: 'OTHER' }] };
    assert.equal(nativeTeardrops(blocked).ok, false, 'track-inclusive roots must still reject foreign copper');
  }
});
