/** Official persistent stdio transport, opt-in only. No retries and no alternate PCB executor. */
import {spawn} from 'node:child_process';
import path from 'node:path';
import {StringDecoder} from 'node:string_decoder';
import {DEFAULT_EXE,cleanEnv} from './lceda.mjs';

export async function openOfficialMcp({exe=DEFAULT_EXE,args=['--mcp','stdio'],timeoutMs=15000}={}){
  if(process.env.PCB_WORKFLOW_OFFLINE==='1'&&!(path.resolve(exe)===path.resolve(process.execPath)&&/^node(?:\.exe)?$/i.test(path.basename(exe))))
    throw Error('OFFLINE_MODE: 离线回归禁止启动EDA MCP');
  const child=spawn(exe,args,{windowsHide:true,env:cleanEnv(),stdio:['pipe','pipe','pipe']});
  let sequence=0,buffer='',stderr='',closed=false,initialized=false;const pending=new Map(),decoder=new StringDecoder('utf8');
  const rejectAll=message=>{for(const [id,p]of pending){clearTimeout(p.timer);p.reject(Object.assign(Error(message),{needsReconcile:p.mayMutate}));pending.delete(id);}};
  child.stderr.on('data',b=>{stderr=(stderr+b.toString()).slice(-8000);});
  child.on('error',e=>{closed=true;rejectAll(e.message);});
  child.on('exit',(code,signal)=>{closed=true;rejectAll('官方MCP进程退出 '+code+'/'+signal+' '+stderr.slice(-500));});
  child.stdout.on('data',b=>{
    buffer+=decoder.write(b);if(buffer.length>16*1024*1024){rejectAll('MCP响应超过上限');child.kill();return;}
    while(buffer.includes('\n')){
      const n=buffer.indexOf('\n'),line=buffer.slice(0,n).trim();buffer=buffer.slice(n+1);if(!line)continue;
      let message;try{message=JSON.parse(line);}catch{rejectAll('官方MCP返回非JSON协议行');child.kill();return;}
      const p=pending.get(message.id);if(!p)continue;
      clearTimeout(p.timer);pending.delete(message.id);
      if(message.error)p.reject(Object.assign(Error(message.error.message||'MCP请求失败'),{detail:message.error,needsReconcile:p.mayMutate}));
      else p.resolve(message.result);
    }
  });
  const request=(method,params,{mayMutate=false,timeout=timeoutMs}={})=>new Promise((resolve,reject)=>{
    if(closed)return reject(Error('MCP传输已关闭'));
    const id=++sequence,timer=setTimeout(()=>{pending.delete(id);reject(Object.assign(Error('MCP请求超时；不自动重发'),{needsReconcile:mayMutate}));},timeout);
    pending.set(id,{resolve,reject,timer,mayMutate});
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n',e=>{if(e){clearTimeout(timer);pending.delete(id);reject(Object.assign(e,{needsReconcile:mayMutate}));}});
  });
  const close=async()=>{
    if(!closed){rejectAll('MCP传输关闭，未决写请求仍须对账');child.stdin.end();await new Promise(resolve=>{const t=setTimeout(()=>{child.kill();resolve();},1500);child.once('exit',()=>{clearTimeout(t);resolve();});});}
    closed=true;return {closed:true,stderr};
  };
  try{
    const info=await request('initialize',{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'pcb-workflow',version:'1.0'}});
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');initialized=true;
    return {info,pid:child.pid,listTools:()=>request('tools/list',{}),
      callTool:(name,input,options={})=>request('tools/call',{name,arguments:input},options),close,
      diagnostics:()=>({initialized,closed,pending:pending.size,stderr})};
  }catch(e){await close();throw e;}
}

export async function openOfficialCliTransport(options={}){
  const client=await openOfficialMcp(options),inventory=await client.listTools();
  if(!['lceda-pro.help','lceda-pro.call'].every(n=>inventory.tools?.some(t=>t.name===n))){await client.close();throw Error('官方MCP缺少已核对的CLI适配工具');}
  const parse=r=>{
    const texts=r.content?.filter(c=>c.type==='text')||[];
    if(texts.length!==1)throw Error('MCP命令返回结构不明确');
    return JSON.parse(texts[0].text);
  };
  try{for(const command of ['doctor','invoke']){
    const r=parse(await client.callTool('lceda-pro.help',{path:command}));
    if(r.path!==command||command==='invoke'&&!['session','extUuid','args','codeFile','timeout'].every(k=>r.inputSchema?.properties?.[k]))
      throw Error('官方MCP命令协议与已验证适配不符');
  }}catch(e){await client.close();throw e;}
  return {info:client.info,close:client.close,execute:async(argv,{timeout=60000}={})=>{
    const command=argv[0];if(!['doctor','invoke'].includes(command))return null;
    const input={},mapping={'--session':'session','--ext-uuid':'extUuid','--code-file':'codeFile','--args':'args','--timeout':'timeout','--code':'code','--fn':'fn'};
    if(command==='doctor'&&argv.length!==1)return null;
    for(let i=1;i<argv.length;i+=2){const key=mapping[argv[i]];if(!key||argv[i+1]===undefined)return null;input[key]=argv[i+1];}
    try{
      const response=await client.callTool('lceda-pro.call',{path:command,input},{timeout,mayMutate:command==='invoke'}),body=parse(response);
      if(typeof body.ok!=='boolean')throw Error('官方命令响应缺少明确结果');
      return {ok:body.ok===true&&response.isError!==true,value:body.data,error:body.error||(!body.ok?{code:'MCP_COMMAND_FAILED',message:JSON.stringify(body)}:undefined)};
    }catch(e){return {ok:false,error:{code:/超时/.test(e.message)?'TIMEOUT':'MCP_TRANSPORT_ERROR',message:e.message},needsReconcile:command==='invoke'||e.needsReconcile===true};}
  }};
}
