/** Conservative microsegment removal. No EDA mutation and no pad bounding-box heuristic. */
import {padDist} from './p2-pcbmaze.mjs';
import {validateConvexPolygon} from './pcb-polygon.mjs';
const pointSeg = (x, y, l) => {
  const dx = l.x2 - l.x1, dy = l.y2 - l.y1, den = dx * dx + dy * dy;
  const t = den ? Math.max(0, Math.min(1, ((x - l.x1) * dx + (y - l.y1) * dy) / den)) : 0;
  return Math.hypot(x - l.x1 - t * dx, y - l.y1 - t * dy);
};
const endpointAt = (l, p) => [1, 2].some(e => Math.hypot(l['x' + e] - (p.rx ?? p.x), l['y' + e] - (p.ry ?? p.y)) < .05);

export function planSafeMicroCleanup(data, { assess, isGround = () => false } = {}) {
  if (typeof assess !== 'function') throw new Error('清理短线必须提供独立的完整布线验收器');
  const before = assess(data.lines);
  if (before?.ok !== true) return { ok: false, lines: data.lines, removed: [], rejected: [], reason: 'INPUT_NOT_ACCEPTED', assessment: before };
  let lines = [...data.lines];
  const removed = [], rejected = [];
  for (const l of data.lines) {
    if (isGround(l.net) || l.locked || Math.hypot(l.x2 - l.x1, l.y2 - l.y1) > 2) continue;
    const others = lines.filter(q => q !== l);
    const same = others.filter(q => q.net === l.net && q.layer === l.layer);
    // Containing both endpoints with the radius difference proves that the
    // complete segment capsule is contained in retained same-net copper.
    let cover = same.find(q => q.w >= l.w && [1, 2].every(e => pointSeg(l['x' + e], l['y' + e], q) <= (q.w - l.w) / 2 + 1e-8)),coverKind='LINE';
    if(!cover){cover=data.vias.find(v=>v.net===l.net&&[1,2].every(e=>Math.hypot(l['x'+e]-v.x,l['y'+e]-v.y)+l.w/2<=v.diameter/2-1e-8));coverKind='VIA';}
    if(!cover){cover=data.pads.find(p=>{
      if(p.net!==l.net||!p.through&&p.layer!==l.layer||!['RECT','POLYGON','OVAL','ELLIPSE'].includes(p.shape))return false;
      if(p.shape==='POLYGON')try{validateConvexPolygon(p.polygonPoints);}catch{return false;}
      return [1,2].every(e=>padDist(l['x'+e],l['y'+e],p)<=-l.w/2-1e-8);
    });coverKind='PAD';}
    if (!cover) { rejected.push({ id: l.id, net: l.net, reason: 'COPPER_NOT_REDUNDANT' }); continue; }
    const anchors = [...data.pads.filter(p => p.net === l.net && (p.through || p.layer === l.layer)), ...data.vias.filter(v => v.net === l.net)];
    if (anchors.some(p => endpointAt(l, p) && !same.some(q => endpointAt(q, p)))) {
      rejected.push({ id: l.id, net: l.net, reason: 'UNIQUE_CENTER_ANCHOR' }); continue;
    }
    // Use the cumulatively retained set: mutually redundant candidates cannot
    // both disappear based on separate proofs against the original board.
    const proof = assess(others);
    if (proof?.ok !== true) { rejected.push({ id: l.id, net: l.net, reason: 'ASSESSMENT_REGRESSION', summary: proof?.summary }); continue; }
    lines = others;
    removed.push({ id: l.id, net: l.net, layer: l.layer, coveredBy: cover.id??cover.k,coveredByKind:coverKind, line: { ...l }, proof: 'COPPER_CONTAINMENT_AND_FULL_ROUTE_ASSESSMENT' });
  }
  return { ok: true, lines, removed, rejected, before: data.lines.length, after: lines.length, scope: 'OFFLINE_PLAN_REQUIRES_NATIVE_READBACK_AND_COLD_DRC' };
}

/** Collapse a numerical bridge at a real bend onto the intersection of its
 * two retained supporting lines. Never delete a unique bridge without repair. */
export function planTinyBendRepair(data,{assess,isGround=()=>false}={}){
  if(typeof assess!=='function')throw Error('短折点修复必须提供完整布线验收器');
  const before=assess(data.lines);
  if(before?.ok!==true)return {ok:false,lines:data.lines,repaired:[],reason:'INPUT_NOT_ACCEPTED'};
  let lines=[...data.lines];const repaired=[];
  const near=(a,b)=>Math.hypot(a[0]-b[0],a[1]-b[1])<1e-6;
  const ends=l=>[[l.x1,l.y1],[l.x2,l.y2]];
  for(const bridge of data.lines){
    if(!lines.includes(bridge)||bridge.locked||isGround(bridge.net)||Math.hypot(bridge.x2-bridge.x1,bridge.y2-bridge.y1)>2)continue;
    const points=ends(bridge),others=lines.filter(l=>l!==bridge&&l.net===bridge.net&&l.layer===bridge.layer);
    if([...data.pads.filter(p=>p.net===bridge.net&&(p.through||p.layer===bridge.layer)),...data.vias.filter(v=>v.net===bridge.net)].some(p=>points.some(q=>Math.hypot(q[0]-(p.rx??p.x),q[1]-(p.ry??p.y))<=2)))continue;
    const adjacent=points.map(p=>others.flatMap(l=>ends(l).map((q,e)=>({l,e,q})).filter(x=>near(x.q,p))));
    if(adjacent.some(a=>a.length!==1))continue;
    const [a,b]=adjacent.map(x=>x[0]);if(a.l===b.l||a.l.locked||b.l.locked||a.l.w!==bridge.w||b.l.w!==bridge.w)continue;
    const av=[a.l.x2-a.l.x1,a.l.y2-a.l.y1],bv=[b.l.x2-b.l.x1,b.l.y2-b.l.y1],cross=(p,q)=>p[0]*q[1]-p[1]*q[0],den=cross(av,bv);
    if(Math.abs(den)<=1e-10*Math.hypot(...av)*Math.hypot(...bv))continue;
    const delta=[b.l.x1-a.l.x1,b.l.y1-a.l.y1],t=cross(delta,bv)/den,q=[a.l.x1+t*av[0],a.l.y1+t*av[1]];
    if(!q.every(Number.isFinite)||points.some(p=>Math.hypot(p[0]-q[0],p[1]-q[1])>2))continue;
    const replace=x=>({...x.l,['x'+(x.e+1)]:q[0],['y'+(x.e+1)]:q[1]}),left=replace(a),right=replace(b);
    if([left,right].some(l=>Math.hypot(l.x2-l.x1,l.y2-l.y1)<=.001))continue;
    const candidate=lines.filter(l=>l!==bridge).map(l=>l===a.l?left:l===b.l?right:l),proof=assess(candidate);
    if(proof?.ok!==true)continue;
    lines=candidate;repaired.push({bridge:bridge.id,net:bridge.net,intersection:q,changed:[{before:a.l,after:left},{before:b.l,after:right}],proof:'SUPPORTING_LINE_INTERSECTION_AND_FULL_ROUTE_ASSESSMENT'});
  }
  return {ok:true,lines,repaired,before:data.lines.length,after:lines.length,scope:'OFFLINE_PLAN_REQUIRES_NATIVE_READBACK_AND_COLD_DRC'};
}
