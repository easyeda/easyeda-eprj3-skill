/** Explicit local post-via necks share one pad budget with the original pad-layer exit. */
import {segmentPadDistance,distSegSeg} from './p2-pcbmaze.mjs';

const sameKeys=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)
  &&Object.keys(value).sort().join(',')===[...keys].sort().join(',');
const lineLength=l=>Math.hypot(l.x2-l.x1,l.y2-l.y1);
const onLayer=(p,layer)=>p.through===true||p.layer===12||p.layer===layer;
const pointDistance=(x,y,l)=>distSegSeg(x,y,x,y,l.x1,l.y1,l.x2,l.y2);

export function validPostViaNeck(exception,exceptions,pads,layers,net,planeLayers=[]){
  const post=exception?.postVia;
  if(!sameKeys(exception,['pad','layer','minWidthMil','maxDistanceMil','maxLengthMil','reason','postVia'])
    ||![exception.minWidthMil,exception.maxDistanceMil,exception.maxLengthMil].every(n=>Number.isFinite(n)&&n>0)
    ||typeof exception.reason!=='string'||!exception.reason.trim()
    ||!sameKeys(post,['sourceLayer','via'])||!sameKeys(post.via,['x','y','diameterMil','holeMil'])
    ||!layers.includes(post.sourceLayer)||!layers.includes(exception.layer)||post.sourceLayer===exception.layer
    ||planeLayers.includes(exception.layer)||![post.via.x,post.via.y,post.via.diameterMil,post.via.holeMil].every(Number.isFinite)
    ||post.via.holeMil<=0||post.via.diameterMil<=post.via.holeMil)return false;
  const source=pads.filter(p=>p.ref+'.'+p.num===exception.pad&&p.net===net);
  if(source.length!==1||source[0].through||source[0].layer===12||source[0].layer!==post.sourceLayer)return false;
  const origin=exceptions.filter(e=>e.pad===exception.pad&&e.layer===post.sourceLayer&&!e.postVia);
  return origin.length===1&&['minWidthMil','maxDistanceMil','maxLengthMil'].every(k=>origin[0][k]===exception[k]);
}

function joins(a,b){
  return distSegSeg(a.x1,a.y1,a.x2,a.y2,b.x1,b.y1,b.x2,b.y2)<=a.w/2+b.w/2+.0002;
}
function reachable(lines,seed){
  const found=new Set(lines.flatMap((l,i)=>seed(l)?[i]:[])),queue=[...found];
  for(let q=0;q<queue.length;q++)for(let i=0;i<lines.length;i++)
    if(!found.has(i)&&joins(lines[queue[q]],lines[i])){found.add(i);queue.push(i);}
  return found;
}

/** New neighboring copper can invalidate a previously accepted shared pad total. */
export function postViaNeckBudgetTotals(data,{net,widthMil,exceptions}){
  const pads=[...new Set(exceptions.filter(e=>e?.postVia).map(e=>e.pad))],checks=[];
  for(const key of pads){
    const entries=exceptions.filter(e=>e.pad===key),source=data.pads.filter(p=>p.ref+'.'+p.num===key&&p.net===net),
      limit=entries[0],posts=entries.filter(e=>e.postVia);
    const valid=source.length===1&&[source[0].x,source[0].y].every(Number.isFinite)
      &&Number.isFinite(widthMil)&&widthMil>0&&posts.every(e=>validPostViaNeck(e,exceptions,data.pads,
        data.layers??[1,2,15,16],net,data.planeLayers??[]));
    if(!valid){checks.push({pad:key,ok:false,reason:'Shared source pad or declaration is not bound'});continue;}
    const nearby=(data.lines||[]).filter(l=>l.net===net&&l.w<widthMil-1e-6
      &&pointDistance(source[0].x,source[0].y,l)<=limit.maxDistanceMil+1e-6),
      usedMil=nearby.reduce((sum,l)=>sum+lineLength(l),0);
    checks.push({pad:key,ok:Number.isFinite(usedMil)&&usedMil<=limit.maxLengthMil+1e-6,
      usedMil,maxLengthMil:limit.maxLengthMil,maxDistanceMil:limit.maxDistanceMil,scope:'all-layer-pad-total'});
  }
  return {ok:checks.every(c=>c.ok),checks};
}

/** data uses native pads/lines/vias; the candidate is not yet present in data.lines. */
export function postViaNeckAllowance(data,segment,{net,widthMil,exceptions}){
  const length=lineLength(segment);
  for(const e of exceptions){
    if(e.layer!==segment.layer||segment.w+1e-6<e.minWidthMil)continue;
    const group=exceptions.filter(n=>n.pad===e.pad);
    if(!group.some(n=>n.postVia))continue;
    const pads=data.pads.filter(p=>p.ref+'.'+p.num===e.pad&&p.net===net),pad=pads[0];
    if(pads.length!==1||![pad.x,pad.y,pad.hw,pad.hh,pad.ang].every(Number.isFinite))continue;
    const within=(x,y)=>Math.hypot(x-pad.x,y-pad.y)<=e.maxDistanceMil+1e-6;
    if(!within(segment.x1,segment.y1)||!within(segment.x2,segment.y2))continue;
    const nearby=(data.lines||[]).filter(l=>l.net===net&&l.w<widthMil-1e-6
      &&pointDistance(pad.x,pad.y,l)<=e.maxDistanceMil+1e-6);
    const used=nearby.reduce((sum,l)=>sum+lineLength(l),0);
    if(used+length>e.maxLengthMil+1e-6)continue;
    if(e.postVia){
      const post=e.postVia,site=post.via;
      if(!validPostViaNeck(e,exceptions,data.pads,data.layers??[1,2,15,16],net,data.planeLayers??[])
        ||!within(site.x,site.y))continue;
      const vias=(data.vias||[]).filter(v=>v.net===net&&typeof v.id==='string'&&v.id&&!v.footprintVia
        &&Math.hypot(v.x-site.x,v.y-site.y)<=.0002
        &&Math.abs(v.diameter-site.diameterMil)<=.0002&&Math.abs(v.holeDiameter-site.holeMil)<=.0002);
      if(vias.length!==1)continue;
      const via=vias[0],local=[...(data.lines||[]),segment].filter(l=>l.net===net&&l.w+1e-6>=e.minWidthMil
        &&within(l.x1,l.y1)&&within(l.x2,l.y2));
      const source=local.filter(l=>l.layer===post.sourceLayer);
      const connected=reachable(source,l=>segmentPadDistance(l,pad)<=l.w/2+.0002);
      if(![...connected].some(i=>pointDistance(via.x,via.y,source[i])<=via.diameter/2+source[i].w/2+.0002))continue;
      const destination=local.filter(l=>l.layer===e.layer);
      const destinationConnected=reachable(destination,l=>pointDistance(via.x,via.y,l)<=via.diameter/2+l.w/2+.0002);
      if(!destinationConnected.has(destination.indexOf(segment)))continue;
    }else if(!onLayer(pad,e.layer))continue;
    return {pad:e.pad,layer:e.layer,minWidthMil:e.minWidthMil,usedMil:used,segmentMil:length,
      maxLengthMil:e.maxLengthMil,maxDistanceMil:e.maxDistanceMil,reason:e.reason,
      scope:'all-layer-pad-total',...(e.postVia?{postVia:structuredClone(e.postVia)}:{})};
  }
  return null;
}
