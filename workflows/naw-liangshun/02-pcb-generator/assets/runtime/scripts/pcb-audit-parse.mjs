// 用途：epcb2 只读解析共用库（审计工具）——按 DOCHEAD 分段，容忍空载荷行，返回结构化记录
import fs from 'node:fs';

export function parseEpcb2(file) {
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n');
  const docs = [];
  const emptyBody = [];
  let cur = null;
  for (let ln = 0; ln < lines.length; ln++) {
    const line = lines[ln].replace(/\r$/, '');
    if (!line.trim()) continue;
    const i = line.indexOf('}||');
    if (i < 0) { emptyBody.push({ line: ln + 1, type: '?', raw: line.slice(0, 120) }); continue; }
    let head;
    try { head = JSON.parse(line.slice(0, i + 1)); } catch { emptyBody.push({ line: ln + 1, type: '?', raw: line.slice(0, 120) }); continue; }
    let payload = line.slice(i + 3);
    if (payload.endsWith('|')) payload = payload.slice(0, -1);
    if (head.type === 'DOCHEAD') {
      cur = { meta: JSON.parse(payload), docType: JSON.parse(payload).docType || null, recs: [] };
      docs.push(cur);
      continue;
    }
    if (!payload) {
      emptyBody.push({ line: ln + 1, type: head.type, ticket: head.ticket, id: head.id });
      continue;
    }
    let body;
    try { body = JSON.parse(payload); } catch (e) {
      emptyBody.push({ line: ln + 1, type: head.type, ticket: head.ticket, id: head.id, raw: payload.slice(0, 80) });
      continue;
    }
    if (cur) cur.recs.push({ type: head.type, ticket: head.ticket, id: head.id, idParsed: parseId(head.id), body, line: ln + 1 });
  }
  for (const doc of docs.filter(d => d.docType === 'PCB')) {
    const components = new Map(doc.recs.filter(r => r.type === 'COMPONENT').map(r => [r.id, r]));
    for (const r of doc.recs.filter(r => r.type === 'ATTR')) {
      const c = components.get(r.body.parentId);
      if (c) c.body.attrs = { ...c.body.attrs, [r.body.key]: r.body.value };
    }
  }
  return { docs, emptyBody, bytes: text.length };
}

function parseId(id) {
  if (typeof id !== 'string') return id;
  if (id.startsWith('[')) { try { return JSON.parse(id); } catch { return id; } }
  return id;
}

export const mil = (mm) => mm / 0.0254;

export function ptSegDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const L2 = dx * dx + dy * dy;
  if (L2 === 0) return Math.hypot(px - ax, py - ay);
  let t = ((px - ax) * dx + (py - ay) * dy) / L2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function orient(ax, ay, bx, by, cx, cy) { return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax); }
function onSeg(ax, ay, bx, by, cx, cy) {
  return Math.min(ax, bx) - 1e-9 <= cx && cx <= Math.max(ax, bx) + 1e-9
    && Math.min(ay, by) - 1e-9 <= cy && cy <= Math.max(ay, by) + 1e-9;
}
export function segsIntersect(ax, ay, bx, by, cx, cy, dx, dy) {
  const o1 = orient(ax, ay, bx, by, cx, cy), o2 = orient(ax, ay, bx, by, dx, dy);
  const o3 = orient(cx, cy, dx, dy, ax, ay), o4 = orient(cx, cy, dx, dy, bx, by);
  if (o1 === 0 && onSeg(ax, ay, bx, by, cx, cy)) return true;
  if (o2 === 0 && onSeg(ax, ay, bx, by, dx, dy)) return true;
  if (o3 === 0 && onSeg(cx, cy, dx, dy, ax, ay)) return true;
  if (o4 === 0 && onSeg(cx, cy, dx, dy, bx, by)) return true;
  return (o1 > 0) !== (o2 > 0) && (o3 > 0) !== (o4 > 0);
}
export function segSegDist(ax, ay, bx, by, cx, cy, dx, dy) {
  if (segsIntersect(ax, ay, bx, by, cx, cy, dx, dy)) return 0;
  return Math.min(
    ptSegDist(ax, ay, cx, cy, dx, dy), ptSegDist(bx, by, cx, cy, dx, dy),
    ptSegDist(cx, cy, ax, ay, bx, by), ptSegDist(dx, dy, ax, ay, bx, by));
}

export function pointInPad(px, py, pad) {
  // 生成器/原板两种形状语义都试（含 +90° 候选），命中任一即视为在盘内（宽判，避免误报“超出焊盘”）
  const dx = px - pad.x, dy = py - pad.y;
  if (pad.shape === 'ELLIPSE' || pad.shape === 'CIRCLE' || pad.shape === 'OVAL') {
    for (const [hw, hh] of [[pad.hw, pad.hh], [pad.hh, pad.hw]]) {
      if (hw <= 0 || hh <= 0) continue;
      if ((dx * dx) / (hw * hw) + (dy * dy) / (hh * hh) <= 1) return true;
    }
    return false;
  }
  for (const rotDeg of [pad.rot, pad.rot + 90, pad.rot - 90]) {
    const th = rotDeg * Math.PI / 180;
    const c = Math.cos(-th), s = Math.sin(-th);
    const lx = dx * c - dy * s, ly = dx * s + dy * c;
    for (const [hw, hh] of [[pad.hw, pad.hh], [pad.hh, pad.hw]]) {
      if (Math.abs(lx) <= hw && Math.abs(ly) <= hh) return true;
    }
  }
  return false;
}

export function padPoly(pad) {
  // 矩形盘的旋转外接四边形（用于间距计算）；椭圆按同面积矩形近似并在报告中注明
  const hw = pad.hw, hh = pad.hh, th = pad.rot * Math.PI / 180;
  const c = Math.cos(th), s = Math.sin(th);
  const out = [];
  for (const [lx, ly] of [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]]) {
    out.push([pad.x + lx * c - ly * s, pad.y + lx * s + ly * c]);
  }
  return out;
}

export function distSegToPoly(ax, ay, bx, by, poly) {
  let min = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const [cx, cy] = poly[i], [dx, dy] = poly[(i + 1) % poly.length];
    const d = segSegDist(ax, ay, bx, by, cx, cy, dx, dy);
    if (d < min) min = d;
  }
  return min;
}

export function distPtPoly(px, py, poly) {
  let min = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const [cx, cy] = poly[i], [dx, dy] = poly[(i + 1) % poly.length];
    const d = ptSegDist(px, py, cx, cy, dx, dy);
    if (d < min) min = d;
  }
  return min;
}
