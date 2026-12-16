import test from 'node:test';
import assert from 'node:assert/strict';
import {
  pointSegmentDistance, segmentSegmentDistance, segmentsIntersect,
  pointInRect, rectsOverlap, rectSegmentDistance, rectRectDistance, circleRectDistance,
  padsBBox, componentBox, insetToOutline, netConnectivity, connectivityReport,
} from '../../02-pcb-generator/assets/runtime/interactive/geometry.mjs';

test('offset via arrays contact actual wide trace copper without requiring centerline alignment',()=>{
 const b={components:[{ref:'ROTATED_CONNECTOR',rotationDeg:180,pads:[{net:'RETURN_TEST',padNumber:'1',x:0,y:0,hw:5,hh:5,layerId:1}]}],
  lines:[{id:'wide',net:'RETURN_TEST',layerId:1,x1:0,y1:0,x2:100,y2:0,widthMil:40}],
  vias:[{id:'offset',net:'RETURN_TEST',x:50,y:25,diameterMil:20,holeMil:10}],footprintBoundaries:{ok:true,items:[]}};
 assert.equal(netConnectivity(b,'RETURN_TEST').groups[0].vias.length,1);
 const separated=structuredClone(b);separated.vias[0].y=31;
 assert.equal(netConnectivity(separated,'RETURN_TEST').groups[0].vias.length,0);
 const foreign=structuredClone(b);foreign.vias[0].net='OTHER_RETURN';
 assert.equal(netConnectivity(foreign,'RETURN_TEST').groups[0].vias.length,0);
 const endpoint=structuredClone(b);endpoint.vias[0].x=125;endpoint.vias[0].y=0;
 assert.equal(netConnectivity(endpoint,'RETURN_TEST').groups[0].vias.length,1);
 endpoint.vias[0].x=131;assert.equal(netConnectivity(endpoint,'RETURN_TEST').groups[0].vias.length,0);
 const missingBoundary=structuredClone(b);missingBoundary.footprintBoundaries={ok:false,reason:'missing fixture boundary'};
 assert.equal(netConnectivity(missingBoundary,'RETURN_TEST').status,'NOT_VERIFIED');
 const bridge=structuredClone(b);
 bridge.components.push({ref:'BOTTOM_TEST',pads:[{net:'RETURN_TEST',padNumber:'7',x:100,y:50,hw:5,hh:5,layerId:2}]});
 bridge.lines.push({id:'bottom',net:'RETURN_TEST',layerId:2,x1:50,y1:50,x2:100,y2:50,widthMil:40});
 assert.equal(netConnectivity(bridge,'RETURN_TEST').connected,true);
 bridge.vias[0].y=31;
 assert.equal(netConnectivity(bridge,'RETURN_TEST').connected,false);
});

test('点到线段距离：端点/中点/延长线外', () => {
  assert.equal(pointSegmentDistance(0, 5, 0, 0, 10, 0), 5);
  assert.equal(pointSegmentDistance(5, 0, 0, 0, 10, 0), 0);
  assert.equal(pointSegmentDistance(20, 0, 0, 0, 10, 0), 10);
  assert.equal(Math.round(pointSegmentDistance(5, 3, 0, 0, 10, 0) * 1000) / 1000, 3);
});

test('线段相交：交叉/共线重叠/远离', () => {
  assert.equal(segmentsIntersect({ x1: 0, y1: 0, x2: 10, y2: 10 }, { x1: 0, y1: 10, x2: 10, y2: 0 }), true);
  assert.equal(segmentsIntersect({ x1: 0, y1: 0, x2: 10, y2: 0 }, { x1: 5, y1: 0, x2: 20, y2: 0 }), true);
  assert.equal(segmentsIntersect({ x1: 0, y1: 0, x2: 10, y2: 0 }, { x1: 0, y1: 5, x2: 10, y2: 5 }), false);
});

test('线段间距离：平行线用垂直间距，不是端点距离', () => {
  /* 既有工作流曾把近于平行的长短线净空高估（3.78 报成 5.53），这条测试锁住正确口径 */
  const a = { x1: 0, y1: 0, x2: 100, y2: 0 };
  const b = { x1: 0, y1: 3.78, x2: 100, y2: 3.78 };
  assert.ok(Math.abs(segmentSegmentDistance(a, b) - 3.78) < 1e-9);
  const c = { x1: 10, y1: 3.78, x2: 90, y2: 3.78 };
  assert.ok(Math.abs(segmentSegmentDistance(a, c) - 3.78) < 1e-9);
});

test('矩形与线段：穿心为 0，擦边为间距', () => {
  const rect = { x0: 0, y0: 0, x1: 10, y1: 10 };
  assert.equal(rectSegmentDistance(rect, { x1: -5, y1: 5, x2: 15, y2: 5 }), 0);
  assert.equal(rectSegmentDistance(rect, { x1: -5, y1: 13, x2: 15, y2: 13 }), 3);
  assert.ok(rectSegmentDistance(rect, { x1: 20, y1: 0, x2: 20, y2: 10 }) >= 9.9);
});

test('矩形间与圆到矩形距离', () => {
  assert.equal(rectRectDistance({ x0: 0, y0: 0, x1: 10, y1: 10 }, { x0: 10, y0: 0, x1: 20, y1: 10 }), 0);
  assert.equal(rectRectDistance({ x0: 0, y0: 0, x1: 10, y1: 10 }, { x0: 13, y0: 0, x1: 20, y1: 10 }), 3);
  assert.equal(circleRectDistance(15, 5, 2, { x0: 0, y0: 0, x1: 10, y1: 10 }), 3);
  assert.equal(circleRectDistance(5, 5, 1, { x0: 0, y0: 0, x1: 10, y1: 10 }), 0);
});

test('器件包围盒：来自真实焊盘，无焊盘返回 null（不伪造尺寸）', () => {
  const comp = {
    ref: 'U1',
    pads: [
      { x: 0, y: 0, hw: 5, hh: 3 },
      { x: 20, y: 0, hw: 5, hh: 3 },
    ],
  };
  const cb = componentBox(comp);
  assert.deepEqual(cb.box, { x0: -5, x1: 25, y0: -3, y1: 3 });
  assert.equal(cb.source, 'pad-bbox');
  assert.equal(componentBox({ ref: 'X', pads: [] }), null);
  assert.equal(padsBBox([{ x: NaN, y: 1, hw: 1, hh: 1 }]), null);
});

test('板边内缩：框内为正，越界为负', () => {
  const outline = { x0: 0, y0: 0, x1: 1000, y1: 800 };
  assert.equal(insetToOutline({ x0: 20, y0: 30, x1: 100, y1: 100 }, outline), 20);
  assert.equal(insetToOutline({ x0: -10, y0: 0, x1: 100, y1: 100 }, outline), -10);
  assert.equal(insetToOutline({ x0: 0, y0: 0, x1: 10, y1: 10 }, null), null);
});

/* ── 连通性 ───────────────────────────────────────────────────── */

const pad = (ref, num, net, x, y, extra = {}) => ({ padNumber: num, net, x, y, hw: 5, hh: 5, layerId: 1, through: false, ...extra });
const seg = (id, net, x1, y1, x2, y2, layerId = 1, widthMil = 8) => ({ id, net, layerId, x1, y1, x2, y2, widthMil });

function board(components, lines = [], vias = []) {
  return { components, lines, vias, outline: { bbox: { x0: -500, y0: -500, x1: 500, y1: 500 } } };
}

test('连通性：两个焊盘经一段导线相连 → 已连', () => {
  const b = board(
    [{ ref: 'R1', componentId: 'c1', pads: [pad('R1', '1', 'N1', 0, 0), pad('R1', '2', 'GND', 0, 50)] },
      { ref: 'R2', componentId: 'c2', pads: [pad('R2', '1', 'N1', 100, 0), pad('R2', '2', 'GND', 100, 50)] }],
    [seg('l1', 'N1', 0, 0, 100, 0)],
  );
  const c = netConnectivity(b, 'N1');
  assert.equal(c.connected, true);
  assert.equal(c.groupCount, 1);
});

test('连通性：无导线 → 两个分组，判未连', () => {
  const b = board([
    { ref: 'R1', componentId: 'c1', pads: [pad('R1', '1', 'N1', 0, 0)] },
    { ref: 'R2', componentId: 'c2', pads: [pad('R2', '1', 'N1', 100, 0)] },
  ]);
  const c = netConnectivity(b, 'N1');
  assert.equal(c.connected, false);
  assert.equal(c.groupCount, 2);
});

test('连通性：两段同层导线端点重合 → 连成一体', () => {
  const b = board([
    { ref: 'R1', componentId: 'c1', pads: [pad('R1', '1', 'N1', 0, 0)] },
    { ref: 'R2', componentId: 'c2', pads: [pad('R2', '1', 'N1', 100, 0)] },
  ], [seg('a', 'N1', 0, 0, 50, 0), seg('b', 'N1', 50, 0, 100, 0)]);
  assert.equal(netConnectivity(b, 'N1').connected, true);
});

test('连通性：端点差 0.5mil 仍在容差内（原生落盘会有亚 mil 偏移）', () => {
  const b = board([
    { ref: 'R1', componentId: 'c1', pads: [pad('R1', '1', 'N1', 0, 0)] },
    { ref: 'R2', componentId: 'c2', pads: [pad('R2', '1', 'N1', 100, 0)] },
  ], [seg('a', 'N1', 0, 0, 50, 0), seg('b', 'N1', 50.5, 0, 100, 0)]);
  assert.equal(netConnectivity(b, 'N1').connected, true);
});

test('连通性：跨层必须有孔，否则断开', () => {
  const comps = [
    { ref: 'R1', componentId: 'c1', pads: [pad('R1', '1', 'N1', 0, 0)] },
    { ref: 'R2', componentId: 'c2', pads: [pad('R2', '1', 'N1', 100, 0, { layerId: 2 })] },
  ];
  const noVia = board(comps, [seg('a', 'N1', 0, 0, 100, 0, 1)]);
  assert.equal(netConnectivity(noVia, 'N1').connected, false);
  const withVia = board(comps, [seg('a', 'N1', 0, 0, 50, 0, 1), seg('b', 'N1', 50, 0, 100, 0, 2)],
    [{ id: 'v1', net: 'N1', x: 50, y: 0, diameterMil: 24 }]);
  assert.equal(netConnectivity(withVia, 'N1').connected, true);
});

test('连通性：异网过孔不能把两段连起来', () => {
  const comps = [
    { ref: 'R1', componentId: 'c1', pads: [pad('R1', '1', 'N1', 0, 0)] },
    { ref: 'R2', componentId: 'c2', pads: [pad('R2', '1', 'N1', 100, 0, { layerId: 2 })] },
  ];
  const b = board(comps, [seg('a', 'N1', 0, 0, 50, 0, 1), seg('b', 'N1', 50, 0, 100, 0, 2)],
    [{ id: 'v1', net: 'OTHER', x: 50, y: 0, diameterMil: 24 }]);
  assert.equal(netConnectivity(b, 'N1').connected, false);
});

test('连通性：盘内接入算连通（T 形接入，非端点）', () => {
  const b = board([
    { ref: 'U1', componentId: 'c1', pads: [pad('U1', '1', 'N1', 0, 0)] },
    { ref: 'R1', componentId: 'c2', pads: [pad('R1', '1', 'N1', 100, 0)] },
  ], [seg('a', 'N1', 0, 0, 100, 0)]);
  assert.equal(netConnectivity(b, 'N1').connected, true);
});

test('整板连通报告：区分已连/未连/单引脚', () => {
  const b = board([
    { ref: 'R1', componentId: 'c1', pads: [pad('R1', '1', 'SIG', 0, 0), pad('R1', '2', 'GND', 0, 50)] },
    { ref: 'R2', componentId: 'c2', pads: [pad('R2', '1', 'SIG', 100, 0), pad('R2', '2', 'GND', 100, 50)] },
    { ref: 'R3', componentId: 'c3', pads: [pad('R3', '1', 'TP', 200, 0)] },
  ], [seg('l1', 'SIG', 0, 0, 100, 0)]);
  const r = connectivityReport(b);
  const byNet = Object.fromEntries(r.nets.map((n) => [n.net, n.status]));
  assert.equal(byNet.SIG, 'CONNECTED');
  assert.equal(byNet.GND, 'UNCONNECTED');
  assert.equal(byNet.TP, 'SINGLE_PIN');
  assert.equal(r.totals.unconnected, 1);
  assert.equal(r.totals.singlePin, 1);
  assert.equal(r.totals.connected, 1);
});
