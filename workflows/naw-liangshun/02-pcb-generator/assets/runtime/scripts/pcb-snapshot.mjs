import fs from 'node:fs';
import crypto from 'node:crypto';

/** 续跑铜箔必须对应同一份焊盘/网络/板框，不能把旧设计的几何写入新设计。 */
export function readCopperSnapshot(file, pads, bounds, slots = []) {
  const bytes = fs.readFileSync(file), snapshot = JSON.parse(bytes);
  const padSignature = (ps) => ps.map(p => JSON.stringify([
    p.k, p.net, p.x, p.y, p.ang, p.hw, p.hh, p.shape, p.hole ?? null,
    p.through, p.layer, p.multi,
  ])).sort();
  const boundSignature = (b) => JSON.stringify([b.minX, b.minY, b.maxX, b.maxY]);
  if (boundSignature(snapshot.bounds) !== boundSignature(bounds)
    || JSON.stringify(padSignature(snapshot.pads)) !== JSON.stringify(padSignature(pads))) {
    throw new Error('铜箔快照与当前焊盘、网络或板框不一致');
  }
  const slotSignature = (ss) => ss.map(s => JSON.stringify([s.k, s.x, s.y, s.radius])).sort();
  if (JSON.stringify(slotSignature(snapshot.slots || [])) !== JSON.stringify(slotSignature(slots))) {
    throw new Error('铜箔快照与当前开槽禁区不一致');
  }
  if (snapshot.arcs?.length || snapshot.route?.imported?.length
    || snapshot.vias.some(v => v.imp === true)) throw new Error('不接受含原板导入铜箔或未建模圆弧的快照');
  const nets = new Set(pads.map(p => p.net));
  for (const l of snapshot.lines) {
    if (![1, 2, 15, 16].includes(l.layer) || !nets.has(l.net)
      || ![l.x1, l.y1, l.x2, l.y2, l.w].every(Number.isFinite) || l.w <= 0) {
      throw new Error('铜箔快照含无效走线');
    }
  }
  for (const v of snapshot.vias) if (!nets.has(v.net) || ![v.x, v.y].every(Number.isFinite)) {
    throw new Error('铜箔快照含无效过孔');
  }
  return { snapshot, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
}
