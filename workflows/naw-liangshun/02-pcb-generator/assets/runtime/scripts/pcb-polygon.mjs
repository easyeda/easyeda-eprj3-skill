/** Exact simple straight copper polygons, in global mil coordinates. */
const cross=(a,b,c)=>(b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);
const pointSegment=(x,y,a,b)=>{const dx=b[0]-a[0],dy=b[1]-a[1],den=dx*dx+dy*dy;
  const t=den?Math.max(0,Math.min(1,((x-a[0])*dx+(y-a[1])*dy)/den)):0;
  return Math.hypot(x-a[0]-t*dx,y-a[1]-t*dy);};
export function validateSimplePolygon(points){
  if(!Array.isArray(points)||points.length<3||points.some(p=>!Array.isArray(p)||p.length!==2||!p.every(Number.isFinite)))throw new Error('多边形顶点无效');
  let area=0;
  for(let i=0;i<points.length;i++){
    const a=points[i],b=points[(i+1)%points.length];
    if(Math.hypot(b[0]-a[0],b[1]-a[1])<1e-8)throw new Error('多边形含重复顶点/零长边');
    area+=a[0]*b[1]-a[1]*b[0];
    for(let j=i+2;j<points.length;j++){
      if(i===0&&j===points.length-1)continue;
      const d=points[j],e=points[(j+1)%points.length],ab1=cross(a,b,d),ab2=cross(a,b,e),de1=cross(d,e,a),de2=cross(d,e,b);
      if(ab1*ab2<0&&de1*de2<0 || Math.min(pointSegment(d[0],d[1],a,b),pointSegment(e[0],e[1],a,b),pointSegment(a[0],a[1],d,e),pointSegment(b[0],b[1],d,e))<1e-8)
        throw new Error('多边形自交或重复边');
    }
  }
  if(Math.abs(area)<1e-8)throw new Error('多边形面积为零');
  return points;
}
export function validateConvexPolygon(points){
  validateSimplePolygon(points);
  const signs=new Set(points.map((a,i)=>cross(a,points[(i+1)%points.length],points[(i+2)%points.length])).filter(z=>Math.abs(z)>1e-8).map(Math.sign));
  if(signs.size!==1)throw new Error('凹多边形铜形尚未支持');
  return points;
}
export function polygonSignedDistance(x,y,points){
  if(!Array.isArray(points)||points.length<3)throw new Error('缺实际多边形铜形');
  let distance=Infinity,inside=false;
  for(let i=0;i<points.length;i++){
    const a=points[i],b=points[(i+1)%points.length];
    distance=Math.min(distance,pointSegment(x,y,a,b));
    if((a[1]>y)!==(b[1]>y)&&x<(b[0]-a[0])*(y-a[1])/(b[1]-a[1])+a[0])inside=!inside;
  }
  return distance<1e-8?0:inside?-distance:distance;
}
