/**
 * observe.mjs —— 结构化观察：整板摘要、按器件/网络/区域查询（M1 / UR-07）
 *
 * 三条硬要求：
 *   1. 不依赖截图。所有数字来自原生对象读回（EDA 侧 agent-observe.js）。
 *   2. 分页。整板摘要只给计数与关键项；明细按实体查询，避免每步把全板原始记录塞给模型。
 *   3. 版本。返回 revision 与 geometryHash，模型必须带着它提交动作（UR-28）。
 *
 * 观察是只读的：本模块不产生任何写入，也不修改 revision。
 */
import path from 'node:path';
import { invokeFile } from '../workflow/lib/lceda.mjs';
import { connectivityReport, componentBox, pointInRect, netConnectivity } from './geometry.mjs';
import { geometryHash, requireState, readState, writeEvidence, padHeatWeldingHash } from './task.mjs';
import { requireWriterSession } from './session.mjs';
import { COORD_SOURCES } from './protocol.mjs';
import {placementImpact} from './impact.mjs';
import {nativeFootprintBoundaries,resolveSourceFootprintDocuments} from '../scripts/pcb-footprint-boundary.mjs';
import {bindFootprintVias} from '../scripts/pcb-footprint-vias.mjs';

/** EDA 侧脚本位置 */
export const MODULE_DIR = import.meta.dirname;
export const CODE_DIR = path.join(MODULE_DIR, 'code');

/**
 * 从 EDA 读原始板状态（只读）。
 * 返回 { ok, board } —— board 是 agent-observe.js 的 value。
 */
export async function readBoard(taskId, options) {
  const s = await requireWriterSession(taskId);
  if (!s.ok) return { ok: false, code: s.code, message: s.message };
  const count = readState(taskId)?.baseline?.components;
  return readBoardSession(s.sessionId, { ...options,
    ...(Number.isInteger(count) && count >= 0 ? { expectedComponentCount: count } : {}) });
}

export async function readBoardSession(sessionId, { includeDrc = false, includePadHeatWelding = false, includeFootprintSources = false, expectedComponentCount, slice = 'all', timeoutMs = 180_000 } = {}) {
  const r = await invokeFile(sessionId, path.join(CODE_DIR, 'agent-observe.js'), {
    args: { slice, includeDrc,includePadHeatWelding,
      ...(expectedComponentCount !== undefined ? { expectedComponentCount } : {}) }, timeoutMs, label: 'interactive/observe',
  });
  if (!r.ok) {
    /* 观察是只读的：即使 CLI 超时，也不存在「写了一半」的可能，所以不能报 WRITE_UNCERTAIN。
       会话真丢了就报 SESSION_LOST（下一步 resume/reopen），超时报 SESSION_LOST 并标注需重新观察。
       把只读失败说成 WRITE_UNCERTAIN 会让模型以为工程被改过，去做无谓的对账。 */
    return {
      ok: false,
      code: 'SESSION_LOST',
      message: '观察调用失败（只读操作，未写工程）: ' + JSON.stringify(r.error),
      sessionLost: true,
      needsReconcile: true,
    };
  }
  const v = r.value || {};
  if (v.ok !== true) {
    return { ok: false, code: 'SESSION_LOST', message: '观察返回失败: ' + (v.error || '未知'), detail: v.stack };
  }
  if (expectedComponentCount !== undefined && (!Number.isInteger(expectedComponentCount) || expectedComponentCount < 0
    || !Array.isArray(v.components) || v.components.length !== expectedComponentCount)) {
    return { ok: false, code: 'SESSION_LOST', message: '观察器件数与任务绑定不符，须等待工程完整载入后重新观察',
      expectedComponentCount, actualComponentCount: v.components?.length ?? null, sessionLost: true, needsReconcile: true };
  }
  if(v.footprintBoundarySources){
    const raw=resolveSourceFootprintDocuments(v.footprintBoundarySources,{pcbUuid:v.project?.pcbUuid,components:v.components});
    v.footprintBoundaries=raw.ok?{...nativeFootprintBoundaries(raw),reader:raw.reader}:raw;
    try{
      if(!raw.ok)throw Error(raw.reason);
      const bound=bindFootprintVias(raw,v,{requireCompleteInventory:true});v.vias=bound.vias;
      v.footprintVias={ok:true,count:bound.items.length,reader:raw.reader};
    }catch(error){v.footprintVias={ok:false,reason:error.message};
      v.readIntegrity={...v.readIntegrity,complete:false};
      v.vias=(v.vias||[]).map(({viaType,locked,footprintVia,...via})=>via);}
    if(!includeFootprintSources)delete v.footprintBoundarySources;
  }
  else v.vias=(v.vias||[]).map(({viaType,locked,footprintVia,...via})=>via);
  v.padHeatWeldingHash=padHeatWeldingHash(v);
  return { ok: true, board: v };
}

/**
 * 整板摘要：布局件数、锁定件、坐标来源、网络连通、板框、层数、未完成项。
 * 不返回每个焊盘的明细（那是 component/net/region 查询的职责）。
 */
export function summarize(board, { coordSource = () => COORD_SOURCES.GENERATED_SEED, componentLimit = 120, componentOffset = 0 } = {}) {
  const comps = board.components || [];
  const boxes = [];
  for (const c of comps) {
    const cb = componentBox(c);
    boxes.push({ ref: c.ref, componentId: c.componentId, x: c.x, y: c.y, rotationDeg: c.rotationDeg,
      layerId: c.layerId, locked: c.locked === true, padCount: c.padCount ?? (c.pads || []).length,
      box: cb ? cb.box : null, boxSource: cb ? cb.source : null,
      coordSource: coordSource(c.ref) });
  }
  const connectivity = connectivityReport(board);
  const locked = boxes.filter((b) => b.locked);
  const sources = boxes.reduce((acc, b) => { acc[b.coordSource] = (acc[b.coordSource] || 0) + 1; return acc; }, {});
  const noPads = boxes.filter((b) => !b.padCount);

  return {
    project: board.project || null,
    padHeatWeldingHash: padHeatWeldingHash(board),
    copperLayers: board.copperLayers ?? null,
    outline: board.outline ? {
      present: !board.outline.error,
      error: board.outline.error || null,
      bbox: board.outline.bbox || null,
      reader: board.outline.reader || null,
    } : { present: false },
    footprintBoundaries: board.footprintBoundaries ? {
      status:board.footprintBoundaries.ok===true?'READ':'NOT_VERIFIED',
      count:board.footprintBoundaries.items?.length??0,reason:board.footprintBoundaries.reason,
    } : {status:'NOT_READ'},
    counts: {
      components: comps.length,
      locked: locked.length,
      padsWithoutGeometry: noPads.length,
      lines: (board.lines || []).length,
      vias: (board.vias || []).length,
      pours: (board.pours || []).length,
      solidFills: (board.solidFills || []).length,
      netNames: (board.netNames || []).length,
    },
    coordSources: sources,
    connectivity: connectivity.totals,
    ...(connectivity.totals.notVerified?{notVerifiedNets:connectivity.nets.filter(n=>n.status==='NOT_VERIFIED').map(n=>({net:n.net,padCount:n.padCount,unverifiedPads:n.unverifiedPads}))}:{}),
    unconnectedNets: connectivity.nets.filter((n) => n.status === 'UNCONNECTED').map((n) => ({
      net: n.net, padCount: n.padCount, groupCount: n.groupCount,
    })).slice(0, 40),
    singlePinNets: connectivity.nets.filter((n) => n.status === 'SINGLE_PIN').map((n) => n.net).slice(0, 40),
    /* 分页（UR-07）：整板摘要不把全板每个器件明细都塞给模型。
       被截断时明确标注，并指向 components 查询或 --ref。 */
    components: boxes.slice(componentOffset, componentOffset + componentLimit),
    componentsTruncated: componentOffset > 0 || boxes.length > componentOffset + componentLimit,
    componentsTotal: boxes.length,
    componentsOffset: componentOffset,
    componentsNextOffset: boxes.length > componentOffset + componentLimit ? componentOffset + componentLimit : null,
    findings: buildFindings(board, boxes, connectivity),
    readIntegrity: board.readIntegrity || null,
  };
}

/** 明确列出「现在还不能声称完成的事」，不许隐藏 */
function buildFindings(board, boxes, connectivity) {
  const out = [];
  if(board.footprintBoundaries?.ok===false)out.push({kind:'FOOTPRINT_BOUNDARY_UNAVAILABLE',
    message:'封装板框未完整读取；铜箔板边检查不能通过',detail:board.footprintBoundaries.reason});
  if (!board.outline || board.outline.error) {
    out.push({ kind: 'OUTLINE_MISSING', message: '板框读不到；不得据此声称板边检查已通过' });
  }
  const noPads = boxes.filter((b) => !b.padCount);
  if (noPads.length) {
    out.push({ kind: 'PAD_GEOMETRY_MISSING', refs: noPads.map((b) => b.ref), message: '这些器件读不到焊盘几何，碰撞检查对其不成立' });
  }
  const unconnected = connectivity.totals.unconnected;
  if(connectivity.totals.notVerified)out.push({kind:'CONNECTIVITY_NOT_VERIFIED',count:connectivity.totals.notVerified,
    message:'机械轮廓与焊盘铜相交；尚无剩余铜岛证明，不能把整块焊盘作为导体证明连通'});
  if (unconnected) {
    out.push({
      kind: 'UNCONNECTED_NETS', count: unconnected,
      message: '仍有 ' + unconnected + ' 个网络未连通；这是部分工程的正常状态，不是失败，但不能报告为已完成',
    });
  }
  if (board.drcError) out.push({ kind: 'DRC_UNAVAILABLE', message: '原生 DRC 未执行: ' + board.drcError });
  /* 连通性假设要显式暴露：本工作流把过孔当作贯穿全层，读不到层跨度就无法验证是否是通孔。
     盲埋孔会让连通判断偏乐观，所以只要板上有孔就提醒一次。 */
  const viaCount = (board.vias || []).length;
  if (viaCount > 0) {
    out.push({
      kind: 'VIA_SPAN_ASSUMED_THROUGH',
      viaCount,
      message: '连通性分析把 ' + viaCount + ' 个过孔都当作贯穿全部铜层的通孔（未读层跨度）。'
        + '若存在盲孔/埋孔，跨层连通判断会偏乐观；首版不支持盲埋孔，请确认工程只用通孔',
    });
  }
  /* 观察本身不完整时，任何基于它的结论（尤其未连网络数）都不可靠，必须显式说出来 */
  if (board.readIntegrity && board.readIntegrity.complete === false) {
    out.push({
      kind: 'READ_INCOMPLETE',
      detail: board.readIntegrity,
      message: '有铜箔对象读不完整，连通性与未连网络统计不可靠；不要据此报告完成或给出结论性数字',
    });
  }
  return out;
}

/** 器件视图：真实焊盘、外框、已连铜、同网连接目标、附近障碍 */
export function componentView(board, { componentId, ref, limit, obstacleLimit = limit ?? 80 }) {
  const comps = board.components || [];
  const target = comps.find((c) => (componentId && c.componentId === componentId) || (ref && c.ref === ref));
  if (!target) return null;
  const cb = componentBox(target);
  const nets = new Set((target.pads || []).map((p) => String(p.net || '')).filter(Boolean));
  const sameNetSegments = (board.lines || []).filter((l) => nets.has(String(l.net || '')));
  const sameNetVias = (board.vias || []).filter((v) => nets.has(String(v.net || '')));
  /* 障碍：其它器件的外框 + 板框 */
  const obstacles = [];
  for (const c of comps) {
    if (c.componentId === target.componentId) continue;
    const ob = componentBox(c);
    if (ob) obstacles.push({ ref: c.ref, componentId: c.componentId, box: ob.box, boxSource: ob.source });
  }
  /* 分页：其余器件可能很多，按「到目标的距离」排序后截断，最近的对判断碰撞最有用 */
  if (cb && obstacles.length > obstacleLimit) {
    const cx = (cb.box.x0 + cb.box.x1) / 2, cy = (cb.box.y0 + cb.box.y1) / 2;
    for (const o of obstacles) {
      const ox = (o.box.x0 + o.box.x1) / 2, oy = (o.box.y0 + o.box.y1) / 2;
      o._d = Math.hypot(ox - cx, oy - cy);
    }
    obstacles.sort((a, b) => a._d - b._d);
  }
  const obstaclesOut = obstacles.slice(0, obstacleLimit).map((o) => {
    const { _d, ...rest } = o;
    return _d === undefined ? rest : { ...rest, distanceMil: Math.round(_d * 100) / 100 };
  });
  return {
    componentId: target.componentId,
    ref: target.ref,
    x: target.x, y: target.y,
    rotationDeg: target.rotationDeg, layerId: target.layerId, locked: target.locked === true,
    box: cb ? cb.box : null, boxSource: cb ? cb.source : null,
    pads: (target.pads || []).map((p) => ({
      padNumber: p.padNumber, net: p.net, x: p.x, y: p.y, layerId: p.layerId, through: !!p.through,
      hw: p.hw, hh: p.hh, w: p.w, h: p.h,
    })),
    netMembership: [...nets],
    reworkImpact:placementImpact(board,target),
    existingCopper: {
      segments: sameNetSegments.slice(0, 60),
      segmentCount: sameNetSegments.length,
      vias: sameNetVias.slice(0, 40),
      viaCount: sameNetVias.length,
    },
    nearbyObstacles: obstaclesOut,
    obstaclesTotal: obstacles.length,
    obstaclesTruncated: obstacles.length > obstacleLimit,
    outline: board.outline?.bbox || null,
  };
}

/** Page only the public view; the full board still feeds checks and evidence. */
export function componentsView(board, { limit, offset = 0 } = {}) {
  const all = board.components || [];
  const end = limit === undefined ? all.length : offset + limit;
  return {
    components: all.slice(offset, end).map((c) => ({
      componentId: c.componentId, ref: c.ref, x: c.x, y: c.y, rotationDeg: c.rotationDeg,
      layerId: c.layerId, locked: c.locked === true, padCount: c.padCount ?? (c.pads || []).length,
    })),
    componentsTotal: all.length, componentsOffset: offset,
    componentsTruncated: offset > 0 || all.length > end,
    componentsNextOffset: all.length > end ? end : null,
  };
}

/** 网络视图：全部端点、连通分组、已有铜箔、目标线宽依据 */
export function netView(board, netName, { limit = 200 } = {}) {
  const eps = [];
  for (const c of board.components || []) {
    for (const p of c.pads || []) {
      if (String(p.net || '') !== netName) continue;
      eps.push({ ref: c.ref, componentId: c.componentId, padNumber: p.padNumber, x: p.x, y: p.y,
        layerId: p.layerId, through: !!p.through, hw: p.hw, hh: p.hh });
    }
  }
  if (!eps.length) return null;
  const segs = (board.lines || []).filter((l) => String(l.net || '') === netName);
  const vias = (board.vias || []).filter((v) => String(v.net || '') === netName);
  const conn = netConnectivity(board, netName);
  return {
    net: netName,
    endpoints: eps.slice(0, limit),
    endpointCount: eps.length,
    truncated: eps.length > limit,
    segments: segs.slice(0, limit),
    segmentCount: segs.length,
    vias: vias.slice(0, limit),
    viaCount: vias.length,
    connectivity: {
      connected: conn.connected, groupCount: conn.groupCount,...(conn.requiresCopperIslandProof?{requiresCopperIslandProof:true,splitPads:conn.splitPads}:{}),
      groups: conn.groups.slice(0, 12),
    },
    widthsUsed: [...new Set(segs.map((s) => s.widthMil).filter(Number.isFinite))].sort((a, b) => a - b),
  };
}

/* 连通实现统一来自 geometry.mjs，避免观察与检查出现两套判据 */

/** 区域视图：给定矩形内的器件、导线、过孔、空余空间与冲突 */
export function regionView(board, region, { limit = 200 } = {}) {
  const inRegion = (box) => box && !(box.x1 < region.x0 || box.x0 > region.x1 || box.y1 < region.y0 || box.y0 > region.y1);
  const comps = [];
  for (const c of board.components || []) {
    const cb = componentBox(c);
    if (!inRegion(cb ? cb.box : null)) continue;
    comps.push({ ref: c.ref, componentId: c.componentId, x: c.x, y: c.y, box: cb ? cb.box : null, boxSource: cb ? cb.source : null,
      rotationDeg: c.rotationDeg, layerId: c.layerId, locked: c.locked === true });
  }
  const segs = (board.lines || []).filter((l) => {
    const b = { x0: Math.min(l.x1, l.x2), x1: Math.max(l.x1, l.x2), y0: Math.min(l.y1, l.y2), y1: Math.max(l.y1, l.y2) };
    return inRegion(b);
  });
  const vias = (board.vias || []).filter((v) => pointInRect(v.x, v.y, region));
  return {
    region,
    components: comps.slice(0, limit),
    componentCount: comps.length,
    segments: segs.slice(0, limit),
    segmentCount: segs.length,
    vias: vias.slice(0, limit),
    viaCount: vias.length,
    outlineBBox: board.outline?.bbox || null,
    freeAreaMil2: regionArea(region) - comps.reduce((s, c) => s + (c.box ? rectArea(c.box) : 0), 0),
  };
}

function regionArea(r) { return Math.max(0, r.x1 - r.x0) * Math.max(0, r.y1 - r.y0); }
function rectArea(b) { return Math.max(0, b.x1 - b.x0) * Math.max(0, b.y1 - b.y0); }

/**
 * 执行一次完整观察：读板 → 按 query 生成视图 → 绑定 revision 与几何哈希。
 * 这是 CLI `observe` 的唯一实现路径，避免多处各自读板导致版本漂移。
 */
export async function observe(taskId, request, { coordSourceOf } = {}) {
  const state = requireState(taskId);
  const read = await readBoard(taskId, { includeDrc: request.query === 'board' && request.includeDrc === true,
    includePadHeatWelding:request.includePadHeatWelding===true });
  if (!read.ok) return read;
  const board = read.board;
  const hash = geometryHash(board);

  /* 记录观察证据：模型看到的事实必须可回溯 */
  writeEvidence(taskId, 'observe-' + String(state.revision).padStart(4, '0') + '.json', {
    at: new Date().toISOString(), revision: state.revision, request, geometryHash: hash,
    counts: { components: (board.components || []).length, lines: (board.lines || []).length, vias: (board.vias || []).length },
  });

  const meta = { revision: state.revision, geometryHash: hash, status: state.status, unit: 'mil', attemptId: state.attemptId,
    workflow:{stage:state.workflow?.stage||'LEGACY_UNSTAGED',reviewRequired:state.workflow?.reviewRequired===true,reviewId:state.workflow?.currentReview?.reviewId||null} };
  let payload;
  switch (request.query) {
    case 'component': {
      const v = componentView(board, request);
      if (!v) return { ok: false, code: 'TARGET_NOT_FOUND', message: '找不到器件: ' + (request.ref || request.componentId) };
      payload = v;
      break;
    }
    case 'components':
      payload = componentsView(board, request);
      break;
    case 'net': {
      const v = netView(board, request.net, { limit: request.limit || 200 });
      if (!v) return { ok: false, code: 'TARGET_NOT_FOUND', message: '网络上没有焊盘: ' + request.net };
      payload = v;
      break;
    }
    case 'region':
      payload = regionView(board, request.region, { limit: request.limit || 200 });
      break;
    case 'board':
    default:
      payload = summarize(board, { coordSource: coordSourceOf, componentLimit: request.limit, componentOffset: request.offset });
      break;
  }
  return { ok: true, ...meta, query: request.query, ...payload, _board: board };
}

/** 观察结果转成可持久化/可打印的 JSON（去掉内部 _board） */
export function withoutBoard(result) {
  const { _board, ...rest } = result || {};
  return rest;
}
