import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CELL, DEFAULTS, tierOf, netStats, pickMainRef, buildBlocks, computeCenter,
  placeBlocksByTier, buildRegions, layoutRegions, labelSide, templateName,
} from '../../workflow/lib/sch-regions.mjs';

const PAGE_W = 1653, PAGE_H = 1169;

const components = [
  { ref: 'U1', part: 'T113-S3' },
  { ref: 'U2', part: 'CH347F' },
  { ref: 'U3', part: 'AMS1117-3.3' },
  { ref: 'X1', part: '24MHz-Crystal' },
  { ref: 'C1', part: '0603C' },
  { ref: 'C2', part: '0603C' },
  { ref: 'C3', part: '0603C' },
  { ref: 'R1', part: '0603R' },
];
const nets = [
  { name: '3V3', pins: ['U3.3', 'C1.1', 'C2.1', 'U1.10', 'U2.1'] },
  { name: 'GND', pins: ['C1.2', 'C2.2', 'C3.2', 'U1.11', 'U2.2', 'U3.1', 'X1.2'] },
  { name: 'USB_D+', pins: ['U1.20', 'U2.3', 'X1.1'] },
  { name: '5V', pins: ['U3.2', 'U1.30'] },
  { name: 'IO1', pins: ['U1.21', 'U2.4'] },
  { name: 'IO2', pins: ['U1.22', 'U2.5'] },
  { name: 'IO3', pins: ['U1.23', 'U2.6'] },
  { name: 'U2_VREF', pins: ['U2.7', 'C3.1'] },
  { name: 'LED_IO', pins: ['U1.24', 'R1.1'] },
  { name: 'LED_K', pins: ['R1.2', 'X1.3'] },
];

const ctx = { mainRef: pickMainRef(components, nets), stats: netStats(nets) };

test('主控判定为 tier1', () => {
  assert.equal(ctx.mainRef, 'U1');
  assert.equal(tierOf('U1', components[0], nets, ctx).tier, 1);
});

test('电源变换器判为 tier4（优先于 tier2）', () => {
  assert.equal(tierOf('U3', components[2], nets, ctx).tier, 4);
});

test('功能 IC / 晶振判为 tier2', () => {
  assert.equal(tierOf('U2', components[1], nets, ctx).tier, 2);
  assert.equal(tierOf('X1', components[3], nets, ctx).tier, 2);
});

test('阻容判为 tier3', () => {
  assert.equal(tierOf('C1', components[4], nets, ctx).tier, 3);
  assert.equal(tierOf('R1', components[7], nets, ctx).tier, 3);
});

test('分块 v2：信号链合成一块，只把独立功能块拆出去', () => {
  const { blocks } = buildBlocks({ components, nets });
  const all = blocks.flatMap((b) => b.refs);
  assert.equal(all.length, components.length, '每个器件恰好归属一个模块');
  assert.equal(new Set(all).size, components.length, '无游离器件');
  assert.equal(blocks.length, 2, '本电路 = 信号链 1 块 + 供电 1 块（不再按锚点碎片化）');
  const core = blocks.find((b) => b.refs.includes('U1'));
  for (const r of ['U2', 'X1', 'R1', 'C3']) assert.ok(core.refs.includes(r), r + ' 属信号链，应与主控同块');
  assert.ok(blocks.find((b) => b.refs.includes('U3')).tier === 4, '供电块 tier4');
});

test('分块：去耦电容归到与其共享网络最多的被服务器件', () => {
  const { blocks } = buildBlocks({ components, nets });
  const host = blocks.find((b) => b.refs.includes('C3'));
  assert.ok(host, 'C3 必须在某个模块里');
  assert.ok(host.refs.includes('U2'), 'C3 应与 U2 同模块，而不是自己成块');
});

test('分块：模块名不是 BLOCKn 这类机器名，且可用 titles 覆盖', () => {
  const { blocks } = buildBlocks({ components, nets, titles: { U3: '3V3 供电' } });
  assert.equal(blocks.find((b) => b.anchor === 'U3').name, '3V3 供电');
  assert.equal(blocks.find((b) => b.anchor === ctx.mainRef).name, '主控');
  assert.ok(blocks.every((b) => !/^BLOCK/i.test(b.name)), '不许出现 BLOCKn 命名');
});

test('中心：竖直对齐可用区中心，且主控留白与外围带宽都满足', () => {
  const mainSize = { w: 600, h: 400 };
  const { cx, cy, usableRect } = computeCenter({ pageW: PAGE_W, pageH: PAGE_H, mainSize });
  assert.ok(Math.abs(cy - (usableRect.y1 + usableRect.y2) / 2) <= 5, '主控竖直居中');
  assert.ok(cx <= PAGE_W / 2, '主控水平让位（不越过页中线）');
  assert.ok(cx + mainSize.w / 2 + DEFAULTS.outerBandW <= usableRect.x2 + 1e-6, '右侧预留外围带宽');
  assert.ok(cx - mainSize.w / 2 >= usableRect.x1 + DEFAULTS.minMargin - 1e-6, '主控左侧留白 >= 64u');
});

test('摆放：确定性（同输入两次结果完全一致）', () => {
  const r1 = layoutRegions({ components, nets, pageW: PAGE_W, pageH: PAGE_H });
  const r2 = layoutRegions({ components, nets, pageW: PAGE_W, pageH: PAGE_H });
  assert.deepEqual([...r1.pos], [...r2.pos]);
  assert.deepEqual(r1.regions, r2.regions);
});

test('摆放：环序按 tier 由内向外（阶数不倒退）', () => {
  const { blocks } = buildBlocks({ components, nets });
  const placed = placeBlocksByTier({ blocks, nets, mainRef: ctx.mainRef, pageW: PAGE_W, pageH: PAGE_H });
  const tierOfAnchor = new Map(blocks.map((b) => [b.anchor, b.tier]));
  const seq = placed.order.map((a) => tierOfAnchor.get(a));
  for (let i = 1; i < seq.length; i++) assert.ok(seq[i] >= seq[i - 1], 'tier 序列必须非递减');
  assert.equal(seq[0], 1, '主控最先摆在中心');
});

test('摆放：模块之间不叠放，且全部落在页内', () => {
  const { blocks } = buildBlocks({ components, nets });
  const placed = placeBlocksByTier({ blocks, nets, mainRef: ctx.mainRef, pageW: PAGE_W, pageH: PAGE_H });
  const boxes = [...placed.boxes.values()];
  for (const b of boxes) {
    assert.ok(b.x1 >= 0 && b.y1 >= 0 && b.x2 <= PAGE_W && b.y2 <= PAGE_H, '模块框不得出页');
  }
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i], b = boxes[j];
      const overlap = a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2;
      assert.ok(!overlap, '模块框之间不得重叠');
    }
  }
});

test('摆放：模块内器件走 60u 栅格步进', () => {
  const { blocks } = buildBlocks({ components, nets });
  const placed = placeBlocksByTier({ blocks, nets, mainRef: ctx.mainRef, pageW: PAGE_W, pageH: PAGE_H });
  const main = blocks.find((b) => b.anchor === ctx.mainRef);
  const xs = main.refs.map((r) => placed.pos.get(r)[0]).sort((a, b) => a - b);
  for (let i = 1; i < xs.length; i++) assert.equal(Math.round(xs[i] - xs[i - 1]) % CELL, 0);
});

test('区域：框数 == 模块数，且每个框包住自己的器件', () => {
  const r = layoutRegions({ components, nets, pageW: PAGE_W, pageH: PAGE_H });
  assert.equal(r.regions.length, r.blocks.length);
  for (const reg of r.regions) {
    for (const ref of reg.refs) {
      const [x, y] = r.pos.get(ref);
      assert.ok(x >= reg.box.x1 && x <= reg.box.x2 && y >= reg.box.y1 && y <= reg.box.y2,
        ref + ' 必须落在自己模块的框内');
    }
  }
});

test('区域：标题贴在框上沿下方 30u，左边偏移在 45~120u 之间', () => {
  const r = layoutRegions({ components, nets, pageW: PAGE_W, pageH: PAGE_H });
  for (const reg of r.regions) {
    assert.equal(reg.titleY, reg.box.y2 - DEFAULTS.titleOffsetY);
    assert.ok(reg.titleX >= reg.box.x1 && reg.titleX <= reg.box.x1 + 120);
  }
});

test('区域：全部框都在页内', () => {
  const r = layoutRegions({ components, nets, pageW: PAGE_W, pageH: PAGE_H });
  for (const reg of r.regions) {
    assert.ok(reg.box.x1 >= 0 && reg.box.y1 >= 0 && reg.box.x2 <= PAGE_W && reg.box.y2 <= PAGE_H);
  }
});

test('标签落点：按引脚所在边决定体外方向', () => {
  const pinBox = { x1: 100, y1: 100, x2: 300, y2: 300 };
  assert.deepEqual(labelSide({ x: 100, y: 200 }, pinBox), [-1, 0]);
  assert.deepEqual(labelSide({ x: 300, y: 200 }, pinBox), [1, 0]);
  assert.deepEqual(labelSide({ x: 200, y: 100 }, pinBox), [0, -1]);
  assert.deepEqual(labelSide({ x: 200, y: 300 }, pinBox), [0, 1]);
});

test('模块名模板：纯阻容块给去耦/滤波名，晶振块给晶振名', () => {
  assert.equal(templateName({ refs: ['C1', 'C2'], anchor: 'C1', tier: 3 }, [{ name: '3V3', pins: ['C1.1'] }]), '3V3 去耦');
  assert.match(templateName({ refs: ['X1'], anchor: 'X1', tier: 2 }, []), /晶振/);
});
/* ---- 2026-10-16 新增：调用方声明的功能分区（通用能力，非任何工程写死） ---- */

test('分块：声明 groups 时按声明分区，器件不丢不重', () => {
  const groups = [
    { name: '主控核心', refs: ['U1', 'C1', 'R1'] },
    { name: '供电', refs: ['U3', 'C2'] },
    { name: '接口', refs: ['U2', 'X1', 'C3'] },
  ];
  const { blocks, mainRef } = buildBlocks({ components, nets, groups });
  assert.equal(mainRef, 'U1');
  const all = blocks.flatMap((b) => b.refs);
  assert.equal(all.length, components.length, '器件总数不变');
  assert.equal(new Set(all).size, components.length, '每个器件恰好归一块');
  assert.equal(blocks.find((b) => b.refs.includes('U1')).name, '主控核心');
  assert.equal(blocks.find((b) => b.refs.includes('U3')).name, '供电');
  assert.equal(blocks.find((b) => b.refs.includes('U1')).tier, 1, '含主控的块是 tier1');
  assert.equal(blocks.find((b) => b.refs.includes('U3')).tier, 4, '电源块仍是 tier4');
});

test('分块：groups 未覆盖的器件按共享网络就近归块', () => {
  const groups = [{ name: '甲', refs: ['U1'] }, { name: '乙', refs: ['U2'] }];
  const { blocks } = buildBlocks({ components, nets, groups });
  const all = blocks.flatMap((b) => b.refs);
  assert.equal(new Set(all).size, components.length, '未列出的器件也要有其归属');
  const host = blocks.find((b) => b.refs.includes('C3'));
  assert.ok(host.refs.includes('U2'), 'C3 应与共享网络最多的 U2 同块');
});

test('摆放：声明分区后框仍不出页、器件落在自己的框内', () => {
  const groups = [
    { name: '主控核心', refs: ['U1', 'C1', 'R1'] },
    { name: '供电', refs: ['U3', 'C2'] },
    { name: '接口', refs: ['U2', 'X1', 'C3'] },
  ];
  const r = layoutRegions({ components, nets, pageW: PAGE_W, pageH: PAGE_H, groups });
  assert.equal(r.regions.length, 3, '声明 3 块就画 3 个框');
  for (const reg of r.regions) {
    assert.ok(reg.box.x1 >= 0 && reg.box.y1 >= 0 && reg.box.x2 <= PAGE_W && reg.box.y2 <= PAGE_H, '框不得出页');
    for (const ref of reg.refs) {
      const [x, y] = r.pos.get(ref);
      assert.ok(x >= reg.box.x1 && x <= reg.box.x2 && y >= reg.box.y1 && y <= reg.box.y2, ref + ' 必须在自己的框内');
    }
  }
});

test('摆放：不给 groups 时保持自动分块（回归）', () => {
  const auto = layoutRegions({ components, nets, pageW: PAGE_W, pageH: PAGE_H });
  const auto2 = layoutRegions({ components, nets, pageW: PAGE_W, pageH: PAGE_H, groups: null });
  assert.deepEqual(auto.regions, auto2.regions);
  assert.equal(auto.blocks.length, 2, '自动分块 = 信号链 1 块 + 供电 1 块');
});

test('摆放：A4 上 5 个功能块也能排开（首轮环序相压时自动换大块优先）', () => {
  const c5 = [
    { ref: 'U1', part: 'CORE' }, { ref: 'R1', part: 'R' }, { ref: 'C1', part: 'C' }, { ref: 'R2', part: 'R' }, { ref: 'C2', part: 'C' },
    { ref: 'J1', part: 'CONN' }, { ref: 'R3', part: 'R' }, { ref: 'C3', part: 'C' }, { ref: 'R4', part: 'R' }, { ref: 'C4', part: 'C' }, { ref: 'R5', part: 'R' },
    { ref: 'J2', part: 'CONN' }, { ref: 'R6', part: 'R' }, { ref: 'C5', part: 'C' }, { ref: 'R7', part: 'R' },
    { ref: 'J3', part: 'CONN' }, { ref: 'R8', part: 'R' }, { ref: 'C6', part: 'C' }, { ref: 'R9', part: 'R' },
    { ref: 'P1', part: 'TERM' }, { ref: 'R10', part: 'R' }, { ref: 'C7', part: 'C' }, { ref: 'R11', part: 'R' }, { ref: 'C8', part: 'C' },
    { ref: 'LED1', part: 'LED' }, { ref: 'LED2', part: 'LED' },
  ];
  const g5 = [
    { name: '核心', refs: ['U1', 'R1', 'C1', 'R2', 'C2'] },
    { name: '接口甲', refs: ['J1', 'R3', 'C3', 'R4', 'C4', 'R5'] },
    { name: '接口乙', refs: ['J2', 'R6', 'C5', 'R7'] },
    { name: '接口丙', refs: ['J3', 'R8', 'C6', 'R9'] },
    { name: '供电与指示', refs: ['P1', 'R10', 'C7', 'R11', 'C8', 'LED1', 'LED2'] },
  ];
  const A4 = { w: 1145, h: 790 };
  const r = layoutRegions({ components: c5, nets: [], pageW: A4.w, pageH: A4.h, groups: g5 });
  assert.equal(r.regions.length, 5);
  for (let i = 0; i < r.regions.length; i++) {
    const a = r.regions[i].box;
    assert.ok(a.x1 >= 0 && a.y1 >= 0 && a.x2 <= A4.w && a.y2 <= A4.h, '框必须落在 A4 页内: ' + r.regions[i].name);
    for (let j = i + 1; j < r.regions.length; j++) {
      const b = r.regions[j].box;
      const ov = a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2;
      assert.ok(!ov, 'A4 上 5 个功能框不许相压: ' + r.regions[i].name + ' ∩ ' + r.regions[j].name);
    }
  }
});

test('分块 v2：一条信号链 + 电源入口指示 = 2 块（AD834 形状）', () => {
  const cs = [
    { ref: 'U1', part: 'AD834ARZ' }, { ref: 'J1', part: 'SMA' }, { ref: 'R1', part: 'R' },
    { ref: 'B1', part: 'BALUN' }, { ref: 'C2', part: 'C' }, { ref: 'J2', part: 'SMA' },
    { ref: 'P1', part: 'KF128' }, { ref: 'C4', part: 'C' }, { ref: 'C5', part: 'C' },
    { ref: 'R10', part: 'R' }, { ref: 'LED1', part: 'LED' },
  ];
  const ns = [
    { name: 'X1_IN', pins: ['J1.1', 'U1.7', 'R1.2'] },
    { name: 'W1', pins: ['U1.5', 'B1.1'] },
    { name: 'OUT', pins: ['B1.3', 'C2.2'] },
    { name: 'RF_OUT', pins: ['C2.1', 'J2.1'] },
    { name: 'VDD', pins: ['P1.3', 'C4.1', 'R10.1'] },
    { name: 'VEE', pins: ['P1.1', 'C5.2'] },
    { name: 'GND', pins: ['J1.2', 'U1.2', 'P1.2', 'C4.2', 'C5.1', 'R1.1', 'LED1.1'] },
    { name: 'LED_A', pins: ['LED1.2', 'R10.2'] },
  ];
  const { blocks } = buildBlocks({ components: cs, nets: ns });
  const all = blocks.flatMap((b) => b.refs);
  assert.equal(new Set(all).size, cs.length, '不丢件不重复');
  assert.equal(blocks.length, 2, '信号链 1 块 + 电源入口与指示 1 块');
  const core = blocks.find((b) => b.refs.includes('U1'));
  for (const r of ['J1', 'R1', 'B1', 'C2', 'J2']) assert.ok(core.refs.includes(r), '信号链件应在同一块: ' + r);
  const pwr = blocks.find((b) => b.refs.includes('P1'));
  for (const r of ['C4', 'C5', 'R10', 'LED1']) assert.ok(pwr.refs.includes(r), '电源/指示件应在电源块: ' + r);
  assert.equal(pwr.name, '电源入口与指示');
});

test('分块 v2：并联的多路滤波按路成块（不被吞成一块，也不拆成散件）', () => {
  const cs = [
    { ref: 'R1', part: 'R' }, { ref: 'R2', part: 'R' }, { ref: 'C1', part: 'C' },
    { ref: 'R3', part: 'R' }, { ref: 'R4', part: 'R' }, { ref: 'C2', part: 'C' },
  ];
  const ns = [
    { name: 'VIN_A', pins: ['R1.1'] },
    { name: 'OUT_A', pins: ['R1.2', 'R2.1', 'C1.1'] },
    { name: 'VIN_B', pins: ['R3.1'] },
    { name: 'OUT_B', pins: ['R3.2', 'R4.1', 'C2.1'] },
    { name: 'GND', pins: ['R2.2', 'C1.2', 'R4.2', 'C2.2'] },
  ];
  const { blocks } = buildBlocks({ components: cs, nets: ns });
  assert.equal(blocks.length, 2, 'A/B 两路各成一块');
  const a = blocks.find((b) => b.refs.includes('R1'));
  assert.deepEqual([...a.refs].sort(), ['C1', 'R1', 'R2'], 'A 路三个件同块');
  const b = blocks.find((b) => b.refs.includes('R3'));
  assert.deepEqual([...b.refs].sort(), ['C2', 'R3', 'R4'], 'B 路三个件同块');
  assert.notEqual(a.name, b.name, '两路模块名不能相同（曾都叫 GND 去耦）');
});
