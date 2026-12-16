/** Incremental admission and final inspection share the existing R2 angle definitions. No EDA access. */
import {pcbRouteQuality} from '../scripts/pcb-route-quality.mjs';
import {copperBoundaryCheck,simpleCopperOutline,nativeCopperOutline} from '../scripts/pcb-copper-boundary.mjs';
import {nativeFootprintBoundaries} from '../scripts/pcb-footprint-boundary.mjs';

export function routingData(board) {
  const pads=(board.components||[]).flatMap(c=>(c.pads||[]).map(p=>{
    // Unknown API pad shapes only exempt angles within a safe inscribed circle.
    // Native world polygons can use their actual outline.
    const radius=Math.min(p.w/2||p.hw||0,p.h/2||p.hh||0);
    return {k:c.ref+':'+p.padNumber,net:p.net,x:p.x,y:p.y,layer:p.layerId,through:p.through||p.layerId===12,
      hw:radius,hh:radius,ang:0,shape:p.polygonPoints?'POLYGON':'ELLIPSE',polygonPoints:p.polygonPoints,multi:false};
  }));
  return {pads,lines:(board.lines||[]).map(l=>({...l,layer:l.layerId,w:l.widthMil})),
    vias:(board.vias||[]).map(v=>({...v,diameter:v.diameterMil,holeDiameter:v.holeMil})),differentialNets:[]};
}

export function segmentStyleChecks(board,seg,rules={}) {
  const dx=Math.abs(seg.x2-seg.x1),dy=Math.abs(seg.y2-seg.y1);
  const valid=[seg.x1,seg.y1,seg.x2,seg.y2,seg.widthMil].every(Number.isFinite)&&Math.hypot(dx,dy)>.0002&&seg.widthMil>0;
  if(!valid)return [{rule:'TRACE_GEOMETRY',status:'FAIL',message:'导线必须有有限坐标、正线宽和有效长度'}];
  const data=routingData(board),net=String(seg.net||''),layer=Number(seg.layerId);
  const selected={...data,pads:data.pads.filter(p=>p.net===net),vias:data.vias.filter(v=>v.net===net),
    lines:data.lines.filter(l=>l.net===net&&l.layer===layer)};
  const quality=pcbRouteQuality({...selected,lines:[...selected.lines,{...seg,layer,w:seg.widthMil}]});
  // Existing defects elsewhere in this net must not block an unrelated safe new segment.
  const prior=pcbRouteQuality(selected);
  const key=c=>[c.net,c.layer,c.x.toFixed(4),c.y.toFixed(4),c.angle.toFixed(3)].join('|');
  const old=new Set(prior.acuteCorners.map(key)),acute=quality.acuteCorners.filter(c=>!old.has(key(c)));
  const oldRight=new Set(prior.rightAngleBends.map(key));
  const right=quality.rightAngleBends.filter(c=>!oldRight.has(key(c)));
  return [{rule:'TRACE_GEOMETRY',status:valid?'PASS':'FAIL',message:valid?undefined:'导线必须有有限坐标、正线宽和有效长度'},
    {rule:'TRACE_DIRECTION',status:valid&&(dx<=.05||dy<=.05||Math.abs(dx-dy)<=.05)?'PASS':'FAIL',
      message:'沿用 R2 的 0/45/90 度方向要求，坐标容差 0.05mil'},
    {rule:'TRACE_ACUTE_CORNER',status:acute.length?'FAIL':'PASS',conflicts:acute,
      message:acute.length?'本动作会形成裸露锐角；调整折点或使用经检查的局部替换':undefined},
    ...(rules.routingStyle?.forbidExposedRightAngles?[{rule:'TRACE_RIGHT_ANGLE',status:right.length?'FAIL':'PASS',
      conflicts:right,message:right.length?'Project requires 45-degree alternatives for exposed route elbows':undefined}]:[])];
}

export function inspectRoutingQuality(board,rules) {
  if(board.readIntegrity?.complete===false)return {ok:false,status:'NOT_VERIFIED',reason:'对象读取不完整'};
  return inspectData(routingData(board),board.outline,rules.edgeClearanceMil,board.footprintBoundaries,rules.routingStyle);
}

export function inspectNativeRoutingQuality(raw,{edgeClearanceMil,routingStyle,minWidths={}}) {
  return inspectData({...raw,pads:raw.pads.map(p=>({...p,x:p.rx??p.x,y:p.ry??p.y}))},nativeCopperOutline(raw),edgeClearanceMil,nativeFootprintBoundaries(raw),routingStyle,minWidths);
}

function inspectData(data,outline,edgeClearanceMil,footprintBoundaries,routingStyle,minWidths={}) {
  const valid=data.lines.every(l=>[l.x1,l.y1,l.x2,l.y2,l.w].every(Number.isFinite)&&l.w>0&&Math.hypot(l.x2-l.x1,l.y2-l.y1)>.0002)
    &&data.vias.every(v=>[v.x,v.y,v.diameter,v.holeDiameter].every(Number.isFinite)&&v.holeDiameter>0&&v.diameter>v.holeDiameter);
  if(!valid)return {ok:false,status:'FAIL',checks:[{rule:'COPPER_DIMENSIONS',status:'FAIL',reason:'铜箔坐标、尺寸或长度无效'}]};
  const boundary=simpleCopperOutline(outline),quality=pcbRouteQuality(data,{minWidths});
  const edges=[...data.lines.map(l=>({kind:'line',id:l.id,net:l.net,...copperBoundaryCheck(boundary.ok?boundary:outline,{...l,widthMil:l.w},edgeClearanceMil,footprintBoundaries)})),
    ...data.vias.map(v=>({kind:'via',id:v.id,net:v.net,...copperBoundaryCheck(boundary.ok?boundary:outline,{...v,diameterMil:v.diameter},edgeClearanceMil,footprintBoundaries)}))];
  const checks=[{rule:'COPPER_OUTLINE',status:boundary.ok?'PASS':'FAIL',reason:boundary.reason},
    {rule:'COPPER_EDGE',status:edges.some(c=>c.status==='FAIL')||footprintBoundaries?.ok===false?'FAIL':'PASS',violations:edges.filter(c=>c.status==='FAIL'),
      ...(footprintBoundaries?.ok===false?{reason:footprintBoundaries.reason}:{})},
    {rule:'TRACE_DIRECTION',status:quality.non45Lines.length?'FAIL':'PASS',violations:quality.non45Lines},
    {rule:'TRACE_ACUTE_CORNER',status:quality.acuteCorners.length?'FAIL':'PASS',violations:quality.acuteCorners},
    ...(routingStyle?.forbidExposedRightAngles?[{rule:'TRACE_RIGHT_ANGLE',status:quality.rightAngleBends.length?'FAIL':'PASS',violations:quality.rightAngleBends}]:[]),
    {rule:'COPPER_DIMENSIONS',status:quality.badWidths.length||quality.badVias.length?'FAIL':'PASS',
      badWidths:quality.badWidths,badVias:quality.badVias}];
  const ok=checks.every(c=>c.status==='PASS');
  return {ok,status:ok?'PASS':'FAIL',checks,
    routeStyle:{status:quality.rightAngleBends.length?'OPTIMIZATION_RECOMMENDED':'PREFERRED_BENDS',
      rightAngleBends:quality.rightAngleBends,protectedRightAngleJunctions:quality.protectedRightAngleJunctions,
      scope:'Geometry preference only. Pad/via anchors and branch junctions are reported separately and are not automatic chamfer targets.'},
    scope:'单一闭合直线简单主板框（含边缘凹口）、封装直线板框净空、完整线/孔板内与边距、R2方向及裸露锐角；不代表连通、阻抗或制造验收'};
}
