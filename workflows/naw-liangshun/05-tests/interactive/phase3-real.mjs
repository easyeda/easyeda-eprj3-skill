/** Opt-in, real official-CLI acceptance on an explicitly named isolated phase3 fixture. */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { taskDirs, readState, writeJson } from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import { nodeEnv } from '../../02-pcb-generator/assets/runtime/workflow/lib/lceda.mjs';
import { readBoard } from '../../02-pcb-generator/assets/runtime/interactive/observe.mjs';
import { buildLocalPlan } from '../../02-pcb-generator/assets/runtime/interactive/local.mjs';

const id=process.argv[2];if(!/^interactive-phase3-[a-z0-9_-]+$/.test(id))throw new Error('Explicit phase3 task ID required');
const dirs=taskDirs(id), task='tasks/agent/'+id+'.json', logs=path.join(dirs.base,'phase3-tests');
fs.mkdirSync(logs,{recursive:true});
const read=f=>JSON.parse(fs.readFileSync(f,'utf8'));
const constraints=read(path.resolve('tasks/agent',read(task).constraints));
let seq=fs.readdirSync(logs).filter(f=>f.endsWith('.log')).length;
const results=[];
async function cli(command,args=[],env={}) {
  const file=path.join(logs,String(++seq).padStart(3,'0')+'-'+command+'.log');
  const result=await new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,['pcb-agent.mjs',command,'--task',task,...args],{env:{...nodeEnv(),...env},windowsHide:true,stdio:['ignore','pipe','pipe']});
    let out='';child.stdout.on('data',b=>out+=b);child.stderr.on('data',b=>out+=b);child.on('error',reject);
    child.on('close',code=>{fs.writeFileSync(file,out);let value;try{value=JSON.parse(out.slice(out.indexOf('{\n')));}catch{}resolve({code,value});});
  });
  console.log(command,result.value?.status||result.value?.finalStatus||'',file);
  assert.ok(result.value,fs.readFileSync(file,'utf8'));return result.value;
}
function request(op,action,parameters,target) {
  const s=readState(id);return {schema:'pcb-interactive-action/v1',taskId:id,attemptId:s.attemptId,
    operationId:op,observedRevision:s.revision,action,parameters,...(target?{target}:{}),intent:{reason:'六器件独立副本的第三阶段真实验收'}};
}
async function act(req,env={}) {
  const file=path.join(logs,req.operationId+'.json');writeJson(file,req);return cli('act',['--request',file],env);
}
const accepted=r=>assert.equal(r.status,'ACCEPTED',JSON.stringify(r));
const board=async()=>{const r=await readBoard(id);assert.equal(r.ok,true,JSON.stringify(r));return r.board;};
async function localParameters() {
  const b=await board(), net='$1N1', lineIds=b.lines.filter(l=>l.net===net).map(l=>l.id);
  for (const y of [-186.8,-206.8,-176.8]) {
    const segments=[{x1:32.2,y1:-229.8,x2:32.2,y2:y},{x1:32.2,y1:y,x2:224.1,y2:y},
      {x1:224.1,y1:y,x2:224.1,y2:-229.8},{x1:253.8,y1:-174.6,x2:224.1,y2:y}]
      .map(s=>({...s,net,layerId:1,widthMil:10}));
    const P={net,lineIds,x0:20,y0:-242,x1:267,y1:-160,segments,widthMil:10,unit:'mil'};
    try{buildLocalPlan(b,constraints,P,{taskId:id,revision:readState(id).revision,owned:new Set(lineIds)});return P;}catch(e){console.log('candidate',y,e.message);}
  }
  throw new Error('No valid fixture replacement');
}
async function plan(op) {
  const P=await localParameters(), r=await act(request(op,'ripup_local',P));assert.equal(r.status,'PLANNED',JSON.stringify(r));return r;
}

if(process.argv.includes('--signals')) {
  for(const source of ['op-000001-move-R2.json','op-000004-connect-1n1.json','op-000005-connect-r2.json','op-000030-crosslayer.json','op-000031-connect-r4.json']) {
    const old=read(path.join('tasks/agent',source));accepted(await act(request('op-p3-'+old.operationId.slice(3),old.action,old.parameters,old.target)));
  }
  results.push({case:'signal-replay',ok:true,revision:readState(id).revision});
}
if(process.argv.includes('--local')) {
  const initial=await plan('op-p3-local-plan-0'), rev=readState(id).revision;
  for(const [i,stage] of ['local-after-delete','local-after-first-create'].entries()) {
    const p=i===0?initial:await plan('op-p3-local-plan-'+i);
    const config=path.join(dirs.base,'fault-injection.json');
    writeJson(config,{schema:'pcb-maintainer-fault/v1',taskId:id,enabled:true,stage,delayMs:1000});
    const r=await act(request('op-p3-local-rollback-'+i,'replace_copper',{planHash:p.planHash,unit:'mil'}),{PCB_INTERACTIVE_FAULT_CONFIG:config});
    assert.equal(r.status,'REJECTED',JSON.stringify(r));assert.equal(r.detail?.rollbackVerified,true,JSON.stringify(r));
    assert.equal(readState(id).revision,rev);
    results.push({case:stage,ok:true,revision:rev,detail:r.detail});
  }
  const stale=await act(request('op-p3-local-stale-plan','replace_copper',{planHash:initial.planHash,unit:'mil'}));
  assert.equal(stale.error?.code,'STALE_STATE');results.push({case:'stale-plan-after-compensation',ok:true});
  const P=await localParameters();
  const bad=await act(request('op-p3-local-outside','ripup_local',{...P,x1:100}));
  assert.equal(bad.error?.code,'CONSTRAINT_VIOLATION');results.push({case:'out-of-region-blocked',ok:true});
  const p=await plan('op-p3-local-plan-final'), req=request('op-p3-local-replace','replace_copper',{planHash:p.planHash,unit:'mil'});
  accepted(await act(req));assert.equal((await act(req)).status,'DEDUPLICATED');
  results.push({case:'local-replacement-and-dedup',ok:true,revision:readState(id).revision});
}
if(process.argv.includes('--ground')) {
  const p=await act(request('op-p3-ground-plan','plan_ground',{net:'GND',unit:'mil'}));assert.equal(p.status,'PLANNED',JSON.stringify(p));
  accepted(await act(request('op-p3-ground-apply','apply_pours',{planHash:p.planHash,unit:'mil'})));
  results.push({case:'ground-rebuild',ok:true,revision:readState(id).revision});
}
if(process.argv.includes('--finish')) {
  const req=request('op-p3-finish','finish_copper',{unit:'mil'}),r=await act(req);accepted(r);
  assert.equal(r.diff.nativeProof.status,'PASS');assert.equal((await act(req)).status,'DEDUPLICATED');
  results.push({case:'native-teardrop-proof-and-dedup',ok:true,revision:r.revision,proof:r.diff.nativeProof});
}
if(process.argv.includes('--final')) {
  const r=await cli('finalize');assert.equal(r.finalStatus,'PARTIAL_VERIFIED',JSON.stringify(r));
  assert.equal(r.coldOpenConsistent,true);assert.equal(r.drc.total,0);assert.equal(r.checks.TEARDROP.status,'PASS');
  assert.equal(r.checks.GROUND_POUR_CONNECTIVITY.status,'PASS');
  results.push({case:'closed-writer-cold-finalize',ok:true,revision:r.revision});
}
writeJson(path.join(logs,'results-'+Date.now()+'.json'),{ok:true,taskId:id,results});
console.log(JSON.stringify({ok:true,results},null,2));
