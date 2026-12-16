/** Bounded Gerber profile and Excellon drill semantics, in mm. */
import { parseSimpleOutline, sameSimpleOutline } from '../scripts/pcb-simple-outline.mjs';

const need=(condition,message)=>{if(!condition)throw Error(message);};
const decimal='[+-]?(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)';
const pointKey=(x,y)=>`${x},${y}`;

export function gerberHeader(text){
  const formats=[...text.matchAll(/%FS[^%]*%/g)],units=[...text.matchAll(/%MO[^%]*%/g)];
  const format=formats[0]?.[0].match(/^%FSLAX([1-6])([1-6])Y([1-6])([1-6])\*%$/),unit=units[0]?.[0].match(/^%MO(MM|IN)\*%$/);
  need(formats.length===1&&units.length===1&&format&&unit&&format[1]===format[3]&&format[2]===format[4]
    &&/M02\*\s*$/.test(text)&&[...text.matchAll(/(?:^|\*)\s*M02(?=\*)/g)].length===1,'Unsupported or incomplete Gerber format');
  need(!/%(?:OF|MI|SF|IR|SR)[^%]*%/.test(text),'Gerber coordinate transformations are unsupported');
  return {scale:(unit[1]==='MM'?1:25.4)/10**Number(format[2]),digits:Number(format[1])+Number(format[2])};
}

function simpleCycle(segments){
  need(Array.isArray(segments)&&segments.length>=3&&segments.length<=1024,'Invalid or oversized profile edge set');
  const vertices=new Map();
  for(const [i,s] of segments.entries()){
    need([s.x1,s.y1,s.x2,s.y2].every(Number.isFinite)&&Math.hypot(s.x2-s.x1,s.y2-s.y1)>1e-9,'Invalid or zero-length profile edge');
    for(const [x,y] of [[s.x1,s.y1],[s.x2,s.y2]]){const key=pointKey(x,y),v=vertices.get(key)||{point:[x,y],edges:[]};v.edges.push(i);vertices.set(key,v);}
  }
  need([...vertices.values()].every(v=>v.edges.length===2),'Profile has open, duplicated, or branching edges');
  const start=pointKey(segments[0].x1,segments[0].y1),points=[],used=new Set();let current=start;
  do{
    const vertex=vertices.get(current);points.push(vertex.point);
    const next=vertex.edges.find(i=>!used.has(i));need(next!==undefined,'Profile closes before all edges are consumed');used.add(next);
    const s=segments[next],a=pointKey(s.x1,s.y1),b=pointKey(s.x2,s.y2);current=current===a?b:a;
  }while(current!==start&&used.size<=segments.length);
  need(current===start&&used.size===segments.length,'Profile contains multiple contours or extra edges');
  const outline=parseSimpleOutline({path:[...points[0],'L',...points.slice(1).flat(),...points[0]]});
  need(outline.ok,'Invalid profile topology: '+outline.reason);return outline;
}

export function verifyGerberOutline(text,expectedSegments){
  const {scale,digits}=gerberHeader(text),apertures=new Set(),segments=[],fileAttributes=new Set();
  let x=null,y=null,selected=null,linear=false,finished=false,last=0,edgePlating=null,formatSeen=false,unitsSeen=false;
  const coordinate=value=>{need(value.replace(/^[+-]/,'').length<=digits,'Gerber coordinate exceeds declared format');return Number(value)*scale;};
  for(const token of text.matchAll(/%[^%]*%|[^%*]+\*/g)){
    need(!text.slice(last,token.index).trim(),'Malformed Gerber token');last=token.index+token[0].length;
    need(!finished,'Gerber commands follow end of file');
    if(token[0].startsWith('%')){
      const block=token[0].slice(1,-1).trim();need(block.endsWith('*'),'Incomplete Gerber parameter block');
      for(const raw of block.slice(0,-1).split('*')){
        const command=raw.trim();need(command,'Empty Gerber parameter');
        if(/^FSLAX[1-6][1-6]Y[1-6][1-6]$/.test(command)){formatSeen=true;continue;}
        if(/^MO(?:MM|IN)$/.test(command)){unitsSeen=true;continue;}
        if(/^(?:LPD|LMN|LR0(?:\.0*)?|LS1(?:\.0*)?)$/.test(command))continue;
        const aperture=command.match(new RegExp('^ADD([0-9]+)C,('+decimal+')$'));
        if(aperture){const id=Number(aperture[1]);need(id>=10&&!apertures.has(id)&&Number(aperture[2])>=0,'Invalid circular profile aperture');apertures.add(id);continue;}
        if(command.startsWith('TF.')){
          const name=command.split(',')[0];need(!fileAttributes.has(name),'Duplicate Gerber file attribute');fileAttributes.add(name);
          if(name==='TF.FileFunction'){const profile=command.match(/^TF\.FileFunction,Profile,(P|NP)$/);need(profile,'Gerber file function is not a profile');edgePlating=profile[1];}
          if(name==='TF.FilePolarity')need(command==='TF.FilePolarity,Positive','Negative profile polarity is unsupported');
          continue;
        }
        if(/^(?:TA\.|TO\.|TD(?:\.|$))/.test(command))continue;
        throw Error('Unsupported profile parameter: '+command.slice(0,80));
      }
      continue;
    }
    const command=token[0].slice(0,-1).trim();
    if(command.startsWith('G04'))continue;
    if(command==='M02'){finished=true;continue;}
    if(/^G0?1$/.test(command)){linear=true;continue;}
    if(command==='G75')continue;
    const select=command.match(/^(?:G54)?D([0-9]+)$/);
    if(select){selected=Number(select[1]);need(selected>=10&&apertures.has(selected),'Profile selects undefined aperture');continue;}
    const draw=command.match(/^(G0?1)?(?:X([+-]?[0-9]+))?(?:Y([+-]?[0-9]+))?D0?([12])$/);
    need(draw&&(draw[2]!==undefined||draw[3]!==undefined),'Unsupported outline Gerber command: '+command.slice(0,80));
    need(formatSeen&&unitsSeen,'Profile coordinates precede units or numeric format');
    if(draw[1])linear=true;
    const nx=draw[2]===undefined?x:coordinate(draw[2]),ny=draw[3]===undefined?y:coordinate(draw[3]);
    need(Number.isFinite(nx)&&Number.isFinite(ny),'Modal profile coordinate has no initial value');
    if(draw[4]==='1'){
      need(linear&&selected!==null&&x!==null&&y!==null,'Profile draw lacks linear mode, aperture, or starting point');
      segments.push({x1:x,y1:y,x2:nx,y2:ny});
    }
    x=nx;y=ny;
  }
  need(!text.slice(last).trim()&&finished,'Incomplete outline Gerber');
  const actual=simpleCycle(segments),expected=simpleCycle(expectedSegments);
  need(sameSimpleOutline(actual,expected,.002),'Exported outline differs from native PCB');
  return {edges:segments.length,nativeEdges:expectedSegments.length,unit:'mm',declaredEdgePlating:edgePlating,
    scope:'One simple closed straight profile, including concavity and collinear edge splits; edge plating is not independently verified'};
}

function drillMetadata(text){
  const typeLines=[...text.matchAll(/^;\s*TYPE=([^\r\n]+)\s*$/gm)];
  need(typeLines.length<=1,'Duplicate Excellon plating declaration');
  let plated=null,layerSpan=null;
  if(typeLines.length){const type=typeLines[0][1].trim();need(['PLATED','NON_PLATED','NONPLATED'].includes(type),'Unknown Excellon plating declaration');plated=type==='PLATED';}
  const functions=[...text.matchAll(/^;\s*#@!\s*TF\.FileFunction,([^\r\n]+)\s*$/gm)];
  need(functions.length<=1,'Duplicate Excellon file function');
  if(functions.length){
    const fn=functions[0][1].trim().match(/^(Plated|NonPlated),([1-9][0-9]*),([1-9][0-9]*),(PTH|NPTH)(?:,(?:Drill|Rout|Mixed))?$/);
    need(fn&&Number(fn[2])<Number(fn[3])&&(fn[1]==='Plated')===(fn[4]==='PTH'),'Unsupported Excellon drill span or file function');
    const declaration=fn[1]==='Plated';need(plated===null||plated===declaration,'Conflicting Excellon plating declarations');
    plated=declaration;layerSpan=[Number(fn[2]),Number(fn[3])];
  }
  const layers=[...text.matchAll(/^;\s*Layer:\s*(PTH|NPTH)_Through(?:_Via)?\s*$/gm)];
  need(layers.length<=1,'Duplicate Excellon through-hole layer declaration');
  if(layers.length&&plated!==null)need(plated===(layers[0][1]==='PTH'),'Conflicting Excellon layer/plating declarations');
  return {plated,layerSpan};
}

function slot(a,b,width,metadata){
  const distance=Math.hypot(b.x-a.x,b.y-a.y);need(distance>1e-9,'Zero-length slot is not a round drill declaration');
  return {shape:'slot',x:(a.x+b.x)/2,y:(a.y+b.y)/2,x1:a.x,y1:a.y,x2:b.x,y2:b.y,
    width,length:distance+width,angleDeg:((Math.atan2(b.y-a.y,b.x-a.x)*180/Math.PI)%180+180)%180,...metadata};
}

export function drillFromExcellon(text){
  const metadata=drillMetadata(text),lines=text.replace(/^\uFEFF/,'').split(/\r?\n/).map(line=>line.trim()).filter(line=>line&&!line.startsWith(';'));
  need(lines[0]==='M48'&&lines.at(-1)==='M30'&&lines.filter(line=>line==='M30').length===1&&lines.filter(line=>line==='M48').length===1,'Missing or misplaced Excellon header/end');
  const unitLines=lines.filter(line=>/^(?:METRIC|INCH)/.test(line));need(unitLines.length===1,'Ambiguous Excellon units');
  const units=unitLines[0].match(/^(METRIC|INCH)(?:,(LZ|TZ))?(?:,(0+\.0+))?$/);need(units,'Missing or unsupported Excellon units');
  const formats=[...text.matchAll(/^;\s*FILE_FORMAT=([1-6]):([1-6])\s*$/gm)];need(formats.length<=1,'Ambiguous drill coordinate format');
  const decimalPlaces=formats.length?Number(formats[0][2]):units[3]?.split('.')[1]?.length;
  const digits=formats.length?Number(formats[0][1])+Number(formats[0][2]):units[3]?.replace('.','').length;
  if(formats.length&&units[3])need(decimalPlaces===units[3].split('.')[1].length&&digits===units[3].replace('.','').length,'Conflicting drill coordinate formats');
  const unit=units[1]==='METRIC'?1:25.4,tools=new Map(),holes=[];
  let current=null,body=false,unitsSeen=false,mode='drill',position=null,route=null;
  const coord=value=>{
    if(value.includes('.')){const result=Number(value)*unit;need(Number.isFinite(result),'Non-finite drill coordinate');return result;}
    need(Number.isInteger(decimalPlaces)&&['LZ','TZ'].includes(units[2]),'Integer drill coordinates lack explicit format');
    const sign=value.startsWith('-')?-1:1,number=value.replace(/^[+-]/,'');need(number.length<=digits,'Drill coordinate exceeds declared format');
    // Excellon LZ keeps leading zeros (omits trailing); Gerber FS uses different terminology.
    return sign*Number(units[2]==='LZ'?number.padEnd(digits,'0'):number)/10**decimalPlaces*unit;
  };
  const xy=new RegExp('^X('+decimal+')Y('+decimal+')$'),g85=new RegExp('^X('+decimal+')Y('+decimal+')G85X('+decimal+')Y('+decimal+')$');
  const routing=new RegExp('^G0([01])X('+decimal+')Y('+decimal+')$');
  for(const line of lines){
    if(line==='%'||line==='M95'){need(!body&&unitsSeen,'Repeated or premature Excellon header end');body=true;continue;}
    if(!body){
      const t=line.match(new RegExp('^T([0-9]+)C('+decimal+')$'));
      if(t){const id=Number(t[1]),diameter=Number(t[2])*unit;need(unitsSeen&&id>0&&id<=99&&!tools.has(id)&&Number.isFinite(diameter)&&diameter>0,'Invalid drill tool');tools.set(id,diameter);}
      else if(line===unitLines[0]){need(!unitsSeen,'Repeated drill units');unitsSeen=true;}
      else need(line==='M48','Unsupported drill header: '+line);
      continue;
    }
    if(line==='G90'){need(!route,'Coordinate mode changes within a slot');continue;}
    if(line==='G05'){need(!route,'Drill mode begins before route ends');mode='drill';continue;}
    if(line==='M30'){need(!route,'Unfinished routed slot');continue;}
    const t=line.match(/^T([0-9]+)$/);if(t){need(!route&&tools.has(Number(t[1])),'Unknown or mid-route drill tool');current=Number(t[1]);continue;}
    if(line==='M15'){need(mode==='rout'&&position&&current&&!route,'Slot tool-down lacks route start or tool');route=[position];continue;}
    if(line==='M16'){
      need(mode==='rout'&&route?.length>=2,'Slot tool-up has no complete route');
      const first=route[0],last=route.at(-1),dx=last.x-first.x,dy=last.y-first.y,length=Math.hypot(dx,dy);let previous=-1;
      for(const p of route){const projection=((p.x-first.x)*dx+(p.y-first.y)*dy)/length;
        need(length>0&&Math.abs((p.x-first.x)*dy-(p.y-first.y)*dx)<=1e-9*length&&projection>previous,'Bent or retraced routed slots are unsupported');previous=projection;}
      holes.push(slot(first,last,tools.get(current),metadata));route=null;continue;
    }
    const run=line.match(routing);
    if(run){
      const point={x:coord(run[2]),y:coord(run[3])};
      if(run[1]==='0'){need(!route,'Route move occurs with tool down');mode='rout';position=point;}
      else{need(mode==='rout'&&route&&current,'Slot draw lacks tool-down');route.push(point);position=point;}
      continue;
    }
    const routedSlot=line.match(g85);
    if(routedSlot){
      need(mode==='drill'&&current&&!route,'G85 slot lacks drill mode or tool');
      const a={x:coord(routedSlot[1]),y:coord(routedSlot[2])},b={x:coord(routedSlot[3]),y:coord(routedSlot[4])};
      holes.push(slot(a,b,tools.get(current),metadata));position=b;continue;
    }
    const hit=line.match(xy);need(hit&&current&&mode==='drill'&&!route,'Unsupported drill command: '+line);
    position={x:coord(hit[1]),y:coord(hit[2])};holes.push({shape:'round',...position,diameter:tools.get(current),...metadata});
  }
  need(body,'Excellon header never ended');return holes;
}
