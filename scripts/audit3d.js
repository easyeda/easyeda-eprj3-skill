#!/usr/bin/env node
// audit3d.js — 3D component-body collision gate, pure Node (no Python, no FreeCAD).
//
// The client DRC is 2D: a board can pass DRC and still have a connector body
// intersect a neighbouring part (easyeda-api-skill#30). This gate asks the
// EasyEDA Pro client to export the PCB's component models as OBJ (the client
// tessellates STEP models itself), segments the merged mesh into solids,
// maps the solids back to designators through each component's pads, and runs
// triangle-pair intersection plus a voxel overlap-volume estimate between
// component pairs. Everything after the export runs in this process.
//
//   node scripts/audit3d.js --dir <project> [--pcb <title|file>] [--strict] [--json]
//                           [--out-dir <dir>]
//
// Requires the EasyEDA Pro CLI (V4.1.94+). Writes
// <project>/.tmp/audit3d/{board.obj,components.json,report.json}.
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const CLI = require('./lib/cli');

const MIL = 0.0254;             // mil -> mm
const PAD_MARGIN = 0.8;         // mm around a component's pad rectangle
const MAX_MAP_DIST = 4.0;       // mm from a solid's centre to a pad rectangle
const SIDE_PENALTY = 0.6;       // mm preference for own board side
const MIN_INTERSECT_VOL = 0.001; // mm^3; shared volume above this is an error
const MAX_TRI_PAIRS = 20000;    // cap per component pair

const ARGS = process.argv.slice(2);
const JSON_OUT = ARGS.includes('--json');
const STRICT = ARGS.includes('--strict');
function argValue(name) {
  const i = ARGS.indexOf(name);
  return i >= 0 && i + 1 < ARGS.length ? ARGS[i + 1] : null;
}
const DIR = argValue('--dir');
const PCB_ARG = argValue('--pcb');
const OUT_DIR = path.resolve(argValue('--out-dir') || (DIR ? path.join(DIR, '.tmp', 'audit3d') : '.tmp/audit3d'));

// ---------------------------------------------------------------- zip / obj

/** Read every file from a ZIP buffer (deflate or stored). Node's zlib only. */
function unzipEntries(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error('not a ZIP archive');
  let eocd = -1;
  const stop = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= stop; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('ZIP: end of central directory not found');
  const count = buf.readUInt16LE(eocd + 10);
  const cdOfs = buf.readUInt32LE(eocd + 16);
  const entries = [];
  let p = cdOfs;
  for (let i = 0; i < count; i += 1) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('ZIP: bad central directory entry');
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOfs = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (buf.readUInt32LE(localOfs) !== 0x04034b50) throw new Error(`ZIP: bad local header for ${name}`);
    const lNameLen = buf.readUInt16LE(localOfs + 26);
    const lExtraLen = buf.readUInt16LE(localOfs + 28);
    const dataOfs = localOfs + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(dataOfs, dataOfs + compSize);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = zlib.inflateRawSync(raw);
    else throw new Error(`ZIP: unsupported compression method ${method} for ${name}`);
    entries.push({ name, data });
  }
  return entries;
}

/** Parse OBJ text into {positions, faces}; faces are triangulated, 0-based. */
function parseObj(text) {
  const positions = [];
  const faces = [];
  const lines = String(text).split(/\r?\n/);
  for (const line of lines) {
    if (line.charCodeAt(0) !== 118 && line.charCodeAt(0) !== 102) continue; // 'v' / 'f'
    if (line.startsWith('v ')) {
      const p = line.slice(2).trim().split(/\s+/);
      positions.push([Number(p[0]), Number(p[1]), Number(p[2])]);
    } else if (line.startsWith('f ')) {
      const refs = line.slice(2).trim().split(/\s+/);
      const idx = refs.map((t) => {
        const v = parseInt(t.split('/')[0], 10);
        return v > 0 ? v - 1 : positions.length + v;
      });
      for (let k = 1; k + 1 < idx.length; k += 1) faces.push([idx[0], idx[k], idx[k + 1]]);
    }
  }
  return { positions, faces };
}

/** Weld coincident vertices and split the triangle soup into connected solids. */
function segmentSolids(positions, faces) {
  const keyOf = (p) => `${p[0] === 0 ? 0 : p[0].toFixed(5)},${p[1] === 0 ? 0 : p[1].toFixed(5)},${p[2] === 0 ? 0 : p[2].toFixed(5)}`;
  const weld = new Map();
  const wid = new Array(positions.length);
  const wpos = [];
  for (let i = 0; i < positions.length; i += 1) {
    const k = keyOf(positions[i]);
    let w = weld.get(k);
    if (w === undefined) { w = wpos.length; weld.set(k, w); wpos.push(positions[i]); }
    wid[i] = w;
  }
  const parent = new Int32Array(wpos.length);
  for (let i = 0; i < parent.length; i += 1) parent[i] = i;
  const find = (a) => { while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a]; } return a; };
  const union = (a, b) => { a = find(a); b = find(b); if (a !== b) parent[b] = a; };
  const tris = [];
  for (const f of faces) {
    const a = wid[f[0]]; const b = wid[f[1]]; const c = wid[f[2]];
    union(a, b); union(b, c);
    tris.push([a, b, c]);
  }
  const groups = new Map();
  for (const t of tris) {
    const root = find(t[0]);
    let g = groups.get(root);
    if (!g) { g = { tris: [] }; groups.set(root, g); }
    g.tris.push(t);
  }
  const clusters = [];
  for (const g of groups.values()) {
    let xmin = Infinity; let xmax = -Infinity; let ymin = Infinity; let ymax = -Infinity; let zmin = Infinity; let zmax = -Infinity;
    let vol = 0;
    for (const t of g.tris) {
      const a = wpos[t[0]]; const b = wpos[t[1]]; const c = wpos[t[2]];
      for (const p of [a, b, c]) {
        if (p[0] < xmin) xmin = p[0]; if (p[0] > xmax) xmax = p[0];
        if (p[1] < ymin) ymin = p[1]; if (p[1] > ymax) ymax = p[1];
        if (p[2] < zmin) zmin = p[2]; if (p[2] > zmax) zmax = p[2];
      }
      vol += (a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0])) / 6;
    }
    clusters.push({
      tris: g.tris,
      bbox: { x0: xmin, x1: xmax, y0: ymin, y1: ymax, z0: zmin, z1: zmax },
      center: [(xmin + xmax) / 2, (ymin + ymax) / 2],
      area: Math.max(0, xmax - xmin) * Math.max(0, ymax - ymin),
      vol: Math.abs(vol)
    });
  }
  return { positions: wpos, clusters };
}

// ---------------------------------------------------------------- geometry

function sub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
function norm(a) { return Math.hypot(a[0], a[1], a[2]); }

function bboxOverlap(a, b, eps) {
  const e = eps || 0;
  return Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) > e
    && Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) > e
    && Math.min(a.z1, b.z1) - Math.max(a.z0, b.z0) > e;
}
function bboxUnion(a, b) {
  return {
    x0: Math.min(a.x0, b.x0), x1: Math.max(a.x1, b.x1),
    y0: Math.min(a.y0, b.y0), y1: Math.max(a.y1, b.y1),
    z0: Math.min(a.z0, b.z0), z1: Math.max(a.z1, b.z1)
  };
}
function bboxIntersect(a, b) {
  return {
    x0: Math.max(a.x0, b.x0), x1: Math.min(a.x1, b.x1),
    y0: Math.max(a.y0, b.y0), y1: Math.min(a.y1, b.y1),
    z0: Math.max(a.z0, b.z0), z1: Math.min(a.z1, b.z1)
  };
}
function bboxContains(outer, inner) {
  return inner.x0 >= outer.x0 - 1e-9 && inner.x1 <= outer.x1 + 1e-9
    && inner.y0 >= outer.y0 - 1e-9 && inner.y1 <= outer.y1 + 1e-9
    && inner.z0 >= outer.z0 - 1e-9 && inner.z1 <= outer.z1 + 1e-9;
}
function bboxVolume(b) { return Math.max(0, b.x1 - b.x0) * Math.max(0, b.y1 - b.y0) * Math.max(0, b.z1 - b.z0); }

function triBBox(t, positions) {
  const a = positions[t[0]]; const b = positions[t[1]]; const c = positions[t[2]];
  return {
    x0: Math.min(a[0], b[0], c[0]), x1: Math.max(a[0], b[0], c[0]),
    y0: Math.min(a[1], b[1], c[1]), y1: Math.max(a[1], b[1], c[1]),
    z0: Math.min(a[2], b[2], c[2]), z1: Math.max(a[2], b[2], c[2])
  };
}

/** Segment (p->q) vs triangle (a,b,c): Moller-Trumbore, strict interior. */
function segTri(p, q, a, b, c) {
  const d = sub(q, p);
  const e1 = sub(b, a); const e2 = sub(c, a);
  const h = cross(d, e2);
  const det = dot(e1, h);
  if (Math.abs(det) < 1e-12) return false;
  const inv = 1 / det;
  const s = sub(p, a);
  const u = dot(s, h) * inv;
  if (u <= 1e-7 || u >= 1 - 1e-7) return false;
  const q2 = cross(s, e1);
  const v = dot(d, q2) * inv;
  if (v <= 1e-7 || u + v >= 1 - 1e-7) return false;
  const t = dot(e2, q2) * inv;
  return t > 1e-7 && t < 1 - 1e-7;
}

/** True when two triangles properly cross (coplanar/near-parallel contact is not a crossing). */
function triTriCrossing(t1, t2, pos) {
  const a1 = pos[t1[0]]; const b1 = pos[t1[1]]; const c1 = pos[t1[2]];
  const a2 = pos[t2[0]]; const b2 = pos[t2[1]]; const c2 = pos[t2[2]];
  const n1 = cross(sub(b1, a1), sub(c1, a1));
  const n2 = cross(sub(b2, a2), sub(c2, a2));
  const l1 = norm(n1); const l2 = norm(n2);
  if (l1 < 1e-14 || l2 < 1e-14) return false;
  if (Math.abs(dot(n1, n2)) / (l1 * l2) > 0.9999) return false; // parallel / coplanar
  return segTri(a2, b2, a1, b1, c1) || segTri(b2, c2, a1, b1, c1) || segTri(c2, a2, a1, b1, c1)
    || segTri(a1, b1, a2, b2, c2) || segTri(b1, c1, a2, b2, c2) || segTri(c1, a1, a2, b2, c2);
}

/** Ray (origin o, direction d) vs triangle; returns t>0 when hit. */
function rayTri(o, d, a, b, c) {
  const e1 = sub(b, a); const e2 = sub(c, a);
  const h = cross(d, e2);
  const det = dot(e1, h);
  if (Math.abs(det) < 1e-12) return false;
  const inv = 1 / det;
  const s = sub(o, a);
  const u = dot(s, h) * inv;
  if (u < 0 || u > 1) return false;
  const q = cross(s, e1);
  const v = dot(d, q) * inv;
  if (v < 0 || u + v > 1) return false;
  return dot(e2, q) * inv > 1e-9;
}

// ---------------------------------------------------------------- BVH

function buildBVH(tris, positions) {
  const boxes = tris.map((t) => triBBox(t, positions));
  const cx = (i) => (boxes[i].x0 + boxes[i].x1) / 2;
  const cy = (i) => (boxes[i].y0 + boxes[i].y1) / 2;
  const cz = (i) => (boxes[i].z0 + boxes[i].z1) / 2;
  const nodes = [];
  const idx = tris.map((_, i) => i);

  function make(start, end) {
    const node = { start, end, left: -1, right: -1, box: null };
    let box = boxes[idx[start]];
    for (let i = start + 1; i < end; i += 1) box = bboxUnion(box, boxes[idx[i]]);
    node.box = { x0: box.x0, x1: box.x1, y0: box.y0, y1: box.y1, z0: box.z0, z1: box.z1 };
    nodes.push(node);
    return nodes.length - 1;
  }
  function split(lo, hi) {
    const id = make(lo, hi);
    const n = hi - lo;
    if (n <= 8) return id;
    const box = nodes[id].box;
    const ex = box.x1 - box.x0; const ey = box.y1 - box.y0; const ez = box.z1 - box.z0;
    const axis = ex >= ey && ex >= ez ? 0 : (ey >= ez ? 1 : 2);
    const part = idx.slice(lo, hi).sort((i, j) => {
      const a = axis === 0 ? cx(i) : axis === 1 ? cy(i) : cz(i);
      const b = axis === 0 ? cx(j) : axis === 1 ? cy(j) : cz(j);
      return a - b;
    });
    for (let i = 0; i < n; i += 1) idx[lo + i] = part[i];
    const mid = lo + (n >> 1);
    nodes[id].left = split(lo, mid);
    nodes[id].right = split(mid, hi);
    return id;
  }
  split(0, idx.length);
  return { nodes, idx };
}

/** Collect crossing triangle pairs between two BVHs, capped. */
function collectCrossings(a, b, trisA, trisB, positions, cap) {
  const out = [];
  const limit = cap || MAX_TRI_PAIRS;
  const stack = [[0, 0]];
  while (stack.length && out.length < limit) {
    const [ia, ib] = stack.pop();
    const na = a.nodes[ia]; const nb = b.nodes[ib];
    if (!bboxOverlap(na.box, nb.box)) continue;
    const leafA = na.left < 0; const leafB = nb.left < 0;
    if (leafA && leafB) {
      for (let i = na.start; i < na.end && out.length < limit; i += 1) {
        const ta = trisA[a.idx[i]];
        for (let j = nb.start; j < nb.end && out.length < limit; j += 1) {
          const tb = trisB[b.idx[j]];
          if (triTriCrossing(ta, tb, positions)) out.push([ta, tb]);
        }
      }
    } else if (leafB || (!leafA && bboxVolume(na.box) >= bboxVolume(nb.box))) {
      stack.push([na.left, ib]); stack.push([na.right, ib]);
    } else {
      stack.push([ia, nb.left]); stack.push([ia, nb.right]);
    }
  }
  return out;
}

/** Parity ray cast against one BVH. */
function pointInsideBVH(bvh, tris, positions, p) {
  const d = [1, 0.000173, 0.0000311];
  let hits = 0;
  const stack = [0];
  while (stack.length) {
    const n = bvh.nodes[stack.pop()];
    // ray-AABB slab test (t >= 0)
    let tmin = 0; let tmax = Infinity;
    let ok = true;
    const o = [p[0], p[1], p[2]];
    const bb = n.box;
    for (let k = 0; k < 3; k += 1) {
      const lo = k === 0 ? bb.x0 : k === 1 ? bb.y0 : bb.z0;
      const hi = k === 0 ? bb.x1 : k === 1 ? bb.y1 : bb.z1;
      if (Math.abs(d[k]) < 1e-15) {
        if (o[k] < lo || o[k] > hi) { ok = false; break; }
      } else {
        let t1 = (lo - o[k]) / d[k]; let t2 = (hi - o[k]) / d[k];
        if (t1 > t2) { const t = t1; t1 = t2; t2 = t; }
        tmin = Math.max(tmin, t1); tmax = Math.min(tmax, t2);
        if (tmin > tmax) { ok = false; break; }
      }
    }
    if (!ok) continue;
    if (n.left < 0) {
      for (let i = n.start; i < n.end; i += 1) {
        const t = tris[bvh.idx[i]];
        if (rayTri(p, d, positions[t[0]], positions[t[1]], positions[t[2]])) hits += 1;
      }
    } else {
      stack.push(n.left); stack.push(n.right);
    }
  }
  return (hits & 1) === 1;
}

// ---------------------------------------------------------------- audit core

function distToRect(px, py, r) {
  const dx = Math.max(r.x0 - px, 0, px - r.x1);
  const dy = Math.max(r.y0 - py, 0, py - r.y1);
  return Math.hypot(dx, dy);
}

function componentPads(comp) {
  const pins = (comp.pins || []).filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
  if (!pins.length) {
    return { x0: comp.x - 1.5, x1: comp.x + 1.5, y0: comp.y - 1.5, y1: comp.y + 1.5 };
  }
  let x0 = Infinity; let x1 = -Infinity; let y0 = Infinity; let y1 = -Infinity;
  for (const p of pins) {
    if (p.x < x0) x0 = p.x; if (p.x > x1) x1 = p.x;
    if (p.y < y0) y0 = p.y; if (p.y > y1) y1 = p.y;
  }
  if (x1 - x0 < 0.5) { x0 -= 0.25; x1 += 0.25; }
  if (y1 - y0 < 0.5) { y0 -= 0.25; y1 += 0.25; }
  return { x0: x0 - PAD_MARGIN, x1: x1 + PAD_MARGIN, y0: y0 - PAD_MARGIN, y1: y1 + PAD_MARGIN };
}

function estimateVolumeBox(compA, compB, box0) {
  const pad = 0.15;
  const box = { x0: box0.x0 - pad, x1: box0.x1 + pad, y0: box0.y0 - pad, y1: box0.y1 + pad, z0: box0.z0 - pad, z1: box0.z1 + pad };
  let cell = Math.cbrt(bboxVolume(box) / 120000);
  cell = Math.min(Math.max(cell, 0.04), 0.25);
  let count = 0;
  const nx = Math.ceil((box.x1 - box.x0) / cell);
  const ny = Math.ceil((box.y1 - box.y0) / cell);
  const nz = Math.ceil((box.z1 - box.z0) / cell);
  for (let ix = 0; ix < nx; ix += 1) {
    const x = box.x0 + (ix + 0.5137) * cell;
    for (let iy = 0; iy < ny; iy += 1) {
      const y = box.y0 + (iy + 0.5071) * cell;
      for (let iz = 0; iz < nz; iz += 1) {
        const z = box.z0 + (iz + 0.5033) * cell;
        const p = [x, y, z];
        if (compA.inside(p) && compB.inside(p)) count += 1;
      }
    }
  }
  return count * cell * cell * cell;
}

function coarseOverlap(compA, compB, box) {
  const maxDim = Math.max(box.x1 - box.x0, box.y1 - box.y0, box.z1 - box.z0);
  const cell = Math.max(maxDim / 8, 0.05);
  const nx = Math.max(1, Math.min(9, Math.ceil((box.x1 - box.x0) / cell)));
  const ny = Math.max(1, Math.min(9, Math.ceil((box.y1 - box.y0) / cell)));
  const nz = Math.max(1, Math.min(9, Math.ceil((box.z1 - box.z0) / cell)));
  for (let ix = 0; ix < nx; ix += 1) {
    const x = box.x0 + (ix + 0.5137) * (box.x1 - box.x0) / nx;
    for (let iy = 0; iy < ny; iy += 1) {
      const y = box.y0 + (iy + 0.5071) * (box.y1 - box.y0) / ny;
      for (let iz = 0; iz < nz; iz += 1) {
        const z = box.z0 + (iz + 0.5033) * (box.z1 - box.z0) / nz;
        if (compA.inside([x, y, z]) && compB.inside([x, y, z])) return true;
      }
    }
  }
  return false;
}

function estimateVolume(compA, compB, pairs, positions) {
  let box = null;
  for (const [ta, tb] of pairs) {
    const b = bboxUnion(triBBox(ta, positions), triBBox(tb, positions));
    box = box ? bboxUnion(box, b) : b;
  }
  if (!box) return 0;
  return estimateVolumeBox(compA, compB, box);
}

/**
 * Pure audit over already-parsed meshes (exported for tests).
 * components: [{d, layer, x, y, model, pins}], x/y/pins in mil.
 */
function auditModel(components, clusters, positions, options) {
  const o = options || {};
  if (!clusters.length) throw new Error('OBJ has no solids');
  const board = clusters.slice().sort((a, b) => b.area - a.area)[0];
  const boardBox = board.bbox;
  const top = boardBox.z1;
  const bottom = boardBox.z0;

  const comps = components.map((c) => ({
    d: c.d,
    layer: c.layer,
    x: c.x * MIL,
    y: c.y * MIL,
    model: c.model || null,
    fp: c.fp || null,
    rect: componentPads({ x: c.x * MIL, y: c.y * MIL, pins: (c.pins || []).map((p) => ({ x: p.x * MIL, y: p.y * MIL })) }),
    clusters: [],
    bbox: null,
    bvh: null,
    tris: []
  }));

  const unassigned = [];
  for (const cl of clusters) {
    if (cl === board) continue;
    let best = null; let bestScore = Infinity;
    const outsideBelow = cl.bbox.z1 <= bottom + 0.05;
    const outsideAbove = cl.bbox.z0 >= top - 0.05;
    for (const c of comps) {
      const base = distToRect(cl.center[0], cl.center[1], c.rect);
      // Origin distance only breaks ties between pad rectangles (capped so a
      // large connector's off-centre body never loses to a neighbour).
      let score = base + Math.min(0.25 * Math.hypot(cl.center[0] - c.x, cl.center[1] - c.y), 0.5);
      if (outsideBelow && c.layer !== 2) score += SIDE_PENALTY;
      if (outsideAbove && c.layer === 2) score += SIDE_PENALTY;
      if (score < bestScore) { bestScore = score; best = c; }
    }
    if (best && bestScore <= MAX_MAP_DIST) best.clusters.push(cl);
    else unassigned.push({ faces: cl.tris.length, bbox: cl.bbox });
  }

  const missing = [];
  const missingDetail = [];
  const report = [];
  for (const c of comps) {
    if (!c.model || !c.model.uuid) missingDetail.push({ d: c.d, reason: 'no-model' });
    else if (!c.clusters.length) missingDetail.push({ d: c.d, reason: 'not-exported' });
    if (!c.clusters.length) {
      missing.push(c.d);
      report.push({ d: c.d, fp: c.fp, solids: 0 });
      continue;
    }
    let box = c.clusters[0].bbox;
    for (const cl of c.clusters) box = bboxUnion(box, cl.bbox);
    c.bbox = box;
    const body = c.clusters.slice().sort((a, b) => b.area - a.area)[0];
    const vol = c.clusters.reduce((s, cl) => s + cl.vol, 0);
    report.push({
      d: c.d, fp: c.fp, solids: c.clusters.length,
      w: +(box.x1 - box.x0).toFixed(2), dep: +(box.y1 - box.y0).toFixed(2), h: +(box.z1 - box.z0).toFixed(2),
      zmin: +box.z0.toFixed(3), zmax: +box.z1.toFixed(3),
      bx: +((box.x0 + box.x1) / 2).toFixed(2), by: +((box.y0 + box.y1) / 2).toFixed(2),
      body_zmin: +body.bbox.z0.toFixed(3), body_zmax: +body.bbox.z1.toFixed(3),
      vol: +vol.toFixed(2)
    });
  }

  // build per-component triangle lists + BVH for matched components
  const matched = comps.filter((c) => c.clusters.length);
  for (const c of matched) {
    for (const cl of c.clusters) for (const t of cl.tris) c.tris.push(t);
    c.bvh = buildBVH(c.tris, positions);
    c.inside = (p) => pointInsideBVH(c.bvh, c.tris, positions, p);
  }

  const intersections = [];
  const touch = [];
  for (let i = 0; i < matched.length; i += 1) {
    for (let j = i + 1; j < matched.length; j += 1) {
      const a = matched[i]; const b = matched[j];
      if (!bboxOverlap(a.bbox, b.bbox, 0)) continue;
      const pairs = collectCrossings(a.bvh, b.bvh, a.tris, b.tris, positions, MAX_TRI_PAIRS);
      let vol = 0;
      let contained = false;
      if (pairs.length) {
        vol = estimateVolume(a, b, pairs, positions);
      } else {
        // Tangential or contained overlaps have no transversal surface crossing:
        // sample the AABB intersection to decide whether volume is shared.
        const box = bboxIntersect(a.bbox, b.bbox);
        if (!coarseOverlap(a, b, box)) continue;
        contained = bboxContains(a.bbox, b.bbox) || bboxContains(b.bbox, a.bbox);
        vol = estimateVolumeBox(a, b, box);
      }
      const hit = { a: a.d, b: b.d, vol: +vol.toFixed(4), n: pairs.length };
      if (contained) hit.contained = true;
      if (vol > MIN_INTERSECT_VOL) intersections.push(hit);
      else touch.push(hit);
    }
  }

  const heightOut = [];
  for (const r of report) {
    if (!r.solids) continue;
    const c = comps.find((x) => x.d === r.d);
    const gap = c.layer === 2 ? bottom - r.body_zmax : r.body_zmin - top;
    if (gap < -0.05 || gap > 0.8) heightOut.push({ d: r.d, side: c.layer === 2 ? 'bottom' : 'top', gap: +gap.toFixed(3) });
  }
  const outOfBoard = [];
  for (const c of matched) {
    const b = c.bbox;
    if (b.x0 < boardBox.x0 - 0.05 || b.x1 > boardBox.x1 + 0.05 || b.y0 < boardBox.y0 - 0.05 || b.y1 > boardBox.y1 + 0.05) {
      outOfBoard.push({ d: c.d, bbox: [+b.x0.toFixed(1), +b.x1.toFixed(1), +b.y0.toFixed(1), +b.y1.toFixed(1)] });
    }
  }

  let ok = !missing.length && !intersections.length;
  if (o.strict && (touch.length || heightOut.length || outOfBoard.length || unassigned.length)) ok = false;
  const summary = {
    ok,
    method: 'obj-mesh',
    board: {
      x0: +boardBox.x0.toFixed(4), x1: +boardBox.x1.toFixed(4),
      y0: +boardBox.y0.toFixed(4), y1: +boardBox.y1.toFixed(4),
      z0: +bottom.toFixed(4), z1: +top.toFixed(4), thickness: +(top - bottom).toFixed(4)
    },
    solids: clusters.length - 1,
    components: comps.length,
    matched: comps.length - missing.length,
    missing,
    missing_detail: missingDetail,
    intersections,
    touch,
    height_out: heightOut,
    out_of_board: outOfBoard,
    unassigned: unassigned.length,
    unassigned_detail: unassigned.slice(0, 20)
  };
  return { summary, report, unassigned };
}

// ---------------------------------------------------------------- client

function findPcb() {
  if (PCB_ARG) {
    let p = PCB_ARG;
    if (!p.toLowerCase().endsWith('.epcb2') && DIR) p = path.join(DIR, 'pcb', p + '.epcb2');
    if (!path.isAbsolute(p)) p = path.resolve(p);
    if (!fs.existsSync(p)) throw new Error(`PCB file not found: ${p}`);
    return p;
  }
  if (!DIR) throw new Error('usage: node scripts/audit3d.js --dir <project> [--pcb <title|file>] [--strict] [--json]');
  const pcbDir = path.join(DIR, 'pcb');
  if (!fs.existsSync(pcbDir)) throw new Error(`no pcb/ directory in ${DIR}`);
  const files = fs.readdirSync(pcbDir).filter((f) => f.toLowerCase().endsWith('.epcb2'));
  if (files.length === 1) return path.join(pcbDir, files[0]);
  if (!files.length) throw new Error(`no .epcb2 file in ${pcbDir}`);
  throw new Error(`multiple PCBs in ${pcbDir}; choose one with --pcb <title>: ${files.join(', ')}`);
}

function collectFromClient(projectDir, pcbTitle, objFile) {
  const info = CLI.requireCli({});
  const session = CLI.openProject(info.bin, projectDir, { timeout: 180000 });
  try {
    return CLI.invoke(info.bin, session, `
      try { await eda.dmt_Project.waitForReady(); } catch (e) {}
      let pcbs = [];
      for (let i = 0; i < 60; i++) { pcbs = await eda.dmt_Pcb.getAllPcbsInfo(); if (pcbs && pcbs.length) break; await new Promise(x => setTimeout(x, 750)); }
      const pcb = (pcbs || []).find(p => p.name === ${JSON.stringify(pcbTitle)}) || (pcbs || [])[0];
      if (!pcb) throw new Error('no PCB in project');
      await eda.dmt_EditorControl.openDocument(pcb.uuid);
      await new Promise(x => setTimeout(x, 1500));
      const comps = await eda.pcb_PrimitiveComponent.getAll();
      const rows = [];
      for (const c of comps) {
        const d = (c.getState_Designator && c.getState_Designator()) || null;
        const m = c.getState_Model3D ? c.getState_Model3D() : null;
        const fp = c.getState_Footprint ? (c.getState_Footprint() || {}) : {};
        const pins = [];
        try {
          const ps = await c.getAllPins();
          for (const p of (ps || [])) {
            const x = p.getState_X(); const y = p.getState_Y();
            if (Number.isFinite(x) && Number.isFinite(y)) pins.push({ x, y });
          }
        } catch (e) {}
        rows.push({ d, layer: c.getState_Layer(), x: c.getState_X(), y: c.getState_Y(), rot: c.getState_Rotation(), fp: fp.name || null,
          model: m && m.uuid ? { uuid: m.uuid, name: m.name || null } : null, pins });
      }
      const f = await eda.pcb_ManufactureData.get3DFile('audit3d', 'obj', ['Component Model'], 'Parts', false);
      if (!f) throw new Error('get3DFile returned nothing (no component 3D models?)');
      const ok = await eda.sys_FileSystem.saveFileToFileSystem(${JSON.stringify(objFile)}, f);
      if (!ok) throw new Error('could not write the OBJ export');
      return { pcb: pcb.name, rows };
    `, 420000);
  } finally {
    try { CLI.closeSession(info.bin, session); } catch (e) {}
  }
}

// ---------------------------------------------------------------- main

async function main() {
  let pcbFile;
  try { pcbFile = findPcb(); } catch (e) { console.error('audit3d: ' + e.message); process.exit(2); }
  const pcbTitle = path.basename(pcbFile, path.extname(pcbFile));
  const projectDir = DIR || path.dirname(path.dirname(pcbFile));
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const objZip = path.join(OUT_DIR, 'board.obj');
  const compsFile = path.join(OUT_DIR, 'components.json');
  const reportFile = path.join(OUT_DIR, 'report.json');

  let collected;
  try {
    collected = collectFromClient(projectDir, pcbTitle, objZip);
  } catch (e) {
    console.error('audit3d: ' + (e && e.message || e));
    process.exit(2);
  }
  fs.writeFileSync(compsFile, JSON.stringify({ pcb: collected.pcb, rows: collected.rows }, null, 1));

  let parsed;
  try {
    const entries = unzipEntries(fs.readFileSync(objZip));
    const objs = entries.filter((f) => f.name.toLowerCase().endsWith('.obj'));
    if (!objs.length) throw new Error('the OBJ export contains no .obj file');
    const positions = []; const faces = [];
    for (const f of objs) {
      const p = parseObj(f.data.toString('utf8'));
      const base = positions.length;
      for (const v of p.positions) positions.push(v);
      for (const t of p.faces) faces.push([t[0] + base, t[1] + base, t[2] + base]);
    }
    parsed = segmentSolids(positions, faces);
  } catch (e) {
    console.error('audit3d: ' + (e && e.message || e));
    process.exit(2);
  }

  let result;
  try {
    result = auditModel(collected.rows, parsed.clusters, parsed.positions, { strict: STRICT });
  } catch (e) {
    console.error('audit3d: ' + (e && e.message || e));
    process.exit(2);
  }
  const summary = result.summary;
  fs.writeFileSync(reportFile, JSON.stringify({ summary, report: result.report, unassigned: result.unassigned }, null, 1));

  if (JSON_OUT) {
    console.log(JSON.stringify(summary));
  } else {
    console.log(`audit3d: ${collected.pcb}: ${summary.matched}/${summary.components} components matched, ${summary.missing.length} missing, ${summary.intersections.length} intersections`);
    for (const x of summary.intersections) console.log(`  INTERSECTION ${x.a} <-> ${x.b}: ~${x.vol} mm3 (${x.n} triangle pair${x.n === 1 ? '' : 's'})`);
    for (const x of summary.touch) console.log(`  TOUCH ${x.a} <-> ${x.b}: ~${x.vol} mm3 below the ${MIN_INTERSECT_VOL} mm3 error threshold`);
    for (const d of summary.missing) console.log(`  NO 3D MODEL ${d}`);
    if (summary.height_out.length) console.log(`  height anomalies: ${JSON.stringify(summary.height_out)}`);
    if (summary.out_of_board.length) console.log(`  out of board: ${JSON.stringify(summary.out_of_board)}`);
    if (summary.unassigned) console.log(`  unmapped solids: ${summary.unassigned}`);
    console.log(`  report: ${reportFile}`);
  }
  process.exit(summary.ok ? 0 : 1);
}

if (require.main === module) {
  main().catch((e) => { console.error('audit3d: ' + (e && e.message || e)); process.exit(2); });
}

module.exports = { unzipEntries, parseObj, segmentSolids, auditModel, buildBVH, pointInsideBVH, MIN_INTERSECT_VOL };
