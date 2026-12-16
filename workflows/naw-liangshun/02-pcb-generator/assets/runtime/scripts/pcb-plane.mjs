/** 内层 GND 缝合孔与原生泪滴候选，最终铜实体必须经 EDA 检查。 */
import { pcbLocalCheck, padDist, distSegSeg, segmentPadDistance } from './p2-pcbmaze.mjs';
import { pcbRules } from './pcb-rules.mjs';
import { junctionWidthProof, teardropGeometryProof, tearPolygon } from './pcb-junctions.mjs';
import { teardropClearanceContext, teardropClearanceFits, rememberTeardrop } from './pcb-teardrop-geometry.mjs';

export function groundStitches({ pads, lines, vias, bounds, slots, outlineSegs }, {net='GND'}={}) {
  const added = [];
  for (let y = bounds.minY + 60; y < bounds.maxY - 60; y += 200) {
    for (let x = bounds.minX + 60; x < bounds.maxX - 60; x += 200) {
      const v = { net, x, y, diameter:Math.ceil(pcbRules.viaDiameter*100)/100,
        holeDiameter:Math.max(12.01,Math.ceil(pcbRules.viaHole*100)/100), stitching: true };
      if ([...vias, ...added].some(q => Math.hypot(x - q.x, y - q.y)
        < pcbRules.viaDiameter + pcbRules.holeHole)) continue;
      const nearby = lines.filter(l => Math.max(l.x1, l.x2) >= x - 50
        && Math.min(l.x1, l.x2) <= x + 50 && Math.max(l.y1, l.y2) >= y - 50
        && Math.min(l.y1, l.y2) <= y + 50);
      const check = pcbLocalCheck({ pads, lines: nearby, vias: [...vias, ...added, v], slots, outlineSegs });
      if (!check.clrViolations) added.push(v);
    }
  }
  return added;
}

export function nativeTeardrops(data, options = {}) {
  const { pads, lines, vias } = data;
  const tears = [], missing = [], notApplicable = [], context = teardropClearanceContext(data, options);
  const joints = [
    ...vias.map((v, i) => ({ ...v, diameter: v.diameter ?? pcbRules.viaDiameter, ref: { via: i } })),
    ...pads.filter(p => p.net && p.multi).map(p => ({ ...p, ref: { pad: p.k } })),
  ];
  for (const joint of joints) {
    const pad = joint.hw !== undefined, radius = pad ? Math.hypot(joint.hw, joint.hh) : joint.diameter / 2;
    const dist = p => pad ? padDist(p.x, p.y, joint) : Math.hypot(p.x - joint.x, p.y - joint.y) - radius;
    const radial = (x, y, origin = joint) => {
      let lo = 0, hi = radius * 2;
      for (let k = 0; k < 28; k++) { const mid = (lo + hi) / 2;
        if (dist({ x: origin.x + x * mid, y: origin.y + y * mid }) <= 0) lo = mid; else hi = mid; }
      return lo;
    };
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (l.net !== joint.net || (joint.ref.pad && !joint.through && joint.layer !== l.layer)) continue;
      const ends = [{ x: l.x1, y: l.y1 }, { x: l.x2, y: l.y2 }];
      if (ends.every(p => dist(p) <= .01)) continue;
      if (pad ? segmentPadDistance(l, joint) > l.w / 2 : distSegSeg(joint.x, joint.y, joint.x, joint.y, l.x1, l.y1, l.x2, l.y2) > radius + l.w / 2) continue;
      const width = junctionWidthProof(joint, l), entry = { joint: joint.ref, jointId: joint.id, line: i, net: l.net, layer: l.layer };
      if (width.equalOrWider) { notApplicable.push({ ...entry, width }); continue; }
      const length = Math.hypot(l.x2 - l.x1, l.y2 - l.y1), ux = (l.x2 - l.x1) / length, uy = (l.y2 - l.y1) / length;
      const t0 = (joint.x - l.x1) * ux + (joint.y - l.y1) * uy;
      const directions = [...new Set(ends.filter(p => dist(p) > .01).map(p => Math.sign((p.x - joint.x) * ux + (p.y - joint.y) * uy)).filter(Boolean))];
      for (const direction of directions) {
        const dx = ux * direction, dy = uy * direction, nx = -dy, ny = dx;
        const available = direction > 0 ? length - t0 : t0;
        let chosen;
        // A track close to the via diameter still needs a physically wider root.
        // Keep every candidate inside the real joint and subject to the same proof.
        const projection = { x: l.x1 + ux * t0, y: l.y1 + uy * t0 };
        // The bounding radius overestimates the ray exit of a rotated/elongated
        // pad. Keep established candidates first, then try the actual copper
        // boundary; every added shape still needs the same taper/clearance proof.
        const exitDistance = dist(projection) <= 0 ? radial(dx, dy, projection) : radius;
        candidates: for (const includeTrack of [false, true])
          for (const boundary of [...new Set([radius, exitDistance])])
          for (const extension of [8, 4, 2, 1]) for (const fraction of [.8, .95, .65, .5, .995]) {
          const reach = Math.min(available, boundary + extension);
          if (reach <= .01) continue;
          const projected = { x: l.x1 + ux * t0, y: l.y1 + uy * t0 };
          const origin = dist(projected) <= 0 ? projected : joint;
          const base = Math.min(radial(dx, dy, origin) * .4, reach * .5);
          const root = { x: origin.x + dx * base, y: origin.y + dy * base };
          const leftMax = radial(nx, ny, root) * fraction, rightMax = radial(-nx, -ny, root) * fraction;
          const half = Math.min(leftMax, rightMax);
          const tipT = t0 + direction * reach, tip = { x: l.x1 + ux * tipT, y: l.y1 + uy * tipT };
          for (const [padLeft, padRight] of [[half, half], [leftMax, rightMax],
            [leftMax, Math.min(rightMax, l.w / 2)], [Math.min(leftMax, l.w / 2), rightMax]]) {
            // A grazing/diagonal root can span both pad copper and existing track.
            // The union is only a candidate; taper and foreign-copper checks stay mandatory.
            const offset = (root.x - projected.x) * nx + (root.y - projected.y) * ny;
            const left = includeTrack ? Math.max(padLeft, l.w / 2 - offset) : padLeft;
            const right = includeTrack ? Math.max(padRight, l.w / 2 + offset) : padRight;
            if (Math.max(left, right) <= l.w / 2 + .01 || Math.min(left, right) <= .01) continue;
            const ps = [{ x: root.x + nx * left, y: root.y + ny * left },
              { x: tip.x + nx * l.w / 2, y: tip.y + ny * l.w / 2 },
              { x: tip.x - nx * l.w / 2, y: tip.y - ny * l.w / 2 }, { x: root.x - nx * right, y: root.y - ny * right }];
            const path = [ps[0].x, ps[0].y, 'L', ...ps.slice(1).flatMap(p => [p.x, p.y]), ps[0].x, ps[0].y]
              .map(v => typeof v === 'number' ? Math.round(v * 10000) / 10000 : v);
            const tear = { ...entry, path, direction, asymmetric: left !== right };
            const quantized = tearPolygon(path);
            if (!quantized || !teardropGeometryProof(tear, joint, l, direction).ok || !teardropClearanceFits(quantized, tear, context)) continue;
            chosen = tear; tears.push(tear); rememberTeardrop(context, quantized, tear); break candidates;
          }
        }
        if (!chosen) missing.push({ ...entry, direction, reason: '实际铜形/净空不足，仍须改出口；不能豁免' });
      }
    }
  }
  return { tears, missing, notApplicable, ok: !missing.length };
}
