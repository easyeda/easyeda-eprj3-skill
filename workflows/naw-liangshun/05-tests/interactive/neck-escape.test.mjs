/**
 * 已声明颈缩例外与焊盘出口候选（F407 实测缺口回归）。
 * - 颈缩只在约束显式声明的焊盘、层、最小宽度、距离、累计长度内生效，其余一律按目标线宽拒绝。
 * - 出口方向只由真实焊盘铜形与器件原点推导，不按位号判断。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRules, checkSegment, neckAllowance } from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';
import { padEscape, pathCandidates } from '../../02-pcb-generator/assets/runtime/interactive/candidates.mjs';

const cons = { signalWidthMil: 8, clearanceMil: 6, powerNets: [
  { name: 'PWR', widthMil: 20, neckExceptions: [{ pad: 'U_T.1', layer: 1, minWidthMil: 8, maxDistanceMil: 80, maxLengthMil: 80, reason: '测试' }] },
  { name: 'PWR2', widthMil: 20 },
] };
const rules = buildRules(cons);
/* 器件原点 (1000,1000)；焊盘 1 在原点右侧 300mil，长轴沿 x（外侧为 +x） */
const pad1 = { padNumber: '1', net: 'PWR', x: 1300, y: 1000, layerId: 1, hw: 35, hh: 6, w: 70, h: 12 };
const pad2 = { padNumber: '2', net: 'PWR2', x: 1300, y: 1020, layerId: 1, hw: 35, hh: 6, w: 70, h: 12 };
const sq = { padNumber: '3', net: 'PWR', x: 700, y: 1000, layerId: 1, hw: 10, hh: 10, w: 20, h: 20 };
const board = { copperLayers: 4, outline: { bbox: { x0: 0, y0: 0, x1: 3000, y1: 3000 } },
  components: [{ ref: 'U_T', componentId: 'u', x: 1000, y: 1000, rotationDeg: 0, pads: [pad1, pad2, sq] }], lines: [], vias: [] };
const seg = (o) => ({ net: 'PWR', layerId: 1, x1: 1300, y1: 1000, x2: 1360, y2: 1000, widthMil: 8, ...o });
const width = (r) => r.checks.find((c) => c.rule === 'TRACE_WIDTH');

test('声明范围内的颈缩通过并记录依据', () => {
  const w = width(checkSegment(board, seg(), rules));
  assert.equal(w.status, 'PASS');
  assert.equal(w.widthSource, 'neckException');
  assert.equal(w.neckException.pad, 'U_T.1');
});

test('颈缩：低于 minWidthMil、错层、超距、未声明网均拒绝', () => {
  assert.equal(width(checkSegment(board, seg({ widthMil: 6 }), rules)).status, 'FAIL');
  assert.equal(width(checkSegment(board, seg({ layerId: 2 }), rules)).status, 'FAIL');
  assert.equal(width(checkSegment(board, seg({ x2: 1400 }), rules)).status, 'FAIL', '终点距盘 100mil > 80');
  assert.equal(width(checkSegment(board, { ...seg(), net: 'PWR2', y1: 1020, y2: 1020 }, rules)).status, 'FAIL');
});

test('颈缩累计长度超过 maxLengthMil 后拒绝', () => {
  const b = { ...board, lines: [{ id: 'old', net: 'PWR', layerId: 1, x1: 1300, y1: 1000, x2: 1300, y2: 1060, widthMil: 8 }] };
  assert.equal(neckAllowance(b, seg({ x2: 1330 }), rules, 'PWR', 8, 20), null, '60+30>80');
  assert.ok(neckAllowance(b, seg({ x2: 1315 }), rules, 'PWR', 8, 20), '60+15<=80');
});

test('字段不全的颈缩条目不生效（不猜测）', () => {
  const r = buildRules({ powerNets: [{ name: 'PWR', widthMil: 20, neckExceptions: [{ pad: 'U_T.1', minWidthMil: 8 }] }] });
  assert.deepEqual(r.neckExceptions, {});
});

test('出口方向：长条盘沿长轴指向远离器件原点；方盘不生成出口', () => {
  const e = padEscape(board, { anchor: { kind: 'pad', ref: 'U_T', padNumber: '1' } });
  assert.ok(e && e.ux === 1 && e.uy === 0 && Math.abs(e.half - 35) < 1e-9);
  assert.equal(padEscape(board, { anchor: { kind: 'pad', ref: 'U_T', padNumber: '3' } }), null);
  assert.equal(padEscape(board, { x: 1, y: 1, anchor: {} }), null);
});

test('路径候选：出口候选仍过同一 checkSegment，非法形态不进入候选', () => {
  const r = pathCandidates(board, { net: 'PWR', from: { ref: 'U_T', padNumber: '1' }, to: { x: 1800, y: 1400 } }, rules, { layerId: 1, count: 10 });
  for (const c of r.candidates) {
    assert.equal(c.legal, true);
    for (const s of c.segments) assert.ok(s.widthMil >= 8);
  }
  /* 远离例外焊盘的主干段保持目标线宽 20mil */
  const esc = r.candidates.find((c) => c.id.startsWith('escape'));
  if (esc) assert.ok(esc.segments.some((s) => s.widthMil === 20));
});

test('physical opposite pad banks determine escape despite a pin-one origin and rotation', () => {
  const b={components:[{ref:'AMP73',x:400,y:200,pads:[
    {padNumber:'1',x:400,y:200,hw:28,hh:7},
    {padNumber:'2',x:400,y:240,hw:28,hh:7},
    {padNumber:'3',x:600,y:200,hw:28,hh:7},
    {padNumber:'4',x:600,y:240,hw:28,hh:7},
  ]}]};
  for(const [padNumber,sign] of [['2',-1],['4',1]]){
    const e=padEscape(b,{anchor:{kind:'pad',ref:'AMP73',padNumber}});
    assert.equal(e.ux,sign);assert.equal(e.uy,0);
  }
  const rotated=structuredClone(b);
  for(const p of rotated.components[0].pads){
    const x=p.x;p.x=-p.y;p.y=x;[p.hw,p.hh]=[p.hh,p.hw];
  }
  const e=padEscape(rotated,{anchor:{kind:'pad',ref:'AMP73',padNumber:'2'}});
  assert.equal(e.uy,-1);
  const single={components:[{ref:'AMP73',x:0,y:0,pads:[b.components[0].pads[0]]}]};
  assert.equal(padEscape(single,{anchor:{kind:'pad',ref:'AMP73',padNumber:'1'}}),null);
});
