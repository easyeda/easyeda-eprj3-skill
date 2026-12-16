/* Exact selected-LINE transaction; any unconfirmed stage remains recoverable. */
let A=__CLI__.args||{};
if(A.__argsFile){const f=await eda.sys_FileSystem.readFileFromFileSystem(A.__argsFile);if(!f)throw Error('Missing arguments');A=JSON.parse(await f.text());}
const stable=x=>x===null||typeof x!=='object'?JSON.stringify(x):Array.isArray(x)?'['+x.map(stable).join(',')+']':'{'+Object.keys(x).sort().map(k=>JSON.stringify(k)+':'+stable(x[k])).join(',')+'}';
const out={ok:false,writeStarted:false,phase:'before-write',created:[],removed:[],createdVias:[],removedVias:[],creationInventory:[]};
const receipt=async(finished)=>{
 const value={...A.execution,...out,finished,at:new Date().toISOString()};
 if(await eda.sys_FileSystem.saveFileToFileSystem(A.execution.finishedPath,new Blob([JSON.stringify(value)],{type:'application/json'}))!==true)throw Error('Completion receipt write failed');
};
const parse=text=>text.split(/\r?\n/).map((text,index)=>{
 if(!text.trim())return null;const at=text.indexOf('||');if(at<0)throw Error('Invalid document source');
 const payload=text.slice(at+2).trim(),terminated=payload.endsWith('|');
 return {index,head:JSON.parse(text.slice(0,at)),body:JSON.parse(terminated?payload.slice(0,-1):payload),terminated};
}).filter(Boolean);
try{
 const info=await eda.dmt_Project.getCurrentProjectInfo();
 if(info?.data?.length!==1||info.data[0].pcb?.uuid!==A.pcbUuid)throw Error('PCB identity differs');
 await eda.dmt_EditorControl.openDocument(A.pcbUuid);
 const beforeSource=await eda.sys_FileManager.getDocumentSource(),before=parse(beforeSource);
 const records=new Map();for(const r of before){const key=r.head.type+':'+r.head.id;if(r.body===null)records.delete(key);else records.set(key,r);}
 const selected=A.objects;
 if(!Array.isArray(selected)||!selected.length||selected.some(r=>r.type!=='LINE'||r.body.locked!==false
  ||stable(records.get('LINE:'+r.id)?.body)!==stable(r.body)))throw Error('Selected current copper differs or is locked');
 const moves=A.viaMoves||[];
 if(moves.some(v=>v.object?.type!=='VIA'||v.object.body.locked!==false
  ||stable(records.get('VIA:'+v.object.id)?.body)!==stable(v.object.body)))throw Error('Selected via differs or is locked');
 const components=[...records.values()].filter(r=>r.head.type==='COMPONENT'&&r.head.id===A.before.componentId);
 const attrs=[...records.values()].filter(r=>r.head.type==='ATTR'&&r.body.parentId===A.before.componentId);
 const names=[...records.values()].filter(r=>r.head.type==='ATTR'&&r.body.key==='Designator'&&r.body.value===A.before.ref);
 const c=components[0],b=c?.body;
 const near=(x,y)=>Number.isFinite(x)&&Number.isFinite(y)&&Math.abs(x-y)<=.00011;
 const sameAngle=(x,y)=>Number.isFinite(x)&&Number.isFinite(y)&&Math.abs(((((x-y)%360)+540)%360)-180)<=.00011;
 if(components.length!==1||names.length!==1||names[0].body.parentId!==A.before.componentId
  ||!attrs.some(r=>r.body.key==='Designator'&&r.body.value===A.before.ref)||b.locked!==false
  ||!near(b.x,A.before.x)||!near(b.y,A.before.y)||!sameAngle(b.angle,A.before.rotationDeg)
  ||b.layerId!==A.before.layerId)throw Error('Source component differs from bound identity or pose');
 const p=A.poseRequest.parameters;
 if(A.unchangedPlacement&&(!near(p.x,b.x)||!near(p.y,b.y)||!sameAngle(p.rotationDeg,b.angle)||p.layerId!==b.layerId
  ||!near(p.x,A.before.x)||!near(p.y,A.before.y)||!sameAngle(p.rotationDeg,A.before.rotationDeg)||p.layerId!==A.before.layerId))throw Error('Copper-only rework changed component pose');
 out.writeStarted=true;
 if(await eda.pcb_PrimitiveLine.delete(selected.map(r=>r.id))!==true)throw Error('Line removal unconfirmed');
 if((await eda.pcb_PrimitiveLine.getAll()).some(l=>selected.some(r=>r.id===l.getState_PrimitiveId())))throw Error('Selected line remains');
 out.removed=selected.map(r=>r.id);out.phase='removed';await receipt(false);
 if(moves.length){
  if(await eda.pcb_PrimitiveVia.delete(moves.map(v=>v.object.id))!==true)throw Error('Via removal unconfirmed');
  if((await eda.pcb_PrimitiveVia.getAll()).some(v=>moves.some(m=>m.object.id===v.getState_PrimitiveId())))throw Error('Selected via remains');
  out.removedVias=moves.map(v=>v.object.id);out.phase='vias-removed';await receipt(false);
 }
 const source=await eda.sys_FileManager.getDocumentSource(),lines=source.split(/\r?\n/),rows=parse(source);
 const targets=rows.filter(r=>r.head.type==='COMPONENT'&&r.head.id===A.before.componentId&&r.body!==null);
 if(targets.length!==1||stable(targets[0].body)!==stable(b))throw Error('Component changed during removal');
 const target=targets[0],dx=p.x-b.x,dy=p.y-b.y;
 const set=r=>{lines[r.index]=JSON.stringify(r.head)+'||'+JSON.stringify(r.body)+(r.terminated?'|':'');};
 target.body={...b,x:p.x,y:p.y,angle:p.rotationDeg,layerId:p.layerId};set(target);
 for(const r of rows)if(r.head.type==='ATTR'&&r.body?.parentId===A.before.componentId&&r.body.x!=null&&r.body.y!=null){
  r.body={...r.body,x:r.body.x+dx,y:r.body.y+dy};set(r);
 }
 if(!A.unchangedPlacement){const written=await eda.sys_FileManager.setDocumentSource(lines.join('\n'));
  if(written!==true&&written?.ok!==true)throw Error('Source move unconfirmed');}
 out.phase=A.unchangedPlacement?'placement-preserved':'moved';await receipt(false);
 for(const {after:v} of moves){
  const via=await eda.pcb_PrimitiveVia.create(v.net,v.x,v.y,v.holeMil,v.diameterMil,0);
  if(!via)throw Error('Replacement via creation failed');const id=via.getState_PrimitiveId();out.createdVias.push(id);
  out.creationInventory.push({kind:'via',id,requested:v});
 }
 if(moves.length){out.phase='vias-rebuilt';await receipt(false);}
 for(const s of A.paths.flat()){
  const line=await eda.pcb_PrimitiveLine.create(s.net,s.layerId,s.x1,s.y1,s.x2,s.y2,s.widthMil);
  if(!line)throw Error('Replacement line creation failed');const id=line.getState_PrimitiveId();out.created.push(id);
  out.creationInventory.push({kind:'line',id,requested:s});
 }
 out.phase='rebuilt';await receipt(false);
 if(await eda.pcb_Document.save()!==true)throw Error('Final save unconfirmed');
 out.phase='saved';out.ok=true;
}catch(e){out.error=String(e.message||e);}
finally{await receipt(true);}
return out;
