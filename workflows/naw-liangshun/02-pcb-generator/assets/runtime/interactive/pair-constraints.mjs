/**
 * pair-constraints.mjs —— 差分配对与等长声明的校验（纯计算，不产生铜箔）。
 *
 * 取向来自 LiangShun pcb-fable 的布线纪律：差分对成对处理、等长要补偿，
 * 但本模块严格避免把「多根单端线等长」当成差分或阻抗合格——
 *   * 配对只接受**显式声明**，不按 P/N 命名推断；
 *   * 成员网络必须各有 ≥2 个焊盘，否则不是一对；
 *   * 只在声明了容差时才判等长/偏斜，未声明即 NOT_VERIFIED；
 *   * 结论里永远写明：长度一致不等于差分、阻抗或回流合格。
 */
export const PAIR_CONSTRAINTS_SCHEMA = 'pcb-pair-constraints/v1';

const need = (ok, message) => { if (!ok) throw Error(message); };
const finite = (v) => Number.isFinite(v);

/** 一条声明走线的长度（各段欧氏长度之和；换层过孔不计长度）。 */
export function routedLength(track) {
  need(track && Array.isArray(track.points) && track.points.length >= 2, 'track.points needs at least two points');
  let total = 0;
  for (let i = 1; i < track.points.length; i += 1) {
    const [x1, y1] = track.points[i - 1];
    const [x2, y2] = track.points[i];
    need(finite(x1) && finite(y1) && finite(x2) && finite(y2), 'track points must be finite');
    total += Math.hypot(x2 - x1, y2 - y1);
  }
  return total;
}

/**
 * request:
 *   { schema, mode:'routed'|'placed-only',
 *     nets: [{ name, padCount }],                       —— 真实网络与焊盘数
 *     tracks: [{ net, layer, points:[[x,y],...] }],     —— 已声明的铜（客户端布线不在其中）
 *     declarations: { pairs:[{a,b,maxSkewMil?}], lengthGroups:[{name,nets:[...],toleranceMil}] } }
 */
export function auditPairConstraints(request) {
  need(request && request.schema === PAIR_CONSTRAINTS_SCHEMA, `request.schema must be ${PAIR_CONSTRAINTS_SCHEMA}`);
  need(['routed', 'placed-only'].includes(request.mode), 'mode must be "routed" or "placed-only"');
  need(Array.isArray(request.nets), 'nets required');
  const netInfo = new Map(request.nets.map((n) => { need(n && typeof n.name === 'string', 'nets[].name required'); need(Number.isInteger(n.padCount) && n.padCount >= 0, `net ${n.name}: padCount must be a non-negative integer`); return [n.name, n]; }));
  const tracks = Array.isArray(request.tracks) ? request.tracks : [];
  const lengthOf = (net) => tracks.filter((t) => t.net === net).reduce((sum, t) => sum + routedLength(t), 0);
  const declarations = request.declarations ?? {};
  const checks = [];
  const scope = '只校验声明的配对与等长：长度一致不等于差分、阻抗、耦合或回流合格；客户端布线不在 design 声明内，本模块看不见。';

  for (const pair of declarations.pairs ?? []) {
    need(pair && typeof pair.a === 'string' && typeof pair.b === 'string', 'pairs[] needs a and b net names');
    need(pair.a !== pair.b, `pair ${pair.a}/${pair.b}: a pair needs two different nets`);
    const label = `PAIR:${pair.a}/${pair.b}`;
    const missing = [pair.a, pair.b].filter((n) => !netInfo.has(n));
    if (missing.length) { checks.push({ rule: label, status: 'FAIL', reason: `未在网络中找不到：${missing.join(', ')}` }); continue; }
    const single = [pair.a, pair.b].filter((n) => netInfo.get(n).padCount < 2);
    if (single.length) { checks.push({ rule: label, status: 'FAIL', reason: `以下网络焊盘数不足 2，不能声明为差分对：${single.join(', ')}` }); continue; }
    if (request.mode === 'placed-only') { checks.push({ rule: label, status: 'NOT_VERIFIED', reason: 'placed-only 没有声明铜，无法核对配对布线' }); continue; }
    const noCopper = [pair.a, pair.b].filter((n) => lengthOf(n) === 0);
    if (noCopper.length) { checks.push({ rule: label, status: 'FAIL', reason: `以下网络没有声明铜（客户端布线不在本检查范围内）：${noCopper.join(', ')}` }); continue; }
    if (pair.maxSkewMil === undefined) { checks.push({ rule: label, status: 'NOT_VERIFIED', reason: '未声明 maxSkewMil，不判偏斜' }); continue; }
    need(finite(pair.maxSkewMil) && pair.maxSkewMil >= 0, `pair ${pair.a}/${pair.b}: maxSkewMil must be a non-negative number`);
    const la = lengthOf(pair.a); const lb = lengthOf(pair.b);
    const skewMil = Math.abs(la - lb);
    checks.push({ rule: label, status: skewMil <= pair.maxSkewMil ? 'PASS' : 'FAIL', lengthMil: { [pair.a]: la, [pair.b]: lb }, skewMil, maxSkewMil: pair.maxSkewMil });
  }

  for (const group of declarations.lengthGroups ?? []) {
    need(group && typeof group.name === 'string' && Array.isArray(group.nets) && group.nets.length >= 2, 'lengthGroups[] needs name and at least two nets');
    need(new Set(group.nets).size === group.nets.length, 'lengthGroups needs unique nets');
    need(finite(group.toleranceMil) && group.toleranceMil >= 0, `length group ${group.name}: explicit toleranceMil required`);
    const label = `LENGTH_GROUP:${group.name}`;
    const unknown = group.nets.filter((n) => !netInfo.has(n));
    if (unknown.length) { checks.push({ rule: label, status: 'FAIL', reason: `未在网络中找不到：${unknown.join(', ')}` }); continue; }
    if (request.mode === 'placed-only') { checks.push({ rule: label, status: 'NOT_VERIFIED', reason: 'placed-only 没有声明铜，无法核对等长' }); continue; }
    const lengths = new Map(group.nets.map((n) => [n, lengthOf(n)]));
    const without = group.nets.filter((n) => lengths.get(n) === 0);
    if (without.length) { checks.push({ rule: label, status: 'NOT_VERIFIED', reason: `以下网络没有声明铜，无法测量：${without.join(', ')}` }); continue; }
    const targetMil = Math.max(...lengths.values());
    const detail = group.nets.map((n) => ({ net: n, lengthMil: lengths.get(n), addMil: targetMil - lengths.get(n), status: targetMil - lengths.get(n) <= group.toleranceMil ? 'PASS' : 'FAIL' }));
    checks.push({ rule: label, status: detail.every((d) => d.status === 'PASS') ? 'PASS' : 'FAIL', targetMil, toleranceMil: group.toleranceMil, nets: detail });
  }

  return {
    ok: checks.every((c) => c.status !== 'FAIL'),
    checks,
    scope,
  };
}
