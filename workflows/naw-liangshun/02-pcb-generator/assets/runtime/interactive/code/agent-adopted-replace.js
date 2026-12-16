/* Execute only the exact net or joint-net replacement admitted by adopted-rework.mjs. */
let A=__CLI__.args||{};
const suppliedExecution=A.__execution;
const suppliedArgsHash=A.__argsSha256;
const stable=x=>x===null||typeof x!=='object'?JSON.stringify(x):Array.isArray(x)?'['+x.map(stable).join(',')+']':'{'+Object.keys(x).sort().map(k=>JSON.stringify(k)+':'+stable(x[k])).join(',')+'}';
const out={ok:false,writeStarted:false,phase:'before-write',created:[],removed:[],createdVias:[],removedVias:[]};
const receipt=async finished=>{const execution=suppliedExecution||A.execution;if(!execution)return;
 if(await eda.sys_FileSystem.saveFileToFileSystem(execution.finishedPath,new Blob([JSON.stringify({...execution,...out,finished})],{type:'application/json'}))!==true)throw Error('Completion receipt write failed');};
try{
 if(A.__argsFile){
  const f=await eda.sys_FileSystem.readFileFromFileSystem(A.__argsFile);if(!f)throw Error('Missing args');
  const text=await f.text();
  if(suppliedArgsHash){
   if(typeof nativeDispatchSha256!=='function')throw Error('Dispatch argument hash verification unavailable');
   const actualHash=nativeDispatchSha256(text);
   if(actualHash!==suppliedArgsHash)throw Error('Dispatch argument bytes changed after preflight');
  }
  A=JSON.parse(text);
 }
 if(suppliedExecution&&stable(A.execution)!==stable(suppliedExecution))throw Error('Dispatch execution identity differs');
 // Establish the completion channel before the first native mutation.
 await receipt(false);
 const info=await eda.dmt_Project.getCurrentProjectInfo();
 if(info?.data?.length!==1||info.data[0].pcb?.uuid!==A.pcbUuid)throw Error('PCB identity changed');
 await eda.dmt_EditorControl.openDocument(A.pcbUuid);
 const source=await eda.sys_FileManager.getDocumentSource(),records=new Map();let pcb=null;
 for(const line of source.split(String.fromCharCode(10))){
  if(!line.trim())continue;const i=line.indexOf('||');if(i<0)throw Error('Invalid source record');
  const h=JSON.parse(line.slice(0,i)),p=line.slice(i+2).trim(),b=JSON.parse(p.endsWith('|')?p.slice(0,-1):p);
  if(h.type==='DOCHEAD'){if(pcb||b.docType!=='PCB')throw Error('Ambiguous source');pcb=b.uuid;}
  if(b===null)records.delete(h.type+':'+h.id);else records.set(h.type+':'+h.id,b);
 }
 if(pcb!==A.pcbUuid)throw Error('Live source UUID differs');
 if(A.purgeLoadedSource){
  const rows=A.purgeLoadedSource;
  if(!Array.isArray(rows)||!rows.length||rows.length>8||rows.some(r=>r.type!=='LINE'||records.has('LINE:'+r.id)))throw Error('Loaded residue is not absent');
  if(A.saveCanonicalLoadedSource){out.writeStarted=true;out.saved=await eda.pcb_Document.save();
   if(out.saved!==true)throw Error('Canonical source save unconfirmed');out.phase='saved';out.ok=true;return out;}
  const tombstones=rows.map(r=>JSON.stringify({type:'LINE',id:r.id})+'||null|').join(String.fromCharCode(10));
  if(A.reactivateLoadedSource){
   const plan=A.reactivateLoadedSource,normalize=map=>[...map].map(([k,b])=>{if(!k.startsWith('DOCHEAD:'))return [k,b];const h={...b};for(const key of ['client','version','updateTime'])delete h[key];return [k,h];}).sort(([a],[b])=>a.localeCompare(b));
   if(plan.schema!=='pcb-loaded-source-reactivation/v1'||stable(normalize(records))!==stable(plan.liveSourceRecords)
    ||plan.changes.length!==rows.length||plan.changes.some(c=>!rows.some(r=>r.id===c.id)||records.has('LINE:'+c.id)))throw Error('Reactivation binding changed');
   let ticket=0;for(const line of source.split(/\r?\n/)){if(line.trim())ticket=Math.max(ticket,JSON.parse(line.slice(0,line.indexOf('||'))).ticket||0);}
   const appended=plan.changes.map(c=>JSON.stringify({type:'LINE',id:c.id,ticket:++ticket})+'||'+JSON.stringify(c.body));
   const nextSource=A.canonicalLoadedSource?[...source.split(/\r?\n/).filter(l=>l.trim()).map(l=>l.endsWith('|')?l.slice(0,-1):l),...appended].join('|\n')
    :source+String.fromCharCode(10)+appended.map(l=>l+'|').join(String.fromCharCode(10));
   out.writeStarted=true;
   if(await eda.sys_FileManager.setDocumentSource(nextSource)!==true)throw Error('Reactivation source unconfirmed');
   out.phase='reactivated';await receipt(false);
   const reloaded=new Map();for(const line of (await eda.sys_FileManager.getDocumentSource()).split(/\r?\n/)){if(!line.trim())continue;const i=line.indexOf('||'),h=JSON.parse(line.slice(0,i)),p=line.slice(i+2).trim(),b=JSON.parse(p.endsWith('|')?p.slice(0,-1):p);if(b===null)reloaded.delete(h.type+':'+h.id);else reloaded.set(h.type+':'+h.id,b);}
   for(const c of plan.changes){if(stable(reloaded.get('LINE:'+c.id))!==stable(c.body))throw Error('Reactivated exact identity missing');reloaded.delete('LINE:'+c.id);}
   if(stable(normalize(reloaded))!==stable(plan.liveSourceRecords))throw Error('Reactivation changed protected source');
   const live=await eda.pcb_PrimitiveLine.getAll();
   for(const c of plan.changes){const l=live.find(l=>l.getState_PrimitiveId()===c.id),b=c.body;
    if(!l||l.getState_Net()!==b.netName||l.getState_Layer()!==b.layerId
     ||[[l.getState_StartX(),b.startX],[l.getState_StartY(),b.startY],[l.getState_EndX(),b.endX],[l.getState_EndY(),b.endY],[l.getState_LineWidth(),b.width]].some(([a,b])=>Math.abs(a-b)>.00011))throw Error('Reactivated API differs');}
   if(await eda.pcb_PrimitiveLine.delete(rows.map(r=>r.id))!==true)throw Error('Reactivated deletion unconfirmed');
   if((await eda.pcb_PrimitiveLine.getAll()).some(l=>rows.some(r=>r.id===l.getState_PrimitiveId())))throw Error('Reactivated residue remains');
   out.reactivated=plan.changes.map(c=>c.id);out.phase='residue-deleted';await receipt(false);
   out.saved=await eda.pcb_Document.save();if(out.saved!==true)throw Error('Residue save unconfirmed');
   out.removed=rows.map(r=>r.id);out.phase='saved';out.ok=true;return out;
  }
  out.writeStarted=true;const written=A.deleteUnloadedIds?await eda.pcb_PrimitiveLine.delete(rows.map(r=>r.id))
   :await eda.sys_FileManager.setDocumentSource(A.sourceRoundtrip?source:source+String.fromCharCode(10)+tombstones);
  if(written!==true&&written?.ok!==true)throw Error('Residue source removal unconfirmed');
  out.saved=await eda.pcb_Document.save();if(out.saved!==true)throw Error('Residue save unconfirmed');
  out.removed=rows.map(r=>r.id);out.phase='saved';out.ok=true;return out;
 }
 const selected=A.objects;
 const joint=A.schema==='pcb-adopted-net-replacement/v5';
 const selectedNets=joint?A.nets:[A.net],selectedNetSet=new Set(selectedNets);
 const selectedViaIds=joint?A.viaIds:[] ,selectedViaSet=new Set(selectedViaIds||[]);
 const addedVias=A.schema==='pcb-adopted-net-replacement/v4';
 const includeVias=A.schema==='pcb-adopted-net-replacement/v2'||joint,types=includeVias?['LINE','ARC','VIA']:['LINE','ARC'];
 const subset=A.schema==='pcb-adopted-net-replacement/v3'||addedVias;
 const layers=A.copperLayerIds??[1,2];
 if(!Array.isArray(layers)||![stable([1,2]),stable([1,2,15,16])].includes(stable(layers)))throw Error('Invalid copper layer binding');
 if(joint&&(!Array.isArray(selectedNets)||selectedNets.length<2||selectedNets.length>8
  ||new Set(selectedNets).size!==selectedNets.length||selectedNets.some(n=>typeof n!=='string'||!n)
  ||A.net!==selectedNets[0]||!Array.isArray(selected)||selected.length<2||selected.length>144
  ||!A.execution||!Array.isArray(selectedViaIds)||selectedViaIds.length>16||new Set(selectedViaIds).size!==selectedViaIds.length
  ||!Array.isArray(A.segments)||!A.segments.length||A.segments.length>128
  ||!Array.isArray(A.vias)||A.vias.length>16
  ||selectedViaIds.length!==A.vias.length
  ||selected.some(o=>o.type==='VIA'&&!selectedViaSet.has(o.id))
  ||[...selectedViaSet].some(id=>!selected.some(o=>o.type==='VIA'&&o.id===id))
  ||A.segments.some(s=>!selectedNets.includes(s.net)||![s.x1,s.y1,s.x2,s.y2,s.widthMil].every(Number.isFinite))
  ||A.vias.some(v=>!selectedNets.includes(v.net)||![v.x,v.y,v.diameterMil,v.holeMil].every(Number.isFinite)
   ||v.holeMil<=0||v.diameterMil<=v.holeMil)))throw Error('Invalid joint replacement execution');
 if(A.copperLayerIds){const actualLayers=[...records].filter(([k,b])=>k.startsWith('LAYER:')&&b.use===true&&['TOP','BOTTOM','SIGNAL'].includes(b.layerType)).map(([,b])=>b.layerId).sort((a,b)=>a-b);
  if(stable(actualLayers)!==stable(layers))throw Error('Live copper layer inventory changed');}
 if((A.segments||[]).some(s=>!layers.includes(s.layerId)))throw Error('Replacement layer is outside bound copper inventory');
 if(subset&&(!Array.isArray(selected)||selected.length>16||selected.some(o=>o.type!=='LINE')
  ||new Set(selected.map(o=>o.id)).size!==selected.length||!A.execution||!addedVias&&A.vias!==undefined
  ||!Array.isArray(A.segments)||A.segments.length>32))throw Error('Invalid subset repair execution');
 if(addedVias&&(!Array.isArray(A.vias)||A.vias.length<1||A.vias.length>8
  ||A.vias.some(v=>v.net!==A.net||![v.x,v.y,v.diameterMil,v.holeMil].every(Number.isFinite)
   ||v.holeMil<=0||v.diameterMil<=v.holeMil)))throw Error('Invalid subset via additions');
 if(includeVias&&(!A.execution||!Array.isArray(A.vias)))throw Error('Explicit via execution binding required');
 const omitted=A.loadedSourceRepair?.missingSourceLines||[];
 const sourceBinding=[...records].map(([key,body])=>{if(!key.startsWith('DOCHEAD:'))return [key,body];
  const header={...body};for(const k of ['client','version','updateTime'])delete header[k];return [key,header];}).sort(([a],[b])=>a.localeCompare(b));
 if(A.loadedSourceRepair&&stable(sourceBinding)!==stable(A.loadedSourceRepair.liveSourceRecords))throw Error('Loaded repair source changed before dispatch');
 if(omitted.length&&(!subset||omitted.length>8||omitted.some(o=>o.type!=='LINE'||o.body.locked!==false
  ||!(Math.hypot(o.body.endX-o.body.startX,o.body.endY-o.body.startY)<.6)
  ||records.has('LINE:'+o.id)||!selected.some(s=>s.id===o.id&&stable(s.body)===stable(o.body)))))throw Error('Loaded omission scope changed');
 const loadedSelected=selected.filter(o=>!omitted.some(m=>m.id===o.id));
 if(!Array.isArray(selected)||!selected.length||!loadedSelected.length||loadedSelected.some(x=>!types.includes(x.type)||x.body.locked!==false
   ||!selectedNetSet.has(x.body.netName)||stable(records.get(x.type+':'+x.id))!==stable(x.body)))throw Error('Selected current source geometry changed or locked');
 const actual=[...records].filter(([k,b])=>selectedNetSet.has(b.netName)&&(/^(LINE|ARC):/.test(k)&&layers.includes(b.layerId)
  ||includeVias&&(joint?selectedViaSet.has(k.slice(4)):k.startsWith('VIA:'))));
 if(!subset&&(actual.length!==selected.length||actual.some(([key])=>!selected.some(x=>x.type+':'+x.id===key))))throw Error('Complete selected net inventory changed');
 const liveVias=(await eda.pcb_PrimitiveVia.getAll()).filter(v=>selectedNetSet.has(v.getState_Net()));
 if(!includeVias&&!subset&&liveVias.length)throw Error('Via replacement is not supported');
 if(includeVias&&joint){
  const sourceViaIds=[...records].filter(([k,b])=>k.startsWith('VIA:')&&selectedNetSet.has(b.netName)).map(([k])=>k.slice(4));
  if(liveVias.length!==sourceViaIds.length||liveVias.some(v=>!sourceViaIds.includes(v.getState_PrimitiveId()))
   ||selectedViaIds.some(id=>!sourceViaIds.includes(id)))throw Error('Live joint via inventory changed');
 }else if(includeVias&&(liveVias.length!==selected.filter(x=>x.type==='VIA').length
  ||liveVias.some(v=>!selected.some(x=>x.type==='VIA'&&x.id===v.getState_PrimitiveId()))))throw Error('Live via inventory changed');
 for(const type of ['ARC','LINE','VIA']){
  const ids=loadedSelected.filter(x=>x.type===type).map(x=>x.id);if(!ids.length)continue;out.writeStarted=true;
  const api=type==='ARC'?eda.pcb_PrimitiveArc:type==='VIA'?eda.pcb_PrimitiveVia:eda.pcb_PrimitiveLine;
  if(await api.delete(ids)!==true)throw Error('Deletion unconfirmed');
  if((await api.getAll()).some(v=>ids.includes(v.getState_PrimitiveId())))throw Error('Deleted copper remains');
  (type==='VIA'?out.removedVias:out.removed).push(...ids);out.phase='removed';await receipt(false);
 }
 out.removed.push(...omitted.map(o=>o.id));
 out.omittedLoadedLineIds=omitted.map(o=>o.id);
 for(const v of A.vias||[]){const via=await eda.pcb_PrimitiveVia.create(v.net,v.x,v.y,v.holeMil,v.diameterMil,0);
  if(!via)throw Error('Via creation failed');out.createdVias.push(via.getState_PrimitiveId());}
 for(const s of A.segments){
  const l=await eda.pcb_PrimitiveLine.create(s.net,s.layerId,s.x1,s.y1,s.x2,s.y2,s.widthMil);
  if(!l)throw Error('Line creation failed');out.created.push(l.getState_PrimitiveId());
 }
 out.phase='rebuilt';await receipt(false);
 out.saved=await eda.pcb_Document.save();if(out.saved!==true)throw Error('Save unconfirmed');out.phase='saved';out.ok=true;
}catch(e){out.error=String(e.message||e);}
finally{await receipt(true);}
return out;
