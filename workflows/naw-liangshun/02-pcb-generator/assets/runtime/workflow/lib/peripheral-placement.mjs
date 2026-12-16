/** Explicit placement intent, resolved from this project's nets and native envelopes. */
import {placementPolicy,placementConflict,rectangularKeepoutConflict} from './placement-geometry.mjs';
import {classifyCircuit,netRole} from './component-roles.mjs';
import {placementIntentPolicy} from './placement-intent.mjs';
const cmp=(a,b)=>a.localeCompare(b,undefined,{numeric:true});
const refOf=pin=>pin.slice(0,pin.indexOf('.'));
export const envelope=n=>({x0:n.x+n.local.x0,x1:n.x+n.local.x1,y0:n.y+n.local.y0,y1:n.y+n.local.y1});
const union=boxes=>({x0:Math.min(...boxes.map(b=>b.x0)),x1:Math.max(...boxes.map(b=>b.x1)),y0:Math.min(...boxes.map(b=>b.y0)),y1:Math.max(...boxes.map(b=>b.y1))});
const overlap=rectangularKeepoutConflict;
const edgeInfo=edge=>{if(!['min-x','max-x','min-y','max-y'].includes(edge))throw Error('peripheralRows.edge 需要 min-x/max-x/min-y/max-y');return {horizontal:edge.endsWith('y'),inward:edge.startsWith('min')?1:-1};};

export function peripheralGroups(circuit){
 const pcb=circuit.pcb||{},components=new Map(circuit.components.map(c=>[c.ref,c])),rows=pcb.peripheralRows??[];
 if(!Array.isArray(rows))throw Error('peripheralRows 须为数组');
 const owned=new Map(),roles=classifyCircuit(circuit);
 const isRail=name=>['ground','power'].includes(netRole(name,pcb));
 const passive=c=>['resistor','capacitor','pull-up','pull-down','current-limit'].includes(roles.byRef.get(c?.ref)?.role);
 const anchors=new Set(rows.flatMap(r=>r?.refs||[])),nets=circuit.nets||circuit.expectGroups||[];
 const result=rows.map((row,index)=>{
  if(!row||typeof row!=='object'||Array.isArray(row))throw Error('peripheralRows 项须为对象');
  edgeInfo(row.edge);
  if(!Array.isArray(row.refs)||!row.refs.length||row.refs.some(r=>typeof r!=='string'||!components.has(r)))throw Error('peripheralRows.refs 须引用当前工程器件');
  const allowed=new Set(['refs','edge','insetMil','maxInsetMil','gapMil','supportGapMil','reserveMarginMil','includePassives','supportRefs','alignmentToleranceMil']);
  for(const key of Object.keys(row))if(!allowed.has(key))throw Error('未知外围布局字段: '+key);
  for(const key of ['insetMil','maxInsetMil','gapMil','supportGapMil','reserveMarginMil','alignmentToleranceMil'])if(row[key]!=null&&(!Number.isFinite(row[key])||row[key]<0))throw Error(key+' 须为非负有限 mil 数值');
  if(row.maxInsetMil!=null&&row.maxInsetMil<(row.insetMil??20))throw Error('maxInsetMil 不得小于 insetMil');
  if(row.includePassives!=null&&typeof row.includePassives!=='boolean')throw Error('includePassives 须为布尔值');
  if(row.supportRefs!=null&&(!row.supportRefs||typeof row.supportRefs!=='object'||Array.isArray(row.supportRefs)))throw Error('supportRefs 须为按主器件指定配套器件的对象');
  for(const ref of Object.keys(row.supportRefs||{}))if(!row.refs.includes(ref))throw Error('supportRefs 主器件不在该行: '+ref);
  const groups=row.refs.map(ref=>{
   let support=row.supportRefs?.[ref];
   if(support!=null&&(!Array.isArray(support)||support.some(r=>typeof r!=='string'||!components.has(r))))throw Error('supportRefs 须引用当前工程器件');
   if(support==null){support=[];if(row.includePassives!==false)for(const net of nets){if(isRail(net.name)||!net.pins.some(p=>refOf(p)===ref))continue;
    for(const pin of net.pins){const other=refOf(pin);if(other!==ref&&!anchors.has(other)&&passive(components.get(other)))support.push(other);}
   }}
   const refs=[ref,...new Set([...support].sort(cmp))];
   for(const member of refs){if(owned.has(member))throw Error('外围模块重复归属: '+member+'；请显式指定 supportRefs');if((pcb.lockedRefs||[]).includes(member)||(pcb.connectors||[]).some(c=>c.ref===member))throw Error('外围行不能挪动已固定/接口器件: '+member);owned.set(member,ref);}
   return {ref,support:refs.slice(1),refs};
  });
  return {...row,index,groups,refs:groups.flatMap(g=>g.refs)};
 });
 return result;
}

export function validatePlacementOptions(circuit){
 placementIntentPolicy(circuit,circuit.components.map(c=>c.ref));
 if(circuit.pcb?.placementGridMil!=null&&(!Number.isFinite(circuit.pcb.placementGridMil)||circuit.pcb.placementGridMil<=0))throw Error('placementGridMil 须为正数有限 mil 数值');
 peripheralGroups(circuit);const h=circuit.pcb?.headerChannel;
 if(h==null||h===false)return;
 if(h!==true&&(!h||typeof h!=='object'||Array.isArray(h)))throw Error('headerChannel 须为 true/false 或显式通道对象');
 if(h===true)return;
 for(const key of Object.keys(h))if(!['refs','clearanceMil','allowOutsideRefs'].includes(key))throw Error('未知 headerChannel 字段: '+key);
 const refs=new Set(circuit.components.map(c=>c.ref));
 if(h.refs!=null&&(!Array.isArray(h.refs)||h.refs.length!==2||new Set(h.refs).size!==2||h.refs.some(r=>!refs.has(r))))throw Error('headerChannel.refs 须为两个不同的当前器件');
 if(h.clearanceMil!=null&&(!Number.isFinite(h.clearanceMil)||h.clearanceMil<0))throw Error('headerChannel.clearanceMil 须为非负有限 mil 数值');
 if(h.allowOutsideRefs!=null&&(!Array.isArray(h.allowOutsideRefs)||h.allowOutsideRefs.some(r=>!refs.has(r))))throw Error('headerChannel.allowOutsideRefs 须引用当前器件');
}

export function headerChannelFor(nodes,pcb){
 const option=pcb.headerChannel;if(option==null||option===false)return null;
 const shape=n=>{const b=envelope(n),w=b.x1-b.x0,h=b.y1-b.y0;return h>3*w?'x':w>3*h?'y':null;};
 let headers=option.refs?option.refs.map(ref=>nodes.find(n=>n.ref===ref)):nodes.filter(n=>n.through&&new Set(n.pads.map(p=>p.num??p.k)).size>=8&&shape(n));
 if(headers.length!==2||headers.some(n=>!n||!n.through||!shape(n))||shape(headers[0])!==shape(headers[1]))throw Error('显式排针通道需要两条同向长排针；多排针工程须指定 refs');
 const axis=shape(headers[0]),lo=axis+'0',hi=axis+'1';headers.sort((a,b)=>envelope(a)[lo]-envelope(b)[lo]);
 const clearance=option.clearanceMil??placementPolicy(pcb).componentGapMil,min=envelope(headers[0])[hi]+clearance,max=envelope(headers[1])[lo]-clearance;
 if(max-min<=0)throw Error('排针之间没有可用功能器件通道');
 return {axis,min,max,refs:headers.map(n=>n.ref),clearanceMil:clearance};
}
export function channelContains(node,box,channel,pcb){
 if(!channel||channel.refs.includes(node.ref)||(pcb.connectors||[]).some(c=>c.ref===node.ref)||(pcb.headerChannel?.allowOutsideRefs||[]).includes(node.ref)||new Set(node.pads.map(p=>p.num??p.k)).size<2)return true;
 return box[channel.axis+'0']>=channel.min-.1&&box[channel.axis+'1']<=channel.max+.1;
}

function rowTemplate(row,byRef,gap){
 const {horizontal,inward}=edgeInfo(row.edge),along=horizontal?'x':'y',cross=horizontal?'y':'x';
 const width=n=>n.local[along+'1']-n.local[along+'0'],depth=n=>n.local[cross+'1']-n.local[cross+'0'];
 const groups=row.groups.map(g=>({...g,node:byRef.get(g.ref),supports:g.support.map(r=>byRef.get(r))}));
 if(groups.some(g=>!g.node||g.supports.some(n=>!n)))throw Error('外围模块缺少实际 PCB 几何');
 for(const g of groups)for(const n of g.supports)if(new Set(n.pads.map(p=>p.num??p.k)).size!==2)throw Error('外围配套器件必须为两端无源器件: '+n.ref);
 const mainHalf=Math.max(...groups.map(g=>depth(g.node)))/2,supportHalf=Math.max(0,...groups.flatMap(g=>g.supports.map(depth)))/2;
 const supportCross=inward*(mainHalf+Math.max(row.supportGapMil??gap,gap)+supportHalf),entries=[];
 let cursor=0;const rowGap=Math.max(row.gapMil??gap,gap);
 for(const g of groups){const sw=g.supports.reduce((s,n)=>s+width(n),0)+Math.max(0,g.supports.length-1)*gap,moduleWidth=Math.max(width(g.node),sw),mid=cursor+moduleWidth/2;
  const add=(n,a,c)=>entries.push({node:n,x:horizontal?a-(n.local.x0+n.local.x1)/2:c-(n.local.x0+n.local.x1)/2,y:horizontal?c-(n.local.y0+n.local.y1)/2:a-(n.local.y0+n.local.y1)/2});
  add(g.node,mid,0);let sc=mid-sw/2;for(const n of g.supports){add(n,sc+width(n)/2,supportCross);sc+=width(n)+gap;}cursor+=moduleWidth+rowGap;
 }
 const boxes=entries.map(e=>envelope({...e.node,x:e.x,y:e.y}));return {entries,box:union(boxes),horizontal,inward,along,cross};
}

export function planPeripheralRows(rows,nodes,board,{gap,step,free,channel}){
 const plans=[],byRef=new Map(nodes.map(n=>[n.ref,n]));
 const peersFree=entries=>entries.every((e,i)=>entries.slice(0,i).every(p=>!(e.node.through||p.node.through||e.node.layer===p.node.layer)||!placementConflict(envelope({...e.node,x:e.x,y:e.y}),envelope({...p.node,x:p.x,y:p.y}),gap)));
 for(const row of rows){const t=rowTemplate(row,byRef,gap),lo=t.along+'0',hi=t.along+'1',clo=t.cross+'0',chi=t.cross+'1';
  const min=Math.max(board[lo]+10,channel?.axis===t.along?channel.min:-Infinity),max=Math.min(board[hi]-10,channel?.axis===t.along?channel.max:Infinity),width=t.box[hi]-t.box[lo];
  if(width>max-min+.1)throw Error('外围模块一排放不下；请调整行数/边缘或板框，不会散放模块: '+row.groups.map(g=>g.ref).join(','));
  const middle=(min+max-t.box[lo]-t.box[hi])/2,shifts=[middle];for(let d=step;d<=max-min;d+=step)shifts.push(middle-d,middle+d);
  let selected=null;const maxInset=row.maxInsetMil??Math.max(row.insetMil??20,(board[chi]-board[clo])/3);
  search:for(let inset=row.insetMil??20;inset<=maxInset+.1;inset+=step)for(const alongShift of shifts){
   if(t.box[lo]+alongShift<min-.1||t.box[hi]+alongShift>max+.1)continue;
   const crossShift=t.inward>0?board[clo]+inset-t.box[clo]:board[chi]-inset-t.box[chi];
   const entries=t.entries.map(e=>({...e,x:e.x+(t.horizontal?alongShift:crossShift),y:e.y+(t.horizontal?crossShift:alongShift)}));
   if(!peersFree(entries)||!entries.every(e=>free(e.node,e.x,e.y)))continue;
   const boxes=entries.map(e=>envelope({...e.node,x:e.x,y:e.y}));if(plans.some(p=>boxes.some(b=>overlap(b,p.box,p.reserveMarginMil))))continue;
   selected={index:row.index,edge:row.edge,refs:row.refs,groups:row.groups,entries,box:union(boxes),insetMil:inset,reserveMarginMil:Math.max(row.reserveMarginMil??gap,gap)};break search;
  }
  if(!selected)throw Error('外围预留行放不下；保持模块成组，需调整行数/边缘或板框: '+row.groups.map(g=>g.ref).join(','));plans.push(selected);
 }
 return plans;
}

export function verifyPeripheralRows(nodes,circuit,board){
 const rows=peripheralGroups(circuit),byRef=new Map(nodes.map(n=>[n.ref,n])),violations=[],details=[],componentGap=placementPolicy(circuit).componentGapMil;
 for(const row of rows){const t=rowTemplate(row,byRef,componentGap),anchors=row.groups.map(g=>byRef.get(g.ref)),centres=anchors.map(n=>({ref:n.ref,along:(envelope(n)[t.along+'0']+envelope(n)[t.along+'1'])/2,cross:(envelope(n)[t.cross+'0']+envelope(n)[t.cross+'1'])/2})),tolerance=row.alignmentToleranceMil??.5;
  const spread=Math.max(...centres.map(c=>c.cross))-Math.min(...centres.map(c=>c.cross));if(spread>tolerance)violations.push({rule:'PERIPHERAL_ALIGNMENT',row:row.index,spreadMil:spread,toleranceMil:tolerance});
  if(centres.some((c,i)=>i&&c.along<=centres[i-1].along))violations.push({rule:'PERIPHERAL_ORDER',row:row.index});
  const boxes=row.refs.map(r=>envelope(byRef.get(r))),b=union(boxes),inset=t.inward>0?b[t.cross+'0']-board[t.cross+'0']:board[t.cross+'1']-b[t.cross+'1'];
  const maxInset=row.maxInsetMil??Math.max(row.insetMil??20,(board[t.cross+'1']-board[t.cross+'0'])/3);
  if(inset<(row.insetMil??20)-.5||inset>maxInset+.5)violations.push({rule:'PERIPHERAL_EDGE',row:row.index,insetMil:inset,maxInsetMil:maxInset});
  for(const g of row.groups){const anchor=byRef.get(g.ref),a=envelope(anchor),expected=t.entries.filter(e=>g.refs.includes(e.node.ref)),moduleBox=union(expected.map(e=>envelope({...e.node,x:e.x,y:e.y}))),main=t.entries.find(e=>e.node.ref===g.ref),mainCentre=(envelope({...main.node,x:main.x,y:main.y})[t.along+'0']+envelope({...main.node,x:main.x,y:main.y})[t.along+'1'])/2,actualCentre=(a[t.along+'0']+a[t.along+'1'])/2;
   for(const ref of g.support){const s=envelope(byRef.get(ref)),gap=t.inward>0?s[t.cross+'0']-a[t.cross+'1']:a[t.cross+'0']-s[t.cross+'1'];
    if(gap<Math.max(row.supportGapMil??componentGap,componentGap)-.5||s[t.along+'0']<moduleBox[t.along+'0']-mainCentre+actualCentre-.5||s[t.along+'1']>moduleBox[t.along+'1']-mainCentre+actualCentre+.5)violations.push({rule:'PERIPHERAL_SUPPORT',row:row.index,anchor:g.ref,component:ref});
   }
  }
  details.push({index:row.index,edge:row.edge,groups:row.groups,alignmentSpreadMil:spread,insetMil:inset,box:b});
 }
 return {ok:!violations.length,configured:!!rows.length,violations,rows:details};
}
