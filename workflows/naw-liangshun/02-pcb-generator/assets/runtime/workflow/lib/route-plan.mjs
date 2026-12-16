/**
 * route-plan.mjs —— 原理图连线/标签白名单计划（2026-10-16 连线与标签纪律改造）。
 *
 * 用户确认的口径（06-docs/design/原理图连线与标签纪律.md，电路无关、禁止写死单工程）：
 *   W1 功能链直连：同分区且 ≥2 引脚的网（GND 除外）实线成链（主干+T 支线）；
 *      串联小器件摆链轴上、并联（端接）小器件垂直挂主干，由 computeAlignPose/布局保障。
 *   L1 标签白名单：标签只允许 ①跨区网的分区边界（每区链头恰 1 个 / 孤立脚 1 个）
 *      ②地网每引脚 1 个（标准画法）。区内信号/电源网出现标签即违规。
 *   L2 每引脚必有归属：要么被实线组覆盖，要么有同名标签（连通不丢，04-review 兜底）。
 *
 * 纯函数、不碰 EDA。planGroupPaths 同时被 code/03-place.js 内联（GEOM-PLAN 标记段），
 * 单测强制两边逐案一致，防止双实现漂移。
 */
import { classifyNet } from './netlabels.mjs';

/* 链头偏好：位号约定里的无源小件不做链头（标签放在端口/IC 脚更好读）。
   只是"偏好"—— 全是小件时取排序第一个，仍然确定性。 */
const PASSIVE_RE = /^(R|C|L|D|FB|LED|TVS|Z)\d+/i;

const headOf = (sorted) => {
  for (const p of sorted) if (!PASSIVE_RE.test(String(p).split('.')[0])) return p;
  return sorted[0];
};

/**
 * @param {{components:Array, nets:Array, regions:Array}} input
 *   regions: normalize/layoutRegions 产出的 [{name, refs}]（孤儿器件以自身 ref 为区）。
 * @returns {{wireGroups:Array, labels:Array, perNet:Object, stats:Object}}
 *   wireGroups: [{net, region, pins:[引脚键...], head}] —— 每组一条主干+T 支线
 *   labels:     [{net, pin, region, reason}] —— 标签白名单（normalize 据此注入单点 wires）
 */
export function routePlan({ components, nets, regions }) {
  const regionOfRef = new Map();
  for (const rec of regions || []) for (const r of (rec.refs || [])) regionOfRef.set(r, rec.name);
  const regionOf = (ref) => regionOfRef.get(ref) || ref;

  const wireGroups = [];
  const labels = [];
  const perNet = {};
  for (const n of nets || []) {
    const name = String(n.name || '');
    if (!name) continue;
    const pins = (n.pins || []).map(String);
    if (!pins.length) continue;
    const cls = classifyNet(name);
    const rec = { cls, groups: [], solos: [], labels: [] };

    if (cls === 'ground') {
      /* 地：不做分区汇聚 —— 每个端接/去耦脚独立接地符号是标准画法，
         且地干线横穿分区必然穿件（W2 不允许）。 */
      for (const p of pins.slice().sort()) {
        rec.solos.push(p);
        const l = { net: name, pin: p, region: regionOf(p.split('.')[0]), reason: 'ground' };
        rec.labels.push(l); labels.push(l);
      }
      perNet[name] = rec;
      continue;
    }

    const byRegion = new Map();
    for (const p of pins) {
      const rg = regionOf(p.split('.')[0]);
      if (!byRegion.has(rg)) byRegion.set(rg, []);
      byRegion.get(rg).push(p);
    }
    const cross = byRegion.size > 1;
    for (const rg of [...byRegion.keys()].sort()) {
      const sorted = byRegion.get(rg).slice().sort();
      if (sorted.length >= 2) {
        const head = headOf(sorted);
        const g = { net: name, region: rg, pins: sorted, head };
        wireGroups.push(g);
        rec.groups.push({ region: rg, pins: sorted, head });
        if (cross) {
          const l = { net: name, pin: head, region: rg, reason: 'cross-head' };
          rec.labels.push(l); labels.push(l);
        }
      } else {
        rec.solos.push(sorted[0]);
        const l = { net: name, pin: sorted[0], region: rg, reason: cross ? 'cross-solo' : 'solo' };
        rec.labels.push(l); labels.push(l);
      }
    }
    perNet[name] = rec;
  }

  const wiredPins = wireGroups.reduce((s, g) => s + g.pins.length, 0);
  const totalPins = (nets || []).reduce((s, n) => s + (n.pins || []).length, 0);
  return {
    wireGroups, labels, perNet,
    stats: { groups: wireGroups.length, wiredPins, labels: labels.length, pins: totalPins,
      ratio: totalPins ? Math.round((labels.length / totalPins) * 1000) / 1000 : 0 },
  };
}

/**
 * 一条实线组的几何（v2，2026-10-16 真跑 ad834clean1 三缺陷修复后）：
 *   · 主干轴选「总引脚最多的器件」的引脚轴（端口/IC 行是天然总线轴）；
 *   · 离轴引脚先试直落，被挡（同列其它引脚/本体/他区/已建线）再试 Z 形绕行
 *     （横移 ±60/±120 后落主干，主干自动延伸到 T 接点）——SMA 壳脚挡列的解法；
 *   · 任一引脚所有候选都被拒 → 整组返回 null（调用方降级标签并补签，绝不丢脚）。
 *
 * @param {Array<{x:number,y:number,key:string,ref:string}>} pts 整数坐标（2~8 个）
 * @param {object} ctx { skip:Set<"ref|x,y">, allow:Set<ref>, ownRegion, net,
 *                       pinCountOf(ref)→int,
 *                       segHitsPin(x0,y0,x1,y1,skip), segHitsBody(x0,y0,x1,y1,allow),
 *                       segInOtherRegion(minX,minY,maxX,maxY,ownRegion), segHitsPlaced(x0,y0,x1,y1,net) }
 * @returns {Array<Array<{x,y}>>}|null  [主干, 支线...]，相邻点必正交；支线方向为「引脚→主干」
 */
export function planGroupPaths(pts, ctx = {}) {
  const segOK = (x0, y0, x1, y1) => {
    if (ctx.segHitsPin && ctx.segHitsPin(x0, y0, x1, y1, ctx.skip)) return false;
    if (ctx.segHitsBody && ctx.segHitsBody(x0, y0, x1, y1, ctx.allow)) return false;
    if (ctx.segInOtherRegion && ctx.segInOtherRegion(Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1), ctx.ownRegion)) return false;
    if (ctx.segHitsPlaced && ctx.segHitsPlaced(x0, y0, x1, y1, ctx.net)) return false;
    return true;
  };
  const pathOK = (path) => {
    for (let i = 1; i < path.length; i++) {
      if (!segOK(path[i - 1].x, path[i - 1].y, path[i].x, path[i].y)) return false;
    }
    return true;
  };
  const tryAxis = (horizontal) => {
    const sorted = pts.slice().sort((a, b) => (a.x - b.x) || (a.y - b.y) || (a.key < b.key ? -1 : 1));
    const cnt = {};
    for (const q of sorted) cnt[q.ref] = (cnt[q.ref] || 0) + 1;
    let hub = null, best = null;
    for (const q of sorted) {
      const k = [ctx.pinCountOf ? (ctx.pinCountOf(q.ref) || 0) : 0, cnt[q.ref]];
      if (!hub || k[0] > best[0] || (k[0] === best[0] && k[1] > best[1])) { hub = q; best = k; }
    }
    const coord = (q) => (horizontal ? q.x : q.y);
    const T0 = horizontal ? hub.y : hub.x;
    /* 主干轴候选：枢纽坐标 + 外移档位（ad834clean5 实锤：连接器壳脚同排、IC 引脚 5u 间距、
       LED/端接共列都会挡死原轴——外移 60/120 落到器件体外侧，引脚全部垂落/绕行接入） */
    for (const off of [0, 60, -60, 120, -120]) {
      const T = T0 + off;
      let lo = Math.min(...sorted.map(coord)), hi = Math.max(...sorted.map(coord));
      const branches = [];
      let ok = true;
      for (const q of sorted) {
        if (off === 0 && (horizontal ? q.y : q.x) === T) continue;   /* 原轴上的引脚由主干直连 */
        const cands = [horizontal
          ? [{ x: q.x, y: q.y }, { x: q.x, y: T }]
          : [{ x: q.x, y: q.y }, { x: T, y: q.y }]];
        for (const d of [60, -60, 120, -120]) {
          cands.push(horizontal
            ? [{ x: q.x, y: q.y }, { x: q.x + d, y: q.y }, { x: q.x + d, y: T }]
            : [{ x: q.x, y: q.y }, { x: q.x, y: q.y + d }, { x: T, y: q.y + d }]);
        }
        let done = null;
        for (const path of cands) { if (pathOK(path)) { done = path; break; } }
        if (!done) { ok = false; break; }
        const entry = done[done.length - 1];
        const e = horizontal ? entry.x : entry.y;
        lo = Math.min(lo, e); hi = Math.max(hi, e);
        branches.push(done);
      }
      if (!ok) continue;
      const trunk = horizontal ? [{ x: lo, y: T }, { x: hi, y: T }] : [{ x: T, y: lo }, { x: T, y: hi }];
      const paths = [trunk, ...branches];
      let allOk = true;
      for (const p of paths) if (!pathOK(p)) { allOk = false; break; }
      if (allOk) return paths;
    }
    return null;
  };
  const xs = pts.map((q) => q.x), ys = pts.map((q) => q.y);
  const spanX = Math.max(...xs) - Math.min(...xs), spanY = Math.max(...ys) - Math.min(...ys);
  return tryAxis(spanX >= spanY) || tryAxis(spanX < spanY);
}
