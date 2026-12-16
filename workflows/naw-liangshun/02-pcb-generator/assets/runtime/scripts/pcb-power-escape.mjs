/** Explicit bounded power-neck escape. Original pads remain physical obstacles. */
import {copperChangeFits,copperViaFits,padDist} from './p2-pcbmaze.mjs';
import {pcbRules} from './pcb-rules.mjs';
import {outwardPadAxis} from './pcb-pad-axis.mjs';
import {signalFanoutOptions,fanoutPadKey} from './pcb-outward-fanout.mjs';
export const escapeLineKey=l=>[l.net,l.layer,l.x1,l.y1,l.x2,l.y2,l.w].join('/');
export function planPowerEscapes(args){
  const fanout=signalFanoutOptions(args.signalFanout);
  const neckPads=new Set(Object.values(args.neckExceptions||{}).flatMap(es=>es.map(e=>fanoutPadKey(e.pad)))),except=new Set((fanout.exceptions||[]).map(e=>e.pad)),active=new Set(args.nets.filter(n=>n.pins.length>=2).map(n=>n.name));
  const lines=[],vias=[],escapes=[],landings=[],seen=new Set(),routingPads=args.pads.map(p=>({...p})),blocks=[...(args.routeKeepouts||[])];
  const data={pads:args.pads,vias:args.initialCopper?.vias||[],outlineSegs:args.outlineSegs,slots:args.slots||[],netPairs:args.dpPairs||[]};
  for(const [net,exceptions]of Object.entries(args.neckExceptions||{}))for(const e of exceptions){
    if(e.postVia)continue; // Post-via continuation is explicit connected-copper validation, not a second pad escape.
    const p=args.pads.find(p=>p.net===net&&(p.k===e.pad||p.ref+'.'+p.num===e.pad)&&(p.through||p.layer===e.layer));
    const target=args.netWidths[net];
    if(!p||![e.minWidthMil,e.maxDistanceMil,e.maxLengthMil,target].every(Number.isFinite)||e.minWidthMil<pcbRules.trackMin||e.minWidthMil>=target||!e.reason)throw new Error('电源短出口例外无效: '+e.pad);
    if(seen.has(p.k+'/'+e.layer))throw new Error('电源短出口例外重复: '+e.pad);seen.add(p.k+'/'+e.layer);
    const length=Math.min(e.maxDistanceMil,e.maxLengthMil)-1,reach=Math.hypot(p.hw,p.hh),radius=reach+target/2+pcbRules.padTrack;
    const family=args.pads.filter(q=>q.ref===p.ref),cx=(Math.min(...family.map(q=>q.x))+Math.max(...family.map(q=>q.x)))/2,cy=(Math.min(...family.map(q=>q.y))+Math.max(...family.map(q=>q.y)))/2;
    let dirs=[[1,0],[-1,0],[0,1],[0,-1]].sort((a,b)=>b[0]*(p.x-cx)+b[1]*(p.y-cy)-a[0]*(p.x-cx)-a[1]*(p.y-cy));
    const useNormal=fanout.enabled&&(fanout.coreRefs?fanout.coreRefs.includes(p.ref):new Set(family.filter(q=>!q.through).map(q=>String(q.num??q.k))).size>=16);
    if(useNormal){const n=outwardPadAxis(p,cx,cy);if(!n)throw Error('电源短出口无法取得明确的焊盘法线: '+p.k);dirs=[[n.dx,n.dy],[-n.dx,-n.dy]];}
    // Reserve adjacent outward signal/ground stems while choosing the power
    // neck, its wide landing and via. A clear neck alone can wall off a neighbour.
    const adjacent=[];
    if(useNormal)for(const q of family){
      if(q.through||neckPads.has(q.k)||except.has(q.k)||(!active.has(q.net)&&q.net!==args.groundNet))continue;
      const n=outwardPadAxis(q,cx,cy);if(!n)continue;let lo=0,hi=Math.hypot(q.hw,q.hh)*2;
      for(let i=0;i<24;i++){const m=(lo+hi)/2;if(padDist(q.x+n.dx*m,q.y+n.dy*m,q)<=0)lo=m;else hi=m;}
      adjacent.push({net:q.net,layer:q.layer,x1:q.x,y1:q.y,x2:q.x+n.dx*(hi+fanout.maxExtensionMil),y2:q.y+n.dy*(hi+fanout.maxExtensionMil),w:args.netWidths?.[q.net]??args.defaultWidthMil??8});
    }
    const make=([dx,dy],w,len=length)=>({net,layer:e.layer,x1:p.x,y1:p.y,x2:p.x+dx*len,y2:p.y+dy*len,w});
    const checkData={...data,pads:[...data.pads,...landings],vias:[...data.vias,...vias]};
    if(dirs.some(d=>copperChangeFits([make(d,target)],[...lines,...adjacent],checkData)))continue;
    if(length<radius+2)throw new Error('电源短出口预算不足以离开宽线禁区: '+p.k);
    // Stagger adjacent landing zones. A narrow stem can clear its neighbour
    // while two full-width landings at the same radius cannot clear each other.
    const lengths=[length];for(let len=Math.ceil(radius+2);len<length;len+=2)lengths.push(len);
    const grid=args.gridMil??1,ox=Math.floor(args.bounds.minX)-40,oy=Math.floor(args.bounds.minY)-40;
    const candidates=dirs.flatMap(d=>lengths.map(len=>{
      const l=make(d,e.minWidthMil,len);l.x2=ox+Math.round((l.x2-ox)/grid)*grid;l.y2=oy+Math.round((l.y2-oy)/grid)*grid;
      const dx=l.x2-p.x,dy=l.y2-p.y,diagonal=Math.min(Math.abs(dx),Math.abs(dy));
      const points=[[p.x,p.y],[p.x+Math.sign(dx)*diagonal,p.y+Math.sign(dy)*diagonal],[l.x2,l.y2]];
      const parts=points.slice(1).map((q,i)=>({...l,x1:points[i][0],y1:points[i][1],x2:q[0],y2:q[1]})).filter(q=>Math.hypot(q.x2-q.x1,q.y2-q.y1)>1e-7);
      const total=parts.reduce((s,q)=>s+Math.hypot(q.x2-q.x1,q.y2-q.y1),0);
      return {l,parts,total,d};
    }));
    const legalCandidate=({l,parts,total,d})=>total<=e.maxLengthMil && Math.hypot(l.x2-p.x,l.y2-p.y)<=e.maxDistanceMil
      && Math.hypot(l.x2-p.x,l.y2-p.y)>=radius+2 && copperChangeFits(parts,[...lines,...adjacent],checkData)
      &&copperChangeFits([{...l,x1:l.x2,y1:l.y2,x2:l.x2+d[0]*4,y2:l.y2+d[1]*4,w:target}],[...lines,...adjacent],checkData);
    let legal=candidates.filter(legalCandidate);
    // A neighbouring part may block a straight escape. Try a bounded 45-degree
    // dogleg after clearing the pad; outward-core reservations remain straight.
    if(!legal.length&&!useNormal){
      const bent=[],snap=n=>Math.round(n/grid)*grid;
      for(const d of dirs)for(const side of [-1,1]){
        let lo=0,hi=reach*2;
        for(let i=0;i<24;i++){const m=(lo+hi)/2;if(padDist(p.x+d[0]*m,p.y+d[1]*m,p)<=0)lo=m;else hi=m;}
        const first=Math.ceil((hi+e.minWidthMil/2+pcbRules.padTrack)/grid)*grid;
        for(const run of [first,first+12,first+24])for(const offset of [24,40,56,72,88,104]){
          const a=[p.x+d[0]*run,p.y+d[1]*run],b=[a[0]+d[0]*offset-d[1]*side*offset,a[1]+d[1]*offset+d[0]*side*offset];
          const end=[p.x+snap(b[0]-p.x),p.y+snap(b[1]-p.y)],points=[[p.x,p.y],a,end];
          const parts=points.slice(1).map((q,i)=>({net,layer:e.layer,x1:points[i][0],y1:points[i][1],x2:q[0],y2:q[1],w:e.minWidthMil}));
          const total=parts.reduce((s,q)=>s+Math.hypot(q.x2-q.x1,q.y2-q.y1),0);
          const l={...parts[0],x2:end[0],y2:end[1]};
          bent.push({l,parts,total,d:[(d[0]-d[1]*side)/Math.SQRT2,(d[1]+d[0]*side)/Math.SQRT2]});
        }
      }
      legal=bent.filter(legalCandidate).sort((a,b)=>a.total-b.total);
    }
    // Select the stem and its through-via jointly. A clear narrow stem does
    // not prove that its landing can accept a via through the opposite face.
    const viaFor=c=>({net,x:c.l.x2,y:c.l.y2,diameter:Math.ceil(pcbRules.viaDiameter*100)/100,holeDiameter:Math.max(12.01,Math.ceil(pcbRules.viaHole*100)/100)});
    const selected=legal.find(c=>copperViaFits(viaFor(c),{...checkData,lines:[...lines,...c.parts,...adjacent,...(args.initialCopper?.lines||[])]}))??legal[0];
    const stub=selected?.l;
    if(!stub)throw new Error('电源短出口仍无合法几何，需调整布局: '+p.k);
    const index=routingPads.findIndex(q=>q.k===p.k);routingPads[index]={...routingPads[index],k:p.k+'@physical',multi:false};
    const landing={...p,x:stub.x2,y:stub.y2,rx:stub.x2,ry:stub.y2,shape:'ELLIPSE',hw:target/2,hh:target/2,ang:0,hole:null,through:false,layer:e.layer,polygonPoints:undefined,layoutEnvelopeOnly:false,anchorOnly:true};
    routingPads.push(landing);landings.push(landing);
    lines.push(...selected.parts);blocks.push({net,layer:e.layer,x:p.x,y:p.y,radius});
    const escape={pad:p.k,net,layer:e.layer,lengthMil:selected.total,widthMil:stub.w,targetMil:target,exit:[stub.x2,stub.y2]};
    const via=viaFor(selected);
    if(copperViaFits(via,{...checkData,lines:[...lines,...adjacent,...(args.initialCopper?.lines||[])]})){
      vias.push(via);landing.through=true;escape.via=true;
    }
    escapes.push(escape);
  }
  return {lines,vias,escapes,routingPads,routeKeepouts:blocks};
}
