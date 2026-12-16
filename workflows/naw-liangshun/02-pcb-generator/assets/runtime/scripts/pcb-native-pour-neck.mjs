/** Closed-file adapter for a native SOLID pour option absent from the CLI API.
 * Never a connectivity proof: the editor must rebuild, save and cold-check DRC.
 */
import fs from 'node:fs';import path from 'node:path';import {createHash,randomUUID} from 'node:crypto';
import {nativeRecords} from './pcb-native-geometry.mjs';
import {pcbRules} from './pcb-rules.mjs';
const sha=text=>createHash('sha256').update(text).digest('hex');
export function preparePourNeckPatch(text,{nets,minimumMil,expectedLayers}={}){
  if(!Array.isArray(nets)||!nets.length||new Set(nets).size!==nets.length||nets.some(n=>typeof n!=='string'||!n))throw Error('Explicit unique pour nets required');
  if(!Number.isFinite(minimumMil)||minimumMil<pcbRules.trackMin||minimumMil>pcbRules.trackMax)throw Error('Pour neck outside physical width limits');
  if(!Array.isArray(expectedLayers)||!expectedLayers.length||new Set(expectedLayers).size!==expectedLayers.length||expectedLayers.some(l=>![1,2,15,16].includes(l)))throw Error('Explicit actual pour layers required');
  const parsed=nativeRecords(text),docs=parsed.docs.filter(d=>d.docType==='PCB');
  if(!parsed.ok||docs.length!==1||docs[0].recs.some(r=>r.type==='DELETE_DOC'&&r.body?.isDelete))throw Error('Invalid or deleted PCB document');
  const records=docs[0].recs.filter(r=>r.type==='POUR'&&nets.includes(r.body.netName)),rows=text.split(/\r?\n/),edits=[];
  for(const net of nets)for(const layer of expectedLayers)if(records.filter(r=>r.body.netName===net&&r.body.layerId===layer).length!==1)throw Error('Expected exactly one active pour per net/layer');
  for(const r of records){
    if(!expectedLayers.includes(r.body.layerId)||r.body.pourType?.pourType!=='SOLID'||!Number.isFinite(r.body.pourType.fineness))throw Error('Unsupported native pour');
    const body={...r.body,pourType:{...r.body.pourType,fineness:minimumMil}},row=rows[r.line-1];
    rows[r.line-1]=row.slice(0,row.indexOf('||')+2)+JSON.stringify(body)+'|';
    edits.push({id:r.id,net:r.body.netName,layer:r.body.layerId,from:r.body.pourType.fineness,to:minimumMil});
  }
  const changed=rows.join(text.includes('\r\n')?'\r\n':'\n');if(!nativeRecords(changed).ok)throw Error('Patched native file not parseable');
  return {text:changed,proof:{schema:'pcb-native-pour-neck/v1',status:'PATCHED_REQUIRES_NATIVE_REBUILD_AND_COLD_DRC',docUuid:docs[0].meta.uuid,beforeSha256:sha(text),afterSha256:sha(changed),edits}};
}
export function patchClosedPourNecks({file,expectedSha256,closeProof,...options}){
  if(closeProof?.ok!==true||closeProof.value?.status!=='closed'||typeof closeProof.value.sessionId!=='string')throw Error('Successful writer-close receipt required');
  if(!path.isAbsolute(file)||path.extname(file)!=='.epcb2'||!fs.lstatSync(file).isFile()||fs.lstatSync(file).isSymbolicLink())throw Error('Explicit regular native PCB file required');
  const original=fs.readFileSync(file);if(!/^[a-f0-9]{64}$/.test(expectedSha256??'')||sha(original)!==expectedSha256)throw Error('Native file hash changed');
  const result=preparePourNeckPatch(original.toString('utf8'),options),temp=file+'.neck-'+randomUUID()+'.tmp';
  // The caller supplies the actual wrapper receipt for this writer and file.
  // This function validates its shape; it does not inspect other live sessions.
  try{fs.writeFileSync(temp,result.text,{flag:'wx'});if(sha(fs.readFileSync(file))!==expectedSha256)throw Error('Native file changed before replacement');fs.renameSync(temp,file);}
  finally{if(fs.existsSync(temp))fs.rmSync(temp);}
  if(sha(fs.readFileSync(file))!==result.proof.afterSha256)throw Error('Native pour patch readback mismatch');
  return {...result.proof,closedSessionId:closeProof.value.sessionId};
}
