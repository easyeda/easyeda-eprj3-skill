/**
 * 旋转焊盘按真实铜形计算净空/锚定/连通（F407 实测缺陷回归）。
 * 135° 摆放的 LQFP 引脚为 12.5×71.5mil 长条，轴对齐外接约 59×59mil，
 * 相邻引脚间距约 20mil，旧口径会把所有贴近引脚的走线判成 PAD_CLEARANCE 失败。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  padPolygon, pointInPolygon, polygonSegmentDistance, circlePolygonDistance, padSegmentDistance, netConnectivity,
} from '../../02-pcb-generator/assets/runtime/interactive/geometry.mjs';
import { checkSegment, checkVia, buildRules, endpointAnchored } from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';

/* 以 (cx,cy) 为中心、长轴沿 45° 的 12.5×71.5 长条（与 F407 U4 读回同形） */
function diagPad(cx, cy, net, padNumber) {
  const a = Math.PI / 4, ux = Math.cos(a), uy = Math.sin(a), vx = -uy, vy = ux, L = 35.75, W = 6.25;
  const pts = [[L, W], [L, -W], [-L, -W], [-L, W]].map(([s, t]) => [cx + s * ux + t * vx, cy + s * uy + t * vy]);
  const hw = Math.max(...pts.map((p) => Math.abs(p[0] - cx))), hh = Math.max(...pts.map((p) => Math.abs(p[1] - cy)));
  return { padNumber, net, x: cx, y: cy, layerId: 1, through: false, hw, hh, w: hw * 2, h: hh * 2, polygonPoints: pts };
}
/* 两个相邻引脚沿垂直于长轴方向相距 19.7mil */
const step = 19.7 / Math.SQRT2;
const A = diagPad(1000, 1000, 'SIG_A', '1');
const B = diagPad(1000 + step, 1000 - step, 'SIG_B', '2');
const board = { copperLayers: 4, outline: { bbox: { x0: 0, y0: 0, x1: 3000, y1: 3000 } },
  components: [{ ref: 'U_T', componentId: 'u', x: 1000, y: 1000, rotationDeg: 135, pads: [A, B] }], lines: [], vias: [] };
const rules = buildRules({ signalWidthMil: 8, clearanceMil: 6 });

test('有原生多边形时 padPolygon 用多边形；缺失时退回轴对齐矩形', () => {
  assert.equal(padPolygon(A), A.polygonPoints);
  const r = padPolygon({ x: 0, y: 0, hw: 2, hh: 3 });
  assert.deepEqual(r, [[-2, -3], [2, -3], [2, 3], [-2, 3]]);
  assert.equal(padPolygon({}), null);
});

test('旋转长条外接框的空角不算铜内', () => {
  /* 外接框角点附近（沿 -45° 方向偏 20mil）在框内但不在铜内 */
  const px = A.x + 20 / Math.SQRT2, py = A.y - 20 / Math.SQRT2;
  assert.ok(Math.abs(px - A.x) < A.hw && Math.abs(py - A.y) < A.hh, '点在外接框内');
  assert.equal(pointInPolygon(px, py, A.polygonPoints), false);
  assert.equal(pointInPolygon(A.x, A.y, A.polygonPoints), true);
});

test('沿长轴方向引出、远离邻脚的导线不再被误判 PAD_CLEARANCE', () => {
  /* 从 A 盘心沿 45° 向外 120mil：与 B 的真实距离约 19.7-6.25*2-4=3.2? 需按真实几何计算 */
  const far = { net: 'SIG_A', layerId: 1, x1: A.x, y1: A.y, x2: A.x - 120 / Math.SQRT2, y2: A.y - 120 / Math.SQRT2, widthMil: 8 };
  /* 这条线垂直于引脚长轴向 -x-y 方向（远离 B 的一侧）延伸 */
  const dReal = padSegmentDistance(B, far) - 4;
  const r = checkSegment(board, far, rules);
  const pad = r.checks.find((c) => c.rule === 'PAD_CLEARANCE');
  assert.equal(pad.status, dReal >= 6 ? 'PASS' : 'FAIL');
  assert.ok(dReal >= 6, '真实间距应满足 6mil：' + dReal);
  assert.equal(pad.status, 'PASS');
});

test('真正压到邻脚铜形的导线仍然失败（不放宽）', () => {
  const bad = { net: 'SIG_A', layerId: 1, x1: A.x, y1: A.y, x2: B.x, y2: B.y, widthMil: 8 };
  const r = checkSegment(board, bad, rules);
  assert.equal(r.checks.find((c) => c.rule === 'PAD_CLEARANCE').status, 'FAIL');
});

test('端点锚定要求落在真实铜形内', () => {
  assert.ok(endpointAnchored(A.x, A.y, 'SIG_A', board, 1));
  const px = A.x + 20 / Math.SQRT2, py = A.y - 20 / Math.SQRT2;
  assert.equal(endpointAnchored(px, py, 'SIG_A', board, 1), null);
});

test('过孔净空按真实铜形，且压盘仍失败', () => {
  /* 沿 B 长轴距盘心 40mil：距盘端 4.25mil，20mil 孔必然压到 B */
  const near = checkVia(board, { net: 'SIG_A', x: B.x + 40 / Math.SQRT2, y: B.y + 40 / Math.SQRT2, diameterMil: 20, holeMil: 10 }, rules);
  assert.equal(near.checks.find((c) => c.rule === 'VIA_CLEARANCE').status, 'FAIL', '盘端附近 20mil 孔应与 B 冲突');
  /* 沿长轴 60mil：距盘端 24.25mil，减半径后 14.25mil ≥ 6mil，真实几何下合法 */
  const ok = checkVia(board, { net: 'SIG_A', x: B.x + 60 / Math.SQRT2, y: B.y + 60 / Math.SQRT2, diameterMil: 20, holeMil: 10 }, rules);
  assert.equal(ok.checks.find((c) => c.rule === 'VIA_CLEARANCE').status, 'PASS');
  assert.ok(circlePolygonDistance(B.x, B.y, 5, B.polygonPoints) === 0);
});

test('连通性：落在外接框空角的线端不算接入', () => {
  const px = A.x + 20 / Math.SQRT2, py = A.y - 20 / Math.SQRT2;
  const b2 = { ...board, components: [{ ...board.components[0], pads: [A, { ...diagPad(2000, 2000, 'SIG_A', '9') }] }],
    lines: [{ id: 'l1', net: 'SIG_A', layerId: 1, x1: px, y1: py, x2: 2000, y2: 2000, widthMil: 8 }] };
  assert.equal(netConnectivity(b2, 'SIG_A').connected, false);
  b2.lines[0] = { ...b2.lines[0], x1: A.x, y1: A.y };
  assert.equal(netConnectivity(b2, 'SIG_A').connected, true);
});

test('polygonSegmentDistance：线段穿过多边形为 0', () => {
  assert.equal(polygonSegmentDistance([[0, 0], [10, 0], [10, 10], [0, 10]], { x1: -5, y1: 5, x2: 15, y2: 5 }), 0);
  assert.equal(polygonSegmentDistance([[0, 0], [10, 0], [10, 10], [0, 10]], { x1: 13, y1: 0, x2: 13, y2: 10 }), 3);
});
