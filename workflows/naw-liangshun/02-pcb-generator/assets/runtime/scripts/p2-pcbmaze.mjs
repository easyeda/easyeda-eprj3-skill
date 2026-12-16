/* p2-pcbmaze.mjs — t14 范式核心：PCB 自算铜箔几何（网格迷宫）+ 写盘前本地 DRC 预检。详见 06-docs/t8-checkpoint §16 */
const LAYERS = [1, 2, 15, 16];
export { LAYERS, distSegSeg, padDist, bfs, pathToSegs };
import fs from 'node:fs';
import { pcbRules, rulesSha256 } from './pcb-rules.mjs';
import { finishPadConnections, pcbRouteQuality } from './pcb-route-quality.mjs';
import { smoothCopper } from './pcb-copper-style.mjs';
import {healEndpointGaps,brokenSignalNets} from './pcb-connectivity.mjs';
import {polygonSignedDistance} from './pcb-polygon.mjs';
import { qualityRulesConfig } from './pcb-rules.mjs';
import {routeFailureScore,compareRouteScores} from './pcb-route-score.mjs';
import {retainCopperTopology} from './pcb-finishing-guard.mjs';
import {segmentsIntersect2d} from './pcb-segment-geometry.mjs';
import {parseSimpleOutline,outlinePointInset,outlineSegmentInset} from './pcb-simple-outline.mjs';
import {routingCopperOutline} from './pcb-copper-boundary.mjs';
const LI = new Map(LAYERS.map((l, i) => [l, i]));
const GRID = 1;                 // mil
export function assertRouteBudget(deadlineMs=Infinity){
  if(Date.now()>deadlineMs){const error=new Error('布线计算超过时间预算');error.code='ROUTE_TIME_BUDGET';throw error;}
}
const TRK_W = 5;                // mil：遵守原板 DEFAULT TRACK / DIFFER_ENTAIL 的 stroMin=5
const TRK_H = TRK_W / 2;
const CLR = 9;                  // mil 线-线绘线禁区（引擎 4.0157 + 余量）
/* t14 attempt2 引擎 Safe Spacing 矩阵（t13 verify 实测，mil 化）：
   T-T 4.0157(0.102mm) · T-V/V-V 5.9843(0.152) · H-T/H-V 6.9291(0.176) · H-H 11.811(0.3)
   板边 7.99(0.203) · DP 对 gap 7.9921(0.203 differentialPair) · P-T 5.9843（2026-10-03 真实 DRC）；Slot-T 11.811 */
const ENG_PT = pcbRules.padTrack;
const ENG_TT = pcbRules.trackTrack, ENG_TV = pcbRules.viaTrack, ENG_HT = pcbRules.holeTrack,
  ENG_HH = pcbRules.holeHole, ENG_EDGE = pcbRules.trackEdge, ENG_DP_GAP = pcbRules.dpGap;
const MARGIN = 0.6;             // 绘线侧余量：本侧几何 ≥ 引擎阈值 + 0.5
const VIA_D = pcbRules.viaDiameter, VIA_R = VIA_D / 2, VIA_HOLE = pcbRules.viaHole;
const INFL_T = TRK_H + CLR;     // 铜箔中心线禁区外扩
const INFL_V = VIA_R + CLR;     // 过孔中心禁区外扩
const VIA_COST_LAYERS = LAYERS.length;

const key3 = (li, x, y, W, H) => li * W * H + y * W + x;

/* ---- 几何距离工具（精确，供本机 DRC 与焊盘光栅） ---- */
const distSegSeg = (ax, ay, bx, by, cx, cy, dx, dy) => {
  // In 2-D, disjoint segments attain their minimum at an endpoint. Avoid the
  // 3-D Gram determinant a*c-b*b: cancellation misclassified almost parallel
  // unequal-length tracks and overestimated real copper clearance.
  if(segmentsIntersect2d(ax,ay,bx,by,cx,cy,dx,dy))return 0;
  const point=(px,py,x1,y1,x2,y2)=>{const x=x2-x1,y=y2-y1,q=x*x+y*y,t=q?Math.max(0,Math.min(1,((px-x1)*x+(py-y1)*y)/q)):0;return Math.hypot(px-x1-t*x,py-y1-t*y);};
  return Math.min(point(ax,ay,cx,cy,dx,dy),point(bx,by,cx,cy,dx,dy),point(cx,cy,ax,ay,bx,by),point(dx,dy,ax,ay,bx,by));
};
const distPtSeg = (px, py, ax, ay, bx, by) => distSegSeg(px, py, px, py, ax, ay, bx, by);
/* 旋转矩形 = 内点判定 + 到边距离（中心 cx,cy 半宽 hw 半高 hh 与 deg） */
const rotRectDist = (px, py, cx, cy, hw, hh, deg) => {
  const r = (-deg * Math.PI) / 180, dx = px - cx, dy = py - cy;
  const lx = dx * Math.cos(r) - dy * Math.sin(r), ly = dx * Math.sin(r) + dy * Math.cos(r);
  const qx = Math.abs(lx) - hw, qy = Math.abs(ly) - hh;
if (qx <= 0 && qy <= 0) return -Math.min(-qx, -qy);  // 内部：负值 = 侵入深度
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
};
/* 胶囊（OVAL）：中心线段 + 半径 r */
const capsule = (px, py, cx, cy, hw, hh, deg) => {
  const r = Math.min(hw, hh), longH = hw >= hh;
  const half = Math.abs(hw - hh);
/* 取长轴方向 = 形状旋转角 deg（非取负：取负会把 OVAL 轴转90°——U13 的 OVAL 封装被误旋转=邻盘重叠/护城河假象根因） */
  const rr = (deg * Math.PI) / 180;
  const ox = longH ? half * Math.cos(rr) : -half * Math.sin(rr);
  const oy = longH ? half * Math.sin(rr) : half * Math.cos(rr);
  return distPtSeg(px, py, cx - ox, cy - oy, cx + ox, cy + oy) - r;
};
const padDist = (px, py, p) => {
  if(p.shape==='POLYGON')return polygonSignedDistance(px,py,p.polygonPoints);
  if (p.shape === 'OVAL' || p.shape === 'ELLIPSE') return capsule(px, py, p.x, p.y, p.hw, p.hh, p.ang);
  return rotRectDist(px, py, p.x, p.y, p.hw, p.hh, p.ang);   // RECT/ROUNDRECT：保守按直角处理
};

/* 细间距器件自动判定（替代写死位号 U13|U16|...）——
   同一器件任意两焊盘的最小中心距 < FINE_PITCH_MIL 即视为细间距，布线时优先逃逸。
   3.81mm(150mil) 为分界：QFP/QFN、0.5mm 细间距连接器、2.54mm 排针都命中；
   0603 两脚件（<3 脚直接排除）、SOT-23-5（0.95mm 但只有 5 脚且排列宽松）不误判。 */
/* 密集器件判定：两个门槛同时满足才算 ——
   ① 最小盘距 < 3.81mm(150mil)：覆盖 QFP/QFN、0.5mm 细间距连接器、2.54mm 排针；
   ② 引脚数 >= 6：把 SOT-23-3/5、0603 两脚件这类「脚少、走廊宽」的器件排除掉。
   为什么加 ②：只放间距门槛会把 0.95mm 的 SOT-23（3 脚）也判成密集目标，
   它其实不需要抢走廊（实测误判）。排针 20 脚、QFP 48 脚都稳稳超过 6 脚门槛。 */
const FINE_PITCH_MIL = 3.81 * 39.3701;
const FINE_MIN_PADS = 6;
export function finePitchRefs(pads) {
  const byRef = new Map();
  for (const p of pads) {
    if (!p || !p.ref || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    if (!byRef.has(p.ref)) byRef.set(p.ref, []);
    byRef.get(p.ref).push(p);
  }
  const out = new Set();
  for (const [ref, list] of byRef) {
    if (list.length < FINE_MIN_PADS) continue;
    let min = Infinity;
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const d = Math.hypot(list[i].x - list[j].x, list[i].y - list[j].y);
        if (d < min) min = d;
      }
    }
    if (min < FINE_PITCH_MIL) out.add(ref);
  }
  return out;
}

/* ---- 障碍光栅（一次构建，逐网增量加铜） ---- */
function raster(blk, W, H, mark) {
  // mark: fn(x,y)=>void 已做膨胀判断；调用方负责 bbox 收敛
}
export class Board {
  constructor(minX, minY, maxX, maxY, outlineSegs, routeWidth = TRK_W, gridMil=GRID) {
    if(![1,2].includes(gridMil))throw new Error('布线网格仅支持1/2mil');this.gridMil=gridMil;
    this.routeHalf = routeWidth / 2;
    this.ox = Math.floor(minX) - 40; this.oy = Math.floor(minY) - 40;
    this.W = Math.ceil((maxX - this.ox + 40)/gridMil) + 1; this.H = Math.ceil((maxY - this.oy + 40)/gridMil) + 1;
    this.plane = this.W * this.H;
    this.N = this.plane * LAYERS.length;
/* 三维豁免模型 v2（t14 二修：单 zP+oP 数组把“自家盘区”豁免掉“他盘区”——zone 重叠无法区分来源）
zT=走线/孔/板边禁入(线豁免自家线芯 oL)  zV=过孔放置禁入(不豁免)
zPown/zPvOwn=按“唯一焊盘归属”记：0=自由 ownNet=仅自家盘 -1=多盘重叠(全禁) -2=无网络(全禁) */
    this.blkT = new Uint8Array(this.N);    // 仅板边禁入
    this.blkV = new Uint8Array(this.N);    // 过孔放置禁入（线孔+焊盘孔+孔孔）
    this.zLineOwn = new Int32Array(this.N);// 线区/过孔铜区归属
this.zPown = new Int32Array(this.N);   // 焊盘区归属(线用)
this.zPvOwn = new Int32Array(this.N);  // 焊盘对孔区归属(过孔用)
    this.zCore = new Int32Array(this.N);   // 焊盘核心（自身归属恒胜，两遍语义）
    this.own = new Map();                  // oL（线/孔芯）
    this.copperBins = new Map();           // 重叠禁区仍保留实际阻挡网归属
    this.outline = outlineSegs ?? [];
    this.edgeMin = ENG_EDGE + this.routeHalf + MARGIN;
  }
  gx(x) { return Math.round((x - this.ox) / this.gridMil); }
  gy(y) { return Math.round((y - this.oy) / this.gridMil); }
  wx(i) { return this.ox + i * this.gridMil; }
  wy(j) { return this.oy + j * this.gridMil; }
  canRoute(k, netId) {
    const li = (k / this.plane) | 0;
    if (this.usableLayers && !this.usableLayers.has(li)) return false;
    const blocks=this.routeKeepouts?.get(netId);
    if(blocks?.length){const rem=k-li*this.plane,x=this.wx(rem%this.W),y=this.wy((rem/this.W)|0);
      if(blocks.some(b=>b.layer===LAYERS[li] && (x-b.x)**2+(y-b.y)**2<(b.radius??2)**2))return false;}
    return this.groundLayer == null || li !== this.groundLayer || netId === this.groundNetId;
  }
  indexCopper(shape, li) {
    const x0 = Math.max(0, this.gx(Math.min(shape.x1, shape.x2) - shape.radius));
    const x1 = Math.min(this.W - 1, this.gx(Math.max(shape.x1, shape.x2) + shape.radius));
    const y0 = Math.max(0, this.gy(Math.min(shape.y1, shape.y2) - shape.radius));
    const y1 = Math.min(this.H - 1, this.gy(Math.max(shape.y1, shape.y2) + shape.radius));
    const bw = Math.ceil(this.W / 32), bh = Math.ceil(this.H / 32);
    for (let y = y0 >> 5; y <= y1 >> 5; y++) for (let x = x0 >> 5; x <= x1 >> 5; x++) {
      const key = (li * bh + y) * bw + x;
      if (!this.copperBins.has(key)) this.copperBins.set(key, []);
      this.copperBins.get(key).push(shape);
    }
  }
  ownersAt(k, exhaustive = false) {
    const owner = this.zLineOwn[k];
    if (!exhaustive && owner !== -1) return owner > 0 ? [owner] : [];
    const li = (k / this.plane) | 0, rem = k - li * this.plane;
    const x = rem % this.W, y = (rem / this.W) | 0;
    const key = (li * Math.ceil(this.H / 32) + (y >> 5)) * Math.ceil(this.W / 32) + (x >> 5);
    const wx = this.wx(x), wy = this.wy(y), owners = new Set();
    for (const s of this.copperBins.get(key) || []) {
      if (distPtSeg(wx, wy, s.x1, s.y1, s.x2, s.y2) < s.radius) owners.add(s.netId);
    }
    return [...owners];
  }
/* 胶囊/旋转矩形 → 指定层集合的 blkT(膨胀 inT) / blkV(膨胀 inV)；core→own */
  paint(pad, layersIdx, inT, inV, ownNet) {
    const { W, H } = this;
    const reach = Math.hypot(pad.hw, pad.hh) + Math.max(inT, inV) + 2;   // 旋转矩形角点半径=hypot（45° 盘角区漏涂=穿盘根因）
    const i0 = Math.max(0, this.gx(pad.x - reach)), i1 = Math.min(W - 1, this.gx(pad.x + reach));
    const j0 = Math.max(0, this.gy(pad.y - reach)), j1 = Math.min(H - 1, this.gy(pad.y + reach));
    for (const li of layersIdx) {
      const base = li * this.plane;
      for (let j = j0; j <= j1; j++) {
        const wy = this.wy(j);
        for (let i = i0; i <= i1; i++) {
          const wx = this.wx(i);
          const d = padDist(wx, wy, pad);
          const idx = base + j * W + i;
          const net = ownNet || -2;
          if (d < inT) { const cur = this.zPown[idx]; this.zPown[idx] = cur === 0 ? net : (cur === net ? cur : -1); }
          if (inV > 0 && d < inV) { const cur = this.zPvOwn[idx]; this.zPvOwn[idx] = cur === 0 ? net : (cur === net ? cur : -1); }
          if (d <= 0 && ownNet) this.zCore[idx] = ownNet;   // 核心=自家(覆盖重叠标记；焊盘重叠物理不存在)
        }
      }
/* （径向巷预留已回滚：双向巷制 owner=-1 环反而更差 failed14→15 ——改用 U 件引脚网优先布顺序） */
    }
/* THT 孔：孔壁+钻孔规则——线区孔半径+12、对孔区孔半径+15 */
    if (pad.hole && pad.hole.width) {
      const hr = pad.hole.width / 2;
      const allL = [0, 1, 2, 3];
      const reachH = hr + Math.max(inT, 21) + 2;
      const a0 = Math.max(0, this.gx(pad.x - reachH)), a1 = Math.min(W - 1, this.gx(pad.x + reachH));
      const b0 = Math.max(0, this.gy(pad.y - reachH)), b1 = Math.min(H - 1, this.gy(pad.y + reachH));
      for (const li of allL) {
        const base = li * this.plane;
        for (let j = b0; j <= b1; j++) {
          const wy = this.wy(j);
          for (let i = a0; i <= a1; i++) {
            const d = Math.hypot(this.wx(i) - pad.x, wy - pad.y);
            const idx = base + j * W + i;
            const net = ownNet || -2;
            if (d < hr + this.routeHalf + CLR) { const cur = this.zPown[idx]; this.zPown[idx] = cur === 0 ? net : (cur === net ? cur : -1); }
            if (d < hr + 19.6) { const cur = this.zPvOwn[idx]; this.zPvOwn[idx] = cur === 0 ? net : (cur === net ? cur : -1); }
          }
        }
      }
    }
  }
  paintSeg(x1, y1, x2, y2, layerIdx, netId, w) {
    this.segSeq = (this.segSeq || 0) + 1;
    const seq = this.segSeq;
    const { W, H } = this;
    const half = w / 2;
    const inT = w / 2 + this.routeHalf + ENG_TT + MARGIN;
    this.indexCopper({ x1, y1, x2, y2, netId, radius: inT }, layerIdx);
    const inV = VIA_R + 6.6 + half;   // 线旁落孔: 边距≥5.9843+0.6
    const reach = Math.max(inT, inV) + 2;
    const i0 = Math.max(0, this.gx(Math.min(x1, x2) - reach)), i1 = Math.min(W - 1, this.gx(Math.max(x1, x2) + reach));
    const j0 = Math.max(0, this.gy(Math.min(y1, y2) - reach)), j1 = Math.min(H - 1, this.gy(Math.max(y1, y2) + reach));
    const base = layerIdx * this.plane;
    for (let j = j0; j <= j1; j++) {
      const wy = this.wy(j);
      for (let i = i0; i <= i1; i++) {
        const wx = this.wx(i);
        const d = distPtSeg(wx, wy, x1, y1, x2, y2);
        const idx = base + j * W + i;
        if (d < inT) { const cur = this.zLineOwn[idx]; this.zLineOwn[idx] = cur === 0 ? netId : (cur === netId ? cur : -1); }
if (d <= half) this.zLineOwn[idx] = netId;   // 取唯一归属
        if (d < inV) this.blkV[idx] = 1;
      }
    }
    return seq;
  }
  paintVia(cx, cy, netId,diameter=VIA_D,holeDiameter=VIA_HOLE) {
    this.existingViaNets?.set(this.gy(cy)*this.W+this.gx(cx),netId);
    const { W, H } = this;
    const inT = diameter/2 + ENG_TV + MARGIN + this.routeHalf;
    const inV = Math.max(VIA_R+diameter/2+ENG_TV+MARGIN,VIA_HOLE/2+holeDiameter/2+ENG_HH+MARGIN);
    for (let li = 0; li < LAYERS.length; li++) {
      this.indexCopper({ x1: cx, y1: cy, x2: cx, y2: cy, netId, radius: inT }, li);
    }
    const reach = Math.max(inT,inV) + 2;
    const i0 = Math.max(0, this.gx(cx - reach)), i1 = Math.min(W - 1, this.gx(cx + reach));
    const j0 = Math.max(0, this.gy(cy - reach)), j1 = Math.min(H - 1, this.gy(cy + reach));
    for (let li = 0; li < LAYERS.length; li++) {
      const base = li * this.plane;
      for (let j = j0; j <= j1; j++) {
        const wy = this.wy(j);
        for (let i = i0; i <= i1; i++) {
          const d = Math.hypot(this.wx(i) - cx, wy - cy);
          const idx = base + j * W + i;
          if (d < inT) { const cur = this.zLineOwn[idx]; this.zLineOwn[idx] = cur === 0 ? netId : (cur === netId ? cur : -1); }
          if (d < inV) this.blkV[idx] = 1;
          if (d <= diameter/2) this.zLineOwn[idx] = netId;
        }
      }
    }
  }
/* 板边禁区：板外区域整片封锁 + 沿板边走廊（矩形板框由 bounds 给定） */
  reachableFrom(seedCells, own, walls = new Map(),window=null) {
    const allow = (k) => this.canRoute(k, own) && this.blkT[k] === 0
      && (this.zLineOwn[k] === 0 || this.zLineOwn[k] === own)
      && (this.zPown[k] === 0 || this.zPown[k] === own || this.zCore[k] === own);
    const viaOk = (rem) => {
      for (let li = 0; li < LAYERS.length; li++) {
        const k = li * this.plane + rem;
        if (this.blkV[k] !== 0) return false;
        if (this.zPvOwn[k] !== 0 && this.zPvOwn[k] !== own && this.zCore[k] !== own) return false;
      }
      return true;
    };
    const seen = new Uint8Array(this.N), stack = [];
    const visit = (k) => {
      if (seen[k]) return;
      if(window){const rem=k%this.plane,x=this.wx(rem%this.W),y=this.wy((rem/this.W)|0);if(Math.abs(x-window.x)>window.radius||Math.abs(y-window.y)>window.radius)return;}
      if (allow(k)) { seen[k] = 1; stack.push(k); }
      else {
        for (const owner of this.ownersAt(k)) {
          if (owner !== own) walls.set(owner, (walls.get(owner) || 0) + 1);
        }
      }
    };
    for (const k of seedCells) visit(k);
    let visits=0;
    while (stack.length) {
      if((++visits&4095)===0 && Date.now()>this.deadlineMs){const e=new Error('布线泛洪超过时间预算');e.code='ROUTE_TIME_BUDGET';throw e;}
      const k = stack.pop(), li = (k / this.plane) | 0, rem = k - li * this.plane;
      const x = rem % this.W, y = (rem / this.W) | 0;
      if (x > 0) visit(k - 1);
      if (x < this.W - 1) visit(k + 1);
      if (y > 0) visit(k - this.W);
      if (y < this.H - 1) visit(k + this.W);
      if (viaOk(rem)) {
        for (let other = 0; other < LAYERS.length; other++) {
          if (other !== li) visit(other * this.plane + rem);
        }
      }
    }
    return seen;
  }
  paintEdge(bounds) {
    const { W, H } = this;
    const outline=parseSimpleOutline(routingCopperOutline({outlineSegs:this.outline,bounds}));
    if(!outline.ok){const error=new Error(outline.reason);error.code='OUTLINE_NOT_VERIFIED';throw error;}
    this.boundaryEvidence={status:'PASS',source:outline.source,scope:'routing-geometry-only'};
    const mt = this.edgeMin;
    const mv = ENG_EDGE + VIA_R + MARGIN;
    const x0 = bounds.minX + mt, x1 = bounds.maxX - mt, y0 = bounds.minY + mt, y1 = bounds.maxY - mt;
    const v0 = bounds.minX + mv, v1 = bounds.maxX - mv, u0 = bounds.minY + mv, u1 = bounds.maxY - mv;
    for (let j = 0; j < H; j++) {
      const wy = this.wy(j);
      for (let i = 0; i < W; i++) {
        const wx = this.wx(i);
        const inset=outline.rectangular?Infinity:outlinePointInset(outline,wx,wy);
        const blockedTrack=wx<x0||wx>x1||wy<y0||wy>y1||inset<mt+1;
        const blockedVia=wx<v0||wx>v1||wy<u0||wy>u1||inset<mv;
        for(let li=0;li<LAYERS.length;li++){
          const idx=li*this.plane+j*W+i;
          if(blockedTrack)this.blkT[idx]=1;
          if(blockedVia)this.blkV[idx]=1;
        }
      }
    }
    void v0;
/* 沿板边 3mil 走廊（近边斜切残留） */
    const R = this.edgeMin + 1;
    for (const s of this.outline) {
      const i0 = Math.max(0, this.gx(Math.min(s.x1, s.x2) - R)), i1 = Math.min(W - 1, this.gx(Math.max(s.x1, s.x2) + R));
      const j0 = Math.max(0, this.gy(Math.min(s.y1, s.y2) - R)), j1 = Math.min(H - 1, this.gy(Math.max(s.y1, s.y2) + R));
      for (let li = 0; li < LAYERS.length; li++) {
        const base = li * this.plane;
        for (let j = j0; j <= j1; j++) {
          const wy = this.wy(j);
          for (let i = i0; i <= i1; i++) {
            const d = distPtSeg(this.wx(i), wy, s.x1, s.y1, s.x2, s.y2);
            if (d < R) this.blkT[base + j * W + i] = 1;
          }
        }
      }
    }
  }
}

function routeTurnPenalty(value) {
  // Heading search is opt-in until obstacle-heavy benchmarks justify its cost.
  const penalty = value ?? 0;
  if (!Number.isInteger(penalty) || penalty < 0 || penalty > 1000) throw new Error('turnPenalty须为0..1000整数');
  return penalty;
}

/* Heading states are allocated only where searched, never as nine full-board arrays. */
function headingPath(bd, srcKeys, tgtKeys, allow, nid, turnPenalty) {
  const { W, H, plane, N } = bd;
  if (!(bfs._dist instanceof Float64Array) || bfs._dist.length !== N) bfs._dist = new Float64Array(N);
  bfs._prev = null;
  const cellCost = bfs._dist;
  cellCost.fill(-1);
  const directions = bd.octilinear ? [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]
    : [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const none = directions.length, headings = none + 1, scale = bd.octilinear ? 10 : 1;
  const stats = bfs._lastSearch = { mode: 'cell-heading', turnPenalty, headings, recordedStates: 0,
    expandedStates: 0, allocatedStateSlots: 0, allocatedStateBytes: 0 };
  const pageSize = 256, pages = new Map();
  const pageAt = state => pages.get(Math.floor(state / pageSize));
  const stateCost = state => pageAt(state)?.cost[state % pageSize] ?? Infinity;
  const setState = (state, cost, previous) => {
    const pageKey = Math.floor(state / pageSize), index = state % pageSize;
    let page = pages.get(pageKey);
    if (!page) {
      page = { cost: new Float64Array(pageSize).fill(Infinity), previous: new Float64Array(pageSize) };
      pages.set(pageKey, page);
      stats.allocatedStateSlots += pageSize;
      stats.allocatedStateBytes += pageSize * 16;
    }
    if (page.cost[index] === Infinity) stats.recordedStates++;
    page.cost[index] = cost; page.previous[index] = previous;
  };
  let minX = W, minY = H, maxX = 0, maxY = 0;
  for (const k of tgtKeys) {
    const rem = k % plane, x = rem % W, y = Math.floor(rem / W);
    minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  }
  if (!tgtKeys.size) return null;
  // Ignore turns and layers: this geometric lower bound remains admissible.
  const heuristic = k => {
    const rem = k % plane, x = rem % W, y = Math.floor(rem / W);
    const dx = Math.max(0, minX - x, x - maxX), dy = Math.max(0, minY - y, y - maxY);
    return bd.octilinear ? 10 * Math.max(dx, dy) + 4 * Math.min(dx, dy) : dx + dy;
  };
  const buckets = [];
  let maxPriority = 0;
  // Equal-f states favor greater progress, without changing the A* lower bound.
  const enqueue = (state, cost, priority) => {
    const bucket = buckets[priority] ??= { states: [], costs: [] };
    let child = bucket.states.length;
    while (child > 0) {
      const parent = (child - 1) >> 1;
      if (bucket.costs[parent] >= cost) break;
      bucket.states[child] = bucket.states[parent]; bucket.costs[child] = bucket.costs[parent]; child = parent;
    }
    bucket.states[child] = state; bucket.costs[child] = cost;
  };
  const pop = bucket => {
    const first = bucket.states[0], lastState = bucket.states.pop(), lastCost = bucket.costs.pop();
    if (!bucket.states.length) return first;
    let parent = 0;
    while (parent * 2 + 1 < bucket.states.length) {
      let child = parent * 2 + 1;
      if (child + 1 < bucket.states.length && bucket.costs[child + 1] > bucket.costs[child]) child++;
      if (bucket.costs[child] <= lastCost) break;
      bucket.states[parent] = bucket.states[child]; bucket.costs[parent] = bucket.costs[child]; parent = child;
    }
    bucket.states[parent] = lastState; bucket.costs[parent] = lastCost;
    return first;
  };
  const push = (k, heading, cost, previous) => {
    // Any other heading can save at most one turn at this cell.
    if (cellCost[k] >= 0 && cost > cellCost[k] + turnPenalty) return;
    const state = k * headings + heading;
    if (stateCost(state) <= cost) return;
    setState(state, cost, previous);
    if (cellCost[k] < 0 || cost < cellCost[k]) cellCost[k] = cost;
    const priority = cost + heuristic(k);
    enqueue(state, cost, priority);
    maxPriority = Math.max(maxPriority, priority);
  };
  for (const k of srcKeys) if (bd.canRoute(k, nid) && allow(k)) push(k, none, 0, -1);
  for (let priority = 0; priority <= maxPriority; priority++) {
    if ((priority & 127) === 0) assertRouteBudget(bd.deadlineMs);
    const bucket = buckets[priority];
    if (!bucket) continue;
    let visits = 0;
    while (bucket.states.length) {
      if ((visits++ & 4095) === 0) assertRouteBudget(bd.deadlineMs);
      const state = pop(bucket), k = Math.floor(state / headings), heading = state % headings;
      const traveled = stateCost(state);
      if (traveled + heuristic(k) !== priority || traveled > cellCost[k] + turnPenalty) continue;
      stats.expandedStates++;
      if (tgtKeys.has(k) && !srcKeys.has(k)) {
        assertRouteBudget(bd.deadlineMs);
        const result = [];
        for (let at = state; at !== -1; at = pageAt(at).previous[at % pageSize]) result.push(Math.floor(at / headings));
        stats.cost = traveled;
        return result.reverse();
      }
      const li = Math.floor(k / plane), rem = k - li * plane, x = rem % W, y = Math.floor(rem / W);
      for (const [nextHeading, [sx, sy]] of directions.entries()) {
        const nx = x + sx, ny = y + sy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const nk = li * plane + ny * W + nx;
        let cost = (allow.stepCost ? allow.stepCost(nk) : 1) * (sx && sy ? 14 : scale);
        if (heading !== none && heading !== nextHeading) cost += turnPenalty;
        if (bd.preferredDirections) {
          const horizontal = LAYERS[li] === 2, vertical = LAYERS[li] === 16;
          if (horizontal && sy || vertical && sx) cost += bd.octilinear ? 10 : 1;
          if (LAYERS[li] === 1) cost += bd.octilinear ? 5 : 1;
        }
        if (!bd.canRoute(nk, nid) || !allow(nk)) continue;
        if (sx && sy && (!allow(li * plane + y * W + nx) || !allow(li * plane + ny * W + x))
          && !bd.diagonalFits?.(k, nk, nid)) continue;
        push(nk, nextHeading, traveled + cost, state);
      }
      for (let layer = 0; layer < LAYERS.length; layer++) {
        if (layer === li) continue;
        const nk = layer * plane + rem, existing = bd.existingViaNets?.get(rem) === nid;
        let viaOk = true;
        for (let other = 0; other < LAYERS.length && viaOk && !existing; other++) {
          const kk = other * plane + rem, owner = bd.zPvOwn[kk];
          if (bd.blkV[kk] !== 0 || owner !== 0 && owner !== nid) viaOk = false;
        }
        if (!viaOk && !bd.newViaFits?.(rem, nid)) continue;
        if (!bd.canRoute(nk, nid) || !allow(nk)) continue;
        // A via separates planar bends, so the new layer starts without a heading.
        push(nk, none, traveled + (existing ? 1 : 12 * scale), state);
      }
    }
    buckets[priority] = null;
  }
  assertRouteBudget(bd.deadlineMs);
  return null;
}

/* ---- A* 路径搜索：目标包围盒的无障碍距离是可采纳下界；返回 key 数组或 null ---- */
function bfs(bd, srcKeys, tgtKeys, allow, nid) {
  assertRouteBudget(bd.deadlineMs);
  const turnPenalty = routeTurnPenalty(bd.turnPenalty);
  if (turnPenalty) return headingPath(bd, srcKeys, tgtKeys, allow, nid, turnPenalty);
  const { W, H, plane, N } = bd;
  if (!(bfs._prev instanceof Int32Array) || bfs._prev.length !== N) bfs._prev = new Int32Array(N);
  if (!(bfs._dist instanceof Int32Array) || bfs._dist.length !== N) bfs._dist = new Int32Array(N);
  bfs._lastSearch = { mode: 'cell', turnPenalty: 0 };
  const prev = bfs._prev, dist = bfs._dist;
  dist.fill(-1);
  const scale = bd.octilinear ? 10 : 1, VIA_COST = 12 * scale;
  const directions = bd.octilinear ? [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]
    : [[1, 0], [-1, 0], [0, 1], [0, -1]];
  let minX=W,minY=H,maxX=0,maxY=0;
  for(const k of tgtKeys){const rem=k%plane,x=rem%W,y=(rem/W)|0;minX=Math.min(minX,x);maxX=Math.max(maxX,x);minY=Math.min(minY,y);maxY=Math.max(maxY,y);}
  if(!tgtKeys.size)return null;
  const heuristic=k=>{const rem=k%plane,x=rem%W,y=(rem/W)|0,dx=Math.max(0,minX-x,x-maxX),dy=Math.max(0,minY-y,y-maxY);
    return bd.octilinear?10*Math.max(dx,dy)+4*Math.min(dx,dy):dx+dy;};
  const buckets = [];
  let maxD = 0;
  const push = (k, d, from) => {
    if (dist[k] !== -1 && dist[k] <= d) return;
    dist[k] = d; prev[k] = from;
    const priority=d+heuristic(k);
    if (!buckets[priority]) buckets[priority] = [];
    buckets[priority].push(k);
    if (priority > maxD) maxD = priority;
  };
  for (const k of srcKeys) if (bd.canRoute(k, nid) && allow(k)) push(k, 0, -1);
  for (let d = 0; d <= maxD; d++) {
    if((d&127)===0 && Date.now()>bd.deadlineMs){const e=new Error('布线路径搜索超过时间预算');e.code='ROUTE_TIME_BUDGET';throw e;}
    const bk = buckets[d];
    if (!bk) continue;
    for (let bi = 0; bi < bk.length; bi++) {
      if((bi&4095)===0 && Date.now()>bd.deadlineMs){const e=new Error('布线路径搜索超过时间预算');e.code='ROUTE_TIME_BUDGET';throw e;}
      const k = bk[bi];
      const traveled=dist[k];
      if (traveled+heuristic(k) !== d) continue;  // 已被更短路取代
      if (tgtKeys.has(k) && !srcKeys.has(k)) {
        const path = [];
        let c = k;
        while (c !== -1) { path.push(c); c = prev[c]; }
        return path.reverse();
      }
      const li = (k / plane) | 0;
      const rem = k - li * plane;
      const x = rem % W, y = (rem / W) | 0;
      for (const [sx, sy] of directions) {
        const nx = x + sx, ny = y + sy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const nk = li * plane + ny * W + nx;
        let cost = (allow.stepCost ? allow.stepCost(nk) : 1) * (sx && sy ? 14 : scale);
        if(bd.preferredDirections){
          const horizontal=LAYERS[li]===2,vertical=LAYERS[li]===16;
          if(horizontal&&sy || vertical&&sx)cost+=bd.octilinear?10:1;
          if(LAYERS[li]===1)cost+=bd.octilinear?5:1;
        }
        if (dist[nk] !== -1 && dist[nk] <= traveled + cost) continue;
        if (!bd.canRoute(nk, nid) || !allow(nk)) continue;
        if (sx && sy && (!allow(li * plane + y * W + nx) || !allow(li * plane + ny * W + x))
          && !bd.diagonalFits?.(k, nk, nid)) continue;
        push(nk, traveled + cost, k);
      }
      for (let l2 = 0; l2 < LAYERS.length; l2++) {
        if (l2 === li) continue;
        const nk = l2 * plane + rem;
        const existing = bd.existingViaNets?.get(rem) === nid;
        const viaCost = existing ? 1 : VIA_COST;
        if (dist[nk] !== -1 && dist[nk] <= traveled + viaCost) continue;
/* 到通孔跨全层：4 层的 zV / zPvOwn 都必须干净（此前只查目标层 → 过孔压他层线 = line-via 297 根因） */
        // 已存在的同网镀铜孔是电气跨层入口，不是一次新的钻孔操作。
        let viaOk = true;
        for (let l3 = 0; l3 < LAYERS.length && viaOk && !existing; l3++) {
          const kk = l3 * plane + rem;
          const zv = bd.zPvOwn[kk];
          if (bd.blkV[kk] !== 0) viaOk = false;
          else if (zv !== 0 && zv !== nid) viaOk = false;
        }
        if (!viaOk && !bd.newViaFits?.(rem, nid)) continue;
        if (!bd.canRoute(nk, nid) || !allow(nk)) continue;
        push(nk, traveled + viaCost, k);
      }
    }
    buckets[d] = null;
  }
  return null;
}

/* ---- 主入口 ---- */
export function pcbRoute({ pads, nets, outlineSegs, bounds, dpPairs = [], slots = [], initialCopper = null, orderSeed = 0, progressFile = null, onCheckpoint = null, groundLayer = 15, groundNet = 'GND', octilinear = false, protectedNets = [], copperLayers = 4, reserved = [], neckExceptions = {}, netWidths = {}, defaultWidthMil = TRK_W, maxRepairRounds = 12, deadlineMs = Infinity, routeKeepouts = [],gridMil=1,obstacleLines=[],obstacleVias=[],routingWidthOrder='descending',preferredDirections=false,priorityNets=[],routeFirstNets=[],turnPenalty }) {
  const t0 = Date.now();
  turnPenalty = routeTurnPenalty(turnPenalty);
  if(![2,4].includes(copperLayers))throw new Error('布线仅支持2/4铜层');
  if(!Number.isFinite(defaultWidthMil)||defaultWidthMil<pcbRules.trackMin||defaultWidthMil>pcbRules.trackMax)throw new Error('默认线宽超出项目物理规则');
  const widthOf=name=>netWidths[name]??defaultWidthMil;
  if(!['ascending','descending'].includes(routingWidthOrder))throw new Error('未知线宽排序策略');
  const widthOrder=(a,b)=>(widthOf(b.name)-widthOf(a.name))*(routingWidthOrder==='ascending'?-1:1);
  for(const [net,width] of Object.entries(netWidths))if(!nets.some(n=>n.name===net)||!Number.isFinite(width)||width<pcbRules.trackMin||width>pcbRules.trackMax)throw new Error('网络目标线宽无效: '+net);
  if(!Array.isArray(priorityNets)||priorityNets.some(n=>!nets.some(q=>q.name===n)))throw Error('优先连接网络须引用实际网络');
  if(!Array.isArray(routeFirstNets)||new Set(routeFirstNets).size!==routeFirstNets.length||routeFirstNets.some(n=>!nets.some(q=>q.name===n)))throw Error('首布网络须唯一引用实际网络');
  const firstRank=n=>{const i=routeFirstNets.indexOf(n);return i<0?routeFirstNets.length:i;},firstOrder=(a,b)=>firstRank(a.name)-firstRank(b.name);
  const failureScore=failed=>routeFailureScore(failed,nets,{priorityNets});
  if(!Number.isInteger(maxRepairRounds)||maxRepairRounds<0||maxRepairRounds>12)throw new Error('maxRepairRounds须为0..12');
  pads=pads.map(p=>({...p})); // 搜索标记不能写回调用者几何。
  /* 只在板子真实存在的铜层上布线：2 层板只有 TOP(1)/BOTTOM(2)，内层 15/16 不出 Gerber、
     EDA 也不把它们算作连接（STM32 2 层板实测 465 段落在内层 2 → 57 条 Connection Error）。 */
  const usableLayers = copperLayers >= 4 ? null
    : new Set(LAYERS.filter((l) => l === 1 || (copperLayers >= 2 && l === 2)).map((l) => LI.get(l)));
  let bd;
  const netId = new Map();
  nets.forEach((n, i) => netId.set(n.name, i + 1));
  /* 预留区（如细间距地脚的扇出走廊）涂成无主禁布：信号走线和过孔都绕开。
     阶段 05 一直在传 reserved，但此前这里不接收、被静默丢弃（STM32 板 U1 的 4 个地脚扇出全部失败）。 */
  const paintReserved = (board) => {
    for (const r of reserved) board.paint({ x: r.x, y: r.y, hw: r.hw, hh: r.hh, ang: 0, shape: 'RECT' },
      [LI.get(r.layer) ?? 0], board.routeHalf+ENG_PT+MARGIN, VIA_R+6.6, null);
  };
  /* 细间距器件集合：按封装实测间距判定，不按位号 */
  const fineRefs = finePitchRefs(pads);
  let lines = [], vias = [];
  let boardRebuilds=0;
  const rebuildBoard=width=>{
    if(Date.now()>deadlineMs){const e=new Error('布线超过时间预算');e.code='ROUTE_TIME_BUDGET';throw e;}
    const b=new Board(bounds.minX,bounds.minY,bounds.maxX,bounds.maxY,outlineSegs,width,gridMil);
    b.usableLayers=usableLayers;b.octilinear=octilinear;b.deadlineMs=deadlineMs;b.preferredDirections=preferredDirections;b.turnPenalty=turnPenalty;
    b.groundLayer=LI.get(groundLayer);b.groundNetId=netId.get(groundNet);
    b.routeKeepouts=new Map([...netId].map(([name,id])=>[id,routeKeepouts.filter(k=>k.net===name)]));
    b.paintEdge(bounds);
    for(const s of slots)b.paint({x:s.x,y:s.y,hw:s.radius,hh:s.radius,ang:0,shape:'ELLIPSE'},[0,1,2,3],width/2+ENG_HH+MARGIN,VIA_R+ENG_HH+MARGIN,null);
    for(const p of pads){p._layers=p.through?[0,1,2,3]:[LI.get(p.layer)??0];b.paint(p,p._layers,width/2+ENG_PT+MARGIN,VIA_R+6.6,netId.get(p.net)||null);}
    paintReserved(b);
    b.existingViaNets=new Map([...obstacleVias,...vias,...pads.filter(p=>p.through)].filter(p=>netId.has(p.net)).map(p=>[b.gy(p.y)*b.W+b.gx(p.x),netId.get(p.net)]));
    for(const l of [...obstacleLines,...lines])b.paintSeg(l.x1,l.y1,l.x2,l.y2,LI.get(l.layer),netId.get(l.net)||-2,l.w);
    for(const v of [...obstacleVias,...vias])b.paintVia(v.x,v.y,netId.get(v.net)||-2,v.diameter,v.holeDiameter);
    boardRebuilds++;return b;
  };
  const ensureWidth=width=>{if(!bd || Math.abs(bd.routeHalf*2-width)>1e-9)bd=rebuildBoard(width);};
  ensureWidth(defaultWidthMil);
  const report = { params: { GRID:gridMil, defaultWidthMil, netWidths:Object.fromEntries(nets.map(n=>[n.name,widthOf(n.name)])), CLR, VIA_D, layers: LAYERS.filter(l=>copperLayers===4||l===1||l===2), groundLayer, rulesSha256, orderSeed,routingWidthOrder,preferredDirections,turnPenalty }, order: [], failed: [] };
/* 连接任务排序：密集逃逸优先（焊盘邻域分）→ 跨距小 → 引脚少。
   邻域窗口取 110mil：2.54mm 排针的相邻脚间距正好 100mil，原先 70mil 的窗口
   量不到排针的密集度，导致排针内侧脚被后布的网封死（2026-10-20 实测：
   同一块板 run2 48/48、run4 42/48，失败网全是 H5/H1 排针内侧脚）。
   窗口放大到 110mil 后，排针类密集目标会排到前面、先占住逃逸走廊。 */
  const NBR_WINDOW_MIL = 110;
  const nbrCnt = new Map();
  const refByKey=new Map(pads.map(p=>[p.k,p.ref]));
  for (const p of pads) { let c = 0; for (const q of pads) { if (q === p) continue; if (Math.abs(q.x - p.x) < NBR_WINDOW_MIL && Math.abs(q.y - p.y) < NBR_WINDOW_MIL) c++; } nbrCnt.set(p.k, c); }
  const tasks = nets.map(n => ({ name: n.name, keys: n.pins.map(x => x), nid: netId.get(n.name) }))
    .filter(t => t.keys.length >= 2)
    .map(t => { let d = 0; for (const k of t.keys) d = Math.max(d, nbrCnt.get(k) || 0); return { ...t, dense: d, ic: t.keys.some(k => fineRefs.has(refByKey.get(k))) ? 1 : 0 }; })
    .map(t => {
      let x1 = 1e9, y1 = 1e9, x2 = -1e9, y2 = -1e9;
      for (const k of t.keys) { const p = pads.find(q => q.k === k); if (!p) continue; if (p.x < x1) x1 = p.x; if (p.x > x2) x2 = p.x; if (p.y < y1) y1 = p.y; if (p.y > y2) y2 = p.y; }
      t.spread = Math.hypot(x2 - x1, y2 - y1);
      return t;
    })
    /* 末位用网名做稳定 tie-break：nets 数组的顺序来自焊盘遍历顺序，
       不固定住的话同一块板两次跑会得到不同的任务顺序 → 布通率随机波动。 */
    .sort((a, b) => (a.spread - b.spread) || (a.keys.length - b.keys.length)
      || String(a.name).localeCompare(String(b.name)));
  /* DP 成对排序：先手原序，mate 紧随其后并携带走廊源名 */
  const mateOf = new Map();
  for (const [pa, pb] of dpPairs) { mateOf.set(pa, pb); mateOf.set(pb, pa); }
  /* 脆弱网优先：任一焊盘落在细间距/连接器件上 → 先于大电源密集网布（空板窗口） */
  const fragile = (t) => (t.keys && t.keys.some(k => fineRefs.has(refByKey.get(k)))) ? 1 : 0;
  /* 布线优先级（从高到低）：
     ① 长跨距网 —— 要走完整板，被短线切断后无法再连（BOOT0/BOOT1 这类）；
     ② 脆弱网 —— 焊盘落在密集器件上，走廊窄；
     ③ 邻域密度高的网；
     ④ 网名做稳定 tie-break，保证任何输入顺序下任务序一致。 */
  const boardDiag = Math.hypot(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY);
  const LONG_SPAN_RATIO = 0.35;
  const isLongSpan = (t) => (t.spread || 0) > boardDiag * LONG_SPAN_RATIO;
  // Explicit, bounded fine-pitch power escapes have very few legal exits.
  // Complete their small local nets before a many-pin rail occupies that space.
  const escapeKeys=new Set(pads.filter(p=>p.anchorOnly).map(p=>p.k));
  const escapeRank=t=>t.keys.some(k=>escapeKeys.has(k))?1:0;
  const powerEscapeOrder=(a,b)=>(escapeRank(b)-escapeRank(a)) || (escapeRank(a)&&escapeRank(b)?a.keys.length-b.keys.length:0);
  const tasksFragileFirst = [...tasks].sort((a, b) =>
    firstOrder(a,b) || widthOrder(a,b) || powerEscapeOrder(a,b) || (Number(isLongSpan(b)) - Number(isLongSpan(a)))
    || (fragile(b) - fragile(a)) || ((b.dense || 0) - (a.dense || 0))
    || String(a.name).localeCompare(String(b.name)));
  const orderedTasks = [];
  const seenT = new Set();
  /* orderSeed：同一块板换一个任务顺序重试。
     为什么需要（2026-10-20 实测）：单一顺序必然卡住某些网 —— 同一块板、同一布局，
     顺序 A 卡 BOOT0/BOOT1、顺序 B 卡 OSC_IN/OSC_OUT/NRST。这是网格迷宫布线的
     固有性质（先布的网占住通道），不是缺陷。调用方跑几个种子取最优即可收敛。
     重排是确定性的（按名字哈希 + 种子），保证同种子可复现。 */
  const seedRank = (name) => {
    let h = 2166136261;
    const str = String(name);
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
    /* 种子参与混淆并做一次雪崩：只把种子拼进字符串时，短名字的相对次序不变
       （实测 seed 1/2/3 得到同一顺序），必须与种子做乘法再散列。 */
    h ^= Math.imul(orderSeed + 1, 2654435761);
    h ^= h >>> 16; h = Math.imul(h, 2246822507);
    h ^= h >>> 13; h = Math.imul(h, 3266489909); h ^= h >>> 16;
    return (h >>> 0);
  };
  if (orderSeed) {
    /* 只在【同一优先级档内】按种子换序：跨档的优先级（长跨距 → 脆弱 → 密集）
       是实测得出的有效策略，不能被种子冲掉；种子只用来打破档内的平局。 */
    tasksFragileFirst.sort((a, b) =>
      firstOrder(a,b) || widthOrder(a,b) || powerEscapeOrder(a,b) || (Number(isLongSpan(b)) - Number(isLongSpan(a)))
      || (fragile(b) - fragile(a))
      || (seedRank(a.name) - seedRank(b.name))
      || String(a.name).localeCompare(String(b.name)));
  }
  for (const t of tasksFragileFirst) {
    if (seenT.has(t.name)) continue;
    seenT.add(t.name);
    const mateName = mateOf.get(t.name);
    const mate = mateName ? tasks.find(x => x.name === mateName) : null;
    if (mate && !seenT.has(mate.name)) { orderedTasks.push({ task: t, corridor: null }, { task: mate, corridor: t.name }); seenT.add(mate.name); }
    else orderedTasks.push({ task: t, corridor: null });
  }
  report.taskOrder = orderedTasks.slice(0, 14).map(o => `${o.task.name}#${o.task.nid}${o.corridor ? '<=' + o.corridor : ''}`);
  report.groundNetId = netId.get(groundNet);
  let fanoutCells = new Map();
  let lastCheckpoint,bestCheckpoint;
  const budgetFallback=e=>{
    const partial=bestCheckpoint??lastCheckpoint??{lines:[],vias:[],report:{...report,failed:tasks.map(t=>({net:t.name,reason:'NOT_ATTEMPTED'}))}};
    return {...partial,report:{...partial.report,timedOut:true,timeoutReason:e.message,ms:Date.now()-t0,acceptance:'NOT_VERIFIED'}};
  };
  let pendingTasks=new Set(tasks.map(t=>t.name));
  let currentPhase='first-pass',currentRound=null;
  const checkpoint=(phase=currentPhase)=>{
    const failed=[...report.failed];
    for(const net of pendingTasks)if(!failed.some(f=>f.net===net))failed.push({net,reason:'NOT_ATTEMPTED'});
    lastCheckpoint={lines:lines.map(l=>({...l})),vias:vias.map(v=>({...v,diameter:v.diameter??Math.ceil(VIA_D*100)/100,holeDiameter:v.holeDiameter??Math.max(12.01,Math.ceil(VIA_HOLE*100)/100)})),
      report:structuredClone({...report,failed,checkpoint:{phase,round:currentRound,completedTasks:tasks.length-pendingTasks.size,totalTasks:tasks.length,acceptance:'NOT_VERIFIED'}})};
    if(!bestCheckpoint||compareRouteScores(failureScore(lastCheckpoint.report.failed),failureScore(bestCheckpoint.report.failed))<=0)bestCheckpoint=lastCheckpoint;
    onCheckpoint?.(lastCheckpoint);
  };
  const centerCells=p=>new Set(p._layers.map(li=>li*bd.plane+bd.gy(p.y)*bd.W+bd.gx(p.x)));
  const routeOne = (task, corridorNet) => {
    const taskWidth=widthOf(task.name);ensureWidth(taskWidth);
    const _tNet = Date.now();
    const taskPads = task.keys.map(k => pads.find(p => p.k === k));
    if (taskPads.some(p => !p)) { report.failed.push({ net: task.name, err: 'pad-missing' }); return; }
    taskPads.sort((a, b) => (nbrCnt.get(b.k) || 0) - (nbrCnt.get(a.k) || 0));
    const unconn = new Set(taskPads.map(p => p.k));
    const first = taskPads[0];
    unconn.delete(first.k);
    let tree = centerCells(first);
    for (const c of fanoutCells.get(first.k) || []) tree.add(c);
    let okPads = 1, netLines = 0, netVias = 0;
    let guard = 0;
    /* DP 走廊/扇出掩码：每条线只占实际铜层；四层均遵守最小差分间距。 */
      let corridorMask = null, fanoutMask = null, ownCells = null;
      if (corridorNet) {
        corridorMask = new Uint8Array(bd.N);
        const mateWidth=Math.max(defaultWidthMil,...lines.filter(l=>l.net===corridorNet).map(l=>l.w));
        const TOO_CLOSE=mateWidth/2+taskWidth/2+ENG_DP_GAP+MARGIN,NEAR=Math.max(26,TOO_CLOSE+12);
        for (const l of lines) {
          if (l.net !== corridorNet) continue;
          const base = LI.get(l.layer) * bd.plane;
          const r0 = Math.max(l.x1, l.x2) + NEAR, r1 = Math.min(l.x1, l.x2) - NEAR;
          const c0 = Math.max(l.y1, l.y2) + NEAR, c1 = Math.min(l.y1, l.y2) - NEAR;
          const i0 = Math.max(0, bd.gx(r1)), i1 = Math.min(bd.W - 1, bd.gx(r0));
          const j0 = Math.max(0, bd.gy(c1)), j1 = Math.min(bd.H - 1, bd.gy(c0));
          for (let j = j0; j <= j1; j++) { const wy = bd.wy(j);
            for (let i = i0; i <= i1; i++) { const rem = base + j * bd.W + i; if (corridorMask[rem] === 2) continue;
              const d = distPtSeg(bd.wx(i), wy, l.x1, l.y1, l.x2, l.y2);
              if (d < TOO_CLOSE) corridorMask[rem] = 2;
              else if (d <= NEAR && corridorMask[rem] === 0) corridorMask[rem] = 1;
            } }
        }
        for (const v of vias) {
          if (v.net !== corridorNet) continue;
          const i0 = Math.max(0, bd.gx(v.x - NEAR)), i1 = Math.min(bd.W - 1, bd.gx(v.x + NEAR));
          const j0 = Math.max(0, bd.gy(v.y - NEAR)), j1 = Math.min(bd.H - 1, bd.gy(v.y + NEAR));
          for (let li = 0; li < LAYERS.length; li++) for (let j = j0; j <= j1; j++) { const wy = bd.wy(j);
            for (let i = i0; i <= i1; i++) { const rem = li * bd.plane + j * bd.W + i; if (corridorMask[rem] === 2) continue; const d = Math.hypot(bd.wx(i) - v.x, wy - v.y); if (d < TOO_CLOSE) corridorMask[rem] = 2; else if (d <= NEAR && corridorMask[rem] === 0) corridorMask[rem] = 1; } }
        }
        ownCells = new Set();
        for (const pk of task.keys) { const pc = padCells(bd, pads.find(p => p.k === pk)); for (const c of pc) ownCells.add(c); }
        fanoutMask = new Uint8Array(bd.plane);
        for (const pk of task.keys) {
          const fp2 = pads.find(p => p.k === pk); if (!fp2) continue;
          const matePads = pads.filter(p => p.net === corridorNet);
          const R = Math.max(46, Math.min(...matePads.map(p =>
            Math.hypot(p.x - fp2.x, p.y - fp2.y) + Math.hypot(p.hw, p.hh) + NEAR)));
          const i0 = Math.max(0, bd.gx(fp2.x - R)), i1 = Math.min(bd.W - 1, bd.gx(fp2.x + R));
          const j0 = Math.max(0, bd.gy(fp2.y - R)), j1 = Math.min(bd.H - 1, bd.gy(fp2.y + R));
          for (let j = j0; j <= j1; j++) { const wy = bd.wy(j);
            for (let i = i0; i <= i1; i++) { if (Math.hypot(bd.wx(i) - fp2.x, wy - fp2.y) <= R) fanoutMask[j * bd.W + i] = 1; } }
        }
        report.corridor = { net: corridorNet, cells: [...corridorMask].reduce((a, b) => a + b, 0) };
      }
      const extraTgt = new Set();          // 逃逸 stub/孔只作“目标区”，连上才转正（防假完成）
      const stubbed = new Set();
      const stubViaTried = new Set();            // 已打 stub 的盘
      const stubCellsOf = new Map();        // pk -> [cells]
      for (const p of taskPads) if (fanoutCells.has(p.k)) {
        const cells = fanoutCells.get(p.k);
        stubCellsOf.set(p.k, cells);
        if (unconn.has(p.k)) for (const c of cells) extraTgt.add(c);
      }
      while (unconn.size && guard++ < 400) {
/* 目标 = 所有未连焊盘的可入格 */
      const tgt = new Set(extraTgt);
      for (const k of unconn) for (const c of centerCells(pads.find(p => p.k === k))) tgt.add(c);
      const dpOK = (k) => !corridorMask || corridorMask[k] !== 2 || ownCells.has(k);
      const allow = (k, isVia) => {
        if (isVia) return dpOK(k) && bd.blkV[k] === 0 && (bd.zPvOwn[k] === 0 || bd.zPvOwn[k] === task.nid);
/* 线：板边全禁 + 到孔铜区归属（自家=通，异网/重叠=禁）——自家线区不再墙死自家（U13 尾盘被自家线围死根因） */
        return bd.canRoute(k, task.nid) && dpOK(k) && bd.blkT[k] === 0 && (bd.zLineOwn[k] === 0 || bd.zLineOwn[k] === task.nid)
          && bd.ownersAt(k,true).every(owner=>owner===task.nid) && (bd.zPown[k] === 0 || bd.zPown[k] === task.nid);
      };
      // 原板只规定最小差分间距；26mil 环带是优先路径，不是额外的禁止区域。
      if (corridorMask) allow.stepCost = (k) => {
        const rem = k - ((k / bd.plane) | 0) * bd.plane;
        return corridorMask[k] === 1 || fanoutMask[rem] === 1 ? 1 : 3;
      };
      let path = bfs(bd, tree, tgt, allow, task.nid);
      findEscape: if (!path) {
/* ===== 失败盘“盘中孔”逃生：盘内沿线试放过孔 → 内层直达（QFP 封锁巷的最后手段） ===== */
        let viaPlaced = null;
        for (const pk of [...unconn]) {
          const fp2 = pads.find(p => p.k === pk);
          const cands = [[fp2.x, fp2.y]];
          const rr2 = ((fp2.ang || 0) * Math.PI) / 180;
          for (const off of [-Math.max(0, fp2.hw - 14), Math.max(0, fp2.hw - 14), -Math.max(0, fp2.hh - 14), Math.max(0, fp2.hh - 14)]) {
            if (off) cands.push([fp2.x + off * Math.cos(rr2), fp2.y + off * Math.sin(rr2)]);
          }
          for (const [vx, vy] of cands) {
if (padDist(vx, vy, fp2) > Math.min(fp2.hw, fp2.hh) - 6) continue;   // 孔须落在盘安全区内
            let ok = true;
            for (let l3 = 0; l3 < LAYERS.length && ok; l3++) {
              const i = bd.gx(vx), j = bd.gy(vy), kk = l3 * bd.plane + j * bd.W + i;
              if (bd.blkV[kk] !== 0) ok = false;
              else if (bd.zPvOwn[kk] !== 0 && bd.zPvOwn[kk] !== task.nid) ok = false;
            }
            if (ok) { viaPlaced = { pk, vx, vy }; break; }
          }
          if (viaPlaced) break;
        }
        if (viaPlaced) {
          const { pk, vx, vy } = viaPlaced;
          vias.push({ net: task.name, x: vx, y: vy });
          bd.paintVia(vx, vy, task.nid);
          const tgt2 = new Set(tgt);
          const i = bd.gx(vx), j = bd.gy(vy);
          for (let l3 = 1; l3 < LAYERS.length; l3++) tgt2.add(l3 * bd.plane + j * bd.W + i);
          const path2 = bfs(bd, tree, tgt2, allow, task.nid);
          if (path2) {
            report.viaEscapes = (report.viaEscapes || 0) + 1;
            path = path2;               // 搜索到的路径必须实际落铜，随后再判连通
            netVias++;
            const cells = [];
            for (let li = 0; li < LAYERS.length; li++) cells.push(li * bd.plane + j * bd.W + i);
            stubCellsOf.set(pk, cells);
            break findEscape;
          }
vias.pop();bd=rebuildBoard(taskWidth); // 同时撤销该孔的光栅与跨层入口，不能留下幽灵过孔。
        }
        /* ===== attempt2 尖端逃逸 v2：stub/孔只进 extraTgt（目标区），路径真正连上才转正 ===== */
        {
          let progressed = false;
          /* 阶段1：未 stub 的失败盘 → 沿长轴落 stub（可落孔则孔也进目标） */
          for (const pk of [...unconn]) {
            if (stubbed.has(pk)) continue;
            const fp2 = pads.find(p => p.k === pk);
            if (!fp2) continue;
            const rr2 = ((fp2.ang || 0) * Math.PI) / 180;
            const longH = fp2.hw >= fp2.hh;
            const ax = longH ? Math.cos(rr2) : -Math.sin(rr2);
            const ay = longH ? Math.sin(rr2) : Math.cos(rr2);
            const longHalf = Math.max(fp2.hw, fp2.hh);
            const li = fp2.through ? 0 : (LI.get(fp2.layer) ?? 0);
            let placed = false;
            for (const sgn of [1, -1]) {
              if (placed) break;
              for (const t of [4, 8, 12, 16, 22, 30, 40]) {
                const ex = fp2.x + sgn * ax * (longHalf + t), ey = fp2.y + sgn * ay * (longHalf + t);
                const steps = Math.ceil(longHalf + t);
                let ok = true;
                for (let q = 1; q <= steps && ok; q++) {
                  const cx = fp2.x + sgn * ax * q, cy = fp2.y + sgn * ay * q;
                  const ci = bd.gx(cx), cj = bd.gy(cy);
                  if (ci < 0 || cj < 0 || ci >= bd.W || cj >= bd.H) { ok = false; break; }
                  if (!allow(li * bd.plane + cj * bd.W + ci, false)) ok = false;
                }
                if (!ok) continue;
                lines.push({ net: task.name, layer: LAYERS[li], x1: fp2.x, y1: fp2.y, x2: Math.round(ex), y2: Math.round(ey), w: taskWidth });
                const nl = lines[lines.length - 1];
                nl.seq = bd.paintSeg(nl.x1, nl.y1, nl.x2, nl.y2, li, task.nid, taskWidth);
                netLines++;
                const cells = [];
                for (let q = 0; q <= steps; q++) {
                  const cx = fp2.x + sgn * ax * q, cy = fp2.y + sgn * ay * q;
                  const ck = li * bd.plane + bd.gy(cy) * bd.W + bd.gx(cx);
                  cells.push(ck); extraTgt.add(ck);
                }
                stubCellsOf.set(pk, cells);
                /* 孔级：stub 末端可落孔则孔进目标（全层） */
                let viaOkHere = true;
                const ei = bd.gx(Math.round(ex)), ej = bd.gy(Math.round(ey));
                for (let l3 = 0; l3 < LAYERS.length && viaOkHere; l3++) {
                  const kk = l3 * bd.plane + ej * bd.W + ei;
                  if (bd.blkV[kk] !== 0) viaOkHere = false;
                  else if (bd.zPvOwn[kk] !== 0 && bd.zPvOwn[kk] !== task.nid) viaOkHere = false;
                }
                if (viaOkHere) {
                  vias.push({ net: task.name, x: Math.round(ex), y: Math.round(ey) });
                  bd.paintVia(Math.round(ex), Math.round(ey), task.nid);
                  netVias++;
                  for (let l3 = 0; l3 < LAYERS.length; l3++) {
                    const cell = l3 * bd.plane + ej * bd.W + ei;
                    extraTgt.add(cell); cells.push(cell);
                  }
                }
                stubbed.add(pk);
                report.tipEscapes = (report.tipEscapes || 0) + 1;
                placed = true; progressed = true;
              }
            }
          }
          if (progressed) continue;   // 回到 while：以 stub/孔为目标重试 BFS
          /* 阶段2：全部已 stub 仍不通 → 对 stub 末端补孔（内层直出）再试一轮 */
          if (unconn.size && [...unconn].every(pk => stubbed.has(pk))) {
            for (const pk of [...unconn]) {
              const cells = stubCellsOf.get(pk); if (!cells || !cells.length) continue;
              const last = cells[cells.length - 1];
              const li2 = (last / bd.plane) | 0; const rem2 = last - li2 * bd.plane;
              const ex = bd.wx(rem2 % bd.W), ey = bd.wy((rem2 / bd.W) | 0);
              if (stubViaTried.has(pk)) continue;
              let viaOkHere = true;
              for (let l3 = 0; l3 < LAYERS.length && viaOkHere; l3++) {
                const kk = l3 * bd.plane + bd.gy(ey) * bd.W + bd.gx(ex);
                if (bd.blkV[kk] !== 0) viaOkHere = false;
                else if (bd.zPvOwn[kk] !== 0 && bd.zPvOwn[kk] !== task.nid) viaOkHere = false;
              }
              if (!viaOkHere) continue;
              vias.push({ net: task.name, x: ex, y: ey });
              bd.paintVia(ex, ey, task.nid);
              netVias++;
              for (let l3 = 0; l3 < LAYERS.length; l3++) {
                const cell = l3 * bd.plane + bd.gy(ey) * bd.W + bd.gx(ex);
                extraTgt.add(cell); cells.push(cell);
              }
              stubViaTried.add(pk);
              progressed = true;
            }
            if (progressed) continue;
          }
        }
        report.failed.push({ net: task.name, left: [...unconn],source:{pad:first.k,x:first.x,y:first.y,through:first.through,layer:first.layer,cells:[...centerCells(first)].map(c=>({layer:LAYERS[Math.floor(c/bd.plane)],allowed:allow(c,false),lineOwner:bd.zLineOwn[c],padOwner:bd.zPown[c]}))},blockedPads:[...unconn].map(k=>{
          const p=pads.find(q=>q.k===k),c=[...centerCells(p)][0];
          return {pad:k,x:p.x,y:p.y,layer:p.layer,centerAllowed:allow(c,false),padOwners:bd.ownersAt(c,true),lineOwner:bd.zLineOwn[c],
            nearbyLines:[...obstacleLines,...lines].filter(l=>l.net!==task.name&&l.layer===p.layer&&distPtSeg(p.x,p.y,l.x1,l.y1,l.x2,l.y2)<Math.hypot(p.hw,p.hh)+60).map(l=>({net:l.net,x1:l.x1,y1:l.y1,x2:l.x2,y2:l.y2,w:l.w}))};
        }) });
        { const arr = [...tgt]; let pushed = 0; for (const c of arr) if (bfs._dist && bfs._dist[c] !== -1) pushed++; report.tgtPushed = `${pushed}/${arr.length}`; }
        /* 失败取证：对未连盘的 tgt 格逐个计算 allow 否决原因 */
        if (!report.deniedProbe && unconn.size) {
          const kk = [...unconn][0];
          const pc = padCells(bd, pads.find(p => p.k === kk));
          const dbg = [];
          for (const c of pc) {
            const li = (c / bd.plane) | 0, rem = c - li * bd.plane, ci = rem % bd.W, cj = (rem / bd.W) | 0;
            const zT = bd.blkT[c], zL = bd.zLineOwn[c], zP = bd.zPown[c], inTree = tree.has(c);
            dbg.push({ cell: [bd.wx(ci), bd.wy(cj)], li, zT, zL, zP, inTree, allowRes: allow(c) });
            if (dbg.length >= 8) break;
          }
          report.deniedProbe = { net: task.name, pad: kk, nid: task.nid, tgtSize: pc.size, dbg };
        }
        break;
      }
      /* 落铜 */
      const segs = pathToSegs(path, bd);
      report.pathCells = report.pathCells || [];
      report.pathCells.push({ net: task.name, n: path.length, cells: path.slice(0, 400) });
/* 断言：本次落铜线段上的每个格必须 allow 通过（blk0 或 own==自家）——违规=顺序/映射 bug 取证 */
      for (const sg of segs) {
        if (sg.type === 'via') continue;
        for (const c of path) {
          const li = (c / bd.plane) | 0, rem = c - li * bd.plane, ci = rem % bd.W, cj = (rem / bd.W) | 0;
          if (li !== sg.li) continue;
          const wi = bd.wx(ci), wj = bd.wy(cj);
          if (Math.min(sg.i1, sg.i2) <= wi && wi <= Math.max(sg.i1, sg.i2) && Math.min(sg.j1, sg.j2) <= wj && wj <= Math.max(sg.j1, sg.j2)) {
            const idx = li * bd.plane + cj * bd.W + ci;
            const zo = bd.zPown[idx];
            if (bd.blkT[idx] === 1 && bd.own.get(idx) !== task.nid && !(zo === task.nid)) {
              report.anomaly = report.anomaly || [];
              if (report.anomaly.length < 10) report.anomaly.push({ net: task.name, nid: task.nid, cell: [wi, wj], own: bd.own.get(idx) });
            }
          }
        }
      }
      for (const s of segs) {
        if (s.type === 'via') {
          const x = bd.wx(s.i), y = bd.wy(s.j);
          if([...vias,...pads.filter(p=>p.through)].some(p=>p.net===task.name && Math.hypot(p.x-x,p.y-y)<.01))continue;
          vias.push({ net: task.name, x, y });
          bd.paintVia(x, y, task.nid);
          netVias++;
        } else {
          const layer = LAYERS[s.li];
          const x1 = bd.wx(s.i1), y1 = bd.wy(s.j1), x2 = bd.wx(s.i2), y2 = bd.wy(s.j2);
          lines.push({ net: task.name, layer, x1, y1, x2, y2, w: taskWidth });
          lines[lines.length - 1].seq = bd.paintSeg(x1, y1, x2, y2, s.li, task.nid, taskWidth);
          netLines++;
        }
      }
/* 命中判定：路径铜箔只要碰到未连盘的任一格即连通（endK 计数会漏“穿盘而过”→ 盘格全入 tree 后永无法再终止，U13:34 假失败根因） */
      for (const c of path) tree.add(c);
      for (const k of [...unconn]) {
        const cells = padCells(bd, pads.find(p => p.k === k));
        let hit = false;
        for (const c of cells) if (tree.has(c)) { hit = true; break; }
        if (!hit) { const sc = stubCellsOf.get(k); if (sc) for (const c of sc) if (tree.has(c)) { hit = true; break; } }
        if (hit) { unconn.delete(k); okPads++; for (const c of centerCells(pads.find(p=>p.k===k))) tree.add(c); }
      }
    }
    report.order.push({ net: task.name, phase:currentPhase,round:currentRound,widthMil:taskWidth, pads: taskPads.length, ok: okPads, lines: netLines, vias: netVias, ms: Date.now() - _tNet, failedLeft: unconn.size });
    { const last = report.order[report.order.length - 1];
      console.log(`    [net ${report.order.length}] ${last.net} ok=${last.ok}/${last.pads} L${last.lines} V${last.vias} ${last.ms}ms left=${last.failedLeft} esc=${report.tipEscapes || 0}`);
      if (progressFile) fs.appendFileSync(progressFile, JSON.stringify(last) + '\n');
    }
    pendingTasks.delete(task.name);checkpoint();
  };
  try {
  if (initialCopper) {
    lines = initialCopper.lines.map(l => ({ ...l }));
    vias = initialCopper.vias.map(v => ({ ...v }));
    const displaced = new Set(lines.filter(l => l.layer === groundLayer && l.net !== groundNet || !LAYERS.includes(l.layer)
      || usableLayers && !usableLayers.has(LI.get(l.layer))).map(l => l.net));
    /* A signed neck exception is not a hidden narrowing: verify the full physical scope before retaining it. */
    const neckAllowed=l=>{
      if(!(l.w<widthOf(l.net)-.005))return true;
      return (neckExceptions[l.net]||[]).some(e=>{
        const pad=pads.find(p=>p.net===l.net&&(p.k===e.pad||p.ref+'.'+p.num===e.pad)&&(p.through||p.layer===l.layer));
        return pad&&Number(e.layer)===Number(l.layer)&&l.w>=e.minWidthMil-.005&&
          Math.hypot(l.x2-l.x1,l.y2-l.y1)<=e.maxLengthMil+1e-6&&
          Math.max(Math.hypot(l.x2-pad.x,l.y2-pad.y),Math.hypot(l.x1-pad.x,l.y1-pad.y))<=e.maxDistanceMil+.005;
      });
    };
    const narrow=new Set(lines.filter(l=>!neckAllowed(l)).map(l=>l.net));
    for(const net of narrow)displaced.add(net);
    for (const net of [...displaced]) if (mateOf.has(net)) displaced.add(mateOf.get(net));
    if([...displaced].some(n=>protectedNets.includes(n)))throw new Error('保留网络的已有铜箔不满足层/线宽要求，不能静默拆除');
    lines = lines.filter(l => !displaced.has(l.net)); vias = vias.filter(v => !displaced.has(v.net));
    for (const l of lines) bd.paintSeg(l.x1, l.y1, l.x2, l.y2, LI.get(l.layer), netId.get(l.net), l.w);
    for (const v of vias) bd.paintVia(v.x, v.y, netId.get(v.net),v.diameter,v.holeDiameter);
    const taskKeys=new Set(tasks.flatMap(t=>t.keys)),activeNames=new Set(tasks.map(t=>t.name));
    // Fixed seed copper is painted as an obstacle during resumed searches, but
    // remains real same-net copper. Include it in the initial connectivity
    // proof; otherwise a retained trunk attached through a fixed neck looks cut.
    // Physical pads are conductor nodes even when an escape target has replaced
    // their task key. Two retained entries can join inside one real pad without
    // meeting each other's centerlines or the virtual exit coordinate.
    const initialBroken=brokenSignalNets({pads:pads.filter(p=>activeNames.has(p.net)),lines:[...obstacleLines,...lines],vias:[...obstacleVias,...vias]},{isGround:n=>!activeNames.has(n),copperLayers});
    const disconnected=new Set(initialBroken.map(n=>n.net));
    if([...disconnected].some(n=>protectedNets.includes(n)))throw new Error('保留网络的已有铜箔并未实际连通，不能按存在走线推定完成: '+JSON.stringify(initialBroken.filter(n=>protectedNets.includes(n.net))));
    report.failed = [...new Set([...disconnected,...displaced])].map(net => ({ net }));
    report.resumeConnectivity={broken:initialBroken,claimedFailed:initialCopper.failed||[],fixedLines:obstacleLines.length,fixedVias:obstacleVias.length,scope:'Task-pad graph including fixed seed copper; final assessment still checks original physical pads and copper'};
    report.groundLayerDisplaced = [...displaced];
    report.widthDisplaced=[...narrow];
    report.resumed = true;
    /* t37 电源先行：预置铜里没有的网照常首布（信号绕先手电源）；预置网与被移网交给救援轮 */
    const preplacedNets = new Set([...initialCopper.lines.map(l => l.net), ...initialCopper.vias.map(v => v.net)]);
    const pending = orderedTasks.filter(({ task }) => (!preplacedNets.has(task.name)||disconnected.has(task.name)) && !displaced.has(task.name) && !protectedNets.includes(task.name));
    pendingTasks=new Set(pending.map(o=>o.task.name));
    for (const { task, corridor } of pending) {report.failed=report.failed.filter(f=>f.net!==task.name);routeOne(task,corridor);}
    report.preplaced = { nets: preplacedNets.size, routedNow: pending.length };
  } else {
    for (const { task, corridor } of orderedTasks) routeOne(task, corridor);
  }
/* ===== 失败网救援轮（≤4）：异网线占用 → 拔占巷网 → 重建盘面 → 先布失败网+被拔网 ===== */
  /* ===== 失败网救援轮 v3（t14 attempt2 · 外科式）：口袋泛洪归因 → 精确拆线（含失败网旧铜自清）→ 失败先布 → 最优态快照 ===== */
  const nameOfNid = (id) => { for (const [n, i] of netId) if (i === id) return n; return null; };
  const padCellList = (p) => {
    const out = [];
    const reach = Math.hypot(p.hw, p.hh) + 2;
    const i0 = Math.max(0, bd.gx(p.x - reach)), i1 = Math.min(bd.W - 1, bd.gx(p.x + reach));
    const j0 = Math.max(0, bd.gy(p.y - reach)), j1 = Math.min(bd.H - 1, bd.gy(p.y + reach));
    for (const li of p._layers) { const base = li * bd.plane;
      for (let jj = j0; jj <= j1; jj++) { const wy = bd.wy(jj);
        for (let i = i0; i <= i1; i++) { if (padDist(bd.wx(i), wy, p) <= 0) out.push(base + jj * bd.W + i); } } }
    return out;
  };
  /* 泛洪：从 seedPad 细胞出发（含过孔跨层），返回 Uint8（1=可达）；patch13: nkWalls 收集前沿墙线网计数（中路墙归因） */
  const floodR = (seedPad, own, nkWalls) => {
    return bd.reachableFrom(padCellList(seedPad), own, nkWalls);
  };
  let bestState = { lines: [...lines], vias: [...vias], failed: structuredClone(report.failed) };
  /* t37 F1/F4：跨轮解保留——每轮记录"已解网"的铜箔快照，收尾做单调合并，救援轮震荡不再丢解 */
  const solvedCopper = new Map();
  const captureSolved = () => {
    const failedSet = new Set(report.failed.map(f => f.net));
    for (const t of tasks) {
      if (failedSet.has(t.name) || solvedCopper.has(t.name)) continue;
      solvedCopper.set(t.name, { lines: lines.filter(l => l.net === t.name).map(l => ({ ...l })),
        vias: vias.filter(v => v.net === t.name).map(v => ({ ...v })) });
    }
  };
  captureSolved();
  const failures = new Map();
  /* t37 F4 单调收敛：bestState+跨轮合并=单调语义。锁网（解出即冻结）经 v3 实测反而恶化连通
     （15 未连 vs 不锁 6-7）：冻结网占道后失败网无空间可退。锁网保留为高阈值可选（默认不冻结）。 */
  const solveStreak = new Map();
  const LOCK_STREAK = 99;   // 实测 2 轮冻结有害，默认关闭；如需启用调回 2~3
  let stallCount = 0, previousFailureScore = failureScore(report.failed);
  for (let rr = 0; rr < maxRepairRounds && report.failed.length; rr++) {
    const _tRr = Date.now();
    const failSet = new Set(report.failed.map(f => f.net));
    for (const name of failSet) failures.set(name, (failures.get(name) || 0) + 1);
    for (const t of tasks) solveStreak.set(t.name, failSet.has(t.name) ? 0 : (solveStreak.get(t.name) || 0) + 1);
    const locked = new Set([...solveStreak].filter(([n, s]) => s >= LOCK_STREAK && !failSet.has(n)).map(([n]) => n));
    const explore = stallCount >= 2;
    if (explore) stallCount = 0;
    const addRip = (nm, votes) => {
      if (!nm || protectedNets.includes(nm)) return;
      if (!explore && locked.has(nm)) return;                       // 已解网锁定（单调）
      ripNets.add(nm); wallVotes.set(nm, (wallVotes.get(nm) || 0) + votes);
    };
    console.log(`  [rescue #${rr}] failed=${report.failed.length}: ${[...failSet].join(',').slice(0, 220)}`);
    const ripNets = new Set();
    for (const net of failSet) {
      const mate = mateOf.get(net);
      if (mate) ripNets.add(mate);          // 差分对一起重布，避免锁死在失败 mate 的走廊中
    }
    const wallVotes = new Map();
    const padwalled = [];
    const walledPadKeys = new Set();   // t37 F1：泛洪判围焊盘 → 显式轴向逃逸对象
    for (const f of report.failed) {
      if (protectedNets.includes(f.net)) continue;
      ensureWidth(widthOf(f.net));
      ripNets.add(f.net);                       // 失败网旧铜自清（陈旧 stub 防自堵）
      const task = tasks.find(t => t.name === f.net);
      if (!task) continue;
      const own = task.nid;
      const tp = task.keys.map(k => pads.find(p => p.k === k)).filter(Boolean);
      if (tp.length < 2) continue;
      const walls = new Map();
      if(tasks.length>32){
        // Routing already identified disconnected targets. Diagnose each pad's
        // local pocket rather than flooding the entire multi-million-cell board
        // once per pin before any repair can start.
        const pocketWalls=new Map();
        for(const p of tp){walledPadKeys.add(p.k);bd.reachableFrom(padCellList(p),own,pocketWalls,{x:p.x,y:p.y,radius:160});}
        const ranked=[...pocketWalls.entries()].map(([id,votes])=>[nameOfNid(id),votes]).filter(([name])=>name&&name!==f.net&&!failSet.has(name)).sort((a,b)=>b[1]-a[1]).slice(0,8);
        for(const [name,votes]of ranked)addRip(name,votes);
        if(!ranked.length)padwalled.push(...tp.map(p=>`${f.net}@${p.k}`));
        continue;
      }
      const R = floodR(tp[0], own, walls);
      const unreach = [];
      for (let idx = 1; idx < tp.length; idx++) { const p = tp[idx]; if (!padCellList(p).some(c => R[c] === 1)) unreach.push(p); }
      for (const p of unreach) walledPadKeys.add(p.k);
      if (unreach.length === tp.length - 1) walledPadKeys.add(tp[0].k);   // 一头都够不着 → 源头同样被围
      if (unreach.length) {
        // 从未达焊盘的口袋看阻挡，避免整板长线的票数淹没局部出口。
        const pocketWalls = new Map();
        const pocketSeen = new Set();
        for (const p of unreach) {
          const cells = padCellList(p);
          if (cells.some(c => pocketSeen.has(c))) continue;
          const pocket = floodR(p, own, pocketWalls);
          for (const q of unreach) for (const c of padCellList(q)) if (pocket[c]) pocketSeen.add(c);
        }
        /* patch13b 前沿归因：排除失败网互投（它们已在 ripNets 自清），只取外部墙 Top-8（票数降序） */
        const ranked = [...pocketWalls.entries()].map(e => [nameOfNid(e[0]), e[1]]).filter(e => e[0] && !failSet.has(e[0]) && e[0] !== f.net).sort((a, b) => b[1] - a[1]).slice(0, 8);
        if (!ranked.length) { for (const p of unreach) padwalled.push(`${f.net}@${p.k}`); }
        else for (const e of ranked) addRip(e[0], e[1]);
      }
    }
    /* ★ t57 B1-a 救援拓扑保守化（用户拍板"最快方案"）：外部拆网只取【泛洪归因】阻挡网且每轮 ≤8 条；
       失败网自清+优先重布；不再整网 rip-up 30~40。与已测有害的"锁网冻结"不同：这是限拆+归因。 */
    {
      const ext = [...ripNets].filter(n => !failSet.has(n)).sort((a, b) => (wallVotes.get(b) || 0) - (wallVotes.get(a) || 0));
      for (const n of ext.slice(8)) ripNets.delete(n);
    }
    // 差分成对语义仅保留失败网侧：外部阻挡网不再连带拆 mate（限拆原则，已解网尽量不动）。
    for (const net of [...ripNets]) if (failSet.has(net) && mateOf.has(net)) ripNets.add(mateOf.get(net));
    if (![...ripNets].some(n => !failSet.has(n)) && !(rr === 0 && initialCopper)) {
      console.log(`  [rescue #${rr}] 无线可拆（padwalled=${padwalled.slice(0, 6).join(' ')}）→ 停`);
      break;
    }
    console.log(`  [rescue #${rr}] rip=${ripNets.size} padwalled=${padwalled.length ? padwalled.slice(0, 4).join(' ') : '-'}`);
    lines = lines.filter(l => !ripNets.has(l.net));
    vias = vias.filter(v => !ripNets.has(v.net));
    bd = rebuildBoard(defaultWidthMil);
    // 先给本批焊盘留实际逃逸铜，再布长线，避免长线封死相邻引脚。
    // t37 F1：逃逸不再限细长盘/≥8脚器件——两脚件（R40/LED2）与连接器盘同样需要轴向显式逃逸。
    const fanout = [];
    fanoutCells = new Map();
    for (const p of pads) {
      if (!ripNets.has(p.net) || p.through) continue;
      ensureWidth(widthOf(p.net));
      const componentPads = pads.filter(q => q.ref === p.ref);
      // 两类对象做显式逃逸：①本轮泛洪判定被围焊盘 ②原细间距预案（长盘+≥8脚+近邻拥挤）
      const crowdedFinePitch = Math.max(p.hw, p.hh) >= 2 * Math.min(p.hw, p.hh)
        && componentPads.length >= 8
        && componentPads.some(q => q.k !== p.k && Math.hypot(q.x - p.x, q.y - p.y) < VIA_D);
      if (!walledPadKeys.has(p.k) && !crowdedFinePitch) continue;
      const cx = componentPads.reduce((s, q) => s + q.x, 0) / componentPads.length;
      const cy = componentPads.reduce((s, q) => s + q.y, 0) / componentPads.length;
      const r = (p.ang || 0) * Math.PI / 180;
      const axisLong = p.hw >= p.hh ? [Math.cos(r), Math.sin(r)] : [-Math.sin(r), Math.cos(r)];
      const axisShort = p.hw >= p.hh ? [-Math.sin(r), Math.cos(r)] : [Math.cos(r), Math.sin(r)];
      const radial = [p.x - cx, p.y - cy];
      const rlen = Math.hypot(radial[0], radial[1]) || 1;
      const dirs = [];
      const pushDir = (vx, vy, sign) => {
        const n = Math.hypot(vx, vy) || 1;
        const key = `${(vx / n * sign).toFixed(3)},${(vy / n * sign).toFixed(3)}`;
        if (!dirs.some(d => d.key === key)) dirs.push({ key, ax: vx / n * sign, ay: vy / n * sign });
      };
      // 优先：盘长轴朝元件外、径向朝外；其次另一轴与反向（全覆盖候选）。
      for (const sign of [1, -1]) {
        if (radial[0] * axisLong[0] + radial[1] * axisLong[1] >= 0) pushDir(axisLong[0], axisLong[1], sign);
        else pushDir(axisLong[0], axisLong[1], -sign);
      }
      // t44：径向吸附最近 45°（R2 合法方向），并补 45° 对角候选
      const snap45 = (vx, vy) => {
        const a = Math.atan2(vy, vx), s = Math.round(a / (Math.PI / 4)) * (Math.PI / 4);
        return [Math.cos(s), Math.sin(s)];
      };
      const [srx, sry] = snap45(radial[0] / rlen, radial[1] / rlen);
      pushDir(srx, sry, 1);
      for (const sign of [1, -1]) {
        pushDir(axisLong[0] + axisShort[0], axisLong[1] + axisShort[1], sign);
        pushDir(axisLong[0] - axisShort[0], axisLong[1] - axisShort[1], sign);
      }
      for (const sign of [1, -1]) pushDir(axisShort[0], axisShort[1], sign);
      const li = LI.get(p.layer), nid = netId.get(p.net);
      let placed = null;
      search: for (const length of [Math.max(p.hw, p.hh) + 24, Math.max(p.hw, p.hh) + 12,
        Math.max(p.hw, p.hh) + 34, Math.max(p.hw, p.hh) + 6, 12, 18, 26, 38]) {
        for (const d of dirs) {
          const ex = Math.round(p.x + d.ax * length), ey = Math.round(p.y + d.ay * length);
          if (ex < bounds.minX || ex > bounds.maxX || ey < bounds.minY || ey > bounds.maxY) continue;
          let clear = true;
          for (let t = 0; t <= Math.ceil(length); t++) {
            const k = li * bd.plane + bd.gy(p.y + d.ay * t) * bd.W + bd.gx(p.x + d.ax * t);
            if (!bd.canRoute(k,nid) || bd.blkT[k] || (bd.zLineOwn[k] !== 0 && bd.zLineOwn[k] !== nid)
              || (bd.zPown[k] !== 0 && bd.zPown[k] !== nid && bd.zCore[k] !== nid)) { clear = false; break; }
          }
          if (!clear) continue;
          placed = { ex, ey, ax: d.ax, ay: d.ay, length };
          break search;
        }
      }
      if (!placed) continue;
      const l = { net: p.net, layer: p.layer, x1: p.x, y1: p.y, x2: placed.ex, y2: placed.ey, w: widthOf(p.net) };
      l.seq = bd.paintSeg(l.x1, l.y1, l.x2, l.y2, li, nid, l.w);
      lines.push(l); fanout.push(p.k);
      const cells = [];
      for (let t = 0; t <= Math.ceil(placed.length); t++) cells.push(li * bd.plane
        + bd.gy(p.y + placed.ay * t) * bd.W + bd.gx(p.x + placed.ax * t));
      fanoutCells.set(p.k, cells);
    }
    // 所有相邻引脚的短线都在场后，先寻找可合法落孔的位置，完成换层逃逸。
    const escapeNeighbors = (pk) => {
      const p = pads.find(p => p.k === pk);
      return fanout.reduce((count, k) => {
        const q = pads.find(p => p.k === k);
        return count + (k !== pk && Math.hypot(p.x - q.x, p.y - q.y) < VIA_D ? 1 : 0);
      }, 0);
    };
    for (const pk of [...fanout].sort((a, b) => escapeNeighbors(b) - escapeNeighbors(a))) {
      const p = pads.find(p => p.k === pk), li = LI.get(p.layer), nid = netId.get(p.net);
      ensureWidth(widthOf(p.net));
      const cells = fanoutCells.get(pk), targets = new Set();
      const end = cells.at(-1) % bd.plane, ex = end % bd.W, ey = (end / bd.W) | 0;
      for (let y = Math.max(0, ey - 90); y <= Math.min(bd.H - 1, ey + 90); y++) {
        for (let x = Math.max(0, ex - 90); x <= Math.min(bd.W - 1, ex + 90); x++) {
          const rem = y * bd.W + x;
          let clear = true;
          for (let layer = 0; layer < LAYERS.length && clear; layer++) {
            const k = layer * bd.plane + rem;
            if (bd.blkV[k] || bd.blkT[k] || (bd.zPvOwn[k] !== 0 && bd.zPvOwn[k] !== nid)) clear = false;
          }
          if (clear) targets.add(li * bd.plane + rem);
        }
      }
      const mateLines = lines.filter(l => l.net === mateOf.get(p.net) && l.layer === p.layer);
      const allow = (k) => {
        if (!bd.canRoute(k,nid) || ((k / bd.plane) | 0) !== li || bd.blkT[k]
          || (bd.zLineOwn[k] !== 0 && bd.zLineOwn[k] !== nid)
          || (bd.zPown[k] !== 0 && bd.zPown[k] !== nid && bd.zCore[k] !== nid)) return false;
        if (p.layer !== 1 && p.layer !== 2) return true;
        const rem = k % bd.plane, x = bd.wx(rem % bd.W), y = bd.wy((rem / bd.W) | 0);
        return mateLines.every(l => distPtSeg(x, y, l.x1, l.y1, l.x2, l.y2)
          >= l.w / 2 + widthOf(p.net)/2 + ENG_DP_GAP + MARGIN);
      };
      const escape = bfs(bd, new Set(cells), targets, allow, nid);
      if (!escape) continue;
      for (const s of pathToSegs(escape, bd)) {
        if (s.type === 'via') throw new Error('单层逃逸搜索意外换层');
        const l = { net: p.net, layer: p.layer, x1: bd.wx(s.i1), y1: bd.wy(s.j1),
          x2: bd.wx(s.i2), y2: bd.wy(s.j2), w: widthOf(p.net) };
        l.seq = bd.paintSeg(l.x1, l.y1, l.x2, l.y2, li, nid, l.w); lines.push(l);
      }
      cells.push(...escape);
      const rem = escape.at(-1) % bd.plane, x = bd.wx(rem % bd.W), y = bd.wy((rem / bd.W) | 0);
      vias.push({ net: p.net, x, y }); bd.paintVia(x, y, nid);
      for (let layer = 0; layer < LAYERS.length; layer++) cells.push(layer * bd.plane + rem);
    }
    (report.fanout ||= []).push({ round: rr, pads: fanout });
    report.failed = report.failed.filter(f=>protectedNets.includes(f.net));
    const targets = [], queued = new Set();
    const queuePair = (task) => {
      if (queued.has(task.name)) return;
      targets.push(task); queued.add(task.name);
      const mate = tasks.find(t => t.name === mateOf.get(task.name));
      if (mate && ripNets.has(mate.name) && !queued.has(mate.name)) {
        targets.push(mate); queued.add(mate.name);
      }
    };
    for (const task of tasks.filter(t => failSet.has(t.name) && !protectedNets.includes(t.name))
      .sort((a, b) => failures.get(b.name) - failures.get(a.name))) queuePair(task);
    for (const task of tasks.filter(t => ripNets.has(t.name) && !protectedNets.includes(t.name))) queuePair(task);
    pendingTasks=new Set(targets.map(t=>t.name));currentPhase='rescue';currentRound=rr;
    for (const task of targets) routeOne(task, mateOf.has(task.name) && lines.some(l => l.net === mateOf.get(task.name)) ? mateOf.get(task.name) : null);
    report.ripRound = (report.ripRound || 0) + 1;
    report.lastRip = [...ripNets].slice(0, 10);
    console.log(`  [rescue #${rr}] done failed=${report.failed.length} rip=${ripNets.size} ${Math.round((Date.now() - _tRr) / 1000)}s`);
    (report.rescue ||= []).push({ round: rr, ripped: [...ripNets], order: targets.map(t => t.name), failed: report.failed.map(f => f.net), ms: Date.now() - _tRr, locked: [...locked].length, explore });
    const currentFailureScore=failureScore(report.failed);
    if(compareRouteScores(currentFailureScore,previousFailureScore)<0)stallCount=0;else stallCount++;
    previousFailureScore=currentFailureScore;
    (report.monotone ||= []).push({ round: rr, failed: report.failed.length, score:currentFailureScore,locked: locked.size, explore });
    if (!bestState || compareRouteScores(currentFailureScore,failureScore(bestState.failed))<0) {
      bestState = { lines: [...lines], vias: [...vias], failed: JSON.parse(JSON.stringify(report.failed)) };
    }
    captureSolved();
    checkpoint('rescue');
  }
  if (bestState && compareRouteScores(failureScore(report.failed),failureScore(bestState.failed))>0) {
    lines = bestState.lines;
    vias = bestState.vias;
    report.failed = bestState.failed;
    report.bestRestored = true;
    console.log(`  [rescue] 回滚到最优态 failed=${bestState.failed.length}`);
  }
  /* t37 F1：跨轮合并——任意一轮解出过的网恢复到最终态（逐网验证：连通改善且不新增净空/短路/孤铜才接受） */
  if (report.failed.length && solvedCopper.size) {
    const mergeLog = [];
    assertRouteBudget(deadlineMs);
    let before = pcbLocalCheck({ pads, slots, lines, vias, outlineSegs, netPairs: dpPairs,deadlineMs });
    for (const f of [...report.failed]) {
      assertRouteBudget(deadlineMs);
      const snap = solvedCopper.get(f.net);
      if (!snap || !snap.lines.length) continue;
      const keepLines = lines.filter(l => l.net !== f.net), keepVias = vias.filter(v => v.net !== f.net);
      const candLines = [...keepLines, ...snap.lines.map(l => ({ ...l }))], candVias = [...keepVias, ...snap.vias.map(v => ({ ...v }))];
      const after = pcbLocalCheck({ pads, slots, lines: candLines, vias: candVias, outlineSegs, netPairs: dpPairs,deadlineMs });
      const beforeNet = before.unconnected.find(u => u.net === f.net)?.groups ?? 1;
      const afterNet = after.unconnected.find(u => u.net === f.net)?.groups ?? 1;
      const accept = afterNet <= 1 && after.clrViolations <= before.clrViolations
        && !after.shorts && (after.orphanCopper || []).length <= (before.orphanCopper || []).length
        && after.dpSkewRisk.length <= before.dpSkewRisk.length;
      mergeLog.push({ net: f.net, accepted: accept, beforeNet, afterNet,
        clrBefore: before.clrViolations, clrAfter: after.clrViolations });
      if (accept) {
        lines = candLines; vias = candVias;
        report.failed = report.failed.filter(x => x.net !== f.net);
        before=after;
      }
    }
    report.merge = mergeLog;
    console.log(`  [merge] 跨轮解合并: ${mergeLog.filter(m => m.accepted).length}/${mergeLog.length} 恢复, failed=${report.failed.length}`);
  }
  }catch(e){
    if(e.code!=='ROUTE_TIME_BUDGET')throw e;
    return budgetFallback(e);
  }
  /* 收尾（盘心吸附/方向/切角）对已布通的网络逐线生效，不能因少数网失败就整体跳过：
     STM32 板实测剩 6 网失败时跳过收尾，124 个信号焊盘里 94 个出线不在盘心。
     失败网交给后续原生补布。 */
  try {
    const finished = finishCopper({ pads, lines, vias, outlineSegs, slots, netPairs: dpPairs,netWidths:Object.fromEntries(nets.map(n=>[n.name,widthOf(n.name)])),deadlineMs });
    lines = finished.lines; report.finishing = finished;
    report.tuning = finished.tuning;
    delete report.finishing.lines;
  }catch(e){
    if(e.code!=='ROUTE_TIME_BUDGET')throw e;
    return budgetFallback(e);
  }
  if(initialCopper && protectedNets.length){
    const immutable=new Set(protectedNets);
    lines=[...lines.filter(l=>!immutable.has(l.net)),...initialCopper.lines.filter(l=>immutable.has(l.net)).map(l=>({...l}))];
    vias=[...vias.filter(v=>!immutable.has(v.net)),...initialCopper.vias.filter(v=>immutable.has(v.net)).map(v=>({...v}))];
  }

  const pairOf = new Map();
  for (const p of pads) if (p.pair) { if (!pairOf.has(p.pair)) pairOf.set(p.pair, []); pairOf.get(p.pair).push(p.net); }
  const lens = new Map();
  for (const l of lines) lens.set(l.net, (lens.get(l.net) || 0) + Math.abs(l.x2 - l.x1) + Math.abs(l.y2 - l.y1));
  report.dpSkew = [];
  for (const [pair, ns] of pairOf) {
    if (ns.length === 2 && lens.has(ns[0]) && lens.has(ns[1])) {
      const skew = Math.abs(lens.get(ns[0]) - lens.get(ns[1]));
      report.dpSkew.push({ pair, a: ns[0], b: ns[1], la: lens.get(ns[0]), lb: lens.get(ns[1]), skewMil: +skew.toFixed(2), skewMm: +(skew * 0.0254).toFixed(3) });
    }
  }
/* 自审：违规对的遮挡状态取证（定位 paint/allow 失效原因） */
  const audit = [];
  for (let i = 0; i < lines.length && audit.length < 12; i++) {
    const a = lines[i];
    for (let jj = i + 1; jj < lines.length; jj++) {
      const b = lines[jj];
      if (a.layer !== b.layer || a.net === b.net) continue;
      const d = distSegSeg(a.x1, a.y1, a.x2, a.y2, b.x1, b.y1, b.x2, b.y2) - a.w / 2 - b.w / 2;
      if (d < CLR - 0.05) {
        const mx = Math.round((a.x1 + a.x2) / 2), my = Math.round((a.y1 + a.y2) / 2);
        const bi = bd.gx(mx), bj = bd.gy(my);
        const li = LAYERS.indexOf(a.layer);
        const idx = li * bd.plane + bj * bd.W + bi;
        audit.push({ a: a.net, b: b.net, d, seqA: a.seq, seqB: b.seq, segA: [a.x1, a.y1, a.x2, a.y2], segB: [b.x1, b.y1, b.x2, b.y2], li, zT: bd.blkT[idx], zPown: bd.zPown[idx], oL: bd.own.get(idx), mid: [mx, my] });
        break;
      }
    }
  }
  report.audit = audit;
  report.totalLines = lines.length;
  vias=vias.map(v=>({...v,diameter:v.diameter??Math.ceil(VIA_D*100)/100,holeDiameter:v.holeDiameter??Math.max(12.01,Math.ceil(VIA_HOLE*100)/100)}));
  report.boardRebuilds=boardRebuilds;
  report.widthViolations=lines.filter(l=>l.w<widthOf(l.net)-.005).map(l=>({net:l.net,actual:l.w,target:widthOf(l.net)}));
  report.totalVias = vias.length;
  report.ms = Date.now() - t0;
  report.padCount = pads.length;
  report.multiPadCount = tasks.reduce((s, t) => s + t.keys.length, 0);
  report.routedPads = tasks.reduce((s, o) => s + o.ok, 0);
  return { lines, vias, report };
}

/* ══════ 写盘前本机 DRC 预检（间距/短路/到板边/未连）——全 0 才允许写盘 ══════ */
/** 在净空允许的直线段加135度梯形补偿；保持端点和实际铜箔长度。 */
export function tuneDiffPairs({ pads, lines, vias, outlineSegs, slots = [], netPairs, obstacleLines = [] }) {
  let current = [...lines];
  const tuning = [];
  const length = (net) => current.filter(l => l.net === net)
    .reduce((sum, l) => sum + Math.hypot(l.x2 - l.x1, l.y2 - l.y1), 0);
  for (const [a, b] of netPairs) {
    for (let round = 0; round < 64; round++) {
    const delta = length(a) - length(b);
    if (Math.abs(delta) * 0.0254 <= pcbRules.dpSkewMm - 0.02) break;
    const short = delta < 0 ? a : b;
    const candidates = current.map((l, index) => ({ l, index }))
      .filter(({ l }) => l.net === short && (l.x1 === l.x2 || l.y1 === l.y2)
        && Math.hypot(l.x2 - l.x1, l.y2 - l.y1) >= 4 * Math.max(5, l.w) + 10)
      .sort((u, v) => Math.hypot(v.l.x2 - v.l.x1, v.l.y2 - v.l.y1)
        - Math.hypot(u.l.x2 - u.l.x1, u.l.y2 - u.l.y1));
    let accepted = false;
    for (const { l, index } of candidates) {
      if (accepted) break;
      const dx = l.x2 - l.x1, dy = l.y2 - l.y1, size = Math.hypot(dx, dy);
      const wanted = Math.abs(delta) / (2 * (Math.SQRT2 - 1));
      for (const amplitude of [...new Set([wanted, 80, 40, 20, 10, 5].filter(h => h <= wanted))]) {
        if (accepted) break;
      for (const start of [0.15, 0.4, 0.65]) {
        if (accepted) break;
        for (const side of [-1, 1]) {
          const span = Math.min(size * .65, Math.max(80, 2 * amplitude + 10));
          if (span <= 2 * amplitude || start * size + span >= size - 5) continue;
          const finish = start + span / size;
          const ox = -dy / size * amplitude * side, oy = dx / size * amplitude * side;
          const p = { x: l.x1 + start * dx, y: l.y1 + start * dy };
          const s = { x: l.x1 + finish * dx, y: l.y1 + finish * dy };
          const points = [{ x: l.x1, y: l.y1 }, p,
            { x: p.x + ox + dx / size * amplitude, y: p.y + oy + dy / size * amplitude },
            { x: s.x + ox - dx / size * amplitude, y: s.y + oy - dy / size * amplitude }, s,
            { x: l.x2, y: l.y2 }];
          const replacement = points.slice(1).map((q, i) => ({ net: short, layer: l.layer,
            x1: points[i].x, y1: points[i].y, x2: q.x, y2: q.y, w: l.w }));
          if (points.slice(1, -1).some(p => pads.some(q => q.net === short
            && (q.through || q.layer === l.layer) && padDist(p.x, p.y, q) < -.01))) continue;
          // 新绕线与同网其他走线接触会形成捷径，不能用总长度伪装等长。
          if (replacement.slice(1, 4).some(r => current.some((q, qi) => qi !== index
            && q.net === short && q.layer === r.layer
            && distSegSeg(r.x1, r.y1, r.x2, r.y2, q.x1, q.y1, q.x2, q.y2) <= (r.w + q.w) / 2))) continue;
          const proposed = [...current.slice(0, index), ...replacement, ...current.slice(index + 1)];
          const others = [...current.slice(0, index), ...current.slice(index + 1)];
          if (!copperChangeFits(replacement, [...others, ...obstacleLines], { pads, vias, outlineSegs, slots, netPairs })) continue;
          current = proposed; accepted = true;
          tuning.push({ net: short, addedMil: 2 * (Math.SQRT2 - 1) * amplitude, amplitudeMil: amplitude });
          break;
        }
      }
      }
    }
    if (!accepted) break;
    }
  }
  return { lines: current, tuning };
}

/** 小范围验证改线的净空；完整预检与引擎终验仍是必需门禁。 */
export function finishCopper({ pads, lines, vias, outlineSegs, slots = [], netPairs = [], netWidths,fanoutPlan,groundNet,excludedNets=[],obstacleLines=[],deadlineMs=Infinity }) {
  assertRouteBudget(deadlineMs);
  // Pad/via finishing also sees pour-only ground access vias. Their proximity
  // must never turn a reserved copper-pour corridor into an ordinary track.
  const excluded=new Set([groundNet,...excludedNets].filter(Boolean));
  const accepts=(parts,others)=>{assertRouteBudget(deadlineMs);return !parts.some(l=>excluded.has(l.net))&&copperChangeFits(parts,[...others,...obstacleLines],{pads,vias,outlineSegs,slots,netPairs});};
  const result = finishPadConnections({ pads, lines, vias,netWidths,
    accepts });
  const styled = smoothCopper({ pads, lines: result.lines, vias,
    nets: new Set(result.lines.filter(l => !excluded.has(l.net)).map(l => l.net)),
    accepts });
  assertRouteBudget(deadlineMs);
  const tuned = tuneDiffPairs({ pads, lines: styled.lines, vias, outlineSegs, slots, netPairs, obstacleLines });
  // Grid-to-exact-center finishing can leave a sub-mil spur alongside a wider
  // same-net trace. Its entire centerline lies inside the other convex capsule.
  // Remove only that redundant spur, keep unique pad/via center endpoints, and
  // still require the independent connectivity/teardrop gates afterwards.
  const lineIdentity=l=>[l.net,l.layer,l.w,...[[l.x1,l.y1],[l.x2,l.y2]].map(([x,y])=>[+x.toFixed(4),+y.toFixed(4)].join(',')).sort()].join('/');
  tuned.lines=tuned.lines.filter((l,i,a)=>a.findIndex(q=>lineIdentity(q)===lineIdentity(l))===i);
  const clean=tuned.lines.filter(l=>{
    assertRouteBudget(deadlineMs);
    if(Math.hypot(l.x2-l.x1,l.y2-l.y1)>=1)return true;
    const others=tuned.lines.filter(q=>q!==l && q.net===l.net && q.layer===l.layer && Math.hypot(q.x2-q.x1,q.y2-q.y1)>=1);
    const uniqueAnchor=[...pads.filter(p=>p.multi && p.net===l.net && (p.through||p.layer===l.layer)),...vias.filter(v=>v.net===l.net)]
      .some(p=>[1,2].some(e=>Math.hypot(p.x-l['x'+e],p.y-l['y'+e])<=.05)
        && !others.some(q=>[1,2].some(e=>Math.hypot(p.x-q['x'+e],p.y-q['y'+e])<=.05)));
    if(uniqueAnchor || !others.some(q=>[1,2].every(e=>distSegSeg(l['x'+e],l['y'+e],l['x'+e],l['y'+e],q.x1,q.y1,q.x2,q.y2)<q.w/2-.05)))return true;
    result.changes.push({type:'remove-redundant-grid-spur',line:l});return false;
  });
  const healed=healEndpointGaps(clean,{pads,vias,accepts});
  const guard=retainCopperTopology({pads,vias,before:lines,after:healed.lines,
    protectedLines:fanoutPlan?.stems?.filter(e=>e.kind==='SIGNAL_STEM').flatMap(e=>e.parts)??[]});
  assertRouteBudget(deadlineMs);
  return { ...result, lines: guard.lines, gapHeal:healed.healed,tuning: tuned.tuning, style: { changes: styled.changes, rejected: styled.rejected },
    topologyGuard:{rejected:guard.rejected,scope:guard.scope},quality: pcbRouteQuality({ pads, lines: guard.lines, vias }) };
}

export function copperChangeFits(parts, others, { pads, vias, outlineSegs = [], slots = [], netPairs = [] }) {
  const EPS = .005;
  const outline=outlineSegs.length?parseSimpleOutline(routingCopperOutline({outlineSegs})):null;
  if(outline&&!outline.ok)return false;
  const mates = new Map(netPairs.flatMap(([a, b]) => [[a, b], [b, a]]));
  for (const l of parts) {
    for (const q of [...others, ...parts]) {
      if (l === q || l.layer !== q.layer || l.net && l.net === q.net) continue;
      const required = mates.get(l.net) === q.net ? ENG_DP_GAP : ENG_TT;
      if (distSegSeg(l.x1, l.y1, l.x2, l.y2, q.x1, q.y1, q.x2, q.y2)
        - (l.w + q.w) / 2 < required - EPS) return false;
    }
    for (const p of pads) {
      if ((!l.net || l.net !== p.net) && (p.through || p.layer === l.layer)
        && segmentPadDistance(l, p) - l.w / 2 < ENG_PT - EPS) return false;
      if ((!l.net || l.net !== p.net) && p.hole?.width && distPtSeg(p.x, p.y, l.x1, l.y1, l.x2, l.y2)
        - p.hole.width / 2 - l.w / 2 < ENG_HT - EPS) return false;
    }
    for (const v of vias) if ((!l.net || l.net !== v.net)
      && distPtSeg(v.x, v.y, l.x1, l.y1, l.x2, l.y2)
        - (v.diameter ?? VIA_D) / 2 - l.w / 2 < ENG_TV - EPS) return false;
    if(outline){const inset=outlineSegmentInset(outline,l,l.w/2);if(inset===null||inset<ENG_EDGE-EPS)return false;}
    for (const s of slots) if (distPtSeg(s.x, s.y, l.x1, l.y1, l.x2, l.y2)
      - s.radius - l.w / 2 < ENG_HH - EPS) return false;
  }
  return true;
}

/** Physical through-via clearance, shared by preplanned fanout and independent checks. */
export function copperViaFits(v,{pads,lines,vias,outlineSegs=[],slots=[]}){
  const r=v.diameter/2,hr=v.holeDiameter/2,eps=.005;
  const outline=outlineSegs.length?parseSimpleOutline(routingCopperOutline({outlineSegs})):null;
  if(outline&&!outline.ok)return false;
  for(const p of pads){
    const d=Math.hypot(v.x-p.x,v.y-p.y);
    if(p.hole?.width&&d-p.hole.width/2-hr<ENG_HH-eps)return false;
    if(p.net===v.net)continue;
    if(padDist(v.x,v.y,p)-r<ENG_TV-eps)return false;
    if(p.hole?.width&&d-p.hole.width/2-r<ENG_HT-eps)return false;
  }
  for(const l of lines)if(l.net!==v.net&&distPtSeg(v.x,v.y,l.x1,l.y1,l.x2,l.y2)-r-l.w/2<ENG_TV-eps)return false;
  for(const q of vias){const d=Math.hypot(v.x-q.x,v.y-q.y);
    if(d-hr-q.holeDiameter/2<ENG_HH-eps)return false;
    if(q.net!==v.net&&d-r-q.diameter/2<ENG_TV-eps)return false;
  }
  if(outline){const inset=outlinePointInset(outline,v.x,v.y);if(inset===null||inset-r<ENG_EDGE-eps)return false;}
  if(slots.some(s=>Math.hypot(v.x-s.x,v.y-s.y)-s.radius-r<ENG_HH-eps))return false;
  return true;
}

/** 凸焊盘到整条线段的距离；避免每次局部修改重复扫描未修改铜箔。 */
export function segmentPadDistance(l, p) {
  if(p.shape==='POLYGON'){
    if(padDist(l.x1,l.y1,p)<=0||padDist(l.x2,l.y2,p)<=0)return 0;
    return Math.min(...p.polygonPoints.map((a,i)=>{const b=p.polygonPoints[(i+1)%p.polygonPoints.length];return distSegSeg(l.x1,l.y1,l.x2,l.y2,a[0],a[1],b[0],b[1]);}));
  }
  const angle = p.ang * Math.PI / 180, co = Math.cos(angle), si = Math.sin(angle);
  if (p.shape === 'OVAL' || p.shape === 'ELLIPSE') {
    const half = Math.abs(p.hw - p.hh), ox = p.hw >= p.hh ? half * co : -half * si,
      oy = p.hw >= p.hh ? half * si : half * co;
    if (half < .0001) return distPtSeg(p.x, p.y, l.x1, l.y1, l.x2, l.y2) - Math.min(p.hw, p.hh);
    return distSegSeg(l.x1, l.y1, l.x2, l.y2, p.x - ox, p.y - oy, p.x + ox, p.y + oy)
      - Math.min(p.hw, p.hh);
  }
  if (padDist(l.x1, l.y1, p) <= 0 || padDist(l.x2, l.y2, p) <= 0) return 0;
  const corners = [[-p.hw, -p.hh], [p.hw, -p.hh], [p.hw, p.hh], [-p.hw, p.hh]]
    .map(([x, y]) => ({ x: p.x + x * co - y * si, y: p.y + x * si + y * co }));
  return Math.min(...corners.map((a, i) => {
    const b = corners[(i + 1) % 4];
    return distSegSeg(l.x1, l.y1, l.x2, l.y2, a.x, a.y, b.x, b.y);
  }));
}

export function pcbLocalCheck({ pads, lines, vias, outlineSegs = [], slots = [], netPairs,deadlineMs=Infinity /* [[a,b],...] 差分对 */ }) {
  assertRouteBudget(deadlineMs);
  /* 依据真实 EDA Safe Spacing：线-线 0.102mm，焊盘-线 0.152mm，开槽-铜箔 0.3mm。
     本地预检不能替代引擎终验，旧版原板反推阈值已被真实 DRC 证伪。 */
  const EPS = 0.005, TT = ENG_TT, TV = ENG_TV, HT = ENG_HT, PH = ENG_EDGE;   // 引擎矩阵对表（mil）
  const violations = [];
  const outline=outlineSegs.length?parseSimpleOutline(routingCopperOutline({outlineSegs})):null;
  const boundaryEvidence={status:outline?.ok?'PASS':'NOT_VERIFIED',scope:'routing-geometry-only',
    reason:outline?.ok?undefined:outline?.reason??'No board boundary supplied to the optional local geometry check'};
  if(outline&&!outline.ok)violations.push({type:'outline-not-verified',reason:outline.reason});
  const padOfNet = new Map();
  for (const p of pads) { if (!p.net) continue; if (!padOfNet.has(p.net)) padOfNet.set(p.net, []); padOfNet.get(p.net).push(p); }
  const sameNet = (a, b) => a && b && a === b;
  const segPadMin = segmentPadDistance;
/* 1) 到线（异网同层） */
  for (let i = 0; i < lines.length; i++) {
    if((i&127)===0)assertRouteBudget(deadlineMs);
    const a = lines[i];
    for (let j = i + 1; j < lines.length; j++) {
      const b = lines[j];
      if (a.layer !== b.layer || sameNet(a.net, b.net)) continue;
      const d = distSegSeg(a.x1, a.y1, a.x2, a.y2, b.x1, b.y1, b.x2, b.y2) - a.w / 2 - b.w / 2;
      if (d < TT - EPS) { violations.push({ type: 'clr-line-line', a: a.net, b: b.net, d: +d.toFixed(3), at: [a.x1, a.y1], segA: [a.x1, a.y1, a.x2, a.y2, a.layer], segB: [b.x1, b.y1, b.x2, b.y2, b.layer] });  }
    }
    
  }
/* 2) 到孔盘（异网，层相交）——焊盘到板边 0.203mm(7.99mil) 阈值（引擎矩阵次高类） */
  const CLR_PH = ENG_PT;   // 线-盘 0.152mm：真实 copperThickness1oz DRC
  for (const l of lines) {
    assertRouteBudget(deadlineMs);
    for (const p of pads) {
      if (sameNet(l.net, p.net)) continue;
      if (!p.through && p.layer !== l.layer) continue;
      const d = segPadMin(l, p) - l.w / 2;
      if (d < CLR_PH - EPS) { violations.push({ type: 'clr-line-pad', a: l.net, b: p.k, d: +d.toFixed(3), at: [l.x1, l.y1] });  }
      if (p.hole && p.hole.width) {
        const dh = distPtSeg(p.x, p.y, l.x1, l.y1, l.x2, l.y2) - p.hole.width / 2 - l.w / 2;
        if (dh < HT - EPS) { violations.push({ type: 'clr-line-hole', a: l.net, b: p.k, d: +dh.toFixed(3) });  }
      }
    }
    
  }
/* 3) 到过孔（异网，层相交）0.102mm(4.5mil) */
  for (const l of lines) {
    for (const v of vias) {
      if (sameNet(l.net, v.net)) continue;
      const d = distPtSeg(v.x, v.y, l.x1, l.y1, l.x2, l.y2) - l.w / 2 - (v.diameter??VIA_D)/2;
      if (d < TV - EPS) { violations.push({ type: 'clr-line-via', a: l.net, b: v.net, d: +d.toFixed(3), at: [v.x, v.y] });  }
    }
    
  }
  /* 4) 过孔-焊盘(8) / 过孔-过孔(4.5) / 过孔-板边(8) */
  for (const v of vias) {
    const viaRadius=(v.diameter??VIA_D)/2,holeRadius=(v.holeDiameter??VIA_HOLE)/2;
    for (const p of pads) {
      if (p.hole && p.hole.width) {
        const dhh = Math.hypot(v.x - p.x, v.y - p.y) - p.hole.width / 2 - holeRadius;
        if (dhh < ENG_HH - EPS) violations.push({ type: 'clr-hole-hole', a: v.net, b: p.k, d: +dhh.toFixed(3) });
      }
      if (sameNet(v.net, p.net)) continue;
      const d = padDist(v.x, v.y, p) - viaRadius;
      if (d < TV - EPS) violations.push({ type: 'clr-via-pad', a: v.net, b: p.k, d: +d.toFixed(3) });
      if (p.hole && p.hole.width) {
        const dh = Math.hypot(v.x - p.x, v.y - p.y) - p.hole.width / 2 - viaRadius;
        if (dh < HT - EPS) violations.push({ type: 'clr-via-hole', a: v.net, b: p.k, d: +dh.toFixed(3) });
      }
    }
    for (const v2 of vias) {
      if (v === v2 || sameNet(v.net, v2.net)) continue;
      const d = Math.hypot(v.x - v2.x, v.y - v2.y) - viaRadius - (v2.diameter??VIA_D)/2;
      if (d < TV - EPS) { violations.push({ type: 'clr-via-via', a: v.net, b: v2.net, d: +d.toFixed(3), at: [v.x, v.y] }); break; }
    }
    if(outline?.ok){
      const d=outlinePointInset(outline,v.x,v.y)-viaRadius;
      if(d<PH-EPS)violations.push({type:'clr-via-edge',a:v.net,d:+d.toFixed(3),at:[v.x,v.y]});
    }else for (const s of outlineSegs) {
      const d = distPtSeg(v.x, v.y, s.x1, s.y1, s.x2, s.y2) - viaRadius;
      if (d < PH - EPS) { violations.push({ type: 'clr-via-edge', a: v.net, d: +d.toFixed(3), at: [v.x, v.y] }); break; }
    }
    
  }
  for (let i = 0; i < vias.length; i++) for (let k = i + 1; k < vias.length; k++) {
    const a = vias[i], b = vias[k];
    const d = Math.hypot(a.x - b.x, a.y - b.y) - (a.holeDiameter??VIA_HOLE)/2 - (b.holeDiameter??VIA_HOLE)/2;
    if (d < ENG_HH - EPS) violations.push({ type: 'clr-hole-hole', a: a.net, b: b.net, d });
  }
/* 5) 到板边(8) */
  for (const l of lines) {
    if(outline?.ok){
      const d=outlineSegmentInset(outline,l,l.w/2);
      if(d===null)violations.push({type:'outline-not-verified',a:l.net,reason:'Invalid copper geometry'});
      else if(d<PH-EPS)violations.push({type:'clr-line-edge',a:l.net,d:+d.toFixed(3),at:[l.x1,l.y1]});
    }else for (const s of outlineSegs) {
      const d = distSegSeg(l.x1, l.y1, l.x2, l.y2, s.x1, s.y1, s.x2, s.y2) - l.w / 2;
      if (d < PH - EPS) { violations.push({ type: 'clr-line-edge', a: l.net, d: +d.toFixed(3), at: [l.x1, l.y1] }); break; }
    }
    
  }
  for (const s of slots) {
    for (const l of lines) {
      const d = distPtSeg(s.x, s.y, l.x1, l.y1, l.x2, l.y2) - s.radius - l.w / 2;
      if (d < ENG_HH - EPS) violations.push({ type: 'clr-line-slot', a: l.net, b: s.k, d });
    }
    for (const v of vias) {
      const d = Math.hypot(v.x - s.x, v.y - s.y) - s.radius - (v.diameter??VIA_D)/2;
      if (d < ENG_HH - EPS) violations.push({ type: 'clr-via-slot', a: v.net, b: s.k, d });
    }
  }
/* 6) 短路 = 同层异网且重叠（上面间距已覆盖：d≤0 必然 <CLR）；显式扫一遍 d<0 即短路 */
  const shortTypes=new Set(['clr-line-line','clr-line-pad','clr-line-via','clr-via-pad','clr-via-via']);
  const shorts = violations.filter(v => shortTypes.has(v.type) && v.d !== undefined && v.d <= 0);
  /* 7) 未连：每个多引脚网的焊盘必须全部连到同一铜箔分量 */
  /* 7) 未连通 = 物理铜重叠语义（与引擎一致）：线-盘全段重叠 / 线-线共享点或 T 接（端点→他段距 ≤ (wA+wB)/2）/ 线-孔内点 / 孔-线内点 */
  const conn = [], orphanCopper = [];
  const segsAll = [...lines.map((l, i) => ({ ...l, id: i }))];
  const dPtSeg = (px, py, ax, ay, bx, by) => {
    const vx = bx - ax, vy = by - ay, wx = px - ax, wy = py - ay;
    const c1 = vx * wx + vy * wy, c2 = vx * vx + vy * vy;
    if (c1 <= 0) return Math.hypot(px - ax, py - ay);
    if (c1 >= c2) return Math.hypot(px - bx, py - by);
    const bb = c1 / c2;
    return Math.hypot(px - (ax + bb * vx), py - (ay + bb * vy));
  };
  for (const [net, plist] of padOfNet) {
    const multi = plist.filter(p => p.multi);
    if (multi.length < 2) continue;
    const parent = new Map();
    const find = (a) => { while (parent.get(a) !== a) { parent.set(a, parent.get(parent.get(a))); a = parent.get(a); } return a; };
    const uni = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra, rb); };
    const nid = (sl) => `L${sl.id}`;
    const mySegs = segsAll.filter(sl => sl.net === net);
    for (const sl of mySegs) parent.set(nid(sl), nid(sl));
    for (const p of multi) parent.set(`P${p.k}`, `P${p.k}`);
    /* 线-盘：全段采样重叠（≤ w/2，引擎铜相接即连通） */
    for (const sl of mySegs) {
      for (const p of multi) {
        const onLayer = p.through || p.layer === sl.layer;
        if (!onLayer) continue;
        if(segmentPadDistance(sl,p)<=sl.w/2-.01)uni(nid(sl),`P${p.k}`);
      }
    }
    /* 线-线：共享端点 或 T 接（A 端点到 B 线段距 ≤ (wA+wB)/2，同层同网） */
    for (let i = 0; i < mySegs.length; i++) {
      const A = mySegs[i];
      for (let k = i + 1; k < mySegs.length; k++) {
        const B = mySegs[k];
        if (A.layer !== B.layer) continue;
        const shared = (A.x1 === B.x1 && A.y1 === B.y1) || (A.x1 === B.x2 && A.y1 === B.y2) || (A.x2 === B.x1 && A.y2 === B.y1) || (A.x2 === B.x2 && A.y2 === B.y2);
        if (shared) { uni(nid(A), nid(B)); continue; }
        const thr = (A.w + B.w) / 2;
        if (dPtSeg(A.x1, A.y1, B.x1, B.y1, B.x2, B.y2) <= thr
          || dPtSeg(A.x2, A.y2, B.x1, B.y1, B.x2, B.y2) <= thr
          || dPtSeg(B.x1, B.y1, A.x1, A.y1, A.x2, A.y2) <= thr
          || dPtSeg(B.x2, B.y2, A.x1, A.y1, A.x2, A.y2) <= thr) uni(nid(A), nid(B));
      }
    }
    /* 孔：线端点落孔圆 或 孔心到线段距 ≤ VIA_R + w/2 */
    for (const v of vias) {
      if (v.net !== net) continue;
      const vk = `V${v.x},${v.y}`; parent.set(vk, vk);
      for (const sl of mySegs) {
        if (dPtSeg(v.x, v.y, sl.x1, sl.y1, sl.x2, sl.y2) <= (v.diameter??VIA_D)/2 + sl.w / 2) uni(vk, nid(sl));
      }
      for (const p of multi) if ((p.through || LAYERS.includes(p.layer)) && padDist(v.x, v.y, p) <= (v.diameter??VIA_D)/2) uni(vk, `P${p.k}`);
    }
    /* ★ t53 B2-b（2026-10-05 用户批准口径变更）：GND 盘经缝合孔/过孔接 Inner1 平面视为连通——
       凡几何分量内含 GND 通孔（缝合孔/换层孔），该分量并入"平面组"相互连通；孔本身通过真实填充的
       Inner1 GND 平面（R6 验收）互连。变更前：GND 仅按线/孔几何连通，平面不计入；
       变更后：非 GND 网口径不变（仍按线/孔几何连通）。无孔的 GND 分量仍判未连通。 */
    if (net === 'GND') {
      const PLANE = 'GND_PLANE';
      parent.set(PLANE, PLANE);
      for (const v of vias) if (v.net === 'GND') uni(`V${v.x},${v.y}`, PLANE);
    }
    const roots = new Set(multi.map(p => find(`P${p.k}`)));
    if (roots.size !== 1) conn.push({ net, groups: roots.size, pads: multi.length });
    // 单看焊盘相互连通会漏掉无功能的断开走线/信号孔；真实EDA仍会报Connection Error。
    // GND孔与地铜可通过随后真实计算的铺铜连接，另由R6验收。
    if (net !== 'GND') {
      const orphanLines = mySegs.filter(sl => !roots.has(find(nid(sl)))).map(sl => sl.id);
      const orphanVias = vias.filter(v => v.net === net && !roots.has(find(`V${v.x},${v.y}`)))
        .map(v => ({ x: v.x, y: v.y }));
      if (orphanLines.length || orphanVias.length) orphanCopper.push({ net, lineIndices: orphanLines, vias: orphanVias });
    }
  }
  /* DP 对 gap：真实 EDA 在四个铜层均检查 ≥0.203mm；不同层的交叉不相互投影。 */
  for (const [na, nb] of (netPairs || [])) {
    const la = lines.filter(l => l.net === na), lb = lines.filter(l => l.net === nb);
    let hit = false;
    for (const a of la) { if (hit) break;
      for (const b of lb) {
        if (a.layer !== b.layer) continue;
        const d = distSegSeg(a.x1, a.y1, a.x2, a.y2, b.x1, b.y1, b.x2, b.y2) - a.w / 2 - b.w / 2;
        if (d < ENG_DP_GAP - EPS) { violations.push({ type: 'dp-gap', a: na, b: nb, d: +d.toFixed(3), at: [a.x1, a.y1] }); hit = true; break; }
      }
    }
    
  }
  const dpSkew = [];
  for (const [na, nb] of (netPairs || [])) {
    const la = lines.filter(l => l.net === na).reduce((s, l) => s + Math.hypot(l.x2 - l.x1, l.y2 - l.y1), 0);
    const lb = lines.filter(l => l.net === nb).reduce((s, l) => s + Math.hypot(l.x2 - l.x1, l.y2 - l.y1), 0);
    const skewMm = Math.abs(la - lb) * 0.0254;
    if (skewMm > pcbRules.dpSkewMm - 0.02) dpSkew.push({ na, nb, skewMm: +skewMm.toFixed(3) });
  }
  const byType = {};
  for (const v of violations) byType[v.type] = (byType[v.type] || 0) + 1;
  if(outline?.ok&&violations.some(v=>['clr-line-edge','clr-via-edge'].includes(v.type)))boundaryEvidence.status='FAIL';
  return {
    ok: violations.length === 0 && conn.length === 0 && orphanCopper.length === 0 && dpSkew.length === 0,
    clrViolations: violations.length, violations, byType, shorts: shorts.length, unconnected: conn,
    dpSkewRisk: dpSkew, orphanCopper, boundaryEvidence,
    violatingNets: [...new Set(violations.flatMap(v => [v.a, v.b]).filter(n => n && !n.includes(':')))],
    samples: violations.slice(0, 8), connSamples: conn.slice(0, 8),
    stats: { lines: lines.length, vias: vias.length, pads: pads.length, CLR },
  };
}

function padCells(bd, p) {
  if(p.anchorOnly)return new Set(p._layers.map(li=>li*bd.plane+bd.gy(p.y)*bd.W+bd.gx(p.x)));
  const { W, H } = bd;
  const set = new Set();
  const reach = Math.hypot(p.hw, p.hh) + 2;   // 角点全收（旋转盘）
  const i0 = Math.max(0, bd.gx(p.x - reach)), i1 = Math.min(W - 1, bd.gx(p.x + reach));
  const j0 = Math.max(0, bd.gy(p.y - reach)), j1 = Math.min(H - 1, bd.gy(p.y + reach));
  for (const li of p._layers) {
    const base = li * bd.plane;
    for (let j = j0; j <= j1; j++) {
      const wy = bd.wy(j);
      for (let i = i0; i <= i1; i++) {
        if (padDist(bd.wx(i), wy, p) <= 0) set.add(base + j * W + i);
      }
    }
  }
  return set;
}

function pathToSegs(path, bd) {
  const { W, plane } = bd;
  const cell = (k) => { const li = (k / plane) | 0, rem = k - li * plane; return { li, i: rem % W, j: (rem / W) | 0 }; };
  const out = [];
  const seenVia = new Set();
  let s = 0;
  const emit = (a, b) => {
    if (b <= a) return;
    const A = cell(path[a]), B = cell(path[b]);
    if (A.li === B.li && (A.i !== B.i || A.j !== B.j)) out.push({ type: 'line', li: A.li, i1: A.i, j1: A.j, i2: B.i, j2: B.j });
  };
  for (let idx = 1; idx <= path.length; idx++) {
    if (idx === path.length) { emit(s, path.length - 1); break; }
    const p = cell(path[idx - 1]), c = cell(path[idx]);
    if (p.li !== c.li) {
      emit(s, idx - 1);
      const vk = p.i * 100000 + p.j;
      if (!seenVia.has(vk)) { seenVia.add(vk); out.push({ type: 'via', i: p.i, j: p.j }); }
      s = idx;
      continue;
    }
    if (idx >= 2) {
      const q = cell(path[idx - 2]);
      const d1i = p.i - q.i, d1j = p.j - q.j, d2i = c.i - p.i, d2j = c.j - p.j;
      const collinear = d1i * d2j - d1j * d2i === 0 && d1i * d2i + d1j * d2j > 0;
      if (!collinear) { emit(s, idx - 1); s = idx - 1; }
    }
  }
  /* 合并同层共线首尾相接 */
  const merged = [];
  for (const seg of out) {
    const last = merged[merged.length - 1];
    if (last && last.type === 'line' && seg.type === 'line' && last.li === seg.li) {
      if (last.i2 === seg.i1 && last.j2 === seg.j1) {
        const di = seg.i2 - seg.i1, dj = seg.j2 - seg.j1;
        const E = last.i2 - last.i1, F = last.j2 - last.j1;
        if (E * dj - F * di === 0 && E * di + F * dj > 0) { last.i2 = seg.i2; last.j2 = seg.j2; continue; }
      }
      if (last.i1 === seg.i2 && last.j1 === seg.j2) {
        const di = seg.i1 - seg.i2, dj = seg.j1 - seg.j2;
        const E = last.i1 - last.i2, F = last.j1 - last.j2;
        if (E * dj - F * di === 0 && E * di + F * dj > 0) { last.i1 = seg.i1; last.j1 = seg.j1; continue; }
      }
    }
    merged.push(seg);
  }
  return merged.filter(s2 => s2.type === 'via' || (s2.i1 !== s2.i2 || s2.j1 !== s2.j2));
}

