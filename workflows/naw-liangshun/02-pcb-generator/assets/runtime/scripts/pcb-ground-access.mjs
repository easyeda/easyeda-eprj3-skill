/** Pre-route ground access: real outside-pad vias and virtual pour corridors, never ground tracks. */
import {createHash} from 'node:crypto';
import {copperChangeFits,copperViaFits,padDist,distSegSeg,segmentPadDistance} from './p2-pcbmaze.mjs';
import {pcbRules} from './pcb-rules.mjs';
import {parseSimpleOutline,outlinePointInset,outlineSegmentInset} from './pcb-simple-outline.mjs';
import {routingCopperOutline,copperBoundaryCheck} from './pcb-copper-boundary.mjs';
const sha=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const pointDistance=(x,y,l)=>distSegSeg(x,y,x,y,l.x1,l.y1,l.x2,l.y2);
const boardOutline=ctx=>ctx.outline!==undefined||ctx.bounds||ctx.outlineSegs?.length
  ?parseSimpleOutline(routingCopperOutline(ctx)):null;
export function groundCorridorFits(parts,ctx){
  const outline=boardOutline(ctx);
  if(outline&&!outline.ok)return false;
  return copperChangeFits(parts,ctx.lines,ctx)&&parts.every(l=>
  (ctx.footprintBoundaries===undefined||copperBoundaryCheck(routingCopperOutline(ctx),{...l,widthMil:l.w},pcbRules.planeEdge+.1,ctx.footprintBoundaries).status==='PASS')
  &&
  (!outline||outlineSegmentInset(outline,l,l.w/2)>=pcbRules.planeEdge+.1)
  &&
  ctx.lines.every(q=>q.net===l.net||q.layer!==l.layer||distSegSeg(l.x1,l.y1,l.x2,l.y2,q.x1,q.y1,q.x2,q.y2)-(l.w+q.w)/2>=pcbRules.planeTrack+.1)
  &&ctx.pads.every(p=>p.net===l.net||!p.through&&p.layer!==l.layer||segmentPadDistance(l,p)-l.w/2>=pcbRules.planePad+.1)
  &&ctx.vias.every(v=>v.net===l.net||pointDistance(v.x,v.y,l)-(v.diameter??pcbRules.viaDiameter)/2-l.w/2>=pcbRules.planeVia+.1)
  &&(ctx.outlineSegs||[]).every(e=>{const s=Array.isArray(e)?{x1:e[0],y1:e[1],x2:e[2],y2:e[3]}:e;
    return distSegSeg(l.x1,l.y1,l.x2,l.y2,s.x1,s.y1,s.x2,s.y2)-l.w/2>=pcbRules.planeEdge+.1;}));
}
export function groundLandingHaloFits(v,width,ctx){
  const r=v.diameter/2+width,point={x1:v.x,y1:v.y,x2:v.x,y2:v.y};
  const outline=boardOutline(ctx);
  if(outline&&(!outline.ok||outlinePointInset(outline,v.x,v.y)<r+pcbRules.planeEdge+.1))return false;
  if(ctx.footprintBoundaries!==undefined&&copperBoundaryCheck(routingCopperOutline(ctx),{x:v.x,y:v.y,diameterMil:r*2},pcbRules.planeEdge+.1,ctx.footprintBoundaries).status!=='PASS')return false;
  const layers=ctx.copperLayers===4?[ctx.groundLayer,1,2,16].filter((l,i,a)=>[1,2,15,16].includes(l)&&a.indexOf(l)===i):[1,2];
  // The plated via needs a clear connection into at least one real pour layer.
  // Physical barrel clearance on all layers is checked separately above.
  return layers.some(layer=>ctx.pads.every(p=>p.net===v.net||!p.through&&p.layer!==layer||segmentPadDistance(point,p)-r>=pcbRules.planePad+.1)
    &&ctx.vias.every(q=>q.net===v.net||Math.hypot(v.x-q.x,v.y-q.y)-r-q.diameter/2>=pcbRules.planeVia+.1)
    &&ctx.lines.every(l=>l.net===v.net||l.layer!==layer||pointDistance(v.x,v.y,l)-r-l.w/2>=pcbRules.planeTrack+.1));
}
export function groundAccessOptions(raw){
  if(raw==null||raw===false)return {enabled:false};
  if(!raw||typeof raw!=='object'||Array.isArray(raw))throw Error('groundAccess须为对象或false');
  for(const k of Object.keys(raw))if(!['widthMil','minExtensionMil','maxExtensionMil','stepMil','inPadVias'].includes(k))throw Error('groundAccess未知字段: '+k);
  const {widthMil,minExtensionMil,maxExtensionMil,stepMil}=raw;
  if(!Number.isFinite(widthMil)||widthMil<pcbRules.trackMin||widthMil>pcbRules.trackMax)throw Error('groundAccess.widthMil超出物理线宽范围');
  if(![minExtensionMil,maxExtensionMil,stepMil].every(n=>Number.isFinite(n)&&n>0)||maxExtensionMil<minExtensionMil||Math.ceil((maxExtensionMil-minExtensionMil)/stepMil)>128)throw Error('groundAccess距离无效或候选超过129个');
  if(raw.inPadVias!==undefined&&(!Array.isArray(raw.inPadVias)||!raw.inPadVias.length||new Set(raw.inPadVias.map(e=>e?.pad)).size!==raw.inPadVias.length
    ||raw.inPadVias.some(e=>!e||Object.keys(e).some(k=>!['pad','reason'].includes(k))||typeof e.pad!=='string'||!e.pad||typeof e.reason!=='string'||!e.reason.trim())))throw Error('groundAccess.inPadVias requires unique physical pad keys and reasons');
  return {enabled:true,widthMil,minExtensionMil,maxExtensionMil,stepMil,...(raw.inPadVias?{inPadVias:raw.inPadVias.map(e=>({...e}))}:{})};
}
export function groundAccessSignature(plan){return sha({net:plan.net,options:plan.options,access:plan.access,unplanned:plan.unplanned});}
/** Logical pins can contain several physical pads; only native primitive IDs disambiguate them. */
export function groundPadBindings(pads){
  const counts=new Map();
  for(const p of pads)counts.set(p.k,(counts.get(p.k)||0)+1);
  const keys=new Set();
  return pads.map(p=>{
    if(typeof p.k!=='string'||!p.k)throw Error('Ground pad logical reference is missing');
    const id=p.id??p.nativeMechanical?.fields?.primitiveId;
    if(counts.get(p.k)>1&&(typeof id!=='string'||!id.trim()))throw Error('Repeated ground pad requires a native primitive ID: '+p.k);
    const key=counts.get(p.k)>1?p.k+'@'+encodeURIComponent(id):p.k;
    if(keys.has(key))throw Error('Ground physical pad identity is not unique: '+key);
    keys.add(key);return {pad:p,key};
  });
}
export function planGroundAccess(args,{lines=[],vias=[],reservations=[],padKeys}={}){
  const options=groundAccessOptions(args.groundAccess),access=[],unplanned=[],corridors=[],groundVias=[],plan={enabled:options.enabled,options,net:args.groundNet,access,unplanned,lines:corridors,vias:groundVias};
  if(!options.enabled)return plan;
  const outline=boardOutline(args);
  if(outline&&!outline.ok)throw Error('Ground access outline is not verified: '+outline.reason);
  if(outline)args={...args,outline};
  if(!args.groundNet||!args.nets.some(n=>n.name===args.groundNet&&n.pins.length===0))throw Error('groundAccess需要已绑定且由铺铜连接的独立地网');
  const groundPads=groundPadBindings(args.pads.filter(p=>p.net===args.groundNet));
  const selected=padKeys===undefined?null:new Set(padKeys);
  if(options.inPadVias?.some(e=>!groundPads.some(({pad,key})=>key===e.pad&&!pad.through)))throw Error('In-pad via authorization does not match a current physical ground pad');
  if(padKeys!==undefined&&(!Array.isArray(padKeys)||selected.size!==padKeys.length||padKeys.some(k=>!groundPads.some(({pad,key})=>key===k&&!pad.through))))throw Error('Invalid ground repair pad scope');
  const diameter=args.groundViaDiameterMil??Math.ceil(pcbRules.viaDiameter*100)/100,
    holeDiameter=args.groundViaHoleMil??Math.max(12.01,Math.ceil(pcbRules.viaHole*100)/100),distances=[];
  if(![diameter,holeDiameter].every(Number.isFinite)||diameter<=holeDiameter||diameter<pcbRules.viaDiameterMin||diameter>pcbRules.viaDiameterMax
    ||holeDiameter<pcbRules.viaHoleMin||holeDiameter>pcbRules.viaHoleMax)throw Error('Invalid ground access via dimensions');
  for(let d=options.minExtensionMil;d<options.maxExtensionMil;d+=options.stepMil)distances.push(d);distances.push(options.maxExtensionMil);
  const data=()=>({...args,pads:args.pads,lines:[...lines,...reservations,...corridors,...(args.initialCopper?.lines||[])],vias:[...vias,...groundVias,...(args.initialCopper?.vias||[])]});
  for(const {pad:p,key} of groundPads.filter(({pad,key})=>!pad.through&&(!selected||selected.has(key))).sort((a,b)=>a.key.localeCompare(b.key))){
    let chosen;
    const pathsTo=(v,start=p)=>{
      const starts=[[start.x,start.y]];for(const d of [options.widthMil/2,options.widthMil])for(const [dx,dy]of [[1,0],[-1,0],[0,1],[0,-1]]){const a=[start.x+dx*d,start.y+dy*d];if(padDist(...a,start)<=-.1)starts.push(a);}
      return starts.flatMap(a=>{const vx=v.x-a[0],vy=v.y-a[1],d=Math.min(Math.abs(vx),Math.abs(vy)),b=[v.x,v.y];
        return [[a,[a[0]+Math.sign(vx)*d,a[1]+Math.sign(vy)*d],b],[a,[b[0]-Math.sign(vx)*d,b[1]-Math.sign(vy)*d],b]].map(points=>points.slice(1).map((q,j)=>({net:p.net,layer:p.layer,w:options.widthMil,x1:points[j][0],y1:points[j][1],x2:q[0],y2:q[1]})).filter(l=>Math.hypot(l.x2-l.x1,l.y2-l.y1)>1e-7));});};
    const partsTo=(v,start=p)=>pathsTo(v,start)[0];
    // Adjacent physical pads of the same net can use one proven landing; do not drill overlapping holes.
    reuse:for(const v of groundVias)for(const parts of pathsTo(v)){const ctx=data();
      if(parts.length&&padDist(v.x,v.y,p)>=holeDiameter/2+pcbRules.holeTrack&&padDist(v.x,v.y,p)<=options.maxExtensionMil
        &&groundLandingHaloFits(v,options.widthMil,ctx)&&groundCorridorFits(parts,ctx)){chosen={pad:key,net:p.net,layer:p.layer,extensionMil:padDist(v.x,v.y,p),via:v,parts};break reuse;}
    }
    if(!chosen&&options.inPadVias?.some(e=>e.pad===key)){
      searchInPad:for(const distance of [options.widthMil,options.widthMil*2,diameter])for(let i=0;i<8;i++){
        const angle=i*Math.PI/4,v={net:p.net,x:p.x+Math.cos(angle)*distance,y:p.y+Math.sin(angle)*distance,diameter,holeDiameter,stitching:true};
        const ctx=data(),parts=partsTo(v);
        if(padDist(v.x,v.y,p)>-diameter/2-.1)continue;
        if(copperViaFits(v,ctx)&&groundLandingHaloFits(v,options.widthMil,ctx)&&groundCorridorFits(parts,{...ctx,vias:[...ctx.vias,v]})){chosen={pad:key,net:p.net,layer:p.layer,extensionMil:0,via:v,parts,inPad:true};break searchInPad;}
      }
    }
    if(!chosen)
    search:for(const extensionMil of distances)for(let i=0;i<16;i++){
      const angle=((p.ang??0)+i*22.5)*Math.PI/180,dx=Math.cos(angle),dy=Math.sin(angle);let lo=0,hi=2*Math.hypot(p.hw,p.hh);
      for(let j=0;j<24;j++){const m=(lo+hi)/2;if(padDist(p.x+dx*m,p.y+dy*m,p)<=0)lo=m;else hi=m;}
      const v={net:p.net,x:p.x+dx*(hi+extensionMil),y:p.y+dy*(hi+extensionMil),diameter,holeDiameter,stitching:true};
      if(outline&&outlinePointInset(outline,v.x,v.y)<diameter/2+pcbRules.trackEdge)continue;
      if(args.footprintBoundaries!==undefined&&copperBoundaryCheck(routingCopperOutline(args),{x:v.x,y:v.y,diameterMil:diameter},pcbRules.trackEdge,args.footprintBoundaries).status!=='PASS')continue;
      if(args.bounds&&(v.x-diameter/2<args.bounds.minX+pcbRules.trackEdge||v.x+diameter/2>args.bounds.maxX-pcbRules.trackEdge||v.y-diameter/2<args.bounds.minY+pcbRules.trackEdge||v.y+diameter/2>args.bounds.maxY-pcbRules.trackEdge))continue;
      if(padDist(v.x,v.y,p)<holeDiameter/2+pcbRules.holeTrack)continue;
      const vx=v.x-p.x,vy=v.y-p.y,d=Math.min(Math.abs(vx),Math.abs(vy)),a=[p.x,p.y],b=[v.x,v.y];
      for(const parts of pathsTo(v)){
        const ctx=data();
        const peers=groundPads.filter(({pad:q})=>q!==p&&!q.through&&q.ref===p.ref&&q.layer===p.layer&&Math.hypot(q.x-p.x,q.y-p.y)<diameter+pcbRules.padTrack);
        if(peers.some(({pad:q})=>padDist(v.x,v.y,q)<holeDiameter/2+pcbRules.holeTrack||!pathsTo(v,q).some(path=>groundCorridorFits(path,{...ctx,vias:[...ctx.vias,v]}))))continue;
        if(copperViaFits(v,ctx)&&groundLandingHaloFits(v,options.widthMil,ctx)&&groundCorridorFits(parts,{...ctx,vias:[...ctx.vias,v]})){chosen={pad:key,net:p.net,layer:p.layer,extensionMil,via:v,parts};break search;}
      }
    }
    if(chosen){if(Math.hypot(chosen.parts[0].x1-p.x,chosen.parts[0].y1-p.y)>.02)chosen.startWithinPad=true;access.push(chosen);if(!groundVias.some(v=>Math.hypot(v.x-chosen.via.x,v.y-chosen.via.y)<.02))groundVias.push(chosen.via);corridors.push(...chosen.parts);}else unplanned.push({pad:key,reason:'NO_LEGAL_GROUND_ACCESS'});
  }
  plan.signature=groundAccessSignature(plan);plan.status=unplanned.length?'UNPLANNED':'RESERVED_NOT_CONNECTED';return plan;
}
export function verifyGroundAccess(plan,route,args){
  if(!plan?.enabled)return {ok:true,status:'DISABLED',violations:[]};
  const violations=[];
  const outline=boardOutline(args);
  if(outline&&!outline.ok)return {ok:false,status:'NOT_VERIFIED',violations:[{reason:'UNVERIFIED_OUTLINE',detail:outline.reason}]};
  if(plan.signature!==groundAccessSignature(plan))violations.push({reason:'PLAN_SIGNATURE_MISMATCH'});
  let expected;
  try{expected=groundPadBindings(args.pads.filter(p=>p.net===plan.net)).filter(({pad})=>!pad.through);}
  catch(e){return {ok:false,status:'NOT_VERIFIED',violations:[{reason:'GROUND_PAD_IDENTITY_INVALID',detail:e.message}]};}
  const keys=new Set(plan.access.map(a=>a.pad));
  if(expected.length!==plan.access.length||keys.size!==plan.access.length||expected.some(p=>!keys.has(p.key)))violations.push({reason:'GROUND_PAD_COVERAGE_MISMATCH'});
  for(const u of plan.unplanned||[])violations.push(u);
  // A pour-net SMD pad may be connected directly by the same-layer pour. Absence
  // of an individual access via is therefore not a hard signal-stage failure;
  // the unplanned list remains diagnostic and native pour/DRC must prove final
  // ground connectivity.
  if(route.lines.some(l=>l.net===plan.net))violations.push({reason:'ORDINARY_GROUND_LINE'});
  for(const a of plan.access){
    const pad=expected.find(p=>p.key===a.pad)?.pad,parts=a.parts||[];
    const ordered=pad&&a.net===plan.net&&a.layer===pad.layer&&parts.length
      &&(Math.hypot(parts[0].x1-(pad.rx??pad.x),parts[0].y1-(pad.ry??pad.y))<=.02
        ||a.startWithinPad===true&&Math.hypot(parts[0].x1-(pad.rx??pad.x),parts[0].y1-(pad.ry??pad.y))<=plan.options.widthMil+.001
          &&padDist(parts[0].x1,parts[0].y1,{...pad,x:pad.rx??pad.x,y:pad.ry??pad.y})<=-.1)
      &&parts.every((l,i)=>l.net===plan.net&&l.layer===pad.layer&&l.w===plan.options.widthMil&&[l.x1,l.y1,l.x2,l.y2].every(Number.isFinite)
        &&(!i||Math.hypot(parts[i-1].x2-l.x1,parts[i-1].y2-l.y1)<=.02))
      &&Math.hypot(parts.at(-1).x2-a.via.x,parts.at(-1).y2-a.via.y)<=.02;
    if(!ordered)violations.push({pad:a.pad,reason:'INVALID_GROUND_ACCESS_PATH'});
    if(a.inPad===true&&(!plan.options.inPadVias?.some(e=>e.pad===a.pad)||!pad||padDist(a.via.x,a.via.y,pad)>-a.via.diameter/2-.1))violations.push({pad:a.pad,reason:'INVALID_IN_PAD_VIA'});
    if(a.inPad!==true&&pad&&padDist(a.via.x,a.via.y,pad)<a.via.holeDiameter/2+pcbRules.holeTrack)violations.push({pad:a.pad,reason:'UNDECLARED_IN_PAD_VIA'});
    const v=a.via;if(!route.vias.some(q=>q.net===v.net&&Math.hypot(q.x-v.x,q.y-v.y)<=.02&&Math.abs(q.diameter-v.diameter)<=.02&&Math.abs(q.holeDiameter-v.holeDiameter)<=.02))violations.push({pad:a.pad,reason:'GROUND_VIA_MISSING'});
    if(outline&&outlinePointInset(outline,v.x,v.y)<v.diameter/2+pcbRules.trackEdge)violations.push({pad:a.pad,reason:'GROUND_VIA_OUTSIDE_BOARD'});
    if(args.footprintBoundaries!==undefined&&copperBoundaryCheck(routingCopperOutline(args),{x:v.x,y:v.y,diameterMil:v.diameter},pcbRules.trackEdge,args.footprintBoundaries).status!=='PASS')violations.push({pad:a.pad,reason:'GROUND_VIA_FOOTPRINT_CLEARANCE'});
    if(!groundLandingHaloFits(v,plan.options.widthMil,{...args,lines:route.lines,vias:route.vias}))violations.push({pad:a.pad,reason:'GROUND_VIA_LANDING_BLOCKED'});
    if(!groundCorridorFits(a.parts,{...args,lines:route.lines,vias:route.vias}))violations.push({pad:a.pad,reason:'GROUND_CORRIDOR_BLOCKED'});
  }
  return {ok:!violations.length,status:violations.length?'FAIL':'RESERVED_NOT_CONNECTED',signature:plan.signature,violations,
    scope:'Access-via presence and virtual corridor clearance only. Ground connectivity requires rebuilt native pours and cold DRC.'};
}




