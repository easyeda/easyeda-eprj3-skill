/** Native format adapter for exact already-assessed LINE coordinates. Used only
 * while the writer is closed; official rebuild/save/cold validation is mandatory.
 * It preserves all component/footprint/via records and never claims a PCB pass. */
import fs from 'node:fs';import path from 'node:path';import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {nativeRecords} from './pcb-native-geometry.mjs';
const sha=text=>createHash('sha256').update(text).digest('hex');
export function prepareExactCopperPatch(text,{lines,nets,copperLayers,groundNets=[],assess}={}){
  if(!Array.isArray(lines)||!lines.length||!Array.isArray(nets)||!nets.length||!Array.isArray(groundNets)||!Array.isArray(copperLayers)||![[1,2],[1,2,15,16]].some(a=>JSON.stringify(a)===JSON.stringify([...copperLayers].sort((a,b)=>a-b))))throw Error('Explicit supported copper scope required');
  const allowed=new Set(nets),ground=new Set(groundNets);
  if(allowed.size!==nets.length||nets.some(n=>typeof n!=='string'||!n||ground.has(n)))throw Error('Invalid active signal net scope');
  if(typeof assess!=='function'||assess(lines)?.ok!==true)throw Error('Complete independent geometry acceptance required');
  for(const l of lines)if(!allowed.has(l.net)||ground.has(l.net)||!copperLayers.includes(l.layer)||![l.x1,l.y1,l.x2,l.y2,l.w].every(Number.isFinite)||l.w<=0||Math.hypot(l.x2-l.x1,l.y2-l.y1)<=.001)throw Error('Invalid native LINE request');
  const parsed=nativeRecords(text),docs=parsed.docs.filter(d=>d.docType==='PCB');
  if(!parsed.ok||docs.length!==1||docs[0].recs.some(r=>r.type==='DELETE_DOC'&&r.body?.isDelete))throw Error('Unique active PCB required');
  if(docs[0].recs.some(r=>['FILL','TEARDROP'].includes(r.type)&&copperLayers.includes(r.body.layerId)))throw Error('Derived copper must be regenerated, not carried over');
  const previous=docs[0].recs.filter(r=>r.type==='LINE'&&copperLayers.includes(r.body.layerId));
  if(previous.some(r=>!allowed.has(r.body.netName)))throw Error('Foreign or ground copper cannot be silently removed');
  const rows=text.split(/\r?\n/);let start=-1,end=rows.length,ticket=0;
  for(let i=0;i<rows.length;i++){
    if(!rows[i].trim())continue;const split=rows[i].indexOf('||'),head=JSON.parse(rows[i].slice(0,split));ticket=Math.max(ticket,Number(head.ticket)||0);
    if(head.type==='DOCHEAD'){const body=JSON.parse(rows[i].slice(split+2).replace(/\|$/,''));if(body.docType==='PCB')start=i;else if(start>=0&&end===rows.length)end=i;}
  }
  if(start<0)throw Error('Missing PCB boundary');
  const used=new Set(parsed.docs.flatMap(d=>d.recs.map(r=>r.id))),record=(id,body)=>JSON.stringify({type:'LINE',ticket:++ticket,id})+'||'+(body===null?'':JSON.stringify(body))+'|';
  const appended=previous.map(r=>record(r.id,null)),created=[];
  for(const l of lines){let id;do{id=randomBytes(8).toString('hex');}while(used.has(id));used.add(id);created.push(id);appended.push(record(id,{partitionId:'',groupId:0,netName:l.net,layerId:l.layer,startX:l.x1,startY:l.y1,endX:l.x2,endY:l.y2,width:l.w,locked:!!l.locked,zIndex:-1}));}
  // Native loaders require the blank document separator; omitting it can drop
  // the last LINE even though a lenient record parser accepts the text.
  const changed=[...rows.slice(0,end),...appended,'',...rows.slice(end)].join(text.includes('\r\n')?'\r\n':'\n'),after=nativeRecords(changed);
  if(!after.ok||after.docs.filter(d=>d.docType==='PCB')[0].recs.filter(r=>r.type==='LINE'&&copperLayers.includes(r.body.layerId)).length!==lines.length)throw Error('Native LINE readback mismatch');
  return {text:changed,proof:{schema:'pcb-native-exact-copper/v1',status:'REQUIRES_NATIVE_REBUILD_SAVE_AND_COLD_DRC',docUuid:docs[0].meta.uuid,beforeSha256:sha(text),afterSha256:sha(changed),replaced:previous.length,created:created.length,createdIds:created}};
}
export function patchClosedExactCopper({file,expectedSha256,closeProof,...options}){
  if(closeProof?.ok!==true||closeProof.value?.status!=='closed'||typeof closeProof.value.sessionId!=='string')throw Error('Successful writer-close receipt required');
  if(!path.isAbsolute(file)||path.extname(file)!=='.epcb2'||!fs.lstatSync(file).isFile()||fs.lstatSync(file).isSymbolicLink())throw Error('Regular absolute native PCB file required');
  const original=fs.readFileSync(file);if(!/^[a-f0-9]{64}$/.test(expectedSha256??'')||sha(original)!==expectedSha256)throw Error('Native source hash changed');
  const result=prepareExactCopperPatch(original.toString('utf8'),options),temp=file+'.copper-'+randomUUID()+'.tmp';
  try{fs.writeFileSync(temp,result.text,{flag:'wx'});if(sha(fs.readFileSync(file))!==expectedSha256)throw Error('Native file changed before replacement');fs.renameSync(temp,file);}finally{if(fs.existsSync(temp))fs.rmSync(temp);}
  return {...result.proof,closedSessionId:closeProof.value.sessionId};
}
