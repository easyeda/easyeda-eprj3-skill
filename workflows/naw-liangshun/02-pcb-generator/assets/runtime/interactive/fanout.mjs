/** The incremental gate uses the same native-pad exit plan as final project verification. */
import {planPlacementEscapes} from '../scripts/pcb-placement-escapes.mjs';
import {verifyFanoutLines,requiredFanoutParts,fanoutInwardBranches} from '../scripts/pcb-outward-fanout.mjs';
import {groundLandingHaloFits} from '../scripts/pcb-ground-access.mjs';
import {pcbRules} from '../scripts/pcb-rules.mjs';
import {segmentSegmentDistance,pointSegmentDistance} from './geometry.mjs';
import {sha256,stableStringify} from './protocol.mjs';
import {nativeMechanicalGeometry,transformMechanicalShape} from '../workflow/lib/native-mechanical-geometry.mjs';
import {mechanicalTransform} from '../workflow/lib/edge-mount-allowances.mjs';
import {nativeFootprintFor} from '../workflow/lib/native-mechanical-geometry.mjs';
import {nativeFootprintOrigin,footprintLocalPoint} from '../scripts/pcb-footprint-origin.mjs';
import {nativeRectangularCopperKeepout} from '../scripts/pcb-footprint-boundary.mjs';

const computeLayoutKey = board => sha256(stableStringify({outline:board.outline,copperLayers:board.copperLayers,
  components:(board.components||[]).map(c=>({ref:c.ref,x:c.x,y:c.y,rotationDeg:c.rotationDeg,layerId:c.layerId,pads:c.pads}))}));
/* 每次准入检查都要核对布局绑定；整板 stableStringify+sha256 约 3ms，是单次检查的主要耗时。
   只在离线规划的同步调用内缓存（withLayoutKeyCache），调用结束即丢弃：
   规划期间虚拟板只叠加铜箔、共享同一 components 数组，不修改器件和焊盘。
   执行器的写前检查不在缓存范围内，每次都重新计算。 */
let layoutKeyCache = null;
const layoutKey = board => {
  const comps = board.components;
  if (!layoutKeyCache || !comps || typeof comps !== 'object') return computeLayoutKey(board);
  const hit = layoutKeyCache.get(comps);
  if (hit && hit.outline === board.outline && hit.copperLayers === board.copperLayers) return hit.key;
  const key = computeLayoutKey(board);
  layoutKeyCache.set(comps, { key, outline: board.outline, copperLayers: board.copperLayers });
  return key;
};
/** 仅供同步离线规划使用；fn 内不得修改器件或焊盘。嵌套调用共用外层缓存。 */
export function withLayoutKeyCache(fn) {
  if (layoutKeyCache) return fn();
  layoutKeyCache = new WeakMap();
  try {
    const r = fn();
    if (r && typeof r.then === 'function') throw new Error('withLayoutKeyCache 只接受同步规划函数');
    return r;
  } finally { layoutKeyCache = null; }
}
const nativeLines = board => (board.lines||[]).map(l=>({...l,layer:l.layerId,w:l.widthMil}));
export const needsNativeHoleBinding=board=>!!board.readIntegrity||(board.components||[]).some(c=>(c.pads||[]).some(p=>p.through===true||p.layerId===12));

/** raw must have passed readBoundNative against this board at the caller. No API size estimation. */
export function bindFanoutRules(board,rules,raw,circuit) {
  if(!rules.signalFanout&&!rules.groundAccess&&!needsNativeHoleBinding(board))return rules;
  const prepared=rules.signalFanout||rules.groundAccess
    ?planPlacementEscapes(raw,{...circuit,pcb:{...circuit.pcb,groundAccess:rules.groundAccess}}):{ok:true};
  return {...rules,fanoutBinding:{layoutKey:layoutKey(board),optionsKey:stableStringify({signalFanout:rules.signalFanout,groundAccess:rules.groundAccess,groundPour:rules.groundPour}),
    projectOptionsKey:stableStringify(circuit.pcb),
    nativePads:structuredClone(raw.pads),
    nativeHoleGeometry:nativeHoleGeometry(raw,board.footprintBoundaries),
    ok:prepared.ok,plan:prepared.report?.outwardFanout??null,
    groundAccessPlan:prepared.report?.groundAccess||null,
    reason:prepared.ok?null:prepared.reason||prepared.error||'声明的出口或接入计划不可实现'}};
}

function nativeHoleGeometry(raw,boundaries) {
  const docs=raw.docs?.filter(doc=>doc.docType==='PCB');
  if(docs?.length!==1)return {supported:false,reason:'Missing unique source PCB for through-hole geometry'};
  if(docs[0].recs.some(record=>['HOLE','PAD'].includes(record.type)))return {supported:false,reason:'Independent native hole/pad primitives are not supported'};
  const holes=[],obstacles=[];
  for(const component of docs[0].recs.filter(record=>record.type==='COMPONENT')) {
    const mechanical=nativeMechanicalGeometry(raw,component),body=component.body;
    const footprint=nativeFootprintFor(raw,component).footprint;
    if(!footprint)return {supported:false,reason:'Unique native footprint unavailable'};
    const origin=nativeFootprintOrigin(footprint);
    if(!mechanical.complete) {
      if(!mechanical.unsupported?.length)return {supported:false,reason:mechanical.reason||'Incomplete native mechanical geometry'};
      for(const item of mechanical.unsupported) {
        const record=footprint.recs.find(r=>r.type===item.type&&r.id===item.id),p=record?.body,paths=p?.path;
        if(record?.type==='REGION'){
          try{
            const keepout=nativeRectangularCopperKeepout(record,component,point=>mechanicalTransform(footprintLocalPoint(point,origin),
              {x:body.x,y:body.y,rotation:body.angle??0,layer:body.layerId}));
            if(!boundaries?.ok||!boundaries.copperKeepouts?.some(k=>stableStringify(k)===stableStringify(keepout)))
              throw Error('Footprint keepout is not bound to the live board');
            continue;
          }catch(error){return {supported:false,reason:error.message,ref:mechanical.ref,primitive:item};}
        }
        const circle=Array.isArray(paths)&&paths[0]==='CIRCLE'?paths:
          Array.isArray(paths)&&paths.length===1?paths[0]:null;
        // MULTI fills may represent holes or copper: exclude the entire disk on every layer.
        if(record?.type!=='FILL'||p.layerId!==12||p.fillStyle!=='SOLID'||p.netName!==''
          ||p.isBridgingCopper!==false||!Array.isArray(p.networkList)||p.networkList.length
          ||!Array.isArray(p.refs)||p.refs.length||!Number.isFinite(p.width)||p.width<0
          ||!Array.isArray(circle)||circle.length!==4||circle[0]!=='CIRCLE'
          ||!circle.slice(1).every(Number.isFinite)||circle[3]<=0)
          return {supported:false,reason:'Unsupported footprint primitive in source hole binding',ref:mechanical.ref,primitive:item};
        const shape=transformMechanicalShape({kind:'circle',center:footprintLocalPoint(circle.slice(1,3),origin),radiusMil:circle[3]+p.width/2},
          {x:body.x,y:body.y,rotation:body.angle??0,layer:body.layerId});
        const obstacle={...shape,id:String(component.id)+String(record.id),ref:mechanical.ref,
          source:'native-MULTI-FILL-conservative-disk',scope:'material and copper excluded; drill/plating meaning not verified'};
        obstacles.push(obstacle);holes.push(obstacle);
      }
    }
    if(![body.x,body.y,body.angle??0].every(Number.isFinite)||![1,2].includes(body.layerId))return {supported:false,reason:'Incomplete source component pose'};
    for(const pad of mechanical.nativePadRecords) {
      const hole=pad.hole;
      if(hole===null||hole?.width===0&&hole?.height===0)continue;
      if(!hole||!['ROUND','SLOT'].includes(hole.holeType)
        ||![pad.centerX,pad.centerY,pad.padOffsetX,pad.padOffsetY,hole.width,hole.height].every(Number.isFinite)
        ||hole.width<=0||hole.height<=0||typeof pad.plated!=='boolean')return {supported:false,reason:'Unsupported or incomplete source hole envelope'};
      // Enclose every slot orientation and offset frame; no exact slot direction is claimed.
      const envelope={id:pad.id,kind:'circle',center:footprintLocalPoint([pad.centerX,pad.centerY],origin),
        radiusMil:Math.max(hole.width,hole.height)/2+Math.hypot(pad.padOffsetX,pad.padOffsetY)};
      const shape=transformMechanicalShape(envelope,{x:body.x,y:body.y,rotation:body.angle??0,layer:body.layerId});
      if(shape?.status==='NOT_VERIFIED')return {supported:false,reason:shape.reason};
      holes.push({...shape,id:String(body.id||component.id)+String(pad.id),ref:body.attrs?.Designator,padNumber:String(pad.num),
        sourceHoleType:hole.holeType,sourceDimensionsMil:{width:hole.width,height:hole.height},
        source:'native-source-mil-conservative-circumscribed-circle',scope:'clearance outside envelope; exact slot orientation not verified'});
    }
  }
  return {supported:true,holes,obstacles,source:'readBoundNative-source-mil-conservative-drill-envelope',
    scope:'ROUND/SLOT circumscribed circles including full offset magnitude; no exact slot geometry acceptance'};
}

/** Source hole dimensions are mil; raw IPCB pad hole arrays are deliberately not reinterpreted. */
export function boundNativeHoleGeometry(board,rules) {
  const binding=rules.fanoutBinding;
  return binding?.layoutKey===layoutKey(board)?binding.nativeHoleGeometry:null;
}

export function fanoutProgress(board,rules,net) {
  if(!rules.signalFanout&&!rules.groundAccess)return {enabled:false,ok:true,missing:[],stems:[]};
  const b=rules.fanoutBinding;
  if(!b?.ok||rules.signalFanout&&!b.plan?.enabled||b.layoutKey!==layoutKey(board)||b.optionsKey!==stableStringify({signalFanout:rules.signalFanout,groundAccess:rules.groundAccess,groundPour:rules.groundPour}))
    return {enabled:true,ok:false,missing:[],stems:[],reason:b?.reason||'缺少与当前实际原生焊盘、布局及工程选项绑定的出口计划'};
  // Coverage is net-local; reservations below still protect every declared stem.
  if(!rules.signalFanout)return {enabled:true,ok:true,missing:[],stems:[],signature:b.groundAccessPlan?.signature||null,groundAccess:b.groundAccessPlan};
  const selected={...b.plan,stems:b.plan.stems.filter(s=>s.parts.some(l=>l.net===net))};
  const proof=verifyFanoutLines(selected,nativeLines(board).filter(l=>l.net===net),(board.vias||[]).filter(v=>v.net===net));
  const stems=b.plan.stems.map(stem=>{
    const c=proof.checks.find(c=>c.pad===stem.pad&&c.ok);
    if(!c||stem.parts.length!==1)return stem;
    const l=stem.parts[0],length=Math.hypot(l.x2-l.x1,l.y2-l.y1),t=c.coveredMil/length;
    return {...stem,exit:[l.x1+(l.x2-l.x1)*t,l.y1+(l.y2-l.y1)*t]};
  });
  return {enabled:true,ok:true,signature:b.plan.signature,stems,
    missing:proof.checks.filter(c=>!c.ok&&c.net===net).map(c=>({...c,stem:b.plan.stems.find(s=>s.pad===c.pad)}))};
}

/** Missing exits may be drawn one command at a time. Turning/layer changes wait for actual coverage. */
function groundReservationChecks(board,object,rules,{via=false}={}) {
  if(!rules.groundAccess)return [];
  const plan=rules.fanoutBinding?.groundAccessPlan;
  if(!rules.fanoutBinding?.ok||!plan?.enabled)return [{rule:'GROUND_ACCESS_RESERVATION',status:'FAIL',reason:rules.fanoutBinding?.reason||'缺少与当前布局绑定的地接入计划'}];
  const checks=[{rule:'GROUND_ACCESS_RESERVATION_PLAN',status:'PASS',signature:plan.signature}],conflicts=[];
  for(const stem of plan.access||[])for(const l of stem.parts||[]){
    if(l.net===object.net)continue;
    if(via){
      // Through vias occupy every copper layer, including when layerId is absent.
      const d=pointSegmentDistance(object.x,object.y,l.x1,l.y1,l.x2,l.y2)-object.diameterMil/2-l.w/2;
      if(d+1e-6<rules.clearanceMil)conflicts.push({pad:stem.pad,net:l.net,layer:l.layer,gapMil:d,requiredMil:rules.clearanceMil});
    }else{
      if(l.layer!==Number(object.layerId))continue;
      const d=segmentSegmentDistance(object,l)-object.widthMil/2-l.w/2;
      if(d+1e-6<rules.clearanceMil)conflicts.push({pad:stem.pad,net:l.net,layer:l.layer,gapMil:d,requiredMil:rules.clearanceMil});
    }
  }
  // The reserved plated landing is wider than its corridor and spans all layers.
  for(const v of plan.vias||[]){
    if(v.net===object.net)continue;
    const d=via?Math.hypot(object.x-v.x,object.y-v.y)-object.diameterMil/2-v.diameter/2
      :pointSegmentDistance(v.x,v.y,object.x1,object.y1,object.x2,object.y2)-object.widthMil/2-v.diameter/2;
    if(d+1e-6<rules.clearanceMil)conflicts.push({kind:'via',net:v.net,x:v.x,y:v.y,gapMil:d,requiredMil:rules.clearanceMil});
  }
  const width=plan.options.widthMil,affected=(plan.access||[]).filter(a=>{
    const v=a.via;if(v.net===object.net)return false;
    const d=via?Math.hypot(object.x-v.x,object.y-v.y)-object.diameterMil/2-v.diameter/2-width
      :pointSegmentDistance(v.x,v.y,object.x1,object.y1,object.x2,object.y2)-object.widthMil/2-v.diameter/2-width;
    return d<(via?pcbRules.planeVia:pcbRules.planeTrack)+.1;
  });
  if(affected.length){
    const nativePads=rules.fanoutBinding.nativePads;
    if(!Array.isArray(nativePads))conflicts.push({kind:'landing',reason:'MISSING_NATIVE_PAD_BINDING'});
    else{
      const ctx={outline:board.outline,footprintBoundaries:board.footprintBoundaries,
        copperLayers:Array.isArray(board.copperLayers)?board.copperLayers.length:board.copperLayers,
        groundLayer:rules.groundPour?.layers?.includes(15)?15:rules.groundPour?.layers?.[0]??15,
        pads:nativePads.map(p=>({...p,x:p.rx??p.x,y:p.ry??p.y})),lines:nativeLines(board),
        vias:(board.vias||[]).map(v=>({...v,diameter:v.diameterMil,holeDiameter:v.holeMil}))};
      const after=via?{...ctx,vias:[...ctx.vias,{...object,diameter:object.diameterMil,holeDiameter:object.holeMil}]}
        :{...ctx,lines:[...ctx.lines,{...object,layer:Number(object.layerId),w:object.widthMil}]};
      // A signal may consume a layer, but must retain the last usable pour landing.
      // Only new objects touching a landing are checked, including already blocked ones.
      for(const a of affected)if(!groundLandingHaloFits(a.via,width,after))
        conflicts.push({kind:'landing',pad:a.pad,net:a.via.net,x:a.via.x,y:a.via.y,reason:'GROUND_VIA_LANDING_BLOCKED'});
    }
  }
  checks.push({rule:'GROUND_ACCESS_RESERVATION',status:conflicts.length?'FAIL':'PASS',conflicts,
    message:conflicts.length?'动作侵占已绑定的地接入通道、孔体或最后可铺铜落点；预留不是普通地线连接':undefined});
  return checks;
}

export function fanoutChecks(board,object,rules,{via=false}={}) {
  const p=fanoutProgress(board,rules,object.net);
  if(!p.enabled)return [];
  const checks=[{rule:'OUTWARD_FANOUT_PLAN',status:p.ok?'PASS':'FAIL',signature:p.signature,reason:p.reason}];
  if(!p.ok)return checks;
  const tol=.15;
  const onStem=l=>{
    if(Number(object.layerId)!==l.layer||object.widthMil<l.w-.005)return false;
    const length=Math.hypot(l.x2-l.x1,l.y2-l.y1),dx=(l.x2-l.x1)/length,dy=(l.y2-l.y1)/length;
    return [[object.x1,object.y1],[object.x2,object.y2]].every(([x,y])=>{
      const t=(x-l.x1)*dx+(y-l.y1)*dy,offset=Math.abs((x-l.x1)*dy-(y-l.y1)*dx);
      return t>=-tol&&t<=length+tol&&offset<=tol;
    });
  };
  const progressing=!p.missing.length||!via&&p.missing.some(c=>c.stem.parts.some(onStem));
  checks.push({rule:'OUTWARD_FANOUT_SEQUENCE',status:progressing?'PASS':'FAIL',missing:p.missing,
    message:progressing?undefined:'先按工程计划补齐同层向外出口，再转弯或换层；短引线不代表出口完成'});
  if(rules.signalFanout){
    const selected={...rules.fanoutBinding.plan,stems:p.stems.filter(s=>s.net===object.net)};
    const lines=nativeLines(board).filter(l=>l.net===object.net);
    const vias=(board.vias||[]).filter(v=>v.net===object.net);
    if(via)vias.push(object);else lines.push({...object,layer:Number(object.layerId),w:object.widthMil});
    const premature=verifyFanoutLines(selected,lines,vias).checks.filter(c=>c.earlyBranches?.length);
    checks.push({rule:'OUTWARD_FANOUT_EARLY_BRANCH',status:premature.length?'FAIL':'PASS',conflicts:premature,
      message:premature.length?'Early branch or layer change within the minimum outward distance':undefined});
    const inward=selected.stems.flatMap(stem=>fanoutInwardBranches(stem,via?[]:[object],via?[object]:[])
      .map(conflict=>({...conflict,pad:stem.pad})));
    checks.push({rule:'OUTWARD_FANOUT_INWARD_REENTRY',status:inward.length?'FAIL':'PASS',conflicts:inward,
      message:inward.length?'Declared outward signal must not return through the core pad-center interior':undefined});
  }
  const conflicts=[];
  for(const stem of p.stems)for(const l of requiredFanoutParts(rules.fanoutBinding.plan,stem)){
    if(l.net===object.net||!via&&l.layer!==Number(object.layerId))continue;
    const d=via?pointSegmentDistance(object.x,object.y,l.x1,l.y1,l.x2,l.y2)-object.diameterMil/2-l.w/2
      :segmentSegmentDistance(object,l)-object.widthMil/2-l.w/2;
    if(d+1e-6<rules.clearanceMil)conflicts.push({pad:stem.pad,net:l.net,layer:l.layer,gapMil:d,requiredMil:rules.clearanceMil});
  }
  checks.push({rule:'OUTWARD_FANOUT_RESERVATION',status:conflicts.length?'FAIL':'PASS',conflicts,
    message:conflicts.length?'动作侵占另一网络声明的出口；预留空间不是已连接铜箔':undefined});
  checks.push(...groundReservationChecks(board,object,rules,{via}));
  return checks;
}
