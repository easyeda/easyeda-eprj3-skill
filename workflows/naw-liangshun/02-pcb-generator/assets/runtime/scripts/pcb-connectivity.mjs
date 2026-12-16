/**
 * 基于原生 .epcb2 几何的信号网络连通性与盘心审查（纯函数，不依赖 EDA 会话）。
 *
 * 输入为 nativePcbGeometry() 的结果。GND 类网络走铺铜，不在这里判定。
 * 接触判定与 EDA 一致按端点重合计，不按铜皮重叠：线端点落在另一条同层同网线的
 * 中心线上（TOL 以内）、落在同层焊盘铜内，或线段穿过过孔圆内，视为相连。
 * 原生保存会合并穿过过孔的共线段，过孔不必位于线段端点。
 * 铜皮重叠但端点不重合的两条线，EDA 报 Connection Error（STM32 板实测 1mil 缺口即断）。
 */

const TOL = 0.15;
import {polygonSignedDistance} from './pcb-polygon.mjs';
import {nativeFootprintBoundaries} from './pcb-footprint-boundary.mjs';
import {footprintPadCopperIslands,footprintCopperMaterialClear,padCopperPolygon} from './pcb-footprint-regions.mjs';

const segPt = (px, py, l) => {
  const dx = l.x2 - l.x1, dy = l.y2 - l.y1, L = dx * dx + dy * dy;
  const t = L ? Math.max(0, Math.min(1, ((px - l.x1) * dx + (py - l.y1) * dy) / L)) : 0;
  return Math.hypot(px - (l.x1 + t * dx), py - (l.y1 + t * dy));
};

const padDist = (x, y, p) => {
  if(p.shape==='POLYGON')return polygonSignedDistance(x,y,p.polygonPoints);
  const t = -(p.ang || 0) * Math.PI / 180, dx = x - (p.rx ?? p.x), dy = y - (p.ry ?? p.y);
  const lx = Math.abs(dx * Math.cos(t) - dy * Math.sin(t)) - p.hw;
  const ly = Math.abs(dx * Math.sin(t) + dy * Math.cos(t)) - p.hh;
  return Math.hypot(Math.max(lx, 0), Math.max(ly, 0));
};

const defaultGround = (net) => /^(?:A|D|P)?GND[AD]?$|^VSS[A]?$|^GROUND$|^EARTH$/i.test(String(net || ''));

/** 返回 [{ net, islands, groups: [[padKey...], ...] }]，只列出焊盘不全连通的网络。 */
export function brokenSignalNets(geom, { isGround = defaultGround, copperLayers = 4 } = {}) {
  const boundaries=geom.footprintBoundaries??(geom.docs?nativeFootprintBoundaries(geom):undefined);
  /* 2 层板的内层(15/16)不存在：落在那里的线不出 Gerber，EDA 也不算连接 */
  const realLayer = (layer) => copperLayers >= 4 || layer === 1 || layer === 2;
  const byNet = new Map();
  const bucket = (net) => byNet.get(net) || byNet.set(net, { pads: [], lines: [], vias: [] }).get(net);
  for (const p of geom.pads) if (p.net && !isGround(p.net)) bucket(p.net).pads.push(p);
  for (const l of geom.lines) if (byNet.has(l.net) && realLayer(l.layer)) byNet.get(l.net).lines.push(l);
  for (const v of geom.vias) if (byNet.has(v.net)) byNet.get(v.net).vias.push(v);
  const out = [];
  for (const [net, n] of byNet) {
    const copper=n.pads.map(p=>footprintPadCopperIslands(boundaries,padCopperPolygon(p),{exactPolygon:!p.through&&(!!p.polygonPoints||p.shape==='RECT')}));
    const unverifiedPads=n.pads.map((p,i)=>({i,pad:p.k,...copper[i]})).filter(p=>p.status!=='PASS');
    const physical=n.pads.flatMap((p,i)=>(copper[i].islands||[{}]).map((island,j)=>({p,sourceIndex:i,island:j,trimmed:!!copper[i].trimmed,polygons:island.polygons,uncertain:copper[i].status!=='PASS'})));
    if (physical.length < 2&&!unverifiedPads.length) continue;
    const nodes = [...physical, ...n.vias.filter(v=>footprintCopperMaterialClear(boundaries,v)).map((v) => ({ v })), ...n.lines.filter(l=>footprintCopperMaterialClear(boundaries,l)).map((l) => ({ l }))];
    const contact=(x,y,node)=>node.trimmed?Math.max(0,Math.min(...node.polygons.map(poly=>polygonSignedDistance(x,y,poly)))):padDist(x,y,node.p);
    const par = nodes.map((_, i) => i);
    const find = (i) => (par[i] === i ? i : (par[i] = find(par[i])));
    for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) {
      const a = nodes[i], b = nodes[j];
      if(a.uncertain||b.uncertain)continue;
      let hit = false;
      if (a.l && b.l) {
        hit = a.l.layer === b.l.layer && Math.min(segPt(a.l.x1, a.l.y1, b.l), segPt(a.l.x2, a.l.y2, b.l),
          segPt(b.l.x1, b.l.y1, a.l), segPt(b.l.x2, b.l.y2, a.l)) <= TOL;
      } else if (a.l || b.l) {
        const l = a.l || b.l, o = a.l ? b : a;
        if (o.v) hit = segPt(o.v.x,o.v.y,l) <= o.v.diameter / 2;
        else if (o.p.through || o.p.layer === l.layer) hit = Math.min(contact(l.x1,l.y1,o),contact(l.x2,l.y2,o)) <= TOL;
      } else if ((a.v && b.p) || (a.p && b.v)) {
        const v = a.v || b.v, p = a.p ? a : b;
        hit = contact(v.x,v.y,p) <= v.diameter / 2;
      }
      if (hit) par[find(i)] = find(j);
    }
    const groups = new Map();
    physical.forEach((node, i) => { const r = find(i); groups.set(r, [...(groups.get(r) || []), node.trimmed?node.p.k+'#copper-island-'+node.island:node.p.k]); });
    if (groups.size > 1||unverifiedPads.length) out.push({ net, islands: groups.size, groups: [...groups.values()],
      ...(unverifiedPads.length?{status:'NOT_VERIFIED',unverifiedPads}:{} ) });
  }
  return out;
}

/**
 * 补端点缺口：同网同层、端点没接到任何铜、且 maxGapMil 内有同网同层线/过孔的，
 * 共线就把端点延伸过去，不共线就补一段桥。返回新数组，不改入参。
 * 布线器输出里存在 1mil 级端点缺口（铜皮重叠但端点不重合），EDA 判为未连接。
 */
export function healEndpointGaps(lines, { pads = [], vias = [], maxGapMil = 2.5, accepts = () => true } = {}) {
  const out = lines.map((l) => ({ ...l }));
  const bridges = [];
  const all = () => [...out, ...bridges];
  const touches = (x, y, self) => {
    for (const q of all()) if (q !== self && q.net === self.net && q.layer === self.layer && segPt(x, y, q) <= TOL) return true;
    for (const p of pads) if (p.net === self.net && (p.through || p.layer === self.layer) && padDist(x, y, p) <= TOL) return true;
    for (const v of vias) if (v.net === self.net && Math.hypot(x - v.x, y - v.y) <= (v.diameter ?? v.d ?? 0) / 2) return true;
    return false;
  };
  const healed = [];
  for (const l of out) for (const end of ['1', '2']) {
    const x = l['x' + end], y = l['y' + end];
    if (touches(x, y, l)) continue;
    let best = null;
    for (const q of all()) {
      if (q === l || q.net !== l.net || q.layer !== l.layer) continue;
      for (const [qx, qy] of [[q.x1, q.y1], [q.x2, q.y2]]) {
        const d = Math.hypot(qx - x, qy - y);
        if (d <= maxGapMil && (!best || d < best.d)) best = { d, x: qx, y: qy, line:q, end:qx===q.x1 && qy===q.y1?'1':'2' };
      }
      // A branch can meet the middle of a long trace; the nearest endpoint can
      // be far away even when the actual centerline gap is only a fraction mil.
      const qdx=q.x2-q.x1,qdy=q.y2-q.y1,den=qdx*qdx+qdy*qdy;
      const t=den?((x-q.x1)*qdx+(y-q.y1)*qdy)/den:-1;
      if(t>0 && t<1){const qx=q.x1+t*qdx,qy=q.y1+t*qdy,d=Math.hypot(qx-x,qy-y);
        if(d<=maxGapMil && (!best||d<best.d))best={d,x:qx,y:qy,line:q,end:null};}
    }
    for (const v of vias) {
      if (v.net !== l.net) continue;
      const d = Math.hypot(v.x - x, v.y - y);
      if (d <= maxGapMil + (v.diameter ?? v.d ?? 0) / 2 && (!best || d < best.d)) best = { d, x: v.x, y: v.y };
    }
    if (!best) continue;
    // Join supporting centerlines rather than adding tiny perpendicular bridges.
    // Keep pad/via anchors; the routing caller also requires physical clearance.
    const q=best.line,anchor=(px,py)=>pads.some(p=>p.net===l.net && (p.through||p.layer===l.layer) && padDist(px,py,p)<=TOL)
      || vias.some(v=>v.net===l.net && Math.hypot(px-v.x,py-v.y)<=(v.diameter??v.d??0)/2);
    if(q && !anchor(best.x,best.y)){
      const ux=l.x2-l.x1,uy=l.y2-l.y1,vx=q.x2-q.x1,vy=q.y2-q.y1,det=ux*vy-uy*vx;
      if(Math.abs(det)>1e-7){
        const t=((q.x1-l.x1)*vy-(q.y1-l.y1)*vx)/det,nx=l.x1+t*ux,ny=l.y1+t*uy;
        if(Math.hypot(nx-x,ny-y)<=maxGapMil && Math.hypot(nx-best.x,ny-best.y)<=maxGapMil){
          const onOther=best.end!==null || segPt(nx,ny,q)<1e-6;
          const a={...l,['x'+end]:nx,['y'+end]:ny},b=best.end===null?{...q}:{...q,['x'+best.end]:nx,['y'+best.end]:ny};
          if(onOther && accepts([a,b],all().filter(s=>s!==l && s!==q))){Object.assign(l,a);Object.assign(q,b);
            healed.push({net:l.net,layer:l.layer,at:[x,y],to:[nx,ny],mode:'intersection'});continue;}
        }
      }
    }
    const ox = end === '1' ? l.x2 : l.x1, oy = end === '1' ? l.y2 : l.y1;
    const ux = x - ox, uy = y - oy, len = Math.hypot(ux, uy) || 1;
    const cross = Math.abs(ux * (best.y - y) - uy * (best.x - x)) / len;
    const ahead = ux * (best.x - x) + uy * (best.y - y) > 0;
    if (cross < 0.01 && ahead) {const moved={...l,['x'+end]:best.x,['y'+end]:best.y};
      if(accepts([moved],all().filter(s=>s!==l))){Object.assign(l,moved);healed.push({ net: l.net, layer: l.layer, at: [x, y], mode: 'extend' });}}
    else {const bridge={ net: l.net, layer: l.layer, x1: x, y1: y, x2: best.x, y2: best.y, w: l.w };
      if(accepts([bridge],all())){bridges.push(bridge);healed.push({ net: l.net, layer: l.layer, at: [x, y], mode: 'bridge' });}}
  }
  return { lines: [...out, ...bridges], healed };
}

/** 多脚信号网络的焊盘：到最近同网同层线端点的距离（用未取整的原生坐标）。返回最大值与最差焊盘。 */
export function padCenterDeviation(geom, { isGround = defaultGround } = {}) {
  let maxMil = 0, worst = null;
  for (const p of geom.pads) {
    if (!p.net || isGround(p.net) || !p.multi) continue;
    const px = p.rx ?? p.x, py = p.ry ?? p.y;
    let best = Infinity, at = null;
    if (geom.vias.some((v) => v.net === p.net && Math.hypot(v.x - px, v.y - py) <= v.diameter)) best = 0;
    for (const l of geom.lines) if (l.net === p.net && (p.through || l.layer === p.layer)) {
      for (const [x, y] of [[l.x1, l.y1], [l.x2, l.y2]]) {
        const d = Math.hypot(x - px, y - py);
        if (d < best) { best = d; at = { x, y, line: l.id }; }
      }
    }
    if (Number.isFinite(best) && best > maxMil) { maxMil = best; worst = { pad: p.k, net: p.net, x: px, y: py, nearest: at }; }
  }
  return { maxMil: Math.round(maxMil * 1000) / 1000, worst };
}
