/** Long-axis normal for peripheral elongated pads; ambiguous shapes fail closed. */
export function outwardPadAxis(p,cx,cy){
  let angle,ratio;
  if(p.polygonPoints){
    const ps=p.polygonPoints,xx=ps.reduce((s,[x])=>s+(x-p.x)**2,0),yy=ps.reduce((s,[,y])=>s+(y-p.y)**2,0),xy=ps.reduce((s,[x,y])=>s+(x-p.x)*(y-p.y),0);
    const gap=Math.hypot(xx-yy,2*xy),large=(xx+yy+gap)/2,small=(xx+yy-gap)/2;
    ratio=large/Math.max(small,1e-12);angle=.5*Math.atan2(2*xy,xx-yy);
  }else{ratio=(Math.max(p.hw,p.hh)/Math.min(p.hw,p.hh))**2;angle=(p.ang||0)*Math.PI/180+(p.hw>=p.hh?0:Math.PI/2);}
  if(!Number.isFinite(ratio)||ratio<1.21)return null;
  let dx=Math.cos(angle),dy=Math.sin(angle),out=dx*(p.x-cx)+dy*(p.y-cy);
  if(Math.abs(out)<1e-6)return null;if(out<0){dx=-dx;dy=-dy;}
  return {dx,dy};
}
