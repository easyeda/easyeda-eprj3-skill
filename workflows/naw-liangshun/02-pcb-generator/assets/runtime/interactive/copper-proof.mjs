/** Preserve existing copper when native LINE creation merges or reuses object IDs. */
import { physicalHash } from './task.mjs';
const TOL=.0002;
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const width=l=>l.widthMil??l.w;
/*
 * Reuse routing.mjs:sameVia's existing dimension tolerance for new requests.
 * This is a comparison convention, not a claim about getter quantization or
 * fabrication tolerance. Coordinates and all existing via records stay strict.
 */
const VIA_DIMENSION_TOL = 0.05;
/** Coverage is a union of collinear intervals, never just matching total length or counts. */
export function coveredLine(target,sources,{sourceAtLeast=true}={}) {
  if(![target.x1,target.y1,target.x2,target.y2,width(target)].every(Number.isFinite)||width(target)<=0)return false;
  const dx=target.x2-target.x1,dy=target.y2-target.y1,len=Math.hypot(dx,dy);if(!(len>TOL))return false;
  const ux=dx/len,uy=dy/len,intervals=[];
  for(const s of sources) {
    if(![s.x1,s.y1,s.x2,s.y2,width(s)].every(Number.isFinite)||width(s)<=0)continue;
    if(s.net!==target.net||s.layerId!==target.layerId)continue;
    if(sourceAtLeast?width(s)<width(target)-TOL:width(s)>width(target)+TOL)continue;
    const cross=(x,y)=>Math.abs((x-target.x1)*uy-(y-target.y1)*ux);
    if(cross(s.x1,s.y1)>TOL||cross(s.x2,s.y2)>TOL)continue;
    const t=[(s.x1-target.x1)*ux+(s.y1-target.y1)*uy,(s.x2-target.x1)*ux+(s.y2-target.y1)*uy].sort((a,b)=>a-b);
    if(t[1]>=-TOL&&t[0]<=len+TOL)intervals.push([Math.max(0,t[0]),Math.min(len,t[1])]);
  }
  intervals.sort((a,b)=>a[0]-b[0]);let end=0;
  for(const [lo,hi] of intervals){if(lo>end+TOL)return false;end=Math.max(end,hi);if(end>=len-TOL)return true;}
  return false;
}
export const requestedViaMatches=(a,b)=>[a,b].every(v=>
  [v.x,v.y,v.diameterMil,v.holeMil].every(Number.isFinite)&&v.holeMil>0&&v.diameterMil>v.holeMil)
  &&a.net===b.net&&Math.hypot(a.x-b.x,a.y-b.y)<=TOL
  &&Math.abs(a.diameterMil-b.diameterMil)<=VIA_DIMENSION_TOL&&Math.abs(a.holeMil-b.holeMil)<=VIA_DIMENSION_TOL;

/** Preserve interval multiplicity as well as coverage when native lines split. */
export function linePartitionMatches(expected,actual) {
  const groups=[];
  for(const [side,lines] of [[0,expected],[1,actual]])for(const l of lines){
    const len=Math.hypot(l.x2-l.x1,l.y2-l.y1);
    if(![l.x1,l.y1,l.x2,l.y2,width(l)].every(Number.isFinite)||len<=TOL||width(l)<=0)return false;
    let g=groups.find(g=>g.net===l.net&&g.layer===l.layerId&&Math.abs(g.w-width(l))<=TOL
      &&[ [l.x1,l.y1],[l.x2,l.y2] ].every(p=>Math.abs((p[0]-g.x)*g.uy-(p[1]-g.y)*g.ux)<=TOL));
    if(!g){g={net:l.net,layer:l.layerId,w:width(l),x:l.x1,y:l.y1,ux:(l.x2-l.x1)/len,uy:(l.y2-l.y1)/len,intervals:[[],[]]};groups.push(g);}
    g.intervals[side].push([ (l.x1-g.x)*g.ux+(l.y1-g.y)*g.uy,(l.x2-g.x)*g.ux+(l.y2-g.y)*g.uy ].sort((a,b)=>a-b));
  }
  return groups.every(g=>{
    const points=g.intervals.flat(2).sort((a,b)=>a-b);
    for(let i=1;i<points.length;i++){if(points[i]-points[i-1]<=TOL)continue;
      const mid=(points[i]+points[i-1])/2,count=side=>g.intervals[side].filter(([lo,hi])=>lo<mid&&hi>mid).length;
      if(count(0)!==count(1))return false;
    }return true;
  });
}

/* Match each requested new via to one distinct native object.  A plain
 * `some()` check can let two requests claim one object and can hide an
 * unrelated extra via, especially for connect_path with several vias. */
function matchNewVias(before, after, requests) {
  const prior = before.vias || [], actual = after.vias || [];
  const uniqueIds = list => list.every(v => typeof v.id === 'string' && v.id.length > 0)
    && new Set(list.map(v => v.id)).size === list.length;
  const priorIds = new Set(prior.map(v => v.id));
  const added = actual.filter(v => !priorIds.has(v.id));
  const candidates = requests.map(req => added.filter(v => requestedViaMatches(v, req)));
  const matched = candidates.map(list => list.length === 1 ? list[0] : null);
  return { ok: uniqueIds(prior) && uniqueIds(actual)
      && actual.length === prior.length + requests.length && added.length === requests.length
      && matched.every(Boolean) && new Set(matched.map(v => v?.id)).size === requests.length,
    added, matched };
}
export function verifyCopperDelta(before,after,request) {
  const P=request.parameters,net=P.net;
  const segments=request.action==='create_segment'?[P]:request.action==='connect_path'
    ?P.segments.map(s=>({...s,net:s.net??net,widthMil:s.widthMil??P.widthMil})):[];
  const vias=request.action==='create_via'?[P]:request.action==='connect_path'?(P.vias||[]).map(v=>({...v,net:v.net??net})):[];
  const baseline={...before,lines:[],vias:[]},protectedAfter={...after,lines:[],vias:[]};
  const protectedOk=physicalHash(baseline)===physicalHash(protectedAfter);
  const existingVias=(before.vias||[]).every(v=>(after.vias||[]).some(a=>a.id===v.id&&same(a,v)));
  const newViaMatch=matchNewVias(before,after,vias);
  const viaProof=existingVias&&newViaMatch.ok;
  const oldLines=before.lines||[],actual=after.lines||[];
  const preserved=oldLines.every(l=>l.net===net?coveredLine(l,actual):actual.some(a=>a.id===l.id&&same(a,l)));
  const requestedPresent=segments.every(s=>coveredLine(s,actual));
  const source=[...oldLines,...segments];
  const noUnexpected=actual.every(a=>oldLines.some(l=>l.id===a.id&&same(l,a))
    ||a.net===net&&coveredLine(a,source,{sourceAtLeast:true}));
  const createdLineIds=actual.filter(l=>!oldLines.some(old=>old.id===l.id)).map(l=>l.id);
  const createdViaIds=(after.vias||[]).filter(v=>!(before.vias||[]).some(old=>old.id===v.id)).map(v=>v.id);
  const oldUnchanged=oldLines.every(l=>actual.some(a=>a.id===l.id&&same(a,l)));
  const undoSafe=oldUnchanged&&(!segments.length||createdLineIds.length>0)&&(!vias.length||createdViaIds.length>0);
  return {ok:protectedOk&&viaProof&&preserved&&noUnexpected&&requestedPresent,
    protectedOk,viaProof,preserved,noUnexpected,requestedPresent,undoSafe,createdLineIds,createdViaIds,
    viaMatch:{requested:vias.length,added:newViaMatch.added.length,matchedIds:newViaMatch.matched.map(v=>v?.id??null),
      dimensionToleranceMil:VIA_DIMENSION_TOL,coordinateToleranceMil:TOL,
      toleranceSource:'interactive/routing.mjs:sameVia dimension comparison; not a quantization or manufacturing guarantee',
      matches:newViaMatch.matched.map((v,i)=>v?{id:v.id,requested:vias[i],actual:v,
        delta:{xMil:v.x-vias[i].x,yMil:v.y-vias[i].y,
          diameterMil:v.diameterMil-vias[i].diameterMil,holeMil:v.holeMil-vias[i].holeMil}}:null)},
    mergedExistingCopper:!oldUnchanged,
    note:undoSafe?undefined:'原生合并或复用了既有对象；不能用删除新 ID 冒充安全撤回，需显式局部补偿'};
}
export function deletionRestoresBefore(before,current,{lineIds=[],viaIds=[]}) {
  const projected={...current,lines:(current.lines||[]).filter(l=>!lineIds.includes(l.id)),
    vias:(current.vias||[]).filter(v=>!viaIds.includes(v.id))};
  return physicalHash(before,{nativePrecision:true})===physicalHash(projected,{nativePrecision:true});
}
