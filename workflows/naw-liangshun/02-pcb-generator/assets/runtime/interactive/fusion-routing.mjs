import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkVia, targetWidth, isGroundNet } from './guard.mjs';
import { validateCustomPath } from './candidates.mjs';
import { netConnectivity } from './geometry.mjs';
import { parseSimpleOutline } from '../scripts/pcb-simple-outline.mjs';

const need = (ok, message) => { if (!ok) throw Error(message); };
export function planFusionRouting(board, request, rules, {python = process.env.PCB_PYTHON || 'python', run = spawnSync} = {}) {
  need(request?.schema === 'pcb-fusion-routing/v1', 'Expected pcb-fusion-routing/v1');
  need(!board.pours?.length&&!board.solidFills?.length&&!board.unsupportedCopper?.length, 'Existing pours, fills or unsupported copper use the controlled existing workflow');
  need(Object.keys(request).every(k => ['schema','nets','layers','gridMil','timeoutMs','viaPenaltyMil'].includes(k)), 'Unknown routing request field');
  need(Array.isArray(request.nets) && request.nets.length >= 1 && request.nets.length <= 8 && new Set(request.nets).size === request.nets.length, 'Need 1..8 unique explicit nets');
  need(Array.isArray(request.layers) && request.layers.length && request.layers.every(l => [1,2,15,16].includes(l)) && new Set(request.layers).size===request.layers.length, 'Explicit unique copper layers required');
  const layers = board.copperLayerIds || (board.copperLayers === 4 ? [1,2,15,16] : board.copperLayers === 2 ? [1,2] : []);
  need(request.layers.every(l => layers.includes(l)), 'Requested layers are not in board stackup');
  need(Number.isFinite(request.gridMil) && request.gridMil >= 1 && request.gridMil <= 50, 'gridMil must be 1..50');
  need(Number.isInteger(request.timeoutMs) && request.timeoutMs >= 100 && request.timeoutMs <= 30000, 'timeoutMs must be 100..30000');
  const outline = parseSimpleOutline(board.outline);
  need(outline.ok && outline.rectangular, 'Grid router requires a verified rectangular outline; use existing path search for concave boards');
  const rect=outline.bbox;
  const cells = (Math.ceil((rect.x1-rect.x0)/request.gridMil)+3) * (Math.ceil((rect.y1-rect.y0)/request.gridMil)+3) * request.layers.length;
  need(cells <= 250000, 'Router grid budget exceeded');
  const pads = board.components.flatMap(c => c.pads.map(p => {
    const w = p.w ?? p.hw*2, h = p.h ?? p.hh*2;
    need([p.x,p.y,w,h].every(Number.isFinite) && w > 0 && h > 0, 'Complete actual pad geometry required');
    const type=p.nativePadShape?.[0]||p.padType||p.shape;
    need(['RECT','ELLIPSE','OBLONG','OVAL'].includes(type), 'Grid router needs an explicitly supported pad shape');
    need(p.through || [1,2,12,15,16].includes(p.layerId), 'Unknown pad layer');
    return {refdes:c.ref,num:String(p.padNumber),net:p.net || '',x:p.x,y:p.y,layerId:p.layerId,
      through:p.through === true,shape:[type,w,h,(p.rotationDeg || 0)-(c.rotationDeg || 0)]};
  }));
  const classes = {};
  for (const net of request.nets) {
    need(!isGroundNet(net,rules), 'Ground routing uses the existing ground workflow');
    need(pads.filter(p => p.net === net).length === 2, 'Grid candidate currently requires two-terminal net: ' + net);
    need(pads.filter(p=>p.net===net).every(p=>p.through||p.layerId===12||request.layers.includes(p.layerId)), 'Endpoint pad is not reachable on the selected layers');
    need(!board.lines?.some(l => l.net === net) && !board.vias?.some(v => v.net === net), 'Existing selected copper must use the controlled rework planner: ' + net);
    classes[net] = {w:targetWidth(net,rules).widthMil,clr:rules.clearanceMil};
  }
  const config = {layers:request.layers,layer_cost:Object.fromEntries(request.layers.map(l => [l,1])),
    via_penalty:request.viaPenaltyMil ?? 100,via_hole:rules.viaHoleMil,via_dia:rules.viaDiameterMil,
    hard_obstacles:true,bga_min_pads:999999,budget_safety:.1,via_clr:rules.clearanceMil,
    outline_clr:rules.edgeClearanceMil,present_penalty:100000,share_penalty:100000,classes};
  need([config.via_hole,config.via_dia].every(v => Number.isFinite(v) && v > 0), 'Actual via sizes required');
  need(config.via_dia>config.via_hole && Number.isFinite(config.via_penalty) && config.via_penalty>=0, 'Invalid via dimensions or penalty');
  const model = {outline:{rect},pads,components:board.components.map(c => ({refdes:c.ref,angle:c.rotationDeg || 0})),
    tracks:(board.lines || []).map(l => ({...l,w:l.widthMil})),vias:(board.vias || []).map(v=>({...v,dia:v.diameterMil,hole:v.holeMil}))};
  const result = run(python,['-B',path.join(import.meta.dirname,'../liangshun/routing/worker.py')],{
    input:JSON.stringify({model,config,nets:request.nets,gridMil:request.gridMil}),encoding:'utf8',
    timeout:request.timeoutMs,maxBuffer:8*1024*1024,windowsHide:true});
  if (result.error || result.status !== 0) return {ok:false,candidates:[],reason:result.error?.code || result.stderr || 'ROUTER_FAILED',scope:'OFFLINE_CANDIDATES_ONLY'};
  const output = JSON.parse(result.stdout), candidates = [], rejected = []; let virtual = structuredClone(board);
  need(Array.isArray(output.results) && output.results.length===request.nets.length
    && new Set(output.results.map(r=>r.net)).size===request.nets.length
    && output.results.every(r=>request.nets.includes(r.net)), 'Router output network inventory mismatch');
  for (const row of output.results) {
    if (!row.result || row.result.partial || row.conflicted) { rejected.push({net:row.net,reason:row.reason || 'PARTIAL_OR_CONFLICTED'}); continue; }
    need(Array.isArray(row.result.tracks)&&Array.isArray(row.result.vias),'Router output must include tracks and vias');
    const segments = row.result.tracks.map(l => ({net:l.net,layerId:l.layerId,x1:l.x1,y1:l.y1,x2:l.x2,y2:l.y2,widthMil:l.w}));
    const vias = row.result.vias.map(v => ({net:v.net,x:v.x,y:v.y,diameterMil:v.dia,holeMil:v.hole}));
    need(segments.length<=500 && vias.length<=8 && segments.every(s=>s.net===row.net && request.layers.includes(s.layerId)
      && s.widthMil===classes[row.net].w && [s.x1,s.y1,s.x2,s.y2].every(Number.isFinite))
      && vias.every(v=>v.net===row.net&&[v.x,v.y].every(Number.isFinite)&&v.diameterMil===config.via_dia&&v.holeMil===config.via_hole),
      'Router output changed net, layer, width or geometry budget');
    const joins=segments.slice(1).map((s,i)=>({a:segments[i],b:s}));
    const samePoint=(x,y,u,v)=>Math.hypot(x-u,y-v)<.0002;
    const viaAt=(x,y)=>vias.filter(v=>samePoint(v.x,v.y,x,y)).length;
    need(joins.every(({a,b})=>samePoint(a.x2,a.y2,b.x1,b.y1)&&(a.layerId===b.layerId||viaAt(a.x2,a.y2)===1))
      && vias.every(v=>joins.some(({a,b})=>a.layerId!==b.layerId&&samePoint(a.x2,a.y2,v.x,v.y)))
      && new Set(vias.map(v=>v.x+','+v.y)).size===vias.length,'Router output is not an ordered continuous path with explicit layer transitions');
    const withVias = {...virtual,vias:[...(virtual.vias || []),...vias]};
    const checked=validateCustomPath(virtual,{net:row.net,segments,vias,widthMil:classes[row.net].w},rules);
    const final = {...withVias,lines:[...(virtual.lines || []),...segments]};
    const viaChecks = vias.map(v => checkVia({...final,vias:final.vias.filter(other=>other!==v)},v,rules));
    const connectivity = netConnectivity(final,row.net);
    if (!checked.ok || !viaChecks.every(c => c.ok) || !connectivity.connected) {
      rejected.push({net:row.net,reason:'UNIFIED_GUARD_REJECTED',failed:checked.failed,viaChecks,connectivity}); continue;
    }
    candidates.push({net:row.net,segments,vias,widthMil:classes[row.net].w,hard:{ok:true},checks:checked.perSegment,pending:checked.pending,executionStatus:'NOT_EXECUTED'});
    virtual = final;
  }
  return {ok:candidates.length === request.nets.length,candidates,rejected,scope:'OFFLINE_CANDIDATES_ONLY',executionStatus:'NOT_EXECUTED'};
}
