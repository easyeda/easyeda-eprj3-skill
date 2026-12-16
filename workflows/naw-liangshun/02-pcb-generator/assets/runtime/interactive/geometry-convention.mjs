/**
 * geometry-convention.mjs —— 几何约定校验（纯计算，不读 EDA、不写工程）。
 *
 * 背景：LiangShun 的 fable-pcb-layout-v2 把「坐标约定先验证，再定坐标」当成硬规则
 * （references/geometry-conventions.md），并且明确指出**对称器件验证不出底层镜像**——
 * 只有非对称封装才能暴露镜像轴、旋转方向和封装原点的假设错误。
 *
 * 本模块只做一件事：按**显式声明**的约定推算焊盘世界坐标，与实际读回坐标比较，
 * 给出最大偏差与失败焊盘。它不推断未声明的约定，不产生任何工程修改。
 *
 * 约定字段（全部必须显式给出，缺一即拒绝）：
 *   units        'mil'            —— 仅接受 mil；单位不符由调用方先转换
 *   yAxis        'up' | 'down'    —— 读回坐标系 Y 轴方向；'down' 表示读回 y 与 Y-up 推算符号相反
 *   rotation     'ccw' | 'cw'     —— 旋转方向
 *   bottomMirror 'y' | 'none'     —— 底层是否先做 y 镜像再旋转
 *
 * 坐标变换顺序（与 A 的 placement-geometry.forward 一致）：
 *   本地 = 封装文档坐标 − 封装原点；底层先镜像 y，再旋转，最后平移。
 */

export const GEOMETRY_CONVENTION_SCHEMA = 'pcb-geometry-convention/v1';

const finite = (v) => Number.isFinite(v);
const need = (ok, message) => { if (!ok) throw Error(message); };

/** 校验并规范化一份约定声明；任何缺项都失败关闭。 */
export function normalizeConvention(convention) {
  need(convention && typeof convention === 'object', 'Explicit geometry convention required');
  need(convention.units === 'mil', 'convention.units must be "mil"');
  need(['up', 'down'].includes(convention.yAxis), 'convention.yAxis must be "up" or "down"');
  need(['ccw', 'cw'].includes(convention.rotation), 'convention.rotation must be "ccw" or "cw"');
  need(['y', 'none'].includes(convention.bottomMirror), 'convention.bottomMirror must be "y" or "none"');
  const origin = convention.originOffset ?? [0, 0];
  need(Array.isArray(origin) && origin.length === 2 && origin.every(finite), 'convention.originOffset must be [x, y]');
  return { units: 'mil', yAxis: convention.yAxis, rotation: convention.rotation, bottomMirror: convention.bottomMirror, originOffset: origin.slice() };
}

function rotate(x, y, deg, direction) {
  const d = ((deg % 360) + 360) % 360;
  const rad = ((direction === 'cw' ? -1 : 1) * d * Math.PI) / 180;
  const c = Math.cos(rad); const s = Math.sin(rad);
  return { x: x * c - y * s, y: x * s + y * c };
}

/** 本地 → 世界。pose = {x, y, rotation, layer}，layer 2 视为底层。 */
export function toWorld([lx, ly], pose, convention) {
  const c = normalizeConvention(convention);
  need(pose && finite(pose.x) && finite(pose.y), 'pose.x / pose.y required');
  const rotation = pose.rotation ?? 0;
  need(finite(rotation), 'pose.rotation must be a finite number');
  const layer = pose.layer === 2 ? 2 : 1;
  const mirrored = layer === 2 && c.bottomMirror === 'y' ? -1 : 1;
  const r = rotate(lx - c.originOffset[0], mirrored * (ly - c.originOffset[1]), rotation, c.rotation);
  const y = pose.y + r.y;
  return { x: pose.x + r.x, y: c.yAxis === 'down' ? -y : y };
}

/** 世界 → 本地（toWorld 的逆），用于把读回坐标换回封装本地坐标。 */
export function toLocal({ x, y }, pose, convention) {
  const c = normalizeConvention(convention);
  const wy = c.yAxis === 'down' ? -y : y;
  const dx = x - pose.x; const dy = wy - pose.y;
  const r = rotate(dx, dy, -(pose.rotation ?? 0), c.rotation);
  const layer = pose.layer === 2 ? 2 : 1;
  const mirrored = layer === 2 && c.bottomMirror === 'y' ? -1 : 1;
  return { x: r.x + c.originOffset[0], y: mirrored * r.y + c.originOffset[1] };
}

/** 按声明约定推算一个封装在给定姿态下的全部焊盘世界坐标。 */
export function predictPadPositions(footprint, pose, convention) {
  need(footprint && Array.isArray(footprint.pads) && footprint.pads.length, 'footprint.pads required');
  const origin = Array.isArray(footprint.origin) ? footprint.origin : null;
  if (origin) need(origin.length === 2 && origin.every(finite), 'footprint.origin must be [x, y]');
  const base = normalizeConvention(convention);
  const effective = origin ? { ...base, originOffset: origin } : base;
  return footprint.pads.map((pad) => {
    need(pad && finite(pad.x) && finite(pad.y), 'pad.x / pad.y required');
    const world = toWorld([pad.x, pad.y], pose, effective);
    return { num: String(pad.num), x: world.x, y: world.y };
  });
}

/** 焊盘集合是否关于 y 镜像不对称；对称样本无法验证底层镜像。 */
export function isMirrorAsymmetric(footprint) {
  const key = (x, y) => `${Math.round(x * 1000)}:${Math.round(y * 1000)}`;
  const set = new Set((footprint?.pads || []).map((p) => key(p.x, p.y)));
  return (footprint?.pads || []).some((p) => !set.has(key(p.x, -p.y)));
}

/**
 * 校验一组样本。
 * samples: [{ ref, footprint, pose, readback: [{num, x, y}] }]
 * options: { toleranceMil } —— 必须显式给出，不使用默认门限。
 */
export function auditGeometryConvention(samples, convention, options = {}) {
  need(Array.isArray(samples) && samples.length, 'At least one convention sample is required');
  const toleranceMil = options?.toleranceMil;
  need(finite(toleranceMil) && toleranceMil >= 0, 'Explicit toleranceMil required');
  const checks = [];
  for (const sample of samples) {
    const ref = sample?.ref ?? '(unnamed)';
    need(sample && sample.footprint && sample.pose, `sample ${ref} needs footprint and pose`);
    const predicted = predictPadPositions(sample.footprint, sample.pose, convention);
    const actual = new Map((sample.readback || []).map((p) => [String(p.num), p]));
    let worst = null;
    for (const p of predicted) {
      const a = actual.get(p.num);
      if (!a) { worst = { num: p.num, missing: true, deviationMil: null }; break; }
      const deviationMil = Math.hypot(a.x - p.x, a.y - p.y);
      if (!worst || deviationMil > worst.deviationMil) worst = { num: p.num, deviationMil, predicted: p, actual: { x: a.x, y: a.y } };
    }
    const status = worst?.missing ? 'FAIL' : (worst.deviationMil <= toleranceMil ? 'PASS' : 'FAIL');
    checks.push({ rule: `CONVENTION:${ref}`, status, worstPad: worst?.num ?? null, maxDeviationMil: worst?.deviationMil ?? null, toleranceMil });
    checks.push({
      rule: `CONVENTION_MIRROR:${ref}`,
      status: isMirrorAsymmetric(sample.footprint) ? 'PASS' : 'NOT_VERIFIED',
      reason: isMirrorAsymmetric(sample.footprint) ? undefined : '样本焊盘关于 y 镜像对称，无法验证底层镜像；必须补充非对称封装样本',
    });
  }
  return {
    ok: checks.every((c) => c.status !== 'FAIL'),
    checks,
    scope: '只核对已声明的坐标约定与读回焊盘坐标；不证明封装完整性、机械装配或电气结论。',
  };
}
