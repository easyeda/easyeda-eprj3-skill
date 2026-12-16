/** Bounded offline suggestions only. Every result still needs the shared routing guards. */
import {segmentSegmentDistance,padSegmentDistance,padLayerCompatible,pointSegmentDistance,circlePadDistance} from './geometry.mjs';
import {parallelOverlap,collinearJoin,copperLayerSet} from './guard.mjs';
import {fanoutProgress,boundNativeHoleGeometry,needsNativeHoleBinding} from './fanout.mjs';
import {requiredFanoutParts} from '../scripts/pcb-outward-fanout.mjs';
import {chamferPolylineVariants} from './route-style.mjs';
import {parseSimpleOutline,outlineSegmentInset} from '../scripts/pcb-simple-outline.mjs';
import {prepareCopperBoundaryCheck} from '../scripts/pcb-copper-boundary.mjs';

const CELL=100,MIN_SEGMENT=.6,EPS=1e-6;
const distance=(a,b)=>Math.hypot(a[0]-b[0],a[1]-b[1]);
const asSegment=(p,q)=>({x1:p[0],y1:p[1],x2:q[0],y2:q[1]});
const pointOn=(p,l)=>pointSegmentDistance(...p,l.x1,l.y1,l.x2,l.y2)<EPS;
const orthogonal=s=>Math.abs(s.x2-s.x1)<EPS||Math.abs(s.y2-s.y1)<EPS
  ||Math.abs(Math.abs(s.x2-s.x1)-Math.abs(s.y2-s.y1))<EPS;

/** Share one budget across a caller's alternatives; a fourth search never starts. */
export function createRoutingSearchBudget({maxCandidates=3}={}) {
  return {maxCandidates:Math.max(0,Math.min(3,Math.floor(maxCandidates))),used:0};
}

class Heap {
  items=[];
  push(o){const a=this.items;let i=a.length;a.push(o);while(i){const p=(i-1)>>1;if(a[p].f<=o.f)break;a[i]=a[p];i=p;}a[i]=o;}
  pop(){const a=this.items,out=a[0],last=a.pop();if(a.length){let i=0;while(i*2+1<a.length){let j=i*2+1;if(j+1<a.length&&a[j+1].f<a[j].f)j++;if(a[j].f>=last.f)break;a[i]=a[j];i=j;}a[i]=last;}return out;}
}

function polylines(p,q,grid) {
  const dx=q[0]-p[0],dy=q[1]-p[1],x=Math.abs(dx),y=Math.abs(dy),m=Math.min(x,y);
  const clean=ps=>ps.filter((v,i)=>!i||distance(v,ps[i-1])>EPS);
  const out=[[p,[p[0]+Math.sign(dx)*m,p[1]+Math.sign(dy)*m],q],
    [p,[q[0]-Math.sign(dx)*m,q[1]-Math.sign(dy)*m],q]].map(clean);
  // Absorb almost-aligned endpoints without making a native-discarded tiny diagonal.
  const kick=Math.max(grid,MIN_SEGMENT*2);
  if(y>EPS&&y<MIN_SEGMENT&&x>kick*2){const sx=Math.sign(dx),sy=Math.sign(dy);
    out.push([p,[p[0]+sx*kick,p[1]+sy*kick],[q[0]-sx*(kick-y),p[1]+sy*kick],q]);}
  if(x>EPS&&x<MIN_SEGMENT&&y>kick*2){const sx=Math.sign(dx),sy=Math.sign(dy);
    out.push([p,[p[0]+sx*kick,p[1]+sy*kick],[p[0]+sx*kick,q[1]-sy*(kick-x)],q]);}
  return out;
}

function search(board,rules,net,a,b,width,options,middleLayer) {
  const started=performance.now(),maxMs=Math.max(0,Math.min(500,options.maxMs??500)),
    maxNodes=Math.max(0,Math.min(30000,Math.floor(options.maxNodes??30000))),
    grid=options.grid??(middleLayer===undefined?12:8),budget=options.budget??createRoutingSearchBudget(),
    stats={holeGeometryReads:0,boundaryPreparations:0,reservedParts:0,segmentTests:0,viaSites:0,dominatedStates:0},
    result=(status,extra={})=>({ok:status==='FOUND',status,reason:status,
      expanded,elapsedMs:Math.round((performance.now()-started)*100)/100,viaSites:stats.viaSites,
      search:{status,maxMs,maxNodes,candidate:budget.used,maxCandidates:budget.maxCandidates,grid,
        finalGuardRequired:true,scope:'Offline grid suggestion; neither a routing proof nor native acceptance'},stats,...extra});
  let expanded=0;
  if(!Number.isInteger(budget.used)||budget.used<0||!Number.isFinite(budget.maxCandidates))return result('INVALID_BUDGET');
  if(budget.used>=Math.min(3,budget.maxCandidates))return result('CANDIDATE_BUDGET_EXHAUSTED');
  budget.used++;
  if(!Array.isArray(a)||!Array.isArray(b)||![...a,...b,width,grid].every(Number.isFinite)||a.length!==2||b.length!==2
    ||width<=0||grid<MIN_SEGMENT||!net||distance(a,b)<MIN_SEGMENT)return result('INVALID_GEOMETRY');
  if(!Number.isFinite(maxMs)||!Number.isFinite(maxNodes))return result('INVALID_BUDGET');
  if(maxMs===0||maxNodes===0)return result('SEARCH_BUDGET_EXHAUSTED');
  const expired=()=>performance.now()-started>=maxMs;
  const parsed=parseSimpleOutline(board.outline);if(!parsed.ok)return result('OUTLINE_UNVERIFIED');
  const progress=fanoutProgress(board,rules);if(progress.enabled&&!progress.ok)return result('FANOUT_BINDING_UNVERIFIED');
  const indexLayers=copperLayerSet(rules,board),layers=(middleLayer===undefined?options.layers??indexLayers:[middleLayer])
    .filter(l=>copperLayerSet(rules,board).includes(l)&&!(rules.planeLayers||[]).includes(l));
  const startLayers=middleLayer===undefined?(options.startLayer===undefined?layers:[options.startLayer]):layers,
    endLayer=middleLayer??options.endLayer,maxVias=middleLayer===undefined?Math.max(0,Math.floor(options.maxVias??2)):0,
    diameterMil=options.diameterMil??rules.viaDiameterMil,holeMil=options.holeMil??rules.viaHoleMil,
    clearance=rules.clearanceMil,edge=rules.edgeClearanceMil,half=width/2;
  if(!layers.length||!Number.isFinite(maxVias)||startLayers.some(l=>!layers.includes(l))||endLayer!==undefined&&!layers.includes(endLayer)
    ||![clearance,edge].every(n=>Number.isFinite(n)&&n>=0))return result('INVALID_RULES');
  // Single-layer paths must also avoid source-bound unnetted mechanical disks.
  const binding=boundNativeHoleGeometry(board,rules);stats.holeGeometryReads++;
  if(needsNativeHoleBinding(board)&&(!binding?.supported||!Array.isArray(binding.holes)))return result('HOLE_GEOMETRY_UNVERIFIED');
  let nativeHoles=[],nativeObstacles=binding?.obstacles??[];
  if(maxVias){
    if(![diameterMil,holeMil].every(Number.isFinite)||holeMil<=0||diameterMil<=holeMil)return result('INVALID_VIA_GEOMETRY');
    if(!board.nativeHoleRules?.supported||!Number.isFinite(board.nativeHoleRules.holeClearanceMil))return result('HOLE_RULE_UNVERIFIED');
    const vr=board.nativeViaRules;
    if(vr&&(!vr.supported||!['diameterMinMil','diameterMaxMil','holeMinMil','holeMaxMil'].every(k=>Number.isFinite(vr[k]))
      ||diameterMil<vr.diameterMinMil||diameterMil>vr.diameterMaxMil||holeMil<vr.holeMinMil||holeMil>vr.holeMaxMil))return result('VIA_RULE_UNVERIFIED');
    nativeHoles=binding?.holes??[];nativeObstacles=binding?.obstacles??[];
    if((board.vias||[]).some(v=>!Number.isFinite(v.holeMil)||v.holeMil<=0))return result('HOLE_GEOMETRY_UNVERIFIED');
    if(nativeHoles.some(h=>!Number.isFinite(h.radiusMil)||h.radiusMil<=0
      ||(h.kind==='capsule'?(!Array.isArray(h.start)||!Array.isArray(h.end)||![...h.start,...h.end].every(Number.isFinite))
        :(!Array.isArray(h.center)||h.center.length!==2||!h.center.every(Number.isFinite)))))return result('HOLE_GEOMETRY_UNVERIFIED');
  }
  // The index is search-local: changed rules, pads, copper or hole bindings cannot reuse stale bins.
  const bins=new Map(),query=(p,q,L)=>{const out=new Set();
    for(let x=Math.floor(Math.min(p[0],q[0])/CELL);x<=Math.floor(Math.max(p[0],q[0])/CELL);x++)
      for(let y=Math.floor(Math.min(p[1],q[1])/CELL);y<=Math.floor(Math.max(p[1],q[1])/CELL);y++)
        for(const o of bins.get(L+':'+x+':'+y)||[])out.add(o);return out;},
    margin=clearance+Math.max(half,maxVias?diameterMil/2:0)+.05,
    add=(o,bb,L)=>{for(let x=Math.floor((bb[0]-margin)/CELL);x<=Math.floor((bb[2]+margin)/CELL);x++)
      for(let y=Math.floor((bb[1]-margin)/CELL);y<=Math.floor((bb[3]+margin)/CELL);y++){
        const key=L+':'+x+':'+y;if(!bins.has(key))bins.set(key,[]);bins.get(key).push(o);}};
  for(const c of board.components||[])for(const p of c.pads||[]){
    const radius=Math.max(Math.hypot(p.hw??0,p.hh??0),...(p.polygonPoints||[]).map(q=>distance([p.x,p.y],q)));
    for(const L of indexLayers)if(padLayerCompatible(p,L))add({kind:'pad',pad:p,ref:c.ref,net:p.net},[p.x-radius,p.y-radius,p.x+radius,p.y+radius],L);}
  const reserved=(progress.stems||[]).flatMap(s=>requiredFanoutParts(rules.fanoutBinding.plan,s)
    .map(l=>({...l,layerId:l.layer,widthMil:l.w,reservation:true})));stats.reservedParts=reserved.length;
  for(const l of [...(board.lines||[]),...reserved])if(indexLayers.includes(Number(l.layerId)))
    add({kind:'line',line:l,net:l.net},[Math.min(l.x1,l.x2)-l.widthMil/2,Math.min(l.y1,l.y2)-l.widthMil/2,Math.max(l.x1,l.x2)+l.widthMil/2,Math.max(l.y1,l.y2)+l.widthMil/2],l.layerId);
  for(const v of board.vias||[])for(const L of indexLayers)add({kind:'via',via:v,net:v.net},
    [v.x-v.diameterMil/2,v.y-v.diameterMil/2,v.x+v.diameterMil/2,v.y+v.diameterMil/2],L);
  for(const h of nativeObstacles)for(const L of indexLayers)add({kind:'disk',disk:h},
    [h.center[0]-h.radiusMil,h.center[1]-h.radiusMil,h.center[0]+h.radiusMil,h.center[1]+h.radiusMil],L);
  const anchors=options.anchors||[],match=o=>anchors.some(v=>v.kind===o.kind&&
    (o.kind==='pad'?v.ref===o.ref&&String(v.padNumber)===String(o.pad.padNumber):v.id===o[o.kind]?.id));
  const junctions=[a,b].filter(v=>(board.vias||[]).some(via=>via.net===net&&match({kind:'via',via})&&distance(v,[via.x,via.y])<EPS)
    ||(board.components||[]).some(c=>(c.pads||[]).some(p=>p.net===net&&match({kind:'pad',pad:p,ref:c.ref})
      &&padSegmentDistance(p,asSegment(v,v))<EPS)));
  function contact(o,p,q,s){
    if(!match(o))return false;
    if(o.pad)return [a,b].some(v=>padSegmentDistance(o.pad,asSegment(v,v))<EPS);
    if(o.via)return [a,b].some(v=>distance(v,[o.via.x,o.via.y])<=o.via.diameterMil/2+half+EPS);
    const l=o.line;if(!l)return false;
    if(collinearJoin(s,l)||parallelOverlap(s,l)?.overlapMil>.5)return false;
    return [a,b].some(v=>{const junction=junctions.some(j=>distance(j,v)<EPS),reach=half+l.widthMil/2;
      if((!pointOn(v,l)&&(!junction||pointSegmentDistance(...v,l.x1,l.y1,l.x2,l.y2)>reach+EPS))
        ||Math.min(distance(v,p),distance(v,q))>clearance+reach+EPS)return false;
      const outward=[p,q].every(point=>{const ray=[point[0]-v[0],point[1]-v[1]];
        return [[l.x1,l.y1],[l.x2,l.y2]].every(e=>distance(v,e)<EPS||ray[0]*(e[0]-v[0])+ray[1]*(e[1]-v[1])<=EPS);});
      if(outward)return true;
      // Pad/via junctions permit oblique branches in the final style guard.
      // Keep the exemption local and forbid crossing or overlapping the trunk.
      if(!junction)return false;
      const side=t=>(l.x2-l.x1)*(t[1]-l.y1)-(l.y2-l.y1)*(t[0]-l.x1);
      return side(p)*side(q)>=-EPS;});
  }
  const preparedBoundary=board.footprintBoundaries===undefined?null:prepareCopperBoundaryCheck(parsed,board.footprintBoundaries);
  stats.boundaryPreparations++;
  const boundary=(p,q,r,L)=>{const box=parsed.bbox,inset=parsed.rectangular
      ?Math.min(p[0]-box.x0,q[0]-box.x0,box.x1-p[0],box.x1-q[0],p[1]-box.y0,q[1]-box.y0,box.y1-p[1],box.y1-q[1])-r
      :outlineSegmentInset(parsed,asSegment(p,q),r);
    if(inset===null||inset+EPS<edge)return false;
    return !preparedBoundary||preparedBoundary({...asSegment(p,q),widthMil:r*2,layerId:L},edge).status==='PASS';};
  const gap=(o,s,r)=>o.line?segmentSegmentDistance(s,o.line)-o.line.widthMil/2-r
    :o.pad?padSegmentDistance(o.pad,s)-r:o.via?pointSegmentDistance(o.via.x,o.via.y,s.x1,s.y1,s.x2,s.y2)-o.via.diameterMil/2-r
      :pointSegmentDistance(...o.disk.center,s.x1,s.y1,s.x2,s.y2)-o.disk.radiusMil-r;
  const fit=(p,q,L)=>{stats.segmentTests++;const s=asSegment(p,q),len=distance(p,q);
    if(expired()||len<MIN_SEGMENT-EPS||!orthogonal(s)||!boundary(p,q,half,L)||options.extraFit&&!options.extraFit(p,q,L))return false;
    for(const o of query(p,q,L)){if(o.line?.reservation&&o.net===net)continue;
      if(gap(o,s,half)+EPS>=clearance)continue;
      if(o.net===net&&contact(o,p,q,s))continue;return false;}return true;};
  const viaCache=new Map(),canVia=(x,y,p)=>{const key=x+','+y;if(viaCache.has(key))return viaCache.get(key);
    stats.viaSites++;let ok=!expired()&&boundary(p,p,diameterMil/2)&&(!options.extraViaFit||options.extraViaFit(p));
    const s=asSegment(p,p),r=diameterMil/2;
    if(ok)for(const L of indexLayers){for(const o of query(p,p,L)){if(o.line?.reservation&&o.net===net)continue;
      // Same-net SMD copper also blocks a via; no implicit via-in-pad exemption.
      // Match checkVia's conservative pad polygon, including round-pad corners.
      const viaGap=o.pad?circlePadDistance(...p,r,o.pad):gap(o,s,r);
      if(viaGap+EPS<clearance){ok=false;break;}}if(!ok)break;}
    if(ok)for(const v of board.vias||[])if(distance(p,[v.x,v.y])-holeMil/2-v.holeMil/2+EPS<board.nativeHoleRules.holeClearanceMil){ok=false;break;}
    if(ok)for(const h of nativeHoles){const d=h.kind==='capsule'?pointSegmentDistance(...p,...h.start,...h.end):distance(p,h.center);
      if(d-holeMil/2-h.radiusMil+EPS<board.nativeHoleRules.holeClearanceMil){ok=false;break;}}
    viaCache.set(key,ok);return ok;};
  const heuristic=p=>{const x=Math.abs(p[0]-b[0]),y=Math.abs(p[1]-b[1]);return Math.max(x,y)+(Math.SQRT2-1)*Math.min(x,y);},
    key=(x,y,L,v)=>x+','+y+','+L+','+v,point=n=>[a[0]+n.x*grid,a[1]+n.y*grid],
    open=new Heap(),nodes=new Map(),frontiers=new Map(),minViaDistance=options.minViaEndpointDistanceMil??30;
  const enqueue=n=>{
    const k=n.x+','+n.y+','+n.L,prior=frontiers.get(k)||[];
    // With static obstacles, a cheaper arrival using fewer vias has every continuation available.
    if(prior.some(p=>p.v<=n.v&&p.g<=n.g)){stats.dominatedStates++;return;}
    const remaining=prior.filter(p=>{if(n.v<=p.v&&n.g<=p.g){p.dominated=true;stats.dominatedStates++;return false;}return true;});
    remaining.push(n);frontiers.set(k,remaining);nodes.set(key(n.x,n.y,n.L,n.v),n);open.push(n);
  };
  for(const L of startLayers)enqueue({x:0,y:0,L,v:0,g:0,f:heuristic(a),parent:null});
  let goal,tail;
  while(open.items.length&&expanded<maxNodes&&!expired()){
    const n=open.pop();if(n.dominated||n!==nodes.get(key(n.x,n.y,n.L,n.v))||n.closed)continue;n.closed=true;expanded++;const p=point(n);
    if((endLayer===undefined||n.L===endLayer)&&distance(p,b)<grid*3){
      tail=polylines(p,b,grid).find(ps=>ps.length>1&&ps.slice(1).every((q,i)=>fit(ps[i],q,n.L)));
      if(distance(p,b)<EPS)tail=[p];if(tail){goal=n;break;}
    }
    for(const [dx,dy]of [[1,0],[-1,0],[0,1],[0,-1],[1,1],[1,-1],[-1,1],[-1,-1]]){
      const x=n.x+dx,y=n.y+dy,k=key(x,y,n.L,n.v),prior=nodes.get(k),g=n.g+grid*Math.hypot(dx,dy),q=[a[0]+x*grid,a[1]+y*grid];
      if(prior&&prior.g<=g||!fit(p,q,n.L))continue;enqueue({x,y,L:n.L,v:n.v,g,f:g+heuristic(q)*1.8,parent:n});}
    if(n.v<maxVias&&distance(p,a)>minViaDistance&&distance(p,b)>minViaDistance&&canVia(n.x,n.y,p))for(const L of layers){
      if(L===n.L)continue;const k=key(n.x,n.y,L,n.v+1),g=n.g+(options.viaPenaltyMil??220),prior=nodes.get(k);
      if(prior&&prior.g<=g)continue;enqueue({x:n.x,y:n.y,L,v:n.v+1,g,f:g+heuristic(p)*1.8,parent:n});}
  }
  if(!goal)return result(expired()||expanded>=maxNodes?'SEARCH_BUDGET_EXHAUSTED':'NO_PATH_ON_GRID');
  const chain=[];for(let n=goal;n;n=n.parent)chain.push({p:point(n),L:n.L});chain.reverse();
  for(const p of tail.slice(1))chain.push({p,L:goal.L});
  const spans=[],vias=[];let span={L:chain[0].L,points:[chain[0].p]};
  for(const n of chain.slice(1)){if(n.L!==span.L){spans.push(span);vias.push({net,x:n.p[0],y:n.p[1],diameterMil,holeMil});span={L:n.L,points:[n.p]};}
    else if(distance(span.points.at(-1),n.p)>EPS)span.points.push(n.p);}spans.push(span);
  const segments=[];
  for(const s of spans){let i=0,pts=[s.points[0]];
    while(i<s.points.length-1){if(expired())return result('SEARCH_BUDGET_EXHAUSTED');let chosen=i+1,choice=[s.points[chosen]];
      for(let j=s.points.length-1;j>i+1;j--){const v=polylines(s.points[i],s.points[j],grid).find(ps=>ps.slice(1).every((q,k)=>fit(ps[k],q,s.L)));
        if(v){chosen=j;choice=v.slice(1);break;}}pts.push(...choice);i=chosen;}
    for(let k=pts.length-2;k>0;k--){const u=asSegment(pts[k-1],pts[k]),v=asSegment(pts[k],pts[k+1]);
      if(Math.abs((u.x2-u.x1)*(v.y2-v.y1)-(u.y2-u.y1)*(v.x2-v.x1))<EPS
        &&(u.x2-u.x1)*(v.x2-v.x1)+(u.y2-u.y1)*(v.y2-v.y1)>0)pts.splice(k,1);}
    pts=chamferPolylineVariants(pts,[12,8,4,2]).find(v=>v.points.slice(1).every((p,k)=>fit(v.points[k],p,s.L)))?.points||pts;
    for(let j=1;j<pts.length;j++)segments.push({net,layerId:s.L,...asSegment(pts[j-1],pts[j]),widthMil:width});
    s.points=pts;
  }
  if(expired())return result('SEARCH_BUDGET_EXHAUSTED');
  if(!segments.length||segments.some(s=>distance([s.x1,s.y1],[s.x2,s.y2])<MIN_SEGMENT-EPS||!orthogonal(s)))return result('OUTPUT_GEOMETRY_UNVERIFIED');
  return result('FOUND',{segments,vias,...(middleLayer===undefined?{}:{points:spans[0].points})});
}

/** anchors explicitly name same-net pad/line/via objects touched by a or b. */
export function mazeMiddle(board,rules,net,a,b,layer,width,options={}) {
  return search(board,rules,net,a,b,width,options,layer);
}
export function mazeMultilayer(board,rules,net,a,b,width,options={}) {
  return search(board,rules,net,a,b,width,options);
}
