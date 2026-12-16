/** R4/R5/R8补充硬门禁；真实旋转盘形、实体搭接、逐交界泪滴，不沿用全孔缺失计数。 */
import { padDist, distSegSeg, segmentPadDistance } from './p2-pcbmaze.mjs';
import { pcbRules } from './pcb-rules.mjs';
import { junctionWidthProof, teardropGeometryProof, tearPolygon } from './pcb-junctions.mjs';
const EPS = .01;
const near = (a, b) => Math.hypot(a.x - b.x, a.y - b.y) <= EPS;
const ends = l => [{ x: l.x1, y: l.y1 }, { x: l.x2, y: l.y2 }];
const inPad = (p, q) => padDist(q.x, q.y, p) <= EPS;
const onLayer = (p, layer) => p.through || p.layer === layer;
const key = (l, q) => `${l.net}/${l.layer}/${q.x.toFixed(4)}/${q.y.toFixed(4)}`;

export function detailedCopperQuality(data) {
  const { pads, lines, vias } = data;
  const nodes = new Map(), grouped = new Map();
  for (const l of lines) {
    const k = `${l.net}/${l.layer}`;
    if (!grouped.has(k)) grouped.set(k, []);
    grouped.get(k).push(l);
    for (const [i, p] of ends(l).entries()) {
      const k = key(l, p);
      if (!nodes.has(k)) nodes.set(k, { ...p, net: l.net, layer: l.layer, ends: [] });
      nodes.get(k).ends.push({ line: l, other: ends(l)[1 - i] });
    }
  }
  const bendsInPad = [], strictBendsInPad = [], centerJunctions = [], offCenterTerminations = [], endpointsOutsidePadShape = [], dangling = [];
  for (const n of nodes.values()) {
    const ownPads = pads.filter(p => p.net === n.net && p.multi && onLayer(p, n.layer));
    const hit = ownPads.find(p => inPad(p, n));
    const via = vias.some(v => v.net === n.net
      && Math.hypot(v.x - n.x, v.y - n.y) <= (v.diameter ?? pcbRules.viaDiameter) / 2 + EPS);
    let bend = false;
    for (let i = 0; i < n.ends.length; i++) for (let j = i + 1; j < n.ends.length; j++) {
      const a = n.ends[i].other, b = n.ends[j].other;
      const la = Math.hypot(a.x - n.x, a.y - n.y), lb = Math.hypot(b.x - n.x, b.y - n.y);
      if (la > EPS && lb > EPS && Math.abs((a.x - n.x) * (b.y - n.y) - (a.y - n.y) * (b.x - n.x)) / (la * lb) > .001) bend = true;
    }
    if (hit && bend) {
      const entry = { net: n.net, layer: n.layer, x: n.x, y: n.y, pad: hit.k };
      strictBendsInPad.push(entry);
      (Math.hypot(hit.x - n.x, hit.y - n.y) <= .05 ? centerJunctions : bendsInPad).push(entry);
    }
    if (n.ends.length !== 1 || via) continue;
    const { line } = n.ends[0];
    const touching = (grouped.get(`${n.net}/${n.layer}`) || []).some(l => l !== line
      && distSegSeg(n.x, n.y, n.x, n.y, l.x1, l.y1, l.x2, l.y2) < (line.w + l.w) / 2 - EPS);
    if (touching) continue;
    if (hit) {
      if (Math.hypot(hit.x - n.x, hit.y - n.y) > .05) offCenterTerminations.push({ net: n.net, layer: n.layer, x: n.x, y: n.y, pad: hit.k });
    } else {
      const close = ownPads.find(p => Math.hypot(p.x - n.x, p.y - n.y) <= Math.max(p.hw, p.hh) * 1.6);
      if (close) endpointsOutsidePadShape.push({ net: n.net, layer: n.layer, x: n.x, y: n.y, pad: close.k });
      else dangling.push({ net: n.net, layer: n.layer, x: n.x, y: n.y, line });
    }
  }
  const duplicates = [], overlaps = [], zeroLength = [], seen = new Set();
  for (const l of lines) {
    if (Math.hypot(l.x2 - l.x1, l.y2 - l.y1) < EPS) zeroLength.push(l);
    const k = ends(l).map(p => key(l, p)).sort().join('|');
    if (seen.has(k)) duplicates.push(l); else seen.add(k);
  }
  // 与旧审计保持一致：平行实体搭接、投影重叠>1mil；额外列出真实共线与偏移搭接。
  for (const list of grouped.values()) for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
    const a = list[i], b = list[j], dx = a.x2 - a.x1, dy = a.y2 - a.y1, la = Math.hypot(dx, dy), lb = Math.hypot(b.x2 - b.x1, b.y2 - b.y1);
    if (Math.max(a.x1, a.x2) + (a.w + b.w) / 2 < Math.min(b.x1, b.x2)
      || Math.max(b.x1, b.x2) + (a.w + b.w) / 2 < Math.min(a.x1, a.x2)
      || Math.max(a.y1, a.y2) + (a.w + b.w) / 2 < Math.min(b.y1, b.y2)
      || Math.max(b.y1, b.y2) + (a.w + b.w) / 2 < Math.min(a.y1, a.y2)) continue;
    if (!la || !lb || Math.abs(dx * (b.y2 - b.y1) - dy * (b.x2 - b.x1)) / (la * lb) > 1e-6) continue;
    const distance = distSegSeg(b.x1, b.y1, b.x2, b.y2, a.x1, a.y1, a.x2, a.y2);
    if (distance > (a.w + b.w) / 2) continue;
    const t1 = ((b.x1 - a.x1) * dx + (b.y1 - a.y1) * dy) / (la * la);
    const t2 = ((b.x2 - a.x1) * dx + (b.y2 - a.y1) * dy) / (la * la);
    const length = (Math.min(1, Math.max(t1, t2)) - Math.max(0, Math.min(t1, t2))) * la;
    if (length > 1) overlaps.push({ a, b, lengthMil: length,
      offsetMil: Math.abs((b.x1 - a.x1) * dy - (b.y1 - a.y1) * dx) / la });
  }
  const r4 = { ok: !bendsInPad.length && !offCenterTerminations.length && !endpointsOutsidePadShape.length,
    bendsInPad, strictBendsInPad, centerJunctions, offCenterTerminations, endpointsOutsidePadShape };
  const r8 = { ok: !dangling.length && !duplicates.length && !overlaps.length && !zeroLength.length,
    dangling, duplicates, overlaps, zeroLength };
  return { ok: r4.ok && r8.ok, r4, r8 };
}

export function junctionTeardropCoverage({ pads, lines, vias }, tears, { groundNets = ['GND'] } = {}) {
  const missing = [], covered = [], planeOnlyVias = [], unknownIds = [], notApplicable = [], notVerified = [], invalidTeardrops = [];
  const allJunctionsMissing = [], allJunctionsCovered = [];
  const physicalProof = new Set(), seenTears = new Map();
  const jointIds = new Set([...pads, ...vias].map(j => j.id).filter(Boolean));
  const lineIds = new Set(lines.map(l => l.id).filter(Boolean));
  const linesById = new Map(lines.map(l => [l.id, l]));
  for (const tear of tears) for (const ref of tear.refs || []) if (!jointIds.has(ref) && !lineIds.has(ref)) unknownIds.push(ref);
  for (const joint of [...pads.filter(p => p.net && p.multi), ...vias]) {
    const pad = joint.hw !== undefined;
    if (pad ? ![joint.hw, joint.hh, joint.ang].every(Number.isFinite) : !Number.isFinite(joint.diameter)) {
      notVerified.push({ jointId: joint.id, net: joint.net, reason: '实际交界尺寸/旋转缺失，不能判覆盖或不适用' });
      continue;
    }
    const radius = (joint.diameter ?? pcbRules.viaDiameter) / 2;
    let junctions = 0;
    for (const l of lines) {
      if (l.net !== joint.net || pad && !onLayer(joint, l.layer)) continue;
      const inside = p => pad ? inPad(joint, p) : Math.hypot(joint.x - p.x, joint.y - p.y) <= radius + EPS;
      // 整段包在同一铜盘中没有外露交界；穿过或终止在盘内的外露铜段计入。
      if (ends(l).every(inside)) continue;
      const touches = ends(l).some(inside) || (pad
        ? segmentPadDistance(l, joint) <= l.w / 2
        : distSegSeg(joint.x, joint.y, joint.x, joint.y, l.x1, l.y1, l.x2, l.y2) <= radius + l.w / 2);
      if (!touches) continue;
      junctions++;
      const entry = { joint: joint.k ?? joint.id, jointId: joint.id, lineId: l.id, net: l.net, layer: l.layer };
      if (!joint.id || !l.id) throw new Error('逐交界验收需要原生盘/孔/线ID，不能用计数代替');
      // EDA可把原始LINE拆成新ID；同一真实出口不能因记录分段变化而失去覆盖。
      // 仍须关联实际盘/孔及同层同网的活跃线，并逐出口验证真实铜形。
      const matched = tears.filter(t => t.layer === l.layer && t.net === l.net && (t.source === 'FILL'
        || t.refs?.includes(joint.id) && t.refs.some(id => { const r = linesById.get(id); return r?.net === l.net && r.layer === l.layer; })));
      for (const t of matched) {
        const p = teardropGeometryProof(t, joint, l);
        if (t.source === 'FILL' && !p.ok) continue; // 普通同网填充不能自动算作泪滴，也不因远离交界而报假错误。
        if (!seenTears.has(t)) {
          seenTears.set(t, { ...entry, tearId: t.id });
          if (!p.verified) notVerified.push({ ...entry, tearId: t.id, ...p });
        }
        if (p.verified && p.ok) physicalProof.add(t);
      }
      const geometry = junctionWidthProof(joint, l);
      if (!geometry.verified) notVerified.push({ ...entry, geometry });
      else if (geometry.equalOrWider) notApplicable.push({ ...entry, reason: '走线覆盖该方向整块铜投影，无收窄交界', geometry });
      const dx = l.x2 - l.x1, dy = l.y2 - l.y1;
      const directions = [...new Set(ends(l).filter(p => !inside(p))
        .map(p => Math.sign((p.x - joint.x) * dx + (p.y - joint.y) * dy)).filter(Boolean))];
      if (!directions.length && !geometry.equalOrWider) notVerified.push({ ...entry, reason: '无法确定实际交界出口方向' });
      for (const direction of directions) {
        const hit = matched.some(t => { const p = teardropGeometryProof(t, joint, l, direction); return p.verified && p.ok; });
        const side = { ...entry, direction, geometry };
        (hit ? allJunctionsCovered : allJunctionsMissing).push(side);
        if (geometry.verified && !geometry.equalOrWider) (hit ? covered : missing).push(side);
      }
    }
    if (!pad && !junctions) {
      if (groundNets.includes(joint.net)) planeOnlyVias.push(joint.id);
      else missing.push({ jointId: joint.id, net: joint.net, reason: '非GND无出线孔，不能套平面孔豁免' });
    }
  }
  for (const [t, entry] of seenTears) if (!physicalProof.has(t) && tearPolygon(t.path))
    invalidTeardrops.push({ ...entry, reason: '没有实际外露交界通过铜形证明' });
  return { ok: !missing.length && !unknownIds.length && !notVerified.length && !invalidTeardrops.length, covered, missing, notApplicable, notVerified, invalidTeardrops,
    planeOnlyVias, unknownIds, allJunctionsMissing, allJunctionsCovered };
}
