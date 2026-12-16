import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {nativeFootprintBoundaries,sourceFootprintBoundaries,pcbBinding} from '../../02-pcb-generator/assets/runtime/scripts/pcb-footprint-boundary.mjs';
import {nativeCopperOutline,copperBoundaryCheck,prepareCopperBoundaryCheck,copperPolygonClearsKeepouts} from '../../02-pcb-generator/assets/runtime/scripts/pcb-copper-boundary.mjs';
import {inspectNativeRoutingQuality,inspectRoutingQuality} from '../../02-pcb-generator/assets/runtime/interactive/routing-quality.mjs';
import {buildRules,checkSegment,checkVia} from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';
import {geometryHash,physicalHash} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {summarize} from '../../02-pcb-generator/assets/runtime/interactive/observe.mjs';
const outline={bbox:{x0:0,y0:0,x1:1000,y1:1000}},rules=buildRules({signalWidthMil:8,clearanceMil:6,edgeClearanceMil:12});
const line=(y=500)=>({id:'line',net:'S',layerId:1,widthMil:8,x1:100,y1:y,x2:700,y2:y});
const stroke={type:'POLY',id:'edge',body:{layerId:11,path:[0,-100,'L',0,100]}};
function rawFixture(){return {docs:[{docType:'PCB',meta:{uuid:'pcb'},recs:[{type:'COMPONENT',id:'part',body:{x:500,y:500,angle:0,layerId:1,attrs:{Designator:'PORT',Footprint:'fp'}}}]},
  {docType:'FOOTPRINT',meta:{uuid:'fp'},recs:[structuredClone(stroke)]}]};}
const board=()=>({components:[],lines:[],vias:[],pours:[],solidFills:[],copperLayers:2,outline,footprintBoundaries:nativeFootprintBoundaries(rawFixture())});
const edge=result=>result.checks.find(c=>c.rule==='COPPER_EDGE');

test('null and omitted component display color bind identically',()=>{
  const live=rawFixture(), exported=structuredClone(live);
  live.docs[0].recs[0].body.specialColor=null;
  live.docs[0].recs.push({type:'POLY',id:'outline',body:{layerId:11,path:[0,0,'L',0,10],specialColor:null}});
  exported.docs[0].recs.push({type:'POLY',id:'outline',body:{layerId:11,path:[0,0,'L',0,10]}});
  assert.equal(pcbBinding(live.docs[0]),pcbBinding(exported.docs[0]));
});

test('rectangular source prohibition protects its layer, any through-via and any enclosing fill',()=>{
  const raw=rawFixture(),record={type:'REGION',id:'zone',body:{layerId:1,width:2,regionType:'PROHIBIT',
    prohibitType:['TRACK','COPPER','PLANE'],path:[['R',-40,30,80,60,0,0]]}};
  raw.docs[1].recs=[record];
  const b=nativeFootprintBoundaries(raw);
  assert.equal(b.ok,true);
  assert.deepEqual(b.copperKeepouts,[{id:'partzone',ref:'PORT',layers:[1],bounds:{x0:459,y0:469,x1:541,y1:531}}]);
  assert.equal(copperBoundaryCheck(outline,line(),12,b).footprintConflicts[0].kind,'copper-keepout');
  assert.equal(copperBoundaryCheck(outline,{...line(),layerId:2},12,b).status,'PASS');
  assert.equal(copperBoundaryCheck(outline,{x:550,y:500,diameterMil:20},12,b).status,'FAIL');
  const enclosing=[[400,400],[600,400],[600,600],[400,600]];
  assert.equal(copperPolygonClearsKeepouts(enclosing,1,b),false);
  assert.equal(copperPolygonClearsKeepouts(enclosing,2,b),true);
  raw.docs[0].recs[0].body.layerId=2;
  assert.equal(copperBoundaryCheck(outline,{...line(),layerId:16},12,nativeFootprintBoundaries(raw)).status,'FAIL');
  record.body.path=[['R',0,0,80,60,0,6]];
  assert.equal(nativeFootprintBoundaries(raw).ok,false);
});

test('outline layer settings do not create cutouts or hide actual boundary primitives',()=>{
  const raw=rawFixture(),settings={type:'LAYER',id:'["LAYER",11]',body:{
    layerId:11,layerType:'OUTLINE',layerName:'Board Outline Layer',use:true,show:false,locked:false,
    activeColor:'#ff00ff',activateTransparency:1,inactiveColor:'#7f007f',inactiveTransparency:1
  }};
  raw.docs[1].recs.unshift(settings);
  const result=nativeFootprintBoundaries(raw);
  assert.deepEqual(result,nativeFootprintBoundaries(rawFixture()));
  assert.equal(copperBoundaryCheck(outline,line(),12,result).status,'FAIL');
  raw.docs[1].recs=[settings];
  const empty=nativeFootprintBoundaries(raw);
  assert.equal(empty.ok,true,empty.reason);
  assert.deepEqual(empty.items,[]);
  raw.docs[1].recs.push({...structuredClone(stroke),type:'ARC'});
  assert.equal(nativeFootprintBoundaries(raw).ok,false,'unsupported real shapes still fail closed');
});

test('prepared boundaries preserve signed cutout checks and snapshot geometry per search',()=>{
  const segments=[[400,400,600,400],[600,400,600,600],[600,600,400,600],[400,600,400,400]]
    .map(([x1,y1,x2,y2])=>({x1,y1,x2,y2}));
  const closed={ok:true,unit:'mil',items:[{id:'slot-alt',componentId:'body-alt',ref:'PORT_ALT',segments}]};
  for(const bounds of [closed,board().footprintBoundaries,{ok:false,reason:'unbound-alt'},undefined]){
    const prepared=prepareCopperBoundaryCheck(outline,bounds);
    for(const object of [line(500),line(700),{x:500,y:500,diameterMil:24},{x:624,y:500,diameterMil:24},
      {x:-30,y:500,diameterMil:24},{...line(),x1:450,x2:550}])
      assert.deepEqual(prepared(object,12),copperBoundaryCheck(outline,object,12,bounds));
  }
  const prepared=prepareCopperBoundaryCheck(outline,closed),inside={x:500,y:500,diameterMil:24};
  assert.equal(prepared(inside,12).status,'FAIL');
  closed.items=[];
  assert.equal(prepared(inside,12).status,'FAIL','an existing search retains its bound snapshot');
  assert.equal(prepareCopperBoundaryCheck(outline,closed)(inside,12).status,'PASS','the next search reads changed geometry');
  const notch={path:[0,0,'L',1000,0,1000,1000,550,1000,550,450,450,450,450,1000,0,1000,0,0]};
  const crossing={x1:300,y1:500,x2:700,y2:500,widthMil:8};
  assert.equal(prepareCopperBoundaryCheck(notch)(crossing,12).status,'FAIL');
});

test('open footprint board-outline strokes reject full track and via copper on every copper layer',()=>{
  const b=board();
  for(const layerId of [1,2,15,16]){
    const result=checkSegment({...b,copperLayers:4},{...line(500),layerId},rules,{anchor:'none'});
    assert.equal(edge(result).status,'FAIL');
    assert.equal(edge(result).footprintConflicts[0].id,'partedge');
    assert.equal(copperBoundaryCheck(outline,{...line(),layerId},12,b.footprintBoundaries).status,'FAIL');
  }
  assert.equal(edge(checkVia(b,{net:'S',x:520,y:500,diameterMil:24,holeMil:12},rules)).status,'FAIL');
  assert.equal(edge(checkVia(b,{net:'S',x:524,y:500,diameterMil:24,holeMil:12},rules)).status,'PASS');
  assert.equal(copperBoundaryCheck(outline,line(616),12,b.footprintBoundaries).status,'PASS');
  assert.equal(copperBoundaryCheck(outline,line(615.999),12,b.footprintBoundaries).status,'FAIL');
});

test('bottom footprint boundaries mirror local Y before rotation and translation',()=>{
  const raw=rawFixture(),body=raw.docs[0].recs[0].body;Object.assign(body,{angle:90,layerId:2});
  raw.docs[1].recs[0].body.path=[10,20,'L',30,20];
  const result=nativeFootprintBoundaries(raw);assert.equal(result.ok,true,result.reason);
  const [s]=result.items[0].segments;
  assert.ok(Math.abs(s.x1-520)<1e-8&&Math.abs(s.y1-510)<1e-8&&Math.abs(s.x2-520)<1e-8&&Math.abs(s.y2-530)<1e-8);
});

test('unsupported paths, missing identities and ambiguous footprint sources fail closed',()=>{
  for(const mutate of [raw=>{raw.docs[1].recs[0].body.path=[0,0,'ARC',100,100];},raw=>{raw.docs.push(structuredClone(raw.docs[1]));},
    raw=>{raw.docs[0].recs[0].body.attrs.Footprint='missing';},raw=>{raw.docs[1].recs[0].type='ARC';},raw=>{raw.docs[1].recs[0].body.path=[0,0,'L',0,0];}]){
    const raw=rawFixture();mutate(raw);const bounds=nativeFootprintBoundaries(raw);assert.equal(bounds.ok,false);
    assert.equal(copperBoundaryCheck(outline,line(),12,bounds).status,'FAIL');
    assert.equal(edge(checkVia({...board(),footprintBoundaries:bounds},{net:'S',x:800,y:500,diameterMil:24,holeMil:12},rules)).status,'FAIL');
  }
});

const sourceOf=doc=>[{type:'DOCHEAD',id:'doc',body:{docType:doc.docType,uuid:doc.meta.uuid}},...doc.recs].map(r=>JSON.stringify({type:r.type,id:r.id})+'||'+JSON.stringify(r.body)+'|').join('\n');
function sourceFixture(){const raw=rawFixture();return {source:{documentSource:sourceOf(raw.docs[0]),footprints:[{footprintUuid:'fp',documentSource:sourceOf(raw.docs[1])}]},
  context:{pcbUuid:'pcb',components:[{componentId:'part',ref:'PORT',x:500,y:500,rotationDeg:0,layerId:1}]}};}
function exportZip(raw){
  const name=Buffer.from('current.epru'),data=Buffer.from(raw.docs.map(sourceOf).join('\n'));
  let crc=0xffffffff;for(const byte of data){crc^=byte;for(let i=0;i<8;i++)crc=(crc>>>1)^((crc&1)?0xedb88320:0);}crc=(crc^0xffffffff)>>>0;
  const local=Buffer.alloc(30),central=Buffer.alloc(46),end=Buffer.alloc(22),offset=local.length+name.length+data.length;
  local.writeUInt32LE(0x04034b50);local.writeUInt16LE(20,4);local.writeUInt32LE(crc,14);
  local.writeUInt32LE(data.length,18);local.writeUInt32LE(data.length,22);local.writeUInt16LE(name.length,26);
  central.writeUInt32LE(0x02014b50);central.writeUInt16LE(20,4);central.writeUInt16LE(20,6);central.writeUInt32LE(crc,16);
  central.writeUInt32LE(data.length,20);central.writeUInt32LE(data.length,24);central.writeUInt16LE(name.length,28);
  end.writeUInt32LE(0x06054b50);end.writeUInt16LE(1,8);end.writeUInt16LE(1,10);end.writeUInt32LE(central.length+name.length,12);end.writeUInt32LE(offset,16);
  return Buffer.concat([local,name,data,central,name,end]);
}
function exportFixture(raw=rawFixture()){
  const f=sourceFixture();f.source.footprints=[];f.source.documentFile={format:'epro2',encoding:'base64',data:exportZip(raw).toString('base64')};return f;
}
test('source observation binds the current PCB and complete API component poses',()=>{
  const f=sourceFixture();assert.deepEqual(sourceFootprintBoundaries(f.source,f.context),nativeFootprintBoundaries(rawFixture()));
  for(const mutate of [f=>{f.context.pcbUuid='other';},f=>{f.context.components[0].x++;},f=>{f.source.footprints=[];},
    f=>{f.source.footprints[0].footprintUuid='other';},f=>{f.context.components=[];},f=>{f.source.documentSource+='\nbroken';}]){
    const f=sourceFixture();mutate(f);assert.equal(sourceFootprintBoundaries(f.source,f.context).ok,false);
  }
});

test('live document export binds embedded footprints to current PCB geometry and API poses',()=>{
  const f=exportFixture(),result=sourceFootprintBoundaries(f.source,f.context);
  assert.equal(result.ok,true,result.reason);assert.equal(result.reader,'native-footprint-export');
  assert.deepEqual(result.items,nativeFootprintBoundaries(rawFixture()).items);
  const changed=[raw=>{raw.docs[0].meta.uuid='other';},raw=>{raw.docs[0].recs[0].body.x++;},
    raw=>{raw.docs[0].recs[0].body.attrs.Footprint='other';},raw=>{raw.docs.push(structuredClone(raw.docs[1]));},
    raw=>{raw.docs.push(structuredClone(raw.docs[0]));},raw=>{raw.docs[1].recs[0].body.path=[0,0,'ARC',1,1];},
    raw=>{raw.docs[0].recs.push({type:'LINE',id:'stale-copper',body:{startX:1,endX:2}});},
    raw=>{raw.docs[1].recs.push({type:'DELETE_DOC',id:'delete',body:{isDelete:true}});}];
  for(const mutate of changed){const raw=rawFixture();mutate(raw);const f=exportFixture(raw);assert.equal(sourceFootprintBoundaries(f.source,f.context).ok,false);}
  for(const mutate of [f=>{f.context.components[0].rotationDeg=90;},f=>{f.source.documentFile.data='AAAA';},
    f=>{const bytes=Buffer.from(f.source.documentFile.data,'base64');bytes[45]^=1;f.source.documentFile.data=bytes.toString('base64');},
    f=>{f.source.documentFile.data=f.source.documentFile.data.slice(0,-4);},f=>{f.source.documentFile.encoding='utf8';}]){
    const f=exportFixture();mutate(f);assert.equal(sourceFootprintBoundaries(f.source,f.context).ok,false);
  }
});

test('live export compares component angles modulo a full turn and keeps every other binding strict',()=>{
  for(const [current,exported] of [[-90,270],[270,-90],[0,360],[-450,270]]){
    const raw=rawFixture();raw.docs[0].recs[0].body.angle=exported;
    const f=exportFixture(raw),source=rawFixture();source.docs[0].recs[0].body.angle=current;
    f.source.documentSource=sourceOf(source.docs[0]);f.context.components[0].rotationDeg=current;
    assert.equal(sourceFootprintBoundaries(f.source,f.context).ok,true);
    for(const mutate of [b=>{b.angle+=90;},b=>{b.x+=1;},b=>{b.layerId=2;},
      b=>{b.locked=true;},b=>{b.attrs.Designator='OTHER';},b=>{b.angle=String(exported);}]){
      const changed=structuredClone(raw);mutate(changed.docs[0].recs[0].body);
      const bad={...f.source,documentFile:{format:'epro2',encoding:'base64',data:exportZip(changed).toString('base64')}};
      assert.equal(sourceFootprintBoundaries(bad,f.context).ok,false);
    }
  }
});

test('live export accepts only the observed null FILL reference serialization difference',()=>{
  const raw=rawFixture(),fill={type:'FILL',id:'teardrop',body:{layerId:1,netName:'S',path:[[0,0,'L',10,0,10,10,0,0]],refs:null}};
  raw.docs[0].recs.push(fill);
  const check=mutate=>{
    const exported=structuredClone(raw);exported.docs[0].recs.at(-1).body.refs=[null];mutate?.(exported.docs[0].recs.at(-1));
    const f=exportFixture(exported);f.source.documentSource=sourceOf(raw.docs[0]);return sourceFootprintBoundaries(f.source,f.context);
  };
  assert.equal(check().ok,true);
  for(const mutate of [r=>{r.body.refs=['pad'];},r=>{r.body.refs=[null,null];},r=>{r.body.refs=[];},
    r=>{r.body.layerId=2;},r=>{r.body.netName='GND';},r=>{r.body.path[0][0]=1;},r=>{r.type='POLY';}]){
    assert.equal(check(mutate).ok,false);
  }
});

test('live export fallback cannot override a supplied conflicting footprint',()=>{
  const raw=rawFixture(),second=structuredClone(raw.docs[0].recs[0]);
  second.id='part2';second.body.attrs={Designator:'OTHER',Footprint:'fp2'};raw.docs[0].recs.push(second);
  raw.docs.push({docType:'FOOTPRINT',meta:{uuid:'fp2'},recs:[]});
  const f=sourceFixture();f.source.documentSource=sourceOf(raw.docs[0]);
  f.context.components.push({componentId:'part2',ref:'OTHER',x:500,y:500,rotationDeg:0,layerId:1});
  f.source.documentFile={format:'epro2',encoding:'base64',data:exportZip(raw).toString('base64')};
  assert.equal(sourceFootprintBoundaries(f.source,f.context).ok,true);
  const conflicting=structuredClone(raw.docs[1]);conflicting.recs[0].body.path=[0,0,'L',1,1];
  f.source.footprints[0].documentSource=sourceOf(conflicting);
  const rejected=sourceFootprintBoundaries(f.source,f.context);assert.equal(rejected.ok,false);assert.match(rejected.reason,/content differs/);
});

test('executed observer reads public document sources and exposes getter failures',async()=>{
  const text=fs.readFileSync(new URL('../../02-pcb-generator/assets/runtime/interactive/code/agent-observe.js',import.meta.url),'utf8');
  const start=text.indexOf('  out.components = components;'),end=text.indexOf('  /* 板框 */',start);
  assert.ok(start>0&&end>start);
  const run=Object.getPrototypeOf(async function(){}).constructor,f=sourceFixture();
  const read=new run('eda','components','const out={project:{pcbUuid:"pcb"}},A={},msg=String;'+text.slice(start,end)+'return out;');
  const result=await read({sys_FileManager:{getDocumentSource:async()=>f.source.documentSource,
    getDocumentFootprintSources:async()=>f.source.footprints}},f.context.components);
  assert.equal(result.footprintBoundarySources.documentSource,undefined);
  assert.equal(result.footprintBoundarySources.footprints[0].documentSource,undefined);
  assert.equal(Buffer.from(result.footprintBoundarySources.documentSourceBase64,'base64').toString('utf8'),f.source.documentSource);
  assert.deepEqual(sourceFootprintBoundaries(result.footprintBoundarySources,f.context),nativeFootprintBoundaries(rawFixture()));
  const fallback=exportFixture(),bytes=exportZip(rawFixture());
  let calls=0;
  for(const getter of [async()=>[],async()=>{throw Error('FOOTPRINT_GETTER_UNAVAILABLE');}]){
    const exported=await read({sys_FileManager:{getDocumentSource:async()=>fallback.source.documentSource,
      getDocumentFootprintSources:getter,getDocumentFile:async(...args)=>{calls++;assert.deepEqual(args,['footprint-boundary-read',undefined,'epro2']);
        return {size:bytes.length,arrayBuffer:async()=>bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength)};}}},fallback.context.components);
    assert.equal(sourceFootprintBoundaries(exported.footprintBoundarySources,fallback.context).ok,true);
  }
  assert.equal(calls,2);
  const badExport=await read({sys_FileManager:{getDocumentSource:async()=>f.source.documentSource,
    getDocumentFootprintSources:async()=>[],getDocumentFile:async()=>undefined}},f.context.components);
  assert.equal(badExport.footprintBoundaries.ok,false);assert.equal(badExport.footprintBoundarySources,undefined);
  const failed=await read({sys_FileManager:{getDocumentSource:async()=>{throw Error('SOURCE_UNAVAILABLE');}}},f.context.components);
  assert.equal(failed.footprintBoundaries.ok,false);assert.match(failed.footprintBoundaries.reason,/SOURCE_UNAVAILABLE/);
  const summary=summarize({...board(),footprintBoundaries:failed.footprintBoundaries});
  assert.equal(summary.footprintBoundaries.status,'NOT_VERIFIED');
  assert.ok(summary.findings.some(f=>f.kind==='FOOTPRINT_BOUNDARY_UNAVAILABLE'));
});

test('ASCII source transport preserves Chinese metadata across independently decoded text chunks',async()=>{
  const raw=rawFixture();raw.docs[0].recs[0].body.attrs.Description='x'.repeat(70000)+'\u539a\u819c\u7535\u963b';
  raw.docs[1].recs[0].body.description='\u5c01\u88c5\u677f\u6846';
  const f=exportFixture(raw);f.source.documentSource=sourceOf(raw.docs[0]);
  assert.equal(sourceFootprintBoundaries(f.source,f.context).ok,true);
  const wire=Buffer.from(JSON.stringify(f.source)),split=wire.indexOf(Buffer.from('\u819c'))+1;
  const damaged=JSON.parse(wire.subarray(0,split).toString('utf8')+wire.subarray(split).toString('utf8'));
  assert.match(damaged.documentSource,/\uFFFD/);
  assert.match(sourceFootprintBoundaries(damaged,f.context).reason,/geometry differs/);

  const text=fs.readFileSync(new URL('../../02-pcb-generator/assets/runtime/interactive/code/agent-observe.js',import.meta.url),'utf8');
  const start=text.indexOf('  out.components = components;'),end=text.indexOf('  /* 板框 */',start);
  const read=new (Object.getPrototypeOf(async function(){}).constructor)('eda','components','const out={project:{pcbUuid:"pcb"}},A={},msg=String;'+text.slice(start,end)+'return out;');
  const bytes=exportZip(raw),result=await read({sys_FileManager:{getDocumentSource:async()=>f.source.documentSource,
    getDocumentFootprintSources:async()=>[],getDocumentFile:async()=>new Blob([bytes])}},f.context.components);
  const encodedWire=Buffer.from(JSON.stringify(result.footprintBoundarySources));
  assert.ok([...encodedWire].every(b=>b<128));
  for(const size of [1,2,7,8191,32768]){
    let transported='';for(let i=0;i<encodedWire.length;i+=size)transported+=encodedWire.subarray(i,i+size).toString('utf8');
    const received=JSON.parse(transported),boundaries=sourceFootprintBoundaries(received,f.context);
    assert.equal(boundaries.ok,true,boundaries.reason);
    assert.equal(Buffer.from(received.documentSourceBase64,'base64').toString('utf8'),f.source.documentSource);
    assert.deepEqual(boundaries.items,nativeFootprintBoundaries(raw).items);
  }
  const withGetter=await read({sys_FileManager:{getDocumentSource:async()=>f.source.documentSource,
    getDocumentFootprintSources:async()=>[{footprintUuid:'fp',documentSource:sourceOf(raw.docs[1])}]}},f.context.components);
  assert.ok([...Buffer.from(JSON.stringify(withGetter.footprintBoundarySources))].every(b=>b<128));
  assert.equal(Buffer.from(withGetter.footprintBoundarySources.footprints[0].documentSourceBase64,'base64').toString('utf8'),sourceOf(raw.docs[1]));
  assert.deepEqual(sourceFootprintBoundaries(withGetter.footprintBoundarySources,f.context),nativeFootprintBoundaries(raw));
});

test('source decoding rejects malformed base64, noncanonical padding, invalid UTF-8 and conflicting dual fields',()=>{
  const encoded=()=>{
    const f=sourceFixture();
    f.source.documentSourceBase64=Buffer.from(f.source.documentSource).toString('base64');delete f.source.documentSource;
    const fp=f.source.footprints[0];fp.documentSourceBase64=Buffer.from(fp.documentSource).toString('base64');delete fp.documentSource;
    return f;
  };
  const good=encoded();assert.deepEqual(sourceFootprintBoundaries(good.source,good.context),nativeFootprintBoundaries(rawFixture()));
  for(const data of [null,{},'', 'AA','AA==\n','AA-_','AB==','/w==','wK8=','7aCA','9JCAgA==','4oI=','A'.repeat(24*1024*1024+4)]){
    const f=encoded();f.source.documentSourceBase64=data;
    assert.equal(sourceFootprintBoundaries(f.source,f.context).ok,false,'invalid encoded source must fail closed');
  }
  for(const target of ['main','footprint']){
    const f=encoded(),source=target==='main'?f.source:f.source.footprints[0];
    source.documentSource=Buffer.from(source.documentSourceBase64,'base64').toString('utf8');
    assert.equal(sourceFootprintBoundaries(f.source,f.context).ok,true);
    source.documentSource+=' ';
    const mismatch=sourceFootprintBoundaries(f.source,f.context);assert.equal(mismatch.ok,false);assert.match(mismatch.reason,/text and base64 differ/);
    source.documentSource=42;assert.equal(sourceFootprintBoundaries(f.source,f.context).ok,false);
    delete source.documentSource;source.documentSourceBase64='/w==';assert.equal(sourceFootprintBoundaries(f.source,f.context).ok,false);
  }
});

test('observer rejects invalid source types and lone surrogates before transmitting base64',async()=>{
  const text=fs.readFileSync(new URL('../../02-pcb-generator/assets/runtime/interactive/code/agent-observe.js',import.meta.url),'utf8');
  const start=text.indexOf('  out.components = components;'),end=text.indexOf('  /* 板框 */',start);
  const read=new (Object.getPrototypeOf(async function(){}).constructor)('eda','components','const out={},A={},msg=String;'+text.slice(start,end)+'return out;');
  const f=sourceFixture();
  for(const source of [undefined,{},'', '\uD800']){
    const result=await read({sys_FileManager:{getDocumentSource:async()=>source,getDocumentFootprintSources:async()=>f.source.footprints}},f.context.components);
    assert.equal(result.footprintBoundaries.ok,false);assert.equal(result.footprintBoundarySources,undefined);
  }
  const result=await read({sys_FileManager:{getDocumentSource:async()=>f.source.documentSource,
    getDocumentFootprintSources:async()=>[{footprintUuid:'fp',documentSource:'\uDFFF'}]}},f.context.components);
  assert.equal(result.footprintBoundaries.ok,false);assert.equal(result.footprintBoundarySources,undefined);
});

test('newly observed source obstacles preserve established geometry and physical receipts',()=>{
  const before=board(),after=structuredClone(before);delete before.footprintBoundaries;
  assert.equal(geometryHash(before),geometryHash(after));assert.equal(physicalHash(before),physicalHash(after));
  assert.equal(edge(checkSegment(before,line(),rules,{anchor:'none'})).status,'PASS');
  assert.equal(edge(checkSegment(after,line(),rules,{anchor:'none'})).status,'FAIL');
});

test('r487 frozen USB1 source geometry catches PC_VIN tracks and via across native and incremental checks',()=>{
  const raw=JSON.parse(fs.readFileSync(new URL('../fixtures/routing/comhub-r487-footprint-boundary.json',import.meta.url),'utf8'));
  const bounds=nativeFootprintBoundaries(raw),boundary=nativeCopperOutline(raw);
  assert.equal(bounds.ok,true,bounds.reason);assert.equal(bounds.items.length,3);
  for(const l of raw.lines)assert.equal(copperBoundaryCheck(boundary,{...l,widthMil:l.w},12,bounds).status,'FAIL');
  for(const v of raw.vias)assert.equal(copperBoundaryCheck(boundary,{...v,diameterMil:v.diameter},12,bounds).status,'FAIL');
  const native=inspectNativeRoutingQuality(raw,{edgeClearanceMil:12});assert.equal(edge(native).status,'FAIL');
  assert.equal(edge(native).violations.length,3);
  const b={...board(),outline:boundary,footprintBoundaries:bounds,lines:raw.lines.map(l=>({...l,layerId:l.layer,widthMil:l.w})),
    vias:raw.vias.map(v=>({...v,diameterMil:v.diameter,holeMil:v.holeDiameter}))};
  assert.equal(edge(inspectRoutingQuality(b,rules)).violations.length,3);
});
