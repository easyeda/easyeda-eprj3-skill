/** Explicit functional rows measured from actual envelopes, never reference-board coordinates. */
import {apiPlacementNode,geometryBox} from '../workflow/lib/placement-geometry.mjs';

export function auditLayoutArrangement(board,spec){
  if(spec?.schema!=='pcb-layout-arrangement/v1'||!Array.isArray(spec.rows)||!Array.isArray(spec.services))throw Error('Explicit service inventory and row specification required');
  const nodes=board.components.map(apiPlacementNode),by=new Map(nodes.map(n=>[n.ref,n])),checks=[];
  if(by.size!==nodes.length)throw Error('Duplicate component identity');
  const bounds=spec.boardBounds;
  if(!bounds||![bounds.x0,bounds.x1,bounds.y0,bounds.y1].every(Number.isFinite)||bounds.x1<=bounds.x0||bounds.y1<=bounds.y0)throw Error('Measured board bounds required');
  const box=ref=>{if(!by.has(ref))throw Error('Unknown service or row ref: '+ref);return geometryBox(by.get(ref).geometry,by.get(ref));};
  for(const service of spec.services){
    if(!service.ref||typeof service.purpose!=='string'||!service.purpose.trim()||!['z','in-plane','unknown'].includes(service.access))throw Error('Service purpose and actual access classification required');
    const b=box(service.ref);
    if(service.edge){
      if(!Number.isFinite(service.maxInsetMil)||service.maxInsetMil<0)throw Error('Explicit maximum edge inset required');
      const inset={'min-x':b.x0-bounds.x0,'max-x':bounds.x1-b.x1,'min-y':b.y0-bounds.y0,'max-y':bounds.y1-b.y1}[service.edge];
      if(!Number.isFinite(inset))throw Error('Invalid service edge');
      checks.push({rule:'SERVICE_EDGE:'+service.ref,status:inset>=-.001&&inset<=service.maxInsetMil+.001?'PASS':'FAIL',insetMil:inset});
    }
    for(const ref of service.supportRefs||[])box(ref);
    if(service.access==='unknown')checks.push({rule:'SERVICE_ACCESS:'+service.ref,status:'NOT_VERIFIED'});
  }
  for(const row of spec.rows){
    if(!Array.isArray(row.refs)||row.refs.length<2||new Set(row.refs).size!==row.refs.length||!['x','y'].includes(row.axis)
      ||!Number.isFinite(row.toleranceMil)||row.toleranceMil<0)throw Error('Unique row refs, axis and explicit tolerance required');
    if(row.baseline!==undefined&&!['min','max','center'].includes(row.baseline))throw Error('Invalid row baseline');
    const boxes=row.refs.map(box),axis=row.axis,cross=axis==='x'?'y':'x',values=row.refs.map((ref,i)=>row.baseline==='min'?boxes[i][cross+'0']:row.baseline==='max'?boxes[i][cross+'1']:by.get(ref)[cross]);
    const baselineErrorMil=Math.max(...values)-Math.min(...values);
    checks.push({rule:'ROW_BASELINE:'+row.id,status:baselineErrorMil<=row.toleranceMil?'PASS':'FAIL',baselineErrorMil});
    const gaps=boxes.slice(1).map((b,i)=>b[axis+'0']-boxes[i][axis+'1']);
    checks.push({rule:'ROW_ORDER:'+row.id,status:gaps.every(g=>g>=-.001)?'PASS':'FAIL',gapsMil:gaps});
    if(row.centered===true){const actual=(Math.min(...boxes.map(b=>b[axis+'0']))+Math.max(...boxes.map(b=>b[axis+'1'])))/2,expected=(bounds[axis+'0']+bounds[axis+'1'])/2;
      checks.push({rule:'ROW_CENTER:'+row.id,status:Math.abs(actual-expected)<=row.toleranceMil?'PASS':'FAIL',actual,expected,errorMil:actual-expected});}
    if(row.equalPitch===true){const pitch=row.refs.slice(1).map((ref,i)=>by.get(ref)[axis]-by.get(row.refs[i])[axis]),spread=Math.max(...pitch)-Math.min(...pitch);
      checks.push({rule:'ROW_PITCH:'+row.id,status:spread<=row.toleranceMil?'PASS':'FAIL',pitchMil:pitch,spreadMil:spread});}
  }
  return {ok:checks.every(c=>c.status==='PASS'),checks,scope:'Declared service edge and functional row geometry only. Does not infer service completeness or prove plug, finger, tool, electrical or routing access.'};
}
