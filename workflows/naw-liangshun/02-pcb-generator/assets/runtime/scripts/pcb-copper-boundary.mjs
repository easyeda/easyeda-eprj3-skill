/** Signed containment as well as clearance. Distance to a board edge alone does not prove being inside. */
import {parseSimpleOutline,outlineSegmentInset,outlinePointInset} from './pcb-simple-outline.mjs';
import {segmentsIntersect2d} from './pcb-segment-geometry.mjs';
import {footprintBoundaryRegions} from './pcb-footprint-regions.mjs';
const EPS=1e-7;
export const simpleCopperOutline=parseSimpleOutline;
export function rectangularCopperOutline(outline) {
  const parsed=parseSimpleOutline(outline);
  if(!parsed.ok)return parsed;
  if(!parsed.rectangular)return {ok:false,reason:'该兼容入口仅支持轴向矩形板框'};
  return {ok:true,bbox:parsed.bbox,source:parsed.source==='explicit-rectangle'?parsed.source:'actual-rectangle-path'};
}

/** Input is an API LINE or VIA. Radius includes the full copper, not just its centerline. */
export function copperBoundaryCheck(outline,object,requiredMil,footprintBoundaries) {
  return prepareCopperBoundaryCheck(outline,footprintBoundaries)(object,requiredMil);
}

/** Compile a search-local snapshot; callers must prepare again after geometry changes. */
export function prepareCopperBoundaryCheck(outline,footprintBoundaries) {
  const parsed=parseSimpleOutline(outline);
  const boundaries=footprintBoundaries===undefined?undefined:structuredClone(footprintBoundaries);
  const supported=boundaries?.ok===true&&boundaries.unit==='mil'&&Array.isArray(boundaries.items)
    &&boundaries.items.every(item=>Array.isArray(item.segments)&&item.segments.length>0
      &&item.segments.every(s=>[s.x1,s.y1,s.x2,s.y2].every(Number.isFinite)&&Math.hypot(s.x2-s.x1,s.y2-s.y1)>EPS));
  const keepouts=boundaries?.copperKeepouts??[];
  const keepoutsValid=validKeepouts(keepouts);
  let regions=[],regionError;
  if(supported)try{regions=footprintBoundaryRegions(boundaries.items).map(region=>({...region,
    parsed:region.status==='CLOSED_CUTOUT'?parseSimpleOutline(region.path):undefined}));}catch(error){regionError=error.message;}
  return (object,requiredMil)=>{
  const via=object.x!==undefined,r=via?object.diameterMil/2:object.widthMil/2;
  const xs=via?[object.x]:[object.x1,object.x2],ys=via?[object.y]:[object.y1,object.y2];
  const valid=[...xs,...ys,r,requiredMil].every(Number.isFinite)&&r>0&&requiredMil>=0;
  const segment=via?{x1:object.x,y1:object.y,x2:object.x,y2:object.y}:object;
  const box=parsed.bbox,insideRectangle=parsed.ok&&parsed.rectangular&&valid
    &&xs.every(x=>x>=box.x0&&x<=box.x1)&&ys.every(y=>y>=box.y0&&y<=box.y1);
  const mainInset=insideRectangle?Math.min(...xs.map(x=>Math.min(x-box.x0,box.x1-x)),...ys.map(y=>Math.min(y-box.y0,box.y1-y)))-r
    :parsed.ok&&valid?outlineSegmentInset(parsed,segment,r):null;
  let inset=mainInset,reason=!parsed.ok?parsed.reason:!valid||mainInset===null?'铜箔尺寸、坐标或板边参数无效':undefined;
  const conflicts=[];
  if(footprintBoundaries!==undefined){
    if(!supported||!keepoutsValid){inset=null;reason=boundaries?.reason||'封装板框或铜箔禁布区读取不完整';}
    else if(valid)for(const item of boundaries.items)for(const edge of item.segments){
      const clearance=segmentDistance(segment,edge)-r;
      if(inset!==null)inset=Math.min(inset,clearance);
      if(clearance+EPS<requiredMil)conflicts.push({id:item.id,componentId:item.componentId,ref:item.ref,clearanceMil:clearance});
    }
    if(regionError){inset=null;reason=regionError;}
    if(supported&&valid)for(const region of regions){
      if(region.status==='CLOSED_CUTOUT'){
        const parsedRegion=region.parsed;
        if(!parsedRegion.ok){inset=null;reason='封装切口区域无法验证';continue;}
        const inside=[outlinePointInset(parsedRegion,segment.x1,segment.y1),outlinePointInset(parsedRegion,segment.x2,segment.y2)].some(n=>n>=-EPS);
        const crossing=parsedRegion.segments.some(edge=>segmentsIntersect2d(segment.x1,segment.y1,segment.x2,segment.y2,edge.x1,edge.y1,edge.x2,edge.y2));
        if(inside||crossing){if(inset!==null)inset=Math.min(inset,-r);reason='铜箔位于封装切除区域内或穿越切口';conflicts.push({componentId:region.componentId,ref:region.ref,cutout:true});}
      }else if(region.status==='NOT_VERIFIED'){
        const b=region.bbox,pad=requiredMil+r;
        if(Math.max(segment.x1,segment.x2)>=b.x0-pad&&Math.min(segment.x1,segment.x2)<=b.x1+pad&&Math.max(segment.y1,segment.y2)>=b.y0-pad&&Math.min(segment.y1,segment.y2)<=b.y1+pad){
          inset=null;reason='开口封装板框的材料侧未验证，不能放行邻近铜箔';conflicts.push({componentId:region.componentId,ref:region.ref,status:'NOT_VERIFIED'});
        }
      }
    }
    if(keepoutsValid&&valid)for(const {id,ref,layers,bounds} of keepouts){
      const layer=object.layerId??object.layer;
      if(!via&&layer!==undefined&&!layers.includes(layer))continue;
      const clearance=rectangleSegmentDistance(bounds,segment)-r;
      if(inset!==null)inset=Math.min(inset,clearance);
      if(clearance+EPS<requiredMil)conflicts.push({id,ref,layerIds:layers,clearanceMil:clearance,kind:'copper-keepout'});
    }
  }
  if(!reason&&inset!==null&&inset+EPS<requiredMil)reason=conflicts.some(c=>c.kind==='copper-keepout')?'完整铜形进入封装禁布区净空':
    conflicts.length?'完整铜形至封装板框距离不足':'完整铜形越出板框或板边距离不足';
  return {rule:'COPPER_EDGE',status:inset!==null&&inset+EPS>=requiredMil?'PASS':'FAIL',insetMil:inset,requiredMil,reason,
    ...(conflicts.length?{footprintConflicts:conflicts}:{}),...(footprintBoundaries!==undefined?{footprintBoundariesChecked:footprintBoundaries?.ok===true}:{}),};
  };
}
const pointSegmentDistance=(x,y,s)=>{
  const dx=s.x2-s.x1,dy=s.y2-s.y1,length=Math.hypot(dx,dy);
  if(!length)return Math.hypot(x-s.x1,y-s.y1);
  const ux=dx/length,uy=dy/length,t=Math.max(0,Math.min(length,(x-s.x1)*ux+(y-s.y1)*uy));
  return Math.hypot(x-s.x1-t*ux,y-s.y1-t*uy);
};
const segmentDistance=(a,b)=>segmentsIntersect2d(a.x1,a.y1,a.x2,a.y2,b.x1,b.y1,b.x2,b.y2)?0
  :Math.min(pointSegmentDistance(a.x1,a.y1,b),pointSegmentDistance(a.x2,a.y2,b),pointSegmentDistance(b.x1,b.y1,a),pointSegmentDistance(b.x2,b.y2,a));
const validBox=b=>!!b&&[b.x0,b.y0,b.x1,b.y1].every(Number.isFinite)&&b.x0<b.x1&&b.y0<b.y1;
const validKeepouts=zones=>Array.isArray(zones)&&zones.every(k=>validBox(k?.bounds)&&Array.isArray(k.layers)
  &&k.layers.length&&k.layers.every(l=>[1,2,15,16].includes(l)));
const boxCorners=b=>[[b.x0,b.y0],[b.x1,b.y0],[b.x1,b.y1],[b.x0,b.y1]];
const contains=(b,x,y)=>x>=b.x0&&x<=b.x1&&y>=b.y0&&y<=b.y1;
function rectangleSegmentDistance(b,s){
  if(contains(b,s.x1,s.y1)||contains(b,s.x2,s.y2))return 0;
  const p=boxCorners(b);
  return Math.min(...p.map(([x1,y1],i)=>{const [x2,y2]=p[(i+1)%4];return segmentDistance(s,{x1,y1,x2,y2});}));
}

/** Closed copper polygons cannot cover, enclose, or approach a prohibited rectangle. */
export function copperPolygonClearsKeepouts(points,layer,boundaries,marginMil=0){
  const keepouts=boundaries?.copperKeepouts??[];
  if(boundaries?.ok===false||!validKeepouts(keepouts))return false;
  const zones=keepouts.filter(k=>k.layers.includes(layer));
  if(!zones.length)return true;
  if(!Array.isArray(points)||points.length<3||!points.every(p=>Array.isArray(p)&&p.length===2&&p.every(Number.isFinite)))return false;
  const path=[...points[0],'L',...points.slice(1).flat(),...points[0]],p=parseSimpleOutline(path);
  return p.ok&&zones.every(({bounds})=>boxCorners(bounds).every(q=>outlinePointInset(p,...q)<-EPS)
    &&p.segments.every(s=>{const d=rectangleSegmentDistance(bounds,s);return d>EPS&&d+EPS>=marginMil;}));
}

/** Native adapter never fabricates an outline from copper extents. */
export function nativeCopperOutline(raw) {
  const documents=raw.docs?.filter(d=>d.docType==='PCB')||[];
  if(documents.length!==1)return {error:'需要恰好一个原生 PCB 主文档'};
  const paths=documents[0].recs.filter(r=>r.type==='POLY'&&r.body?.layerId===11)||[];
  if(paths.length!==1)return {error:'需要恰好一个原生板框，缺失/多板框/切口不能放行',count:paths.length};
  const path=paths[0].body.path,p=Array.isArray(path?.[0])&&path.length===1?path[0]:path;
  const ns=Array.isArray(p)?p.filter(v=>typeof v==='number'):[],xs=ns.filter((_,i)=>i%2===0),ys=ns.filter((_,i)=>i%2===1);
  return {id:paths[0].id,reader:'native-file',count:1,path,closed:ns.length>=6&&ns[0]===ns.at(-2)&&ns[1]===ns.at(-1),
    bbox:{x0:Math.min(...xs),x1:Math.max(...xs),y0:Math.min(...ys),y1:Math.max(...ys)}};
}

export function routingCopperOutline(args) {
  if(args.outline!==undefined)return args.outline;
  const b=args.bounds,bbox=b&&{x0:b.minX,y0:b.minY,x1:b.maxX,y1:b.maxY};
  if(args.outlineSegs!=null&&!Array.isArray(args.outlineSegs))return {error:'板框线段集合无效'};
  if(!args.outlineSegs?.length)return bbox?{bbox}:{error:'缺少路由板框'};
  const s=args.outlineSegs.map(e=>Array.isArray(e)&&e.length===4?{x1:e[0],y1:e[1],x2:e[2],y2:e[3]}:e);
  if(s.some(e=>!e||![e.x1,e.y1,e.x2,e.y2].every(Number.isFinite)))return {error:'板框线段坐标无效'};
  const path=[s[0].x1,s[0].y1,'L'];
  for(let i=0;i<s.length;i++){
    if(i>0&&(s[i].x1!==s[i-1].x2||s[i].y1!==s[i-1].y2))return {error:'板框线段不连续'};
    path.push(s[i].x2,s[i].y2);
  }
  const xs=s.flatMap(l=>[l.x1,l.x2]),ys=s.flatMap(l=>[l.y1,l.y2]);
  return {path,bbox:bbox||{x0:Math.min(...xs),x1:Math.max(...xs),y0:Math.min(...ys),y1:Math.max(...ys)}};
}
