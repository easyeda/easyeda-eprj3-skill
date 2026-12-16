import {netConnectivity, padLayerCompatible, padSegmentDistance, segmentSegmentDistance} from './geometry.mjs';
import {copperBoundaryCheck} from '../scripts/pcb-copper-boundary.mjs';
import {sha256,stableStringify} from './protocol.mjs';
import {pcbRules} from '../scripts/pcb-rules.mjs';

const q = n => Math.round(n * 10000) / 10000;
const delta = (a,b) => [b[0]-a[0], b[1]-a[1]];
const dot = (a,b) => a[0]*b[0]+a[1]*b[1];
const need = (ok,reason) => { if(!ok) throw Error(reason); };

// A named, measured net rule can supersede the default only for the ball-to-series leg.
export function bindGpioBundle(board,pcb,roles,widths) {
  const spec=pcb.gpioBundle, native=board.nativeGpioRules;
  const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
  need(spec?.schema==='pcb-top-gpio/v1'&&spec.layerId===1&&spec.approvedBy==='user'&&spec.source?.trim()
    &&digest(spec.planHash)&&Array.isArray(spec.paths)&&spec.paths.length>0&&spec.paths.length<=256
    &&[spec.widthMil,spec.ballGapMil,spec.trackGapMil].every(Number.isFinite)
    &&spec.widthMil>=.1/.0254&&spec.widthMil<=pcbRules.trackMax&&spec.ballGapMil>=.09/.0254
    &&spec.trackGapMil>=Math.max(.1/.0254,pcbRules.trackTrack),
  'Invalid top GPIO declaration');
  need(board.readIntegrity?.complete&&native?.supported===true&&native.configuration&&Array.isArray(native.nets)
    &&[native.widthMinMil,native.padGapMil,native.trackGapMil].every(x=>Number.isFinite(x)&&x>0)
    &&native.widthMinMil<=spec.widthMil&&native.widthMinMil>=.1/.0254-.000051
    &&native.padGapMil<=spec.ballGapMil+.000051&&native.padGapMil>=.09/.0254-.000051
    &&native.trackGapMil<=spec.trackGapMil+.000051&&native.trackGapMil>=.1/.0254-.000051,
  'Native GPIO rules missing or inconsistent');
  const pads=board.components.flatMap(c=>c.pads.map(p=>({...p,ref:c.ref,key:`${c.ref}:${p.padNumber}`})));
  const paths=new Map(), fine=new Set(),ends=new Map();
  for(const p of spec.paths){
    const pins=pads.filter(a=>a.net===p.net),a=pins.find(v=>v.key===p.from),b=pins.find(v=>v.key===p.to);
    need(typeof p.net==='string'&&p.net&&roles[p.net]?.role==='signal'&&roles[p.net].logicalName===p.net
      &&!paths.has(p.net)&&digest(p.segmentsSha256)&&typeof p.fine==='boolean'
      &&pins.length===2&&a&&b&&a.ref!==b.ref&&pins.every(v=>padLayerCompatible(v,1))
      &&!Object.hasOwn(pcb.netWidths??{},p.net)&&!pcb.signalNeckExceptions?.some(x=>x.net===p.net)
      &&!pcb.differentialPairs?.some(x=>[x.positive??x.positiveNet,x.negative??x.negativeNet].includes(p.net))
      &&!pcb.differentialNets?.flat().includes(p.net),`Invalid GPIO endpoint or role: ${p.net}`);
    if(p.fine){
      need(a.ref===spec.ballRef&&a.layerId===1&&!a.through&&a.shape==='ELLIPSE'&&a.w===a.h&&a.w>0
        &&b.layerId===1&&!b.through,'GPIO fine leg requires a top ball and SMD series input');
      fine.add(p.net);
    }else need(a.ref!==spec.ballRef&&a.layerId===1&&!a.through&&b.through,'Invalid GPIO header leg');
    paths.set(p.net,{...p,a,b,widthMil:p.fine?spec.widthMil:widths[p.net]});ends.set(p.from,p);
  }
  const paired=new Set();
  for(const s of (pcb.layoutServices??[]).flatMap(g=>g.series??[])){
    const first=ends.get(s.source.replace('.',':'));if(!first?.fine)continue;
    const next=ends.get(`${s.ref}:${s.farPad}`);
    need(first.to===`${s.ref}:${s.nearPad}`&&next&&!next.fine&&next.to===s.target.replace('.',':')
      &&!paired.has(first.net)&&!paired.has(next.net),'Unpaired or bypassed GPIO series element');
    paired.add(first.net);paired.add(next.net);
  }
  need(paired.size===paths.size&&stableStringify([...fine].sort())===stableStringify([...native.nets].sort()),'GPIO rule scope differs from paired series paths');
  const adopted=spec.adopted===true;
  need((adopted||(!board.vias?.length&&!board.pours?.length&&!board.solidFills?.length&&!board.unsupportedCopper?.length))
    &&board.lines.filter(l=>paths.has(l.net)).every(l=>l.layerId===1&&Math.abs(l.widthMil-paths.get(l.net).widthMil)<.000051),'Unexpected copper on GPIO-only board');
  return {paths,fine,ballRef:spec.ballRef,ballGapMil:Math.max(native.padGapMil,spec.ballGapMil),trackGapMil:Math.max(native.trackGapMil,spec.trackGapMil)};
}

export function gpioRequestMatches(request,profile){
  const p=request.parameters,r=profile.paths.get(p?.net),lines=p?.segments;
  if(!r||request.action!=='connect_path'||p.unit!=='mil'||!Array.isArray(lines)||!lines.length||lines.length>128
    ||!Array.isArray(p.vias)||p.vias.length||p.widthMil!==r.widthMil||sha256(stableStringify(lines))!==r.segmentsSha256)return false;
  const first=lines[0],last=lines.at(-1);
  if(Math.hypot(first.x1-r.a.x,first.y1-r.a.y)>.071||Math.hypot(last.x2-r.b.x,last.y2-r.b.y)>.071)return false;
  return lines.every((l,i)=>{
    const a=lines[i-1],dx=l.x2-l.x1,dy=l.y2-l.y1;
    return l.net===p.net&&l.layerId===1&&l.widthMil===r.widthMil&&[l.x1,l.y1,l.x2,l.y2].every(Number.isFinite)
      &&Math.hypot(dx,dy)>=.6&&Math.min(Math.abs(dx),Math.abs(dy),Math.abs(Math.abs(dx)-Math.abs(dy)))<.00011
      &&(!a||(a.x2===l.x1&&a.y2===l.y1&&(a.x2-a.x1)*dx+(a.y2-a.y1)*dy>0));
  });
}

export function gpioPolyline(net,points,widthMil) {
  const vertices=[];
  for(const p of points){
    need(Array.isArray(p)&&p.length===2&&p.every(Number.isFinite),'Invalid GPIO point');
    const v=p.map(q),last=vertices.at(-1);
    if(last && last[0]===v[0] && last[1]===v[1])continue;
    if(vertices.length>=2){
      const a=delta(vertices.at(-2),last),b=delta(last,v);
      if(Math.abs(a[0]*b[1]-a[1]*b[0])<1e-6&&dot(a,b)>0)vertices.pop();
    }
    vertices.push(v);
  }
  need(vertices.length>1&&typeof net==='string'&&net&&Number.isFinite(widthMil)&&widthMil>0,'Invalid GPIO polyline');
  return vertices.slice(1).map(([x2,y2],i)=>({net,layerId:1,x1:vertices[i][0],y1:vertices[i][1],x2,y2,widthMil}));
}

// Escape vertices come from an inspected pin map. Never permute signals to fit a bus.
export function orderedGpioBundle(lanes,{direction,firstRowMil,pitchMil,departureMil,arrivalMil,widthMil}) {
  need([1,-1].includes(direction)&&[pitchMil,departureMil,arrivalMil,widthMil].every(x=>Number.isFinite(x)&&x>0)
    &&Number.isFinite(firstRowMil)&&lanes.length>0&&lanes.length<=128,'Invalid GPIO bundle dimensions');
  const ordered=[...lanes].sort((a,b)=>a.to.x-b.to.x),counts=new Map(),results=new Map();
  for(let i=1;i<ordered.length;i++)need(ordered[i].to.x>ordered[i-1].to.x&&ordered[i].escape.at(-1)[0]>ordered[i-1].escape.at(-1)[0],
    `Crossing GPIO order at ${ordered[i].net}`);
  const sign=r=>Math.sign(r.to.x-r.escape.at(-1)[0]);
  for(const r of [...ordered.filter(r=>sign(r)<0),...ordered.filter(r=>sign(r)>=0).reverse()]){
    const {net,escape,to}=r,[x,y]=escape.at(-1),s=sign(r),rank=counts.get(s)??0;
    need(!results.has(net),'Duplicate GPIO net');counts.set(s,rank+1);
    const row=firstRowMil+direction*pitchMil*rank;
    const dx=Math.abs(to.x-x),before=direction*(row-y),after=direction*(to.y-row);
    let start=Math.min(departureMil,dx/2),end=Math.min(arrivalMil,dx-start);
    // Absorb a short shelf into the two straight leads, not into the BGA escape.
    // Keep the bus row as the midpoint of the extra diagonal when space permits.
    const shelf=dx-start-end;
    if(shelf>0&&shelf<=Math.max(2*pitchMil,widthMil,.6)){
      const lo=Math.max(start,dx-after+.6),hi=Math.min(dx-end,before-.6);
      if(lo<=hi){
        start=Math.min(hi,Math.max(lo,start+shelf/2));
        end=dx-start;
      }
    }
    need(before>=start&&after>=end,`No vertical space for ${net}`);
    // Do not round an artificial midpoint: half-grid coordinates can split one diagonal.
    const leaveY=q(row-direction*start),straight=Math.abs(dx-start-end)<1e-7;
    const middle=straight?[]:[[x+s*start,row],[to.x-s*end,row]];
    const enterY=straight?leaveY+direction*Math.abs(q(to.x)-q(x)):row+direction*end;
    const points=[...escape,[x,leaveY],...middle,[to.x,enterY],[to.x,to.y]];
    results.set(net,{net,segments:gpioPolyline(net,points,widthMil),vias:[],rank,rowMil:q(row)});
  }
  return ordered.map(r=>results.get(r.net));
}

export function checkGpioBundle(board,routes,expected,{ballRef,ballGapMil,trackGapMil,clearanceMil,edgeClearanceMil}) {
  need([ballGapMil,trackGapMil,clearanceMil,edgeClearanceMil].every(n=>Number.isFinite(n)&&n>0)&&ballRef,'Missing GPIO rules');
  need(expected instanceof Map&&expected.size>0&&expected.size<=256&&routes.length<=expected.size,'Invalid GPIO scope');
  need(!board.lines?.length&&!board.vias?.length&&!board.pours?.length&&!board.solidFills?.length&&!board.unsupportedCopper?.length,'Expected a copper-free layout');
  const pads=board.components.flatMap(c=>c.pads.map(p=>({...p,ref:c.ref,key:`${c.ref}:${p.padNumber}`})));
  const violations=[],seen=new Set(),lines=[],gaps={ball:Infinity,track:Infinity,other:Infinity};
  const add=(net,rule,detail)=>violations.push({net,rule,...detail});
  for(const r of routes){
    const {net,segments}=r,scope=expected.get(net);
    need(scope&&!seen.has(net)&&segments.length>0&&r.vias?.length===0,`Invalid or duplicate GPIO path: ${net}`);seen.add(net);
    const ends=pads.filter(p=>p.net===net),from=ends.find(p=>p.key===scope.from),to=ends.find(p=>p.key===scope.to);
    need(from&&to&&from!==to&&ends.length===2&&ends.every(p=>padLayerCompatible(p,1)),`Wrong GPIO endpoints for ${net}`);
    if(Math.hypot(from.x-segments[0].x1,from.y-segments[0].y1)>.08||Math.hypot(to.x-segments.at(-1).x2,to.y-segments.at(-1).y2)>.08)add(net,'ENDPOINT');
    let last;
    for(const [i,l] of segments.entries()){
      const d=delta([l.x1,l.y1],[l.x2,l.y2]);
      need(l.net===net&&l.layerId===1&&Number.isFinite(l.widthMil)&&l.widthMil===scope.widthMil&&l.widthMil>0&&d.every(Number.isFinite),`Invalid GPIO track for ${net}`);
      if(Math.hypot(...d)<.6||Math.min(Math.abs(d[0]),Math.abs(d[1]),Math.abs(Math.abs(d[0])-Math.abs(d[1])))>.00011)add(net,'GEOMETRY',{i});
      if(last&&(last.x2!==l.x1||last.y2!==l.y1||dot([last.x2-last.x1,last.y2-last.y1],d)<=1e-5))add(net,'TURN_OR_GAP',{i});
      if(copperBoundaryCheck(board.outline,l,edgeClearanceMil,board.footprintBoundaries).status!=='PASS')add(net,'BOUNDARY',{i});
      for(const p of pads){
        if(p.net===net||!padLayerCompatible(p,1))continue;
        // The native checker applies the stricter side at a mixed-rule boundary.
        const ball=scope.fine&&expected.get(p.net)?.fine&&p.ref===ballRef&&p.layerId===1&&!p.through&&p.shape==='ELLIPSE'&&p.w===p.h;
        const gap=padSegmentDistance(p,l)-l.widthMil/2,limit=ball?ballGapMil:clearanceMil;
        const kind=ball?'ball':'other';gaps[kind]=Math.min(gaps[kind],gap);
        if(!(gap>=limit-1e-7))add(net,'PAD',{i,pad:p.key,gap:q(gap),limit});
      }
      for(const a of lines){
        if(last===a)continue;
        const gap=segmentSegmentDistance(l,a)-(l.widthMil+a.widthMil)/2;
        if(net===a.net){if(gap<=0)add(net,'SELF_OVERLAP',{i,prior:a.index});continue;}
        const limit=scope.fine&&expected.get(a.net).fine?trackGapMil:clearanceMil;
        gaps.track=Math.min(gaps.track,gap);
        if(!(gap>=limit-1e-7))add(net,'TRACK',{i,other:a.net,prior:a.index,gap:q(gap),limit});
      }
      last={...l,index:i,id:`gpio-preview:${net}:${i}`};lines.push(last);
    }
  }
  for(const net of seen){
    const c=netConnectivity({...board,lines},net,{tol:.001});
    if(!c.connected||c.padCount!==2||c.groupCount!==1||c.groups[0].segments.length!==c.segmentCount)add(net,'TOPOLOGY');
  }
  const pending=[...expected.keys()].filter(n=>!seen.has(n));
  return {ok:!pending.length&&!violations.length,violations,pending,gaps,paths:seen.size,segments:lines.length};
}

