#!/usr/bin/env node
/** One JSON command -> one existing workflow handler. Keeps the official MCP process warm, never plans a whole board. */
import readline from 'node:readline';
import path from 'node:path';
import {runAgentCommand} from './pcb-agent.mjs';
import {withCliTransport,normalizeCliFailure,describeError} from './02-pcb-generator/assets/runtime/workflow/lib/lceda.mjs';
import {openOfficialCliTransport} from './02-pcb-generator/assets/runtime/workflow/lib/lceda-mcp.mjs';
export function decodeSessionCommand(line,task){
  const q=JSON.parse(line);
  if(q.schema!=='pcb-interactive-command/v1'||typeof q.commandId!=='string'||!q.commandId||q.commandId.length>100
    ||typeof q.command!=='string'||!q.command||Object.keys(q).some(k=>!['schema','commandId','command','task','request','options'].includes(k)))throw Error('命令需 schema/commandId/command，可附 task/request/options');
  const args={...(q.options||{}),task:q.task||task};
  if(!args.task||typeof args.task!=='string'||q.options!==undefined&&(!q.options||typeof q.options!=='object'||Array.isArray(q.options)))throw Error('任务路径和命令选项无效');
  if(q.request!==undefined)args.request=typeof q.request==='string'?q.request:JSON.stringify(q.request);
  return {commandId:q.commandId,command:q.command,args};
}
export async function runCommandStream(input,emit,{task,run=runAgentCommand}={}){
  for await(const line of readline.createInterface({input,crlfDelay:Infinity})){
    if(!line.trim())continue;let q,decoded=false;
    try{q=decodeSessionCommand(line,task);decoded=true;const result=await run(q.command,q.args);emit({commandId:q.commandId,...result});}
    catch(e){
      const failure=normalizeCliFailure({ok:false,error:decoded?{
        code:e?.code||'EXECUTION_ERROR',...describeError(e),nextStep:'reconcile-before-retry'}:
        {code:'PROTOCOL_INVALID',message:describeError(e).message,nextStep:'adjust-command'}},{phase:decoded?'execute':'decode'});
      try{emit({commandId:q?.commandId||null,...failure});}catch(_){}
    }
  }
}
async function main(){
  const i=process.argv.indexOf('--task'),task=i>=0?process.argv[i+1]:null;
  if(!task)throw Error('用法：node pcb-agent-session.mjs --task <任务.json>；每行输入一个 pcb-interactive-command/v1 JSON');
  const send=x=>process.stdout.write(JSON.stringify(x)+'\n');
  console.log=(...xs)=>process.stderr.write(xs.join(' ')+'\n');
  const transport=await openOfficialCliTransport();
  try{send({event:'READY',transport:'official-mcp',server:transport.info});await withCliTransport(transport,()=>runCommandStream(process.stdin,send,{task}));}
  finally{await transport.close();}
}
if(process.argv[1]&&path.resolve(process.argv[1])===path.resolve(import.meta.filename))main().catch(e=>{process.stderr.write(e.message+'\n');process.exitCode=1;});
