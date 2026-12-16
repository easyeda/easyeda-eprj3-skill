/**
 * pcb-auto-place.mjs —— 通用 PCB 自动布局（只吃网表 + 封装尺寸，不依赖具体工程）
 *
 * 定位：输入「器件 + 网表 + 板框」，输出每个器件的中心坐标（mil），
 *       直接喂给 05-pcb 的放件逻辑。原 pcb.positions 要人手逐个填，
 *       换一块板就全部作废；这里用算法算出来。
 *
 * 固定件先占位；合法用户偏好优先保留。其它器件按共享角色和信号邻接目标，
 * 在板内进行有界搜索，每个候选与最终结果都检查间距和完整外廓。
 * 不用统一中心坐标或沿 X 推移兜底。只对算法估算板框允许最多四次扩框搜索。
 * 按位号估算的尺寸只用于初步规划，返回 ok 与明确几何范围，不能充当原生验收。
 *
 * 单位：mil（1mm≈39.3701）。板框缺省时按器件面积估算。
 */
import { autoSections } from './sch-layout.mjs';
import {classifyCircuit,netRole} from '../workflow/lib/component-roles.mjs';
import {placementPolicy,boundedPlacementStep,geometryBox,evaluatePlacement,placementConflict,sharesPlacementFace,boxInside} from '../workflow/lib/placement-geometry.mjs';
import {placementIntentPolicy,evaluatePlacementIntent,regionPlacementSamples,auditPlacementIntent} from '../workflow/lib/placement-intent.mjs';

const MIL = 39.3701;
const mm = (v) => Math.round(v * MIL);
const isConnector = (ref) => /^(J|P|USB|CON|CN|H|HDR|SW)\d+$/i.test(ref);
const isCrystal = (ref) => /^(X|Y|XTAL)\d+$/i.test(ref);

/** 器件占位尺寸（mil）。有真实封装就用真实的，否则按位号类型粗估。 */
export function estimateSize(ref, fp) {
  if(fp&&(fp.w!=null||fp.h!=null)){
    if(!Number.isFinite(fp.w)||!Number.isFinite(fp.h)||fp.w<=0||fp.h<=0)throw Error('封装尺寸必须为正数 mil: '+ref);
    return {w:fp.w,h:fp.h};
  }
  if (/^U\d+$/.test(ref)) return { w: mm(9), h: mm(9) };
  if (isConnector(ref)) return { w: mm(8), h: mm(6) };
  if (isCrystal(ref)) return { w: mm(5), h: mm(4) };
  if (/^L\d+$/.test(ref)) return { w: mm(3), h: mm(3) };
  if (/^D\d+$/.test(ref)) return { w: mm(2), h: mm(1.5) };
  if (/^(R|C)\d+$/.test(ref)) return { w: mm(1.6), h: mm(0.8) };
  return { w: mm(2), h: mm(1.5) };
}

/** 兼容包装：按共享网络角色推断服务 IC，不能唯一确定时返回 null。 */
export function serviceOf(ref,nets,refs){
  const roles=classifyCircuit({components:refs.map(ref=>({ref})),nets});
  return roles.byRef.get(ref)?.servedBy?.ref||null;
}

/** PCB 版分块：去耦件先按服务 IC 归位，再补 sch-layout 的自动分块。 */
export function placeBlocks({ comps, nets }) {
  const refs = comps.map((c) => c.ref);
  const sections = autoSections({ comps, nets });
  const sectionOf = new Map();
  sections.forEach((s, i) => s.refs.forEach((r) => sectionOf.set(r, i)));
  const buckets = sections.map((s) => ({ title: s.title, refs: [...s.refs] }));
  const roles=classifyCircuit({components:comps,nets});
  for (const ref of refs) {
    const host = roles.byRef.get(ref)?.servedBy?.ref;
    if (!host || !sectionOf.has(host) || sectionOf.get(host) === sectionOf.get(ref)) continue;
    for (const b of buckets) { const i = b.refs.indexOf(ref); if (i >= 0) { b.refs.splice(i, 1); break; } }
    buckets[sectionOf.get(host)].refs.push(ref);
  }
  return buckets.filter((b) => b.refs.length);
}

/**
 * 板框估算：按【功能分块的实际铺开尺寸】定，而不是对总面积开方。
 *
 * 为什么（2026-10-20 实测）：面积开方会把长条形器件组合挤成正方形。地阔星 35 器件
 * （含 2 个 1x20P 排针、1 个 16P Type-C）开方得 45×45mm，但功能块铺开后是明显的长条形，
 * 剩余布线通道被挤没 → 原生 autoRouting 10 分钟布不出线（35 器件 / 112 焊盘 / 0 走线）。
 * 参考工程真板框 53×23mm，也印证"该长则长"。
 *
 * 做法（全部由算法算出，不含任何具体工程的位号或坐标）：
 *   ① 复用与布局相同的功能分块 placeBlocks；
 *   ② 每块做紧致行排得到块的占位盒；
 *   ③ 把块盒子按"面积大者优先、行式排布"铺开，目标长宽比 1.4:1；
 *   ④ 外框加边距与布线通道余量。
 * 放不下时 autoPlace 还会自动扩框重试（见文件末尾入口），两级保障。
 */
export function estimateOutline({ comps, footprints = {}, nets = [] }) {
  const refs = comps.map((c) => c.ref);
  const size = new Map(refs.map((r) => [r, estimateSize(r, footprints[r])]));
  const step = mm(5);
  const ceilStep = (v) => Math.max(mm(30), Math.ceil(v / step) * step);
  const margin = mm(2);
  const gap = mm(1.2), blockGap = mm(4);

  let totalArea = 0, maxSide = 0;
  for (const r of refs) { const z = size.get(r); totalArea += z.w * z.h; maxSide = Math.max(maxSide, z.w, z.h); }

  /* 没有网表信息时无法分块 → 退回保守开方（再留通道余量） */
  if (!nets.length || !refs.length) {
    const need = Math.max(Math.sqrt(Math.max(totalArea, 1) * 4), maxSide * 3);
    const side = ceilStep(need * 1.6);
    return { minX: 0, minY: 0, maxX: side, maxY: side };
  }

  /* ① 功能分块 → ② 每块紧致行排得到占位盒 */
  const blocks = placeBlocks({ comps, nets });
  const boxes = blocks.map((b) => {
    const shelf = shelfPack(b.refs, size, Math.max(mm(40), Math.sqrt(Math.max(totalArea, 1)) * 1.6), gap);
    return { w: Math.max(shelf.w, mm(4)), h: Math.max(shelf.h, mm(4)) };
  }).sort((a, b) => (b.w * b.h) - (a.w * a.h));

  /* ③ 行式铺开：目标长宽比 1.4:1，逐块换行 */
  const boxArea = boxes.reduce((t, b) => t + (b.w + blockGap) * (b.h + blockGap), 0);
  const targetW = Math.max(maxSide * 2, Math.sqrt(boxArea * 1.4));
  let rowW = 0, rowH = 0, usedW = 0, usedH = 0;
  for (const b of boxes) {
    if (rowW > 0 && rowW + b.w + blockGap > targetW) {
      usedW = Math.max(usedW, rowW - blockGap); usedH += rowH + blockGap;
      rowW = 0; rowH = 0;
    }
    rowW += b.w + blockGap; rowH = Math.max(rowH, b.h);
  }
  usedW = Math.max(usedW, rowW - blockGap); usedH += rowH;

  /* ④ 外框：块铺开尺寸 + 双边边距 + 布线通道余量 */
  const w = ceilStep((usedW + margin * 2) * 1.35);
  const h = ceilStep((usedH + margin * 2) * 1.35);
  return { minX: 0, minY: 0, maxX: w, maxY: h };
}

/** 紧致行排：大件在前，超宽换行；返回行与整体尺寸。 */
function shelfPack(refs, size, maxWidth, gap) {
  const sorted = refs.slice().sort((a, b) => size.get(b).h - size.get(a).h);
  const rows = [];
  let cur = { refs: [], w: 0, h: 0 };
  for (const r of sorted) {
    const s = size.get(r);
    if (cur.refs.length && cur.w + s.w + gap > maxWidth) { rows.push(cur); cur = { refs: [], w: 0, h: 0 }; }
    cur.refs.push(r); cur.w += s.w + gap; cur.h = Math.max(cur.h, s.h);
  }
  if (cur.refs.length) rows.push(cur);
  const w = rows.reduce((m, r) => Math.max(m, r.w - gap), 0);
  const h = rows.reduce((a, r) => a + r.h, 0) + gap * Math.max(0, rows.length - 1);
  return { rows, w, h };
}

/** Bounded packing of planning envelopes. Never use estimated sizes as native proof. */
function packingAttempt({comps,nets=[],footprints={},outline,options={},fixedPositions={},preferredPositions={},rotations={},componentLayers={},pcb={}}){
  const policy=placementPolicy({componentGapMil:options.gap??pcb.componentGapMil,edgeClearanceMil:options.margin??pcb.edgeClearanceMil});
  const grid=options.grid??pcb.placementGridMil??40;
  if(!Number.isFinite(grid)||grid<=0)throw Error('布局网格必须为正数 mil');
  const refs=comps.map(c=>c.ref),conflicts=[],outside=[],adjustments=[],placed=new Map();
  const intentPolicy=placementIntentPolicy(pcb,refs);
  const board={x0:outline.minX,x1:outline.maxX,y0:outline.minY,y1:outline.maxY};
  const roles=classifyCircuit({components:comps,nets,pcb});
  const pinCount=new Map(refs.map(ref=>[ref,new Set(nets.flatMap(n=>(n.pins||[]).filter(k=>k.slice(0,k.lastIndexOf('.'))===ref))).size]));
  const nodes=new Map(comps.map(c=>{
    const fp=footprints[c.ref],size=estimateSize(c.ref,fp),local=fp?.local||{x0:-size.w/2,x1:size.w/2,y0:-size.h/2,y1:size.h/2};
    const points=[[local.x0,local.y0],[local.x0,local.y1],[local.x1,local.y1],[local.x1,local.y0]];
    const n={ref:c.ref,rotation:rotations[c.ref]??0,layer:componentLayers[c.ref]??fp?.layer??1,through:fp?.through===true,
      geometry:{points,marginMil:0,source:'planning-envelope'},estimated:!(fp&&((fp.w>0&&fp.h>0)||fp.local)),area:size.w*size.h};
    if(!geometryBox(n.geometry,{x:0,y:0,rotation:n.rotation,layer:n.layer}))throw Error('器件尺寸或姿态无效: '+c.ref);
    return [c.ref,n];
  }));
  const pose=(n,p)=>({x:p[0],y:p[1],rotation:n.rotation,layer:n.layer});
  const evaluate=(n,p)=>{const result=evaluatePlacement([...placed.values()],n,pose(n,p),board,policy);
    const intent=evaluatePlacementIntent(intentPolicy,{...n,box:result.box});return {...result,ok:result.ok&&intent.ok,intent};};
  const put=(n,p,reason)=>{const result=evaluate(n,p);if(!result.ok)return result;placed.set(n.ref,{...n,...pose(n,p),box:result.box,reason});return result;};
  for(const [ref,p] of Object.entries(fixedPositions)){
    const n=nodes.get(ref);if(!n||!Array.isArray(p)||p.length!==2||!p.every(Number.isFinite))throw Error('固定坐标无效: '+ref);
    const check=put(n,p,'mechanical-fixed');if(!check.ok){conflicts.push({ref,reason:'FIXED_PLACEMENT_CONFLICT',conflicts:check.conflicts,intent:check.intent.violations});if(check.insetMil===null||check.insetMil<policy.edgeClearanceMil)outside.push(ref);}
  }
  for(const [ref,p] of Object.entries(preferredPositions).sort(([a],[b])=>a.localeCompare(b))){
    if(placed.has(ref)||fixedPositions[ref])continue;
    const n=nodes.get(ref);if(!n||!Array.isArray(p)||p.length!==2||!p.every(Number.isFinite))throw Error('偏好坐标无效: '+ref);
    if(!put(n,p,'user-preferred').ok)adjustments.push({ref,requested:p,reason:'PREFERENCE_CONFLICT_SEARCH_REQUIRED'});
  }
  const center=[(board.x0+board.x1)/2,(board.y0+board.y1)/2],cols=Math.max(1,Math.ceil(Math.sqrt(refs.length))),rows=Math.ceil(refs.length/cols);
  const targetFor=(n,index)=>{
    if(preferredPositions[n.ref])return preferredPositions[n.ref];
    const role=roles.byRef.get(n.ref),host=role?.servedBy&&placed.get(role.servedBy.ref);
    if(host)return [host.x,host.y];
    const neighbors=[];
    for(const net of nets){if(!['signal','clock'].includes(netRole(net.name,pcb))||!(net.pins||[]).some(k=>k.startsWith(n.ref+'.')))continue;
      for(const k of net.pins){const q=placed.get(k.slice(0,k.lastIndexOf('.')));if(q)neighbors.push({q,weight:1/Math.max(1,net.pins.length-1)});}}
    if(neighbors.length){const total=neighbors.reduce((s,x)=>s+x.weight,0);return [neighbors.reduce((s,x)=>s+x.q.x*x.weight,0)/total,neighbors.reduce((s,x)=>s+x.q.y*x.weight,0)/total];}
    if(role?.role==='ic'&&!placed.size)return center;
    return [board.x0+(index%cols+.5)*(board.x1-board.x0)/cols,board.y0+(Math.floor(index/cols)+.5)*(board.y1-board.y0)/rows];
  };
  const ordered=[...nodes.values()].filter(n=>!placed.has(n.ref)&&!fixedPositions[n.ref]).sort((a,b)=>
    Number(roles.byRef.get(b.ref)?.role==='connector')-Number(roles.byRef.get(a.ref)?.role==='connector')
    ||(pinCount.get(b.ref)-pinCount.get(a.ref))||b.area-a.area||a.ref.localeCompare(b.ref));
  const attempted=[];
  if(!conflicts.length)for(const n of ordered){
    const target=targetFor(n,refs.indexOf(n.ref)),local=geometryBox(n.geometry,{x:0,y:0,rotation:n.rotation,layer:n.layer});
    const x0=board.x0+policy.edgeClearanceMil-local.x0,x1=board.x1-policy.edgeClearanceMil-local.x1,y0=board.y0+policy.edgeClearanceMil-local.y0,y1=board.y1-policy.edgeClearanceMil-local.y1;
    if(x1<x0||y1<y0){conflicts.push({ref:n.ref,reason:'SINGLE_ENVELOPE_EXCEEDS_BOARD'});continue;}
    const step=boundedPlacementStep(grid,x1-x0,y1-y0);
    const candidates=[],seen=new Set(),push=(x,y)=>{if(x<x0-1e-8||x>x1+1e-8||y<y0-1e-8||y>y1+1e-8)return;const key=x+':'+y;if(seen.has(key))return;seen.add(key);const intent=evaluatePlacementIntent(intentPolicy,{...n,box:geometryBox(n.geometry,pose(n,[x,y]))});candidates.push({p:[x,y],d:(x-target[0])**2+(y-target[1])**2+intent.costMil2});};
    push(target[0],target[1]);for(const x of [x0,x1])for(const y of [y0,y1])push(x,y);
    for(const p of regionPlacementSamples(intentPolicy,n.ref,local))push(p.x,p.y);
    for(const other of placed.values())for(const x of [other.box.x0-policy.componentGapMil-local.x1,other.box.x1+policy.componentGapMil-local.x0,target[0]])for(const y of [other.box.y0-policy.componentGapMil-local.y1,other.box.y1+policy.componentGapMil-local.y0,target[1]])push(x,y);
    for(let x=Math.ceil(x0/step)*step;x<=x1+1e-8;x+=step)for(let y=Math.ceil(y0/step)*step;y<=y1+1e-8;y+=step)push(x,y);
    candidates.sort((a,b)=>a.d-b.d||a.p[0]-b.p[0]||a.p[1]-b.p[1]);let found;
    for(const c of candidates)if(put(n,c.p,'bounded-functional-search').ok){found=c.p;break;}
    attempted.push({ref:n.ref,candidates:candidates.length,gridMil:step});
    if(!found)conflicts.push({ref:n.ref,reason:'BOUNDED_SEARCH_EXHAUSTED'});
    else{const a=adjustments.find(a=>a.ref===n.ref);if(a)a.actual=found;}
  }
  const positions=new Map([...placed].map(([ref,n])=>[ref,[n.x,n.y]])),remaining=[];
  for(const n of placed.values()){if(!boxInside(board,n.box,policy.edgeClearanceMil))outside.push(n.ref);for(const o of placed.values())if(n.ref<o.ref&&sharesPlacementFace(n,o)&&placementConflict(n.box,o.box,policy.componentGapMil))remaining.push([n.ref,o.ref]);}
  const unplacedRefs=refs.filter(ref=>!positions.has(ref)),decaps=roles.roles.filter(r=>r.role==='decoupling');
  const placementIntent=auditPlacementIntent(intentPolicy,[...placed.values()]);
  return {ok:!conflicts.length&&!remaining.length&&!outside.length&&!unplacedRefs.length&&placementIntent.ok,positions,outline:{...outline},blocks:placeBlocks({comps,nets}),
    diagnostics:{components:refs.length,blocks:placeBlocks({comps,nets}).length,decapTotal:decaps.length,decapAttached:decaps.filter(r=>positions.has(r.ref)&&positions.has(r.servedBy?.ref)).length,
      grid,policy,placementIntent,residualOverlaps:remaining.length,conflicts,remainingConflicts:remaining,outside:[...new Set(outside)],unplacedRefs,adjustments,attempted,
      geometryScope:[...nodes.values()].some(n=>n.estimated)?'ESTIMATED_NOT_VERIFIED':'SUPPLIED_DIMENSIONS_PLANNING_ONLY',estimatedRefs:[...nodes.values()].filter(n=>n.estimated).map(n=>n.ref)}};
}
/** Fixed frames never grow. Estimated frames get at most four bounded attempts. */
export function autoPlace(args){
  const {comps,nets=[],footprints={},options={},outline}=args;
  if(!Array.isArray(comps)||!comps.length||new Set(comps.map(c=>c.ref)).size!==comps.length)throw Error('布局要求非空且位号唯一的器件集合');
  let current=outline?{...outline}:estimateOutline({comps,nets,footprints});
  if(!['minX','maxX','minY','maxY'].every(k=>Number.isFinite(current[k]))||current.minX>=current.maxX||current.minY>=current.maxY)throw Error('无效或退化PCB板框');
  const maxTries=outline&&!options.allowOutlineGrow?1:4;let best;
  for(let i=0;i<maxTries;i++){
    const result=packingAttempt({...args,outline:current});result.outlineTries=i+1;
    if(!best||result.positions.size>best.positions.size||result.ok)best=result;
    if(result.ok)break;
    const x=(current.minX+current.maxX)/2,y=(current.minY+current.maxY)/2,w=(current.maxX-current.minX)*1.25,h=(current.maxY-current.minY)*1.25;
    current={minX:x-w/2,maxX:x+w/2,minY:y-h/2,maxY:y+h/2};
  }
  best.diagnostics.outlineTries=best.outlineTries;best.diagnostics.outlineExpanded=best.outlineTries>1;
  return best;
}
