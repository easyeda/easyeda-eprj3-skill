'use strict';
/**
 * layout-review.js — declarative placement and routing review (pure, offline).
 *
 * The AI still authors every coordinate (docs/ai-layout.md). This module never
 * moves a part, never picks a position, never writes copper and never runs a
 * placement engine. It only checks what the design *declares* about placement
 * and routing against the resolved geometry, and reports findings with a `fix`.
 *
 * Optional declarations live under `pcb.review` (absent = nothing is checked,
 * so existing designs behave exactly as before):
 *
 *   rows          [{ name, refs:[...], axis:'x'|'y', toleranceMil, pitchMil? }]
 *   fixed         { REF: [x, y, angle] }
 *   services      [{ from:'REF'|'REF.PAD', to:'REF.PAD', maxDistanceMil }]
 *   edges         [{ ref, edge:'left'|'right'|'top'|'bottom', maxInsetMil }]
 *   lengthGroups  [{ name, nets:[...], toleranceMil }]
 *   pairMaxSkewMil  number — applied to the pairs declared in `expect.pairs`
 *
 * Every tolerance must be declared explicitly; an undeclared tolerance is
 * reported as skipped, never silently passed. Equal length is NOT a
 * differential-pair or impedance qualification — see the scope strings.
 */

const G = require('./geom');
const { reviewRelations } = require('./pcb-relations');

const RULES = {
  R001: { level: 'error', text: 'declared row member is off the row baseline' },
  R002: { level: 'error', text: 'declared fixed placement does not match pcb.place' },
  R003: { level: 'error', text: 'declared service pair exceeds its maximum pad distance' },
  R004: { level: 'error', text: 'declared edge part is further from its board edge than allowed' },
  R005: { level: 'error', text: 'review declaration references an unknown reference or net' },
  R006: { level: 'error', text: 'declared row pitch is not uniform' },
  R101: { level: 'error', text: 'declared pair net has no authored copper' },
  R102: { level: 'error', text: 'declared length group exceeds its tolerance' },
  R103: { level: 'warn', text: 'declared length group has no authored copper to measure' },
  R104: { level: 'error', text: 'declared pair exceeds its maximum skew' },
  R007: { level: 'error', text: 'declared same-net service pad edge gap exceeds locality limit' },
  R008: { level: 'error', text: 'declared series terminals face away from source or target' },
  R009: { level: 'error', text: 'declared bus pad order reverses or collapses' },
  R010: { level: 'error', text: 'declared routing corridor lacks cross-section capacity' },
  R011: { level: 'error', text: 'component envelopes block a declared routing corridor' }
};

const PLACEMENT_SCOPE = 'Reviews declared placement intents against resolved geometry; it is not a placement engine and does not prove routability.';
const ROUTING_SCOPE = 'Reviews declared pair/length intents against authored copper; equal length is not a differential-pair, impedance, coupling or return-path qualification, and client-routed copper is invisible here.';

function finding(code, msg, fix, extra) {
  return Object.assign({ code, level: RULES[code].level, msg, fix }, extra || {});
}

function rotatedBox(rect, place) {
  const [x, y, angle] = place;
  const pts = [[rect.x1, rect.y1], [rect.x2, rect.y1], [rect.x2, rect.y2], [rect.x1, rect.y2]]
    .map(([px, py]) => {
      const r = G.rotate(px, py, angle || 0);
      return { x: x + r.x, y: y + r.y };
    });
  return G.bboxOfPoints(pts);
}

function padRect(pad, place) {
  const hw = pad.width / 2;
  const hh = pad.height / 2;
  return rotatedBox({ x1: pad.at[0] - hw, x2: pad.at[0] + hw, y1: pad.at[1] - hh, y2: pad.at[1] + hh }, place);
}

function padPolygon(pad, place) {
  const hw = pad.width / 2, hh = pad.height / 2;
  return [[-hw,-hh],[hw,-hh],[hw,hh],[-hw,hh]].map(([u,v]) => {
    const p = G.rotate(pad.at[0]+u,pad.at[1]+v,place[2] || 0);
    return {x:place[0]+p.x,y:place[1]+p.y};
  });
}
function polygonDistance(a,b) {
  const edges = ps => ps.map((p,i) => ({x1:p.x,y1:p.y,x2:ps[(i+1)%ps.length].x,y2:ps[(i+1)%ps.length].y}));
  const ea=edges(a),eb=edges(b);
  const inside=(p,ps)=>{let hit=false;for(let i=0,j=ps.length-1;i<ps.length;j=i++){const u=ps[i],v=ps[j];if((u.y>p.y)!==(v.y>p.y)&&p.x<(v.x-u.x)*(p.y-u.y)/(v.y-u.y)+u.x)hit=!hit;}return hit;};
  if(inside(a[0],b)||inside(b[0],a)||ea.some(e=>eb.some(f=>G.segsIntersect(e,f,true))))return 0;
  return Math.min(...a.flatMap(p=>eb.map(e=>G.pointSegDist(p,e))),...b.flatMap(p=>ea.map(e=>G.pointSegDist(p,e))));
}

function rectDistance(a, b) {
  return Math.hypot(Math.max(0, a.x1 - b.x2, b.x1 - a.x2), Math.max(0, a.y1 - b.y2, b.y1 - a.y2));
}

function trackLength(track) {
  let total = 0;
  for (let i = 1; i < track.points.length; i += 1) {
    total += Math.hypot(track.points[i][0] - track.points[i - 1][0], track.points[i][1] - track.points[i - 1][1]);
  }
  return total;
}

function review(design, geometry) {
  const findings = [];
  const skipped = [];
  if (design.skipPcb) {
    skipped.push({ rule: 'SKIP', reason: 'design sets "pcb": false — nothing to review' });
    return { findings, skipped, errors: 0, warnings: 0, scope: { placement: PLACEMENT_SCOPE, routing: ROUTING_SCOPE } };
  }

  const pcb = design.pcbSpec || {};
  const decl = pcb.review || null;
  const place = pcb.place || {};
  const mode = pcb.mode || 'routed';
  const tracks = Array.isArray(pcb.tracks) ? pcb.tracks : [];
  const footprints = new Map(((geometry && geometry.footprints) || []).map((f) => [f.ref, f]));
  const netNames = new Set();
  for (const f of footprints.values()) for (const p of f.pads || []) if (p.net) netNames.add(p.net);
  const lengthOf = (net) => tracks.filter((t) => t.net === net).reduce((sum, t) => sum + trackLength(t), 0);

  const bodyOf = (ref) => {
    const f = footprints.get(ref);
    if (!f || !f.bbox || !place[ref]) return null;
    return rotatedBox(f.bbox, place[ref]);
  };
  const padsOf = (ref) => {
    const f = footprints.get(ref);
    if (!f || !place[ref]) return null;
    return (f.pads || []).map((p) => ({ num: String(p.num), net: p.net || null, rect: padRect(p, place[ref]),polygon:padPolygon(p,place[ref]) }));
  };
  const resolvePads = (token) => {
    if (typeof token !== 'string' || !token) return null;
    const [ref, padNum] = token.split('.');
    const pads = padsOf(ref);
    if (!pads) return null;
    if (padNum === undefined) return pads;
    const pad = pads.find((p) => p.num === String(padNum));
    return pad ? [pad] : null;
  };

  if (!decl) {
    skipped.push({ rule: 'SKIP', reason: 'no pcb.review declaration — nothing to review (default behaviour unchanged)' });
  } else {
    for (const row of decl.rows || []) {
      if (!row || !Array.isArray(row.refs) || row.refs.length < 2 || !['x', 'y'].includes(row.axis)) {
        findings.push(finding('R005', `rows[] needs at least two refs and axis "x" or "y"`, 'fix the row declaration under pcb.review.rows'));
        continue;
      }
      if (!Number.isFinite(row.toleranceMil) || row.toleranceMil < 0) {
        skipped.push({ rule: 'R001', reason: `row "${row.name || row.refs.join(',')}": no explicit toleranceMil — baseline not judged` });
        continue;
      }
      const boxes = row.refs.map(bodyOf);
      const blind = row.refs.filter((ref, i) => !boxes[i]);
      if (blind.length) {
        findings.push(finding('R005', `row "${row.name || ''}": no resolved body for ${blind.join(', ')}`,
          'check the refs against pcb.place and the footprint library', { refs: blind }));
        continue;
      }
      const cross = row.axis === 'x' ? 'y' : 'x';
      const centers = boxes.map((b) => (b[`${cross}1`] + b[`${cross}2`]) / 2);
      const sorted = centers.slice().sort((a, b) => a - b);
      const baselineErrorMil = sorted[sorted.length - 1] - sorted[0];
      if (baselineErrorMil > row.toleranceMil) {
        const detail = row.refs.map((ref, i) => `${ref}=${centers[i].toFixed(2)}`).join(', ');
        findings.push(finding('R001',
          `row "${row.name || ''}": members span ${baselineErrorMil.toFixed(2)} mil on the ${cross} axis (tolerance ${row.toleranceMil}); ${cross} centres: ${detail}`,
          `align the row in pcb.place so the members span at most ${row.toleranceMil} mil on the ${cross} axis`,
          { refs: row.refs, centersMil: centers, baselineErrorMil }));
      }
      if (Number.isFinite(row.pitchMil)) {
        const along = row.axis;
        const positions = boxes.map((b) => (b[`${along}1`] + b[`${along}2`]) / 2);
        for (let i = 1; i < positions.length; i += 1) {
          const gap = positions[i] - positions[i - 1];
          if (Math.abs(gap - row.pitchMil) > row.toleranceMil) {
            findings.push(finding('R006',
              `row "${row.name || ''}": ${row.refs[i - 1]}→${row.refs[i]} pitch is ${gap.toFixed(2)} mil, declared ${row.pitchMil}`,
              `set the ${along} spacing between ${row.refs[i - 1]} and ${row.refs[i]} to ${row.pitchMil} mil (±${row.toleranceMil})`,
              { refs: [row.refs[i - 1], row.refs[i]], pitchMil: gap }));
          }
        }
      }
    }

    for (const [ref, expected] of Object.entries(decl.fixed || {})) {
      const actual = place[ref];
      if (!actual) {
        findings.push(finding('R005', `fixed: ${ref} is not in pcb.place`, 'declare the ref in pcb.place or drop it from pcb.review.fixed', { ref }));
        continue;
      }
      if (!Array.isArray(expected) || expected.length !== 3 || !expected.every(Number.isFinite)) {
        findings.push(finding('R005','fixed placement must contain three finite numbers','correct pcb.review.fixed')); continue;
      }
      const differs = [0, 1].some((i) => Math.abs(actual[i] - expected[i]) > 1e-3)
        || Math.abs((((actual[2]-expected[2])%360)+540)%360-180)>1e-3;
      if (differs) {
        findings.push(finding('R002', `fixed: ${ref} is at [${actual.join(', ')}] but declared [${expected.join(', ')}]`,
          `restore pcb.place.${ref} to [${expected.join(', ')}] or update the declaration`, { ref, actual, expected }));
      }
    }

    for (const service of decl.services || []) {
      const from = resolvePads(service && service.from);
      const to = resolvePads(service && service.to);
      if (!from || !to) {
        findings.push(finding('R005', `services: cannot resolve ${service && service.from} → ${service && service.to}`,
          'use "REF" or "REF.PAD" with refs that exist in pcb.place', { service }));
        continue;
      }
      if (!Number.isFinite(service.maxDistanceMil) || service.maxDistanceMil < 0) {
        skipped.push({ rule: 'R003', reason: `service ${service.from}→${service.to}: no explicit maxDistanceMil — not judged` });
        continue;
      }
      let distanceMil = Infinity;
      for (const a of from) for (const b of to) distanceMil = Math.min(distanceMil, polygonDistance(a.polygon,b.polygon));
      if (distanceMil > service.maxDistanceMil) {
        findings.push(finding('R003',
          `service ${service.from}→${service.to}: pad-to-pad distance ${distanceMil.toFixed(2)} mil exceeds ${service.maxDistanceMil}`,
          `move the parts closer in pcb.place or relax the declared service distance with a reason`,
          { from: service.from, to: service.to, distanceMil, maxDistanceMil: service.maxDistanceMil }));
      }
    }

    for (const item of decl.edges || []) {
      const body = item && bodyOf(item.ref);
      if (!body) {
        findings.push(finding('R005', `edges: cannot resolve ${item && item.ref}`, 'use a ref that exists in pcb.place', { item }));
        continue;
      }
      if (!Number.isFinite(item.maxInsetMil) || item.maxInsetMil < 0) {
        skipped.push({ rule: 'R004', reason: `edge ${item.ref}: no explicit maxInsetMil — not judged` });
        continue;
      }
      const inset = {
        left: body.x1, right: design.board.width - body.x2, bottom: body.y1, top: design.board.height - body.y2
      }[item.edge];
      if (!Number.isFinite(inset)) {
        findings.push(finding('R005', `edges: ${item.ref} has an unknown edge "${item.edge}"`, 'use left, right, top or bottom', { item }));
        continue;
      }
      if (inset > item.maxInsetMil) {
        findings.push(finding('R004',
          `edge ${item.ref}: body is ${inset.toFixed(2)} mil from the ${item.edge} board edge, allowed ${item.maxInsetMil}`,
          `move ${item.ref} toward the ${item.edge} edge in pcb.place or update the declared inset`,
          { ref: item.ref, edge: item.edge, insetMil: inset, maxInsetMil: item.maxInsetMil }));
      }
    }
  }

  for (const pair of (design.expect && Array.isArray(design.expect.pairs) ? design.expect.pairs : [])) {
    if (!Array.isArray(pair) || pair.length !== 2 || pair[0]===pair[1]) {
      findings.push(finding('R005','a pair needs two distinct nets','correct expect.pairs')); continue;
    }
    const [a, b] = pair;
    const unknown = [a, b].filter((n) => !netNames.has(n));
    if (unknown.length) {
      findings.push(finding('R005', `pair ${a}/${b}: unknown net(s) ${unknown.join(', ')}`, 'declare only nets that exist in the design', { pair }));
      continue;
    }
    if (mode === 'placed-only') {
      skipped.push({ rule: 'R101', reason: `pair ${a}/${b}: placed-only has no authored copper to measure` });
      continue;
    }
    const without = [a, b].filter((n) => lengthOf(n) === 0);
    if (without.length) {
      findings.push(finding('R101', `pair ${a}/${b}: no authored copper for ${without.join(', ')}`,
        'route the pair in pcb.tracks (client-routed copper is not visible to this check)', { pair, without }));
      continue;
    }
    if (decl && Number.isFinite(decl.pairMaxSkewMil)) {
      const skewMil = Math.abs(lengthOf(a) - lengthOf(b));
      if (skewMil > decl.pairMaxSkewMil) {
        findings.push(finding('R104',
          `pair ${a}/${b}: authored length skew ${skewMil.toFixed(2)} mil exceeds ${decl.pairMaxSkewMil}`,
          'lengthen the shorter net in pcb.tracks (length matching is not an impedance qualification)', { pair, skewMil }));
      }
    } else {
      skipped.push({rule:'R104',reason:'No explicit pairMaxSkewMil; pair skew is NOT_VERIFIED'});
    }
  }

  for (const group of (decl && decl.lengthGroups) || []) {
    if (!group || !Array.isArray(group.nets) || group.nets.length < 2 || new Set(group.nets).size!==group.nets.length) {
      findings.push(finding('R005', 'lengthGroups[] needs a name and at least two nets', 'fix the declaration under pcb.review.lengthGroups'));
      continue;
    }
    const unknown = group.nets.filter((n) => !netNames.has(n));
    if (unknown.length) {
      findings.push(finding('R005', `length group "${group.name}": unknown net(s) ${unknown.join(', ')}`, 'declare only nets that exist in the design', { group }));
      continue;
    }
    if (!Number.isFinite(group.toleranceMil) || group.toleranceMil < 0) {
      skipped.push({ rule: 'R102', reason: `length group "${group.name}": no explicit toleranceMil — not judged` });
      continue;
    }
    const lengths = new Map(group.nets.map((n) => [n, lengthOf(n)]));
    const missing = group.nets.filter((n) => lengths.get(n) === 0);
    if (mode === 'placed-only' || missing.length) {
      findings.push(finding('R103', `length group "${group.name}": no authored copper to measure for ${missing.join(', ') || 'the group'}`,
        'route the group in pcb.tracks, or drop the declaration for a placement-only draft', { group, missing }));
      continue;
    }
    const targetMil = Math.max(...lengths.values());
    for (const net of group.nets) {
      const addMil = targetMil - lengths.get(net);
      if (addMil > group.toleranceMil) {
        findings.push(finding('R102',
          `length group "${group.name}": ${net} is ${addMil.toFixed(2)} mil shorter than the group target ${targetMil.toFixed(2)} (tolerance ${group.toleranceMil})`,
          `add ${addMil.toFixed(2)} mil of length to ${net} in pcb.tracks`, { group: group.name, net, addMil, targetMil }));
      }
    }
  }

  const relations = reviewRelations(design, geometry);
  findings.push(...relations.findings); skipped.push(...relations.skipped);
  const errors = findings.filter((f) => f.level === 'error').length;
  const warnings = findings.filter((f) => f.level === 'warn').length;
  return { findings, skipped, errors, warnings, scope: { placement: PLACEMENT_SCOPE, routing: ROUTING_SCOPE } };
}

module.exports = { review, RULES, trackLength };
