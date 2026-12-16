#!/usr/bin/env node
'use strict';
/**
 * test/audit3d.js — pure core of scripts/audit3d.js (no client needed).
 *
 *   node test/audit3d.js
 *
 * Builds synthetic OBJ meshes (a board plus two component boxes), runs the
 * mesh segmentation / designator mapping / collision audit, and checks the
 * ZIP reader against archives written in-process. The acceptance cases are
 * the ones from easyeda-eprj3-skill#8: two overlapping bodies must fail the
 * gate with a pair and a volume; a normal pair must pass.
 *
 * Exits 1 when any assertion fails.
 */
const path = require('path');
const zlib = require('zlib');
const { unzipEntries, parseObj, segmentSolids, auditModel } = require(path.join(__dirname, '..', 'scripts', 'audit3d.js'));

let checks = 0;
let failures = 0;
function ok(cond, name, detail) {
  checks += 1;
  if (cond) return;
  failures += 1;
  console.error(`FAIL ${name}${detail !== undefined ? ` — ${String(detail).slice(0, 800)}` : ''}`);
}

// ---------------------------------------------------------------- OBJ builder
function box(x0, x1, y0, y1, z0, z1) {
  return {
    v: [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]],
    f: [[1, 3, 2], [1, 4, 3], [5, 6, 7], [5, 7, 8], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 4, 8], [3, 8, 7], [4, 1, 5], [4, 5, 8]]
  };
}
function objFrom(boxes) {
  const lines = [];
  const faces = [];
  let base = 0;
  for (const b of boxes) {
    for (const p of b.v) lines.push(`v ${p.join(' ')}`);
    for (const t of b.f) faces.push(t.map((i) => i + base));
    base += b.v.length;
  }
  for (const t of faces) lines.push(`f ${t.join(' ')}`);
  return lines.join('\n');
}
const BOARD = box(-20, 120, -20, 120, -1.5, 0);
function comp(d, b, layer) {
  return {
    d, layer: layer || 1, x: (b[0] + b[1]) / 2 / 0.0254, y: (b[2] + b[3]) / 2 / 0.0254,
    model: { uuid: `m-${d}`, name: 'BODY' }, pins: []
  };
}
function audit(b2, components) {
  const p = parseObj(objFrom([BOARD, box(10, 12, 10, 12, 0, 1), box(b2[0], b2[1], b2[2], b2[3], b2[4], b2[5])]));
  const s = segmentSolids(p.positions, p.faces);
  return auditModel(components || [comp('C1', [10, 12, 10, 12, 0, 1]), comp('C2', b2)], s.clusters, s.positions, {});
}

// ---------------------------------------------------------------- cases
{
  // separated bodies: the gate passes with both components matched
  const r = audit([13, 15, 10, 12, 0, 1]);
  ok(r.summary.ok === true, 'separated: ok', JSON.stringify(r.summary));
  ok(r.summary.matched === 2 && r.summary.missing.length === 0, 'separated: both matched', JSON.stringify(r.summary));
  ok(r.summary.intersections.length === 0, 'separated: no intersection');
}
{
  // crossing bodies: volume = 0.5 x 1.5 x 0.5 = 0.375 mm^3
  const r = audit([11.5, 13.5, 10.5, 12.5, 0.5, 1.5]);
  ok(r.summary.ok === false, 'crossing: gate fails', JSON.stringify(r.summary));
  ok(r.summary.intersections.length === 1, 'crossing: one pair', JSON.stringify(r.summary.intersections));
  const hit = r.summary.intersections[0];
  ok(hit && [hit.a, hit.b].sort().join('-') === 'C1-C2', 'crossing: names the pair', JSON.stringify(hit));
  ok(hit && Math.abs(hit.vol - 0.375) / 0.375 < 0.15, 'crossing: volume ~0.375 mm3', JSON.stringify(hit));
  ok(hit && hit.n > 0, 'crossing: triangle pairs counted', JSON.stringify(hit));
}
{
  // aligned boxes (same y and z ranges) share volume but touch only along
  // edges/tangent faces: volume = 0.5 x 2 x 1 = 1.0 mm^3
  const r = audit([11.5, 13.5, 10, 12, 0, 1]);
  ok(r.summary.ok === false, 'aligned: gate fails', JSON.stringify(r.summary));
  ok(r.summary.intersections.length === 1 && Math.abs(r.summary.intersections[0].vol - 1.0) < 0.15,
    'aligned: volume ~1.0 mm3', JSON.stringify(r.summary.intersections));
}
{
  // fully contained body: volume = 1 x 1 x 0.6 = 0.6 mm^3
  const r = audit([10.2, 11.2, 10.2, 11.2, 0.2, 0.8]);
  ok(r.summary.ok === false, 'contained: gate fails', JSON.stringify(r.summary));
  const hit = r.summary.intersections[0];
  ok(hit && hit.contained === true && Math.abs(hit.vol - 0.6) < 0.1, 'contained: volume ~0.6 mm3', JSON.stringify(hit));
}
{
  // bodies that only touch a face: no volumetric overlap -> no error
  const r = audit([12.001, 14.001, 10.5, 12.5, 0.5, 1.5]);
  ok(r.summary.ok === true && r.summary.intersections.length === 0, 'touch: no false positive', JSON.stringify(r.summary));
}
{
  // a component with no mesh is reported, not silently ignored
  const r = audit([13, 15, 10, 12, 0, 1], [comp('C1', [10, 12, 10, 12, 0, 1]), comp('C2', [13, 15, 10, 12, 0, 1]), { d: 'C3', layer: 1, x: 50 / 0.0254, y: 50 / 0.0254, model: { uuid: 'm3' }, pins: [] }]);
  ok(r.summary.ok === false && r.summary.missing.includes('C3'), 'missing: reported', JSON.stringify(r.summary));
  ok(r.summary.missing_detail.some((m) => m.d === 'C3' && m.reason === 'not-exported'), 'missing: not-exported reason', JSON.stringify(r.summary.missing_detail));
}

// ---------------------------------------------------------------- ZIP reader
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function makeZip(files) {
  const locals = [];
  const centrals = [];
  let ofs = 0;
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    const raw = Buffer.from(f.data);
    const deflated = zlib.deflateRawSync(raw);
    const useDeflate = deflated.length < raw.length;
    const data = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(raw);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(method, 8); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(name.length, 26);
    const local = Buffer.concat([lh, name, data]);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(method, 10); ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(ofs, 42);
    centrals.push(Buffer.concat([ch, name]));
    locals.push(local);
    ofs += local.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(ofs, 16);
  return Buffer.concat([...locals, cd, eocd]);
}
{
  const zip = makeZip([
    { name: 'a.obj', data: 'v 1 2 3\nv 4 5 6\nf 1 2 3\nf 1 2 3\n' },
    { name: 'a.mtl', data: 'newmtl mtl1\nKd 1 1 1\n' }
  ]);
  const entries = unzipEntries(zip);
  ok(entries.length === 2, 'zip: two entries', entries.map((e) => e.name).join(','));
  const obj = entries.find((e) => e.name === 'a.obj');
  ok(obj && obj.data.toString('utf8').includes('f 1 2 3'), 'zip: deflated entry round-trips');
  const mtl = entries.find((e) => e.name === 'a.mtl');
  ok(mtl && mtl.data.toString('utf8').includes('newmtl'), 'zip: stored entry round-trips');
}
{
  const p = parseObj('v 0 0 0\nv 1 0 0\nv 0 1 0\nv 0 0 1\nf 1 2 3\nf 1 2 4\nf 1 3 4\nf 2 3 4\n');
  ok(p.positions.length === 4 && p.faces.length === 4, 'obj: parses vertices/faces');
  const s = segmentSolids(p.positions, p.faces);
  ok(s.clusters.length === 1 && s.clusters[0].tris.length === 4, 'obj: tetrahedron is one solid');
}

console.log(`audit3d core: ${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
