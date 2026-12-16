/**
 * geometry.mjs —— 交互工作流的纯几何基元（无 EDA 依赖，可离线回归）
 *
 * 为什么单独抽出来：碰撞、净空、连通、板边这四类判断同时被
 * observe（报告未完成项）、suggest（候选筛选）、guard（动作准入）、
 * executor（写后读回）使用。四处各写一份必然漂移——既有工作流里
 * 「包围盒近似」与「精确铜形」混用过一次就出过假通过。
 *
 * 单位：全部 PCB mil。所有函数对 null/undefined 输入返回保守结果，绝不静默当成合法。
 */

import {footprintPadCopperIslands,footprintCopperMaterialClear} from '../scripts/pcb-footprint-regions.mjs';
import {segmentPadDistance} from '../scripts/p2-pcbmaze.mjs';

/** 点—线段最小距离（线段用两端点表示） */
export function padLayerCompatible(pad,layerId) {
  if(![1,2,12,15,16].includes(Number(layerId)))return false;
  if(pad.through===true||Number(pad.layerId)===12)return true;
  return pad.layerId!==null&&pad.layerId!==undefined&&Number(pad.layerId)===Number(layerId);
}

export function pointSegmentDistance(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1, dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  if (len2 <= 1e-12) return Math.hypot(px - x1, py - y1);
  let t = ((px - x1) * dx + (py - y1) * dy) / len2;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

/** 两条线段之间的最小距离（相交时返回 0） */
export function segmentSegmentDistance(a, b) {
  if (segmentsIntersect(a, b)) return 0;
  return Math.min(
    pointSegmentDistance(a.x1, a.y1, b.x1, b.y1, b.x2, b.y2),
    pointSegmentDistance(a.x2, a.y2, b.x1, b.y1, b.x2, b.y2),
    pointSegmentDistance(b.x1, b.y1, a.x1, a.y1, a.x2, a.y2),
    pointSegmentDistance(b.x2, b.y2, a.x1, a.y1, a.x2, a.y2),
  );
}

/** 线段是否相交（含端点接触） */
export function segmentsIntersect(a, b) {
  const d1 = cross(a.x1, a.y1, a.x2, a.y2, b.x1, b.y1);
  const d2 = cross(a.x1, a.y1, a.x2, a.y2, b.x2, b.y2);
  const d3 = cross(b.x1, b.y1, b.x2, b.y2, a.x1, a.y1);
  const d4 = cross(b.x1, b.y1, b.x2, b.y2, a.x2, a.y2);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return true;
  if (Math.abs(d1) < 1e-9 && onSegment(a.x1, a.y1, a.x2, a.y2, b.x1, b.y1)) return true;
  if (Math.abs(d2) < 1e-9 && onSegment(a.x1, a.y1, a.x2, a.y2, b.x2, b.y2)) return true;
  if (Math.abs(d3) < 1e-9 && onSegment(b.x1, b.y1, b.x2, b.y2, a.x1, a.y1)) return true;
  if (Math.abs(d4) < 1e-9 && onSegment(b.x1, b.y1, b.x2, b.y2, a.x2, a.y2)) return true;
  return false;
}

function cross(ax, ay, bx, by, cx, cy) {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

function onSegment(ax, ay, bx, by, px, py) {
  return Math.min(ax, bx) - 1e-9 <= px && px <= Math.max(ax, bx) + 1e-9
    && Math.min(ay, by) - 1e-9 <= py && py <= Math.max(ay, by) + 1e-9;
}

/** 点是否落在轴对齐矩形内（含边界，带容差 eps） */
export function pointInRect(px, py, rect, eps = 0) {
  return px >= rect.x0 - eps && px <= rect.x1 + eps && py >= rect.y0 - eps && py <= rect.y1 + eps;
}

/** 两个轴对齐矩形是否重叠（inflate 各自扩张） */
export function rectsOverlap(a, b, inflate = 0) {
  return !(a.x1 + inflate <= b.x0 - inflate || b.x1 + inflate <= a.x0 - inflate
    || a.y1 + inflate <= b.y0 - inflate || b.y1 + inflate <= a.y0 - inflate);
}

/** 矩形到线段的距离（用于导线与焊盘/器件外框的净空判断） */
export function rectSegmentDistance(rect, seg) {
  /* 线段任一端点在矩形内 → 距离 0 */
  if (pointInRect(seg.x1, seg.y1, rect) || pointInRect(seg.x2, seg.y2, rect)) return 0;
  /* 矩形四边与线段相交 → 0 */
  const edges = [
    { x1: rect.x0, y1: rect.y0, x2: rect.x1, y2: rect.y0 },
    { x1: rect.x1, y1: rect.y0, x2: rect.x1, y2: rect.y1 },
    { x1: rect.x1, y1: rect.y1, x2: rect.x0, y2: rect.y1 },
    { x1: rect.x0, y1: rect.y1, x2: rect.x0, y2: rect.y0 },
  ];
  let best = Infinity;
  for (const e of edges) {
    if (segmentsIntersect(e, seg)) return 0;
    best = Math.min(best, segmentSegmentDistance(e, seg));
  }
  return best;
}

/* ── 焊盘真实铜形 ─────────────────────────────────────────────────
 * 旋转非 90° 倍数的焊盘（如 135° 摆放的 LQFP）若用轴对齐外接框代替，
 * 12.5×71.5mil 的引脚会被放大成约 59×59mil 方框，相邻引脚外框互相重叠，
 * 任何贴近引脚的合法走线都会被误判为净空失败（F407 实测）。
 * 这里优先使用观察层给出的原生世界坐标多边形；缺失时才退回轴对齐矩形，
 * 退回值与旧口径一致，不会比原来更宽松。 */

/** 焊盘铜形顶点（世界坐标，mil）。无法得到几何时返回 null。 */
export function padPolygon(p) {
  if (Array.isArray(p?.polygonPoints) && p.polygonPoints.length >= 3
    && p.polygonPoints.every((q) => Array.isArray(q) && Number.isFinite(q[0]) && Number.isFinite(q[1]))) {
    return p.polygonPoints;
  }
  if (![p?.x, p?.y].every(Number.isFinite)) return null;
  if(p.w>0&&p.h>0&&Number.isFinite(p.rotationDeg)){
    const a=p.rotationDeg*Math.PI/180,c=Math.cos(a),s=Math.sin(a);
    return [[-p.w/2,-p.h/2],[p.w/2,-p.h/2],[p.w/2,p.h/2],[-p.w/2,p.h/2]].map(([x,y])=>[p.x+x*c-y*s,p.y+x*s+y*c]);
  }
  const hw = p.hw ?? 0, hh = p.hh ?? 0;
  return [[p.x - hw, p.y - hh], [p.x + hw, p.y - hh], [p.x + hw, p.y + hh], [p.x - hw, p.y + hh]];
}

/** 点是否在多边形内（射线法，含边界容差 eps） */
export function pointInPolygon(px, py, poly, eps = 0) {
  if (!poly) return false;
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if (pointSegmentDistance(px, py, xi, yi, xj, yj) <= eps) return true;
    if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function polygonsTouch(a,b){
  if(!a||!b)return false;
  if(a.some(p=>pointInPolygon(...p,b))||b.some(p=>pointInPolygon(...p,a)))return true;
  const edge=(p,q)=>({x1:p[0],y1:p[1],x2:q[0],y2:q[1]});
  return a.some((p,i)=>b.some((q,j)=>segmentsIntersect(edge(p,a[(i+1)%a.length]),edge(q,b[(j+1)%b.length]))));
}

/** 多边形到线段的最小距离（相交或包含为 0） */
export function polygonSegmentDistance(poly, seg) {
  if (!poly) return 0;
  if (pointInPolygon(seg.x1, seg.y1, poly) || pointInPolygon(seg.x2, seg.y2, poly)) return 0;
  let best = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const e = { x1: poly[j][0], y1: poly[j][1], x2: poly[i][0], y2: poly[i][1] };
    best = Math.min(best, segmentSegmentDistance(e, seg));
    if (best === 0) return 0;
  }
  return best;
}

/** 圆到多边形的最小距离（圆与多边形相交为 0） */
export function circlePolygonDistance(cx, cy, r, poly) {
  if (!poly) return 0;
  if (pointInPolygon(cx, cy, poly)) return 0;
  let best = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    best = Math.min(best, pointSegmentDistance(cx, cy, poly[j][0], poly[j][1], poly[i][0], poly[i][1]));
  }
  return Math.max(0, best - r);
}

/** Circular pads use their copper radius, not the corners of padPolygon's envelope. */
export function circlePadDistance(cx, cy, r, pad) {
  if (!pad?.polygonPoints && ['ELLIPSE', 'OVAL'].includes(pad?.shape)
    && [cx, cy, r, pad.x, pad.y, pad.w, pad.h].every(Number.isFinite)
    && r >= 0 && pad.w > 0 && pad.h > 0 && Math.abs(pad.w - pad.h) <= 1e-9)
    return Math.max(0, Math.hypot(cx - pad.x, cy - pad.y) - r - pad.w / 2);
  return circlePolygonDistance(cx, cy, r, padPolygon(pad));
}

/** 点到多边形的最小距离（点在内部为 0；无几何返回 Infinity，调用方须按保守处理） */
export function pointPolygonDistance(px, py, poly) {
  if (!poly) return Infinity;
  if (pointInPolygon(px, py, poly)) return 0;
  let best = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    best = Math.min(best, pointSegmentDistance(px, py, poly[j][0], poly[j][1], poly[i][0], poly[i][1]));
  }
  return best;
}

/** 焊盘到线段的距离：按真实铜形 */
export function padSegmentDistance(p, seg) {
  if(!p?.polygonPoints&&['OVAL','ELLIPSE'].includes(p?.shape)&&p.w>0&&p.h>0
    &&[p.x,p.y,p.rotationDeg].every(Number.isFinite))
    return Math.max(0,segmentPadDistance(seg,{...p,hw:p.w/2,hh:p.h/2,ang:p.rotationDeg}));
  return polygonSegmentDistance(padPolygon(p), seg);
}

/** 两个矩形之间的最小距离（重叠为 0） */
export function rectRectDistance(a, b) {
  const dx = Math.max(a.x0 - b.x1, b.x0 - a.x1, 0);
  const dy = Math.max(a.y0 - b.y1, b.y0 - a.y1, 0);
  return Math.hypot(dx, dy);
}

/** 圆（过孔/孔）到矩形的最小距离 */
export function circleRectDistance(cx, cy, r, rect) {
  const nx = Math.min(Math.max(cx, rect.x0), rect.x1);
  const ny = Math.min(Math.max(cy, rect.y0), rect.y1);
  return Math.max(0, Math.hypot(cx - nx, cy - ny) - r);
}

/** 由器件焊盘集合得到轴对齐外框；无焊盘返回 null（不伪造尺寸） */
export function padsBBox(pads) {
  const valid = (pads || []).filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
  if (!valid.length) return null;
  return {
    x0: Math.min(...valid.map((p) => p.x - (p.hw ?? 0))),
    x1: Math.max(...valid.map((p) => p.x + (p.hw ?? 0))),
    y0: Math.min(...valid.map((p) => p.y - (p.hh ?? 0))),
    y1: Math.max(...valid.map((p) => p.y + (p.hh ?? 0))),
  };
}

/**
 * 器件包围盒：优先用焊盘外框；工程开启丝印外廓时应改用真实外廓（此处如实标注来源）。
 * 返回 { box, source } —— source 让调用方知道这是「焊盘外框」而非完整机械外廓。
 */
export function componentBox(component) {
  const box = padsBBox(component.pads);
  if (!box) return null;
  return { box, source: 'pad-bbox' };
}

/* ── 板边距离 ─────────────────────────────────────────────────── */

/** 矩形到板框（矩形假设）的最小内缩距离；越界返回负数 */
export function insetToOutline(box, outlineBBox) {
  if (!outlineBBox) return null;
  return Math.min(
    box.x0 - outlineBBox.x0,
    outlineBBox.x1 - box.x1,
    box.y0 - outlineBBox.y0,
    outlineBBox.y1 - box.y1,
  );
}

/* ── 连通性 ───────────────────────────────────────────────────── */

/**
 * 构建某网络的连接图并返回连通分量。
 *
 * 节点：该网络的焊盘、导线段（作为一条边连接其两端）、过孔。
 * 判据（沿用既有实测容差）：
 *   - 端点距离 ≤ tol 视为同一点
 *   - 同层线段接触真实焊盘铜多边形时视为连通，包括线段中部穿盘
 *   - 点落在同层导线段上视为与该段连通
 *
 * ⚠ 已知假设：**过孔一律当作贯穿全部铜层的桥梁**（不读层跨度）。
 *   理由：首版明确不支持盲孔/埋孔（见需求 §3.2），工程里的过孔都是通孔。
 *   后果：若输入真含盲埋孔，这里会把本不连通的层判成连通。
 *   因此当板上有非贯穿孔时应先拒绝分析，而不是复用本函数——
 *   调用方（observe/guard/executor）目前没有能力区分，属已知限制，
 *   已在报告「当前限制」中显式记录。
 *
 * 返回：{ nodes, groups: [{pads:[], points:[]}], groupCount, padCount, connected }
 * connected 仅表示「所有焊盘落在同一连通分量」，不表示已完成整板验收。
 */
export function netConnectivity(board, netName, { tol = 0.6 } = {}) {
  const pads = [];
  for (const c of board.components || []) {
    for (const p of c.pads || []) {
      if (String(p.net || '') !== netName) continue;
      pads.push({ ref: c.ref, padNumber: p.padNumber, x: p.x, y: p.y, hw: p.hw ?? 0, hh: p.hh ?? 0, w:p.w,h:p.h,shape:p.shape,rotationDeg:p.rotationDeg,through: !!p.through||p.layerId===12, layerId: p.layerId,
        ...(p.polygonPoints ? { polygonPoints: p.polygonPoints } : {}) });
    }
  }
  const segs = (board.lines || []).filter((l) => String(l.net || '') === netName);
  const vias = (board.vias || []).filter((v) => String(v.net || '') === netName);
  const copper=pads.map(p=>footprintPadCopperIslands(board.footprintBoundaries,padPolygon(p),{exactPolygon:!p.through&&(!!p.polygonPoints||p.shape==='RECT')}));
  const unverifiedPads=copper.map((r,i)=>({i,ref:pads[i].ref,padNumber:pads[i].padNumber,...r})).filter(p=>p.status!=='PASS');
  const uncertain=new Set(unverifiedPads.map(p=>p.i));
  const splitPads=copper.flatMap((r,i)=>r.split?[{i,ref:pads[i].ref,padNumber:pads[i].padNumber,islands:r.islands.length}]:[]);

  /* 节点 id：p:<i> / s:<i> / v:<i> */
  const nodes = [];
  pads.forEach((p, i) => (copper[i].islands||[{polygons:[padPolygon(p)]}]).forEach((island,j)=>{
    const points=island.polygons.flat().filter(Boolean),x=copper[i].trimmed?points.reduce((n,p)=>n+p[0],0)/points.length:p.x,y=copper[i].trimmed?points.reduce((n,p)=>n+p[1],0)/points.length:p.y;
    nodes.push({id:'p:'+i+':'+j,kind:'pad',x,y,ref:p.ref,padNumber:p.padNumber,through:p.through,layerId:p.layerId,polygons:island.polygons,trimmed:!!copper[i].trimmed,islandIndex:j});
  }));
  segs.forEach((s, i) => {if(footprintCopperMaterialClear(board.footprintBoundaries,s))nodes.push({ id: 's:' + i, kind: 'seg', x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2, layerId: s.layerId,widthMil:s.widthMil });});
  vias.forEach((v, i) => {if(footprintCopperMaterialClear(board.footprintBoundaries,v))nodes.push({ id: 'v:' + i, kind: 'via', x: v.x, y: v.y,diameterMil:v.diameterMil });});

  /* 层相容：通孔件（THT）与导线/过孔的铜在任意铜层都相接；贴片盘只在与自身相同层相接。
     漏掉这条判断会把「底贴片盘 + 顶层导线」误判为连通——这正是既有工作流
     「异层焊盘不与走线相连」测试所锁定的边界。 */

  const parent = new Map(nodes.map((n) => [n.id, n.id]));
  const find = (a) => { while (parent.get(a) !== a) { parent.set(a, parent.get(parent.get(a))); a = parent.get(a); } return a; };
  const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra, rb); };

  const samePoint = (ax, ay, bx, by) => Math.hypot(ax - bx, ay - by) <= tol;

  /* 焊盘 ↔ 焊盘：同心/重叠（同盘不同层的重复物理盘）
     焊盘 ↔ 段：线段接触实际焊盘铜岛
     焊盘 ↔ 过孔：过孔落在盘内或盘心接近孔位
     段 ↔ 段：端点重合（同层才可能真正相连；跨层必须有孔）
     段 ↔ 过孔：过孔落在段上
  */
  const padNodes = nodes.filter((n) => n.kind === 'pad');
  const segNodes = nodes.filter((n) => n.kind === 'seg');
  const viaNodes = nodes.filter((n) => n.kind === 'via');

  for (let i = 0; i < padNodes.length; i++) {
    for (let j = i + 1; j < padNodes.length; j++) {
      const a = padNodes[i], b = padNodes[j];
      if(uncertain.has(padIndex(a.id))||uncertain.has(padIndex(b.id)))continue;
      if (a.ref === b.ref && a.padNumber === b.padNumber&&!a.trimmed&&!b.trimmed) { union(a.id, b.id); continue; }
      if(a.trimmed||b.trimmed){
        if(!(padLayerCompatible(a,b.layerId)||padLayerCompatible(b,a.layerId)))continue;
        const touching=a.polygons.some(pa=>b.polygons.some(pb=>polygonsTouch(pa,pb)));
        if(touching)union(a.id,b.id);continue;
      }
      if (!samePoint(a.x, a.y, b.x, b.y)) continue;
      /* 同心盘还要求层相容（贴片顶/底面同心但互不导通） */
      if (padLayerCompatible(a, b.layerId) || padLayerCompatible(b, a.layerId)) union(a.id, b.id);
    }
  }

  for (const pad of padNodes) {
    if(uncertain.has(padIndex(pad.id)))continue;
    /* 真实铜形：旋转焊盘外接框的空角不能算接入，否则会把未接触铜判成连通 */
    const polygons = pad.polygons;
    for (const s of segNodes) {
      if (!padLayerCompatible(pad, s.layerId)) continue;
      const seg = { x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2 };
      /* Native merges may remove an in-pad endpoint; test the whole segment against each copper island. */
      if (polygons.some(poly=>poly?.length>=3&&polygonSegmentDistance(poly,seg)<=tol)) union(pad.id,s.id);
    }
    for (const v of viaNodes) {
      if (polygons.some(poly=>pointInPolygon(v.x, v.y, poly, tol))) union(pad.id, v.id);
    }
  }

  for (let i = 0; i < segNodes.length; i++) {
    for (let j = i + 1; j < segNodes.length; j++) {
      const a = segNodes[i], b = segNodes[j];
      if (a.layerId !== b.layerId) continue;
      const endsA = [[a.x1, a.y1], [a.x2, a.y2]];
      const endsB = [[b.x1, b.y1], [b.x2, b.y2]];
      let linked = false;
      for (const [ax, ay] of endsA) for (const [bx, by] of endsB) if (samePoint(ax, ay, bx, by)) linked = true;
      /* T 形接入：一端落在另一段上 */
      if (!linked) {
        for (const [ax, ay] of endsA) if (pointSegmentDistance(ax, ay, b.x1, b.y1, b.x2, b.y2) <= tol) linked = true;
        if (!linked) for (const [bx, by] of endsB) if (pointSegmentDistance(bx, by, a.x1, a.y1, a.x2, a.y2) <= tol) linked = true;
      }
      if (linked) union(a.id, b.id);
    }
    for (const v of viaNodes) {
      const s = segNodes[i];
      const copperReach=(Number.isFinite(s.widthMil)&&s.widthMil>0?s.widthMil/2:0)
        +(Number.isFinite(v.diameterMil)&&v.diameterMil>0?v.diameterMil/2:0);
      if (pointSegmentDistance(v.x, v.y, s.x1, s.y1, s.x2, s.y2) <= copperReach+tol) union(s.id, v.id);
    }
  }

  const groups = new Map();
  for (const n of nodes) {
    const r = find(n.id);
    if (!groups.has(r)) groups.set(r, { pads: [], segments: [], vias: [] });
    const g = groups.get(r);
    if (n.kind === 'pad') g.pads.push({ ref: n.ref, padNumber: n.padNumber,...(n.trimmed?{copperIsland:n.islandIndex,polygons:n.polygons}:{}) });
    else if (n.kind === 'seg') g.segments.push(n.id);
    else g.vias.push(n.id);
  }
  const list = [...groups.values()];
  const padGroups = list.filter((g) => g.pads.length > 0);
  const connected=!unverifiedPads.length&&padGroups.length<2;
  return {
    net: netName,
    padCount: pads.length,
    segmentCount: segs.length,
    viaCount: vias.length,
    groupCount: padGroups.length,
    groups: padGroups,
    connected,
    ...(splitPads.length?{splitPads,copperIslandCount:padNodes.length,requiresCopperIslandProof:!connected}:{}),
    ...(unverifiedPads.length?{status:'NOT_VERIFIED',unverifiedPads}:{}),
    pads,
  };
}

function padIndex(id) {
  return Number(String(id).split(':')[1]);
}

/** 整板网络连通性汇总：哪些网已连、哪些未连、哪些是单引脚预留 */
export function connectivityReport(board, { tol = 0.6 } = {}) {
  const nets = new Map();
  for (const c of board.components || []) {
    for (const p of c.pads || []) {
      const n = String(p.net || '');
      if (!n) continue;
      if (!nets.has(n)) nets.set(n, 0);
      nets.set(n, nets.get(n) + 1);
    }
  }
  const rows = [];
  for (const [net, padCount] of nets) {
    const c = netConnectivity(board, net, { tol });
    if(c.status==='NOT_VERIFIED'){rows.push({net,padCount,status:'NOT_VERIFIED',connected:false,groupCount:c.groupCount,unverifiedPads:c.unverifiedPads});continue;}
    if (padCount <= 1&&c.connected) {
      rows.push({ net, padCount, status: 'SINGLE_PIN', connected: true, groupCount: 1 });
      continue;
    }
    rows.push({
      net, padCount, status: c.connected ? 'CONNECTED' : 'UNCONNECTED',
      connected: c.connected, groupCount: c.groupCount,
      ...(c.requiresCopperIslandProof?{requiresCopperIslandProof:true,splitPads:c.splitPads}:{}),
      groups: c.groups.slice(0, 12).map((g) => g.pads.slice(0, 8)),
    });
  }
  const unconnected = rows.filter((r) => r.status === 'UNCONNECTED');
  const singlePin = rows.filter((r) => r.status === 'SINGLE_PIN');
  const connected = rows.filter((r) => r.status === 'CONNECTED');
  return {
    nets: rows.sort((a, b) => (a.status === b.status ? a.net.localeCompare(b.net) : a.status === 'UNCONNECTED' ? -1 : 1)),
    totals: {
      nets: rows.length, connected: connected.length,
      unconnected: unconnected.length, singlePin: singlePin.length,
      unconnectedPads: unconnected.reduce((s, r) => s + r.padCount, 0),
      ...(rows.some(r=>r.status==='NOT_VERIFIED')?{notVerified:rows.filter(r=>r.status==='NOT_VERIFIED').length,notVerifiedPads:rows.filter(r=>r.status==='NOT_VERIFIED').reduce((s,r)=>s+r.padCount,0)}:{}),
    },
  };
}
