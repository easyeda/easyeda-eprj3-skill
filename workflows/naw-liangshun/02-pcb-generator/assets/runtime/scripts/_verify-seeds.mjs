import { nativePcbGeometry } from './pcb-native-geometry.mjs';
import { pcbRoute } from './p2-pcbmaze.mjs';
const g = nativePcbGeometry('E:/lceda-pro/离线工程路径/projects/dk-pcb-run4/pcb/PCB1.epcb2');
const ground = new Set(['GND','AGND','DGND','PGND','VSS','VSSA','GROUND','EARTH']);
const byNet = new Map();
for (const p of g.pads) {
  if (!p.net || ground.has(String(p.net).toUpperCase())) continue;
  if (!byNet.has(p.net)) byNet.set(p.net, []);
  byNet.get(p.net).push(p.k);
}
const signalNets = [...byNet].map(([name, pins]) => ({ name, pins }));
const nets = [{ name: 'GND', pins: [] }, ...signalNets];
const outline = [-295.5,-221.625,2659.5,-221.625,2659.5,1994.625,-295.5,1994.625,-295.5,-221.625];
const xs = outline.filter((_, i) => i % 2 === 0), ys = outline.filter((_, i) => i % 2 === 1);
const bounds = { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) };
const outlineSegs = [];
for (let i = 0; i + 3 < outline.length; i += 2) outlineSegs.push({ x1: outline[i], y1: outline[i+1], x2: outline[i+2], y2: outline[i+3] });
const seeds = (process.argv[2] || '0').split(',').map(Number);
for (const seed of seeds) {
  const t0 = Date.now();
  const r = pcbRoute({ pads: g.pads, nets, outlineSegs, bounds, groundLayer: 15, octilinear: true, orderSeed: seed });
  const f = r.report.failed.map(x => x.net || x);
  console.log(`seed=${seed} failed=${f.length} [${f.join(',')}] lines=${r.lines.length} vias=${r.vias.length} ${((Date.now()-t0)/1000).toFixed(0)}s`);
  if (!f.length) { console.log('>>> ALL ROUTED with seed', seed); break; }
}
