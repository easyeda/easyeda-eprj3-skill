/** Recover transaction-time input from the retained, hash-linked revision ledger. */
import {ProtocolError,sha256,stableStringify} from './protocol.mjs';
const need=(ok,message)=>{if(!ok)throw new ProtocolError('RECOVERY_REQUIRED',message);};
export function adoptedInputHistory({taskId,currentText,currentRevision,operations,readEvidence}){
 need(typeof currentText==='string'&&Number.isInteger(currentRevision)&&currentRevision>=0,'Current input binding is incomplete');
 const advances=operations.filter(o=>['commit','adopted-input-revision','layout-service-plan','saved-readback-refresh'].includes(o.kind));
 need(advances.length===currentRevision&&advances.every((o,i)=>(o.kind==='layout-service-plan'?o.committedRevision-1:o.observedRevision)===i&&o.committedRevision===i+1),
  'Task revision ledger has a gap, duplicate or reordered transaction');
 const revisions=operations.filter(o=>o.kind==='adopted-input-revision'||o.kind==='layout-service-plan');
 const versions=[{revision:currentRevision,text:currentText}];
 let text=currentText,hash=sha256(text),upper=currentRevision+1;
 for(const row of [...revisions].reverse()){
  if(row.kind==='layout-service-plan'){
   const e=readEvidence(row.evidence),beforeText=e?.beforeConstraints;
   need(e?.schema==='pcb-bound-layout-service-plan/v1'&&e.taskId===taskId&&row.nativeWriteDispatched===false&&e.nativeWriteDispatched===false
    &&Number.isInteger(row.committedRevision)&&row.committedRevision>0&&row.committedRevision<upper&&e.at===row.at
    &&typeof beforeText==='string'&&e.beforeHash===sha256(beforeText)&&e.afterHash===hash
    &&e.request?.schema==='pcb-layout-service-plan/v1'&&e.request.approved===true&&e.request.observedRevision===row.committedRevision-1
    &&e.request.expectedConstraintsSha256===e.beforeHash&&e.geometry?.ok===true&&e.project?.ok===true,
    'Service input revision evidence or transaction binding differs');
   const next=JSON.parse(beforeText),pcb=next.pcb||next;
   pcb.layoutServices=e.request.layoutServices;pcb.escapeCorridors=e.request.escapeCorridors;
   need(JSON.stringify(next,null,2)===text&&sha256(JSON.stringify(next,null,2))===e.afterHash,'Service input revision cannot be replayed exactly');
   versions.push({revision:row.committedRevision-1,text:beforeText});text=beforeText;hash=e.beforeHash;upper=row.committedRevision;
   continue;
  }
  need(Number.isInteger(row.observedRevision)&&row.observedRevision>=0&&row.committedRevision===row.observedRevision+1
   &&row.committedRevision<upper&&row.nativeWriteDispatched===false&&typeof row.evidence==='string',
   'Input revision sequence is missing, duplicated or out of order');
  const e=readEvidence(row.evidence);
  need(e?.schema==='pcb-adopted-input-revision-evidence/v1'&&e.taskId===taskId&&e.nativeWriteDispatched===false
   &&e.budgetUnchanged===true&&typeof e.beforeText==='string'&&typeof e.afterText==='string'
   &&e.beforeHash===row.beforeHash&&e.afterHash===row.afterHash&&sha256(e.beforeText)===row.beforeHash
   &&sha256(e.afterText)===row.afterHash&&row.afterHash===hash&&e.afterText===text
   &&e.request?.observedRevision===row.observedRevision&&e.request.expectedConstraintsSha256===row.beforeHash,
   'Input revision evidence or hash chain differs');
  JSON.parse(e.beforeText);JSON.parse(e.afterText);
  versions.push({revision:row.observedRevision,text:e.beforeText});
  text=e.beforeText;hash=row.beforeHash;upper=row.committedRevision;
 }
 return revision=>{
  need(Number.isInteger(revision)&&revision>=0&&revision<=currentRevision,'Historical transaction revision is invalid');
  let selected=currentText;
  for(const version of versions)if(revision<=version.revision)selected=version.text;
  return JSON.parse(selected);
 };
}
export function historicalAdoptedCircuit(circuit,constraints){
 const pcb=constraints.pcb||constraints,overlays={};
 for(const key of ['layoutOnly','authoringMode','layoutStrategySource','adoptedPlacementTransition'])
  if(Object.hasOwn(circuit.pcb,key))overlays[key]=circuit.pcb[key];
 need(!pcb.layoutServiceTransition&&!pcb.layoutRequirementsTransition&&!pcb.adoptedPlacementTransition,
  'Historical input contains internal transition fields');
 // Only runtime stage annotations come from the current circuit. Requirements come from the retained input.
 const result={...circuit,pcb:{...pcb,...overlays}};
 need(stableStringify(constraints)===stableStringify(JSON.parse(JSON.stringify(constraints))),'Historical input is not JSON');
 return result;
}
