import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRules, targetWidth, isGroundNet,
  checkPlacement, checkSegment, checkVia, endpointAnchored,
} from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';
import { placementCandidates, pathCandidates, validateCustomPath } from '../../02-pcb-generator/assets/runtime/interactive/candidates.mjs';
import { COORD_SOURCES } from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';

/* ── 测试板构造 ───────────────────────────────────────────────── */

const pad = (num, net, x, y, extra = {}) => ({ padNumber: num, net, x, y, hw: 5, hh: 5, layerId: 1, through: false, ...extra });

function makeBoard() {
  /* 1000×800mil 板；U1 在中间，R1/R2 分居两侧，GND 走铺铜策略 */
  return {
    outline: { bbox: { x0: 0, y0: 0, x1: 1000, y1: 800 } },
    copperLayers: 2,
    components: [
      { componentId: 'c-u1', ref: 'U1', x: 500, y: 400, rotationDeg: 0, layerId: 1, locked: false,
        pads: [pad('1', 'N1', 480, 400), pad('2', 'N2', 520, 400), pad('3', 'GND', 500, 420)] },
      { componentId: 'c-r1', ref: 'R1', x: 200, y: 200, rotationDeg: 0, layerId: 1, locked: false,
        pads: [pad('1', 'N1', 190, 200), pad('2', 'GND', 210, 200)] },
      { componentId: 'c-r2', ref: 'R2', x: 800, y: 600, rotationDeg: 0, layerId: 1, locked: false,
        pads: [pad('1', 'N2', 790, 600), pad('2', 'GND', 810, 600)] },
      { componentId: 'c-h1', ref: 'H1', x: 50, y: 50, rotationDeg: 0, layerId: 1, locked: true,
        pads: [pad('1', 'GND', 50, 50, { through: true })] },
    ],
    lines: [],
    vias: [],
    netNames: ['N1', 'N2', 'GND'],
  };
}

const rules = () => buildRules({ pcb: { signalWidthMil: 8, clearanceMil: 6, edgeClearanceMil: 12, componentGapMil: 10, groundNets: ['GND'], gndByPour: true } });

const passRules = (checks, rule) => checks.find((c) => c.rule === rule)?.status === 'PASS';
const failRules = (checks) => checks.filter((c) => c.status === 'FAIL').map((c) => c.rule);

test('放置边界：浮点40mil间距通过，真实0.0001mil不足仍拒绝', () => {
  const b=makeBoard(),r1=b.components.find(c=>c.ref==='R1');
  b.components=[r1,{componentId:'other',ref:'R2',x:300,y:200,rotationDeg:0,layerId:1,pads:[pad('1','N2',290,200),pad('2','GND',310,200)]}];
  const R={...rules(),componentGapMil:40};
  assert.equal(checkPlacement(b,r1,{x:230+3e-12,y:200},R).ok,true);
  assert.equal(checkPlacement(b,r1,{x:230.0001,y:200},R).ok,false);
});

/* ── 规则装配 ─────────────────────────────────────────────────── */

test('规则：显式约束被采用，来源标注为 project-constraints', () => {
  const r = rules();
  assert.equal(r.source, 'project-constraints');
  assert.equal(r.signalWidthMil, 8);
  assert.equal(r.clearanceMil, 6);
  assert.ok(r.groundNets.has('GND'));
});

test('规则：未声明线宽/净空时标为 default-conservative，不得当成电气依据', () => {
  const r = buildRules({});
  assert.equal(r.source, 'default-conservative');
  assert.ok(r.notes.length > 0);
  assert.ok(r.notes[0].includes('不是本工程的电气设计依据'));
});

test('目标线宽：netWidths 优先于 powerNets 优先于缺省', () => {
  const r = buildRules({ pcb: { signalWidthMil: 8, netWidths: { SIG: 10 }, powerNets: [{ name: 'VCC', widthMil: 20 }] } });
  assert.deepEqual(targetWidth('SIG', r), { widthMil: 10, source: 'netWidths' });
  assert.deepEqual(targetWidth('VCC', r), { widthMil: 20, source: 'powerNets' });
  assert.deepEqual(targetWidth('OTHER', r), { widthMil: 8, source: 'signalWidthMil' });
});

test('地网识别来自工程声明，不靠名字猜', () => {
  const r = buildRules({ pcb: { groundNets: ['RETURN'] } });
  assert.equal(isGroundNet('RETURN', r), true);
  assert.equal(isGroundNet('GND', r), false);
});

/* ── 器件放置检查 ─────────────────────────────────────────────── */

test('放置：合法位置通过（板内、够间距）', () => {
  const b = makeBoard();
  const r1 = b.components.find((c) => c.ref === 'R1');
  const res = checkPlacement(b, r1, { x: 300, y: 700 }, rules());
  assert.equal(res.ok, true, JSON.stringify(failRules(res.checks)));
  assert.ok(passRules(res.checks, 'BOARD_EDGE'));
  assert.ok(passRules(res.checks, 'COMPONENT_COLLISION'));
});

test('放置：与其它器件重叠被拒，并指出冲突对象', () => {
  const b = makeBoard();
  const r1 = b.components.find((c) => c.ref === 'R1');
  const res = checkPlacement(b, r1, { x: 500, y: 400 }, rules());
  assert.equal(res.ok, false);
  assert.ok(failRules(res.checks).includes('COMPONENT_COLLISION'));
  const coll = res.checks.find((c) => c.rule === 'COMPONENT_COLLISION');
  assert.ok(coll.conflicts.some((x) => x.ref === 'U1'), '必须指出冲突器件');
  assert.equal(coll.conflicts[0].reason, 'OVERLAP');
});

test('放置：贴边被拒，报实际内缩距离', () => {
  const b = makeBoard();
  const r1 = b.components.find((c) => c.ref === 'R1');
  const res = checkPlacement(b, r1, { x: 3, y: 400 }, rules());
  assert.equal(res.ok, false);
  const edge = res.checks.find((c) => c.rule === 'BOARD_EDGE');
  assert.equal(edge.status, 'FAIL');
  assert.ok(edge.insetMil < edge.requiredMil);
});

test('放置：锁定器件不得移动（即使坐标合法）', () => {
  const b = makeBoard();
  const h1 = b.components.find((c) => c.ref === 'H1');
  const res = checkPlacement(b, h1, { x: 400, y: 400 }, rules());
  assert.equal(res.ok, false);
  assert.ok(failRules(res.checks).includes('LOCKED_OBJECT'));
});

test('放置：坐标来源为机械锁定时同样拒绝移动', () => {
  const b = makeBoard();
  const r1 = b.components.find((c) => c.ref === 'R1');
  const res = checkPlacement(b, r1, { x: 300, y: 700 }, rules(),
    { coordSourceOf: () => COORD_SOURCES.MECHANICAL_FIXED });
  assert.equal(res.ok, false);
  assert.ok(failRules(res.checks).includes('LOCKED_OBJECT'));
});

test('放置：与已有铜箔重叠被拒（初版不做移动已布线器件）', () => {
  const b = makeBoard();
  b.lines.push({ id: 'l1', net: 'N1', layerId: 1, x1: 300, y1: 700, x2: 400, y2: 700, widthMil: 8 });
  const r1 = b.components.find((c) => c.ref === 'R1');
  const res = checkPlacement(b, r1, { x: 350, y: 700 }, rules());
  assert.equal(res.ok, false);
  assert.ok(failRules(res.checks).includes('EXISTING_COPPER'));
});

test('放置：旋转必须参与几何计算（转 90° 后外框宽高互换）', () => {
  /* 器件焊盘沿 X 轴展开（宽 100 / 高 10）。转 90° 后应变成宽 10 / 高 100。
     只做平移而不旋转的实现会算出完全错误的外框，从而放过真实碰撞。 */
  const b = {
    outline: { bbox: { x0: -1000, y0: -1000, x1: 1000, y1: 1000 } },
    copperLayers: 2,
    components: [
      { componentId: 'c-wide', ref: 'W1', x: 0, y: 0, rotationDeg: 0, layerId: 1,
        pads: [
          { padNumber: '1', net: 'N1', x: -50, y: 0, hw: 5, hh: 5, w: 10, h: 10, layerId: 1, rotationDeg: 0 },
          { padNumber: '2', net: 'N2', x: 50, y: 0, hw: 5, hh: 5, w: 10, h: 10, layerId: 1, rotationDeg: 0 },
        ] },
      /* 在 W1 的正上方 30mil 处放一个窄器件（y=30）。W1 不转时高度只有 10，不会碰；
         转 90° 后高度变 100，上下伸出 50 → 必然与它重叠。 */
      { componentId: 'c-above', ref: 'A1', x: 0, y: 60, rotationDeg: 0, layerId: 1,
        pads: [{ padNumber: '1', net: 'N3', x: 0, y: 60, hw: 5, hh: 5, w: 10, h: 10, layerId: 1, rotationDeg: 0 }] },
    ],
    lines: [], vias: [], netNames: ['N1', 'N2', 'N3'],
  };
  const w1 = b.components.find((c) => c.ref === 'W1');
  const R = rules();

  const noRot = checkPlacement(b, w1, { x: 0, y: 0 }, R);
  assert.equal(noRot.ok, true, '不旋转时外框高 10，与 A1 相距 55mil，应通过: ' + JSON.stringify(failRules(noRot.checks)));

  const rotated = checkPlacement(b, w1, { x: 0, y: 0, rotationDeg: 90 }, R);
  assert.equal(rotated.ok, false, '转 90° 后外框高 100，应与 A1 重叠');
  assert.ok(failRules(rotated.checks).includes('COMPONENT_COLLISION'));
  const padGeom = rotated.checks.find((c) => c.rule === 'PAD_GEOMETRY');
  assert.equal(padGeom.rotatedBy, 90, '必须报告发生了旋转');
});

test('放置：旋转后的外框确实宽高互换', () => {
  const b = {
    outline: { bbox: { x0: -1000, y0: -1000, x1: 1000, y1: 1000 } },
    copperLayers: 2,
    components: [{
      componentId: 'c-w', ref: 'W1', x: 0, y: 0, rotationDeg: 0, layerId: 1,
      pads: [
        { padNumber: '1', net: 'N1', x: -50, y: 0, hw: 5, hh: 5, w: 10, h: 10, layerId: 1, rotationDeg: 0 },
        { padNumber: '2', net: 'N1', x: 50, y: 0, hw: 5, hh: 5, w: 10, h: 10, layerId: 1, rotationDeg: 0 },
      ],
    }],
    lines: [], vias: [], netNames: ['N1'],
  };
  const w1 = b.components[0];
  const flat = checkPlacement(b, w1, { x: 0, y: 0 }, rules());
  const tall = checkPlacement(b, w1, { x: 0, y: 0, rotationDeg: 90 }, rules());
  const wFlat = flat.box.x1 - flat.box.x0, hFlat = flat.box.y1 - flat.box.y0;
  const wTall = tall.box.x1 - tall.box.x0, hTall = tall.box.y1 - tall.box.y0;
  assert.ok(wFlat > hFlat * 5, '未旋转时应明显更宽: ' + wFlat + 'x' + hFlat);
  assert.ok(hTall > wTall * 5, '转 90° 后应明显更高: ' + wTall + 'x' + hTall);
});

test('放置：读不到焊盘几何时明确拒绝，不用包围盒猜', () => {
  const b = makeBoard();
  b.components.push({ componentId: 'c-x', ref: 'X1', x: 700, y: 200, pads: [], layerId: 1 });
  const x = b.components.find((c) => c.ref === 'X1');
  const res = checkPlacement(b, x, { x: 700, y: 200 }, rules());
  assert.equal(res.ok, false);
  assert.ok(failRules(res.checks).includes('PAD_GEOMETRY'));
});

test('放置：pending 明确列出本轮未实现的整板要求', () => {
  const b = makeBoard();
  const r1 = b.components.find((c) => c.ref === 'R1');
  const res = checkPlacement(b, r1, { x: 300, y: 700 }, rules());
  const pendingRules = res.pending.map((p) => p.rule);
  assert.ok(pendingRules.includes('TEARDROP_AT_JOINT'));
  for (const p of res.pending) assert.ok(p.reason, p.rule + ' 的 pending 必须带原因');
});

/* ── 候选与自定义同标准（AC-03） ───────────────────────────────── */

test('候选与自定义使用同一套检查：同一坐标得到相同结论', () => {
  const b = makeBoard();
  const r1 = b.components.find((c) => c.ref === 'R1');
  const R = rules();
  const coordSourceOf = () => COORD_SOURCES.GENERATED_SEED;

  const sug = placementCandidates(b, r1, R, { count: 3, gridMil: 100, rings: 2, coordSourceOf });
  assert.equal(sug.ok, true, '应至少有一个合法候选');
  const pick = sug.candidates[0];

  /* 把候选坐标原样当作用户自定义提交，必须得到相同结论 */
  const custom = checkPlacement(b, r1, { x: pick.x, y: pick.y }, R, { coordSourceOf });
  assert.equal(custom.ok, true, '候选位置用自定义路径提交也应通过');

  /* 反向：把候选里被拒的点用自定义提交，也必须被拒 */
  const bad = { x: 500, y: 400 }; /* U1 中心：重叠 */
  const customBad = checkPlacement(b, r1, bad, R, { coordSourceOf });
  const sugBad = placementCandidates(b, r1, R, { count: 20, gridMil: 50, rings: 4, coordSourceOf });
  const foundBad = sugBad.candidates.some((c) => Math.abs(c.x - bad.x) < 1 && Math.abs(c.y - bad.y) < 1);
  assert.equal(customBad.ok, false);
  assert.equal(foundBad, false, '被拒的位置不应出现在候选里');
});

test('候选不含锁定器件的可动位置', () => {
  const b = makeBoard();
  const h1 = b.components.find((c) => c.ref === 'H1');
  const sug = placementCandidates(b, h1, rules(), { count: 3, gridMil: 100, rings: 2 });
  assert.equal(sug.candidates.length, 0, '锁定器件不应产出候选');
});

test('候选评分可解释：给分构成而不只是一个总分', () => {
  const b = makeBoard();
  const r1 = b.components.find((c) => c.ref === 'R1');
  const sug = placementCandidates(b, r1, rules(), { count: 3, gridMil: 100, rings: 2 });
  for (const c of sug.candidates) {
    assert.ok(Number.isFinite(c.score));
    assert.ok(c.breakdown && Number.isFinite(c.breakdown.connectionDistanceMil));
    assert.ok(c.breakdown.perNetNearestMil, '要能说明每个网的最近距离');
  }
});

test('无同网伙伴的器件：只给合法几何候选，电气优劣明确未验证', () => {
  const b = makeBoard();
  b.components.push({ componentId: 'c-iso', ref: 'TP1', x: 900, y: 100, pads: [pad('1', 'ISOLATED', 900, 100, { hw: 8, hh: 8 })], layerId: 1 });
  const iso = b.components.find((c) => c.ref === 'TP1');
  const sug = placementCandidates(b, iso, rules(), { count: 3, gridMil: 100, rings: 2 });
  assert.equal(sug.ok, true);
  assert.equal(sug.electricalAssessment,'NOT_VERIFIED');
  assert.match(sug.seed.basis,/几何候选/);
  assert.ok(sug.candidates.every(c=>checkPlacement(b,iso,c,rules()).ok));
});

/* ── 导线检查 ─────────────────────────────────────────────────── */

test('导线：合法导线通过（同网锚点、够线宽、够净空、端点在盘内）', () => {
  /* 用专门的开阔夹具：主夹具里 R1 的两个焊盘只隔 20mil，从 N1 斜向引线必然贴近自己的 GND 盘，
     那是正确拒绝，不适合用来测「合法通过」。 */
  const b = {
    outline: { bbox: { x0: 0, y0: 0, x1: 1000, y1: 800 } },
    copperLayers: 2,
    components: [
      { componentId: 'c-a', ref: 'A1', x: 100, y: 400, layerId: 1, pads: [pad('1', 'N1', 100, 400)] },
      { componentId: 'c-b', ref: 'B1', x: 700, y: 400, layerId: 1, pads: [pad('1', 'N1', 700, 400)] },
    ],
    lines: [], vias: [], netNames: ['N1'],
  };
  const res = checkSegment(b, { net: 'N1', layerId: 1, x1: 100, y1: 400, x2: 700, y2: 400, widthMil: 8 }, rules());
  assert.equal(res.ok, true, JSON.stringify(failRules(res.checks)));
  assert.ok(passRules(res.checks, 'SEGMENT_ANCHOR'));
  assert.ok(passRules(res.checks, 'COPPER_EDGE'));
});

test('导线：擦到自己的异网邻盘时被拒（真实几何，不是夹具缺陷）', () => {
  const b = makeBoard();
  /* R1 的 N1(190,200) 与 GND(210,200) 相距 20mil；从 N1 斜向 U1 会贴近 GND 盘。 */
  const res = checkSegment(b, { net: 'N1', layerId: 1, x1: 190, y1: 200, x2: 480, y2: 400, widthMil: 8 }, rules());
  assert.equal(res.ok, false);
  const padClr = res.checks.find((c) => c.rule === 'PAD_CLEARANCE');
  assert.equal(padClr.status, 'FAIL');
  assert.ok(padClr.conflicts.some((c) => c.ref === 'R1' && c.padNumber === '2'),
    '必须指出是 R1 的 GND 盘冲突: ' + JSON.stringify(padClr.conflicts));
});

test('导线：线宽不足被拒，并说明目标线宽来源', () => {
  const b = makeBoard();
  const res = checkSegment(b, { net: 'N1', layerId: 1, x1: 190, y1: 200, x2: 480, y2: 400, widthMil: 5 }, rules());
  assert.equal(res.ok, false);
  const w = res.checks.find((c) => c.rule === 'TRACE_WIDTH');
  assert.equal(w.status, 'FAIL');
  assert.equal(w.requiredMil, 8);
  assert.equal(w.widthSource, 'signalWidthMil');
});

test('导线：网络上没有焊盘的网络被拒（不接受凭空建网）', () => {
  const b = makeBoard();
  const res = checkSegment(b, { net: 'MADE_UP', layerId: 1, x1: 190, y1: 200, x2: 480, y2: 400, widthMil: 8 }, rules());
  assert.equal(res.ok, false);
  assert.ok(failRules(res.checks).includes('NET_MEMBERSHIP'));
});

test('导线：GND 走铺铜策略时普通地线被拒', () => {
  const b = makeBoard();
  const res = checkSegment(b, { net: 'GND', layerId: 1, x1: 500, y1: 420, x2: 210, y2: 200, widthMil: 8 }, rules());
  assert.equal(res.ok, false);
  assert.ok(failRules(res.checks).includes('GROUND_STRATEGY'));
});

test('导线：与异网导线净空不足被拒', () => {
  const b = makeBoard();
  b.lines.push({ id: 'l0', net: 'N2', layerId: 1, x1: 190, y1: 205, x2: 480, y2: 205, widthMil: 8 });
  const res = checkSegment(b, { net: 'N1', layerId: 1, x1: 190, y1: 200, x2: 480, y2: 200, widthMil: 8 }, rules());
  assert.equal(res.ok, false);
  assert.ok(failRules(res.checks).includes('COPPER_CLEARANCE'));
});

test('导线：两端都不接触同网铜 = 孤立铜，被拒', () => {
  const b = makeBoard();
  const res = checkSegment(b, { net: 'N1', layerId: 1, x1: 600, y1: 100, x2: 700, y2: 100, widthMil: 8 }, rules());
  assert.equal(res.ok, false);
  assert.ok(failRules(res.checks).includes('SEGMENT_ANCHOR'));
});

test('导线：铜到板边不足被拒', () => {
  const b = makeBoard();
  b.lines.push({ id: 'seed', net: 'N1', layerId: 1, x1: 190, y1: 200, x2: 195, y2: 200, widthMil: 8 });
  const res = checkSegment(b, { net: 'N1', layerId: 1, x1: 195, y1: 200, x2: 3, y2: 200, widthMil: 8 }, rules());
  assert.equal(res.ok, false);
  assert.ok(failRules(res.checks).includes('COPPER_EDGE'));
});

test('导线：2 层板上写入内层号被拒（层数以实测板为准，不靠约束缺省）', () => {
  const b = {
    outline: { bbox: { x0: 0, y0: 0, x1: 1000, y1: 800 } },
    copperLayers: 2, /* 实测 2 层 */
    components: [
      { componentId: 'c-a', ref: 'A1', x: 100, y: 400, layerId: 1, pads: [pad('1', 'N1', 100, 400)] },
      { componentId: 'c-b', ref: 'B1', x: 700, y: 400, layerId: 1, pads: [pad('1', 'N1', 700, 400)] },
    ],
    lines: [], vias: [], netNames: ['N1'],
  };
  /* 约束里没声明 layers，旧实现会退回 [1,2,15,16] 从而放过内层 */
  const noLayerDecl = buildRules({ pcb: { signalWidthMil: 8, clearanceMil: 6, edgeClearanceMil: 12 } });
  for (const layerId of [15, 16]) {
    const res = checkSegment(b, { net: 'N1', layerId, x1: 100, y1: 400, x2: 700, y2: 400, widthMil: 8 }, noLayerDecl);
    assert.equal(res.ok, false, 'layer ' + layerId + ' 在 2 层板上必须被拒');
    const c = res.checks.find((x) => x.rule === 'SEGMENT_LAYER');
    assert.equal(c.status, 'FAIL');
    assert.deepEqual(c.allowed, [1, 2]);
    assert.equal(c.copperLayersMeasured, 2);
  }
  /* 顶层仍然可以通过 */
  assert.equal(checkSegment(b, { net: 'N1', layerId: 1, x1: 100, y1: 400, x2: 700, y2: 400, widthMil: 8 }, noLayerDecl).ok, true);
});

test('导线：4 层板接受 15/16 层', () => {
  const b = {
    outline: { bbox: { x0: 0, y0: 0, x1: 1000, y1: 800 } },
    copperLayers: 4,
    components: [
      { componentId: 'c-a', ref: 'A1', x: 100, y: 400, layerId: 1, pads: [pad('1', 'N1', 100, 400)] },
      { componentId: 'c-b', ref: 'B1', x: 700, y: 400, layerId: 1, pads: [pad('1', 'N1', 700, 400)] },
    ],
    lines: [], vias: [], netNames: ['N1'],
  };
  const R = buildRules({ pcb: { signalWidthMil: 8, clearanceMil: 6, edgeClearanceMil: 12 } });
  const res = checkSegment(b, { net: 'N1', layerId: 15, x1: 100, y1: 400, x2: 700, y2: 400, widthMil: 8 }, R);
  const c = res.checks.find((x) => x.rule === 'SEGMENT_LAYER');
  assert.equal(c.status, 'PASS');
  assert.deepEqual(c.allowed, [1, 2, 15, 16]);
});

/* ── 过孔检查 ─────────────────────────────────────────────────── */

test('过孔：合法过孔通过；孔/盘几何非法被拒', () => {
  const b = makeBoard();
  assert.equal(checkVia(b, { net: 'N1', x: 400, y: 100, diameterMil: 24, holeMil: 12 }, rules()).ok, true);
  const bad = checkVia(b, { net: 'N1', x: 400, y: 100, diameterMil: 12, holeMil: 12 }, rules());
  assert.equal(bad.ok, false);
  assert.ok(failRules(bad.checks).includes('VIA_GEOMETRY'));
});

test('过孔：GND 独立过孔在铺铜策略下被拒', () => {
  const b = makeBoard();
  const res = checkVia(b, { net: 'GND', x: 400, y: 100, diameterMil: 24, holeMil: 12 }, rules());
  assert.equal(res.ok, false);
  assert.ok(failRules(res.checks).includes('GROUND_STRATEGY'));
});

/* ── 路径候选与自定义路径同标准 ───────────────────────────────── */

test('路径候选：给出可解释候选，且都被同一 checkSegment 筛过', () => {
  /* 开阔夹具：两焊盘水平相对，直连是最短合法候选 */
  const b = {
    outline: { bbox: { x0: 0, y0: 0, x1: 1000, y1: 800 } },
    copperLayers: 2,
    components: [
      { componentId: 'c-a', ref: 'A1', x: 100, y: 400, layerId: 1, pads: [pad('1', 'N1', 100, 400)] },
      { componentId: 'c-b', ref: 'B1', x: 700, y: 400, layerId: 1, pads: [pad('1', 'N1', 700, 400)] },
    ],
    lines: [], vias: [], netNames: ['N1'],
  };
  const r = pathCandidates(b, { net: 'N1', from: { ref: 'A1', padNumber: '1' }, to: { ref: 'B1', padNumber: '1' } }, rules());
  assert.equal(r.ok, true, JSON.stringify(r.candidates?.map((c) => c.failed)));
  const legal = r.candidates.filter((c) => c.legal);
  assert.ok(legal.length > 0);
  assert.equal(legal[0].id, 'straight', '直连应是最短的合法候选');
  for (const c of r.candidates) {
    assert.ok(c.lengthMil > 0);
    assert.equal(c.widthMil, 8);
    assert.equal(c.widthSource, 'signalWidthMil');
    if (c.legal) assert.equal(c.failed.length, 0);
  }
});

test('路径候选：被障碍挡住的最短形态进入 rejected 并附失败规则', () => {
  const b = {
    outline: { bbox: { x0: 0, y0: 0, x1: 1000, y1: 800 } },
    copperLayers: 2,
    components: [
      { componentId: 'c-a', ref: 'A1', x: 100, y: 400, layerId: 1, pads: [pad('1', 'N1', 100, 400)] },
      { componentId: 'c-b', ref: 'B1', x: 700, y: 400, layerId: 1, pads: [pad('1', 'N1', 700, 400)] },
      /* 中间放一个异网器件，直连必须报告冲突 */
      { componentId: 'c-c', ref: 'C1', x: 400, y: 400, layerId: 1, pads: [pad('1', 'N2', 400, 400, { hw: 20, hh: 20 })] },
    ],
    lines: [], vias: [], netNames: ['N1', 'N2'],
  };
  const r = pathCandidates(b, { net: 'N1', from: { ref: 'A1', padNumber: '1' }, to: { ref: 'B1', padNumber: '1' } }, rules());
  /* 直连被挡，但它必须出现在 rejected 里并说明用哪条规则挡的，
     否则模型无法理解为什么最短路径不可用。 */
  const straight = r.rejected.find((c) => c.id === 'straight');
  assert.ok(straight, 'rejected 里必须保留直连及其失败原因: ' + JSON.stringify(r.rejected));
  assert.ok(straight.failedRules.includes('PAD_CLEARANCE'), JSON.stringify(straight.failedRules));
  assert.ok(straight.conflicts.some((c) => c.ref === 'C1'), JSON.stringify(straight.conflicts));
  /* 同时必须给出能走通的绕行候选 */
  assert.equal(r.ok, true, '应给出绕行候选');
  assert.ok(r.candidates.every((c) => c.legal));
});

test('路径候选：GND 请求被明确拒绝，不生成普通地线', () => {
  const b = makeBoard();
  const r = pathCandidates(b, { net: 'GND', from: { ref: 'R1', padNumber: '2' }, to: { ref: 'U1', padNumber: '3' } }, rules());
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'GROUND_STRATEGY');
});

test('路径候选：无法解析端点时明确报错，不猜坐标', () => {
  const b = makeBoard();
  const r = pathCandidates(b, { net: 'N1', from: { ref: 'NOPE', padNumber: '1' }, to: { ref: 'U1', padNumber: '1' } }, rules());
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'ENDPOINT_UNRESOLVED');
});

test('自定义路径：多段统一检查，单段合法不代表整体接受', () => {
  const b = makeBoard();
  /* 第一段合法；第二段跑到板外 */
  const ok = validateCustomPath(b, {
    net: 'N1', widthMil: 8,
    segments: [
      { net: 'N1', layerId: 1, x1: 190, y1: 200, x2: 400, y2: 200, widthMil: 8 },
      { net: 'N1', layerId: 1, x1: 400, y1: 200, x2: 400, y2: 2000, widthMil: 8 },
    ],
  }, rules());
  assert.equal(ok.ok, false);
  assert.ok(ok.failed.length > 0);
  assert.ok(ok.failed.some((f) => f.rule === 'COPPER_EDGE'), JSON.stringify(ok.failed.map((f) => f.rule)));
});

test('自定义路径：线宽低于目标时整体拒绝（不允许偷偷缩线）', () => {
  const b = makeBoard();
  const r = validateCustomPath(b, {
    net: 'N1', widthMil: 4,
    segments: [{ net: 'N1', layerId: 1, x1: 190, y1: 200, x2: 480, y2: 400, widthMil: 4 }],
  }, rules());
  assert.equal(r.ok, false);
  assert.ok(r.failed.some((f) => f.rule === 'TRACE_WIDTH'));
});

/* ── 端点锚定 ─────────────────────────────────────────────────── */

test('端点锚定：盘内/同网线上/同网孔上算锚定，悬空不算', () => {
  const b = makeBoard();
  b.lines.push({ id: 'l1', net: 'N1', layerId: 1, x1: 300, y1: 300, x2: 400, y2: 300, widthMil: 8 });
  b.vias.push({ id: 'v1', net: 'N1', x: 600, y: 300, diameterMil: 24 });
  assert.equal(endpointAnchored(190, 200, 'N1', b, 1)?.kind, 'pad');
  assert.equal(endpointAnchored(350, 300, 'N1', b, 1)?.kind, 'line');
  assert.equal(endpointAnchored(600, 300, 'N1', b, 1)?.kind, 'via');
  assert.equal(endpointAnchored(700, 700, 'N1', b, 1), null);
  assert.equal(endpointAnchored(350, 300, 'N2', b, 1), null, '异网线段不算锚定');
});
