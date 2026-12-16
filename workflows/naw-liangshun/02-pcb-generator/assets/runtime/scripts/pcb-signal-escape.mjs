/** Plan narrow-pitch pad exits together, before global trunks occupy them.
 * Ground paths are reservations only. They never become ordinary ground LINEs.
 * Every emitted signal stem retains the project's target width and real pad.
 */
import {copperChangeFits,copperViaFits,padDist} from './p2-pcbmaze.mjs';
import {pcbRules} from './pcb-rules.mjs';
import {planOutwardFanout,routingEndpointPads} from './pcb-outward-fanout.mjs';

export function planSignalEscapes(args,power){
  const outward=planOutwardFanout(args,power),lines=[...outward.lines],vias=[],reservations=[...outward.reservations],escapes=[...outward.escapes],unplanned=[...outward.unplanned],routingPads=outward.routingPads;
  if(args.finePitchEscapes===false)return {lines,vias,reservations,escapes,unplanned,routingPads};
  const families=new Map(),active=new Set(args.nets.filter(n=>n.pins.length>=2).map(n=>n.name));
  for(const p of args.pads){if(!families.has(p.ref))families.set(p.ref,[]);families.get(p.ref).push(p);}
  const powerKeys=new Set(power.escapes.map(e=>e.pad));
  const data={pads:[...args.pads,...power.routingPads.filter(p=>p.anchorOnly)],vias:[...(args.initialCopper?.vias||[]),...(power.vias||[])],outlineSegs:args.outlineSegs,slots:args.slots||[],netPairs:args.dpPairs||[]};
  const grid=args.gridMil??1,ox=Math.floor(args.bounds.minX)-40,oy=Math.floor(args.bounds.minY)-40;
  for(const family of families.values()){
    if(outward.coreRefs.has(family[0].ref))continue;
    if(family.length<6)continue;
    let pitch=Infinity;for(const p of family)for(const q of family)if(p!==q)pitch=Math.min(pitch,Math.hypot(p.x-q.x,p.y-q.y));
    if(pitch>=pcbRules.viaDiameter+2*pcbRules.padTrack+8)continue;
    const cx=(Math.min(...family.map(p=>p.x))+Math.max(...family.map(p=>p.x)))/2,cy=(Math.min(...family.map(p=>p.y))+Math.max(...family.map(p=>p.y)))/2;
    for(const p of [...family].sort((a,b)=>Number(b.net===args.groundNet)-Number(a.net===args.groundNet)||String(a.k).localeCompare(String(b.k)))){
      if(p.through||powerKeys.has(p.k)||(!active.has(p.net)&&p.net!==args.groundNet))continue;
      const width=args.netWidths?.[p.net]??args.defaultWidthMil??8;
      // A wide rail without a declared neck must not get a narrow shortcut.
      if(width>pitch-pcbRules.trackTrack-.6)continue;
      let angle;
      if(p.shape==='POLYGON'){
        const pts=p.polygonPoints,sxx=pts.reduce((s,q)=>s+(q[0]-p.x)**2,0),syy=pts.reduce((s,q)=>s+(q[1]-p.y)**2,0),sxy=pts.reduce((s,q)=>s+(q[0]-p.x)*(q[1]-p.y),0);
        angle=.5*Math.atan2(2*sxy,sxx-syy);
      }else angle=(p.ang??0)*Math.PI/180+(p.hw>=p.hh?0:Math.PI/2);
      const axis=[Math.cos(angle),Math.sin(angle)],dirs=[axis,axis.map(v=>-v)].sort((a,b)=>b[0]*(p.x-cx)+b[1]*(p.y-cy)-a[0]*(p.x-cx)-a[1]*(p.y-cy));
      // Alternate inward/outward along a measured row: 20mil pitch cannot fit
      // a 24mil via beside every neighbouring stem; two directions double it.
      const [nx,ny]=dirs[0],row=family.filter(q=>Math.abs((q.x-p.x)*nx+(q.y-p.y)*ny)<pitch*.35).sort((a,b)=>(a.x-b.x)*-ny+(a.y-b.y)*nx);
      const rowRank=row.findIndex(q=>q.k===p.k);
      if(rowRank%2)dirs.reverse();
      const ground=p.net===args.groundNet;
      let selected,fallback;
      for(const [dx,dy]of dirs){
        let lo=0,hi=Math.hypot(p.hw,p.hh)*2;
        for(let i=0;i<24;i++){const m=(lo+hi)/2;if(padDist(p.x+dx*m,p.y+dy*m,p)<=0)lo=m;else hi=m;}
        // A solid ring of vias at twice the pad pitch can still wall off all
        // signal layers. Stagger every second same-direction exit as well.
        for(const extension of rowRank&2?[88,112,136,64,40,16,24,32]:[40,64,88,112,136,16,24,32]){
          const x=ox+Math.round((p.x+dx*(hi+extension)-ox)/grid)*grid,y=oy+Math.round((p.y+dy*(hi+extension)-oy)/grid)*grid;
          const vx=x-p.x,vy=y-p.y,d=Math.min(Math.abs(vx),Math.abs(vy)),points=[[p.x,p.y],[p.x+Math.sign(vx)*d,p.y+Math.sign(vy)*d],[x,y]];
          const parts=points.slice(1).map((q,i)=>({net:p.net,layer:p.layer,x1:points[i][0],y1:points[i][1],x2:q[0],y2:q[1],w:width})).filter(l=>Math.hypot(l.x2-l.x1,l.y2-l.y1)>1e-7);
          const other=[...power.lines,...lines,...reservations,...(args.initialCopper?.lines||[])];
          if(copperChangeFits(parts,other,{...data,vias:[...data.vias,...vias]})){
            const candidate={parts,x,y};fallback??=candidate;
            const via={net:p.net,x,y,diameter:Math.ceil(pcbRules.viaDiameter*100)/100,holeDiameter:Math.max(12.01,Math.ceil(pcbRules.viaHole*100)/100)};
            if(!ground&&copperViaFits(via,{...data,lines:[...other,...parts],vias:[...data.vias,...vias]})){selected={...candidate,via};break;}
            if(ground){selected=candidate;break;}
          }
        }if(selected)break;
      }
      selected??=fallback;
      if(!selected){unplanned.push({pad:p.k,net:p.net,reason:'NO_CLEAR_AXIS_EXIT'});continue;}
      escapes.push({pad:p.k,net:p.net,layer:p.layer,widthMil:width,exit:[selected.x,selected.y],via:!!selected.via,kind:ground?'POUR_CORRIDOR_RESERVATION':'SIGNAL_STEM'});
      if(ground){reservations.push(...selected.parts);continue;}
      lines.push(...selected.parts);
      if(selected.via)vias.push(selected.via);
      const i=routingPads.findIndex(q=>q.k===p.k);routingPads[i]={...routingPads[i],k:p.k+'@physical',multi:false};
      routingPads.push({...p,x:selected.x,y:selected.y,rx:selected.x,ry:selected.y,shape:'ELLIPSE',hw:width/2,hh:width/2,ang:0,through:!!selected.via,hole:null,polygonPoints:undefined,layoutEnvelopeOnly:false,anchorOnly:true});
    }
  }
  return {lines,vias,reservations,escapes,unplanned,routingPads,fanout:outward.fanout};
}
