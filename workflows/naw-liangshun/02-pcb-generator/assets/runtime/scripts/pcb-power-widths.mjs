/** R3独立验收：实际铜宽，必要焊盘短颈累计长度和恢复主干；不信任计划中的neck列表。 */
import { qualityRulesConfig, pcbRules } from './pcb-rules.mjs';
const key = (l, x, y) => `${l.net}/${l.layer}/${x.toFixed(4)}/${y.toFixed(4)}`;
const endpoints = l => [[l.x1, l.y1], [l.x2, l.y2]];
const pointDistance = (x, y, l) => {
  const dx = l.x2 - l.x1, dy = l.y2 - l.y1, den = dx * dx + dy * dy;
  const t = den ? Math.max(0, Math.min(1, ((x - l.x1) * dx + (y - l.y1) * dy) / den)) : 0;
  return Math.hypot(x - l.x1 - t * dx, y - l.y1 - t * dy);
};

export function powerWidths(data) {
  const rule = qualityRulesConfig.rules.find(r => r.id === 'R3').requirement;
  const widths = new Map(rule.classes.filter(c => Array.isArray(c.nets))
    .flatMap(c => c.nets.map(n => [n, c.minWidthMil])));
  const narrow = data.lines.filter(l => widths.has(l.net) && l.w < widths.get(l.net) - .005);
  const wide = data.lines.filter(l => widths.has(l.net) && l.w >= widths.get(l.net) - .005);
  const nodes = new Map();
  narrow.forEach((l, i) => {
    for (const [x, y] of endpoints(l)) {
      const k = key(l, x, y);
      if (!nodes.has(k)) nodes.set(k, []);
      nodes.get(k).push(i);
    }
  });
  const seen = new Set(), necks = [], violations = [];
  for (let start = 0; start < narrow.length; start++) {
    if (seen.has(start)) continue;
    const stack = [start], group = [];
    while (stack.length) {
      const at = stack.pop();
      if (seen.has(at)) continue;
      seen.add(at); group.push(narrow[at]);
      for (const [x, y] of endpoints(narrow[at])) for (const next of nodes.get(key(narrow[at], x, y))) stack.push(next);
    }
    const net = group[0].net, lengthMil = group.reduce((s, l) => s + Math.hypot(l.x2 - l.x1, l.y2 - l.y1), 0);
    const sourcePads = data.pads.filter(p => p.net === net && group.some(l => (p.through || p.layer === l.layer)
      && endpoints(l).some(([x, y]) => Math.hypot(x - p.x, y - p.y) <= .05)));
    const restores = [];
    for (const l of group) for (const [x, y] of endpoints(l)) {
      if (wide.some(w => w.net === net && w.layer === l.layer
        && pointDistance(x, y, w) < (w.w + l.w) / 2 - .01)) restores.push({ layer: l.layer, x, y });
      for (const v of data.vias.filter(v => v.net === net
        && Math.hypot(x - v.x, y - v.y) < (v.diameter ?? pcbRules.viaDiameter) / 2 + l.w / 2 - .01)) {
        if (wide.some(w => w.net === net && pointDistance(v.x, v.y, w)
          < (v.diameter ?? pcbRules.viaDiameter) / 2 + w.w / 2 - .01)) restores.push({ via: { x: v.x, y: v.y } });
      }
    }
    const entry = { net, sourcePads: sourcePads.map(p => p.k), lengthMil,
      widthMil: Math.min(...group.map(l => l.w)), mainWidthMil: widths.get(net), restores, lines: group };
    necks.push(entry);
    const reasons = [];
    if (!rule.neckDown.allowed || !sourcePads.length) reasons.push('窄线不是已授权的焊盘出口');
    if (lengthMil > rule.neckDown.maxLengthMil + .001) reasons.push('累计短颈长度超出1mm实现上限');
    if (entry.widthMil < rule.neckDown.minWidthMil - .005) reasons.push('短颈宽度低于下限');
    if (!restores.length) reasons.push('未连接到规定宽度主干');
    if (reasons.length) violations.push({ ...entry, reasons });
  }
  return { ok: !violations.length, checkedPowerLines: narrow.length + wide.length, narrowLines: narrow.length,
    necks, violations };
}
