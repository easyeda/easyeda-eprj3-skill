let A=__CLI__.args||{};
if(A.__argsFile){const f=await eda.sys_FileSystem.readFileFromFileSystem(A.__argsFile);if(!f)throw Error('Missing arguments');A=JSON.parse(await f.text());}
const stable=x=>x===null||typeof x!=='object'?JSON.stringify(x):Array.isArray(x)?'['+x.map(stable).join(',')+']':'{'+Object.keys(x).sort().map(k=>JSON.stringify(k)+':'+stable(x[k])).join(',')+'}';
const out={ok:false,writeStarted:false,phase:'before-write',modified:[]};
try{
 const info=await eda.dmt_Project.getCurrentProjectInfo();
 if(info?.data?.length!==1||info.data[0].pcb?.uuid!==A.pcbUuid)throw Error('PCB identity differs');
 await eda.dmt_EditorControl.openDocument(A.pcbUuid);
 const source=await eda.sys_FileManager.getDocumentSource(),records=new Map();
 for(const line of source.split(/\r?\n/)){if(!line.trim())continue;const pos=line.indexOf('||'),head=JSON.parse(line.slice(0,pos)),payload=line.slice(pos+2).trim();
  const body=JSON.parse(payload.endsWith('|')?payload.slice(0,-1):payload);if(body===null)records.delete(head.type+':'+head.id);else records.set(head.type+':'+head.id,body);}
 if(!A.restoration?.changes?.length||A.restoration.changes.length>8)throw Error('Invalid bounded restoration');
 for(const c of A.restoration.changes)if(stable(records.get('LINE:'+c.id))!==stable(c.before)||records.has('LINE:'+c.omitted.id))throw Error('Protected source changed');
 out.writeStarted=true;
 for(const c of A.restoration.changes){
  const b=c.after,line=await eda.pcb_PrimitiveLine.modify(c.id,{startX:b.startX,startY:b.startY,endX:b.endX,endY:b.endY});
  if(!line||line.getState_PrimitiveId()!==c.id)throw Error('Protected restoration unconfirmed');out.modified.push(c.id);
 }
 if(await eda.pcb_Document.save()!==true)throw Error('Restoration save unconfirmed');
 out.ok=true;out.phase='saved';
}catch(e){out.error=String(e.message||e);}
finally{
 if(await eda.sys_FileSystem.saveFileToFileSystem(A.execution.finishedPath,new Blob([JSON.stringify({...A.execution,...out,finished:true,at:new Date().toISOString()})],{type:'application/json'}))!==true)throw Error('Restoration receipt failed');
}
return out;
