import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {openOfficialMcp,openOfficialCliTransport} from '../../02-pcb-generator/assets/runtime/workflow/lib/lceda-mcp.mjs';
import {withCliTransport,cli,describeError} from '../../02-pcb-generator/assets/runtime/workflow/lib/lceda.mjs';
import {runCommandStream,decodeSessionCommand} from '../../pcb-agent-session.mjs';
import {Readable} from 'node:stream';
test('官方stdio传输支持常驻复用、并发响应、UTF8与未知写超时，不自动重发',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-mcp-')),file=path.join(dir,'server.mjs');
 fs.writeFileSync(file,`import readline from 'node:readline';let calls=0;for await(const l of readline.createInterface({input:process.stdin})){const m=JSON.parse(l);if(!m.id)continue;
 let result=m.method==='initialize'?{protocolVersion:'2024-11-05',serverInfo:{name:'fake',version:'1'}}:m.method==='tools/list'?{tools:[{name:'echo'}]}:{calls:++calls,pid:process.pid,text:'中文'};
 if(m.params?.arguments?.hang)continue;
 const b=Buffer.from(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');for(let i=0;i<b.length;i+=3)process.stdout.write(b.subarray(i,i+3));}`);
 let client;
 try{client=await openOfficialMcp({exe:process.execPath,args:[file],timeoutMs:3000});assert.equal((await client.listTools()).tools[0].name,'echo');
  const [a,b]=await Promise.all([client.callTool('echo',{}),client.callTool('echo',{})]);assert.equal(a.pid,b.pid);assert.equal(a.text,'中文');assert.equal(b.calls,2);
  await assert.rejects(client.callTool('echo',{hang:true},{mayMutate:true,timeout:20}),e=>e.needsReconcile===true);
  const c=await client.callTool('echo',{});assert.equal(c.calls,4,'超时请求只发送过一次，未自动重发');
 }finally{if(client)await client.close();fs.rmSync(dir,{recursive:true,force:true});}
});
test('常驻命令逐条串行、原样经过任务和动作校验，不自动批量布板',async()=>{
 const base={schema:'pcb-interactive-command/v1',commandId:'1',command:'act',request:{operationId:'one',observedRevision:7}};
 assert.equal(decodeSessionCommand(JSON.stringify(base),'task.json').args.request,JSON.stringify(base.request));
 assert.throws(()=>decodeSessionCommand(JSON.stringify({...base,options:[]}),'task.json'),/选项/);
 assert.throws(()=>decodeSessionCommand(JSON.stringify({...base,skipChecks:true}),'task.json'),/命令/);
 const results=[],calls=[];let active=0;
 const input=Readable.from([JSON.stringify(base)+'\n'+JSON.stringify({...base,commandId:'2',command:'observe'})+'\n']);
 await runCommandStream(input,r=>results.push(r),{task:'task.json',run:async(command,args)=>{
  assert.equal(active++,0);calls.push({command,args});await new Promise(r=>setTimeout(r,5));active--;return {ok:true,revision:8};}});
 assert.deepEqual(calls.map(c=>c.command),['act','observe']);assert.deepEqual(results.map(r=>r.commandId),['1','2']);
});
test('结构化官方错误不会退化为 object Object 或误标超时',async()=>{
 const t={execute:async()=>({ok:false,error:{name:'ApiError',message:'source rejected',code:'SOURCE_REJECTED',detail:{field:'PAD',value:'bad'}}})};
 const r=await withCliTransport(t,()=>cli(['invoke','--session','s'],{exe:process.execPath}));
 assert.equal(r.ok,false);assert.equal(r.error.message,'source rejected');assert.equal(r.error.code,'SOURCE_REJECTED');assert.deepEqual(r.error.detail,{field:'PAD',value:'bad'});assert.notEqual(r.needsReconcile,true);
});
test('命令执行异常按执行阶段返回结构化错误，并可继续下一条命令',async()=>{
 const base={schema:'pcb-interactive-command/v1',commandId:'bad',command:'act',request:{}};const input=Readable.from([JSON.stringify(base)+'\n'+JSON.stringify({...base,commandId:'good',command:'observe'})+'\n']);const results=[];let calls=0;
 await runCommandStream(input,r=>results.push(r),{task:'task.json',run:async()=>{calls++;if(calls===1)throw {name:'ApiError',message:'write response rejected',code:'SOURCE_REJECTED',detail:{field:'x'}};return {ok:true,revision:9};}});
 assert.equal(results.length,2);assert.equal(results[0].commandId,'bad');assert.equal(results[0].phase,'execute');assert.equal(results[0].error.code,'SOURCE_REJECTED');assert.equal(results[0].error.message,'write response rejected');assert.equal(results[0].error.detail.field,'x');assert.equal(results[1].ok,true);assert.equal(results[1].commandId,'good');
});
test('CLI适配保持参数、API失败和超时语义；未知写超时不转用进程重发',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-mcp-adapter-')),file=path.join(dir,'fake.mjs');
 fs.writeFileSync(file,`import readline from 'node:readline';let calls=0;for await(const line of readline.createInterface({input:process.stdin})){const m=JSON.parse(line);if(!m.id)continue;let result;
 if(m.method==='initialize')result={protocolVersion:'2024-11-05',serverInfo:{name:'fake',version:'1'}};
 else if(m.method==='tools/list')result={tools:[{name:'lceda-pro.help'},{name:'lceda-pro.call'}]};
 else{const p=m.params.arguments;if(m.params.name==='lceda-pro.help')result={content:[{type:'text',text:JSON.stringify({path:p.path,inputSchema:{properties:{session:{},extUuid:{},args:{},codeFile:{},timeout:{}}}})}]};
 else{calls++;if(p.input?.session==='hang')continue;result={content:[{type:'text',text:JSON.stringify({ok:true,data:{ok:p.input?.session!=='api-fail',input:p.input,calls}})}]};}}
 process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');}`);
 let t;try{
  t=await openOfficialCliTransport({exe:process.execPath,args:[file],timeoutMs:3000});
  const r=await withCliTransport(t,()=>cli(['invoke','--session','s','--ext-uuid','eda','--code-file','C:/中文 path/code.js','--args','{"x":1}','--timeout','1000'],{exe:process.execPath}));
  assert.equal(r.ok,true);assert.equal(r.value.input.extUuid,'eda');assert.equal(r.value.input.codeFile,'C:/中文 path/code.js');assert.equal(r.value.input.args,'{"x":1}');
  const apiFail=await t.execute(['invoke','--session','api-fail']);assert.equal(apiFail.ok,true);assert.equal(apiFail.value.ok,false);
  const unknown=await t.execute(['invoke','--session','hang'],{timeout:20});assert.equal(unknown.ok,false);assert.equal(unknown.needsReconcile,true);assert.equal(unknown.error.code,'TIMEOUT');
  assert.equal((await t.execute(['doctor'])).value.calls,4);assert.equal(await t.execute(['session','list']),null);
 }finally{if(t)await t.close();fs.rmSync(dir,{recursive:true,force:true});}
});
