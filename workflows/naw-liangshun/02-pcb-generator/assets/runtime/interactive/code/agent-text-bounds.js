/* Read only: exact BBoxes for visible PCB ATTRs, cached by complete record. */
const initial=__CLI__.args||{};
let A=initial;
if(initial.__argsFile){
  const file=await eda.sys_FileSystem.readFileFromFileSystem(initial.__argsFile);
  if(!file)throw Error('Text bounds args unreadable');
  A=JSON.parse(await file.text());
}
const stable=value=>value&&typeof value==='object'?Array.isArray(value)?'['+value.map(stable).join(',')+']':
  '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+stable(value[k])).join(',')+'}':JSON.stringify(value);
const source=await eda.sys_FileManager.getDocumentSource();
if(typeof source!=='string'||!Array.isArray(A.items)||!A.pcbUuid)throw Error('Text bounds binding is invalid');
let pcb=null;const attrs=new Map();
for(const line of source.split(String.fromCharCode(10))){
  if(!line.trim())continue;const split=line.indexOf('||');if(split<0)throw Error('Malformed source');
  const head=JSON.parse(line.slice(0,split));let payload=line.slice(split+2).trim();
  if(payload.endsWith('|'))payload=payload.slice(0,-1);
  const body=payload?JSON.parse(payload):null;
  if(head.type==='DOCHEAD'){if(body?.docType!=='PCB')throw Error('Expected current PCB source only');if(pcb)throw Error('Ambiguous PCB source');pcb=body.uuid;}
  else if(head.type==='ATTR'){if(body===null)attrs.delete(head.id);else attrs.set(head.id,body);}
}
if(pcb!==A.pcbUuid)throw Error('Current PCB differs from text bounds binding');
const visible=[...attrs].filter(([,body])=>[3,4].includes(body.layerId)&&(body.keyVisible||body.valueVisible));
if(visible.length!==A.items.length||new Set(A.items.map(x=>x.id)).size!==A.items.length)throw Error('Visible ATTR collection differs');
const key='__pcbWorkflowNativeAttributeBoundsV1';
if(!globalThis[key]||globalThis[key].pcbUuid!==pcb)globalThis[key]={pcbUuid:pcb,items:new Map()};
const cache=globalThis[key].items,items=[];let queried=0;
for(const expected of A.items){
  const actual=attrs.get(expected.id);
  if(!actual||stable(actual)!==stable(expected.attribute))throw Error('Complete ATTR differs before BBox read');
  const signature=stable({id:expected.id,attribute:actual});let box=cache.get(signature);
  if(!box||A.forceIds?.includes(expected.id)){
    const native=await eda.pcb_Primitive.getPrimitivesBBox([expected.id]);
    if(!native||![native.minX,native.minY,native.maxX,native.maxY].every(Number.isFinite)||native.maxX<=native.minX||native.maxY<=native.minY)throw Error('Native text BBox missing: '+expected.id);
    box={x0:native.minX,x1:native.maxX,y0:native.minY,y1:native.maxY};cache.set(signature,box);queried++;
  }
  items.push({id:expected.id,attribute:actual,box});
}
const sourceIdentity=text=>text.split(String.fromCharCode(10)).map(line=>{
  if(!line.trim())return line;
  const split=line.indexOf('||'),head=JSON.parse(line.slice(0,split));
  if(head.type!=='DOCHEAD')return line;
  const body=JSON.parse(line.slice(split+2).replace(/\|\s*$/,''));
  if(body.docType!=='PCB')throw Error('Unexpected source document');
  for(const [key,valid]of [['client',/^[a-f0-9]{16}$/i.test(String(body.client))],
    ['version',/^\d{13}$/.test(String(body.version))],['updateTime',Number.isFinite(body.updateTime)]]){
    if(body[key]!==undefined&&!valid)throw Error('Unsupported source header '+key);delete body[key];
  }
  return stable(head)+'||'+stable(body)+'|';
}).join(String.fromCharCode(10));
if(sourceIdentity(await eda.sys_FileManager.getDocumentSource())!==sourceIdentity(source))throw Error('Source changed during read-only text capture');
if(cache.size>A.items.length*4+32){cache.clear();for(const item of items)cache.set(stable({id:item.id,attribute:item.attribute}),item.box);}
return {ok:true,pcbUuid:pcb,items,queried,cached:items.length-queried};
