/**
 * service-axis.mjs —— 服务组轴线诊断（纯计算，只读板面数据）。
 *
 * 与 layout-arrangement.mjs 的区别：那边是**审计**（必须先声明行、基线、容差），
 * 这边是**诊断**——给定一组服务成员，报告它们相对共同轴线的偏移、哪个成员偏离、
 * 以及换一条轴线是否会更好。它不做任何移动，也不替代逐件准入。
 *
 * 取向来自 LiangShun 的布局方法论（接口/按键/指示按真实操作方向成行、成列），
 * 但偏移量一律从本工程读回的实际包络中心计算，不使用任何参考板坐标。
 */
import { apiPlacementNode, geometryBox } from '../workflow/lib/placement-geometry.mjs';

const need = (ok, message) => { if (!ok) throw Error(message); };

/**
 * board: { components: [...] }（与 guard/candidates 同一份板面数据）
 * request: { refs: [...], axis?: 'x'|'y', toleranceMil }
 *   axis 省略时同时给出两条轴线的离散度，并取更集中的一条作为诊断结果。
 */
export function diagnoseServiceAxis(board, request) {
  need(board && Array.isArray(board.components), 'board.components required');
  need(request && Array.isArray(request.refs) && request.refs.length >= 2, 'At least two refs required');
  need(new Set(request.refs).size === request.refs.length, 'Unique refs required');
  const toleranceMil = request.toleranceMil;
  need(Number.isFinite(toleranceMil) && toleranceMil >= 0, 'Explicit toleranceMil required');
  if (request.axis !== undefined) need(['x', 'y'].includes(request.axis), 'axis must be "x" or "y"');

  const nodes = new Map(board.components.map((c) => [c.ref, apiPlacementNode(c)]));
  const members = request.refs.map((ref) => {
    const node = nodes.get(ref);
    need(node, `Unknown ref: ${ref}`);
    const box = geometryBox(node.geometry, node);
    need(box, `ref ${ref} 没有可信外廓（焊盘或包络缺失），无法诊断轴线`);
    return { ref, box };
  });

  // 轴线 = 成员沿该轴排开；离散度看的是**垂直于轴**的那个坐标。
  const candidates = ['x', 'y'].map((axis) => {
    const cross = axis === 'x' ? 'y' : 'x';
    const values = members.map((m) => (m.box[`${cross}0`] + m.box[`${cross}1`]) / 2);
    return { axis, values, spreadMil: Math.max(...values) - Math.min(...values) };
  });
  const chosen = request.axis ? candidates.find((c) => c.axis === request.axis) : candidates.slice().sort((a, b) => a.spreadMil - b.spreadMil)[0];
  const baselineMil = chosen.values.reduce((a, b) => a + b, 0) / chosen.values.length;
  const detail = members.map((m, i) => ({
    ref: m.ref,
    centerMil: chosen.values[i],
    offsetMil: chosen.values[i] - baselineMil,
    status: Math.abs(chosen.values[i] - baselineMil) <= toleranceMil ? 'PASS' : 'FAIL',
  }));
  return {
    ok: detail.every((d) => d.status === 'PASS'),
    axis: chosen.axis,
    baselineMil,
    toleranceMil,
    members: detail,
    candidates: candidates.map((c) => ({ axis: c.axis, spreadMil: c.spreadMil })),
    scope: '只报告成员相对共同轴线的偏移；不证明可插拔、可操作、可布通或电气合理性，也不建议具体坐标。',
  };
}
