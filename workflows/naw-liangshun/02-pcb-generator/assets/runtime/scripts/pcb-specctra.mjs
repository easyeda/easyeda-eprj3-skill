/** Local Specctra bridge. Geometry uses mil; SES integers use its declared resolution.
 * This module does not authorize writing a PCB. Existing independent gates remain mandatory.
 */
import {pcbRules}from './pcb-rules.mjs';
import {validateConvexPolygon}from './pcb-polygon.mjs';
import {createHash}from 'node:crypto';
const q=s=>{s=String(s);if(/["\\\x00-\x1f]/.test(s))throw Error('Specctra 标识符包含未支持转义');return '"'+s+'"';};
const num=v=>{if(!Number.isFinite(v)||Math.abs(v)>1000000)throw Error('Specctra 坐标无效/越界');return String(+v.toFixed(6));};
const layer=n=>'L'+n;
const copperHash=c=>createHash('sha256').update(JSON.stringify({lines:c.lines,vias:c.vias})).digest('hex');
const lineKey=l=>[l.net,l.layer,num(l.w),...[[l.x1,l.y1],[l.x2,l.y2]].map(p=>p.map(num).join(',')).sort()].join('/');
export function exportSpecctra(args,{initialCopper={lines:[],vias:[]},protectOnlyNecks=false,mandatoryLines=[],movableNets,reservedLines=[],fixedGroundVias=[]}={}){
  const layers=args.copperLayers===4?[1,15,16,2]:args.copperLayers===2?[1,2]:[];
  if(!layers.length)throw Error('Specctra 仅支持已实现2/4层');
  const minimumClearance= args.minimumClearanceMil??0;
  if(!Number.isFinite(minimumClearance)||minimumClearance<0)throw Error('Invalid minimum solver clearance');
  if(!Array.isArray(reservedLines)||!Array.isArray(fixedGroundVias))throw Error('Specctra地通道/地孔须为数组');
  for(const l of reservedLines)if(l.net!==args.groundNet||!args.groundNet||!layers.includes(l.layer)||![l.x1,l.y1,l.x2,l.y2,l.w].every(Number.isFinite)||l.w<=0||Math.hypot(l.x2-l.x1,l.y2-l.y1)<1e-7)throw Error('Specctra无效地通道');
  for(const v of fixedGroundVias)if(v.net!==args.groundNet||!args.groundNet||![v.x,v.y,v.diameter,v.holeDiameter].every(Number.isFinite)||v.holeDiameter<=0||v.diameter<=v.holeDiameter)throw Error('Specctra无效预置地孔');
  if(args.slots?.length)throw Error('Specctra 开槽障碍转换尚未实现');
  if(!Array.isArray(initialCopper.lines)||!Array.isArray(initialCopper.vias))throw Error('Specctra初始铜箔须为数组');
  // Exact reverse duplicates are the same physical segment. Keep one before
  // hashing, protection and DSN generation so a duplicated retained trunk
  // cannot become a self-overlap that the router reports as unfixable.
  initialCopper={...initialCopper,
    lines:[...new Map(initialCopper.lines.map(l=>[lineKey(l),l])).values()],
    vias:[...new Map(initialCopper.vias.map(v=>[[v.net,num(v.x),num(v.y)].join('/'),v])).values()]};
  const bounds=args.bounds;
  if(args.outlineSegs?.length&&args.outlineSegs.some(s=>!(Math.abs(s.x1-s.x2)<.001&&[bounds.minX,bounds.maxX].some(x=>Math.abs(x-s.x1)<.001)||Math.abs(s.y1-s.y2)<.001&&[bounds.minY,bounds.maxY].some(y=>Math.abs(y-s.y1)<.001))))throw Error('Specctra 当前只转换已核对的矩形板框');
  const active=new Map(args.nets.filter(n=>n.pins.length>=2).map(n=>[n.name,new Set(n.pins)]));
  // The pinned backend accepts the same isolated-pad representation already used
  // for excluded ground pads. These extra pads are router-only obstacles, never EDA components.
  const reservedPads=reservedLines.map((l,i)=> {
    // Specctra obstacle pads have no line primitive. An OVAL segment is the
    // exact capsule for the corridor width instead of a square covering its
    // whole bounding box and over-blocking legal routes.
    const len=Math.hypot(l.x2-l.x1,l.y2-l.y1);
    return {k:'__GROUND_CORRIDOR:'+i,net:null,x:(l.x1+l.x2)/2,y:(l.y1+l.y2)/2,
      shape:'OVAL',hw:(len+l.w)/2,hh:l.w/2,ang:Math.atan2(l.y2-l.y1,l.x2-l.x1)*180/Math.PI,
      layer:l.layer,virtual:true};
  });
  fixedGroundVias.forEach((v,i)=>reservedPads.push({k:'__GROUND_VIA:'+i,net:null,x:v.x,y:v.y,shape:'ELLIPSE',hw:v.diameter/2,hh:v.diameter/2,layer:1,through:true,virtual:true}));
  const exportPads=[...args.pads,...reservedPads],usedNets=new Set(args.nets.map(n=>n.name));
  // A ground-access corridor and its landing via are one same-net physical
  // reservation. Giving each isolated pad its own obstacle net made every
  // intentional corridor/via junction look like a pin-to-pin clearance error.
  let groundReservationNet='__GROUND_RESERVATION';
  while(usedNets.has(groundReservationNet))groundReservationNet='_'+groundReservationNet;
  usedNets.add(groundReservationNet);
  for(const p of reservedPads)p.obstacleNet=groundReservationNet;
  const pinNets=exportPads.map((p,i)=>{if(p.obstacleNet)return p.obstacleNet;if(active.get(p.net)?.has(p.k))return p.net;let name='__OBSTACLE_'+i;while(usedNets.has(name))name='_'+name;usedNets.add(name);return name;});
  const network=new Map();pinNets.forEach((n,i)=>{if(!network.has(n))network.set(n,[]);network.get(n).push('P'+i+'-1');});
  const blocks=[],images=[],stacks=[];
  exportPads.forEach((p,i)=>{
    const ls=p.through?layers:[p.layer];if(ls.some(l=>!layers.includes(l)))throw Error('焊盘不在实际铜层: '+p.k);
    const co=Math.cos((p.ang||0)*Math.PI/180),si=Math.sin((p.ang||0)*Math.PI/180),rotate=([x,y])=>[x*co-y*si,x*si+y*co];
    // The router event graph can report a same-net fixed via as colliding with
    // an envelope rectangle. Prefer the already world-coordinate true polygon
    // from the board readback. Do not rotate it again here: polygonPoints are
    // already in board coordinates, unlike generic RECT fields.
    const recordedPolygon=Array.isArray(p.polygonPoints)&&p.polygonPoints.length>=3
      &&p.polygonPoints.every(q=>Array.isArray(q)&&Number.isFinite(q[0])&&Number.isFinite(q[1]));
    let shape;
    if(recordedPolygon){
      validateConvexPolygon(p.polygonPoints);
      const points=p.polygonPoints.map(([x,y])=>[x-p.x,y-p.y]);
      shape=l=>`(polygon ${layer(l)} 0 ${points.flat().map(num).join(' ')})`;
    }else if(['OVAL','ELLIPSE'].includes(p.shape)){
      const r=Math.min(p.hw,p.hh),half=Math.abs(p.hw-p.hh),a=rotate(p.hw>=p.hh?[half,0]:[0,half]);
      shape=l=>half<.00001?`(circle ${layer(l)} ${num(2*r)})`:`(path ${layer(l)} ${num(2*r)} ${num(-a[0])} ${num(-a[1])} ${num(a[0])} ${num(a[1])})`;
    }else if(['RECT','ROUNDRECT'].includes(p.shape)){
      const pts=[[-p.hw,-p.hh],[p.hw,-p.hh],[p.hw,p.hh],[-p.hw,p.hh]].map(rotate);
      shape=l=>`(polygon ${layer(l)} 0 ${pts.flat().map(num).join(' ')})`;
    }else throw Error('Specctra 未支持焊盘铜形: '+p.shape);
    images.push(`(image I${i} (pin S${i} 1 0 0))`);
    stacks.push(`(padstack S${i} ${ls.map(l=>`(shape ${shape(l)})`).join(' ')} (attach off))`);
    blocks.push(`(component I${i} (place P${i} ${num(p.x)} ${num(p.y)} front 0))`);
  });
  const viaDiameter=Math.ceil(pcbRules.viaDiameter*100)/100,viaHole=Math.max(12.01,Math.ceil(pcbRules.viaHole*100)/100);
  const viaName='THROUGH';stacks.push(`(padstack ${viaName} ${layers.map(l=>`(shape (circle ${layer(l)} ${num(viaDiameter)}))`).join(' ')} (attach off))`);
  const classes=[...active.keys()].map((net,i)=>`(class C${i} ${q(net)} (circuit (use_via ${viaName})) (rule (width ${num(args.netWidths?.[net]??args.defaultWidthMil??8)})))`);
  if(!Array.isArray(mandatoryLines))throw Error('Specctra mandatory lines must be an array');
  const initialKeys=new Set(initialCopper.lines.map(lineKey)),mandatoryKeys=new Set(mandatoryLines.map(lineKey));
  if([...mandatoryKeys].some(k=>!initialKeys.has(k)))throw Error('Mandatory copper absent from input');
  if(movableNets!==undefined&&(!Array.isArray(movableNets)||movableNets.some(n=>!active.has(n))))throw Error('Invalid movable net scope');
  const movable=movableNets===undefined?null:new Set(movableNets);
  const protectedLines=initialCopper.lines.filter(l=>!protectOnlyNecks||movable&&!movable.has(l.net)||mandatoryKeys.has(lineKey(l))||l.w<(args.netWidths?.[l.net]??args.defaultWidthMil??8)-.005);
  const wires=initialCopper.lines.map(l=>{if(!active.has(l.net)||!layers.includes(l.layer))throw Error('预置铜不在活动网络/铜层');return `(wire (path ${layer(l.layer)} ${num(l.w)} ${[l.x1,l.y1,l.x2,l.y2].map(num).join(' ')}) (net ${q(l.net)}) ${protectedLines.includes(l)?'(type protect)':''})`;});
  const protectedVias=[];
  const vs=initialCopper.vias.map(v=>{if(Math.abs(v.diameter-viaDiameter)>.02||Math.abs(v.holeDiameter-viaHole)>.02)throw Error('未支持的预置过孔尺寸');const fixed=!protectOnlyNecks||movable&&!movable.has(v.net)||protectedLines.some(l=>l.net===v.net&&[1,2].some(e=>Math.hypot(l['x'+e]-v.x,l['y'+e]-v.y)<.02));if(fixed)protectedVias.push(v);return `(via ${viaName} ${num(v.x)} ${num(v.y)} (net ${q(v.net)}) ${fixed?'(type protect)':''})`;});
  const b=args.bounds,boundary=[b.minX,b.minY,b.maxX,b.minY,b.maxX,b.maxY,b.minX,b.maxY,b.minX,b.minY];
  // An inner ground layer remains a physical via/pad layer, disabled for signal routing.
  const settings=`(autoroute_settings (autoroute on) (postroute on) (vias on) ${layers.map((l,i)=>`(layer_rule ${layer(l)} (active ${l===args.groundLayer?'off':'on'}) (preferred_direction ${i%2?'vertical':'horizontal'}))`).join(' ')})`;
  const dsn=`(pcb workflow (parser (string_quote ") (space_in_quoted_tokens on) (host_cad PCBWorkflow)) (resolution mil 1000) (unit mil)
    (structure ${layers.map((l,i)=>`(layer ${layer(l)} (type signal) (property (index ${i})))`).join(' ')} (boundary (path pcb 0 ${boundary.map(num).join(' ')})) (via ${viaName})
      (rule (width 8) (clearance ${num(Math.max(pcbRules.padTrack,pcbRules.viaTrack,minimumClearance)+.05)}) (clearance ${num(Math.max(pcbRules.trackTrack,minimumClearance)+.05)} (type wire_wire)) (clearance 0 (type smd_smd))) ${settings})
    (placement ${blocks.join('\n')}) (library ${images.join('\n')} ${stacks.join('\n')})
    (network ${[...network].map(([n,pins])=>`(net ${q(n)} (pins ${pins.join(' ')}))`).join('\n')} ${classes.join('\n')})
    (wiring ${wires.join('\n')} ${vs.join('\n')}))`;
  return {dsn,manifest:{schema:'pcb-specctra-input/v1',layers,initialCopperMode:protectOnlyNecks?'MOVABLE_TRUNKS_FIXED_NECKS':'FIXED_ALL',
    inputCopperSha256:copperHash(initialCopper),fixedCopper:structuredClone({lines:protectedLines,vias:protectedVias}),movableNets:movable?[...movable]:null,
    groundReservations:{lines:reservedLines,vias:fixedGroundVias,obstaclePads:reservedPads.length,scope:'ROUTER_ONLY_ISOLATED_PADS_NOT_GROUND_CONNECTIVITY'},pads:exportPads.map((p,i)=>({id:'P'+i,k:p.k,x:p.x,y:p.y,net:p.net,internalNet:pinNets[i],...(p.virtual?{virtual:true}:{})})),via:{name:viaName,diameter:viaDiameter,holeDiameter:viaHole},activeNets:[...active.keys()],scope:'LOCAL_ROUTING_INPUT_NOT_VERIFIED'}};
}

export function parseSExpression(text){
  const tokens=text.match(/"(?:[^"\\]|\\.)*"|[()]|[^\s()]+/g)||[],stack=[],roots=[];
  for(const t of tokens){if(t==='('){const a=[];(stack.length?stack.at(-1):roots).push(a);stack.push(a);}else if(t===')'){if(!stack.length)throw Error('SES括号不匹配');stack.pop();}else{if(!stack.length)throw Error('SES根外数据');stack.at(-1).push(t.startsWith('"')?JSON.parse(t):t);}}
  if(stack.length||roots.length!==1)throw Error('SES结构不完整');return roots[0];
}
const child=(a,n)=>a.find(v=>Array.isArray(v)&&v[0]===n);
export function importSpecctraSession(text,manifest,{initialCopper={lines:[],vias:[]},placementGridMil}={}){
  const root=parseSExpression(text),routes=child(root,'routes');if(root[0]!=='session'||!routes)throw Error('不是完整Specctra会话');
  const res=child(routes,'resolution'),unit=res?.[1],factor=Number(res?.[2]);if(!['mil','um'].includes(unit)||!Number.isFinite(factor)||factor<=0)throw Error('SES分辨率无效');
  const scale=1/(factor*(unit==='um'?25.4:1)),n=x=>{const v=Number(x)*scale;if(!Number.isFinite(v))throw Error('SES几何无效');return v;};
  const library=child(routes,'library_out'),stacks=library?.filter(x=>Array.isArray(x)&&x[0]==='padstack'&&x[1]===manifest.via.name)||[];
  for(const stack of stacks){const seenLayers=new Set();for(const shape of stack.filter(x=>Array.isArray(x)&&x[0]==='shape')){
    const c=shape[1],l=Number(c?.[1]?.replace(/^L/,''));if(c?.[0]!=='circle'||!manifest.layers.includes(l)||Math.abs(n(c[2])-manifest.via.diameter)>.003||Math.abs(n(c[3]??0))>.001||Math.abs(n(c[4]??0))>.001)throw Error('SES过孔铜形与输入不一致');seenLayers.add(l);
  }if(seenLayers.size!==manifest.layers.length)throw Error('SES过孔未覆盖实际铜层');}
  const placement=child(root,'placement'),seen=new Set(),placeRes=child(placement??[],'resolution');
  if(placementGridMil!==undefined&&(placementGridMil!==.01||placeRes?.[1]!==unit||Number(placeRes?.[2])!==factor))
    throw Error('Unverified SES placement grid or resolution');
  const gridCoordinate=(a,b)=>Math.abs(a/placementGridMil-Math.round(a/placementGridMil))<1e-6
    &&Math.abs(a-b)<=placementGridMil/2+1e-8;
  for(const c of placement?.slice(1)||[]){
    if(!Array.isArray(c)||c[0]!=='component')continue;
    for(const p of c.filter(v=>Array.isArray(v)&&v[0]==='place')){
      const index=manifest.pads.findIndex(x=>x.id===p[1]),original=manifest.pads[index],x=n(p[2]),y=n(p[3]);
      const position=original&&(Math.hypot(x-original.x,y-original.y)<=.003||placementGridMil!==undefined
        &&gridCoordinate(x,original.x)&&gridCoordinate(y,original.y));
      if(!position||c[1]!=='I'+index||seen.has(p[1])||p[4]!=='front'||Number(p[5])!==0)throw Error('SES改变/未知元件位置');
      seen.add(p[1]);
    }
  }
  if(seen.size!==manifest.pads.length)throw Error('SES缺失放置核对信息');
  if(manifest.inputCopperSha256&&copperHash(initialCopper)!==manifest.inputCopperSha256)throw Error('SES input copper binding changed');
  // Movable input trunks may have been removed or shoved. Re-adding them here
  // would silently restore obsolete copper and create shorts after import.
  const retained=manifest.fixedCopper??initialCopper;
  const lines=[...retained.lines.map(l=>({...l}))],vias=[...retained.vias.map(v=>({...v})),...(manifest.groundReservations?.vias||[]).map(v=>({...v}))];
  const active=new Set(manifest.activeNets),nets=child(routes,'network_out');if(!nets)throw Error('SES缺少网络结果');
  const degeneratePaths=[];
  for(const net of nets.slice(1)){
    if(!Array.isArray(net)||net[0]!=='net')continue;const name=net[1];
    for(const item of net.slice(2)){
      if(!Array.isArray(item))continue;
      if(['wire','via'].includes(item[0])&&!active.has(name))throw Error('SES为排除网络生成铜箔');
      if(item[0]==='wire'){
        const p=child(item,'path');
        // Shape must still be 3 header tokens plus paired coordinates, otherwise the
        // payload is corrupt and the whole session is untrustworthy.
        if(!p||(p.length-3)%2||p.length<5)throw Error('SES走线结构无效');
        const l=Number(p[1]?.replace(/^L/,''));if(!manifest.layers.includes(l))throw Error('SES未知铜层');const width=n(p[2]);
        // A single-point path is a degenerate zero-length stub the router emits for a
        // connection it never resolved. It carries no copper, so dropping it cannot
        // hide a missing trace: connectivity is re-assessed independently downstream,
        // and the count stays visible in report.degeneratePaths instead of failing
        // the entire board on one 5-token stub.
        if(p.length===5){degeneratePaths.push({net:name,layer:l,width,x:n(p[3]),y:n(p[4])});continue;}
        for(let i=3;i+3<p.length;i+=2)lines.push({net:name,layer:l,w:width,x1:n(p[i]),y1:n(p[i+1]),x2:n(p[i+2]),y2:n(p[i+3])});
      }else if(item[0]==='via'){
        if(item[1]!==manifest.via.name||!stacks.length)throw Error('SES未知/缺少过孔类型');vias.push({net:name,x:n(item[2]),y:n(item[3]),diameter:manifest.via.diameter,holeDiameter:manifest.via.holeDiameter});
      }
    }
  }
  const unique=(items,key)=>[...new Map(items.map(x=>[key(x),x])).values()];
  const point=(x,y)=>num(x)+','+num(y);
  return {lines:unique(lines,l=>[l.net,l.layer,num(l.w),...[point(l.x1,l.y1),point(l.x2,l.y2)].sort()].join('/')),vias:unique(vias,v=>[v.net,point(v.x,v.y)].join('/')),report:{acceptance:'NOT_VERIFIED',engine:'freerouting',scope:'SES_IMPORTED_REQUIRES_INDEPENDENT_CONNECTIVITY_CLEARANCE_WIDTH_TEARDROPS_AND_NATIVE_COLD_GATES',
    degeneratePaths:degeneratePaths.length,degenerateSamples:degeneratePaths.slice(0,5)}};
}
