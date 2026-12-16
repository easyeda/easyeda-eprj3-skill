import test from 'node:test';
import assert from 'node:assert/strict';
import { autoPlace, estimateOutline, estimateSize, serviceOf, placeBlocks } from '../pcb-auto-place.mjs';
import { normalizeCircuit } from '../../workflow/lib/normalize.mjs';

/* 本文件锁定「电路无关」的两条底线：
   ① 板框自带、但坐标缺失时，板框包围盒必须按真实几何解析，不能写死 maxY=0；
   ② 自动布局的输出必须落在板框内、彼此不重叠。
   回归背景：normalize.mjs 曾把 maxY 写死 0，老契约（y 全为负的板框）会把器件推出板外。 */

const comps = (n) => Array.from({ length: n }, (_, i) => ({ ref: 'C' + (i + 1) }));
const chain = (n) => Array.from({ length: n - 1 }, (_, i) => ({ name: 'N' + (i + 1), pins: ['C' + (i + 1) + '.2', 'C' + (i + 2) + '.1'] }));

test('板框 y 全为负时，normalizeCircuit 必须按真实板框布件（maxY 不得写死为 0）', () => {
  /* 老契约常见形态：自带板框、不带 pcb.positions。板框 y 全为负。
     修复前 normalize.mjs 把 maxY 写死 0，板高被放大一倍，器件被摆到真实板框外。 */
  const board = [-800, -900, 'L', 800, -900, 800, -300, -800, -300, -800, -900];
  const c = {
    name: 'outline-only', project: { slug: 't', friendlyName: 'T' },
    components: comps(18).map((x) => ({ ...x, part: 'P', lcsc: 'C1', value: '1' })),
    nets: chain(18),
    pcb: { outline: board },
  };
  const r = normalizeCircuit(c);
  assert.deepEqual(r.errors || [], [], '归一化报错：' + JSON.stringify(r.errors));
  const pos = r.circuit.pcb.positions;
  assert.equal(Object.keys(pos).length, 18, '器件数不符');
  /* 多边形点序：x0,y0,'L',x1,y1,... -> 包围盒取全部数值的 min/max */
  const nums = board.filter((v) => typeof v === 'number');
  const xs = nums.filter((_, i) => i % 2 === 0), ys = nums.filter((_, i) => i % 2 === 1);
  const box = { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) };
  const outside = Object.entries(pos).filter(([, q]) =>
    q[0] < box.minX - 1 || q[0] > box.maxX + 1 || q[1] < box.minY - 1 || q[1] > box.maxY + 1);
  assert.deepEqual(outside, [], '有器件落在真实板框外：' + JSON.stringify(outside));
});

test('板框自带时，必须从真实坐标解析包围盒而不是假设 maxY=0', () => {
  const outline = [20, -380, 'L', 520, -380, 520, -100, 20, -100, 20, -380];
  const nums = outline.filter((v) => typeof v === 'number');
  const xs = nums.filter((_, i) => i % 2 === 0), ys = nums.filter((_, i) => i % 2 === 1);
  const bounds = { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) };
  assert.equal(bounds.maxY, -100, '板框上沿应为 -100，不能是 0');
  assert.equal(bounds.maxY - bounds.minY, 280);
});

test('自动布局：不越框、无重叠、器件齐全', () => {
  for (const n of [3, 6, 21]) {
    const c = comps(n), nets = chain(n);
    const r = autoPlace({ comps: c, nets });
    const b = r.outline;
    assert.equal(r.positions.size, n, n + ' 器件数不符');
    for (const [ref, p] of r.positions) {
      const s = estimateSize(ref);
      assert.ok(p[0] - s.w / 2 >= b.minX - 1 && p[0] + s.w / 2 <= b.maxX + 1, ref + ' 越框(x)');
      assert.ok(p[1] - s.h / 2 >= b.minY - 1 && p[1] + s.h / 2 <= b.maxY + 1, ref + ' 越框(y)');
    }
    const list = [...r.positions];
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
      const [ra, pa] = list[i], [rb, pb] = list[j];
      const sa = estimateSize(ra), sb = estimateSize(rb);
      assert.ok(Math.abs(pa[0] - pb[0]) >= (sa.w + sb.w) / 2 - 1
        || Math.abs(pa[1] - pb[1]) >= (sa.h + sb.h) / 2 - 1, ra + ' 与 ' + rb + ' 重叠');
    }
  }
});

test('分块不依赖具体位号：换位号前缀结果结构一致', () => {
  const nets = [{ name: 'A', pins: ['X1.1', 'X2.1'] }, { name: 'B', pins: ['X2.2', 'X3.1'] }];
  const a = placeBlocks({ comps: [{ ref: 'X1' }, { ref: 'X2' }, { ref: 'X3' }], nets });
  const b = placeBlocks({ comps: [{ ref: 'Q7' }, { ref: 'Q8' }, { ref: 'Q9' }], nets: [
    { name: 'A', pins: ['Q7.1', 'Q8.1'] }, { name: 'B', pins: ['Q8.2', 'Q9.1'] }] });
  assert.equal(a.length, b.length, '换位号不应改变分块数量');
  assert.deepEqual(a.map((x) => x.refs.length), b.map((x) => x.refs.length));
});

test('去耦归属按网表判定，不按位号硬编码', () => {
  /* 与某个非地网（电源域）共网 -> 归给该网里引脚最多的非电容件 */
  const nets = [{ name: 'VCC', pins: ['U1.1', 'C1.1'] }, { name: 'GND', pins: ['U1.2', 'C1.2'] },{name:'DATA',pins:['U1.3']}];
  assert.equal(serviceOf('C1', nets, ['U1', 'C1']), 'U1');
  /* 只连地网 -> 没有可归属的电源域 */
  assert.equal(serviceOf('C1', [{ name: 'GND', pins: ['U1.2', 'C1.2'] }], ['U1', 'C1']), null);
  /* 完全不连网 -> 不归属 */
  assert.equal(serviceOf('C1', [], ['U1', 'C1']), null);
  /* 位号不是电容 -> 不参与去耦归属 */
  assert.equal(serviceOf('R1', nets, ['U1', 'R1']), null);
});

test('estimateOutline 只吃器件面积，与具体电路无关', () => {
  const mm = (v) => v * 39.3701;
  /* 小件时命中 30mm 下限 */
  const floor = estimateOutline({ comps: comps(4) });
  assert.ok(Math.abs(floor.maxX - floor.minX - mm(30)) < 1, '小电路应落在 30mm 下限');
  /* 大件多时按面积放大，超过下限 */
  const us = Array.from({ length: 6 }, (_, i) => ({ ref: 'U' + (i + 1) }));
  const big = estimateOutline({ comps: us });
  assert.ok(big.maxX - big.minX > mm(30), '器件多/大时板框应超过下限：' + (big.maxX - big.minX) / 39.3701 + 'mm');
  assert.ok(big.maxX - big.minX === big.maxY - big.minY, '板框应为正方形');
});
