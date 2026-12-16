import { relationCandidates } from './relation-candidates.mjs';
import { auditGeometryConvention } from './geometry-convention.mjs';
import { diagnoseServiceAxis } from './service-axis.mjs';
import { corridorCapacity } from './corridor-capacity.mjs';
import { auditPairConstraints } from './pair-constraints.mjs';
import { planFusionLayout } from './fusion-layout.mjs';
import { planFusionRouting } from './fusion-routing.mjs';
import { geometryHash } from './task.mjs';
const need=(ok,message)=>{if(!ok)throw Error(message);};

export const FUSION_KINDS = ['relation','layout_program','routing_grid','geometry_audit','service_axis','corridor_capacity','pair_audit'];
export function validateFusionRequest(request) {
  if (!request || request.schema !== 'pcb-interactive-suggest/v1' || !FUSION_KINDS.includes(request.kind) || !request.input || typeof request.input !== 'object'
      || Array.isArray(request.input) || !Object.keys(request).every(k => ['schema','kind','input'].includes(k))) throw Error('Invalid fusion suggestion request');
  return request;
}
export function fusionSuggestion(board,request,rules,options = {}) {
  validateFusionRequest(request);
  const input = request.input;
  let result;
  if (request.kind === 'relation') result = relationCandidates(board,input,rules,options);
  else if (request.kind === 'layout_program') result = planFusionLayout(board,input,rules,options);
  else if (request.kind === 'routing_grid') result = planFusionRouting(board,input,rules,options);
  else if (request.kind === 'geometry_audit') {
    const c=input.sampleRef?board.components.find(c=>c.ref===input.sampleRef):null;
    if(input.sampleRef)need(c,'Unknown readback sample ref: '+input.sampleRef);
    const samples=c?[{...input,footprint:{...input.footprint,pads:input.footprint.pads.map(p=>({...p}))},pose:{x:c.x,y:c.y,rotation:c.rotationDeg,layer:c.layerId},readback:c.pads.map(p=>({num:String(p.padNumber),x:p.x,y:p.y}))}]:input.samples;
    result=auditGeometryConvention(samples,input.convention,{toleranceMil:input.toleranceMil});
  }
  else if (request.kind === 'service_axis') result = diagnoseServiceAxis(board,input);
  else if (request.kind === 'corridor_capacity') result = corridorCapacity(input);
  else result = auditPairConstraints({...input,nets: [...new Set(board.components.flatMap(c => c.pads.map(p => p.net)).filter(Boolean))].map(name => ({name,padCount:board.components.flatMap(c => c.pads).filter(p => p.net === name).length})),
    tracks:(board.lines || []).map(l => ({net:l.net,layer:l.layerId,widthMil:l.widthMil,points:[[l.x1,l.y1],[l.x2,l.y2]]}))});
  return {...result,kind:request.kind,geometryHash:geometryHash(board),executionStatus:'NOT_EXECUTED'};
}
