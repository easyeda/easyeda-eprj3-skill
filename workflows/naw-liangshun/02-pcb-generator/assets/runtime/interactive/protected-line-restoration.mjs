import {stableStringify,sha256} from './protocol.mjs';
import {coveredLine,linePartitionMatches} from './copper-proof.mjs';
const same=(a,b)=>stableStringify(a)===stableStringify(b);
const main=raw=>raw.docs.find(d=>d.docType==='PCB');
const shape=b=>({net:b.netName,layerId:b.layerId,x1:b.startX,y1:b.startY,x2:b.endX,y2:b.endY,widthMil:b.width});
const properties=b=>Object.fromEntries(Object.entries(b).filter(([k])=>!['startX','startY','endX','endY'].includes(k)));
const length=b=>Math.hypot(b.endX-b.startX,b.endY-b.startY);
const point=(b,end)=>end?[b.endX,b.endY]:[b.startX,b.startY];
const equalPoint=(a,b)=>a[0]===b[0]&&a[1]===b[1];
const apiLine=(id,body)=>({id,...shape(body)});
const lineApiMatches=(line,row)=>line&&Object.entries(apiLine(row.id,row.body)).every(([k,v])=>
 typeof v==='number'?Number.isFinite(line[k])&&Math.abs(v-line[k])<=.0000001:line[k]===v);

/** Reproduce protected source identities only after proving an exact native repartition. */
export function projectProtectedLinePartitions(before,raw,after,afterRaw){
 const prior=main(raw).recs.filter(r=>r.type==='LINE'),current=main(afterRaw).recs.filter(r=>r.type==='LINE');
 const unique=rows=>new Set(rows.map(r=>r.id)).size===rows.length;
 if(![prior,current,before.lines,after.lines].every(unique))throw Error('Protected partition identities are duplicated');
 const missing=prior.filter(r=>!current.some(c=>c.id===r.id)&&length(r.body)>=.6);
 if(!missing.length)return {board:after,raw:afterRaw,partitions:[]};
 const fresh=current.filter(r=>!prior.some(p=>p.id===r.id)),groups=[];
 for(const row of missing){
  let group=groups.find(g=>same(properties(g[0].body),properties(row.body))
   &&coveredLine(shape(row.body),[shape(g[0].body)])&&coveredLine(shape(g[0].body),[shape(row.body)]));
  if(!group)groups.push(group=[]);group.push(row);
 }
 const partitions=[],used=new Set();
 for(const expected of groups){
  const actual=fresh.filter(r=>same(properties(r.body),properties(expected[0].body))
   &&coveredLine(shape(r.body),expected.map(r=>shape(r.body))));
  if(!actual.length)continue;
  // Exact body aliases belong to the separately journaled short-edge restoration.
  if(actual.length===expected.length&&expected.every(e=>actual.filter(a=>same(a.body,e.body)).length===1))continue;
  if(!linePartitionMatches(expected.map(r=>shape(r.body)),actual.map(r=>shape(r.body)))
   ||actual.some(r=>used.has(r.id)||!lineApiMatches(after.lines.find(l=>l.id===r.id),r))
   ||expected.some(r=>!lineApiMatches(before.lines.find(l=>l.id===r.id),r)))
   throw Error('Protected native partition coverage, multiplicity or API differs');
  actual.forEach(r=>used.add(r.id));partitions.push({before:expected,after:actual});
 }
 if(!partitions.length)return {board:after,raw:afterRaw,partitions};
 const board=structuredClone(after),projected=structuredClone(afterRaw),doc=main(projected);
 const restored=partitions.flatMap(p=>p.before),ids=new Set(partitions.flatMap(p=>p.after.map(r=>r.id)));
 doc.recs=doc.recs.filter(r=>r.type!=='LINE'||!ids.has(r.id)).concat(structuredClone(restored));
 projected.lines=projected.lines.filter(l=>!ids.has(l.id)).concat(restored.map(r=>structuredClone(raw.lines.find(l=>l.id===r.id))));
 board.lines=board.lines.filter(l=>!ids.has(l.id)).concat(restored.map(r=>structuredClone(before.lines.find(l=>l.id===r.id))));
 return {board,raw:projected,partitions};
}
export function protectedRestorationReceipt(recovery,receipt,operations,parentOperationId){
 const e=recovery?.execution,r=recovery?.restoration;
 return !!e&&!!r&&e.operationId==='restore-'+parentOperationId&&e.requestHash===sha256(stableStringify(r))
  &&receipt?.ok===true&&receipt.finished===true&&receipt.writeStarted===true&&receipt.phase==='saved'
  &&['taskId','operationId','requestHash','finishedPath'].every(k=>receipt[k]===e[k])
  &&same([...(receipt.modified??[])].sort(),r.changes.map(c=>c.id).sort())
  &&operations.some(o=>o.kind==='geometry-dispatch'&&o.action==='protected-line-restoration'
   &&o.operationId===e.operationId&&o.parentOperationId===parentOperationId);
}
export function protectedRestorationDispatchState(recovery,operations,currentBoardHash){
 if(!recovery)return 'new';
 if(operations.some(o=>o.kind==='geometry-dispatch'&&o.operationId===recovery.execution?.operationId))return 'dispatched';
 return recovery.beforePhysicalHash===currentBoardHash&&recovery.execution?.requestHash===sha256(stableStringify(recovery.restoration))?'prepared-not-dispatched':'invalid';
}
const coordinate=x=>{const n=Math.round(x*10000);if(!Number.isSafeInteger(n)||Math.abs(x*10000-n)>1e-6)throw Error('Source is not on native 0.0001mil precision');return BigInt(n);};

/** Only coalesce an omitted subminimum edge and its unchanged collinear host. */
export function protectedLineRestoration(beforeRaw,afterRaw){
 // The source save can also split unrelated long lines at existing junctions.
 const asBoard=raw=>({lines:main(raw).recs.filter(r=>r.type==='LINE').map(r=>apiLine(r.id,r.body))});
 afterRaw=projectProtectedLinePartitions(asBoard(beforeRaw),beforeRaw,asBoard(afterRaw),afterRaw).raw;
 const prior=main(beforeRaw).recs.filter(r=>r.type==='LINE'),actual=main(afterRaw).recs.filter(r=>r.type==='LINE');
 const map=new Map(actual.map(r=>[r.id,r])),missing=prior.filter(r=>!map.has(r.id));
 if(!missing.length||missing.length>8)throw Error('Expected 1..8 missing protected short lines');
 const hosts=new Set(),changes=[];
 for(const lost of missing){
  const b=lost.body;if(b.locked!==false||!(length(b)>0&&length(b)<.6))throw Error('Missing line is not an unlocked subminimum source edge');
  const choices=[];
  for(const host of prior){
   const got=map.get(host.id);if(!got||hosts.has(host.id)||host.body.locked!==false||length(host.body)<.6
    ||!same(host.body,got.body)||!same(properties(b),properties(host.body)))continue;
   for(const end of [false,true])for(const lostEnd of [false,true]){
    const join=point(host.body,end),far=point(host.body,!end),outer=point(b,!lostEnd);
    if(!equalPoint(join,point(b,lostEnd)))continue;
    const dx=coordinate(far[0])-coordinate(join[0]),dy=coordinate(far[1])-coordinate(join[1]);
    const ex=coordinate(outer[0])-coordinate(join[0]),ey=coordinate(outer[1])-coordinate(join[1]);
    if(dx*ey-dy*ex!==0n||dx*ex+dy*ey>=0n)continue;
    const next={...host.body,...(end?{endX:outer[0],endY:outer[1]}:{startX:outer[0],startY:outer[1]})};
    choices.push({id:host.id,before:host.body,after:next,omitted:lost});
   }
  }
  if(choices.length!==1)throw Error('Missing edge lacks a unique exact collinear host');
  hosts.add(choices[0].id);changes.push(choices[0]);
 }
 return {schema:'pcb-protected-line-restoration/v1',changes};
}

/** Reconstruct the original partition only after proving the exact coalesced bodies. */
export function projectProtectedLineRestoration(before,raw,after,afterRaw,restoration){
 if(restoration?.schema!=='pcb-protected-line-restoration/v1')throw Error('Invalid restoration proof');
 const projectedRaw=structuredClone(afterRaw),projected=structuredClone(after),doc=main(projectedRaw);
 const synthesized=structuredClone(afterRaw),sdoc=main(synthesized);
 for(const change of restoration.changes){
  const row=sdoc.recs.find(r=>r.type==='LINE'&&r.id===change.id);
  const line=after.lines.find(l=>l.id===change.id);
  const wanted=apiLine(change.id,change.after);
  if(!row||!same(row.body,change.after)||!line||Object.keys(wanted).some(k=>typeof wanted[k]==='number'?Math.abs(wanted[k]-line[k])>1e-9:wanted[k]!==line[k])
   ||sdoc.recs.some(r=>r.type==='LINE'&&r.id===change.omitted.id))throw Error('Restored source/API line differs');
  row.body=structuredClone(change.before);
 }
 const expected=protectedLineRestoration(raw,synthesized);
 if(!same(expected,restoration))throw Error('Restoration cannot be independently reproduced');
 for(const change of restoration.changes){
  doc.recs.find(r=>r.type==='LINE'&&r.id===change.id).body=structuredClone(change.before);
  doc.recs.push(structuredClone(change.omitted));
  const previous=before.lines.find(l=>l.id===change.id),omitted=before.lines.find(l=>l.id===change.omitted.id);
  if(!previous||!omitted)throw Error('Missing original API line inventory');
  projected.lines[projected.lines.findIndex(l=>l.id===change.id)]=structuredClone(previous);
  projected.lines.push(structuredClone(omitted));
 }
 // Native geometry consumers use both flattened and document collections.
 projectedRaw.lines=raw.lines.map(l=>restoration.changes.some(c=>c.id===l.id||c.omitted.id===l.id)
  ?structuredClone(l):afterRaw.lines.find(a=>a.id===l.id))
  .concat(afterRaw.lines.filter(l=>!raw.lines.some(b=>b.id===l.id)));
 return {board:projected,raw:projectedRaw};
}

export function recognizeProtectedLineRestoration(before,raw,after,afterRaw){
 const rows=main(raw).recs.filter(r=>r.type==='LINE'),current=main(afterRaw).recs.filter(r=>r.type==='LINE');
 const missing=rows.filter(r=>!current.some(a=>a.id===r.id));
 if(!missing.length)return null;
 const synthesized=structuredClone(afterRaw),doc=main(synthesized),aliases=[];
 // Native modify may split at a branch and assign fresh IDs to both exact parts.
 for(const prior of missing){
  const matches=current.filter(r=>same(r.body,prior.body));
  if(matches.length!==1)continue;
  aliases.push({before:prior,after:matches[0]});
 }
 if(aliases.length===missing.length){
  const short=missing.filter(r=>length(r.body)<.6),host=missing.filter(r=>length(r.body)>=.6);
  if(!short.length||short.length!==host.length||short.length>8)throw Error('Changed inventory is not a bounded short-line restoration');
  const virtual=structuredClone(raw);main(virtual).recs=main(virtual).recs.filter(r=>!short.some(s=>s.id===r.id));
  const restoration=protectedLineRestoration(raw,virtual);
  if(restoration.changes.some(c=>!host.some(h=>h.id===c.id)))throw Error('Restored host inventory differs');
  const projected=structuredClone(after),projectedRaw=structuredClone(afterRaw),pd=main(projectedRaw);
  for(const pair of aliases){
   const actual=after.lines.find(l=>l.id===pair.after.id),expected=apiLine(pair.after.id,pair.before.body);
   if(!actual||Object.keys(expected).some(k=>typeof expected[k]==='number'?Math.abs(expected[k]-actual[k])>1e-9:expected[k]!==actual[k]))throw Error('Restored partition API differs');
   pd.recs[pd.recs.findIndex(r=>r.type==='LINE'&&r.id===pair.after.id)]=structuredClone(pair.before);
   projected.lines[projected.lines.findIndex(l=>l.id===pair.after.id)]=structuredClone(before.lines.find(l=>l.id===pair.before.id));
  }
  projectedRaw.lines=raw.lines.map(l=>missing.some(m=>m.id===l.id)?structuredClone(l):afterRaw.lines.find(a=>a.id===l.id))
   .concat(afterRaw.lines.filter(l=>!raw.lines.some(b=>b.id===l.id)&&!aliases.some(p=>p.after.id===l.id)));
  return {restoration:{...restoration,aliases:aliases.map(p=>({beforeId:p.before.id,afterId:p.after.id,body:p.after.body}))},board:projected,raw:projectedRaw};
 }
 for(const row of doc.recs.filter(r=>r.type==='LINE')){
  const old=rows.find(r=>r.id===row.id);
  if(old&&!same(old.body,row.body))row.body=structuredClone(old.body);
 }
 const restoration=protectedLineRestoration(raw,synthesized);
 return {restoration,...projectProtectedLineRestoration(before,raw,after,afterRaw,restoration)};
}
