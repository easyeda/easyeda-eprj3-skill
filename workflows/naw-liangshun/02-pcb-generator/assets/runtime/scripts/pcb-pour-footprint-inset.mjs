/** Conservative edge notches around footprint boundary strokes; one simple pour ring only. */
import {parseSimpleOutline,outlinePointInset,outlinePolygonInset} from './pcb-simple-outline.mjs';

export function excludeFootprintBoundaries(inset,boundaries,clearanceMil) {
  if(boundaries===undefined)return inset;
  const reject=reason=>({ok:false,reason});
  if(!inset?.ok||boundaries?.ok!==true||boundaries.unit!=='mil'||!Array.isArray(boundaries.items)
    ||!Number.isFinite(clearanceMil)||clearanceMil<0)return reject(boundaries?.reason||'Incomplete footprint boundary proof');
  const keepouts=boundaries.copperKeepouts??[];
  if(!Array.isArray(keepouts))return reject('Incomplete footprint copper keepout proof');
  if(!boundaries.items.length&&!keepouts.length)return inset;
  const original=parseSimpleOutline(inset.path);
  if(!original.ok)return reject(original.reason);
  const groups=new Map(),circular=new Map(),extensions=[],keepoutIds=new Set();
  for(const item of boundaries.items){
    if(!Array.isArray(item.segments)||!item.segments.length)return reject('Missing footprint strokes');
    for(const s of item.segments){
      if(![s.x1,s.y1,s.x2,s.y2].every(Number.isFinite)||Math.hypot(s.x2-s.x1,s.y2-s.y1)<1e-7)return reject('Invalid footprint stroke');
      // A component-wide expanded AABB also removes the pocket behind an open connector edge.
      const box={x0:Math.min(s.x1,s.x2)-clearanceMil,x1:Math.max(s.x1,s.x2)+clearanceMil,
        y0:Math.min(s.y1,s.y2)-clearanceMil,y1:Math.max(s.y1,s.y2)+clearanceMil};
      const key=item.conservativeCircularCutout?item.id:item.componentId??item.id,old=groups.get(key);
      if(item.conservativeCircularCutout)circular.set(key,item.conservativeCircularCutout);
      groups.set(key,old?{x0:Math.min(old.x0,box.x0),x1:Math.max(old.x1,box.x1),y0:Math.min(old.y0,box.y0),y1:Math.max(old.y1,box.y1)}:box);
    }
  }
  // One polygon is shared by all pour layers; use the union of all prohibited rectangles.
  for(const {id,bounds:b} of keepouts){
    if(typeof id!=='string'||groups.has(id)||![b?.x0,b?.x1,b?.y0,b?.y1].every(Number.isFinite)||b.x0>=b.x1||b.y0>=b.y1)
      return reject('Invalid footprint copper keepout');
    groups.set(id,{x0:b.x0-clearanceMil,x1:b.x1+clearanceMil,y0:b.y0-clearanceMil,y1:b.y1+clearanceMil});keepoutIds.add(id);
  }
  const box=original.bbox;
  for(const [id,b] of groups)if((circular.has(id)||keepoutIds.has(id))&&b.x0>box.x0&&b.x1<box.x1&&b.y0>box.y0&&b.y1<box.y1){
    if(!original.rectangular)return reject('Interior footprint exclusion notch requires a rectangular pour outline');
    const choices=[['x0',b.x0-box.x0],['x1',box.x1-b.x1],['y0',b.y0-box.y0],['y1',box.y1-b.y1]].sort((a,b)=>a[1]-b[1]);
    const edge=choices[0][0];b[edge]=box[edge];
    if(circular.has(id))extensions.push({id,edge,source:circular.get(id).source,method:'conservative-circular-cutout-AABB-to-nearest-pour-edge'});
  }
  const boxes=[...groups.values()],sorted=values=>[...new Set(values)].sort((a,b)=>a-b);
  const xs=sorted([...original.points.map(p=>p[0]),...boxes.flatMap(b=>[Math.max(box.x0,b.x0),Math.min(box.x1,b.x1)])].filter(x=>x>=box.x0&&x<=box.x1));
  const ys=sorted([...original.points.map(p=>p[1]),...boxes.flatMap(b=>[Math.max(box.y0,b.y0),Math.min(box.y1,b.y1)])].filter(y=>y>=box.y0&&y<=box.y1));
  if(xs.length*ys.length>65536)return reject('Footprint pour partition exceeds bounded complexity');
  const edges=new Map(),key=p=>p.join(','),add=(a,b)=>{const reverse=key(b)+'>'+key(a),forward=key(a)+'>'+key(b);
    if(edges.has(reverse))edges.delete(reverse);else edges.set(forward,[a,b]);};
  for(let i=0;i<xs.length-1;i++)for(let j=0;j<ys.length-1;j++){
    const x=(xs[i]+xs[i+1])/2,y=(ys[j]+ys[j+1])/2;
    if(outlinePointInset(original,x,y)<=0||boxes.some(b=>x>b.x0&&x<b.x1&&y>b.y0&&y<b.y1))continue;
    const p=[[xs[i],ys[j]],[xs[i+1],ys[j]],[xs[i+1],ys[j+1]],[xs[i],ys[j+1]]];
    p.forEach((a,k)=>add(a,p[(k+1)%4]));
  }
  if(!edges.size)return reject('Footprint keepouts consume the pour');
  const outgoing=new Map();
  for(const [a,b] of edges.values()){if(outgoing.has(key(a)))return reject('Pour touches itself at a keepout corner');outgoing.set(key(a),b);}
  const start=edges.values().next().value[0],points=[start];let p=outgoing.get(key(start));
  while(key(p)!==key(start)){points.push(p);if(points.length>edges.size||!outgoing.has(key(p)))return reject('Incomplete pour ring');p=outgoing.get(key(p));}
  if(points.length!==edges.size)return reject('Footprint obstacles create holes or disconnected pour regions');
  const corners=points.filter((p,i)=>{const a=points[(i+points.length-1)%points.length],b=points[(i+1)%points.length];return (p[0]-a[0])*(b[1]-p[1])!==(p[1]-a[1])*(b[0]-p[0]);});
  const path=[...corners[0],'L',...corners.slice(1).flat(),...corners[0]],outline=parseSimpleOutline(path);
  if(!outline.ok||outlinePolygonInset(original,outline.points)<-1e-7)return reject('Footprint notch is not a contained simple pour');
  return {...inset,path,bbox:outline.bbox,outline,method:inset.method+'+conservative-footprint-stroke-AABB-notch',
    ...(extensions.length?{circularCutoutNotches:extensions}:{} )};
}
