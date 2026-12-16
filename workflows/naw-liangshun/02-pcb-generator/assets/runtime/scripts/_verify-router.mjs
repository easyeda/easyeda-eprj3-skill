import fs from 'node:fs';
import { nativePcbGeometry } from './pcb-native-geometry.mjs';
import { pcbRoute } from './p2-pcbmaze.mjs';

/* 用真实工程的焊盘（dk-pcb-run4 已放好件）直接跑布线器，
   验证「密集判定 + 稳定排序」改动是否真的让布线收敛。
   这是最强的离线证据：焊盘几何是真实的，只有布线器参与。 */
const file = process.argv[2];
const g = nativePcbGeometry(file);
const ground = new Set(['GND','AGND','DGND','PGND','VSS','VSSA','GROUND','EARTH']);
const byNet = new Map();
for (const p of g.pads) {
  if (!p.net || ground.has(String(p.net).toUpperCase())) continue;
  if (!byNet.has(p.net)) byNet.set(p.net, []);
  byNet.get(p.net).push(p.k);
}
const signalNets = [...byNet].map(([name, pins]) => ({ name, pins }));
const nets = [{ name: 'GND', pins: [] }, ...signalNets];
const outline = (process.env.OUTLINE || '').split(',').map(Number).filter(Number.isFinite);
let bounds, outlineSegs = [];
if (outline.length >= 8) {
  const xs = outline.filter((_, i) => i % 2 === 0), ys = outline.filter((_, i) => i % 2 === 1);
  bounds = { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) };
  for (let i = 0; i + 3 < outline.length; i += 2) outlineSegs.push({ x1: outline[i], y1: outline[i+1], x2: outline[i+2], y2: outline[i+3] });
} else {
  const xs = g.pads.map(p => p.x), ys = g.pads.map(p => p.y);
  bounds = { minX: Math.min(...xs)-400, maxX: Math.max(...xs)+400, minY: Math.min(...ys)-400, maxY: Math.max(...ys)+400 };
}
console.log('pads:', g.pads.length, 'signalNets:', signalNets.length, 'bounds:', JSON.stringify(bounds));
const t0 = Date.now();
const r = pcbRoute({ pads: g.pads, nets, outlineSegs, bounds, groundLayer: 15, octilinear: true });
console.log('elapsed:', ((Date.now()-t0)/1000).toFixed(1) + 's');
console.log('failed:', r.report.failed.length, JSON.stringify(r.report.failed.map(f => f.net || f)));
console.log('lines:', r.lines.length, 'vias:', r.vias.length);
console.log('ripRound:', r.report.ripRound);
console.log('monotone:', JSON.stringify((r.report.monotone||[]).map(m => m.failed)));
