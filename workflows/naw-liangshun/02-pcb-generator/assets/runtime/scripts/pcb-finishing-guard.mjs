/** Preserve every existing pad connection and mandatory span during cosmetic finishing. */
import {brokenSignalNets} from './pcb-connectivity.mjs';
const covered=(l,lines)=>{
  const length=Math.hypot(l.x2-l.x1,l.y2-l.y1);if(length<1e-9)return true;
  const dx=(l.x2-l.x1)/length,dy=(l.y2-l.y1)/length,tol=.15,spans=[];
  for(const q of lines){if(q.net!==l.net||q.layer!==l.layer||q.w<l.w-.005)continue;
    const at=(x,y)=>[(x-l.x1)*dx+(y-l.y1)*dy,Math.abs((x-l.x1)*dy-(y-l.y1)*dx)];
    const a=at(q.x1,q.y1),b=at(q.x2,q.y2);if(a[1]<=tol&&b[1]<=tol)spans.push([Math.min(a[0],b[0]),Math.max(a[0],b[0])]);
  }
  spans.sort((a,b)=>a[0]-b[0]);let reach=0;for(const [lo,hi]of spans){if(hi<reach-tol)continue;if(lo>reach+tol)break;reach=Math.max(reach,hi);}return reach>=length-tol;
};
export function retainCopperTopology({pads,vias,beforeVias=vias,before,after,protectedLines=[],copperLayers=4}){
  const options={isGround:()=>false,copperLayers},base=new Map(brokenSignalNets({pads,lines:before,vias:beforeVias},options).map(n=>[n.net,n]));
  const proposed=new Map(brokenSignalNets({pads,lines:after,vias},options).map(n=>[n.net,n])),rejected=[];
  for(const [net,n]of proposed){
    const groupByPad=new Map(n.groups.flatMap((g,i)=>g.map(k=>[k,i])));
    const groups=base.get(net)?.groups??[pads.filter(p=>p.net===net).map(p=>p.k)];
    if(groups.some(g=>new Set(g.map(k=>groupByPad.get(k))).size>1))rejected.push({net,reason:'PAD_CONNECTION_LOST'});
  }
  for(const l of protectedLines){if(covered(l,before)&&!covered(l,after)&&!rejected.some(r=>r.net===l.net))rejected.push({net:l.net,reason:'PROTECTED_SPAN_LOST'});}
  const restore=new Set(rejected.map(r=>r.net));
  return {lines:[...after.filter(l=>!restore.has(l.net)),...before.filter(l=>restore.has(l.net)).map(l=>({...l}))],
    vias:[...vias.filter(v=>!restore.has(v.net)),...beforeVias.filter(v=>restore.has(v.net)).map(v=>({...v}))],rejected,
    scope:'Per-net rollback of finishing that splits any previously connected pad group or removes an existing mandatory span; native/cold proof is still required.'};
}
