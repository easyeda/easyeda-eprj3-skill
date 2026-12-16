/**
 * candidates.mjs —— 算法候选：器件位置与局部连接路径（M2/M4 · UR-08/UR-17/UR-19）
 *
 * 关键约束：候选不是「已执行」，也不保证整板布通。它们只是**建议**，
 * 且必须通过与 AI 自定义动作完全相同的 guard 检查后才能提交。
 * 所以这里调用 checkPlacement / checkSegment，而不是自己另写一套宽松判断。
 *
 * 候选评分必须可解释：返回**软硬分列**的分数构成与关键冲突，
 * 不能只给一个无法解释的总分（设计文档 6.1、UR-19）。
 * 硬约束决定「能不能放」，软目标只决定「哪个更值得放」——两者不可混成一条。
 *
 * 位置候选的角色感知（UR-17）：去耦件/晶振的种子锚到**被服务引脚**，
 * 而不是所有同网伙伴的算术重心，否则电容会被拉到全板平均位置、远离服务引脚。
 */
import { checkPlacement, checkSegment, targetWidth, isGroundNet, findNetPad, collinearJoin,postViaNeckBudgetChecks } from './guard.mjs';
import { chamferPolylineVariants, routeStyleScore, createRouteStyleContext, DEFAULT_RIGHT_ANGLE_PENALTY_MIL, DEFAULT_BEND_PENALTY_MIL } from './route-style.mjs';
import {requiredFanoutParts} from '../scripts/pcb-outward-fanout.mjs';

/** 段两端都在本网某颈缩例外焊盘范围内时返回该例外的最小线宽，否则 null */
function neckWidthFor(board, rules, net, layerId, x1, y1, x2, y2) {
  for (const e of rules.neckExceptions?.[net] || []) {
    if (e.layer !== Number(layerId)) continue;
    const pad = findNetPad(board, net, e.pad);
    if (!pad) continue;
    const ok = (x, y) => Math.hypot(x - pad.x, y - pad.y) <= e.maxDistanceMil;
    if (ok(x1, y1) && ok(x2, y2)) return e.minWidthMil;
  }
  return null;
}
import {classifyBoard,netRole} from '../workflow/lib/component-roles.mjs';
import { evaluateExits, probeReachability } from './exits.mjs';
import {fanoutProgress} from './fanout.mjs';
import {apiPlacementNode,geometryBox,moveApiPads,sameComponentAngle} from '../workflow/lib/placement-geometry.mjs';
import {placementIntentPolicy,evaluatePlacementIntent,regionPlacementSamples} from '../workflow/lib/placement-intent.mjs';
import {assessServicePlacement} from '../workflow/lib/layout-services.mjs';
import {createLayoutRegularityContext,regularityPlacementSamples,auditFunctionalRegularity} from '../workflow/lib/layout-regularity.mjs';

const round = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);

/** 默认权重：明确声明为未调校初值，避免被当成验证过的工程门槛（实施计划 6.2）。 */
export const DEFAULT_WEIGHTS = Object.freeze({ drift: 0.25, anchor: 1.0, exitScaleMil: 50 });

/* ── 位置候选 ─────────────────────────────────────────────────── */

/**
 * 为一个器件生成位置候选。
 *
 * 搜索策略（有界、可解释）：
 *   1. 先识别角色（UR-17）。去耦件/晶振的种子不是"所有同网伙伴的重心"，
 *      而是**它服务的那个器件**的电源脚 / 时钟脚——否则电容会被拉到全板平均位置，
 *      这正是 UR-17「晶振、去耦等不因外围更整齐被远离服务引脚」要避免的。
 *   2. 在种子上按环形网格采样候选点（间距 = 网格步长）。
 *   3. 每个候选点跑完整 checkPlacement（与自定义动作同一套）。
 *   4. 通过硬约束的候选按**软目标**排序，并单独评估引脚出口（UR-19）。
 *   5. 对靠前的候选可选做有限形态的可达性探针（UR-19「放得下不等于布得通」）。
 *
 * 硬与软必须分列：hardChecks 决定"能不能放"，soft 只决定"哪个更好放"。
 * 需求明确禁止把软目标混成一条无法解释的总分（设计文档 6.1），
 * 所以每个候选都带 soft 分项与 notes 取舍说明。
 */
export function placementCandidates(board, target, rules, {
  count = 5, gridMil = 50, rings = 6, coordSourceOf,
  /* 以下为本轮新增：角色感知与出口评估，均有安全默认值 */
  circuit = null,
  exitLengthMil = 120,
  probeTop = 0,
  raw = null,
  searchBudget,
  weights = DEFAULT_WEIGHTS,
  /* 两脚无极性件不应被迫永远横放。默认枚举八向，AI 也可显式传入
     任意角度；最终仍由 AI 选择和统一 checkPlacement 检查，不是自动落板。 */
  orientations = null,
} = {}) {
  const targetNets = new Map();
  for (const p of target.pads || []) {
    const n = String(p.net || '');
    if (!n) continue;
    if (!targetNets.has(n)) targetNets.set(n, []);
    targetNets.get(n).push(p);
  }

  /* ── 角色识别：决定种子该锚在哪里 ─────────────────────────── */
  const roleCircuit=circuit||{pcb:{...rules.roleContext,connectors:(rules.connectorRefs||[]).map(ref=>({ref}))}};
  const classified=classifyBoard(board,roleCircuit).byRef.get(target.ref);
  const regularityContext=createLayoutRegularityContext(board,roleCircuit,rules);
  rules={...rules,layoutRegularityContext:regularityContext};
  const seedInfo = chooseSeed(board, target, targetNets, classified, roleCircuit);

  const { seed, anchor } = seedInfo;
  const anchorSeeds=seedInfo.seedPoints||[seed];

  /* 全部同网伙伴（用于距离计算与可达性） */
  const partners = [];
  for (const c of board.components || []) {
    if (c.componentId === target.componentId) continue;
    for (const p of c.pads || []) {
      const n = String(p.net || '');
      if (!n || !targetNets.has(n)) continue;
      if(!['signal','clock'].includes(netRole(n,roleCircuit.pcb||{}))&&!(classified.servedBy?.rail===n&&classified.servedBy.ref===c.ref))continue;
      partners.push({ net: n, ref: c.ref, x: p.x, y: p.y, padNumber: p.padNumber });
    }
  }

  const outline = board.outline?.bbox || null;
  const samples = [];
  const seen = new Set();
  const push = (x, y) => {
    const key = Math.round(x * 10) + ':' + Math.round(y * 10);
    if (seen.has(key)) return;
    seen.add(key);
    samples.push({ x: round(x), y: round(y) });
  };
  push(seed.x, seed.y);
  const placementIntent=rules.placementIntent||placementIntentPolicy(),node=apiPlacementNode(target);
  const local=geometryBox(node.geometry,{x:0,y:0,rotation:node.rotation,layer:node.layer});
  for(const p of regionPlacementSamples(placementIntent,target.ref,local))push(p.x,p.y);
  // Preserve the current legal position as a comparison baseline, not an implicit move.
  if(Number.isFinite(target.x)&&Number.isFinite(target.y))push(target.x,target.y);
  for (let r = 1; r <= rings; r++) {
    const rad = r * gridMil;
    const steps = Math.max(8, r * 8);
    for (let i = 0; i < steps; i++) {
      const a = (i / steps) * Math.PI * 2;
      push(seed.x + Math.cos(a) * rad, seed.y + Math.sin(a) * rad);
    }
  }
  // A multi-pin supply must not collapse its bypass parts onto the IC centre.
  // Sample actual served pins, with a bounded extra ring per pin, while keeping
  // the existing search around the primary electrical seed.
  for(const point of anchorSeeds){push(point.x,point.y);for(let i=0;i<8;i++){
    const angle=i*Math.PI/4;push(point.x+Math.cos(angle)*gridMil,point.y+Math.sin(angle)*gridMil);
  }}
  if(seedInfo.geometricOnly&&outline)for(let x=1;x<=8;x++)for(let y=1;y<=8;y++)push(outline.x0+(outline.x1-outline.x0)*x/9,outline.y0+(outline.y1-outline.y0)*y/9);
  /* 板内约束预筛，减少无谓的完整检查开销 */
  const inBoard = samples.filter((s) => {
    if (!outline) return true;
    return s.x > outline.x0 && s.x < outline.x1 && s.y > outline.y0 && s.y < outline.y1;
  });

  const accepted = [];
  const rejected = [];
  let rejectedCount=0;
  const isTwoPad = (target.pads||[]).filter(p=>p.net).length === 2;
  const angles = Array.isArray(orientations) && orientations.length
    ? [...new Set(orientations.filter(Number.isFinite).map(a=>((a%360)+360)%360))]
    : (isTwoPad ? [...new Set([target.rotationDeg??0,0,90,180,270])] : [target.rotationDeg ?? 0]);
  const poseSamples=inBoard.flatMap(s=>angles.map(rotationDeg=>({...s,rotationDeg})));
  poseSamples.push(...regularityPlacementSamples(regularityContext,target,angles));
  const seenPoses=new Set();
  for (const {x,y,rotationDeg} of poseSamples) {
    const s={x,y},key=[x,y,rotationDeg].join(':');if(seenPoses.has(key))continue;seenPoses.add(key);
    const chk = checkPlacement(board, target, { x: s.x, y: s.y, rotationDeg }, rules, { coordSourceOf });
    if (!chk.ok) {
      const hardFails = chk.checks.filter((c) => c.status === 'FAIL');
      rejectedCount++;
      if(rejected.length<40)rejected.push({
        x: s.x, y: s.y,
        failedRules: [...new Set(hardFails.map((c) => c.rule))],
        /* 失败要指出具体冲突对象（UR-11），不能只给一个规则名 */
        conflicts: hardFails.flatMap((c) => (c.conflicts || []).map((x) => ({
          ref: x.ref, padNumber: x.padNumber, net: x.net, gapMil: x.gapMil,
        }))).slice(0, 4),
      });
      continue;
    }

    /* ── 软目标：分项计算，逐项可解释 ───────────────────────── */
    /* moveApiPads already returns world coordinates for the candidate pose.
       Do not translate a second time: doing so inflated every non-current
       candidate's connection distance and biased the ranking toward standing
       still. */
    const movedPads = moveApiPads(target, {x:s.x,y:s.y,rotationDeg});
    let connDist = 0;
    let anchorDist = 0;
    const perNet = {};
    for (const p of movedPads) {
      const n = String(p.net || '');
      if (!n) continue;
      const px = p.x, py = p.y;
      const near = partners.filter((q) => q.net === n);
      if (!near.length) continue;
      const d = Math.min(...near.map((q) => Math.hypot(q.x - px, q.y - py)));
      connDist += d;
      perNet[n] = Math.min(perNet[n] ?? Infinity, d);
      /* 到角色锚点的距离：去耦件关心的是离被服务电源脚多远 */
      if (anchor && anchor.nets.includes(n)) {
        const aNear = anchor.points.filter((q) => q.net === n);
        if (aNear.length) anchorDist += Math.min(...aNear.map((q) => Math.hypot(q.x - px, q.y - py)));
      }
    }
    const driftFromSeed = Math.min(...anchorSeeds.map(p=>Math.hypot(s.x-p.x,s.y-p.y)));

    /* 出口能力（UR-19）：软指标，不是硬违规 */
    const ex = evaluateExits(board, target, { x: s.x, y: s.y, rotationDeg }, { lengthMil: exitLengthMil });
    const clearRatio = ex.ok ? ex.clearRatio : null;
    const exitPenalty = clearRatio === null ? 0 : (1 - clearRatio) * weights.exitScaleMil;
    const regionIntent=evaluatePlacementIntent(placementIntent,{...node,box:chk.box});
    const service=roleCircuit.pcb?.layoutServices?.length||roleCircuit.pcb?.escapeCorridors
      ?assessServicePlacement(board,target,{x:s.x,y:s.y,rotationDeg},roleCircuit):null;
    const regularity=chk.checks.find(c=>c.rule==='FUNCTIONAL_ROW_AND_SPACING');

    const score = connDist + driftFromSeed * weights.drift + exitPenalty
      + (anchor ? anchorDist * weights.anchor : 0) + regionIntent.costMil+(service?.costMil||0)+(regularity?.costMil||0);

    accepted.push({
      x: s.x, y: s.y, rotationDeg, layerId: target.layerId ?? 1,
      isCurrentPosition:Math.hypot(s.x-target.x,s.y-target.y)<.02 && sameComponentAngle(rotationDeg,target.rotationDeg),
      score: round(score),
      /* 硬约束全部 PASS 的证据（本条候选之所以出现在结果里，就是因为它们都过了） */
      hardChecks: chk.checks.filter((c) => c.status === 'FAIL' || c.status === 'WARN')
        .concat(chk.checks.filter((c) => c.status === 'PASS').slice(0, 8)),
      hardStatus: 'PASS',
      /* breakdown 保留原有三项以维持既有契约；soft 是它的完整版（新增出口分项）。 */
      breakdown: {
        connectionDistanceMil: round(connDist),
        driftFromSeedMil: round(driftFromSeed),
        perNetNearestMil: Object.fromEntries(Object.entries(perNet).map(([k, v]) => [k, round(v)])),
      },
      /* 软目标分项：模型可以据此判断"要不要为了出口放弃 20mil 距离" */
      soft: {
        connectionDistanceMil: round(connDist),
        anchorDistanceMil: anchor ? round(anchorDist) : null,
        driftFromSeedMil: round(driftFromSeed),
        exitClearRatio: clearRatio,
        exitBlocked: ex.ok ? ex.blocked : null,
        exitTotal: ex.ok ? ex.total : null,
        exitPenaltyMil: round(exitPenalty),
        regionPenaltyMil:round(regionIntent.costMil),
        regionPreferences:regionIntent.preferences,
        regularity,
        ...(service?{serviceChecks:service.services.checks,serviceCostMil:round(service.costMil),neighborExitImpact:service.exits}:{}),
        perNetNearestMil: Object.fromEntries(Object.entries(perNet).map(([k, v]) => [k, round(v)])),
      },
      exits: ex.ok ? { clearRatio: ex.clearRatio, blocked: ex.blocked, total: ex.total, blockers: ex.blockers } : null,
      checks: chk.checks.filter((c) => c.status !== 'INFO'),
    });
  }

  accepted.sort((a, b) => a.score - b.score);
  const top = accepted.slice(0, count);
  /* Keep angle coverage visible even when the top few candidates all happen to
     share one orientation. This is diagnostics only and does not auto-place. */
  const orientationSummary = {};
  for (const c of accepted) {
    const key=String(Math.round(c.rotationDeg*1000)/1000);
    const row=orientationSummary[key]||(orientationSummary[key]={legalCount:0,bestScore:null,best:null});
    row.legalCount++;
    if(row.bestScore===null||c.score<row.bestScore){
      row.bestScore=c.score;
      row.best={x:c.x,y:c.y,rotationDeg:c.rotationDeg,isCurrentPosition:c.isCurrentPosition,
        connectionDistanceMil:c.soft?.connectionDistanceMil??null,exitClearRatio:c.soft?.exitClearRatio??null};
    }
  }
  const legalAngles=[...new Set(accepted.map(c=>Math.round(c.rotationDeg*1000)/1000))].sort((a,b)=>a-b);
  const diagonalAngles=legalAngles.filter(a=>Math.abs(a%90)>1e-6);

  /* 取舍说明（UR-08 潜在副作用 / 设计 6.1 关键冲突）：
     与最优候选比较，说清"便宜多少、但代价是什么"。 */
  annotateTradeoffs(top);
  const baseline=accepted.find(c=>c.isCurrentPosition);
  if(baseline)baseline.notes=[...(baseline.notes||[]),'当前合法位置，仅作比较；保持原位无需再派发移动命令'];

  /* 可选：对靠前候选做有限形态可达性探针（有预算，不写铜箔） */
  const probed = probeTop > 0 ? top.slice(0, Math.min(3,probeTop)) : [];
  for (const c of probed) {
    c.reachability = probeReachability(board, target, {x:c.x,y:c.y,rotationDeg:c.rotationDeg,layerId:c.layerId??target.layerId},
      {rules,raw,circuit:roleCircuit,routeSearch:pathCandidates,searchBudget:{maxShapes:Math.min(300,searchBudget?.maxShapes??300),maxDurationMs:Math.min(500,searchBudget?.maxDurationMs??500)}});
  }

  return {
    ok: accepted.length > 0,
    target: publicRole(classified),
    seed: { x: round(seed.x), y: round(seed.y), basis: anchor?.basis || seedInfo.basis,
      points:anchorSeeds,availableAnchorCount:seedInfo.availableAnchorCount??anchorSeeds.length,
      samplingTruncated:(seedInfo.availableAnchorCount??anchorSeeds.length)>anchorSeeds.length },
    electricalAssessment:seedInfo.geometricOnly?'NOT_VERIFIED':'HEURISTIC_ONLY',
    considered: inBoard.length,
    candidates: top,
    acceptedCount: accepted.length,
    orientationCoverage:{requested:[...new Set(angles.map(a=>Math.round(a*1000)/1000))],legalAngles,diagonalAngles,byAngle:orientationSummary},
    rejectedCount,
    arrangement:auditFunctionalRegularity(regularityContext),
    currentPosition:baseline||{x:target.x,y:target.y,legal:false},
    rejectedSample: rejected.slice(0, 8),
    scoring: 'score = 同网最近焊盘距离之和 + ' + weights.drift + ' × 距种子偏移 + '
      + weights.exitScaleMil + ' × 出口遮挡比例'
      + (anchor ? ' + ' + weights.anchor + ' × 距角色锚点距离' : '')
      + (placementIntent.configured ? ' + 项目区域偏离代价' : '')
      + ' + 功能行偏离与局部拥挤代价（mil）；仅用于排序，不代表电气合格',
    weightNote: 'weights 为启发式初值，未经工程基准调校；不同板型应按样例重新标定（实施计划 6.2）',
    weights,
    ruleSource: rules.source,
    pending: ['DEQOUPLING_LOOP', 'THERMAL', 'MECHANICAL_3D'],
  };
}

/* ── 内部支撑 ─────────────────────────────────────────────────── */

const publicRole = (c) => ({
  role: c.role,
  confidence: c.confidence,
  basis: c.basis,
  servedBy: c.servedBy,
  unknownReason: c.unknownReason,
  ...(c.serviceCandidates?{serviceCandidates:c.serviceCandidates}:{}),
});

/**
 * 决定搜索种子。
 *
 * 关键差异（UR-17）：去耦电容的服务对象是某个 IC 的电源脚，不是"所有同网伙伴的平均位置"。
 * 用平均位置会把电容拉到全板重心，看起来紧凑、实际远离服务引脚。
 * 因此这里按角色切换锚点，并在返回结果里写清依据，方便模型质疑。
 */
function chooseSeed(board, target, targetNets, classified, circuit) {
  const all = [];
  for (const c of board.components || []) {
    if (c.componentId === target.componentId) continue;
    for (const p of c.pads || []) {
      const n = String(p.net || '');
      if (!n || !targetNets.has(n)) continue;
      all.push({ net: n, ref: c.ref, x: p.x, y: p.y, padNumber: p.padNumber });
    }
  }

  /* ① 去耦件：锚到被服务 IC 的电源脚 */
  if (classified.servedBy) {
    const rail = classified.servedBy.rail;
    const pts = all.filter((p) => p.net === rail && p.ref === classified.servedBy.ref);
    if (pts.length) {
      const unique=[...new Map(pts.map(p=>[p.x+':'+p.y,{x:p.x,y:p.y}])).values()]
        .sort((a,b)=>Math.hypot(a.x-target.x,a.y-target.y)-Math.hypot(b.x-target.x,b.y-target.y)||a.x-b.x||a.y-b.y);
      const seedPoints=unique.slice(0,32),{x,y}=seedPoints[0];
      return {
        seed: { x, y },
        seedPoints,availableAnchorCount:unique.length,
        anchor: {
          kind: 'served-rail', ref: classified.servedBy.ref, rail,
          points: pts, nets: [rail],
          basis: `局部服务关系锚定到 ${classified.servedBy.ref} 的各个 ${rail} 实际引脚，最多采样32个锚点（UR-17）`,
        },
      };
    }
  }

  /* ② 晶振：锚到时钟网络伙伴 */
  if (classified.role === 'crystal') {
    const clockNets = [...targetNets.keys()].filter(n=>netRole(n,circuit.pcb||{})==='clock');
    const pts = all.filter((p) => clockNets.includes(p.net));
    if (pts.length) {
      const x = pts.reduce((s, p) => s + p.x, 0) / pts.length;
      const y = pts.reduce((s, p) => s + p.y, 0) / pts.length;
      return {
        seed: { x, y },
        anchor: {
          kind: 'clock-peer', points: pts, nets: clockNets,
          basis: `晶振锚定到时钟网络 ${clockNets.join('/')} 的伙伴引脚（UR-17）`,
        },
      };
    }
  }

  /* Global supply/ground nets cannot pull unrelated parts into one centroid. */
  const signals=all.filter(p=>['signal','clock'].includes(netRole(p.net,circuit.pcb||{})));
  const groups=[...new Set(signals.map(p=>p.net))].map(net=>signals.filter(p=>p.net===net));
  if(groups.length){const centers=groups.map(ps=>({x:ps.reduce((s,p)=>s+p.x,0)/ps.length,y:ps.reduce((s,p)=>s+p.y,0)/ps.length}));
    return {seed:{x:centers.reduce((s,p)=>s+p.x,0)/centers.length,y:centers.reduce((s,p)=>s+p.y,0)/centers.length},anchor:null,basis:'信号/时钟伙伴重心（各网等权，排除全局电源与地）'};}
  const box=board.outline?.bbox;
  return {seed:box?{x:(box.x0+box.x1)/2,y:(box.y0+box.y1)/2}:{x:target.x,y:target.y},anchor:null,geometricOnly:true,basis:'没有可靠功能锚点；仅按板内可用空间给出几何候选，电气优劣未验证'};
}

/**
 * 给靠前候选补上取舍说明。
 *
 * 需求要求"只有合法候选的分数不足以解释失败；应返回分数构成和关键冲突。
 * 例如'距离较短但阻挡四个出口'，不能只返回一个无法解释的总分"。
 */
function annotateTradeoffs(list) {
  if (!list.length) return;
  const best = list[0];
  const bestDist = best.soft.connectionDistanceMil;
  const bestExit = best.soft.exitClearRatio;
  for (const c of list) {
    const notes = [];
    const dDelta = (c.soft.connectionDistanceMil ?? 0) - (bestDist ?? 0);
    const ex = c.soft.exitClearRatio;
    if (c === best) {
      if (ex !== null && ex < 1) {
        const who = (c.exits?.blockers || []).map((b) => b.ref).slice(0, 3).join('、');
        notes.push(`综合最优：连接距离 ${c.soft.connectionDistanceMil} mil，但 ${c.soft.exitBlocked}/${c.soft.exitTotal} 个引脚出口被${who ? ' ' + who + ' ' : ''}遮挡`);
      } else {
        notes.push(`综合最优：连接距离 ${c.soft.connectionDistanceMil} mil，引脚出口全部畅通`);
      }
    } else {
      if (dDelta > 0.5) notes.push(`连接距离比最优多 ${round(dDelta)} mil`);
      if (ex !== null && bestExit !== null && ex > bestExit) {
        notes.push(`换得更通畅的出口（畅通比例 ${round(ex * 100)}% 对 ${round(bestExit * 100)}%），可能值得多走的距离`);
      }
      if (ex !== null && ex < 1 && bestExit !== null && ex <= bestExit) {
        const who = (c.exits?.blockers || []).map((b) => b.ref).slice(0, 3).join('、');
        notes.push(`出口更差（${c.soft.exitBlocked}/${c.soft.exitTotal} 被遮挡${who ? '：' + who : ''}），没有明显补偿`);
      }
    }
    c.notes = notes;
    for(const p of c.soft.regionPreferences||[])if(p.outsideDistanceMil>0)notes.push(`偏离项目区域 ${p.region} ${round(p.outsideDistanceMil)} mil；区域偏好不能替代电气锚点检查`);
  }
}

/* ── 路径候选 ─────────────────────────────────────────────────── */

const endpoint = (spec, board) => {
  if (!spec) return null;
  if (Number.isFinite(spec.x) && Number.isFinite(spec.y)) return { x: spec.x, y: spec.y, anchor: spec };
  if (spec.ref && spec.padNumber !== undefined) {
    for (const c of board.components || []) {
      if (c.ref !== spec.ref) continue;
      for (const p of c.pads || []) {
        if (String(p.padNumber) === String(spec.padNumber)) return { x: p.x, y: p.y, anchor: { kind: 'pad', ref: c.ref, padNumber: p.padNumber } };
      }
    }
  }
  if (spec.net && spec.near) {
    /* 最近同网焊盘 */
    let best = null;
    for (const c of board.components || []) {
      for (const p of c.pads || []) {
        if (String(p.net || '') !== String(spec.net)) continue;
        const d = Math.hypot(p.x - spec.near.x, p.y - spec.near.y);
        if (!best || d < best.d) best = { d, x: p.x, y: p.y, ref: c.ref, padNumber: p.padNumber };
      }
    }
    if (best) return { x: best.x, y: best.y, anchor: { kind: 'pad', ref: best.ref, padNumber: best.padNumber } };
  }
  return null;
};

/**
 * 焊盘出口方向：沿真实铜形长轴、指向远离实际焊盘组中心的一侧。
 * 只对长宽比 ≥ 1.5 的长条盘生成（方盘/圆盘无法可靠判定外侧，返回 null）。
 * 返回 { padX, padY, ux, uy, half }，half 为盘心到长轴端的距离。
 */
export function padEscape(board, ep) {
  const a = ep?.anchor;
  if (!a || a.kind !== 'pad') return null;
  const comp = (board.components || []).find((c) => c.ref === a.ref);
  const pad = comp?.pads?.find((p) => String(p.padNumber) === String(a.padNumber));
  if (!comp || !pad) return null;
  let ux, uy, half, short;
  const poly = pad.polygonPoints;
  if (Array.isArray(poly) && poly.length >= 3) {
    /* 取最长边方向作长轴；half/short 用顶点在长轴/法向上的投影 */
    let best = null;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const dx = poly[i][0] - poly[j][0], dy = poly[i][1] - poly[j][1], L = Math.hypot(dx, dy);
      if (!best || L > best.L) best = { L, dx, dy };
    }
    if (!best || best.L < 1e-6) return null;
    ux = best.dx / best.L; uy = best.dy / best.L;
    half = Math.max(...poly.map(([x, y]) => Math.abs((x - pad.x) * ux + (y - pad.y) * uy)));
    short = Math.max(...poly.map(([x, y]) => Math.abs(-(x - pad.x) * uy + (y - pad.y) * ux)));
  } else {
    const hw = pad.hw ?? 0, hh = pad.hh ?? 0;
    if (hw >= hh) { ux = 1; uy = 0; half = hw; short = hh; } else { ux = 0; uy = 1; half = hh; short = hw; }
  }
  if (!(short > 0) || half / short < 1.5) return null;
  // A footprint origin may be at pin 1. Opposite physical pad banks define the interior.
  const projections = comp.pads.map(p => p.x * ux + p.y * uy);
  if (projections.some(p => !Number.isFinite(p))) return null;
  const lo = Math.min(...projections), hi = Math.max(...projections);
  if (hi - lo < 2 * half) return null;
  const proj = pad.x * ux + pad.y * uy - (lo + hi) / 2;
  if (Math.abs(proj) < half) return null;
  const s = Math.sign(proj);
  return { padX: pad.x, padY: pad.y, ux: ux * s || 0, uy: uy * s || 0, half };
}

/**
 * 为一个局部连接生成路径候选。
 *
 * 候选形态（全部转成同一 segments[] 结构，便于统一检查与写入）：
 *   - straight   直连
 *   - L          两段折线（先 X 后 Y / 先 Y 后 X）
 *   - channel    在 L 基础上把一个折点外移到通道（避免贴焊盘）
 *
 * 每个候选都跑完整 checkSegment（逐段），并返回受影响对象与代价。
 * AI 可以改折点，但改后同样必须过这套检查。
 */
export function pathCandidates(board, req, rules, { layerId = 1, count = 5 } = {}) {
  const started=performance.now(),budget=req.searchBudget||{maxShapes:300,maxDurationMs:500};
  if(!Number.isInteger(budget.maxShapes)||budget.maxShapes<1||budget.maxShapes>2000||!Number.isFinite(budget.maxDurationMs)
    ||budget.maxDurationMs<10||budget.maxDurationMs>5000)throw Error('单连接候选搜索预算无效');
  const net = String(req.net || '');
  let from = endpoint(req.from, board);
  let to = endpoint(req.to, board);
  if (!from || !to) {
    return { ok: false, reason: 'ENDPOINT_UNRESOLVED', message: '起点或终点无法解析为实际锚点（焊盘/坐标）' };
  }
  if (isGroundNet(net, rules) && rules.gndByPour) {
    return { ok: false, reason: 'GROUND_STRATEGY', message: '当前工程策略为 GND 走铺铜；不生成普通地网 LINE' };
  }
  const t = targetWidth(net, rules);
  const w = t.widthMil;
  const progress=fanoutProgress(board,rules,net);
  if(!progress.ok)return {ok:false,reason:'OUTWARD_FANOUT_PLAN',message:progress.reason};
  if(progress.missing.length){
    const proposals=progress.missing.map(c=>{
      const variants=[c.stem.parts,requiredFanoutParts(rules.fanoutBinding.plan,c.stem)];
      const evaluated=variants.map(parts=>{
        const segments=parts.map(l=>({net:l.net,layerId:l.layer,x1:l.x1,y1:l.y1,x2:l.x2,y2:l.y2,widthMil:l.w}));
        return {segments,result:checkSegment(board,segments[0],rules,{anchor:'start'})};
      });
      const {segments,result}=evaluated.find(e=>e.result.ok)??evaluated[0];
      return {id:'fanout-'+c.pad,legal:result.ok,segments,vias:[],anchorMode:'start',widthMil:segments[0].widthMil,
        lengthMil:segments.reduce((n,l)=>n+Math.hypot(l.x2-l.x1,l.y2-l.y1),0),goal:'COMPLETE_REQUIRED_OUTWARD_STEM',pad:c.pad,requiredMil:c.requiredMil,preferredMil:c.preferredMil,coveredMil:c.coveredMil,
        failed:result.checks.filter(x=>x.status==='FAIL'),pending:result.pending.map(x=>x.rule)};
    });
    const legal=proposals.filter(c=>c.legal);
    return {ok:!!legal.length,net,from,to,candidates:legal.slice(0,count),rejected:proposals.filter(c=>!c.legal),
      reason:legal.length?undefined:'FANOUT_REWORK_REQUIRED',fanout:{signature:progress.signature,missing:progress.missing},
      note:'先逐命令补齐声明的同层出口；这是局部进度，不是整条网络已连通。既有短出口有合并风险时须受控返工。'};
  }
  const routedExit=ep=>{
    const a=ep.anchor,s=progress.stems.find(s=>s.kind==='SIGNAL_STEM'&&s.net===net&&s.pad===a?.ref+':'+a?.padNumber&&s.layer===layerId);
    return s?{x:s.exit[0],y:s.exit[1],anchor:{kind:'fanout-exit',pad:s.pad},basis:'已读回覆盖的工程出口'}:ep;
  };
  from=routedExit(from);to=routedExit(to);

  const same = Math.hypot(from.x - to.x, from.y - to.y) < 0.6;
  const shapes = [];
  if (same) {
    return { ok: false, reason: 'ZERO_LENGTH', message: '起终点重合，无需连线' };
  }
  shapes.push({ id: 'straight', points: [[from.x, from.y], [to.x, to.y]] });
  const dx=to.x-from.x,dy=to.y-from.y,m=Math.min(Math.abs(dx),Math.abs(dy));
  if (m > 1e-6 && m < 0.6) {
    const jog = Math.max(8, rules.clearanceMil + w / 2);
    for (const side of [-1, 1]) {
      if (Math.abs(dx) > 2 * jog + Math.abs(dy)) {
        const y = from.y + side * jog;
        shapes.push({id:'near-row-'+side,points:[[from.x,from.y],
          [from.x+Math.sign(dx)*jog,y],[to.x-Math.sign(dx)*Math.abs(to.y-y),y],[to.x,to.y]]});
      } else if (Math.abs(dy) > 2 * jog + Math.abs(dx)) {
        const x = from.x + side * jog;
        shapes.push({id:'near-column-'+side,points:[[from.x,from.y],
          [x,from.y+Math.sign(dy)*jog],[x,to.y-Math.sign(dy)*Math.abs(to.x-x)],[to.x,to.y]]});
      }
    }
  }
  if(m>.6&&Math.abs(Math.abs(dx)-Math.abs(dy))>.6){
    shapes.push({id:'octile-first',points:[[from.x,from.y],[from.x+Math.sign(dx)*m,from.y+Math.sign(dy)*m],[to.x,to.y]]});
    shapes.push({id:'octile-last',points:[[from.x,from.y],[to.x-Math.sign(dx)*m,to.y-Math.sign(dy)*m],[to.x,to.y]]});
  }
  /* L 形：起点/终点不在同一行/列时才有意义；同一行时它会退化成直连，不必重复给 */
  if (Math.abs(from.y - to.y) > 0.6) {
    shapes.push({ id: 'L-xy', points: [[from.x, from.y], [to.x, from.y], [to.x, to.y]] });
  }
  if (Math.abs(from.x - to.x) > 0.6) {
    shapes.push({ id: 'L-yx', points: [[from.x, from.y], [from.x, to.y], [to.x, to.y]] });
  }

  /* 绕行候选：直连被异网焊盘挡住时，沿法向偏移出一条通道再走。
     偏移量按两侧焊盘的实际半高/半宽推算，并逐个尝试有限档位（有界搜索，不无限扩张）。 */
  const bulk = Math.max(
    ...((board.components || []).flatMap((c) => (c.pads || [])
      .filter((p) => Math.abs(p.x - from.x) < 400 || Math.abs(p.x - to.x) < 400)
      .map((p) => Math.max(p.hh ?? 0, p.hw ?? 0)))),
    10,
  );
  const base = Math.ceil(bulk + rules.clearanceMil + w / 2 + 2);
  const offsets = [base, base + 20, base + 40, base + 70];
  for (const off of offsets) {
    /* 垂直绕行（沿 ±y） */
    shapes.push({
      id: 'detour-y+' + off,
      points: [[from.x, from.y], [from.x, from.y + off], [to.x, to.y + off], [to.x, to.y]],
    });
    shapes.push({
      id: 'detour-y-' + off,
      points: [[from.x, from.y], [from.x, from.y - off], [to.x, to.y - off], [to.x, to.y]],
    });
  }
  /* 只在两端 x 差较大时给水平绕行，避免产生无意义的窄折 */
  if (Math.abs(from.x - to.x) > 2 * base) {
    for (const off of offsets.slice(0, 2)) {
      shapes.push({
        id: 'detour-x+' + off,
        points: [[from.x, from.y], [from.x + off, from.y], [to.x + off, to.y], [to.x, to.y]],
      });
      shapes.push({
        id: 'detour-x-' + off,
        points: [[from.x, from.y], [from.x - off, from.y], [to.x - off, to.y], [to.x, to.y]],
      });
    }
  }

  /* 出口候选：细间距/旋转封装的引脚之间没有可走的斜向通道，
     必须先沿焊盘长轴向器件外侧引出，再转向目标（F407 135° LQFP 实测）。
     出口方向由真实焊盘铜形与焊盘组中心推导，不按位号或封装名判断；
     方盘、无法判定外侧的焊盘不生成出口。档位有界，所有形态仍走同一套 checkSegment。 */
  const escFrom = padEscape(board, from), escTo = padEscape(board, to);
  const extSteps = [12, 24, 40, 64, 100].map((e) => e + rules.clearanceMil + w / 2);
  const escPoint = (e, ext) => [e.padX + e.ux * (e.half + ext), e.padY + e.uy * (e.half + ext)];
  const fromPts = escFrom ? extSteps.map((ext) => ({ ext, p: escPoint(escFrom, ext) })) : [];
  const toPts = escTo ? extSteps.map((ext) => ({ ext, p: escPoint(escTo, ext) })) : [];
  const middles = (a, b) => {
    const list = [{ k: 'd', pts: [] }];
    if (Math.abs(a[0] - b[0]) > 0.6 && Math.abs(a[1] - b[1]) > 0.6) {
      list.push({ k: 'xy', pts: [[b[0], a[1]]] }, { k: 'yx', pts: [[a[0], b[1]]] });
      /* 45° 折线：先走斜向再走轴向，避免在出口附近走长斜线 */
      const dx = b[0] - a[0], dy = b[1] - a[1], m = Math.min(Math.abs(dx), Math.abs(dy));
      list.push({ k: 'o1', pts: [[a[0] + Math.sign(dx) * m, a[1] + Math.sign(dy) * m]] });
      list.push({ k: 'o2', pts: [[b[0] - Math.sign(dx) * m, b[1] - Math.sign(dy) * m]] });
    }
    return list;
  };
  const fromOpts = [{ ext: null, p: null }, ...fromPts], toOpts = [{ ext: null, p: null }, ...toPts];
  for (const f of fromOpts) {
    for (const t of toOpts) {
      if (!f.p && !t.p) continue;
      const a = f.p || [from.x, from.y], b = t.p || [to.x, to.y];
      for (const m of middles(a, b)) {
        const pts = [[from.x, from.y], ...(f.p ? [f.p] : []), ...m.pts, ...(t.p ? [t.p] : []), [to.x, to.y]];
        shapes.push({ id: 'escape' + (f.p ? '-f' + Math.round(f.ext) : '') + (t.p ? '-t' + Math.round(t.ext) : '') + '-' + m.k, points: pts });
      }
    }
  }

  const shapeVariants = new Map();
  for (const shape of shapes) {
    const points = shape.points.filter((p, i) => !i || Math.hypot(p[0] - shape.points[i - 1][0], p[1] - shape.points[i - 1][1]) > 0.01);
    for (const variant of [...chamferPolylineVariants(points).map((v) => ({ id: shape.id + '-' + v.id, points: v.points })),
      { ...shape, points }]) {
      // Native EDA may discard sub-tolerance stubs. Keep exact endpoints and
      // discard that shape instead of silently snapping the requested copper.
      if (variant.points.some((p, i) => i && Math.hypot(p[0] - variant.points[i - 1][0], p[1] - variant.points[i - 1][1]) < 0.6)) continue;
      const key = variant.points.map((p) => p.map((v) => Math.round(v * 10000) / 10000).join(',')).join(';');
      if (!shapeVariants.has(key)) shapeVariants.set(key, variant);
    }
  }
  const shapeScore = (shape) => routeStyleScore(shape.points.slice(1).map((p, i) => ({
    layerId, x1: shape.points[i][0], y1: shape.points[i][1], x2: p[0], y2: p[1],
  }))).scoreMil;
  const orderedShapes = [...shapeVariants.values()].map((s) => ({ ...s, estimatedScore: shapeScore(s) }))
    .sort((a, b) => a.estimatedScore - b.estimatedScore || a.id.localeCompare(b.id));
  const out = [];
  const styleContext = createRouteStyleContext(board);
  let considered=0,exhausted=false;
  for (const shape of orderedShapes) {
    if(considered>=budget.maxShapes||performance.now()-started>=budget.maxDurationMs){exhausted=true;break;}
    considered++;
    const segs = [];
    for (let i = 0; i + 1 < shape.points.length; i++) {
      const [x1, y1] = shape.points[i];
      const [x2, y2] = shape.points[i + 1];
      if (Math.hypot(x2 - x1, y2 - y1) < 0.01) continue;
      /* 已声明颈缩例外：仅当该段两端都在例外焊盘 maxDistanceMil 内、层一致时用 minWidthMil；
         累计长度与其余条件由 checkSegment 的 neckAllowance 再次核对 */
      const neck = neckWidthFor(board, rules, net, layerId, x1, y1, x2, y2);
      segs.push({ net, layerId, x1, y1, x2, y2, widthMil: neck ?? w });
    }
    if (!segs.length) continue;
    /* 共线化简：同宽、同层、方向共线的相邻段合并为一段。
       否则逐段写入时后一段与刚写入的前一段首尾共线，会被原生合并（任务 e 实测），
       并被 NATIVE_MERGE_RISK 拒绝。宽度不同的共线段保留，交由准入检查决定。 */
    for (let k = segs.length - 1; k > 0; k--) {
      const a = segs[k - 1], b = segs[k];
      if (a.widthMil !== b.widthMil || a.layerId !== b.layerId) continue;
      const ax = a.x2 - a.x1, ay = a.y2 - a.y1, bx = b.x2 - b.x1, by = b.y2 - b.y1;
      const La = Math.hypot(ax, ay), Lb = Math.hypot(bx, by);
      if (La < 1e-6 || Lb < 1e-6) continue;
      if (Math.abs(ax * by - ay * bx) / (La * Lb) < Math.sin(Math.PI / 180) && ax * bx + ay * by > 0) {
        segs.splice(k - 1, 2, { ...a, x2: b.x2, y2: b.y2 });
      }
    }
    /* 宽度不同但同向共线的相邻段（颈缩接主干）同样会被原生合并，直接判该形态不可写 */
    const internalCollinear = segs.some((s, k) => k > 0 && s.layerId === segs[k - 1].layerId
      && collinearJoin(segs[k - 1], s));
    let virtual=board;
    const checks = segs.map((s, i) => {
      const checked=checkSegment(virtual,s,rules,{anchor:segs.length===1?'both':i===0?'start':i===segs.length-1?'end':'none'});
      if(checked.ok)virtual={...virtual,lines:[...(virtual.lines||[]),s]};
      return checked;
    });
    const failed = checks.flatMap((c, i) => c.checks.filter((x) => x.status === 'FAIL').map((x) => ({ segment: i, ...x })));
    failed.push(...postViaNeckBudgetChecks(virtual,rules,[net]).filter(c=>c.status==='FAIL').map(c=>({segment:-1,...c})));
    if (internalCollinear) failed.push({ segment: -1, rule: 'NATIVE_MERGE_RISK', status: 'FAIL', message: '候选内部相邻段首尾共线且宽度不同，逐段写入会被原生合并' });
    const lengthMil = segs.reduce((s, g) => s + Math.hypot(g.x2 - g.x1, g.y2 - g.y1), 0);
    const style = routeStyleScore(segs, failed.length === 0 ? { board, context: styleContext } : {});
    out.push({
      id: shape.id,
      legal: failed.length === 0,
      segments: segs,
      vias: [],
      lengthMil: round(lengthMil),
      style,
      styleStatus: style.rightAngleBends ? 'RIGHT_ANGLE_FALLBACK' : 'PREFERRED_BENDS',
      score: round(style.scoreMil),
      widthMil: w,
      widthSource: t.source,
      failed,
      pending: [...new Set(checks.flatMap((c) => c.pending.map((p) => p.rule)))],
    });
  }
  out.sort((a, b) => (a.legal === b.legal ? a.score - b.score || a.lengthMil - b.lengthMil
    || a.id.localeCompare(b.id) : a.legal ? -1 : 1));
  const legal = out.filter((c) => c.legal);
  const illegal = out.filter((c) => !c.legal);
  return {
    ok: legal.length > 0,
    net, from, to, widthMil: w, widthSource: t.source,
    candidates: legal.slice(0, count),
    /* 被拒的形态单独列出并附失败规则：模型需要知道「直连为什么不行」，
       不能因为 count 截断就把它藏起来（否则失败原因无从解释）。 */
    rejected: illegal.slice(0, 4).map((c) => ({
      id: c.id, lengthMil: c.lengthMil,
      failedRules: [...new Set(c.failed.map((f) => f.rule))],
      conflicts: c.failed.flatMap((f) => (f.conflicts || []).map((x) => ({
        ref: x.ref, padNumber: x.padNumber, net: x.net, gapMil: x.gapMil,
      }))).slice(0, 6),
    })),
    rejectedCount: illegal.length,
    legalCount: legal.length,
    ruleSource: rules.source,
    scoring: { rightAnglePenaltyMil: DEFAULT_RIGHT_ANGLE_PENALTY_MIL, bendPenaltyMil: DEFAULT_BEND_PENALTY_MIL,
      note: 'Soft geometry preference: length + 24mil per new exposed degree-two right-angle bend against the original board + 1mil per internal path bend. Pad/via anchors and branch junctions are reported separately. All original hard checks remain mandatory.' },
    search:{...budget,considered,totalShapes:orderedShapes.length,exhausted,elapsedMs:Math.round((performance.now()-started)*100)/100,
      scope:'单连接有限形态；耗尽不代表数学无解'},
    nextStep:legal.length?'SELECT_OR_EDIT_CANDIDATE':exhausted?'ADJUST_BUDGET_OR_WAYPOINTS':'EDIT_WAYPOINTS_OR_BOUNDED_LOCAL_REPAIR',
    note: '候选只是建议；候选与自定义路径走同一套 checkSegment',
  };
}

/**
 * 校验一条 AI 自定义路径（多段 + 过孔）与候选共用同一检查。
 * 返回逐段结果，任一硬失败即整体不合法（不允许「单段合法就接受整体」）。
 */
export function validateCustomPath(board, { net, segments, vias = [], widthMil }, rules) {
  const segs = (segments || []).map((s) => ({
    net: s.net || net, layerId: Number(s.layerId), x1: Number(s.x1), y1: Number(s.y1),
    x2: Number(s.x2), y2: Number(s.y2), widthMil: Number(s.widthMil ?? widthMil),
  }));
  /* 折线：只要求整条路径的首尾接在同网铜上，中间折点靠相邻段几何相连。
     否则任何合法折线都会被逐段判成孤立铜。 */
  let virtual=board;
  const perSegment = segs.map((s, i) => {
    const check=checkSegment(virtual,s,rules,{
      anchor:segs.length===1?'both':i===0?'start':i===segs.length-1?'end':'none',
    });
    if(check.ok)virtual={...virtual,lines:[...(virtual.lines||[]),s]};
    return {
    index: i,
    segment: s,
    check,
  };});
  const failed = perSegment.flatMap((p) => p.check.checks.filter((c) => c.status === 'FAIL').map((c) => ({ segment: p.index, ...c })));
  const totals=postViaNeckBudgetChecks(virtual,rules,segs.map(s=>s.net)).filter(c=>c.status==='FAIL');
  if(totals.length&&perSegment.length){perSegment.at(-1).check.checks.push(...totals);perSegment.at(-1).check.ok=false;}
  failed.push(...totals.map(c=>({segment:-1,...c})));
  return {
    ok: failed.length === 0 && segs.length > 0,
    segments: segs,
    style: routeStyleScore(segs, failed.length === 0 ? { board } : {}),
    vias,
    perSegment,
    failed,
    pending: [...new Set(perSegment.flatMap((p) => p.check.pending.map((x) => x.rule)))],
  };
}
