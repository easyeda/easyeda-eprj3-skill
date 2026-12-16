import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { routePlan, planGroupPaths } from '../../workflow/lib/route-plan.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/* ── W1/L1 策略：链直连 + 标签白名单（电路无关口径）── */
const comps = [
  { ref: 'U1', part: 'IC' }, { ref: 'J1', part: 'PORT' }, { ref: 'R1', part: 'R' },
  { ref: 'C1', part: 'C' }, { ref: 'LED1', part: 'LED' }, { ref: 'R2', part: 'R' },
];
const regions = [
  { name: '主控', refs: ['U1', 'C1'] },
  { name: '端口', refs: ['J1', 'R1'] },
  { name: '电源', refs: ['R2', 'LED1'] },
];
const nets = [
  { name: 'SIG', pins: ['J1.1', 'R1.1'] },            // 端口区内链 → 实线，零标签
  { name: 'X_IN', pins: ['J1.2', 'R1.2', 'U1.1'] },   // 跨区：端口区成链 + 链头标签；U1.1 孤立标签
  { name: 'VS', pins: ['U1.2', 'C1.1', 'R2.1'] },     // 跨区电源：主控 {U1.2,C1.1} 成链+链头；R2.1 孤立
  { name: 'GND', pins: ['R1.3', 'C1.2', 'LED1.1'] },  // 地：每脚一签
  { name: 'LED_A', pins: ['R2.2', 'LED1.2'] },        // 电源区内两脚 → 实线，零标签
];
const plan = routePlan({ components: comps, nets, regions });

test('区内信号网实线成组且零标签（51R 不再被两头拆开）', () => {
  const g = plan.wireGroups.find((x) => x.net === 'SIG');
  assert.ok(g, 'SIG 应成实线组');
  assert.deepEqual(g.pins, ['J1.1', 'R1.1']);
  assert.equal(g.head, 'J1.1', '链头偏好非无源件');
  assert.equal(plan.labels.filter((l) => l.net === 'SIG').length, 0);
});

test('跨区网每区恰一个标签（链头或孤立脚）', () => {
  const ls = plan.labels.filter((l) => l.net === 'X_IN');
  assert.deepEqual(ls.map((l) => l.pin).sort(), ['J1.2', 'U1.1']);
  assert.deepEqual(ls.map((l) => l.reason).sort(), ['cross-head', 'cross-solo']);
  const g = plan.wireGroups.find((x) => x.net === 'X_IN');
  assert.ok(g && g.pins.join(',') === 'J1.2,R1.2', '端口区两脚成链');
});

test('地网不进实线组且每引脚一签', () => {
  assert.ok(!plan.wireGroups.some((g) => g.net === 'GND'));
  assert.deepEqual(plan.labels.filter((l) => l.net === 'GND').map((l) => l.pin).sort(),
    ['C1.2', 'LED1.1', 'R1.3']);
});

test('区内两脚小器件网（LED 链）实线零标签', () => {
  const g = plan.wireGroups.find((x) => x.net === 'LED_A');
  assert.ok(g && g.pins.join(',') === 'LED1.2,R2.2');
  assert.equal(plan.labels.filter((l) => l.net === 'LED_A').length, 0);
});

test('L2 每引脚必有归属：实线组 ∪ 标签 = 全部引脚', () => {
  const wired = new Set(plan.wireGroups.flatMap((g) => g.pins));
  const labelled = new Set(plan.labels.map((l) => l.pin));
  const all = nets.flatMap((n) => n.pins);
  assert.equal(all.filter((p) => !wired.has(p) && !labelled.has(p)).length, 0);
});

/* ── W2 几何：主干+T 支线，全正交、障碍可拒 ── */
test('全共线退化为一条直线', () => {
  const p = planGroupPaths([{ x: 100, y: 100, key: 'A.1', ref: 'A' }, { x: 300, y: 100, key: 'B.1', ref: 'B' }], {});
  assert.equal(p.length, 1);
  assert.deepEqual(p[0], [{ x: 100, y: 100 }, { x: 300, y: 100 }]);
});

test('T 形：主干过枢纽脚，离轴脚垂直支线落主干（支线方向=引脚→主干）', () => {
  const pts = [{ x: 100, y: 100, key: 'A.1', ref: 'A' }, { x: 300, y: 100, key: 'B.1', ref: 'B' }, { x: 200, y: 200, key: 'C.1', ref: 'C' }];
  const p = planGroupPaths(pts, {});
  assert.equal(p.length, 2);
  const trunk = p[0], branch = p[1];
  assert.ok(trunk.every((q, i) => i === 0 || q.y === trunk[i - 1].y));
  assert.deepEqual(branch, [{ x: 200, y: 200 }, { x: 200, y: 100 }]);   // 支线终点落在主干上（T 接）
});

test('Z 绕行：同列被壳脚挡住时横移 ±60 再落主干，主干自动延伸', () => {
  const pts = [{ x: 555, y: 690, key: 'J1.1', ref: 'J1' }, { x: 555, y: 520, key: 'R3.2', ref: 'R3' }];
  const ctx = { pinCountOf: (r) => (r === 'J1' ? 5 : 2) };
  /* 直落被 J1 自己的壳脚挡住：555 列上任何跨越 y=610（壳脚所在行）的竖直段都被拒 */
  const blocked = (x0, y0, x1, y1) => x0 === 555 && x1 === 555 && Math.min(y0, y1) <= 610 && Math.max(y0, y1) >= 610;
  const p = planGroupPaths(pts, { ...ctx, segHitsPin: (x0, y0, x1, y1) => blocked(x0, y0, x1, y1) });
  assert.ok(p, 'Z 绕行应成功');
  const all = p.flat();
  assert.ok(all.some((q) => q.x === 615 || q.x === 495), '存在 ±60 绕行列');
  for (const path of p) for (let i = 1; i < path.length; i++) {
    assert.ok(path[i].x === path[i - 1].x || path[i].y === path[i - 1].y);
  }
});

test('任一段被障碍拒绝则该轴作废，两轴都不行返回 null（降级标签）', () => {
  const pts = [{ x: 100, y: 100, key: 'A.1', ref: 'A' }, { x: 300, y: 100, key: 'B.1', ref: 'B' }];
  assert.equal(planGroupPaths(pts, { segHitsPin: () => true }), null);
  assert.equal(planGroupPaths(pts, { segHitsBody: () => true }), null);
  assert.equal(planGroupPaths(pts, { segInOtherRegion: () => true }), null);
  assert.equal(planGroupPaths(pts, { segHitsPlaced: () => true }), null);
});

test('正交不变量：相邻点必同 x 或同 y', () => {
  const pts = [{ x: 50, y: 50, key: 'A.1', ref: 'A' }, { x: 250, y: 50, key: 'B.1', ref: 'B' }, { x: 150, y: 150, key: 'C.1', ref: 'C' }, { x: 150, y: 250, key: 'D.1', ref: 'D' }];
  const p = planGroupPaths(pts, {});
  assert.ok(p);
  for (const path of p) for (let i = 1; i < path.length; i++) {
    assert.ok(path[i].x === path[i - 1].x || path[i].y === path[i - 1].y);
  }
});

/* ── 防漂移：code/03-place.js 内联的 planGroupPaths 必须与 lib 版逐案一致 ── */
test('03-place.js 内联副本与 lib 版行为一致', () => {
  const src = fs.readFileSync(path.join(HERE, '../../workflow/code/03-place.js'), 'utf8');
  const m = src.match(/\/\* GEOM-PLAN-BEGIN.*?\*\/([\s\S]*?)\/\* GEOM-PLAN-END \*\//);
  assert.ok(m, '03-place.js 必须保留 GEOM-PLAN 标记段');
  const inline = new Function('return (' + m[1].replace(/^\s*const planGroupPaths = /, '').replace(/;\s*$/, '') + ')')();
  const cases = [
    [{ x: 100, y: 100, key: 'A.1', ref: 'A' }, { x: 300, y: 100, key: 'B.1', ref: 'B' }, { x: 200, y: 200, key: 'C.1', ref: 'C' }],
    [{ x: 100, y: 500, key: 'A.1', ref: 'A' }, { x: 100, y: 300, key: 'B.1', ref: 'B' }, { x: 200, y: 400, key: 'C.1', ref: 'C' }],
    [{ x: 50, y: 50, key: 'A.1', ref: 'A' }, { x: 250, y: 50, key: 'B.1', ref: 'B' }, { x: 150, y: 150, key: 'C.1', ref: 'C' }, { x: 150, y: 250, key: 'D.1', ref: 'D' }],
  ];
  for (const pts of cases) {
    assert.deepEqual(inline(pts, {}), planGroupPaths(pts, {}), '几何输出不一致: ' + JSON.stringify(pts));
    assert.deepEqual(inline(pts, { segHitsPin: () => true }), planGroupPaths(pts, { segHitsPin: () => true }));
  }
});
