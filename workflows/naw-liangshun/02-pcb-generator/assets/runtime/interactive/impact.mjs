/** Conservative affected-object report; never a deletion instruction. */
import {rectSegmentDistance,circleRectDistance} from './geometry.mjs';
import {ownedFootprintVia} from '../scripts/pcb-footprint-vias.mjs';
export function placementImpact(board,target){
  const pads=target.pads||[],nets=[...new Set(pads.map(p=>p.net).filter(Boolean))],compatible=(p,layer)=>p.through||p.layerId===layer;
  const box=p=>({x0:p.x-p.hw,x1:p.x+p.hw,y0:p.y-p.hh,y1:p.y+p.hh});
  const attachedLines=(board.lines||[]).filter(l=>pads.some(p=>p.net===l.net&&compatible(p,l.layerId)&&rectSegmentDistance(box(p),l)<=l.widthMil/2+.0002));
  const attachedVias=(board.vias||[]).filter(v=>!ownedFootprintVia(v,target)&&pads.some(p=>p.net===v.net&&circleRectDistance(v.x,v.y,v.diameterMil/2,box(p))<=.0002));
  return {ref:target.ref,nets,attachedLineIds:attachedLines.map(l=>l.id),attachedViaIds:attachedVias.map(v=>v.id),
    footprintViaIds:(board.vias||[]).filter(v=>ownedFootprintVia(v,target)).map(v=>v.id),
    relatedLineIds:(board.lines||[]).filter(l=>nets.includes(l.net)).map(l=>l.id),canMoveDirectly:!attachedLines.length&&!attachedVias.length,
    scope:'保守焊盘外接框接触分析，不授权删除；任意已布线器件的自动拆线移动重布尚未开放',
    nextStep:attachedLines.length||attachedVias.length?'先保留工程，按相关网络与归属规划返工；当前禁止直接移动':'按统一位置检查提交移动，移动后旧布局确认失效'};
}
