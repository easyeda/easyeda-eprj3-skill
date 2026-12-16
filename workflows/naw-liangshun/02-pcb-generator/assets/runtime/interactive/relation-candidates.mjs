/**
 * relation-candidates.mjs —— 关系驱动的局部布局候选（纯计算，不写板、不改工程）。
 *
 * 取向来自 LiangShun fable-pcb-layout-v2 的分工原则「你写关系，引擎算几何」：
 * AI 只声明「谁贴近谁的哪只脚、最远多少、允许哪些角度」，引擎枚举姿态并返回候选。
 * 与 A 现有 suggest 机制一致的是：**候选必须通过与 AI 自定义动作完全相同的
 * checkPlacement**，本模块不另写一套宽松判断；候选也不等于已执行。
 *
 * 与 B 的差别（按本工作流规则收敛）：
 *   - 不执行外部 layout_decisions.js，只接受白名单数据结构；
 *   - 不自动换层、不放宽间距、不直写整板；越界或无解只报告原因；
 *   - 搜索有界（样本数上限），超出即拒绝而不是无限扩圈。
 */
import { checkPlacement } from './guard.mjs';
import { toLocal, toWorld, normalizeConvention } from './geometry-convention.mjs';

export const RELATION_CANDIDATES_SCHEMA = 'pcb-relation-candidates/v1';
/** 与 A 的 placement-geometry.forward 一致的默认约定；调用方可用 options.convention 覆盖。 */
export const DEFAULT_CONVENTION = Object.freeze({ units: 'mil', yAxis: 'up', rotation: 'ccw', bottomMirror: 'y', originOffset: [0, 0] });
const MAX_SAMPLES = 4000;

const need = (ok, message) => { if (!ok) throw Error(message); };
const finite = (v) => Number.isFinite(v);

function resolveAnchor(board, anchor) {
  need(typeof anchor === 'string' && anchor.includes('.'), 'relation.anchor must be "REF.PAD"');
  const [ref, padNumber] = anchor.split('.');
  const component = (board.components || []).find((c) => c.ref === ref);
  need(component, `Unknown anchor ref: ${ref}`);
  const pad = (component.pads || []).find((p) => String(p.padNumber) === String(padNumber));
  need(pad, `Unknown anchor pad: ${anchor}`);
  return { ref, padNumber: String(padNumber), x: pad.x, y: pad.y, layer: component.layerId ?? 1, net: pad.net ?? null };
}

const poseOf = (c) => ({ x: c.x, y: c.y, rotation: c.rotationDeg ?? 0, layer: c.layerId ?? 1 });

/** 目标器件在新姿态下各焊盘中心的世界坐标（与 placement-geometry.moveApiPads 同一变换）。 */
function movedPadCenters(component, pose, convention) {
  const before = poseOf(component);
  return (component.pads || []).map((pad) => toWorld(Object.values(toLocal({ x: pad.x, y: pad.y }, before, convention)).slice(0, 2), pose, convention));
}

/**
 * request:
 *   { schema, target:{ref}, gridMil, count,
 *     relation:{ kind:'near'|'under', anchor:'REF.PAD', maxDistanceMil, angles:[...],
 *                targetPad?:'1', layer?:1|2 } }
 * options: { convention?, coordSourceOf? }
 */
export function relationCandidates(board, request, rules, options = {}) {
  need(board && Array.isArray(board.components), 'board.components required');
  need(request && request.schema === RELATION_CANDIDATES_SCHEMA, `request.schema must be ${RELATION_CANDIDATES_SCHEMA}`);
  const relation = request.relation;
  need(relation && ['near', 'under'].includes(relation.kind), 'relation.kind must be "near" or "under"');
  need(finite(relation.maxDistanceMil) && relation.maxDistanceMil > 0, 'Explicit positive relation.maxDistanceMil required');
  need(Array.isArray(relation.angles) && relation.angles.length && relation.angles.every(finite), 'Explicit relation.angles required');
  need(finite(request.gridMil) && request.gridMil > 0, 'Explicit positive gridMil required');
  need(Number.isInteger(request.count) && request.count > 0, 'Explicit positive integer count required');
  const convention = normalizeConvention(options.convention ?? DEFAULT_CONVENTION);

  const target = board.components.find((c) => c.ref === request.target?.ref);
  need(target, `Unknown target ref: ${request.target?.ref}`);
  const anchor = resolveAnchor(board, relation.anchor);

  const samples = [];
  if (relation.kind === 'near') {
    const steps = Math.floor(relation.maxDistanceMil / request.gridMil);
    for (let ix = -steps; ix <= steps; ix += 1) {
      for (let iy = -steps; iy <= steps; iy += 1) {
        if (Math.hypot(ix * request.gridMil, iy * request.gridMil) > relation.maxDistanceMil + 1e-9) continue;
        for (const rotationDeg of relation.angles) {
          need(samples.length < MAX_SAMPLES, 'search budget exceeded');
          samples.push({ x: anchor.x + ix * request.gridMil, y: anchor.y + iy * request.gridMil, rotationDeg, layerId: relation.layer });
        }
      }
    }
  } else {
    need(relation.layer === 1 || relation.layer === 2, 'relation.kind "under" requires an explicit target layer (1 or 2)');
    need(relation.targetPad !== undefined, 'relation.kind "under" requires relation.targetPad');
    const pad = (target.pads || []).find((p) => String(p.padNumber) === String(relation.targetPad));
    need(pad, `Unknown target pad: ${relation.targetPad}`);
    const local = toLocal({ x: pad.x, y: pad.y }, poseOf(target), convention);
    for (const rotationDeg of relation.angles) {
      const offset = toWorld([local.x, local.y], { x: 0, y: 0, rotation: rotationDeg, layer: relation.layer }, convention);
      samples.push({ x: anchor.x - offset.x, y: anchor.y - offset.y, rotationDeg, layerId: relation.layer });
    }
  }
  need(samples.length <= MAX_SAMPLES,
    `search budget exceeded: ${samples.length} samples (limit ${MAX_SAMPLES}) — enlarge gridMil or shrink maxDistanceMil`);

  const accepted = [];
  const rejected = [];
  for (const sample of samples) {
    const param = { x: sample.x, y: sample.y, rotationDeg: sample.rotationDeg };
    if (sample.layerId !== undefined) param.layerId = sample.layerId;
    const chk = checkPlacement(board, target, param, rules, { coordSourceOf: options.coordSourceOf });
    if (!chk.ok) {
      rejected.push({ ...sample, failedRules: [...new Set(chk.checks.filter((c) => c.status === 'FAIL').map((c) => c.rule))] });
      continue;
    }
    const centers = movedPadCenters(target, { x: param.x, y: param.y, rotation: param.rotationDeg, layer: param.layerId ?? target.layerId ?? 1 }, convention);
    const anchorDistanceMil = centers.length
      ? Math.min(...centers.map((p) => Math.abs(p.x - anchor.x) + Math.abs(p.y - anchor.y)))
      : null;
    accepted.push({
      pose: param,
      soft: { anchorDistanceMil, moveMil: Math.hypot(param.x - target.x, param.y - target.y) },
      checks: chk.checks,
    });
  }
  accepted.sort((a, b) => (a.soft.anchorDistanceMil ?? Infinity) - (b.soft.anchorDistanceMil ?? Infinity)
    || a.soft.moveMil - b.soft.moveMil);

  const scope = '候选只是建议：必须经同一 checkPlacement 准入后由 AI 选择并执行；不证明可布通，不修改工程，也不替代逐件写后读回。';
  if (!accepted.length) {
    const nearest = rejected.slice().sort((a, b) => Math.hypot(a.x - anchor.x, a.y - anchor.y) - Math.hypot(b.x - anchor.x, b.y - anchor.y))[0];
    return {
      ok: false,
      candidates: [],
      failures: {
        reason: 'NO_LEGAL_CANDIDATE',
        rejectedCount: rejected.length,
        nearestRejected: nearest ? { x: nearest.x, y: nearest.y, rotationDeg: nearest.rotationDeg, failedRules: nearest.failedRules } : null,
      },
      anchor,
      scope,
    };
  }
  return {
    ok: true,
    candidates: accepted.slice(0, request.count).map((c, i) => ({
      id:'relation-'+(i+1),ref:target.ref,componentId:target.componentId,
      x:c.pose.x,y:c.pose.y,rotationDeg:c.pose.rotationDeg,layerId:c.pose.layerId ?? target.layerId ?? 1,
      rank: i + 1,
      pose: c.pose,
      hard: { ok: true },
      soft: c.soft,
      score: c.soft.anchorDistanceMil,
      reasons: [
        `到锚点 ${relation.anchor} 的焊盘曼哈顿距离 ${c.soft.anchorDistanceMil === null ? '未知' : c.soft.anchorDistanceMil.toFixed(2)} mil`,
        `相对当前位置移动 ${c.soft.moveMil.toFixed(2)} mil`,
      ],
      checks: c.checks,
    })),
    rejectedCount: rejected.length,
    anchor,
    scope,
  };
}
