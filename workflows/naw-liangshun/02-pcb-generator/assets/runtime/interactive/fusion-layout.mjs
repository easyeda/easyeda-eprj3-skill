import { createRequire } from 'node:module';
import { checkPlacement } from './guard.mjs';
import { apiPlacementNode, moveApiPads } from '../workflow/lib/placement-geometry.mjs';
import { toLocal } from './geometry-convention.mjs';
import { DEFAULT_CONVENTION } from './relation-candidates.mjs';
import { parseSimpleOutline } from '../scripts/pcb-simple-outline.mjs';

const require = createRequire(import.meta.url);
const ctx = require('../liangshun/layout/core/ctx.js');
const geom = require('../liangshun/layout/core/geom.js');
const spec = require('../liangshun/layout/core/spec.js');
const engine = require('../liangshun/layout/algo/place.js');
const macro = require('../liangshun/layout/algo/macro_enum.js');
const need = (ok, message) => { if (!ok) throw Error(message); };
function jsonOnly(value, depth=0) {
  need(depth <= 16, 'Layout data nesting exceeds budget');
  if (value === null || ['string','boolean'].includes(typeof value)) return;
  if (typeof value === 'number') { need(Number.isFinite(value), 'Layout values must be finite'); return; }
  need(value && typeof value === 'object', 'Layout programs contain JSON data only');
  if (Array.isArray(value)) { need(value.length <= 1024, 'Layout array exceeds budget'); value.forEach(v=>jsonOnly(v,depth+1)); }
  else for (const [key,item] of Object.entries(value)) {
    need(!['__proto__','prototype','constructor'].includes(key), 'Unsafe layout property'); jsonOnly(item,depth+1);
  }
}
const extent = points => [Math.min(...points.map(p => p[0])), Math.min(...points.map(p => p[1])), Math.max(...points.map(p => p[0])), Math.max(...points.map(p => p[1]))];
const same = (c, p) => Math.hypot(c.x - p.x, c.y - p.y) < 1e-6
  && Math.abs((((c.rotationDeg - p.rotationDeg) % 360) + 540) % 360 - 180) < 1e-6 && c.layerId === p.layerId;

export function layoutModel(board,{raw,clearanceMil=6}={}) {
  need(Array.isArray(board.components) && board.components.length, 'board.components required');
  const outline = parseSimpleOutline(board.outline);
  need(outline.ok, 'Trusted simple board outline required: '+outline.reason);
  const b = outline.bbox, ring = outline.points.map(p=>[...p]);
  const nets = {};
  const comps = board.components.map(c => {
    const node = apiPlacementNode(c);
    need(node.geometry?.points?.length, 'Missing trusted geometry for ' + c.ref);
    const body = extent(node.geometry.points);
    const pose = {x:c.x,y:c.y,rotation:c.rotationDeg || 0,layer:c.layerId};
    const pads = c.pads.map((p,i) => {
      need([p.x,p.y,p.w ?? p.hw*2,p.h ?? p.hh*2].every(Number.isFinite), 'Missing pad geometry: ' + c.ref);
      const nativeShape=p.nativePadShape||p.nativeShape||p.pad?.shape;
      const w = p.w ?? p.hw*2, h = p.h ?? p.hh*2, type=nativeShape?.[0]||p.padType||p.shapeType||p.shape;
      need(['RECT','ELLIPSE','OBLONG','OVAL'].includes(type), 'Unsupported or unknown native pad shape for '+c.ref+'.'+p.padNumber);
      const angle=p.rotationDeg??p.ang??0, corners=[[-w/2,-h/2],[-w/2,h/2],[w/2,h/2],[w/2,-h/2]]
        .map(([x,y])=>({x:p.x+x*Math.cos(angle*Math.PI/180)-y*Math.sin(angle*Math.PI/180),y:p.y+x*Math.sin(angle*Math.PI/180)+y*Math.cos(angle*Math.PI/180)}))
        .map(q=>toLocal(q,pose,DEFAULT_CONVENTION));
      const xs=corners.map(q=>q.x),ys=corners.map(q=>q.y),x0=Math.min(...xs),x1=Math.max(...xs),y0=Math.min(...ys),y1=Math.max(...ys);
      const pad = {num:String(p.padNumber),eid:String(i),net:p.net || '',x:(x0+x1)/2,y:(y0+y1)/2,w:x1-x0,h:y1-y0,
        shape:type==='ELLIPSE'?'ELLIPSE':type==='OBLONG'||type==='OVAL'?'OBLONG':'RECT',box:[x0,y0,x1,y1],layer:p.through || p.layerId === 12 ? 12 : 1,
        hole:p.through || p.layerId === 12 ? [p.holeMil || 1,p.holeMil || 1] : null};
      if (pad.net) (nets[pad.net] ||= []).push({ref:c.ref,num:pad.num,eid:pad.eid});
      return pad;
    });
    return {ref:c.ref,layer:c.layerId,body,pads,footprint:c.footprint || c.ref,attributes:{Designator:c.ref}};
  });
  const fixed=[],refs=new Set(board.components.map(c=>c.ref));
  if(raw){
    need(raw.ok===true&&!raw.invalid?.length,'Native source records must be completely parsed before fusion layout');
    need(!(raw.unsupportedCopper||[]).length,'Unsupported native copper objects block fusion layout');
    for(const pad of raw.pads||[])if(!refs.has(pad.ref))fixed.push({kind:'PAD',name:'native-pad-'+pad.k,layer:pad.through?12:pad.layer,
      net:pad.net,x:pad.rx??pad.x,y:pad.ry??pad.y,w:pad.hw*2,h:pad.hh*2,hole:pad.through===true});
    for(const line of raw.lines||[])fixed.push({kind:'LINE',name:'native-line-'+line.id,id:line.id,layer:line.layer,net:line.net,
      width:line.w,clearanceMil,pts:[[line.x1,line.y1],[line.x2,line.y2]]});
    const pcbDoc=(raw.docs||[]).find(d=>d.docType==='PCB');
    for(const record of pcbDoc?.recs||[])if(record.type==='POLY'&&[3,4].includes(record.body?.layerId)){
      const path=record.body.path||[];
      need(path.every(value=>typeof value==='number'||value==='L'),'Unsupported board-level curved silk blocks fusion layout');
      const numbers=path.filter(Number.isFinite);if(numbers.length<4||numbers.length%2)continue;
      const xs=numbers.filter((_,i)=>i%2===0),ys=numbers.filter((_,i)=>i%2===1);
      fixed.push({kind:'POLY',name:'native-silk-'+record.id,layer:record.body.layerId,
        pts:xs.map((x,i)=>[x,ys[i]])});
    }
    for(const record of pcbDoc?.recs||[])if(record.type==='STRING'&&[3,4].includes(record.body?.layerId)){
      const b=record.body;
      need([b.x,b.y,b.size].every(Number.isFinite)&&typeof b.text==='string','Unsupported board-level silk text blocks fusion layout');
      fixed.push({kind:'STRING',name:'native-string-'+record.id,layer:b.layerId,id:record.id,x:b.x,y:b.y,text:b.text,size:b.size});
    }
  }
  return {comps,nets,fixed,
    outline:{ring,bbox:[b.x0,b.y0,b.x1,b.y1],closed:true},layers:[]};
}

export function planFusionLayout(board, request, rules, {coordSourceOf = () => null, raw} = {}) {
  need(request?.schema === 'pcb-fusion-layout/v1', 'Expected pcb-fusion-layout/v1');
  jsonOnly(request);
  need(Object.keys(request).every(k=>['schema','spec','operations','schematic','macro'].includes(k)), 'Unknown layout request field');
  need(Array.isArray(request.operations) && request.operations.length > 0 && request.operations.length <= 64, 'Need 1..64 explicit operations');
  need(request.operations.every(o => o && typeof o.reason === 'string' && o.reason.length >= 8
    && Array.isArray(o.refs) && o.refs.every(r=>typeof r==='string'&&r)
    && Array.isArray(o.args) && o.args.every(a=>typeof a!=='function')), 'Every operation needs explicit refs, data-only args, and a meaningful reason');
  const methods = new Set(['at','edge','edgeArray','near','under','chain','row','module','instance','reserve','channel','floorplan','rest']);
  need(request.operations.every(o => methods.has(o.op) && Array.isArray(o.args)
    && o.op!=='holes' && Object.keys(o).every(k=>['op','refs','args','reason'].includes(k))
    && o.args.every(a => a === null || ['string','number','boolean'].includes(typeof a)
      || Array.isArray(a) && a.every(v=>v===null||['string','number','boolean'].includes(typeof v))
      || a && typeof a==='object' && !Array.isArray(a) && Object.keys(a).every(k=>k!=='constructor'))),
    'Unknown operation, unsafe args, or implicit mechanical action');
  const model = layoutModel(board,{raw,clearanceMil:rules.clearanceMil});
  need(model.comps.length<=256 && model.outline.bbox[2]-model.outline.bbox[0]<=20000
    && model.outline.bbox[3]-model.outline.bbox[1]<=20000, 'Legacy layout search budget exceeded');
  const conf = structuredClone(request.spec || {});
  need(conf.diff_pairs !== 'auto', 'Differential pairing must be explicit');
  const surfaces=['under','chain','row','edge','edgeArray','near','at','floorplan','rest'];
  for(const op of request.operations) if(surfaces.includes(op.op)){
    const refs=op.refs;
    if(op.op==='edge'||op.op==='edgeArray')need(refs.every(ref=>Object.hasOwn(Object.fromEntries((conf.edge_parts||[]).map(x=>[x.ref,true])),ref)),'Edge placement needs explicit board_spec.edge_parts evidence');
    for(const ref of refs)if((request.spec?.mounting_holes?.refs||[]).includes(ref))need(request.spec.mounting_holes.mechanical===true,'Mounting-hole placement requires mechanical evidence');
  }
  const gap = rules.componentGapMil ?? 40, edge = rules.edgeClearanceMil ?? 12;
  conf.clearance = {...spec.DEF_CLEAR,BODY_MIN:gap,MACRO_GAP:gap,PAD_MIN:rules.clearanceMil,EDGE_MIN:edge,
    EDGE_PAD:edge,TH_SMD_GAP:rules.clearanceMil,AT_SNAP:0,FANOUT:0,...conf.clearance};
  need(Object.values(conf.clearance).every(v => Number.isFinite(v) && v >= 0), 'Clearance values must be finite and nonnegative');
  for(const [key,value] of Object.entries({BODY_MIN:gap,MACRO_GAP:gap,PAD_MIN:rules.clearanceMil,EDGE_MIN:edge,EDGE_PAD:edge,TH_SMD_GAP:rules.clearanceMil}))
    conf.clearance[key]=Math.max(conf.clearance[key],value);
  need(!conf.bottom_side?.enabled, 'Automatic layer changes are disabled; use explicit under/relation choices');
  ctx.setData({model,spec:conf,sch:structuredClone(request.schematic || {comp:{},pages:{}})});
  geom.reset(); spec.reset();
  try {
    const L = engine.create({collect:true});
    const originallyMovable = new Set(request.operations.flatMap(o => o.refs || []));
    need(originallyMovable.size && [...originallyMovable].every(ref => board.components.some(c => c.ref === ref)), 'Declare all movable refs in operations[].refs');
    const protectedRefs=new Set(board.components.filter(c=>!originallyMovable.has(c.ref)||c.locked||coordSourceOf(c.ref)==='mechanical_fixed').map(c=>c.ref));
    const movable=new Set([...originallyMovable].filter(ref=>!protectedRefs.has(ref)));
    for (const c of board.components) {
      if (protectedRefs.has(c.ref)) L.place(c.ref,{x:c.x,y:c.y,a:c.rotationDeg,layer:c.layerId},'protected','Protected current geometry');
    }
    for (const op of request.operations) {
      const args = structuredClone(op.args);
      if (op.op === 'at') { need(args.length >= 4 && op.refs.includes(args[0]), 'at target must be listed in refs'); args[4] = op.reason; }
      else if (op.op === 'instance') { need(op.refs.every(ref=>args[2]?.[ref] || Object.values(args[2]||{}).includes(ref)), 'instance mapping must name all listed refs'); args[3] = op.reason; }
      else if (['reserve','channel'].includes(op.op)) args[op.op === 'reserve' ? 3 : 2] = op.reason;
      else if (['near','under','chain','row','edge','edgeArray','floorplan','rest'].includes(op.op)) { const index = op.op === 'under' ? 2 : ['floorplan','rest'].includes(op.op) ? 0 : 1; args[index] = {...(args[index] || {}),why:op.reason}; }
      else if (op.op==='module') need(args[0]&&args[1]&&typeof args[1]==='object','module requires name and data-only template');
      L[op.op](...args);
    }
    L.finish();
    let macroCandidates = null;
    if (request.macro) {
      jsonOnly(request.macro);
      need(request.macro.score?.every(s=>typeof s.label==='string'&&typeof s.a==='string'&&typeof s.b==='string'
        &&Number.isFinite(s.w)&&s.w>=0&&(!s.nets||typeof s.nets==='string')),'Macro score terms need explicit labels, endpoints, weights, and data-only net selectors');
      need(!request.macro.classify && (request.macro.arrays || []).every(a => !a.permute || a.refs.length <= 4), 'Macro search must be data-only and bounded');
      const combinations = Object.values(request.macro.vary || {}).reduce((n,v) => {
        need(Array.isArray(v.poses) && v.poses.length && v.poses.length <= 32 && !v.region, 'Macro variables need 1..32 explicit poses');
        return n * v.poses.length;
      },1);
      need(combinations <= 4096 && !(request.macro.arrays || []).length, 'Macro search exceeds bounded explicit-pose mode');
      macroCandidates = macro.run(L,structuredClone(request.macro));
      macroCandidates={...macroCandidates,executionStatus:'NOT_VERIFIED',
        note:'Ranking only. Reissue the selected macro poses as explicit layout operations to run unified final and serial admission before any action.'};
    }
    const poses = Object.entries(L.plc).filter(([ref]) => originallyMovable.has(ref)).map(([ref,p]) => ({ref,x:p.x,y:p.y,rotationDeg:p.a,layerId:p.layer ?? model.comps.find(c => c.ref === ref).layer,reason:p.why}));
    need(poses.every(p=>[p.x,p.y,p.rotationDeg].every(Number.isFinite) && [1,2].includes(p.layerId)), 'Planner returned invalid pose');
    need([...protectedRefs].every(ref=>{
      const p=L.plc[ref],old=board.components.find(c=>c.ref===ref);
      return p && same(old,{x:p.x,y:p.y,rotationDeg:p.a,layerId:p.layer??old.layerId});
    }), 'Planner changed a protected component');
    const missing = [...originallyMovable].filter(ref => !poses.some(p => p.ref === ref));
    const final = structuredClone(board);
    for (const p of poses) {
      const c = final.components.find(c => c.ref === p.ref);
      c.nativePlacementGeometry=apiPlacementNode(c).geometry;
      c.pads = moveApiPads(c,p).map(pad=>({...pad,box:{x0:pad.x-pad.hw,y0:pad.y-pad.hh,x1:pad.x+pad.hw,y1:pad.y+pad.hh}})); Object.assign(c,{x:p.x,y:p.y,rotationDeg:p.rotationDeg,layerId:p.layerId});
      if (c.nativeEnvelope) delete c.nativeEnvelope;
    }
    const finalChecks = poses.filter(p => movable.has(p.ref) && !same(board.components.find(c => c.ref === p.ref),p))
      .map(p => ({ref:p.ref,...checkPlacement(final,final.components.find(c => c.ref === p.ref),p,rules,{coordSourceOf})}));
    let virtual = structuredClone(board); const pending = poses.filter(p => !same(board.components.find(c => c.ref === p.ref),p)), order = [];
    while (pending.length) {
      const index = pending.findIndex(p => checkPlacement(virtual,virtual.components.find(c => c.ref === p.ref),p,rules,{coordSourceOf}).ok);
      if (index < 0) break;
      const p = pending.splice(index,1)[0], c = virtual.components.find(c => c.ref === p.ref);
      c.nativePlacementGeometry=apiPlacementNode(c).geometry;
      c.pads = moveApiPads(c,p).map(pad=>({...pad,box:{x0:pad.x-pad.hw,y0:pad.y-pad.hh,x1:pad.x+pad.hw,y1:pad.y+pad.hh}})); Object.assign(c,{x:p.x,y:p.y,rotationDeg:p.rotationDeg,layerId:p.layerId}); delete c.nativeEnvelope;
      order.push(p);
    }
    const ok = !missing.length && !L.issues.some(i => i.level === 'error') && finalChecks.every(c => c.ok) && !pending.length;
    return {ok,poses,macroCandidates,serialOrder:order,blocked:pending.map(p => p.ref),missing,issues:L.issues,warnings:L.warnings,
      finalChecks,notes:L.notes,scope:'OFFLINE_CANDIDATES_ONLY',executionStatus:'NOT_EXECUTED'};
  } finally { ctx.setData(null); geom.reset(); spec.reset(); }
}
