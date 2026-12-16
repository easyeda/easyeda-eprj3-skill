import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {verifyRoutedSourceAdoption} from '../../02-pcb-generator/assets/runtime/interactive/routed-source-adoption.mjs';
import {copyAndIsolate} from '../../02-pcb-generator/scripts/from-project.mjs';
import {nativePcbGeometry} from '../../02-pcb-generator/assets/runtime/scripts/pcb-native-geometry.mjs';
import {sourceDigest} from '../../02-pcb-generator/assets/runtime/interactive/source-digest.mjs';
import {projectFiles} from '../../02-pcb-generator/assets/runtime/interactive/versions.mjs';
import {geometryHash} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {sha256} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import {parseJlcNetlist} from '../../02-pcb-generator/assets/runtime/workflow/lib/jlc-netlist.mjs';
import {adoptedProtectedHash,adoptedSavedIndexMatches,planAdoptedNetReplacement,adoptedReplacementReceiptState,validateAdoptedReplacementRequest} from '../../02-pcb-generator/assets/runtime/interactive/adopted-rework.mjs';
import vm from 'node:vm';
const hash=file=>sha256(fs.readFileSync(file));
const bind=file=>({path:file,sha256:hash(file)});
const write=(file,value)=>fs.writeFileSync(file,JSON.stringify(value));
const record=(type,id,body)=>JSON.stringify({type,id,ticket:1})+'||'+JSON.stringify(body)+'|';
test('adopted replacement entry requires explicit joint via identity and current revision',()=>{
 const request={net:'A',nets:['A','B'],observedRevision:7,operationId:'joint-entry',segments:[],viaIds:['via-a'],vias:[]};
 assert.deepEqual(validateAdoptedReplacementRequest(request,{revision:7}),{joint:true});
 const {viaIds,...missingViaIds}=request;
 for(const bad of [missingViaIds,{...request,extra:true},{...request,observedRevision:6},{...request,nets:['A','A']},
  {...request,nets:['B','A']},{...request,nets:['A']}])assert.throws(()=>validateAdoptedReplacementRequest(bad,{revision:7}));
 assert.throws(()=>validateAdoptedReplacementRequest(request,{revision:7,repairLoadedSource:true}));
 const single={net:'A',observedRevision:7,operationId:'single-entry',segments:[]};
 for(const variant of [single,{...single,vias:[]},{...single,lineIds:['line-a']},{...single,lineIds:['line-a'],vias:[]}])
  assert.deepEqual(validateAdoptedReplacementRequest(variant,{revision:7}),{joint:false});
});
function fixture(t,{arc=true}={}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-routed-adoption-'));
  t.after(()=>{assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir())+path.sep));fs.rmSync(root,{recursive:true,force:true});});
  const source=path.join(root,'source'),target=path.join(root,'working'),taskId='adopt-rotated-signal',fp='e'.repeat(16);
  fs.mkdirSync(path.join(source,'pcb'),{recursive:true});
  const ids={boards:'a'.repeat(16),schematics:'b'.repeat(16),sheets:'c'.repeat(16),pcbs:'d'.repeat(16)};
  const manifest={name:'source',default_sheet:ids.sheets,profile:Object.fromEntries(Object.entries(ids).map(([group,uuid])=>[group,{[uuid]:{uuid,title:group}}]))};
  const sourceProject=path.join(source,'source.eprj3');write(sourceProject,manifest);
  const refs=['Q41','P7'],nets=['CONTROL_A','RETURN_B'];
  const records=[record('DOCHEAD','',{uuid:ids.pcbs,docType:'PCB'}),
    ...[[1,'TOP'],[2,'BOTTOM']].map(([layerId,layerType])=>record('LAYER',String(layerId),{layerId,layerType,use:true})),
    ...refs.flatMap((ref,i)=>[record('COMPONENT','part-'+ref,{x:120+i*140,y:100,angle:i?180:90,layerId:1,attrs:{Designator:ref,Footprint:fp,Device:'device-'+ref,'Unique ID':'uid-'+ref}}),
      ...nets.map((net,j)=>record('PAD_NET',JSON.stringify(['PAD_NET','part-'+ref,'PAD','p'+j]),{padNet:net}))]),
    record('LINE','trace-a',{netName:nets[0],layerId:1,startX:120,startY:80,endX:180,endY:80,width:9,locked:false}),
    record('VIA','via-a',{netName:nets[0],centerX:180,centerY:80,viaDiameter:24,holeDiameter:12,locked:false}),
    ...(arc?[record('ARC','curve-a',{netName:nets[0],layerId:1,startX:180,startY:80,endX:200,endY:100,angle:90,width:9,locked:false})]:[]),
    record('DOCHEAD','',{uuid:fp,docType:'FOOTPRINT'}),
    ...[-20,20].map((centerX,i)=>record('PAD','p'+i,{num:String(i+1),centerX,centerY:0,layerId:1,padAngle:0,defaultPad:{padType:'RECT',width:18,height:24}}))];
  fs.writeFileSync(path.join(source,'pcb','PCB1.epcb2'),records.join('\n'));
  fs.writeFileSync(path.join(source,'sheet.esch2'),record('DOCHEAD','',{uuid:ids.sheets,docType:'SCH'}));
  const expectedSourceFiles=projectFiles(source),expectedSourceDigest=sourceDigest(source);
  copyAndIsolate(source,target,taskId);const targetProject=path.join(target,taskId+'.eprj3'),nativeFile=path.join(target,'pcb','PCB1.epcb2');
  const raw=nativePcbGeometry(nativeFile),doc=raw.docs.find(d=>d.docType==='PCB');
  const board={project:{pcbUuid:doc.meta.uuid,schematicUuid:JSON.parse(fs.readFileSync(targetProject)).profile.schematics[Object.keys(JSON.parse(fs.readFileSync(targetProject)).profile.schematics)[0]].uuid},
    copperLayers:2,components:doc.recs.filter(r=>r.type==='COMPONENT').map(r=>({componentId:r.id,ref:r.body.attrs.Designator,x:r.body.x,y:r.body.y,rotationDeg:r.body.angle,layerId:1,
      pads:raw.pads.filter(p=>p.ref===r.body.attrs.Designator).map(p=>({padNumber:String(p.num),net:p.net,x:p.rx,y:p.ry,w:p.hw*2,h:p.hh*2,rotationDeg:p.ang,layerId:p.layer,through:p.through}))})),
    lines:raw.lines.map(l=>({...l,layerId:l.layer,widthMil:l.w})),vias:raw.vias.map(v=>({...v,diameterMil:v.diameter,holeMil:v.holeDiameter})),pours:[],solidFills:[],
    unsupportedCopper:doc.recs.filter(r=>r.type==='ARC').map(r=>({...r.body,id:r.id,type:r.type})),
    readIntegrity:{complete:!arc,lines:{failed:0,total:1,read:1},vias:{failed:0,total:1,read:1,inventoryComplete:true},...(arc?{unsupportedCopper:{count:1}}:{})},
    drc:[{name:'Connection Error',children:[{errorType:'connection',ids:['part-P7']}]}]};
  const netlistData={version:'2.0.0',components:Object.fromEntries(refs.map(ref=>[ref,{props:{Designator:ref,DeviceName:'control',Name:'value',Footprint:fp,Device:'device-'+ref,'Unique ID':'uid-'+ref},
    pinInfoMap:Object.fromEntries(nets.map((net,i)=>[String(i+1),{number:String(i+1),net}]))}]))};
  const fresh=parseJlcNetlist(netlistData),pcbNetlist=refs.map(ref=>['[','DESIGNATOR',ref,'FOOTPRINT',fp,']'].join('\n')).join('\n')+'\n'+fresh.nets.map(n=>['(',n.name,...n.pins.map(p=>p.replace('.','-')),')'].join('\n')).join('\n');
  const cold={ok:true,taskId,projectPath:targetProject,pcbSha256:hash(nativeFile),board,geometryHash:geometryHash(board),
    coldSessionClose:{ok:true,closed:true,sessionId:'cold-verified',raw:{status:'closed',sessionId:'cold-verified'}},deliveryFiles:[bind(nativeFile),bind(targetProject)]};
  const values={coldAudit:cold,sourceContract:{components:fresh.components,nets:fresh.nets},
    netlistExports:{ok:true,project:board.project,jlcNetlist:netlistData,pcbNetlist},independentNetlist:{nets:fresh.nets},
    authorization:{approved:true,approvedBy:'agent-under-user-delegation',source:'User authorized continuing this isolated source and repairing it',taskId,sourceDigest:expectedSourceDigest,targetNativeSha256:hash(nativeFile)},
    baselineDefects:{schema:'pcb-routed-source-defects/v1',geometryHash:cold.geometryHash,defects:[{id:'gap-pair',rule:'componentGap',objects:refs,actualMil:8,requiredMil:20}]}};
  const args={taskId,sourceProject,targetProject,expectedSourceFiles,expectedSourceDigest};
  for(const [key,value]of Object.entries(values)){const file=path.join(root,key+'.json');write(file,value);args[key]=bind(file);}
  return {args,values,source,target,nativeFile,rebind(key){write(args[key].path,values[key]);args[key]=bind(args[key].path);}};
}

test('adoption preserves inventoried arcs, defects and source ownership without granting routing',t=>{
  const f=fixture(t),before=projectFiles(f.source),result=verifyRoutedSourceAdoption(f.args);
  assert.equal(result.stage,'ADOPTED_REWORK');assert.equal(result.routingAllowed,false);assert.equal(result.pcbVerified,false);assert.equal(result.inheritUndoHistory,false);
  assert.equal(result.pinChecks.status,'PASS');assert.equal(result.strictFinalNetlistChecks.NET_TOPOLOGY_READBACK.status,'NOT_VERIFIED');
  assert.deepEqual(result.copperOwnership.objects.map(x=>x.type).sort(),['ARC','LINE','VIA']);
  assert.equal(result.pending.defects[0].actualMil,8);assert.deepEqual(result.pending.nativeDrc,f.values.coldAudit.board.drc);assert.deepEqual(projectFiles(f.source),before);
});
test('complete LINE/VIA adoption is still a pending rework stage',t=>{
  const f=fixture(t,{arc:false}),result=verifyRoutedSourceAdoption(f.args);
  assert.equal(result.stage,'ADOPTED_REWORK');assert.equal(result.routingAllowed,false);assert.equal(result.pinChecks.status,'PASS');
});
test('adopted replacement refuses an owned net with vias and binds protected source records',t=>{
  const f=fixture(t),adoption=verifyRoutedSourceAdoption(f.args),raw=nativePcbGeometry(f.nativeFile);
  const net='CONTROL_A',board=f.values.coldAudit.board;
  assert.throws(()=>planAdoptedNetReplacement({board,raw,adoption,net,segments:[],circuit:{pcb:{layers:2}}}),/no net vias/);
  const before=adoptedProtectedHash(raw,net),pcb=raw.docs.find(d=>d.docType==='PCB');
  pcb.recs.find(r=>r.type==='ARC').body.angle=30;assert.equal(adoptedProtectedHash(raw,net),before);
  pcb.recs.find(r=>r.type==='COMPONENT').body.angle=270;assert.notEqual(adoptedProtectedHash(raw,net),before);
});
test('native adopted replacement stops before deletion on live identity mismatch',async()=>{
  const code=fs.readFileSync('02-pcb-generator/assets/runtime/interactive/code/agent-adopted-replace.js','utf8');let writes=0;
  const result=await vm.runInNewContext('(async()=>{'+code+'})()', {__CLI__:{args:{pcbUuid:'pcb',net:'S',objects:[{id:'missing',type:'ARC',body:{locked:false,netName:'S'}}]}},
    eda:{dmt_Project:{getCurrentProjectInfo:async()=>({data:[{pcb:{uuid:'pcb'}}]})},dmt_EditorControl:{openDocument:async()=>true},
      sys_FileManager:{getDocumentSource:async()=>record('DOCHEAD','',{docType:'PCB',uuid:'pcb'})},pcb_PrimitiveArc:{delete:async()=>{writes++;return true;}}}});
  assert.equal(result.ok,false);assert.equal(result.writeStarted,false);assert.equal(writes,0);
});
for(const changed of [false,true])test('native four-layer replacement verifies layer binding before writes: '+changed,async()=>{
 const code=fs.readFileSync('02-pcb-generator/assets/runtime/interactive/code/agent-adopted-replace.js','utf8');
 const old={id:'inner-owned',type:'LINE',body:{locked:false,netName:'BUS_A',layerId:16,startX:30,startY:40,endX:90,endY:40,width:8}};
 const execution={taskId:'inner-test',operationId:'inner-repair',requestHash:'bound',finishedPath:'inner.json'};
 const args={schema:'pcb-adopted-net-replacement/v2',pcbUuid:'pcb',net:'BUS_A',objects:[old],vias:[],
  copperLayerIds:[1,2,15,16],segments:[{net:'BUS_A',layerId:16,widthMil:8,x1:30,y1:40,x2:90,y2:40}],execution};
 let lines=['inner-owned'],writes=0;
 const source=[record('DOCHEAD','',{docType:'PCB',uuid:'pcb'}),
  ...[1,2,15,16].filter(l=>!changed||l!==16).map(layerId=>record('LAYER',String(layerId),{layerId,layerType:layerId===1?'TOP':layerId===2?'BOTTOM':'SIGNAL',use:true})),
  record('LINE',old.id,old.body)].join(String.fromCharCode(10));
 const result=await vm.runInNewContext('(async()=>{'+code+'})()',{__CLI__:{args},Blob,eda:{
  dmt_Project:{getCurrentProjectInfo:async()=>({data:[{pcb:{uuid:'pcb'}}]})},dmt_EditorControl:{openDocument:async()=>true},
  sys_FileManager:{getDocumentSource:async()=>source},sys_FileSystem:{saveFileToFileSystem:async()=>true},
  pcb_PrimitiveVia:{getAll:async()=>[]},pcb_PrimitiveLine:{getAll:async()=>lines.map(id=>({getState_PrimitiveId:()=>id})),
   delete:async ids=>{writes++;lines=lines.filter(id=>!ids.includes(id));return true;},
   create:async()=>{writes++;lines.push('inner-new');return{getState_PrimitiveId:()=> 'inner-new'};}},pcb_Document:{save:async()=>true}}});
 assert.equal(result.ok,!changed);assert.equal(result.writeStarted,!changed);assert.equal(writes,changed?0:2);
});
for(const mode of ['saved','partial','before-write'])test('native complete-net via transaction records '+mode,async()=>{
 const objects=[{id:'old-line',type:'LINE',body:{locked:false,netName:'PORT_X',layerId:1}},
  {id:'old-via',type:'VIA',body:{locked:false,netName:'PORT_X',centerX:20,centerY:30,viaDiameter:24,holeDiameter:12}}];
 const execution={taskId:'isolated-37',operationId:'repair-58',requestHash:'h',finishedPath:'receipt.json'};
 const args={schema:'pcb-adopted-net-replacement/v2',pcbUuid:'pcb',net:'PORT_X',execution,objects,
  vias:[{net:'PORT_X',x:80,y:30,diameterMil:24,holeMil:12}],segments:[{net:'PORT_X',layerId:1,x1:10,y1:30,x2:80,y2:30,widthMil:10}]};
 let lines=['old-line'],vias=['old-via'],writes=0,receipt;
 const primitive=id=>({getState_PrimitiveId:()=>id,getState_Net:()=>args.net});
 const code=fs.readFileSync('02-pcb-generator/assets/runtime/interactive/code/agent-adopted-replace.js','utf8');
 const out=await vm.runInNewContext('(async()=>{'+code+'})()', {__CLI__:{args},Blob,eda:{
  dmt_Project:{getCurrentProjectInfo:async()=>({data:[{pcb:{uuid:'pcb'}}]})},dmt_EditorControl:{openDocument:async()=>true},
  sys_FileManager:{getDocumentSource:async()=>record('DOCHEAD','',{docType:'PCB',uuid:'pcb'})+'\n'+objects.map(o=>record(o.type,o.id,mode==='before-write'?{...o.body,locked:true}:o.body)).join('\n')},
  sys_FileSystem:{saveFileToFileSystem:async(file,blob)=>{receipt=JSON.parse(await blob.text());return true;}},
  pcb_PrimitiveLine:{getAll:async()=>lines.map(primitive),delete:async ids=>{writes++;lines=lines.filter(id=>!ids.includes(id));return true;},
   create:async()=>{if(mode==='partial')throw Error('native interruption');lines.push('new-line');return primitive('new-line');}},
  pcb_PrimitiveVia:{getAll:async()=>vias.map(primitive),delete:async ids=>{writes++;vias=vias.filter(id=>!ids.includes(id));return true;},
   create:async()=>{vias.push('new-via');return primitive('new-via');}},
  pcb_Document:{save:async()=>true},
 }});
 assert.equal(receipt.finished,true);
 assert.equal(adoptedReplacementReceiptState(receipt,execution),mode==='saved'?'saved':mode==='before-write'?'not-executed':'uncertain');
 assert.equal(out.ok,mode==='saved');assert.equal(writes,mode==='before-write'?0:2);
 for(const changed of [{...receipt,finished:false},{...receipt,operationId:'other'},{...receipt,requestHash:'other'}])
  assert.equal(adoptedReplacementReceiptState(changed,execution),'uncertain');
});
for(const mode of ['saved','partial','before-write'])test('native joint-net replacement records '+mode,async()=>{
 const objects=[
  {id:'old-a-line',type:'LINE',body:{locked:false,netName:'BUS_A',layerId:1,startX:10,startY:20,endX:50,endY:20,width:8}},
  {id:'old-a-via',type:'VIA',body:{locked:false,netName:'BUS_A',centerX:50,centerY:20,viaDiameter:20,holeDiameter:12}},
  {id:'old-b-line',type:'LINE',body:{locked:false,netName:'BUS_B',layerId:1,startX:10,startY:80,endX:50,endY:80,width:8}},
  {id:'old-b-via',type:'VIA',body:{locked:false,netName:'BUS_B',centerX:50,centerY:80,viaDiameter:20,holeDiameter:12}},
 ];
 const remoteVia={id:'protected-remote-via',type:'VIA',body:{locked:false,netName:'BUS_A',centerX:40,centerY:20,viaDiameter:20,holeDiameter:12}};
 const execution={taskId:'joint-native-test',operationId:'joint-repair',requestHash:'bound',finishedPath:'joint.json'};
 const args={schema:'pcb-adopted-net-replacement/v5',pcbUuid:'pcb',net:'BUS_A',nets:['BUS_A','BUS_B'],execution,objects,
  viaIds:['old-a-via','old-b-via'],
  vias:[{net:'BUS_A',x:80,y:20,diameterMil:20,holeMil:12},{net:'BUS_B',x:80,y:80,diameterMil:20,holeMil:12}],
  segments:[{net:'BUS_A',layerId:1,x1:10,y1:20,x2:80,y2:20,widthMil:8},
   {net:'BUS_B',layerId:1,x1:10,y1:80,x2:80,y2:80,widthMil:8}]};
 let lines=['old-a-line','old-b-line'],vias=['old-a-via','old-b-via',remoteVia.id],receipt,creates=0;
 const netById=new Map([...objects.map(o=>[o.id,o.body.netName]),[remoteVia.id,remoteVia.body.netName],['new-a-line','BUS_A'],['new-b-line','BUS_B'],['new-a-via','BUS_A'],['new-b-via','BUS_B']]);
 const primitive=id=>({getState_PrimitiveId:()=>id,getState_Net:()=>netById.get(id)});
 const code=fs.readFileSync('02-pcb-generator/assets/runtime/interactive/code/agent-adopted-replace.js','utf8');
 const source=record('DOCHEAD','',{docType:'PCB',uuid:'pcb'})+'\n'+[...objects,remoteVia].map(o=>record(o.type,o.id,
  mode==='before-write'&&o.id==='old-b-line'?{...o.body,locked:true}:o.body)).join('\n');
 const out=await vm.runInNewContext('(async()=>{'+code+'})()', {__CLI__:{args},Blob,eda:{
  dmt_Project:{getCurrentProjectInfo:async()=>({data:[{pcb:{uuid:'pcb'}}]})},dmt_EditorControl:{openDocument:async()=>true},
  sys_FileManager:{getDocumentSource:async()=>source},sys_FileSystem:{saveFileToFileSystem:async(file,blob)=>{receipt=JSON.parse(await blob.text());return true;}},
  pcb_PrimitiveLine:{getAll:async()=>lines.map(primitive),delete:async ids=>{lines=lines.filter(id=>!ids.includes(id));return true;},
   create:async(net)=>{creates++;if(mode==='partial'&&creates===2)throw Error('joint interruption');const id=net==='BUS_A'?'new-a-line':'new-b-line';lines.push(id);return primitive(id);}},
  pcb_PrimitiveVia:{getAll:async()=>vias.map(primitive),delete:async ids=>{vias=vias.filter(id=>!ids.includes(id));return true;},
   create:async(net)=>{const id=net==='BUS_A'?'new-a-via':'new-b-via';vias.push(id);return primitive(id);}},
  pcb_Document:{save:async()=>true},
 }});
 assert.equal(receipt.finished,true);assert.equal(out.ok,mode==='saved',JSON.stringify({out,receipt}));
 assert.equal(out.writeStarted,mode!=='before-write',JSON.stringify({out,receipt}));
 assert(vias.includes(remoteVia.id),'Unselected same-net via must keep its native identity');
 assert.equal(adoptedReplacementReceiptState(receipt,execution),mode==='saved'?'saved':mode==='before-write'?'not-executed':'uncertain');
 if(mode==='saved'){assert.equal(receipt.removed.length,2);assert.equal(receipt.removedVias.length,2);assert.equal(receipt.created.length,2);assert.equal(receipt.createdVias.length,2);}
 else if(mode==='before-write'){assert.deepEqual(receipt.removed,[]);assert.deepEqual(receipt.removedVias,[]);}
});
for(const mode of ['saved','partial','before-write'])test('native subset retains unrelated lines and all vias during '+mode,async()=>{
 const selected={id:'patch-19',type:'LINE',body:{locked:false,netName:'RETURN_D',layerId:1}},
  protectedLine={id:'keep-27',type:'LINE',body:{locked:false,netName:'RETURN_D',layerId:2}};
 const execution={taskId:'subset-54',operationId:'patch-87',requestHash:'bound',finishedPath:'subset.json'};
 const args={schema:'pcb-adopted-net-replacement/v3',pcbUuid:'pcb',net:'RETURN_D',execution,objects:[selected],
  segments:[{net:'RETURN_D',layerId:1,x1:10,y1:30,x2:80,y2:30,widthMil:10}]};
 let lines=['patch-19','keep-27'],receipt,viaWrites=0;
 const primitive=id=>({getState_PrimitiveId:()=>id,getState_Net:()=>args.net});
 const code=fs.readFileSync('02-pcb-generator/assets/runtime/interactive/code/agent-adopted-replace.js','utf8');
 const out=await vm.runInNewContext('(async()=>{'+code+'})()', {__CLI__:{args},Blob,eda:{
  dmt_Project:{getCurrentProjectInfo:async()=>({data:[{pcb:{uuid:'pcb'}}]})},dmt_EditorControl:{openDocument:async()=>true},
  sys_FileManager:{getDocumentSource:async()=>record('DOCHEAD','',{docType:'PCB',uuid:'pcb'})+'\n'+[selected,protectedLine].map(o=>record(o.type,o.id,mode==='before-write'&&o===selected?{...o.body,locked:true}:o.body)).join('\n')},
  sys_FileSystem:{saveFileToFileSystem:async(file,blob)=>{receipt=JSON.parse(await blob.text());return true;}},
  pcb_PrimitiveLine:{getAll:async()=>lines.map(primitive),delete:async ids=>{lines=lines.filter(id=>!ids.includes(id));return true;},
   create:async()=>{if(mode==='partial')throw Error('native interruption');lines.push('new-19');return primitive('new-19');}},
  pcb_PrimitiveVia:{getAll:async()=>[primitive('fixed-via')],delete:async()=>{viaWrites++;},create:async()=>{viaWrites++;}},
  pcb_Document:{save:async()=>true},
 }});
 assert.equal(out.ok,mode==='saved');assert.equal(viaWrites,0);assert(lines.includes('keep-27'));
 assert.equal(adoptedReplacementReceiptState(receipt,execution),mode==='saved'?'saved':mode==='before-write'?'not-executed':'uncertain');
 assert.deepEqual(receipt.removed,mode==='before-write'?[]:['patch-19']);assert.deepEqual(receipt.removedVias,[]);
});
for(const mode of ['saved','partial','before-write'])test('native local via addition retains every old hole during '+mode,async()=>{
 const selected={id:'patch-51',type:'LINE',body:{locked:false,netName:'IO_RETURN',layerId:1}},protectedVia={id:'keep-hole',type:'VIA',body:{locked:false,netName:'IO_RETURN',centerX:10,centerY:30,viaDiameter:24,holeDiameter:12}};
 const execution={taskId:'local-81',operationId:'bridge-62',requestHash:'bound',finishedPath:'local.json'},args={schema:'pcb-adopted-net-replacement/v4',pcbUuid:'pcb',net:'IO_RETURN',execution,objects:[selected],vias:[{net:'IO_RETURN',x:80,y:30,diameterMil:24,holeMil:12}],segments:[{net:'IO_RETURN',layerId:1,x1:10,y1:30,x2:80,y2:30,widthMil:10}]};
 let lines=['patch-51'],holes=['keep-hole'],receipt,deletedHoles=0;const primitive=id=>({getState_PrimitiveId:()=>id,getState_Net:()=>args.net});
 const code=fs.readFileSync('02-pcb-generator/assets/runtime/interactive/code/agent-adopted-replace.js','utf8');
 const out=await vm.runInNewContext('(async()=>{'+code+'})()', {__CLI__:{args},Blob,eda:{dmt_Project:{getCurrentProjectInfo:async()=>({data:[{pcb:{uuid:'pcb'}}]})},dmt_EditorControl:{openDocument:async()=>true},
 sys_FileManager:{getDocumentSource:async()=>record('DOCHEAD','',{docType:'PCB',uuid:'pcb'})+'\n'+[selected,protectedVia].map(o=>record(o.type,o.id,mode==='before-write'&&o===selected?{...o.body,locked:true}:o.body)).join('\n')},sys_FileSystem:{saveFileToFileSystem:async(file,blob)=>{receipt=JSON.parse(await blob.text());return true;}},
 pcb_PrimitiveLine:{getAll:async()=>lines.map(primitive),delete:async ids=>{lines=lines.filter(id=>!ids.includes(id));return true;},create:async()=>{if(mode==='partial')throw Error('native interruption');lines.push('bridge-line');return primitive('bridge-line');}},
 pcb_PrimitiveVia:{getAll:async()=>holes.map(primitive),delete:async()=>{deletedHoles++;return true;},create:async()=>{holes.push('bridge-hole');return primitive('bridge-hole');}},pcb_Document:{save:async()=>true}}});
 assert.equal(out.ok,mode==='saved');assert.equal(deletedHoles,0);assert(holes.includes('keep-hole'));
 assert.deepEqual(receipt.removedVias,[]);assert.deepEqual(receipt.createdVias,mode==='before-write'?[]:['bridge-hole']);
 assert.equal(adoptedReplacementReceiptState(receipt,execution),mode==='saved'?'saved':mode==='before-write'?'not-executed':'uncertain');
});
test('adopted save metadata preserves all document identities and component fields',()=>{
 const raw={docs:[{docType:'PCB',meta:{uuid:'board-a',client:'old',updateTime:10,version:'10'},recs:[{id:'a',type:'COMPONENT',body:{angle:90}}]},
  {docType:'FOOTPRINT',meta:{uuid:'foot-a',client:'old',updateTime:5,version:'5'},recs:[]}]};
 const expected=adoptedProtectedHash(raw,'ANOTHER_SIGNAL'),saved=structuredClone(raw);
 for(const d of saved.docs){d.meta.client='native';d.meta.updateTime=20;}
 saved.docs[0].meta.version='20';assert.equal(adoptedProtectedHash(saved,'ANOTHER_SIGNAL'),expected);
 for(const mutate of [r=>r.docs[0].meta.uuid='other',r=>r.docs[1].meta.version='20',r=>r.docs[0].recs[0].body.angle=180]){
  const bad=structuredClone(saved);mutate(bad);assert.notEqual(adoptedProtectedHash(bad,'ANOTHER_SIGNAL'),expected);
 }
});
test('adopted index accepts only active PCB stamps matching saved native metadata',()=>{
 const expected={name:'work',profile:{pcbs:{pcbB:{uuid:'pcbB',version:'10',updateTime:10}},sheets:{sheetA:{version:'4'}}}},
  actual=structuredClone(expected),meta={version:'20',updateTime:20};
 Object.assign(actual.profile.pcbs.pcbB,meta);assert.equal(adoptedSavedIndexMatches(expected,actual,'pcbB',meta),true);
 for(const mutate of [r=>r.name='other',r=>r.profile.sheets.sheetA.version='20',r=>r.profile.pcbs.pcbB.uuid='other',
  r=>r.profile.pcbs.pcbB.version='21',r=>r.profile.pcbs.extra={uuid:'extra'}]){
  const bad=structuredClone(actual);mutate(bad);assert.equal(adoptedSavedIndexMatches(expected,bad,'pcbB',meta),false);
 }
});
for(const [name,change,reason]of [
  ['source bytes changed',f=>fs.appendFileSync(path.join(f.source,'sheet.esch2'),'\n'),/digest changed/],
  ['target bytes changed',f=>fs.appendFileSync(f.nativeFile,'\n'),/bytes differ/],
  ['target extra file',f=>fs.writeFileSync(path.join(f.target,'unexpected.txt'),'other'),/extra or missing/],
  ['UUID mapping changed',f=>{const m=JSON.parse(fs.readFileSync(f.args.targetProject));Object.values(m.profile.pcbs)[0].uuid='other';write(f.args.targetProject,m);},/index mapping differs/],
  ['source digest unbound',f=>f.args.expectedSourceDigest='0'.repeat(64),/digest changed/],
  ['evidence bytes changed',f=>fs.appendFileSync(f.args.coldAudit.path,'\n'),/hash binding changed/],
  ['unconfirmed cold close',f=>{f.values.coldAudit.coldSessionClose.raw.status='open';f.rebind('coldAudit');},/close is unconfirmed/],
  ['cold geometry changed',f=>{f.values.coldAudit.geometryHash='0'.repeat(64);f.rebind('coldAudit');},/geometry differs/],
  ['unbound native file',f=>{f.values.coldAudit.deliveryFiles.pop();f.rebind('coldAudit');},/post-close file binding/],
  ['missing read integrity',f=>{delete f.values.coldAudit.board.readIntegrity;f.rebind('coldAudit');},/read integrity is incomplete/],
  ['partial line inventory',f=>{f.values.coldAudit.board.readIntegrity.lines.read=0;f.rebind('coldAudit');},/read integrity is incomplete/],
  ['incomplete arc inventory',f=>{f.values.coldAudit.board.unsupportedCopper=[];f.values.coldAudit.geometryHash=geometryHash(f.values.coldAudit.board);f.rebind('coldAudit');},/inventory is incomplete/],
  ['arc angle mismatch',f=>{f.values.coldAudit.board.unsupportedCopper[0].angle=-90;f.values.coldAudit.geometryHash=geometryHash(f.values.coldAudit.board);f.rebind('coldAudit');},/inventory is incomplete/],
  ['line readback mismatch',f=>{f.values.coldAudit.board.lines[0].widthMil=8;f.values.coldAudit.geometryHash=geometryHash(f.values.coldAudit.board);f.rebind('coldAudit');},/inventory is incomplete/],
  ['via readback mismatch',f=>{f.values.coldAudit.board.vias[0].holeMil=14;f.values.coldAudit.geometryHash=geometryHash(f.values.coldAudit.board);f.rebind('coldAudit');},/inventory is incomplete/],
  ['native pad net mismatch',f=>{f.values.coldAudit.board.components[0].pads[0].net='RETURN_B';f.values.coldAudit.geometryHash=geometryHash(f.values.coldAudit.board);f.rebind('coldAudit');},/inventory is incomplete/],
  ['delegation missing',f=>{f.values.authorization.approved=false;f.rebind('authorization');},/authorization differs/],
  ['wrong adoption task',f=>{f.values.authorization.taskId='other';f.rebind('authorization');},/authorization differs/],
  ['wrong exported target',f=>{f.values.netlistExports.project={pcbUuid:'other'};f.rebind('netlistExports');},/netlist target differs/],
  ['changed source identity',f=>{f.values.sourceContract.components[0].deviceUuid='replacement';f.rebind('sourceContract');},/identity differs/],
  ['different independent netlist',f=>{f.values.independentNetlist.nets[0].pins=['Q41.1'];f.rebind('independentNetlist');},/topology differs/],
  ['unknown exported pin',f=>{f.values.netlistExports.pcbNetlist+='\n(\nOTHER\nUNKNOWN-1\n)';f.rebind('netlistExports');},/unknown or conflicting exported pin/],
  ['stale defects',f=>{f.values.baselineDefects.geometryHash='old';f.rebind('baselineDefects');},/defect geometry differs/],
  ['duplicate defect IDs',f=>{f.values.baselineDefects.defects.push({...f.values.baselineDefects.defects[0]});f.rebind('baselineDefects');},/defect identity is invalid/],
])test('adoption rejects '+name,t=>{const f=fixture(t);change(f);assert.throws(()=>verifyRoutedSourceAdoption(f.args),reason);});
