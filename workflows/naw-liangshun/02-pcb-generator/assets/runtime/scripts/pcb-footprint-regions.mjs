/** Exact straight footprint cutouts. Open outlines never imply a silently closed slot. */
import {parseSimpleOutline,outlinePointInset} from "./pcb-simple-outline.mjs";
import {segmentsIntersect2d,orientationSign} from "./pcb-segment-geometry.mjs";
const EPS=1e-7;
const key=p=>p.map(n=>Object.is(n,-0)?0:n).join(",");
const same=(a,b)=>Math.hypot(a[0]-b[0],a[1]-b[1])<=EPS;
const edgesOf=points=>points.map((p,i)=>({x1:p[0],y1:p[1],x2:points[(i+1)%points.length][0],y2:points[(i+1)%points.length][1]}));
const intersects=(a,b)=>segmentsIntersect2d(a.x1,a.y1,a.x2,a.y2,b.x1,b.y1,b.x2,b.y2);
const bounds=segments=>({x0:Math.min(...segments.flatMap(s=>[s.x1,s.x2])),x1:Math.max(...segments.flatMap(s=>[s.x1,s.x2])),y0:Math.min(...segments.flatMap(s=>[s.y1,s.y2])),y1:Math.max(...segments.flatMap(s=>[s.y1,s.y2]))});

export function footprintBoundaryRegions(items){
  const groups=new Map(),regions=[];
  for(const item of items){const id=item.conservativeCircularCutout?item.id:item.componentId??item.id;if(!groups.has(id))groups.set(id,[]);groups.get(id).push(item);}
  for(const group of groups.values()){
    const segments=group.flatMap(item=>item.segments),vertices=[],adj=new Map(),seen=new Set();
    const vertex=p=>{let v=vertices.find(q=>same(p,q));if(!v){v=p;vertices.push(v);adj.set(key(v),[]);}return v;};
    const links=segments.map((s,i)=>{const a=vertex([s.x1,s.y1]),b=vertex([s.x2,s.y2]),pair=[key(a),key(b)].sort().join("|");
      if(seen.has(pair))throw Error("Repeated footprint board-outline edge");seen.add(pair);adj.get(key(a)).push(i);adj.get(key(b)).push(i);return {a,b};});
    for(let i=0;i<segments.length;i++)for(let j=i+1;j<segments.length;j++){
      const a=links[i],b=links[j],shared=[a.a,a.b].some(p=>same(p,b.a)||same(p,b.b));
      if(!shared&&intersects(segments[i],segments[j]))throw Error("Footprint board-outline strokes intersect away from a shared endpoint");
      if(shared){const p=[a.a,a.b].find(q=>same(q,b.a)||same(q,b.b)),u=same(p,a.a)?a.b:a.a,v=same(p,b.a)?b.b:b.a;
        if(orientationSign(...p,...u,...v)===0&&(u[0]-p[0])*(v[0]-p[0])+(u[1]-p[1])*(v[1]-p[1])>0)throw Error("Footprint board-outline strokes overlap");}
    }
    const remaining=new Set(segments.map((_,i)=>i));
    while(remaining.size){
      const first=remaining.values().next().value,stack=[first],selected=new Set(),points=new Map();
      while(stack.length){const i=stack.pop();if(selected.has(i))continue;selected.add(i);remaining.delete(i);
        for(const p of [links[i].a,links[i].b]){points.set(key(p),p);stack.push(...adj.get(key(p)).filter(j=>!selected.has(j)));}}
      const ids=[...selected],parts=ids.map(i=>segments[i]),meta={componentId:group[0].componentId,ref:group[0].ref,footprintUuid:group[0].footprintUuid,segments:parts,bbox:bounds(parts),
        ...(group[0].conservativeCircularCutout?{conservativeCircularCutout:group[0].conservativeCircularCutout}:{})};
      const degrees=[...points.keys()].map(k=>adj.get(k).length);
      if(degrees.some(n=>n>2))throw Error("Footprint board-outline has a branched endpoint");
      if(degrees.every(n=>n===2)){
        const ring=[],start=links[first].a;let p=start,previous=-1;
        do{ring.push(p);const next=adj.get(key(p)).find(i=>i!==previous),l=links[next];previous=next;p=same(p,l.a)?l.b:l.a;if(ring.length>ids.length)throw Error("Ambiguous footprint cutout ring");}while(!same(p,start));
        const parsed=parseSimpleOutline([...ring[0],"L",...ring.slice(1).flat(),...ring[0]]);
        if(!parsed.ok)throw Error("Invalid footprint cutout: "+parsed.reason);
        regions.push({...meta,status:"CLOSED_CUTOUT",path:[...parsed.path]});
      }else{
        const ps=[...points.values()],a=ps[0],b=ps.find(p=>!same(a,p)),collinear=ps.every(p=>orientationSign(...a,...b,...p)===0);
        regions.push({...meta,status:collinear?"OPEN_STROKE":"NOT_VERIFIED",reason:collinear?undefined:"Open non-collinear footprint outline has no verified material side"});
      }
    }
  }
  return regions;
}

/** A pad touched by a mechanical cut cannot serve as a single conductive node. */
export function footprintPadContinuity(boundaries,polygon){
  if(boundaries===undefined)return {status:"PASS"};
  if(boundaries?.ok!==true)return {status:"NOT_VERIFIED",reason:boundaries?.reason||"Footprint boundaries unavailable"};
  if(!Array.isArray(boundaries.items))return {status:"NOT_VERIFIED",reason:"Footprint boundary strokes unavailable"};
  if(boundaries.items.some(item=>!Array.isArray(item?.segments)||!item.segments.length||item.segments.some(s=>![s?.x1,s?.y1,s?.x2,s?.y2].every(Number.isFinite)||Math.hypot(s.x2-s.x1,s.y2-s.y1)<=EPS)))return {status:"NOT_VERIFIED",reason:"Footprint boundary strokes invalid"};
  if(Array.isArray(boundaries.items)&&boundaries.items.length===0)return {status:"PASS"};
  if(!Array.isArray(polygon)||polygon.length<3)return {status:"NOT_VERIFIED",reason:"Pad copper polygon unavailable"};
  const pad=parseSimpleOutline([...polygon[0],"L",...polygon.slice(1).flat(),...polygon[0]]);
  if(!pad.ok)return {status:"NOT_VERIFIED",reason:pad.reason};
  const conflicts=[];
  for(const item of boundaries.items||[])for(const s of item.segments||[]){
    if(outlinePointInset(pad,s.x1,s.y1)>=-EPS||outlinePointInset(pad,s.x2,s.y2)>=-EPS||edgesOf(polygon).some(e=>intersects(e,s)))
      conflicts.push({id:item.id,ref:item.ref,componentId:item.componentId});
  }
  let regions;try{regions=footprintBoundaryRegions(boundaries.items);}catch(error){return {status:"NOT_VERIFIED",reason:error.message};}
  for(const region of regions){
    if(region.status==="NOT_VERIFIED"){
      const b=bounds(edgesOf(polygon)),r=region.bbox;
      if(b.x1>=r.x0-EPS&&r.x1>=b.x0-EPS&&b.y1>=r.y0-EPS&&r.y1>=b.y0-EPS)conflicts.push({ref:region.ref,componentId:region.componentId});
    }
    if(region.status!=="CLOSED_CUTOUT")continue;
    if(polygon.some(p=>outlinePointInset(region.path,...p)>=-EPS))conflicts.push({ref:region.ref,componentId:region.componentId});
  }
  return conflicts.length?{status:"NOT_VERIFIED",reason:"Mechanical outline intersects pad copper; remaining copper islands require independent proof",conflicts}: {status:"PASS"};
}

const polygonPath=points=>[...points[0],"L",...points.slice(1).flat(),...points[0]];
function rectangleFrame(points){
  if(!Array.isArray(points)||points.length!==4)return null;
  const origin=points[0],dx=points[1][0]-origin[0],dy=points[1][1]-origin[1],length=Math.hypot(dx,dy);
  if(length<=EPS)return null;
  const ux=dx/length,uy=dy/length,toLocal=([x,y])=>[(x-origin[0])*ux+(y-origin[1])*uy,-(x-origin[0])*uy+(y-origin[1])*ux];
  const local=points.map(toLocal),box=bounds(edgesOf(local));
  if(box.x1-box.x0<=EPS||box.y1-box.y0<=EPS)return null;
  if(!local.every(p=>(Math.abs(p[0]-box.x0)<=EPS||Math.abs(p[0]-box.x1)<=EPS)&&(Math.abs(p[1]-box.y0)<=EPS||Math.abs(p[1]-box.y1)<=EPS)))return null;
  if(!edgesOf(local).every(s=>Math.abs(s.x1-s.x2)<=EPS||Math.abs(s.y1-s.y2)<=EPS))return null;
  return {box,toLocal,toWorld:([x,y])=>[origin[0]+x*ux-y*uy,origin[1]+x*uy+y*ux]};
}
const rectPolygon=b=>[[b.x0,b.y0],[b.x1,b.y0],[b.x1,b.y1],[b.x0,b.y1]];
const overlap=(a,b)=>a.x1>=b.x0-EPS&&b.x1>=a.x0-EPS&&a.y1>=b.y0-EPS&&b.y1>=a.y0-EPS;

/** Exact rectangle subtraction. Pieces in one island share copper; equal pin labels never join islands. */
export function footprintPadCopperIslands(boundaries,polygon,{exactPolygon=true}={}){
  const continuity=footprintPadContinuity(boundaries,polygon);
  if(continuity.status==="PASS")return {...continuity,islands:[{polygons:[polygon]}],split:false};
  if(boundaries?.ok!==true||!Array.isArray(boundaries.items))return continuity;
  if(!exactPolygon)return {...continuity,reason:"Cut pad actual copper shape is unavailable or unsupported"};
  if(!Array.isArray(polygon)||polygon.length<3||!parseSimpleOutline(polygonPath(polygon)).ok)return continuity;
  const frame=rectangleFrame(polygon);
  if(!frame)return {...continuity,reason:"Cut pad requires an exact rectangular copper polygon"};
  let regions;try{regions=footprintBoundaryRegions(boundaries.items);}catch{return continuity;}
  const cuts=[];
  for(const region of regions){
    const local=region.segments.map(s=>{const a=frame.toLocal([s.x1,s.y1]),b=frame.toLocal([s.x2,s.y2]);return {x1:a[0],y1:a[1],x2:b[0],y2:b[1]};});
    if(!overlap(frame.box,bounds(local)))continue;
    if(region.conservativeCircularCutout)return {...continuity,reason:"Circular cutout exclusion intersects pad; conservative bounds cannot prove copper islands"};
    if(region.status!=="CLOSED_CUTOUT")return continuity;
    const parsed=parseSimpleOutline(region.path),points=parsed.ok&&parsed.points.map(frame.toLocal);
    const cut=points&&rectangleFrame(points);
    if(!cut||!edgesOf(points).every(s=>Math.abs(s.x1-s.x2)<=EPS||Math.abs(s.y1-s.y2)<=EPS))
      return {...continuity,reason:"Cutout is not rectangular and aligned with pad copper"};
    cuts.push(bounds(edgesOf(points)));
  }
  if(!cuts.length)return continuity;
  const b=frame.box,unique=values=>values.sort((a,b)=>a-b).filter((x,i,a)=>!i||x-a[i-1]>EPS);
  const xs=unique([b.x0,b.x1,...cuts.flatMap(c=>[c.x0,c.x1]).filter(x=>x>b.x0+EPS&&x<b.x1-EPS)]);
  const ys=unique([b.y0,b.y1,...cuts.flatMap(c=>[c.y0,c.y1]).filter(y=>y>b.y0+EPS&&y<b.y1-EPS)]);
  if((xs.length-1)*(ys.length-1)>4096)return {...continuity,reason:"Cut pad rectangle partition exceeds supported limit"};
  const cells=new Map();
  for(let x=0;x<xs.length-1;x++)for(let y=0;y<ys.length-1;y++){
    const cx=(xs[x]+xs[x+1])/2,cy=(ys[y]+ys[y+1])/2;
    if(cuts.some(c=>cx>c.x0-EPS&&cx<c.x1+EPS&&cy>c.y0-EPS&&cy<c.y1+EPS))continue;
    cells.set(x+":"+y,{x,y,polygon:rectPolygon({x0:xs[x],x1:xs[x+1],y0:ys[y],y1:ys[y+1]}).map(frame.toWorld)});
  }
  const islands=[];
  while(cells.size){
    const first=cells.values().next().value,stack=[first],polygons=[];cells.delete(first.x+":"+first.y);
    while(stack.length){const c=stack.pop();polygons.push(c.polygon);
      for(const [x,y] of [[c.x-1,c.y],[c.x+1,c.y],[c.x,c.y-1],[c.x,c.y+1]]){const k=x+":"+y,next=cells.get(k);if(next){cells.delete(k);stack.push(next);}}}
    islands.push({polygons});
  }
  if(!islands.length)return {...continuity,reason:"Mechanical cut removes all pad copper"};
  return {status:"PASS",split:islands.length>1,trimmed:true,islands};
}

/** Exclude copper in removed material from the conductive graph, even if native DRC treats a pad as whole. */
export function footprintCopperMaterialClear(boundaries,object){
  if(boundaries===undefined)return true;
  if(boundaries?.ok!==true||!Array.isArray(boundaries.items))return false;
  let regions;try{regions=footprintBoundaryRegions(boundaries.items);}catch{return false;}
  const via=object.x!==undefined,r=via?(object.diameterMil??object.diameter??0)/2:(object.widthMil??object.w??0)/2;
  const s=via?{x1:object.x,y1:object.y,x2:object.x,y2:object.y}:object;
  if(![s.x1,s.y1,s.x2,s.y2,r].every(Number.isFinite)||r<0)return false;
  const pointDistance=(x,y,e)=>{const dx=e.x2-e.x1,dy=e.y2-e.y1,d=dx*dx+dy*dy,t=d?Math.max(0,Math.min(1,((x-e.x1)*dx+(y-e.y1)*dy)/d)):0;return Math.hypot(x-e.x1-t*dx,y-e.y1-t*dy);};
  const segmentDistance=e=>intersects(s,e)?0:Math.min(pointDistance(s.x1,s.y1,e),pointDistance(s.x2,s.y2,e),pointDistance(e.x1,e.y1,s),pointDistance(e.x2,e.y2,s));
  for(const region of regions){
    if(region.status==="NOT_VERIFIED"&&overlap(bounds([s]),{x0:region.bbox.x0-r,x1:region.bbox.x1+r,y0:region.bbox.y0-r,y1:region.bbox.y1+r}))return false;
    if(region.segments.some(e=>segmentDistance(e)<=r+EPS))return false;
    if(region.status==="CLOSED_CUTOUT"&&[outlinePointInset(region.path,s.x1,s.y1),outlinePointInset(region.path,s.x2,s.y2)].some(n=>n>=-EPS))return false;
  }
  return true;
}

export function padCopperPolygon(p){
  if(Array.isArray(p.polygonPoints)&&p.polygonPoints.length>=3)return p.polygonPoints;
  const x=p.rx??p.x,y=p.ry??p.y,hw=p.w>0?p.w/2:p.hw,hh=p.h>0?p.h/2:p.hh,angle=p.rotationDeg??p.ang??0;
  if(![x,y,hw,hh,angle].every(Number.isFinite)||hw<=0||hh<=0)return null;
  const a=angle*Math.PI/180,c=Math.cos(a),s=Math.sin(a);
  return [[-hw,-hh],[hw,-hh],[hw,hh],[-hw,hh]].map(([px,py])=>[x+px*c-py*s,y+px*s+py*c]);
}
