/** One closed simple straight board boundary, including concave edge notches. */
import { orientationSign, segmentsIntersect2d } from './pcb-segment-geometry.mjs';

const EPS=1e-7,MAX_VERTICES=1024,parsedOutlines=new WeakSet();
const finite=values=>values.every(Number.isFinite);
const samePoint=(a,b,tolerance=EPS)=>Math.hypot(a[0]-b[0],a[1]-b[1])<=tolerance;
const validBox=b=>b&&finite([b.x0,b.y0,b.x1,b.y1])&&b.x0<b.x1&&b.y0<b.y1;
const pointSegment=(x,y,s)=>{
  const dx=s.x2-s.x1,dy=s.y2-s.y1,length=Math.hypot(dx,dy);
  if(!length)return Math.hypot(x-s.x1,y-s.y1);
  const ux=dx/length,uy=dy/length,t=Math.max(0,Math.min(length,(x-s.x1)*ux+(y-s.y1)*uy));
  return Math.hypot(x-s.x1-t*ux,y-s.y1-t*uy);
};
const intersects=(a,b)=>segmentsIntersect2d(a.x1,a.y1,a.x2,a.y2,b.x1,b.y1,b.x2,b.y2);
const segmentDistance=(a,b)=>intersects(a,b)?0:Math.min(pointSegment(a.x1,a.y1,b),pointSegment(a.x2,a.y2,b),pointSegment(b.x1,b.y1,a),pointSegment(b.x2,b.y2,a));
const boundsOf=points=>({x0:Math.min(...points.map(p=>p[0])),x1:Math.max(...points.map(p=>p[0])),y0:Math.min(...points.map(p=>p[1])),y1:Math.max(...points.map(p=>p[1]))});
const toPath=points=>[...points[0],'L',...points.slice(1).flat(),...points[0]];
const error=reason=>({ok:false,reason});

export function parseSimpleOutline(input) {
  if(input&&typeof input==='object'&&parsedOutlines.has(input))return input;
  const outline=Array.isArray(input)?{path:input}:input;
  if(!outline||outline.error||outline.closed===false||outline.count!==undefined&&outline.count!==1)return error(outline?.error||'Expected one closed board outline');
  let path=outline.path,source='actual-simple-polygon';
  if(path===undefined){
    if(outline.reader||outline.id||!validBox(outline.bbox))return error('Native outline path is missing or explicit rectangle is invalid');
    const b=outline.bbox;path=[b.x0,b.y0,'L',b.x1,b.y0,b.x1,b.y1,b.x0,b.y1,b.x0,b.y0];source='explicit-rectangle';
  }
  if(Array.isArray(path?.[0])&&path.length===1)path=path[0];
  if(!Array.isArray(path)||path.length<8||path.length>MAX_VERTICES*3+3)return error('Invalid or oversized outline path');
  const numbers=[];let previousLine=false;
  for(const value of path){
    if(value==='L'){
      if(numbers.length<2||numbers.length%2||previousLine)return error('Misplaced straight-line command');
      previousLine=true;
    }else{
      if(typeof value!=='number'||!Number.isFinite(value))return error('Only finite straight-line coordinates are supported; curves and multiple rings are unsupported');
      numbers.push(value);previousLine=false;
    }
  }
  if(previousLine||numbers.length<8||numbers.length%2||numbers.length/2-1>MAX_VERTICES)return error('Incomplete outline coordinate pairs');
  const closed=Array.from({length:numbers.length/2},(_,i)=>[numbers[i*2],numbers[i*2+1]]);
  if(!samePoint(closed[0],closed.at(-1)))return error('Outline path is not closed');
  const points=closed.slice(0,-1),segments=points.map((p,i)=>({x1:p[0],y1:p[1],x2:points[(i+1)%points.length][0],y2:points[(i+1)%points.length][1]}));
  for(let i=0;i<points.length;i++){
    if(samePoint(points[i],points[(i+1)%points.length]))return error('Outline has a repeated vertex or zero-length edge');
    const a=points[(i+points.length-1)%points.length],b=points[i],c=points[(i+1)%points.length];
    if(orientationSign(...a,...b,...c)===0&&(a[0]-b[0])*(c[0]-b[0])+(a[1]-b[1])*(c[1]-b[1])>0)return error('Outline retraces an adjacent edge');
    for(let j=i+1;j<points.length;j++){
      if(j===i+1||i===0&&j===points.length-1)continue;
      if(segmentDistance(segments[i],segments[j])<=EPS)return error('Outline self-intersects, touches itself, or has repeated edges');
    }
  }
  const [originX,originY]=points[0];
  const twiceArea=points.reduce((sum,p,i)=>{const q=points[(i+1)%points.length];return sum+(p[0]-originX)*(q[1]-originY)-(p[1]-originY)*(q[0]-originX);},0);
  const bbox=boundsOf(points);
  if(!Number.isFinite(twiceArea)||Math.abs(twiceArea)<=EPS*EPS||!validBox(bbox))return error('Outline has no measurable enclosed area');
  if(outline.bbox&&(!validBox(outline.bbox)||Object.keys(bbox).some(k=>Math.abs(bbox[k]-outline.bbox[k])>EPS)))return error('Actual outline and declared bounds differ');
  const rectangular=segments.every(s=>s.x1===s.x2&&[bbox.x0,bbox.x1].includes(s.x1)||s.y1===s.y2&&[bbox.y0,bbox.y1].includes(s.y1));
  const result=Object.freeze({ok:true,source,rectangular,bbox:Object.freeze(bbox),points:Object.freeze(points.map(Object.freeze)),
    segments:Object.freeze(segments.map(Object.freeze)),path:Object.freeze(toPath(points)),orientation:Math.sign(twiceArea)});
  parsedOutlines.add(result);return result;
}

function pointInset(parsed,x,y){
  const distance=Math.min(...parsed.segments.map(s=>pointSegment(x,y,s)));
  if(distance<=EPS)return 0;
  let winding=0;
  for(const s of parsed.segments){
    const side=orientationSign(s.x1,s.y1,s.x2,s.y2,x,y);
    if(s.y1<=y&&s.y2>y&&side>0)winding++;
    else if(s.y1>y&&s.y2<=y&&side<0)winding--;
  }
  return winding?distance:-distance;
}
export function outlinePointInset(outline,x,y){
  const parsed=parseSimpleOutline(outline);
  return parsed.ok&&finite([x,y])?pointInset(parsed,x,y):null;
}

/** Partition at every boundary intersection, so a thin notch cannot hide between samples. */
function segmentContainment(parsed,s){
  const dx=s.x2-s.x1,dy=s.y2-s.y1,length=Math.hypot(dx,dy);
  if(length<=EPS){const inset=pointInset(parsed,s.x1,s.y1);return {inside:inset>=0,outsideDepth:Math.max(0,-inset)};}
  const ts=[0,1],project=(x,y)=>Math.abs(dx)>=Math.abs(dy)?(x-s.x1)/dx:(y-s.y1)/dy;
  for(const e of parsed.segments){
    if(!intersects(s,e))continue;
    const ex=e.x2-e.x1,ey=e.y2-e.y1,den=dx*ey-dy*ex;
    if(den===0){
      if(orientationSign(s.x1,s.y1,s.x2,s.y2,e.x1,e.y1)!==0||orientationSign(s.x1,s.y1,s.x2,s.y2,e.x2,e.y2)!==0)return {inside:false,outsideDepth:EPS*4};
      ts.push(project(e.x1,e.y1),project(e.x2,e.y2));
    }
    else{const t=((e.x1-s.x1)*ey-(e.y1-s.y1)*ex)/den;if(!Number.isFinite(t))return {inside:false,outsideDepth:EPS*4};ts.push(t);}
  }
  const knots=ts.filter(t=>t>=0&&t<=1).sort((a,b)=>a-b),probes=[...knots];
  for(let i=1;i<knots.length;i++)if(knots[i]>knots[i-1])probes.push((knots[i]+knots[i-1])/2);
  const outsideDepth=Math.max(0,...probes.map(t=>-pointInset(parsed,s.x1+t*dx,s.y1+t*dy)));
  return {inside:outsideDepth===0,outsideDepth};
}
export function outlineSegmentInset(outline,segment,radiusMil=0){
  const parsed=parseSimpleOutline(outline),s=segment;
  if(!parsed.ok||!s||!finite([s.x1,s.y1,s.x2,s.y2,radiusMil])||radiusMil<0)return null;
  const containment=segmentContainment(parsed,s),distance=Math.min(...parsed.segments.map(e=>segmentDistance(s,e)));
  if(!Number.isFinite(distance))return null;
  return containment.inside?distance-radiusMil:-Math.max(EPS*4,containment.outsideDepth)-radiusMil;
}
export function outlinePolygonInset(outline,points){
  const parsed=parseSimpleOutline(outline);
  if(!parsed.ok||!Array.isArray(points)||points.length<3)return null;
  const ps=points.map(p=>Array.isArray(p)?p:[p?.x,p?.y]);
  if(ps.some(p=>p.length!==2||!finite(p)))return null;
  const shape=parseSimpleOutline({path:toPath(ps)});if(!shape.ok)return null;
  const insets=shape.segments.map(s=>outlineSegmentInset(parsed,s));
  return insets.some(n=>n===null)?null:Math.min(...insets);
}
export function outlineBoxInset(outline,box){
  if(!validBox(box))return null;
  return outlinePolygonInset(outline,[[box.x0,box.y0],[box.x1,box.y0],[box.x1,box.y1],[box.x0,box.y1]]);
}

function corners(points){return points.filter((p,i)=>orientationSign(...points[(i+points.length-1)%points.length],...p,...points[(i+1)%points.length])!==0);}
export function sameSimpleOutline(a,b,toleranceMil=.11){
  if(!Number.isFinite(toleranceMil)||toleranceMil<0)return false;
  const first=parseSimpleOutline(a),second=parseSimpleOutline(b);if(!first.ok||!second.ok)return false;
  const x=corners(first.points),y=corners(second.points);if(x.length!==y.length)return false;
  return [y,[...y].reverse()].some(ps=>ps.some((_,start)=>x.every((p,i)=>samePoint(p,ps[(start+i)%ps.length],toleranceMil))));
}
