import test from 'node:test';
import assert from 'node:assert/strict';
import { pcbRouteQuality } from '../pcb-route-quality.mjs';
import { cleanCopper, smoothCopper } from '../pcb-copper-style.mjs';

test('差分直角即使满足DRC方向检查也必须被R1拒绝', () => {
  const input = { pads: [], vias: [], lines: [
    { net: 'HOST_USB+', layer: 1, x1: 0, y1: 0, x2: 50, y2: 0, w: 5 },
    { net: 'HOST_USB+', layer: 1, x1: 50, y1: 0, x2: 50, y2: 50, w: 5 },
  ] };
  assert.equal(pcbRouteQuality({ ...input, differentialNets: ['HOST_USB+'] }).ok, false);
});
test('多加悬空射线不能隐藏差分折角或普通网络锐角', () => {
  const l = (net, x2, y2) => ({ net, layer: 1, x1: 0, y1: 0, x2, y2, w: 5 });
  const d = { pads: [], vias: [], differentialNets: ['HOST_USB+'], lines: [l('HOST_USB+', 30, 0), l('HOST_USB+', 0, 30),
    l('HOST_USB+', 0, -5), l('N', 30, 0), l('N', 20, 20), l('N', -5, 0)] };
  const q = pcbRouteQuality(d);
  assert.ok(q.diffCorners.length > 0);
  assert.ok(q.acuteCorners.some(c => c.net === 'N'));
});

test('支线接入未拆分长线中点也必须检查锐角，不能靠分段方式逃过门禁', () => {
  const l = (net, x1, y1, x2, y2) => ({ net, layer: 1, w: 5, x1, y1, x2, y2 });
  const q = pcbRouteQuality({ pads: [], vias: [], differentialNets: ['HOST_USB+'], lines: [l('N', 0, 0, 100, 0), l('N', 50, 0, 70, 20),
    l('HOST_USB+', 0, 40, 100, 40), l('HOST_USB+', 50, 40, 50, 60)] });
  assert.ok(q.acuteCorners.some(c => c.net === 'N' && c.x === 50));
  assert.equal(q.diffCorners.length, 2);
});

test('共线重叠清理保留盘心与T分支，而不是只删重复数据', () => {
  const l = (x1, y1, x2, y2) => ({ net: 'S', layer: 1, x1, y1, x2, y2, w: 5 });
  const result = cleanCopper({ pads: [{ net: 'S', layer: 1, x: 30, y: 0, multi: true }], vias: [],
    lines: [l(0, 0, 100, 0), l(50, 0, 150, 0), l(0, 0, 100, 0), l(80, 0, 80, 50)] });
  const endpoints = result.flatMap(l => [[l.x1, l.y1], [l.x2, l.y2]]);
  assert.ok(endpoints.some(([x, y]) => x === 30 && y === 0));
  assert.equal(endpoints.filter(([x, y]) => x === 80 && y === 0).length, 3);
  assert.equal(result.reduce((s, l) => s + Math.hypot(l.x2 - l.x1, l.y2 - l.y1), 0), 200);
});

test('差分直角在可用净空内变为135度，阻挡时保持失败', () => {
  const input = { pads: [], vias: [], lines: [
    { net: 'HOST_USB+', layer: 1, x1: 0, y1: 0, x2: 100, y2: 0, w: 5 },
    { net: 'HOST_USB+', layer: 1, x1: 100, y1: 0, x2: 100, y2: 50, w: 5 },
  ] };
  const good = smoothCopper({ ...input, accepts: () => true });
  assert.equal(pcbRouteQuality({ ...input, lines: good.lines, differentialNets: ['HOST_USB+'] }).ok, true);
  const blocked = smoothCopper({ ...input, accepts: () => false });
  assert.equal(pcbRouteQuality({ ...input, lines: blocked.lines, differentialNets: ['HOST_USB+'] }).ok, false);
});

test('过孔入口修形后，远端新增直角也必须消除', () => {
  const l = (x1, y1, x2, y2) => ({ net: 'JTAG_USB_D+', layer: 1, x1, y1, x2, y2, w: 5 });
  const input = { pads: [], vias: [{ net: 'JTAG_USB_D+', x: 100, y: 0 }],
    lines: [l(100, 0, 100, 25), l(0, 0, 100, 0), l(0, -30, 0, 0)] };
  const result = smoothCopper({ ...input, accepts: parts => parts.every(l =>
    l.x1 === l.x2 || l.y1 === l.y2 || Math.hypot(l.x2 - l.x1, l.y2 - l.y1) <= 15) });
  assert.equal(pcbRouteQuality({ ...input, lines: result.lines, differentialNets: ['JTAG_USB_D+'] }).diffCorners.length, 0);
  assert.ok(result.lines.some(l => [1, 2].some(e => l[`x${e}`] === 100 && l[`y${e}`] === 0)));
});
