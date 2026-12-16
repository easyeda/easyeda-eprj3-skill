/** Optional placement congestion proxy. These finite corridors are never PCB copper. */
import {pcbRules} from '../../scripts/pcb-rules.mjs';

export function escapeCorridorOptions(pcb={},refs){
  const raw=pcb.escapeCorridors;
  if(raw==null||raw===false)return {enabled:false};
  if(typeof raw!=='object'||Array.isArray(raw))throw Error('escapeCorridors 须为对象或 false');
  for(const key of Object.keys(raw))if(!['lengthMil','preferredLengthMil','exceptions','widthMil','weight','mode','coreRefs'].includes(key))throw Error('escapeCorridors 未知字段: '+key);
  if(!Number.isFinite(raw.lengthMil)||raw.lengthMil<=0)throw Error('escapeCorridors.lengthMil 须为正有限 mil 数值');
  if(raw.widthMil!=null&&(!Number.isFinite(raw.widthMil)||raw.widthMil<=0))throw Error('escapeCorridors.widthMil 须为正有限 mil 数值');
  if(raw.weight!=null&&(!Number.isFinite(raw.weight)||raw.weight<0))throw Error('escapeCorridors.weight 须为非负有限数值');
  const mode=raw.mode??'prefer';if(!['prefer','hard'].includes(mode))throw Error('escapeCorridors.mode 仅支持 prefer/hard');
  if(raw.coreRefs!=null&&(!Array.isArray(raw.coreRefs)||!raw.coreRefs.length||raw.coreRefs.some(r=>typeof r!=='string'||!r||refs&&!refs.includes(r))||new Set(raw.coreRefs).size!==raw.coreRefs.length))throw Error('escapeCorridors.coreRefs 须引用不重复的实际器件');
  if(raw.preferredLengthMil!=null&&(!Number.isFinite(raw.preferredLengthMil)||raw.preferredLengthMil<raw.lengthMil))throw Error('preferredLengthMil must be at least lengthMil');
  const exceptions=raw.exceptions??[];
  if(!Array.isArray(exceptions)||exceptions.some(e=>!e||Object.keys(e).some(k=>!['pad','reason'].includes(k))||typeof e.pad!=='string'||!e.pad.includes('.')||typeof e.reason!=='string'||!e.reason.trim())||new Set(exceptions.map(e=>e.pad)).size!==exceptions.length)throw Error('escapeCorridors exceptions require unique pad and reason');
  return {enabled:true,lengthMil:raw.lengthMil,preferredLengthMil:raw.preferredLengthMil??raw.lengthMil,exceptions,widthMil:raw.widthMil,weight:raw.weight??1,mode,coreRefs:raw.coreRefs};
}

const shiftedBox=(n,x,y)=>({x0:n.local.x0+x,x1:n.local.x1+x,y0:n.local.y0+y,y1:n.local.y1+y});
const support=(p,dx,dy)=>{
  if(p.polygonPoints)return Math.max(...p.polygonPoints.map(([x,y])=>(x-p.x)*dx+(y-p.y)*dy));
  const a=(p.ang||0)*Math.PI/180,u=dx*Math.cos(a)+dy*Math.sin(a),v=-dx*Math.sin(a)+dy*Math.cos(a);
  return Math.abs(u)*p.hw+Math.abs(v)*p.hh;
};
function padAxis(p,cx,cy){
  let angle,ratio;
  if(p.polygonPoints){
    const ps=p.polygonPoints,xx=ps.reduce((s,[x])=>s+(x-p.x)**2,0),yy=ps.reduce((s,[,y])=>s+(y-p.y)**2,0),xy=ps.reduce((s,[x,y])=>s+(x-p.x)*(y-p.y),0);
    const gap=Math.hypot(xx-yy,2*xy),large=(xx+yy+gap)/2,small=(xx+yy-gap)/2;
    ratio=large/Math.max(small,1e-12);angle=.5*Math.atan2(2*xy,xx-yy);
  }else{ratio=(Math.max(p.hw,p.hh)/Math.min(p.hw,p.hh))**2;angle=(p.ang||0)*Math.PI/180+(p.hw>=p.hh?0:Math.PI/2);}
  if(!Number.isFinite(ratio)||ratio<1.21)return null;
  let dx=Math.cos(angle),dy=Math.sin(angle),out=dx*(p.x-cx)+dy*(p.y-cy);
  if(Math.abs(out)<1e-6)return null;
  if(out<0){dx=-dx;dy=-dy;}
  return {dx,dy};
}

/** SAT: finite oriented corridor rectangle versus conservative package envelope. */
function intersects(c,b,dx=0,dy=0){
  const x=c.x+dx,y=c.y+dy,ex=c.ex+dx,ey=c.ey+dy,r=c.widthMil/2;
  const minX=Math.min(x,ex)-Math.abs(c.dy)*r,maxX=Math.max(x,ex)+Math.abs(c.dy)*r;
  const minY=Math.min(y,ey)-Math.abs(c.dx)*r,maxY=Math.max(y,ey)+Math.abs(c.dx)*r;
  if(b.x1<=minX+.01||b.x0>=maxX-.01||b.y1<=minY+.01||b.y0>=maxY-.01)return false;
  for(const [ax,ay]of [[c.dx,c.dy],[-c.dy,c.dx]]){
    const bp=[[b.x0,b.y0],[b.x1,b.y0],[b.x1,b.y1],[b.x0,b.y1]].map(([px,py])=>px*ax+py*ay);
    const cp=[[x-c.dy*r,y+c.dx*r],[x+c.dy*r,y-c.dx*r],[ex-c.dy*r,ey+c.dx*r],[ex+c.dy*r,ey-c.dx*r]].map(([px,py])=>px*ax+py*ay);
    if(Math.max(...bp)<=Math.min(...cp)+.01||Math.min(...bp)>=Math.max(...cp)-.01)return false;
  }
  return true;
}

export function escapeCorridorPolicy(nodes,circuit){
  const pcb=circuit.pcb||{},options=escapeCorridorOptions(pcb,nodes.map(n=>n.ref)),templates=new Map(),unsupported=[];
  if(options.enabled){
    const active=new Set((circuit.nets||circuit.expectGroups||[]).filter(n=>n.pins.length>=2).map(n=>n.name));
    const actualPins=new Set(nodes.flatMap(n=>n.pads.map(p=>n.ref+'.'+String(p.num??p.k?.split(':').at(-1)))));
    for(const e of options.exceptions)if(!actualPins.has(e.pad))throw Error('Unknown escape exception pad: '+e.pad);
    const except=new Set(options.exceptions.map(e=>e.pad));
    const selected=options.coreRefs&&new Set(options.coreRefs);
    for(const n of nodes){
      const pads=n.pads.filter(p=>!p.through),count=new Set(pads.map(p=>String(p.num??p.k))).size;
      if(selected?!selected.has(n.ref):count<16)continue;
      if(count<16){unsupported.push({core:n.ref,reason:'CORE_REQUIRES_16_DISTINCT_SMD_PINS'});continue;}
      const cx=(Math.min(...pads.map(p=>p.x))+Math.max(...pads.map(p=>p.x)))/2,cy=(Math.min(...pads.map(p=>p.y))+Math.max(...pads.map(p=>p.y)))/2,cs=[];
      for(const p of pads){
        if(!p.net||!active.has(p.net)||except.has(n.ref+'.'+String(p.num??p.k?.split(':').at(-1))))continue;
        const axis=padAxis(p,cx,cy);
        if(!axis){unsupported.push({core:n.ref,pad:p.k,reason:'NO_UNAMBIGUOUS_PERIPHERAL_PAD_NORMAL'});continue;}
        const {dx,dy}=axis,edge=support(p,dx,dy),rail=(pcb.powerNets||[]).find(r=>(r.name??r)===p.net);
        const track=pcb.netWidths?.[p.net]??rail?.widthMil??pcb.signalWidthMil??8,widthMil=options.widthMil??track+2*pcbRules.padTrack;
        if(!Number.isFinite(widthMil)||widthMil<=0)throw Error('escapeCorridors 无法取得有效通道宽度: '+p.net);
        cs.push({core:n.ref,pad:p.k,net:p.net,layer:p.layer,x:p.x+dx*edge,y:p.y+dy*edge,ex:p.x+dx*(edge+options.lengthMil),ey:p.y+dy*(edge+options.lengthMil),dx,dy,widthMil});
      }
      templates.set(n.ref,{node:n,corridors:cs});
    }
    if(!templates.size&&!unsupported.length)unsupported.push({reason:'NO_ELIGIBLE_CORE'});
  }
  const between=(core,x,y,other,ox,oy)=>{
    const t=templates.get(core.ref);if(!t||core.ref===other.ref||(!other.through&&core.layer!==other.layer))return [];
    const b=shiftedBox(other,ox,oy);
    return t.corridors.filter(c=>intersects(c,b,x-core.x,y-core.y));
  };
  const impact=(node,x,y,placed)=>{
    let cost=0,hits=0;
    for(const p of placed){const n=p.node??nodes.find(n=>n.ref===p.ref);if(!n)continue;
      for(const [core,cx,cy,other,ox,oy]of [[n,p.x,p.y,node,x,y],[node,x,y,n,p.x,p.y]]){
        const blocked=between(core,cx,cy,other,ox,oy).length,total=templates.get(core.ref)?.corridors.length||1;
        hits+=blocked;cost+=blocked/total;
      }
    }
    return {hits,cost:options.enabled?cost*options.lengthMil**2*options.weight:0};
  };
  const audit=()=>{
    const issues=[],cores=[],preferred=[];
    for(const {node,corridors}of templates.values()){
      const blocked=new Set();
      for(const other of nodes)for(const c of between(node,node.x,node.y,other,other.x,other.y)){
        blocked.add(c.pad);issues.push({core:node.ref,pad:c.pad,net:c.net,component:other.ref,layer:c.layer});
      }
      if(options.preferredLengthMil>options.lengthMil)for(const other of nodes){
        if(node.ref===other.ref||(!other.through&&node.layer!==other.layer))continue;
        for(const c of corridors){const extended={...c,ex:c.x+c.dx*options.preferredLengthMil,ey:c.y+c.dy*options.preferredLengthMil};
          if(intersects(extended,shiftedBox(other,other.x,other.y)))preferred.push({core:node.ref,pad:c.pad,component:other.ref,net:c.net});
        }
      }
      cores.push({ref:node.ref,pads:corridors.length,blockedPads:blocked.size,blockedRatio:corridors.length?blocked.size/corridors.length:null});
    }
    return {ok:!options.enabled||options.mode!=='hard'||(!issues.length&&!unsupported.length),configured:options.enabled,...options,cores,unsupported,violations:issues,
      preferredViolations:preferred,
      status:!options.enabled?'DISABLED':options.mode==='hard'?(unsupported.length?'NOT_VERIFIED':issues.length?'FAIL':'PASS'):'CONGESTION_DIAGNOSTIC',
      scope:'Finite corridors from supported pad long-axis normals, starting at copper edge; package-envelope congestion proxy. Does not prove routability, ground-pour connectivity or decoupling performance.'};
  };
  return {options,templates,unsupported,between,impact,audit};
}
