import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {sha256} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import {nativeDispatchSource,nativeDispatchHashSource} from '../../02-pcb-generator/assets/runtime/interactive/native-dispatch-hash.mjs';
import {stageNativeDispatchArgs,releaseNativeDispatchArgs,finishNativeDispatchArgs,finishedDispatchReceipt,preflightNativeDispatch}
  from '../../02-pcb-generator/assets/runtime/interactive/native-dispatch-args.mjs';
import {adoptedReplacementReceiptState} from '../../02-pcb-generator/assets/runtime/interactive/adopted-rework.mjs';

function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'native-dispatch-'));
  t.after(()=>{assert(path.resolve(root).startsWith(path.resolve(os.tmpdir())+path.sep));fs.rmSync(root,{recursive:true,force:true});});
  const projectDir=path.join(root,'project'),evidenceDir=path.join(root,'evidence');
  fs.mkdirSync(projectDir);fs.mkdirSync(evidenceDir);
  const execution={taskId:'synthetic-task',operationId:'repair-41',requestHash:'a'.repeat(64),finishedPath:path.join(evidenceDir,'finished.json')};
  const args={pcbUuid:'synthetic-pcb',execution,segments:[]};
  const options={projectDir,operationId:execution.operationId,args,evidenceFile:path.join(evidenceDir,'args.json')};
  return {root,projectDir,evidenceDir,execution,args,options,proof:stageNativeDispatchArgs(options)};
}
test('dispatch arguments are exclusively staged inside the project with an immutable evidence copy',t=>{
  const f=fixture(t);
  assert.equal(path.dirname(f.proof.path),f.projectDir);
  assert.equal(fs.readFileSync(f.proof.path,'utf8'),fs.readFileSync(f.options.evidenceFile,'utf8'));
  assert.throws(()=>stageNativeDispatchArgs({...f.options,operationId:'next-op'}),/remain/);
  assert.throws(()=>stageNativeDispatchArgs({...f.options,operationId:'../escape'}),/identity/);
  assert.equal(fs.readFileSync(f.proof.path,'utf8'),JSON.stringify(f.args,null,2));
});
for(const mode of ['absent','unfinished','wrong-task','wrong-operation','wrong-request','wrong-path'])
test('unconfirmed dispatch retains arguments: '+mode,t=>{
  const f=fixture(t),receipt={...f.execution,finished:true};
  if(mode==='unfinished')receipt.finished=false;
  for(const [name,key] of [['wrong-task','taskId'],['wrong-operation','operationId'],['wrong-request','requestHash'],['wrong-path','finishedPath']])
    if(mode===name)receipt[key]='other';
  const value=mode==='absent'?null:receipt;
  assert.equal(finishedDispatchReceipt(value,f.execution),false);
  assert.equal(finishNativeDispatchArgs(f.proof,value,f.execution).retained,true);
  assert(fs.existsSync(f.proof.path));
});
test('finished matching execution cleans only its unchanged staged arguments',t=>{
  const f=fixture(t);
  assert.equal(finishNativeDispatchArgs(f.proof,{...f.execution,finished:true},f.execution).removed,true);
  assert(!fs.existsSync(f.proof.path));assert(fs.existsSync(f.options.evidenceFile));
});
test('cleanup refuses changed bytes, redirected paths or another execution',t=>{
  const f=fixture(t);
  assert.throws(()=>releaseNativeDispatchArgs({...f.proof,path:path.join(f.evidenceDir,'other.json')}),/inside/);
  assert.throws(()=>finishNativeDispatchArgs(f.proof,{...f.execution,finished:true},{...f.execution,operationId:'other'}),/differs/);
  fs.appendFileSync(f.proof.path,' ');
  assert.throws(()=>releaseNativeDispatchArgs(f.proof),/changed/);
  assert(fs.existsSync(f.proof.path));
});
const successfulProbe=(f,mutate=()=>{})=>async(sessionId,file,{args})=>{
  assert.equal(sessionId,'session');
  assert.match(file,/finished\.json\.preflight-.*\.js$/);
  const marker={...args.execution,schema:'pcb-native-dispatch-probe/v1',nonce:args.nonce};
  fs.writeFileSync(args.probePath,JSON.stringify(marker));
  const value={ok:true,finished:true,path:args.path,nonce:args.nonce,execution:args.execution,argsText:fs.readFileSync(f.proof.path,'utf8')};
  mutate(value,args,marker);
  return {ok:true,value};
};
test('preflight proves renderer argument bytes and host-readable receipt output before dispatch',async t=>{
  const f=fixture(t),result=await preflightNativeDispatch('session',f.proof,{componentCount:2,invoke:successfulProbe(f)});
  assert.equal(result.ok,true);assert.equal(result.probeVerified,true);
  assert.equal(result.result.value.argsText,undefined);
  assert(fs.existsSync(f.proof.path));
  assert.equal(fs.readdirSync(f.evidenceDir).filter(name=>name.endsWith('.json')).join(','),'args.json');
  assert(fs.existsSync(result.code.path));
});
test('preflight timeout leaves dispatch arguments untouched and does not retry',async t=>{
  const f=fixture(t);let calls=0;
  const result=await preflightNativeDispatch('session',f.proof,{componentCount:2,invoke:async()=>{
    calls++;return {ok:false,error:{code:'REQUEST_TIMEOUT'},needsReconcile:true};
  }});
  assert.equal(result.ok,false);assert.equal(result.finished,false);assert.equal(calls,1);
  assert(fs.existsSync(f.proof.path));
});
for(const mode of ['argument-bytes','receipt-bytes','missing-receipt'])
test('preflight rejects incomplete independent evidence: '+mode,async t=>{
  const f=fixture(t);
  const invoke=successfulProbe(f,(value,args,marker)=>{
    if(mode==='argument-bytes')value.argsText+=' ';
    if(mode==='receipt-bytes')fs.writeFileSync(args.probePath,JSON.stringify({...marker,taskId:'other'}));
    if(mode==='missing-receipt')fs.unlinkSync(args.probePath);
  });
  const result=await preflightNativeDispatch('session',f.proof,{componentCount:2,invoke});
  assert.equal(result.ok,false);assert.equal(result.finished,true);
  assert.match(result.validationError,/differ|not read back/);
  assert(result.result.value);
  assert(fs.existsSync(f.proof.path));
});
test('finished failed preflight is distinguishable from an unknown timeout',async t=>{
  const f=fixture(t),result=await preflightNativeDispatch('session',f.proof,{componentCount:2,invoke:async(_id,_file,{args})=>({
    ok:true,value:{ok:false,finished:true,nonce:args.nonce,path:args.path,execution:args.execution,error:'Not ready'}
  })});
  assert.equal(result.ok,false);assert.equal(result.finished,true);
  releaseNativeDispatchArgs(f.proof);
});
for(const mode of ['ok','missing-args','wrong-project','wrong-document','unreadable-components','wrong-count','receipt-denied'])
test('native read-only preflight validates each channel: '+mode,async()=>{
  const execution={taskId:'task',operationId:'op',requestHash:'hash',finishedPath:'receipt.json'};
  const args={path:'args.json',pcbUuid:'pcb',componentCount:2,execution,nonce:'nonce',probePath:'probe.json'};
  const input={pcbUuid:'pcb',execution},text=JSON.stringify(input);let receiptWrites=0,marker;
  args.argsSha256=sha256(text);
  const code=nativeDispatchSource('02-pcb-generator/assets/runtime/interactive/code/agent-dispatch-preflight.js');
  const out=await vm.runInNewContext('(async()=>{'+code+'})()',{__CLI__:{args},Blob,eda:{
    dmt_Project:{getCurrentProjectInfo:async()=>({data:[{pcb:{uuid:mode==='wrong-project'?'other':'pcb'}}]})},
    sys_FileSystem:{readFileFromFileSystem:async()=>mode==='missing-args'?null:{size:text.length,text:async()=>text},
      saveFileToFileSystem:async(_file,blob)=>{receiptWrites++;marker=JSON.parse(await blob.text());return mode!=='receipt-denied';}},
    sys_FileManager:{getDocumentSource:async()=>JSON.stringify({type:'DOCHEAD'})+'||'
      +JSON.stringify({docType:'PCB',uuid:mode==='wrong-document'?'other':'pcb'})+'|'},
    pcb_PrimitiveComponent:{getAll:async()=>mode==='unreadable-components'?null:mode==='wrong-count'?[{}]:[{},{}]}
  }});
  assert.equal(out.ok,mode==='ok');assert.equal(out.finished,true);
  assert.equal(receiptWrites,['ok','receipt-denied'].includes(mode)?1:0);
  if(out.ok){assert.equal(out.argsText,text);assert.equal(marker.operationId,'op');}
});
for(const mode of ['missing','malformed','wrong-execution'])
test('argument failures produce a bound before-write receipt, not a message-only settlement: '+mode,async()=>{
  const execution={taskId:'task',operationId:'op',requestHash:'hash',finishedPath:'receipt.json'};
  const code=fs.readFileSync('02-pcb-generator/assets/runtime/interactive/code/agent-adopted-replace.js','utf8');
  let receipt;
  const text=mode==='malformed'?'{':JSON.stringify({execution:{...execution,operationId:'other'}});
  const out=await vm.runInNewContext('(async()=>{'+code+'})()',{__CLI__:{args:{__argsFile:'args.json',__execution:execution}},Blob,eda:{
    sys_FileSystem:{readFileFromFileSystem:async()=>mode==='missing'?null:{text:async()=>text},
      saveFileToFileSystem:async(_file,blob)=>{receipt=JSON.parse(await blob.text());return true;}}
  }});
  assert.equal(out.ok,false);assert.equal(out.writeStarted,false);
  assert.equal(adoptedReplacementReceiptState(receipt,execution),'not-executed');
});
test('receipt failure stops the native script before project access or copper mutations',async()=>{
  const code=fs.readFileSync('02-pcb-generator/assets/runtime/interactive/code/agent-adopted-replace.js','utf8');
  let accessed=0;
  await assert.rejects(vm.runInNewContext('(async()=>{'+code+'})()',{__CLI__:{args:{execution:{
    taskId:'task',operationId:'op',requestHash:'hash',finishedPath:'receipt.json'
  }}},Blob,eda:{sys_FileSystem:{saveFileToFileSystem:async()=>false},
    dmt_Project:{getCurrentProjectInfo:async()=>{accessed++;throw Error('Must not run');}}}}),/receipt write failed/i);
  assert.equal(accessed,0);
});
test('native dispatch rejects argument changes after preflight with a before-write receipt',async()=>{
  const execution={taskId:'task',operationId:'op',requestHash:'hash',finishedPath:'receipt.json'};
  const text=JSON.stringify({execution,pcbUuid:'pcb'}),changed=text+' ';let receipt,accessed=0;
  const code=nativeDispatchSource('02-pcb-generator/assets/runtime/interactive/code/agent-adopted-replace.js');
  const out=await vm.runInNewContext('(async()=>{'+code+'})()',{__CLI__:{args:{
    __argsFile:'args.json',__execution:execution,__argsSha256:sha256(text)
  }},Blob,eda:{sys_FileSystem:{
    readFileFromFileSystem:async()=>({text:async()=>changed}),
    saveFileToFileSystem:async(_file,blob)=>{receipt=JSON.parse(await blob.text());return true;}
  },dmt_Project:{getCurrentProjectInfo:async()=>{accessed++;throw Error('Must not run');}}}});
  assert.equal(out.ok,false);assert.equal(out.writeStarted,false);assert.equal(accessed,0);
  assert.match(out.error,/bytes changed/);assert.equal(adoptedReplacementReceiptState(receipt,execution),'not-executed');
});
test('pinned native SHA-256 works without Web Crypto, Node, loaders or editor globals',()=>{
  const outerWindow={sentinel:true},outerModule={exports:{sentinel:true}};
  const nativeHash=vm.runInNewContext('(function(){'+nativeDispatchHashSource()+'return nativeDispatchSha256;})()',{
    window:outerWindow,module:outerModule,process:{versions:{node:'20'}},require:()=>{throw Error('Node must not be used');}
  });
  for(const size of [0,1,3,55,56,63,64,65,1024,176651,1000000]){
    const text='a'.repeat(size);assert.equal(nativeHash(text),sha256(text),'size '+size);
  }
  for(const text of ['ASCII','中文参数','emoji😀','e\u0301',JSON.stringify({bad:'\ud800'})])
    assert.equal(nativeHash(text),sha256(text));
  assert.deepEqual(outerWindow,{sentinel:true});assert.deepEqual(outerModule,{exports:{sentinel:true}});
});

for(const mode of ['missing-args','malformed','changed-bytes','wrong-execution','wrong-project'])
test('local native dispatch fails before copper and binds its completion receipt: '+mode,async()=>{
 const execution={taskId:'task',operationId:'local-op',requestHash:'hash',dispatchId:'dispatch',finishedPath:'receipt.json'};
 const args={execution,pcbUuid:'pcb',action:'replace_copper'},original=JSON.stringify(args);let accessed=0,receipt;
 const content=mode==='malformed'?'{':mode==='changed-bytes'?original+' ':mode==='wrong-execution'
  ?JSON.stringify({...args,execution:{...execution,operationId:'other'}}):original;
 const code=nativeDispatchSource('02-pcb-generator/assets/runtime/interactive/code/agent-act.js');
 const out=await vm.runInNewContext('(async()=>{'+code+'})()',{__CLI__:{args:{__argsFile:'inside-project.json',__execution:execution,
  __argsSha256:sha256(mode==='changed-bytes'?original:content)}},Blob,eda:{
   sys_FileSystem:{readFileFromFileSystem:async()=>mode==='missing-args'?null:{text:async()=>content},
    saveFileToFileSystem:async(_file,blob)=>{receipt=JSON.parse(await blob.text());return true;}},
   dmt_Project:{getCurrentProjectInfo:async()=>{accessed++;return {data:[{pcb:{uuid:'other'}}]};}}
  }});
 assert.equal(out.ok,false);assert.equal(accessed,mode==='wrong-project'?1:0);assert.equal(receipt.finished,true);
 assert.equal(receipt.writeStarted,false);assert.equal(receipt.phase,'before-write');assert.equal(finishedDispatchReceipt(receipt,execution),true);
});

test('local native dispatch requires a writable completion channel before opening the PCB',async()=>{
 const execution={taskId:'task',operationId:'local-op',requestHash:'hash',finishedPath:'receipt.json'};
 const args={execution,pcbUuid:'pcb',action:'replace_copper'},text=JSON.stringify(args);let accessed=0;
 await assert.rejects(vm.runInNewContext('(async()=>{'+nativeDispatchSource('02-pcb-generator/assets/runtime/interactive/code/agent-act.js')+'})()',{
  __CLI__:{args:{__argsFile:'project.json',__execution:execution,__argsSha256:sha256(text)}},Blob,
  eda:{sys_FileSystem:{readFileFromFileSystem:async()=>({text:async()=>text}),saveFileToFileSystem:async()=>false},
   dmt_Project:{getCurrentProjectInfo:async()=>{accessed++;throw Error('Must not run');}}}
 }),/凭证写入失败/);assert.equal(accessed,0);
});

test('bound local replacement keeps existing vias and returns an exact finished creation inventory',async()=>{
 const execution={taskId:'task',operationId:'local-op',requestHash:'hash',dispatchId:'dispatch',finishedPath:'receipt.json'};
 const old={id:'old',net:'SIGNAL',layerId:16,x1:100,y1:100,x2:300,y2:100,widthMil:6};
 const segments=[{...old,id:undefined,x2:140,y2:140},{...old,id:undefined,x1:140,y1:140,x2:260,y2:140},
  {...old,id:undefined,x1:260,y1:140}],via={id:'keep-via'};
 const localPlan={net:'SIGNAL',beforeLines:[old],segments,protectedNetLines:[],parameters:{preserveUnselectedLines:true}};
 const args={execution,pcbUuid:'pcb',action:'replace_copper',localPlan},text=JSON.stringify(args),receipts=[];let lines=[old],serial=0;
 const wrap=l=>({getState_PrimitiveId:()=>l.id,getState_Net:()=>l.net,getState_Layer:()=>l.layerId,getState_LineWidth:()=>l.widthMil,
  getState_StartX:()=>l.x1,getState_StartY:()=>l.y1,getState_EndX:()=>l.x2,getState_EndY:()=>l.y2,getState_PrimitiveLock:()=>false});
 const out=await vm.runInNewContext('(async()=>{'+nativeDispatchSource('02-pcb-generator/assets/runtime/interactive/code/agent-act.js')+'})()',{
  __CLI__:{args:{__argsFile:'project.json',__execution:execution,__argsSha256:sha256(text)}},Blob,setTimeout:fn=>{fn();return 0;},
  eda:{sys_FileSystem:{readFileFromFileSystem:async()=>({text:async()=>text}),saveFileToFileSystem:async(_file,blob)=>{receipts.push(JSON.parse(await blob.text()));return true;}},
   dmt_Project:{getCurrentProjectInfo:async()=>({data:[{pcb:{uuid:'pcb'}}]})},dmt_EditorControl:{openDocument:async()=>{}},
   pcb_PrimitiveComponent:{getAll:async()=>[{getState_PrimitiveId:()=> 'component'}]},
   pcb_PrimitiveVia:{getAll:async()=>[{getState_PrimitiveId:()=>via.id}]},
   pcb_PrimitiveLine:{getAll:async()=>lines.map(wrap),delete:async ids=>{lines=lines.filter(l=>!ids.includes(l.id));return true;},
    create:async(net,layerId,x1,y1,x2,y2,widthMil)=>{const l={id:'new-'+serial++,net,layerId,x1,y1,x2,y2,widthMil};lines.push(l);return wrap(l);}}
  }});
 assert.equal(out.ok,true,JSON.stringify(out));assert.equal(lines.length,3);assert.equal(via.id,'keep-via');
 assert.equal(receipts[0].finished,false);assert.equal(receipts.at(-1).finished,true);assert.equal(receipts.at(-1).writeStarted,true);
 assert.equal(receipts.at(-1).created.length,3);assert.equal(finishedDispatchReceipt(receipts.at(-1),execution),true);
});

test('local executor dispatch uses the proven staged arguments and preflight before recording geometry',()=>{
 const source=fs.readFileSync('02-pcb-generator/assets/runtime/interactive/executor.mjs','utf8');
 assert.match(source,/const stagedDispatch=!!localPlan\|\|\['create_segment','create_via','connect_path'\]\.includes\(request.action\)/);
 assert.match(source,/if\(stagedDispatch\)\{[\s\S]*stageNativeDispatchArgs/);
 assert.ok(source.indexOf('const ready=await preflightNativeDispatch')<source.indexOf("kind:'geometry-dispatch'"));
 assert.match(source,/if\(!finishedDispatchReceipt\(receipt,payload.execution\)\)return endUncertain/);
 assert.match(source,/finishNativeDispatchArgs\(localDispatch,receipt,payload.execution\)/);
});

for(const action of ['create_segment','create_via','connect_path'])for(const failure of [null,'before-read','during-create'])
test('ordinary copper uses bound arguments and reports exact mutation phase: '+action+'/'+failure,async()=>{
 const execution={taskId:'task',operationId:'ordinary-op',requestHash:'hash',dispatchId:'dispatch',finishedPath:'receipt.json'};
 const segment={net:'SIGNAL',layerId:1,x1:100,y1:100,x2:120,y2:120,widthMil:6};
 const via={net:'SIGNAL',x:120,y:120,diameterMil:20,holeMil:12};
 const parameters=action==='create_segment'?segment:action==='create_via'?via:{segments:[segment],vias:[via]};
 const text=JSON.stringify({execution,pcbUuid:'pcb',action,parameters});
 let receipt,creates=0,serial=0;
 const lines=[],vias=[];
 const create=(list,kind)=>async()=>{
  creates++;if(failure==='during-create')throw Error('create interrupted');
  const item={getState_PrimitiveId:()=>kind+'-'+serial++,getState_Net:()=> 'SIGNAL'};
  list.push(item);return item;
 };
 const out=await vm.runInNewContext('(async()=>{'+nativeDispatchSource('02-pcb-generator/assets/runtime/interactive/code/agent-act.js')+'})()',{
  __CLI__:{args:{__argsFile:'inside-project.json',__execution:execution,__argsSha256:sha256(text)}},Blob,
  setTimeout:fn=>{fn();return 0;},eda:{
   sys_FileSystem:{readFileFromFileSystem:async()=>failure==='before-read'?null:{text:async()=>text},
    saveFileToFileSystem:async(_file,blob)=>{receipt=JSON.parse(await blob.text());return true;}},
   dmt_Project:{getCurrentProjectInfo:async()=>({data:[{pcb:{uuid:'pcb'}}]})},
   dmt_EditorControl:{openDocument:async()=>{}},
   pcb_PrimitiveComponent:{getAll:async()=>[{getState_PrimitiveId:()=> 'component'}]},
   pcb_PrimitiveLine:{getAll:async()=>lines,create:create(lines,'line')},
   pcb_PrimitiveVia:{getAll:async()=>vias,create:create(vias,'via')}
  }
 });
 assert.equal(out.ok,failure===null,JSON.stringify(out));
 assert.equal(finishedDispatchReceipt(receipt,execution),true);
 assert.equal(receipt.writeStarted,failure!=='before-read');
 assert.equal(creates,failure==='before-read'?0:failure==='during-create'?1:action==='connect_path'?2:1);
 if(failure==='during-create')assert.match(receipt.phase,/creating|connecting/);
 if(failure===null){assert.equal(receipt.phase,'executed');assert.equal(receipt.created.length,action==='connect_path'?2:1);}
});

test('partial ordinary path creation cannot produce a before-write completion receipt',async()=>{
 const execution={taskId:'task',operationId:'ordinary-partial',requestHash:'hash',finishedPath:'receipt.json'};
 const segment={net:'SIGNAL',layerId:1,x1:100,y1:100,x2:120,y2:120,widthMil:6};
 const args={execution,pcbUuid:'pcb',action:'connect_path',parameters:{segments:[segment,{...segment,x1:120,y1:120,x2:140,y2:120}]},
  fault:{stage:'partial-path-failure'}};
 const text=JSON.stringify(args);let receipt,created=0;
 const lines=[];
 const out=await vm.runInNewContext('(async()=>{'+nativeDispatchSource('02-pcb-generator/assets/runtime/interactive/code/agent-act.js')+'})()',{
  __CLI__:{args:{__argsFile:'inside-project.json',__execution:execution,__argsSha256:sha256(text)}},Blob,
  setTimeout:fn=>{fn();return 0;},eda:{
   sys_FileSystem:{readFileFromFileSystem:async()=>({text:async()=>text}),
    saveFileToFileSystem:async(_file,blob)=>{receipt=JSON.parse(await blob.text());return true;}},
   dmt_Project:{getCurrentProjectInfo:async()=>({data:[{pcb:{uuid:'pcb'}}]})},
   dmt_EditorControl:{openDocument:async()=>{}},
   pcb_PrimitiveComponent:{getAll:async()=>[{getState_PrimitiveId:()=> 'component'}]},
   pcb_PrimitiveVia:{getAll:async()=>[]},
   pcb_PrimitiveLine:{getAll:async()=>lines,create:async()=>{
    created++;const line={getState_PrimitiveId:()=> 'created-line',getState_Net:()=> 'SIGNAL'};lines.push(line);return line;
   }}
  }
 });
 assert.equal(out.ok,false);assert.equal(created,1);assert.equal(finishedDispatchReceipt(receipt,execution),true);
 assert.equal(receipt.writeStarted,true);assert.equal(receipt.phase,'connecting-path');assert.equal(receipt.created.length,1);
});
