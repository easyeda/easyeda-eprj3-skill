/** 逐网清点：段数变化只作诊断，连通由实际铜箔路径判断。GND平面另由原生验收。 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { netPath } from './pcb-path-length.mjs';
import { qualityRulesConfig } from './pcb-rules.mjs';

export function compareNetCopper(before, after) {
  const identity = d => new Map(d.pads.map(p => [p.k, p.net || '']));
  const a = identity(before), b = identity(after);
  const identityDifferences = [...new Set([...a.keys(), ...b.keys()])]
    .filter(k => !a.has(k) || !b.has(k) || a.get(k) !== b.get(k))
    .map(k => ({ pad: k, before: a.get(k) ?? null, after: b.get(k) ?? null }));
  const stats = (d, net) => {
    const lines = d.lines.filter(l => l.net === net);
    return { segments: lines.length, totalCopperMil: lines.reduce((s, l) => s + Math.hypot(l.x2 - l.x1, l.y2 - l.y1), 0),
      vias: d.vias.filter(v => v.net === net).length, layers: [...new Set(lines.map(l => l.layer))].sort((a, b) => a - b) };
  };
  const names = [...new Set(before.pads.map(p => p.net).filter(Boolean))].sort();
  const nets = names.map(net => {
    const pins = after.pads.filter(p => p.net === net);
    const paths = net === 'GND' ? [] : pins.slice(1).map(p => {
      const r = netPath(after, net, pins[0].k, p.k);
      return { source: pins[0].k, target: p.k, ok: r.ok, lengthMil: r.lengthMil ?? null, error: r.error ?? null };
    });
    const status = net === 'GND' ? 'requires-native-plane' : pins.length < 2 ? 'single-pad'
      : paths.every(p => p.ok) ? 'connected' : 'unconnected';
    const old = stats(before, net), current = stats(after, net);
    return { net, pins: pins.map(p => p.k).sort(), before: old, after: current,
      segmentDelta: current.segments - old.segments, copperDeltaMil: current.totalCopperMil - old.totalCopperMil,
      status, paths };
  });
  return { inventoryComplete: identityDifferences.length === 0, identityDifferences, nets,
    unconnected: nets.filter(n => n.status === 'unconnected').map(n => n.net),
    nativePlaneRequired: nets.filter(n => n.status === 'requires-native-plane').map(n => n.net),
    protectedNets: [...new Set(qualityRulesConfig.rules.find(r => r.id === 'R3').requirement.classes
      .filter(c => Array.isArray(c.nets)).flatMap(c => c.nets))].filter(n => names.includes(n)),
    scope: 'S1清点允许登记待修断网；S4及终验要求断网清零。GND平面连通依赖真实EDA验收。' };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [beforeFile, afterFile, output] = process.argv.slice(2);
  if (!beforeFile || !afterFile || !output) throw new Error('用法：node scripts/pcb-net-diff.mjs <基线JSON> <待修JSON或verify.json> <输出JSON>');
  const read = file => { const r = JSON.parse(fs.readFileSync(file)); return r.pcb?.geometry ?? r.value?.pcb?.geometry ?? r; };
  const report = compareNetCopper(read(beforeFile), read(afterFile));
  report.inputs = [beforeFile, afterFile].map(file => ({ file: path.resolve(file), sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') }));
  fs.writeFileSync(output, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ output, inventoryComplete: report.inventoryComplete, nets: report.nets.length,
    unconnected: report.unconnected, protectedNets: report.protectedNets.length }));
  process.exitCode = report.inventoryComplete ? 0 : 1;
}
