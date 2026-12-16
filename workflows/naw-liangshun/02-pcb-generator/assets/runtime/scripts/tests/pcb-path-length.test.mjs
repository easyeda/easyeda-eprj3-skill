import test from 'node:test';
import assert from 'node:assert/strict';
import { netPath } from '../pcb-path-length.mjs';

test('芯片间路径排除并联电阻支路，过孔换层仍连通', () => {
  const l = (layer, x1, y1, x2, y2) => ({ net: 'S', layer, x1, y1, x2, y2, w: 5 });
  const d = { pads: [{ k: 'U1:1', net: 'S', x: 0, y: 0, layer: 1, multi: true },
    { k: 'U2:1', net: 'S', x: 100, y: 0, layer: 2, multi: true }],
    vias: [{ net: 'S', x: 50, y: 0 }], lines: [l(1, 0, 0, 50, 0), l(2, 50, 0, 100, 0), l(2, 75, 0, 75, 80)] };
  d.pads = d.pads.map(p => ({ ...p, hw: 2, hh: 2, ang: 0, shape: 'RECT' }));
  assert.equal(netPath(d, 'S', 'U1:1', 'U2:1').lengthMil, 100);
  assert.equal(netPath(d, 'S', 'U1:1', 'missing').ok, false);
});

test('过孔仅搭接焊盘角部时，必须通过实际焊盘金属连接到盘心', () => {
  const d = { vias: [{ net: 'S', x: 16, y: 16 }],
    pads: [{ k: 'U1:1', net: 'S', x: 0, y: 0, layer: 1, multi: true, hw: 10, hh: 10, ang: 0, shape: 'RECT' },
      { k: 'U2:1', net: 'S', x: 40, y: 16, layer: 2, multi: true, hw: 2, hh: 2, ang: 0, shape: 'RECT' }],
    lines: [{ net: 'S', layer: 2, x1: 16, y1: 16, x2: 40, y2: 16, w: 5 }] };
  assert.equal(netPath(d, 'S', 'U1:1', 'U2:1').lengthMil, Math.hypot(16, 16) + 24);
});

test('物理铜宽搭接的偏移T接不能误判断开，也不能把支路全网长度加上', () => {
  const l = (x1, y1, x2, y2) => ({ net: 'S', layer: 1, x1, y1, x2, y2, w: 5 });
  const d = { vias: [], pads: [{ k: 'U1:1', net: 'S', x: 0, y: 0, layer: 1, multi: true },
    { k: 'U2:1', net: 'S', x: 80, y: 50, layer: 1, multi: true }],
    lines: [l(0, 0, 100, 0), l(80, 1, 80, 50)] };
  d.pads = d.pads.map(p => ({ ...p, hw: 2, hh: 2, ang: 0, shape: 'RECT' }));
  assert.equal(netPath(d, 'S', 'U1:1', 'U2:1').lengthMil, 130);
});

test('缺失原生焊盘角度必须报告不可测，不能让NaN跳过连接条件', () => {
  const p = { net: 'S', layer: 1, hw: 2, hh: 2, shape: 'RECT', y: 0, multi: true };
  const d = { vias: [], pads: [{ ...p, k: 'U1:1', x: 0 }, { ...p, k: 'U2:1', x: 100 }],
    lines: [{ net: 'S', layer: 1, x1: 0, y1: 0, x2: 100, y2: 0, w: 5 }] };
  assert.equal(netPath(d, 'S', 'U1:1', 'U2:1').ok, false);
  assert.match(netPath(d, 'S', 'U1:1', 'U2:1').error, /旋转角缺失/);
});
