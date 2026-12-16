#!/usr/bin/env node
/** Portable workspace entry for terminal-capable agents. No DSH-specific API needed. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {spawn} from 'node:child_process';
import {pickPcbFile} from './02-pcb-generator/assets/runtime/workflow/stages/05-pcb.mjs';
import {verifyRequiredPcbFile} from './02-pcb-generator/assets/runtime/scripts/pcb-required-quality.mjs';
import {pcbLayoutDrcIsClean} from './02-pcb-generator/assets/runtime/workflow/lib/quality.mjs';
import {defaultOutputDir} from './02-pcb-generator/assets/runtime/workflow/config.mjs';

const root=import.meta.dirname,read=f=>JSON.parse(fs.readFileSync(f,'utf8').replace(/^\uFEFF/,''));
const sha=f=>crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const requireTrue=(ok,message)=>{if(!ok)throw new Error(message);};
const same=(a,b)=>path.resolve(a)===path.resolve(b);
export function loadTask(file){
  const taskFile=path.resolve(file),task=read(taskFile),base=path.dirname(taskFile);
  requireTrue(task && typeof task==='object' && !Array.isArray(task),'任务必须是 JSON 对象');
  const allowed=new Set(['schema','name','source','netlist','constraints','mode','layers','output','runtime']);
  requireTrue(Object.keys(task).every(k=>allowed.has(k)),'任务含未知字段；禁止混入命令或脚本');
  requireTrue(task.schema==='pcb-workflow-task/v1','需要 schema: pcb-workflow-task/v1');
  requireTrue(typeof task.name==='string' && /^[a-z0-9][a-z0-9_-]{0,79}$/.test(task.name),'name 需为新的小写英文/数字任务名（可含 - 或 _，最多80字）');
  requireTrue(['layout','route','manufacture'].includes(task.mode),'mode 必须明确为 layout / route / manufacture');
  requireTrue(task.layers===undefined || ['auto',2,4].includes(task.layers),'layers 仅支持 auto / 2 / 4');
  for(const k of ['source','netlist','constraints'])requireTrue(typeof task[k]==='string' && task[k].trim(),`缺少 ${k} 路径`);
  for(const k of ['output','runtime'])requireTrue(task[k]===undefined || typeof task[k]==='string' && task[k].trim(),`${k} 必须是非空路径`);
  const resolve=k=>path.resolve(base,task[k]);
  const plan={...task,taskFile,source:resolve('source'),netlist:resolve('netlist'),constraints:resolve('constraints'),
    output:task.output?resolve('output'):defaultOutputDir(root),runtime:task.runtime?resolve('runtime'):path.join(root,'runtime')};
  plan.evidence=path.join(plan.runtime,'evidence','from-project',plan.name);
  plan.args=['--source',plan.source,'--name',plan.name,'--netlist',plan.netlist,'--constraints',plan.constraints,
    '--output',plan.output,'--upto',plan.mode==='manufacture'?'06':'05'];
  if(plan.mode==='layout')plan.args.push('--layout-only');
  if(plan.layers!==undefined)plan.args.push('--layers',String(plan.layers));
  return plan;
}

export function taskStatus(plan){
  const receiptFile=path.join(plan.evidence,'receipt.json');
  requireTrue(fs.existsSync(receiptFile),'NOT_VERIFIED：尚无收据；运行失败时检查该名称的日志/证据，不要盲目重试');
  const r=read(receiptFile),expected=plan.mode==='layout'?'LAYOUT_VERIFIED':plan.mode==='manufacture'?'GENERATION_VERIFIED':'PCB_VERIFIED';
  requireTrue(r.status===expected,`${r.status || 'NOT_VERIFIED'}：${r.error || '收据状态与任务模式不一致'}`);
  const circuit=read(path.join(plan.evidence,'circuit.json'));
  requireTrue(circuit.name===plan.name && (circuit.pcb?.layoutOnly===true)===(plan.mode==='layout'),'电路输入与任务名称/模式不一致');
  requireTrue(typeof plan.layers!=='number' || Number(circuit.pcb?.layers)===plan.layers,'任务层数已改变，不能复用旧收据');
  const delivered=path.join(plan.output,plan.name),project=path.join(delivered,plan.name+'.eprj3');
  requireTrue(r.name===plan.name && same(r.delivered,delivered) && same(r.project,project),'收据与任务交付路径不匹配');
  requireTrue(same(r.externalNetlist?.path || '',plan.netlist) && r.externalNetlist?.sha256===sha(plan.netlist),'独立网表与本次收据不匹配');
  requireTrue(r.constraintsSha256===sha(plan.constraints),'约束文件已变化，不能复用旧收据');
  const index=fs.statSync(plan.source).isDirectory()?plan.source:path.dirname(plan.source);
  requireTrue(same(index,r.source),'源工程与收据不匹配');
  requireTrue(r.gates?.allPinsIdentical===true && r.gates?.projectConstraints?.ok===true,'缺少网表/项目约束通过证据');
  if(plan.mode==='layout'){
    const cold=read(path.join(plan.evidence,'cold-verification.json')),v=cold.value??cold,l=r.gates.layout;
    requireTrue(r.gates.mode==='layout-only'&&r.gates.routingStatus==='NOT_ROUTED'&&l?.ok===true
      &&l.trackCount===0&&l.viaCount===0&&l.pourCount===0,'缺少仅布局的实际几何/模式证据');
    requireTrue(v.ok===true&&pcbLayoutDrcIsClean(v.pcb)&&v.pcb.drcCount===r.gates.pcbDrcErrors
      &&v.pcb.trackCount===0&&v.pcb.viaCount===0,'布局冷开DRC缺失或包含非未连线问题');
  }else requireTrue(r.gates?.pcbDrcErrors===0,'缺少PCB DRC零错误证据');
  requireTrue(Array.isArray(r.files) && r.files.length>0,'缺少交付清单');
  const paths=new Set();
  for(const f of r.files){
    requireTrue(typeof f.path==='string' && !path.isAbsolute(f.path),'交付清单路径非法');
    const full=path.resolve(delivered,f.path),relative=path.relative(delivered,full);
    requireTrue(relative && !relative.startsWith('..'+path.sep) && relative!=='..' && !paths.has(full),'交付清单越界或重复');
    paths.add(full);
    requireTrue(fs.statSync(full).isFile() && fs.statSync(full).size===f.bytes && sha(full)===f.sha256,'交付文件已变化: '+f.path);
  }
  requireTrue(paths.has(project),'清单缺少工程索引');
  let requiredQuality;
  if(plan.mode!=='layout'){
    const pcbName=pickPcbFile(path.join(delivered,'pcb'),project);
    requireTrue(pcbName,'交付索引缺少活动 PCB');
    const pcb=path.join(delivered,'pcb',pcbName);
    requireTrue(paths.has(pcb),'交付清单缺少活动 PCB');
    const cold=read(path.join(plan.evidence,'cold-verification.json'));
    requiredQuality=verifyRequiredPcbFile(pcb,circuit,
      {cold:cold.value??cold,coldBinding:read(path.join(plan.evidence,'cold-artifact-binding.json'))});
    requireTrue(requiredQuality.ok,'当前必需铜箔规则复验失败: '+JSON.stringify(requiredQuality.checks.filter(c=>c.status!=='PASS')));
  }
  return {ok:true,status:r.status,project,receipt:receiptFile,filesVerified:paths.size,
    requiredQuality:requiredQuality?{ok:true,policySha256:requiredQuality.policySha256,verifierSha256:requiredQuality.verifierSha256}:undefined,
    sourceFindings:r.gates.warnings || [],pendingChecks:r.pendingChecks || [],verificationScope:r.verificationScope};
}

async function child(plan,dryRun){
  const env={...process.env,PCB_WORKFLOW_RUNTIME:plan.runtime};delete env.ELECTRON_RUN_AS_NODE;
  return await new Promise((resolve,reject)=>{
    const p=spawn(process.execPath,[path.join(root,'02-pcb-generator','scripts','from-project.mjs'),...plan.args,...(dryRun?['--dry-run']:[])],
      {cwd:root,env,stdio:'inherit',shell:false,windowsHide:true});
    p.once('error',reject);p.once('exit',(code,signal)=>resolve({code,signal}));
  });
}
export async function main(argv=process.argv.slice(2)){
  if(argv.length===1 && argv[0]==='--help'){
    console.log('node pcb-task.mjs plan|run|status --task <task.json>\n任务格式与 DSH 提示词见 DSH-START-HERE.md');return 0;
  }
  requireTrue(argv.length===3 && ['plan','run','status'].includes(argv[0]) && argv[1]==='--task','用法: node pcb-task.mjs plan|run|status --task <task.json>');
  const plan=loadTask(argv[2]);
  if(argv[0]==='status'){console.log(JSON.stringify(taskStatus(plan),null,2));return 0;}
  const result=await child(plan,argv[0]==='plan');
  requireTrue(result.code===0,`工作流退出 ${result.code ?? result.signal}；停止并保留证据，CLI 超时不表示修改已取消`);
  if(argv[0]==='run')console.log(JSON.stringify(taskStatus(plan),null,2));
  return 0;
}
if(process.argv[1] && same(process.argv[1],import.meta.filename))main().then(code=>{process.exitCode=code;}).catch(e=>{console.error(e.message);process.exitCode=1;});
