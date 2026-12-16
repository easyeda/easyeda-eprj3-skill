/** Optional deterministic same-layer outward stems. No ground LINEs or signal exit vias. */
import {createHash} from 'node:crypto';
import {copperChangeFits,padDist} from './p2-pcbmaze.mjs';
import {outwardPadAxis} from './pcb-pad-axis.mjs';
export const fanoutPadKey=s=>String(s).replace(/\.([^.]*)$/,':$1');
export function signalFanoutOptions(raw,{refs,pins}={}){
  if(raw==null||raw===false)return {enabled:false};
  if(typeof raw!=='object'||Array.isArray(raw))throw Error('signalFanout须为对象或false');
  const allowed=['mode','minExtensionMil','maxExtensionMil','stepMil','coreRefs','exceptions'];
  for(const k of Object.keys(raw))if(!allowed.includes(k))throw Error('signalFanout未知字段: '+k);
  if(raw.mode!=='outward')throw Error('signalFanout.mode仅支持outward');
  const {minExtensionMil,maxExtensionMil}=raw,stepMil=raw.stepMil??maxExtensionMil-minExtensionMil;
  if(![minExtensionMil,maxExtensionMil].every(n=>Number.isFinite(n)&&n>0)||maxExtensionMil<minExtensionMil)throw Error('signalFanout需要正数最小/最大延伸距离，且最大不得小于最小');
  const step=stepMil===0&&minExtensionMil===maxExtensionMil?maxExtensionMil:stepMil;
  if(!Number.isFinite(step)||step<=0||Math.ceil((maxExtensionMil-minExtensionMil)/step)>128)throw Error('signalFanout.stepMil须为正数，候选不得超过129个');
  const coreRefs=raw.coreRefs;
  if(coreRefs!=null&&(!Array.isArray(coreRefs)||!coreRefs.length||new Set(coreRefs).size!==coreRefs.length||coreRefs.some(r=>typeof r!=='string'||!r||refs&&!refs.includes(r))))throw Error('signalFanout.coreRefs须引用不重复的实际器件');
  const exceptions=raw.exceptions??[];
  if(!Array.isArray(exceptions)||exceptions.some(e=>!e||Object.keys(e).some(k=>!['pad','reason'].includes(k))||typeof e.pad!=='string'||!e.pad||typeof e.reason!=='string'||!e.reason.trim()||pins&&!pins.includes(fanoutPadKey(e.pad))))throw Error('signalFanout.exceptions须有实际pad及非空reason');
  if(new Set(exceptions.map(e=>fanoutPadKey(e.pad))).size!==exceptions.length)throw Error('signalFanout例外焊盘重复');
  return {enabled:true,mode:'outward',minExtensionMil,maxExtensionMil,stepMil:step,coreRefs,exceptions:exceptions.map(e=>({...e,pad:fanoutPadKey(e.pad)}))};
}
/** No specctra pad may disappear. An outward stem is only a local departure and
 * must not replace the real pad as a router endpoint. */
export function routingEndpointPads(args,power){const map=new Map();for(const p of args.pads||[])map.set(p.k,p);for(const p of power?.routingPads||[])if(!p.anchorOnly)map.set(p.k,p);return [...map.values()];}
export function fanoutSignature(plan){
  const rounded=n=>Number(n.toFixed(4));
  const canonical={version:3,options:plan.options??null,cores:[...(plan.coreRefs||[])].sort(),stems:(plan.stems||[]).map(e=>({pad:e.pad,net:e.net,kind:e.kind,coreRegion:e.coreRegion?.map(p=>p.map(rounded))??null,parts:e.parts.map(l=>[l.layer,l.w,l.x1,l.y1,l.x2,l.y2].map(rounded)),requiredParts:requiredFanoutParts(plan,e).map(l=>[l.layer,l.w,l.x1,l.y1,l.x2,l.y2].map(rounded))})).sort((a,b)=>a.pad.localeCompare(b.pad)),exceptions:plan.exceptions||[],unplanned:plan.unplanned||[]};
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}
/** Only generated single straight signal stems distinguish minimum from preferred.
 * Legacy or unsupported plans retain their full declared geometry. */
export function requiredFanoutParts(plan,stem){
  const parts=stem.parts,minimum=plan.options?.minExtensionMil;
  if(stem.kind!=='SIGNAL_STEM'||parts.length!==1||!Number.isFinite(minimum)||minimum<=0
    ||!Number.isFinite(stem.extensionMil)||stem.extensionMil<minimum)return parts;
  const l=parts[0],length=Math.hypot(l.x2-l.x1,l.y2-l.y1);
  if(length<stem.extensionMil)return parts;
  const required=length-stem.extensionMil+minimum,t=required/length;
  return [{...l,x2:l.x1+(l.x2-l.x1)*t,y2:l.y1+(l.y2-l.y1)*t}];
}
function padCenterHull(pads){
  const points=[...new Map(pads.map(p=>[[p.x,p.y].join(','),[p.x,p.y]])).values()].sort((a,b)=>a[0]-b[0]||a[1]-b[1]);
  const cross=(a,b,c)=>(b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);
  const half=ps=>{const h=[];for(const p of ps){while(h.length>1&&cross(h.at(-2),h.at(-1),p)<=0)h.pop();h.push(p);}return h;};
  const lower=half(points),upper=half([...points].reverse());
  return [...lower.slice(0,-1),...upper.slice(0,-1)];
}
/** The pad-center hull is an outward-routing policy region, not a package/copper collision model. */
export function fanoutInwardBranches(stem,lines,vias=[]){
  if(stem.kind!=='SIGNAL_STEM')return [];
  const region=stem.coreRegion,tol=.15,conflicts=[];
  const enters=(a,b)=>{
    if(!region||region.length<3)return false;
    let lo=0,hi=1;
    for(let i=0;i<region.length;i++){
      const p=region[i],q=region[(i+1)%region.length],ex=q[0]-p[0],ey=q[1]-p[1],length=Math.hypot(ex,ey);
      const distance=r=>(ex*(r[1]-p[1])-ey*(r[0]-p[0]))/length-tol;
      const da=distance(a),db=distance(b),delta=db-da;
      if(Math.abs(delta)<1e-12){if(da<=0)return false;continue;}
      const t=-da/delta;if(delta>0)lo=Math.max(lo,t);else hi=Math.min(hi,t);
      if(lo>=hi)return false;
    }
    return hi>lo&&hi>=0&&lo<=1;
  };
  for(const l of stem.parts){
    const length=Math.hypot(l.x2-l.x1,l.y2-l.y1),dx=(l.x2-l.x1)/length,dy=(l.y2-l.y1)/length;
    const project=p=>[(p[0]-l.x1)*dx+(p[1]-l.y1)*dy,(p[0]-l.x1)*dy-(p[1]-l.y1)*dx];
    for(const q of lines){
      if(q.net!==l.net||(q.layer??q.layerId)!==l.layer)continue;
      const a=[q.x1,q.y1],b=[q.x2,q.y2],pa=project(a),pb=project(b);
      const atOrigin=p=>Math.hypot(...p)<=tol;
      const reverse=atOrigin(pa)&&pb[0]<-tol||atOrigin(pb)&&pa[0]<-tol;
      if(reverse||enters(a,b))conflicts.push({kind:'line',id:q.id,reason:reverse?'INWARD_FROM_PAD':'CORE_INTERIOR_REENTRY'});
    }
    for(const v of vias)if(v.net===l.net&&enters([v.x,v.y],[v.x,v.y]))
      conflicts.push({kind:'via',id:v.id,reason:'CORE_INTERIOR_REENTRY'});
  }
  return conflicts;
}
export function planOutwardFanout(args,power){
  const options=signalFanoutOptions(args.signalFanout),routingPads=power.routingPads.map(p=>({...p})),lines=[],reservations=[],escapes=[],unplanned=[],stems=[];
  const result={lines,vias:[],reservations,escapes,unplanned,routingPads,coreRefs:new Set(),fanout:{enabled:options.enabled}};
  if(!options.enabled)return result;
  if(args.finePitchEscapes===false)throw Error('signalFanout不能与finePitchEscapes:false同时启用');
  const families=new Map();for(const p of args.pads){if(!families.has(p.ref))families.set(p.ref,[]);families.get(p.ref).push(p);}
  const selected=options.coreRefs??[...families].filter(([,ps])=>new Set(ps.filter(p=>!p.through).map(p=>String(p.num??p.k))).size>=16).map(([r])=>r);
  const active=new Set(args.nets.filter(n=>n.pins.length>=2).map(n=>n.name)),powerKeys=new Set(power.escapes.map(e=>e.pad)),except=new Set(options.exceptions.map(e=>e.pad));
  const availablePins=args.fanoutPartial?null:args.pads.map(p=>p.k);
  signalFanoutOptions(args.signalFanout,{refs:args.fanoutPartial?undefined:[...families.keys()],pins:availablePins});
  if(!selected.length&&!args.fanoutPartial)unplanned.push({reason:'NO_ELIGIBLE_PERIPHERAL_CORE'});
  const distances=[];for(let d=options.maxExtensionMil;d>options.minExtensionMil;d-=options.stepMil)distances.push(d);distances.push(options.minExtensionMil);
  for(const ref of selected){
    const ps=families.get(ref);if(!ps){if(!args.fanoutPartial)unplanned.push({core:ref,reason:'CORE_NOT_FOUND'});continue;}
    result.coreRefs.add(ref);
    if(new Set(ps.filter(p=>!p.through).map(p=>String(p.num??p.k))).size<16){unplanned.push({core:ref,reason:'CORE_REQUIRES_16_DISTINCT_SMD_PINS'});continue;}
    const cx=(Math.min(...ps.map(p=>p.x))+Math.max(...ps.map(p=>p.x)))/2,cy=(Math.min(...ps.map(p=>p.y))+Math.max(...ps.map(p=>p.y)))/2;
    const coreRegion=padCenterHull(ps.filter(p=>!p.through));
    for(const p of [...ps].sort((a,b)=>Number(b.net===args.groundNet)-Number(a.net===args.groundNet)||a.k.localeCompare(b.k))){
      if(p.through||powerKeys.has(p.k)||except.has(p.k)||(!active.has(p.net)&&p.net!==args.groundNet))continue;
      const normal=outwardPadAxis(p,cx,cy);if(!normal){unplanned.push({pad:p.k,reason:'NO_UNAMBIGUOUS_PAD_NORMAL'});continue;}
      const angle=Math.atan2(normal.dy,normal.dx),oct=Math.round(angle/(Math.PI/4))*Math.PI/4;
      if(Math.abs(angle-oct)>.01){unplanned.push({pad:p.k,reason:'NON_OCTILINEAR_PAD_NORMAL'});continue;}
      const dx=Math.cos(oct),dy=Math.sin(oct),w=args.netWidths?.[p.net]??args.defaultWidthMil??8;
      let lo=0,hi=Math.hypot(p.hw,p.hh)*2;for(let i=0;i<26;i++){const m=(lo+hi)/2;if(padDist(p.x+dx*m,p.y+dy*m,p)<=0)lo=m;else hi=m;}
      let chosen;
      for(const extensionMil of distances){
        const l={net:p.net,layer:p.layer,x1:p.x,y1:p.y,x2:p.x+dx*(hi+extensionMil),y2:p.y+dy*(hi+extensionMil),w};
        const others=[...power.lines,...lines,...reservations,...(args.initialCopper?.lines||[])];
        const ctx={...args,pads:[...args.pads,...power.routingPads.filter(p=>p.anchorOnly)],vias:[...power.vias,...(args.initialCopper?.vias||[])],netPairs:args.dpPairs||[]};
        // Ordinary outward stems intentionally carry no via. Their target
        // width and real endpoint remain the only release requirement here.
        if(copperChangeFits([l],others,ctx)){chosen={l,extensionMil};break;}
      }
      if(!chosen){unplanned.push({pad:p.k,net:p.net,reason:'NO_CLEAR_OUTWARD_STEM'});continue;}
      const ground=p.net===args.groundNet,l=chosen.l,e={pad:p.k,net:p.net,layer:p.layer,widthMil:w,exit:[l.x2,l.y2],via:false,kind:ground?'POUR_CORRIDOR_RESERVATION':'SIGNAL_STEM',direction:'OUTWARD',extensionMil:chosen.extensionMil,coreRegion,parts:[l]};
      stems.push(e);escapes.push(e);if(ground){reservations.push(l);continue;}lines.push(l);
      const i=routingPads.findIndex(q=>q.k===p.k);routingPads[i]={...routingPads[i],k:p.k+'@physical',multi:false};
      routingPads.push({...p,x:l.x2,y:l.y2,rx:l.x2,ry:l.y2,shape:'ELLIPSE',hw:w/2,hh:w/2,ang:0,through:false,hole:null,polygonPoints:undefined,layoutEnvelopeOnly:false,anchorOnly:true});
    }
  }
  result.fanout={enabled:true,options,coreRefs:[...result.coreRefs],exceptions:options.exceptions,stems,unplanned,status:unplanned.length?'UNPLANNED':'PLANNED_NOT_ROUTED'};result.fanout.signature=fanoutSignature(result.fanout);return result;
}
/** Centerline interval coverage, allowing native splitting/merging but not a missing bridge. */
export function verifyFanoutLines(plan,lines,vias=[]){
  if(!plan?.enabled)return {ok:true,status:'DISABLED',checks:[]};
  const except=new Set((plan.exceptions||[]).map(e=>fanoutPadKey(e.pad)));
  const checks=[],tol=.15;
  for(const stem of plan.stems.filter(e=>e.kind==='SIGNAL_STEM'&&!except.has(fanoutPadKey(e.pad))))for(const l of stem.parts){
    const length=Math.hypot(l.x2-l.x1,l.y2-l.y1),dx=(l.x2-l.x1)/length,dy=(l.y2-l.y1)/length,spans=[];
    for(const q of lines){if(q.net!==l.net||q.layer!==l.layer||q.w<l.w-.005)continue;
      const project=(x,y)=>[(x-l.x1)*dx+(y-l.y1)*dy,Math.abs((x-l.x1)*dy-(y-l.y1)*dx)],a=project(q.x1,q.y1),b=project(q.x2,q.y2);
      if(a[1]<=tol&&b[1]<=tol)spans.push([Math.min(a[0],b[0]),Math.max(a[0],b[0])]);
    }
    spans.sort((a,b)=>a[0]-b[0]);let reach=0;for(const [lo,hi]of spans){if(hi<reach-tol)continue;if(lo>reach+tol)break;reach=Math.max(reach,hi);}
    const required=requiredFanoutParts(plan,stem)[stem.parts.indexOf(l)];
    const requiredLength=Math.hypot(required.x2-required.x1,required.y2-required.y1);
    const limit=Number.isFinite(plan.options?.minExtensionMil)&&Number.isFinite(stem.extensionMil)?requiredLength:0;
    const project=(x,y)=>[(x-l.x1)*dx+(y-l.y1)*dy,(x-l.x1)*dy-(y-l.y1)*dx];
    const early=[];
    if(limit>tol){
      for(const q of lines){
        if(q.net!==l.net||q.layer!==l.layer)continue;
        const a=project(q.x1,q.y1),b=project(q.x2,q.y2);
        if(Math.abs(a[1])<=tol&&Math.abs(b[1])<=tol)continue;
        // Detect a branch ending on, or crossing, the protected centerline.
        let t=null;
        if(Math.abs(a[1])<=tol)t=a[0];
        else if(Math.abs(b[1])<=tol)t=b[0];
        else if(a[1]*b[1]<0)t=a[0]+(b[0]-a[0])*(-a[1])/(b[1]-a[1]);
        if(t!==null&&t>=-tol&&t<limit-tol)early.push({kind:'line',id:q.id,atMil:t});
      }
      for(const v of vias){
        if(v.net!==l.net)continue;
        const [t,offset]=project(v.x,v.y);
        const diameter=v.diameterMil??v.diameter;
        const overlap=Number.isFinite(diameter)&&diameter>0?diameter/2+l.w/2:tol;
        if(Math.abs(offset)<=overlap+tol&&t>=-tol&&t<limit-tol)early.push({kind:'via',id:v.id,atMil:t});
      }
    }
    const inward=fanoutInwardBranches(stem,lines,vias);
    checks.push({pad:stem.pad,net:stem.net,layer:l.layer,requiredMil:requiredLength,preferredMil:length,coveredMil:Math.min(length,Math.max(0,reach)),
      preferredCovered:reach>=length-tol,earlyBranches:early,inwardBranches:inward,ok:reach>=requiredLength-tol&&!early.length&&!inward.length});
  }
  const ok=!plan.unplanned?.length&&checks.every(c=>c.ok);return {ok,status:ok?'PASS':'FAIL',signature:plan.signature,checks,unplanned:plan.unplanned||[],scope:'Actual same-net/layer stem coverage, early branches and inward reentry into the native pad-center hull; ground reservations are not connectivity evidence and the hull is not a package collision model.'};
}

