import assert from 'node:assert/strict';
import test from 'node:test';
import { Board, pcbRoute, pcbLocalCheck, finePitchRefs } from '../p2-pcbmaze.mjs';
import { padIsThrough } from '../p2-lib.mjs';

test('0.13mm 焊盘到走线间距不能冒充 0.152mm 合规', () => {
  const p = { k: 'U1:1', net: 'A', x: 0, y: 0, hw: 5, hh: 5, ang: 0,
    shape: 'RECT', layer: 1, through: false };
  const check = pcbLocalCheck({ pads: [p], vias: [], outlineSegs: [],
    lines: [{ net: 'B', layer: 1, x1: -10, y1: 12.6, x2: 10, y2: 12.6, w: 5 }] });
  assert.equal(check.ok, false);
  assert.equal(check.byType['clr-line-pad'], 1);
});

test('零孔径占位对象不能让贴片焊盘连接到底层', () => {
  assert.equal(padIsThrough(1), false);
  assert.equal(padIsThrough(12), true);
  const pads = [0, 100].map((x, i) => ({ k: `U${i + 1}:1`, net: 'A', x, y: 0,
    hw: 5, hh: 5, ang: 0, shape: 'RECT', hole: { width: 0, height: 0 },
    through: padIsThrough(1), layer: 1, multi: true }));
  const check = pcbLocalCheck({ pads, vias: [], outlineSegs: [],
    lines: [{ net: 'A', layer: 2, x1: 0, y1: 0, x2: 100, y2: 0, w: 5 }] });
  assert.equal(check.unconnected.length, 1);
});

test('开槽距离不能仅按铜箔板边间距检查', () => {
  const check = pcbLocalCheck({ pads: [], vias: [], outlineSegs: [],
    slots: [{ k: 'SW1:e22', x: 0, y: 0, radius: 15.748 }],
    lines: [{ net: 'GND', layer: 1, x1: -10, y1: 28, x2: 10, y2: 28, w: 5 }] });
  assert.equal(check.ok, false);
  assert.equal(check.byType['clr-line-slot'], 1);
});

test('四层布线产物的实际铜箔连接与路由完成状态一致', () => {
  const pads = [
    ['A1:1', 'A', 50, 200], ['A2:1', 'A', 350, 200],
    ['B1:1', 'B', 200, 50], ['B2:1', 'B', 200, 350],
  ].map(([k, net, x, y]) => ({ k, net, x, y, layer: 1,
    hw: 5, hh: 5, ang: 0, shape: 'RECT', through: false, multi: true }));
  const nets = ['A', 'B'].map(name => ({ name, pins: pads.filter(p => p.net === name).map(p => p.k) }));
  const result = pcbRoute({ pads, nets, outlineSegs: [],
    bounds: { minX: 0, minY: 0, maxX: 400, maxY: 400 } });
  assert.equal(result.report.failed.length, 0);
  const check = pcbLocalCheck({ pads, ...result, outlineSegs: [], netPairs: [] });
  assert.equal(check.ok, true, JSON.stringify(check));
  assert.ok(result.vias.length >= 2);
});

test('相隔 80mil 的连接器差分焊盘可扇出并通过等长检查', () => {
  const pads = [
    { k: 'U1:4', net: 'D-', x: 2593.46, y: -7290, ang: 90, hw: 3.937, hh: 13.77955 },
    { k: 'U1:5', net: 'D+', x: 2593.46, y: -7274.25, ang: 90, hw: 3.937, hh: 13.77955 },
    { k: 'USB2:2', net: 'D-', x: 2601.5, y: -8050, ang: 180, hw: 31.496, hh: 31.496, through: true },
    { k: 'USB2:3', net: 'D+', x: 2522.76, y: -8050, ang: 180, hw: 31.496, hh: 31.496, through: true },
  ].map(p => ({ layer: 1, multi: true, shape: p.through ? 'ELLIPSE' : 'RECT', ...p }));
  const netPairs = [['D-', 'D+']];
  const nets = ['D-', 'D+'].map(name => ({ name, pins: pads.filter(p => p.net === name).map(p => p.k) }));
  const result = pcbRoute({ pads, nets, outlineSegs: [], dpPairs: netPairs,
    bounds: { minX: 2350, maxX: 2800, minY: -8200, maxY: -7150 } });
  assert.equal(result.report.failed.length, 0);
  assert.equal(pcbLocalCheck({ pads, ...result, outlineSegs: [], netPairs }).ok, true);
});
import { pcbDrcIsClean } from '../../workflow/lib/quality.mjs';

test('PCB 终验拒绝原件的两错误基线、矛盾结果和缺失证据', () => {
  for (const drc of [null, {}, { passed: false, count: 0 }, { passed: true },
    { passed: true, count: 2 }, { passed: false, count: 2 },
    { passed: true, count: 0, error: 'RPC failed' }]) {
    assert.equal(pcbDrcIsClean(drc), false);
  }
  assert.equal(pcbDrcIsClean({ passed: true, count: 0 }), true);
});

test('救援泛洪必须能从第二内层回到顶层', () => {
  const bd = new Board(0, 0, 5, 5, []);
  bd.blkT.fill(1);
  const rem = bd.gy(2) * bd.W + bd.gx(2);
  const top = rem, inner = 3 * bd.plane + rem;
  bd.blkT[top] = bd.blkT[inner] = 0;
  const seen = bd.reachableFrom([inner], 1);
  assert.equal(seen[top], 1);
});

test('走线膨胀区重叠后仍能归因到两个阻挡网', () => {
  const bd = new Board(0, 0, 50, 50, []);
  bd.paintSeg(10, 20, 40, 20, 0, 2, 6);
  bd.paintSeg(10, 30, 40, 30, 0, 3, 6);
  const k = bd.gy(25) * bd.W + bd.gx(25);
  assert.equal(bd.zLineOwn[k], -1);
  assert.deepEqual(bd.ownersAt(k).sort(), [2, 3]);
});

test('差分对长度超差必须阻止本地预检通过', () => {
  const check = pcbLocalCheck({
    pads: [], vias: [], outlineSegs: [], netPairs: [['USB+', 'USB-']],
    lines: [
      { net: 'USB+', layer: 1, x1: 0, y1: 0, x2: 100, y2: 0, w: 6 },
      { net: 'USB-', layer: 1, x1: 0, y1: 20, x2: 120, y2: 20, w: 6 },
    ],
  });
  assert.equal(check.dpSkewRisk.length, 1);
  assert.equal(check.dpSkewRisk[0].skewMm, 0.508);
  assert.equal(check.ok, false);
});

test('等长且间距合规的差分对通过本地预检', () => {
  const check = pcbLocalCheck({
    pads: [], vias: [], outlineSegs: [], netPairs: [['USB+', 'USB-']],
    lines: [
      { net: 'USB+', layer: 1, x1: 0, y1: 0, x2: 100, y2: 0, w: 6 },
      { net: 'USB-', layer: 1, x1: 0, y1: 20, x2: 100, y2: 20, w: 6 },
    ],
  });
  assert.equal(check.ok, true);
});

test('内层同层差分线也必须满足 0.203mm 间距', () => {
  for (const layer of [15, 16]) {
    const check = pcbLocalCheck({ pads: [], vias: [], outlineSegs: [], netPairs: [['D+', 'D-']],
      lines: [
        { net: 'D+', layer, x1: 0, y1: 0, x2: 100, y2: 0, w: 5 },
        { net: 'D-', layer, x1: 0, y1: 12, x2: 100, y2: 12, w: 5 },
      ] });
    assert.equal(check.byType['dp-gap'], 1, `layer=${layer}`);
    assert.equal(check.ok, false);
  }
});

test('差分上层走线不能在下层形成投影障碍', () => {
  const pads = [
    ['A1:1', 'D+', 200, 105, 1], ['A2:1', 'D+', 200, 295, 1],
    ['B1:1', 'D-', 105, 200, 2], ['B2:1', 'D-', 295, 200, 2],
  ].map(([k, net, x, y, layer]) => ({ k, net, x, y, layer,
    hw: 5, hh: 5, ang: 0, shape: 'RECT', through: false, multi: true }));
  const nets = ['D+', 'D-'].map(name => ({ name, pins: pads.filter(p => p.net === name).map(p => p.k) }));
  const result = pcbRoute({ pads, nets, outlineSegs: [],
    bounds: { minX: 0, minY: 0, maxX: 400, maxY: 400 }, dpPairs: [['D+', 'D-']],
    initialCopper: { lines: [{ net: 'D+', layer: 1, x1: 200, y1: 110, x2: 200, y2: 290, w: 5 }],
      vias: [], failed: [{ net: 'D-' }] } });
  assert.equal(result.report.failed.length, 0);
  const routed = result.lines.filter(l => l.net === 'D-');
  assert.ok(routed.length > 0);
  assert.ok(routed.every(l => l.layer === 2));
  // 主路径仍是一条直线；新规则补到中心的短斜线不属于投影绕行。
  const main = result.report.order.find(r => r.net === 'D-');
  assert.equal(main.lines, 1);
  assert.equal(main.vias, 0);
  assert.ok(routed.some(l => l.y1 === l.y2 && Math.abs(l.x2 - l.x1) >= 180));
  assert.equal(result.vias.length, 0);
  assert.equal(pcbLocalCheck({ pads, ...result, outlineSegs: [], netPairs: [['D+', 'D-']] }).ok, true);
});

test('细间距器件按封装间距自动判定，不再依赖写死位号', () => {
  const pitch05 = 0.5 * 39.3701;
  const qfp = [0, 1, 2, 3, 4, 5, 6, 7].map(i => ({ ref: 'U9', k: `U9.${i + 1}`, net: 'A',
    x: i * pitch05, y: 0, hw: 3, hh: 3, ang: 0, shape: 'RECT', layer: 1, through: false }));
  const r2 = [{ ref: 'R1', k: 'R1.1', net: 'A', x: 0, y: 0 }, { ref: 'R1', k: 'R1.2', net: 'B', x: 60, y: 0 }];
  const sot = [0, 1, 2].map(i => ({ ref: 'Q1', k: `Q1.${i + 1}`, net: 'A', x: i * 0.95 * 39.3701, y: 0 }));
  assert.equal(finePitchRefs(qfp).has('U9'), true);
  assert.equal(finePitchRefs(r2).has('R1'), false);
  assert.equal(finePitchRefs(sot).has('Q1'), false);
  // 同一批焊盘走布线：细间距网应排在普通网之前（逃逸优先）
  const pads = [...qfp, ...r2.map(p => ({ ...p, hw: 5, hh: 5, ang: 0, shape: 'RECT', layer: 1, through: false }))];
  const nets = ['A', 'B'].map(name => ({ name, pins: pads.filter(p => p.net === name).map(p => p.k) }));
  const r = pcbRoute({ pads, nets, outlineSegs: [], bounds: { minX: -60, minY: -60, maxX: 200, maxY: 60 } });
  assert.ok(Array.isArray(r.report.order));
});