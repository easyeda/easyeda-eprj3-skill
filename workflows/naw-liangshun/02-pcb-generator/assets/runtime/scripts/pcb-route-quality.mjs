/** DRC 之外的中心连接及走线几何验收；坐标单位 mil。 */
import { pcbRules, qualityRulesConfig } from './pcb-rules.mjs';
import { padDist } from './p2-pcbmaze.mjs';
import { cleanCopper } from './pcb-copper-style.mjs';
// 规则 R4 的盘心容差是 ≤0.05mil；EDA 自动布线按 0.1mil 网格输出，需按规则容差判定。
const EPS = 0.05;
const near = (x1, y1, x2, y2) => Math.hypot(x1 - x2, y1 - y2) <= EPS;
const insidePadCopper = (p, x, y) => near(p.x, p.y, x, y)
  || p.shape==='POLYGON' && padDist(x,y,p)<-EPS
  || ['RECT', 'ELLIPSE', 'OVAL'].includes(p.shape)
    && Math.hypot(p.x - x, p.y - y) < Math.min(p.hw || 0, p.hh || 0) - EPS;
const axis45 = l => {
  const dx = Math.abs(l.x2 - l.x1), dy = Math.abs(l.y2 - l.y1);
  return dx <= EPS || dy <= EPS || Math.abs(dx - dy) <= EPS;
};

export function pcbRouteQuality(data,{minWidths={}}={}) {
  const { pads, lines, vias } = data;
  const diffNets = new Set([...(qualityRulesConfig.rules.find(r => r.id === 'R1').scope.nets || []), ...(data.differentialNets || [])]);
  const missingCenters = pads.filter(p => p.net && p.multi && !lines.some(l => l.net === p.net
    && (p.through || p.layer === l.layer)
    && (near(p.x, p.y, l.x1, l.y1) || near(p.x, p.y, l.x2, l.y2))));
  const non45Lines = lines.filter(l => !axis45(l));
  const badWidths = lines.filter(l => !Number.isFinite(l.w)
    || l.w < (minWidths[l.net] ?? pcbRules.trackMin) - 1e-6 || l.w > pcbRules.trackMax + 1e-6);
  const badVias = vias.filter(v => {
    const d = v.diameter ?? pcbRules.viaDiameter, h = v.holeDiameter ?? pcbRules.viaHole;
    return !Number.isFinite(d) || !Number.isFinite(h)
      || d < pcbRules.viaDiameterMin - 1e-6 || d > pcbRules.viaDiameterMax + 1e-6
      || h < pcbRules.viaHoleMin - 1e-6 || h > pcbRules.viaHoleMax + 1e-6 || h >= d;
  });
  const nodes = new Map();
  // 支线落在长线中点时，原始分段没有显式三岔节点；按实际同网中心线交点拆分后验角。
  // 盘心门禁仍检查上面的原始端点，不能用此处插入的分析节点伪造盘心端点。
  const angleLines = cleanCopper({ pads, lines, vias });
  for (const l of angleLines) for (const [x, y, ox, oy] of [[l.x1, l.y1, l.x2, l.y2], [l.x2, l.y2, l.x1, l.y1]]) {
    const key = `${l.net}/${l.layer}/${x.toFixed(4)}/${y.toFixed(4)}`;
    if (!nodes.has(key)) nodes.set(key, { net: l.net, layer: l.layer, x, y, rays: [] });
    nodes.get(key).rays.push([ox - x, oy - y]);
  }
  // Two unsplit same-net lines can cross in their interiors. Native EDA splits
  // these on write, so inspect the same junction before writing as after reading.
  const groups=new Map();
  for(const l of angleLines){const k=JSON.stringify([l.net,l.layer]);if(!groups.has(k))groups.set(k,[]);groups.get(k).push(l);}
  for(const lines of groups.values()) {
    const sorted=[...lines].sort((a,b)=>Math.min(a.x1,a.x2)-Math.min(b.x1,b.x2));
    for(let i=0;i<sorted.length;i++)for(let j=i+1;j<sorted.length;j++) {
      const a=sorted[i],b=sorted[j];
      if(Math.min(b.x1,b.x2)>Math.max(a.x1,a.x2)+EPS)break;
      if(Math.max(a.y1,a.y2)+EPS<Math.min(b.y1,b.y2)||Math.max(b.y1,b.y2)+EPS<Math.min(a.y1,a.y2))continue;
      const ax=a.x2-a.x1,ay=a.y2-a.y1,bx=b.x2-b.x1,by=b.y2-b.y1,den=ax*by-ay*bx;
      if(Math.abs(den)<1e-10)continue;
      const t=((b.x1-a.x1)*by-(b.y1-a.y1)*bx)/den,u=((b.x1-a.x1)*ay-(b.y1-a.y1)*ax)/den;
      if(t<0||t>1||u<0||u>1)continue;
      const x=a.x1+t*ax,y=a.y1+t*ay,key=`${a.net}/${a.layer}/${x.toFixed(4)}/${y.toFixed(4)}`;
      if(!nodes.has(key))nodes.set(key,{net:a.net,layer:a.layer,x,y,rays:[]});
      for(const l of [a,b])for(const n of [1,2])nodes.get(key).rays.push([l['x'+n]-x,l['y'+n]-y]);
    }
  }
  const acuteCorners = [], diffCorners = [], rightAngleBends = [], protectedRightAngleJunctions = [];
  for (const n of nodes.values()) {
    // 按真实方向去重，检查所有连续射线；第三条短桩不能把违规变成未检查的degree=3节点。
    const rays = [...new Map(n.rays.filter(a => Math.hypot(...a) > EPS)
      .map(a => [Math.atan2(a[1], a[0]).toFixed(6), a])).values()];
    const covered = pads.some(p => p.net === n.net && (p.through || p.layer === n.layer)
      && padDist(n.x, n.y, p) <= EPS) || vias.some(v => v.net === n.net
        && Math.hypot(v.x - n.x, v.y - n.y) <= (v.diameter ?? pcbRules.viaDiameter) / 2);
    for (let i = 0; i < rays.length; i++) for (let j = i + 1; j < rays.length; j++) {
      const a = rays[i], b = rays[j], size = Math.hypot(...a) * Math.hypot(...b);
      const angle = Math.acos(Math.max(-1, Math.min(1, (a[0] * b[0] + a[1] * b[1]) / size))) * 180 / Math.PI;
      const entry = { net: n.net, layer: n.layer, x: n.x, y: n.y, angle };
      if (Math.abs(angle - 90) <= .05) {
        if (!covered && rays.length === 2) rightAngleBends.push(entry);
        else protectedRightAngleJunctions.push({ ...entry, reason: covered ? 'pad-or-via-anchor' : 'branch-junction' });
      }
      if (diffNets.has(n.net) && angle < 178 && Math.abs(angle - 135) > 2) diffCorners.push(entry);
      if (!covered && angle > .05 && angle < 90 - .05) acuteCorners.push(entry);
    }
  }
  return { ok: !missingCenters.length && !non45Lines.length && !acuteCorners.length
      && !diffCorners.length && !badWidths.length && !badVias.length,
    missingCenters: missingCenters.map(p => ({ k: p.k, net: p.net, x: p.x, y: p.y })),
    non45Lines, acuteCorners, diffCorners, rightAngleBends, protectedRightAngleJunctions,
    diffNets: [...diffNets], badWidths, badVias,
    scope: '焊盘中心端点、45/90方向、去重全部连续射线的裸露锐角/R1差分135度拐角、线宽和过孔尺寸；R3/R4附加项/R5/R7/R8另行验收' };
}

/** 保持现有路径端点，在局部净空通过后改成正交线，并补到焊盘中心。 */
export function finishPadConnections({ pads, lines, vias, accepts,netWidths={} }) {
  let current = [...lines];
  const rejected = [], changes = [];
  // 原生保存会删0.1mil左右的微段；先去掉这类中心补丁，再把真正的出线移到盘心。
  current = current.filter(l => {
    if (Math.hypot(l.x2 - l.x1, l.y2 - l.y1) >= .25) return true;
    if (!pads.some(p => p.net === l.net && (p.through || p.layer === l.layer)
      && insidePadCopper(p, l.x1, l.y1) && insidePadCopper(p, l.x2, l.y2))) return true;
    changes.push({ type: 'remove-center-microsegment', line: l }); return false;
  });
  const segments = (points, l) => points.slice(1).map((p, i) => ({ net: l.net, layer: l.layer,
    x1: points[i].x, y1: points[i].y, x2: p.x, y2: p.y, w: l.w }))
    .filter(s => Math.hypot(s.x2 - s.x1, s.y2 - s.y1) > 1e-7);
  const doglegs = (a, b, l) => {
    const dx = b.x - a.x, dy = b.y - a.y, d = Math.min(Math.abs(dx), Math.abs(dy));
    return [
      segments([a, { x: a.x + Math.sign(dx) * d, y: a.y + Math.sign(dy) * d }, b], l),
      segments([a, { x: b.x - Math.sign(dx) * d, y: b.y - Math.sign(dy) * d }, b], l),
      segments([a, { x: a.x, y: b.y }, b], l),
      segments([a, { x: b.x, y: a.y }, b], l),
    ].sort((p, q) => Math.hypot(q[0]?.x2 - q[0]?.x1, q[0]?.y2 - q[0]?.y1)
      - Math.hypot(p[0]?.x2 - p[0]?.x1, p[0]?.y2 - p[0]?.y1));
  };
  // 量化中心差不能用极短的附加线补：EDA 会删掉这类线。移动已有出线端点。
  for (const p of pads.filter(p => p.net && p.multi && !current.some(l => l.net === p.net
    && (p.through || p.layer === l.layer)
    && (near(p.x, p.y, l.x1, l.y1) || near(p.x, p.y, l.x2, l.y2))))) {
    for (let i = 0; i < current.length; i++) {
      const l = current[i];
      if (l.net !== p.net || (!p.through && l.layer !== p.layer)) continue;
      const moved = { ...l };
      let changed = false;
      for (const suffix of ['1', '2']) {
        const d = Math.hypot(l[`x${suffix}`] - p.x, l[`y${suffix}`] - p.y);
        if (d > EPS && d < 1 && insidePadCopper(p, l[`x${suffix}`], l[`y${suffix}`])) {
          moved[`x${suffix}`] = p.x; moved[`y${suffix}`] = p.y; changed = true;
        }
      }
      if (changed) { current[i] = moved; changes.push({ type: 'center-snap', key: p.k }); }
    }
  }
  for (let i = 0; i < current.length; i++) {
    const l = current[i];
    if (axis45(l)) continue;
    const others = [...current.slice(0, i), ...current.slice(i + 1)];
    let a = { x: l.x1, y: l.y1 }, b = { x: l.x2, y: l.y2 };
    const centered = q => pads.some(p => p.net === l.net && (p.through || p.layer === l.layer) && near(p.x, p.y, q.x, q.y));
    if (centered(b) && !centered(a)) [a, b] = [b, a];
    const candidate = doglegs(a, b, l)
      .find(parts => accepts(parts, others));
    if (!candidate) { rejected.push({ type: 'direction', line: l }); continue; }
    current.splice(i, 1, ...candidate); i += candidate.length - 1;
    changes.push({ type: 'direction', net: l.net });
  }
  const missing = pcbRouteQuality({ pads, lines: current, vias }).missingCenters;
  for (const m of missing) {
    const p = pads.find(p => p.k === m.k);
    const candidates = current.filter(l => l.net === p.net && (p.through || p.layer === l.layer))
      .map(l => {
        const dx = l.x2 - l.x1, dy = l.y2 - l.y1, den = dx * dx + dy * dy;
        const t = den ? Math.max(0, Math.min(1, ((p.x - l.x1) * dx + (p.y - l.y1) * dy) / den)) : 0;
        const q = { x: l.x1 + t * dx, y: l.y1 + t * dy };
        return { l, q, distance: Math.hypot(q.x - p.x, q.y - p.y) };
      }).filter(c => c.distance <= Math.hypot(p.hw, p.hh) + c.l.w / 2)
      .sort((a, b) => a.distance - b.distance);
    for (const v of vias) if (v.net === p.net && Math.hypot(v.x - p.x, v.y - p.y)
      <= Math.hypot(p.hw, p.hh) + (v.diameter ?? pcbRules.viaDiameter) / 2) {
      candidates.push({ l: { net: p.net, layer: p.layer, w: netWidths[p.net]??pcbRules.trackMin }, q: v,
        distance: Math.hypot(v.x - p.x, v.y - p.y) });
    }
    let added = false;
    for (const { l, q } of candidates) {
      if (Math.hypot(p.x - q.x, p.y - q.y) <= 1e-7) {
        const index = current.indexOf(l);
        if (index < 0) continue;
        current.splice(index, 1, ...segments([{ x: l.x1, y: l.y1 }, p, { x: l.x2, y: l.y2 }], l));
        added = true; break;
      }
      const part = doglegs(p, q, l).find(parts => accepts(parts, current));
      if (!part) continue;
      current.push(...part); added = true; break;
    }
    if (added) changes.push({ type: 'center', key: p.k, net: p.net });
    else rejected.push({ type: 'center', key: p.k, net: p.net });
  }
  return { lines: current, changes, rejected, quality: pcbRouteQuality({ pads, lines: current, vias }) };
}
