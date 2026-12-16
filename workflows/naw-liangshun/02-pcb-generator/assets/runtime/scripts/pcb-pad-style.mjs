/** R4盘内折点局部修形；保留真实盘心、实体分支、线宽，禁止用角度统计下降抵消断网。 */
import { detailedCopperQuality } from './pcb-detail-quality.mjs';
import { pcbRouteQuality } from './pcb-route-quality.mjs';
import { pcbLocalCheck, padDist, distSegSeg, segmentPadDistance } from './p2-pcbmaze.mjs';
import { cleanCopper } from './pcb-copper-style.mjs';
import { pcbRules } from './pcb-rules.mjs';
const near = (a, b) => Math.hypot(a.x - b.x, a.y - b.y) < .01;
const points = l => [{ x: l.x1, y: l.y1 }, { x: l.x2, y: l.y2 }];
const legs = (a, b) => {
  const dx = b.x - a.x, dy = b.y - a.y, t = Math.min(Math.abs(dx), Math.abs(dy));
  return [[a, { x: a.x + Math.sign(dx) * t, y: a.y + Math.sign(dy) * t }, b],
    [a, { x: b.x - Math.sign(dx) * t, y: b.y - Math.sign(dy) * t }, b]]
    .map(ps => ps.filter((p, i) => !i || !near(p, ps[i - 1])));
};

/** 整理整个盘内节点簇，包括三路分支及变宽点；盘内铜本身是同网连接节点。 */
export function repairPadJunctions(data, accepts, progress = () => {}, routeFallback) {
  let lines = [...data.lines];
  const changes = [], skipped = [];
  const detail = detailedCopperQuality(data), before = detail.r4;
  const affected = new Set([...before.bendsInPad, ...before.offCenterTerminations, ...before.endpointsOutsidePadShape].map(n => `${n.pad}/${n.layer}`));
  for (const l of [...detail.r8.dangling.map(d => d.line), ...detail.r8.overlaps.flatMap(o => [o.a, o.b])]) {
    for (const p of data.pads.filter(p => p.net === l.net && (p.through || p.layer === l.layer))) {
      if (points(l).some(q => padDist(q.x, q.y, p) <= .01)) affected.add(`${p.k}/${l.layer}`);
    }
  }
  for (const key of affected) {
    const [k, layerText] = key.split('/'), layer = Number(layerText), pad = data.pads.find(p => p.k === k);
    const inside = q => padDist(q.x, q.y, pad) <= .01;
    const outsideNodes = before.endpointsOutsidePadShape.filter(n => n.pad === k && n.layer === layer);
    const outside = q => outsideNodes.some(n => near(q, n));
    const removed = lines.filter(l => l.net === pad.net && l.layer === layer
      && (segmentPadDistance(l, pad) <= l.w / 2 + .01 || points(l).some(outside)));
    const ports = removed.flatMap(line => points(line).filter(q => !inside(q) && !outside(q)).map(end => ({ line, end })));
    if (!ports.length) {
      // 有些盘靠角落的通孔铜直接连接，却另画一条向外的盘心短桩；改为盘心直出到实际孔铜。
      const vias = data.vias.filter(v => v.net === pad.net && padDist(v.x, v.y, pad) <= (v.diameter ?? pcbRules.viaDiameter) / 2);
      const rest = lines.filter(l => !removed.includes(l));
      let fixed = false;
      viaSearch: for (const v of vias) for (const [dx, dy] of [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]]) {
        const r = ((v.x - pad.x) * dx + (v.y - pad.y) * dy) / (dx * dx + dy * dy);
        if (r <= .25) continue;
        const end = { x: pad.x + dx * r, y: pad.y + dy * r };
        if (Math.hypot(end.x - v.x, end.y - v.y) >= (v.diameter ?? pcbRules.viaDiameter) / 2 - .1) continue;
        const part = { net: pad.net, layer, w: removed[0].w, x1: pad.x, y1: pad.y, x2: end.x, y2: end.y };
        if (!accepts([part], rest)) continue;
        const subset = ls => ({ pads: data.pads.filter(p => p.net === pad.net), lines: ls.filter(l => l.net === pad.net),
          vias: data.vias.filter(v => v.net === pad.net), outlineSegs: [] });
        const next = subset([...rest, part]), quality = pcbRouteQuality(next), detail = detailedCopperQuality(next);
        if (!quality.ok || !detail.r4.ok || detail.r8.dangling.length || pcbLocalCheck(next).unconnected.length) continue;
        lines = [...rest, part];
        changes.push({ pad: k, layer, reason: 'pad-center-to-existing-via-copper', via: v, before: removed, after: [part] });
        fixed = true; break viaSearch;
      }
      if (!fixed) skipped.push({ pad: k, layer, reason: '无外部线段且无法合法连接已有孔铜' });
      progress({ pad: k, changed: changes.length, skipped: skipped.length });
      continue;
    }
    // 1mil迷宫端点往往刚好位于盘边；沿无分支同宽链扩至盘外空间再修形。
    for (const port of ports) {
      for (let step = 0; step < 32 && Math.hypot(port.end.x - pad.x, port.end.y - pad.y) < Math.hypot(pad.hw, pad.hh) * 3; step++) {
        if (data.pads.some(p => p.net === pad.net && near(p, port.end))
          || data.vias.some(v => v.net === pad.net && near(v, port.end))) break;
        const incident = lines.filter(l => l.net === pad.net && l.layer === layer && points(l).some(p => near(p, port.end)));
        const next = incident.find(l => !removed.includes(l));
        if (incident.length !== 2 || !next || next.w !== port.line.w) break;
        removed.push(next);
        port.end = points(next).find(p => !near(p, port.end));
      }
    }
    const others = lines.filter(l => !removed.includes(l)), added = [];
    const connectedPorts = ports.filter(({ line, end }) => data.pads.some(p => p.k !== k && p.net === pad.net
      && (p.through || p.layer === layer) && padDist(end.x, end.y, p) <= line.w / 2)
      || data.vias.some(v => v.net === pad.net && Math.hypot(v.x - end.x, v.y - end.y) <= (v.diameter ?? 24) / 2 + line.w / 2)
      || others.some(l => l.net === pad.net && l.layer === layer
        && distSegSeg(end.x, end.y, end.x, end.y, l.x1, l.y1, l.x2, l.y2) < (line.w + l.w) / 2 - .01));
    if (!connectedPorts.length) { skipped.push({ pad: k, layer, reason: '缺可靠外部连接，保留原锚点' }); continue; }
    let rejected = false, replacement, failure;
    for (const { line: l, end } of connectedPorts) {
      const options = legs(pad, end), exits = [];
      for (const [dx, dy] of [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]]) {
        let r = 1;
        while (r < Math.hypot(pad.hw, pad.hh) + l.w + 20
          && padDist(pad.x + dx * r, pad.y + dy * r, pad) <= .01) r++;
        for (const extra of [0, 1, 2, 4, 8]) {
          const exit = { x: pad.x + dx * (r + extra), y: pad.y + dy * (r + extra) };
          exits.push(exit);
          for (const ps of legs(exit, end)) options.push([pad, ...ps]);
        }
      }
      const ownPads = data.pads.filter(p => p.net === pad.net && (p.through || p.layer === layer));
      const choices = options.filter(ps => !ps.slice(1, -1).some(q => ownPads.some(p => padDist(q.x, q.y, p) <= .01 && !near(p, q))))
        .sort((a, b) => pathLength(a) - pathLength(b));
      const { id, ...style } = l;
      let candidate = choices.map(ps => ps.slice(1).map((p, i) => ({ ...style,
        x1: ps[i].x, y1: ps[i].y, x2: p.x, y2: p.y })))
        .find(parts => accepts(parts, [...others, ...added]));
      if (!candidate && routeFallback) for (const exit of exits) {
        const lead = { ...style, x1: pad.x, y1: pad.y, x2: exit.x, y2: exit.y };
        if (!accepts([lead], [...others, ...added])) continue;
        const routed = routeFallback(lead, end, [...others, ...added]);
        if (routed?.length && accepts([lead, ...routed], [...others, ...added])) { candidate = [lead, ...routed]; break; }
      }
      if (!candidate) { rejected = true; failure = { stage: 'candidate-clearance', end, geometricOptions: choices.length }; break; }
      added.push(...candidate);
    }
    if (!rejected) {
      const subset = ls => ({ pads: data.pads.filter(p => p.net === pad.net),
        lines: ls.filter(l => l.net === pad.net), vias: data.vias.filter(v => v.net === pad.net), outlineSegs: [] });
      const prior = subset(lines), next = subset([...others, ...added]);
      next.lines = cleanCopper(next);
      replacement = [...others.filter(l => l.net !== pad.net), ...next.lines];
      const pq = pcbRouteQuality(prior), nq = pcbRouteQuality(next);
      const pd = detailedCopperQuality(prior), nd = detailedCopperQuality(next);
      rejected = nq.missingCenters.length > pq.missingCenters.length || nq.non45Lines.length > pq.non45Lines.length
        || nq.diffCorners.length > pq.diffCorners.length || nq.acuteCorners.length > pq.acuteCorners.length
        || nd.r4.bendsInPad.length >= pd.r4.bendsInPad.length && nd.r4.offCenterTerminations.length >= pd.r4.offCenterTerminations.length
          && nd.r4.endpointsOutsidePadShape.length >= pd.r4.endpointsOutsidePadShape.length
          && nd.r8.overlaps.length >= pd.r8.overlaps.length && nd.r8.dangling.length >= pd.r8.dangling.length
        || nd.r4.offCenterTerminations.length > pd.r4.offCenterTerminations.length
        || nd.r8.dangling.length > pd.r8.dangling.length || pcbLocalCheck(next).unconnected.length > 0;
      if (rejected) failure = { stage: 'validation', prior: { centers: pq.missingCenters.length, bends: pd.r4.bendsInPad.length,
        offCenter: pd.r4.offCenterTerminations.length, overlap: pd.r8.overlaps.length, dangling: pd.r8.dangling.length,
        diff: pq.diffCorners.length, acute: pq.acuteCorners.length }, next: { centers: nq.missingCenters.length,
        bends: nd.r4.bendsInPad.length, offCenter: nd.r4.offCenterTerminations.length, overlap: nd.r8.overlaps.length,
        dangling: nd.r8.dangling.length, diff: nq.diffCorners.length, acute: nq.acuteCorners.length } };
    }
    if (rejected) skipped.push({ pad: k, layer, reason: '净空、真实连接或质量约束未通过，原线保留', failure });
    else { lines = replacement; changes.push({ pad: k, layer, before: removed, after: added }); }
    progress({ pad: k, changed: changes.length, skipped: skipped.length });
  }
  return { lines, changes, skipped, quality: detailedCopperQuality({ ...data, lines }) };
}
const pathLength = ps => ps.slice(1).reduce((sum, p, i) => sum + Math.hypot(p.x - ps[i].x, p.y - ps[i].y), 0);

export function repairPadBends(data, accepts, progress = () => {}) {
  let lines = [...data.lines];
  const changes = [], skipped = [];
  const bad = detailedCopperQuality({ ...data, lines }).r4.bendsInPad;
  for (const node of bad) {
    const incident = lines.filter(l => l.net === node.net && l.layer === node.layer && points(l).some(p => near(p, node)));
    if (incident.length !== 2 || incident[0].w !== incident[1].w) { skipped.push(node); continue; }
    const l = incident[0], ownPads = data.pads.filter(p => p.net === l.net && (p.through || p.layer === l.layer));
    let a = points(incident[0]).find(p => !near(p, node)), b = points(incident[1]).find(p => !near(p, node));
    const walk = end => {
      while (ownPads.some(p => padDist(end.x, end.y, p) <= .01) && !ownPads.some(p => near(p, end))) {
        const connected = lines.filter(q => q.net === l.net && q.layer === l.layer && points(q).some(p => near(p, end)));
        const next = connected.find(q => !incident.includes(q));
        if (connected.length !== 2 || !next || next.w !== l.w) break;
        incident.push(next); end = points(next).find(p => !near(p, end));
      }
      return end;
    };
    a = walk(a); b = walk(b);
    const options = legs(a, b);
    // 两个普通折点都落在盘内时，先沿合法八方向直出盘，再在盘外转向远端。
    for (const [start, end] of [[a, b], [b, a]]) {
      const p = ownPads.find(p => near(p, start));
      if (!p) continue;
      for (const [dx, dy] of [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]]) {
        let radius = 1;
        while (radius < Math.hypot(p.hw, p.hh) + 10 && padDist(p.x + dx * radius, p.y + dy * radius, p) <= l.w / 2 + 1) radius++;
        const exit = { x: p.x + dx * radius, y: p.y + dy * radius };
        for (const ps of legs(exit, end)) options.push([start, ...ps]);
      }
    }
    const others = lines.filter(q => !incident.includes(q));
    const prior = { pads: data.pads.filter(p => p.net === l.net), lines: lines.filter(q => q.net === l.net),
      vias: data.vias.filter(v => v.net === l.net) };
    const before = pcbRouteQuality(prior);
    const beforeNet = detailedCopperQuality(prior).r4;
    let chosen = null;
    for (const ps of options) {
      if (ps.slice(1, -1).some(q => ownPads.some(p => padDist(q.x, q.y, p) <= .01))) continue;
      const parts = ps.slice(1).map((p, i) => ({ ...l, x1: ps[i].x, y1: ps[i].y, x2: p.x, y2: p.y }));
      if (!accepts(parts, others)) continue;
      const local = { pads: data.pads.filter(p => p.net === l.net), lines: [...others.filter(q => q.net === l.net), ...parts],
        vias: data.vias.filter(v => v.net === l.net), outlineSegs: [] };
      const quality = pcbRouteQuality(local), detail = detailedCopperQuality(local).r4;
      if (quality.missingCenters.length > before.missingCenters.length || quality.acuteCorners.length > before.acuteCorners.length
        || quality.diffCorners.length > before.diffCorners.length || quality.non45Lines.length > before.non45Lines.length
        || detail.bendsInPad.length >= beforeNet.bendsInPad.length
        || detail.offCenterTerminations.length > beforeNet.offCenterTerminations.length) continue;
      if (pcbLocalCheck(local).unconnected.length) continue;
      chosen = parts; break;
    }
    if (chosen) { lines = [...others, ...chosen]; changes.push({ node, before: incident, after: chosen }); }
    else skipped.push(node);
    progress({ changed: changes.length, skipped: skipped.length, net: node.net });
  }
  return { lines, changes, skipped, quality: detailedCopperQuality({ ...data, lines }) };
}
