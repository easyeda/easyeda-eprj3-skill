import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {loadTask,taskStatus} from '../../../../../pcb-task.mjs';

function fixture(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pcb task 中文 '));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  fs.mkdirSync(path.join(dir,'source'));fs.writeFileSync(path.join(dir,'external.net'),'test-netlist');fs.writeFileSync(path.join(dir,'constraints.json'),'{}');
  const task={schema:'pcb-workflow-task/v1',name:'new-board-01',source:'source',netlist:'external.net',constraints:'constraints.json',mode:'layout',output:'delivery',runtime:'runtime'};
  const file=path.join(dir,'task.json'),save=()=>fs.writeFileSync(file,JSON.stringify(task));save();
  return {dir,task,file,save};
}
test('工作区入口保留空格/中文路径，以任务文件目录解析路径，计划不创建运行目录',t=>{
  const f=fixture(t),p=loadTask(f.file);assert.equal(p.source,path.join(f.dir,'source'));
  assert.ok(p.args.includes('--layout-only'));assert.equal(p.args[p.args.indexOf('--upto')+1],'05');
  assert.equal(fs.existsSync(p.runtime),false);
  f.task.mode='manufacture';f.task.layers=4;f.save();const m=loadTask(f.file);
  assert.equal(m.args.includes('--layout-only'),false);assert.equal(m.args[m.args.indexOf('--upto')+1],'06');
});
test('未知字段/注入式任务名/缺模式/缺网表/不支持层数在调用EDA前拒绝',t=>{
  const f=fixture(t),original={...f.task};
  for(const change of [{command:'echo bypass'},{name:'a;echo bypass'},{mode:undefined},{netlist:undefined},{layers:6}]){
    Object.keys(f.task).forEach(k=>delete f.task[k]);Object.assign(f.task,original,change);f.save();assert.throws(()=>loadTask(f.file));
  }
});
test('不存在/失败的收据不能被status当成成功，不能把布局状态冒充布线状态',t=>{
  const f=fixture(t),p=loadTask(f.file);assert.throws(()=>taskStatus(p),/NOT_VERIFIED/);
  fs.mkdirSync(p.evidence,{recursive:true});fs.writeFileSync(path.join(p.evidence,'receipt.json'),JSON.stringify({status:'FAILED',error:'route stopped'}));
  assert.throws(()=>taskStatus(p),/route stopped/);
  f.task.mode='route';f.save();fs.writeFileSync(path.join(p.evidence,'receipt.json'),JSON.stringify({status:'LAYOUT_VERIFIED'}));
  assert.throws(()=>taskStatus(loadTask(f.file)),/状态/);
});
test('status重算交付文件哈希并核对输入，文件被改动后不能复用绿灯',t=>{
  const f=fixture(t),p=loadTask(f.file),delivered=path.join(p.output,p.name),project=path.join(delivered,p.name+'.eprj3');
  fs.mkdirSync(delivered,{recursive:true});fs.writeFileSync(project,'project');fs.mkdirSync(p.evidence,{recursive:true});
  fs.writeFileSync(path.join(p.evidence,'circuit.json'),JSON.stringify({name:p.name,pcb:{layoutOnly:true,layers:2}}));
  const sha=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const r={name:p.name,status:'LAYOUT_VERIFIED',delivered,project,source:p.source,externalNetlist:{path:p.netlist,sha256:sha(p.netlist)},
    constraintsSha256:sha(p.constraints),gates:{allPinsIdentical:true,pcbDrcErrors:1,projectConstraints:{ok:true},mode:'layout-only',routingStatus:'NOT_ROUTED',layout:{ok:true,trackCount:0,viaCount:0,pourCount:0}},
    files:[{path:p.name+'.eprj3',bytes:7,sha256:sha(project)}]};
  const cold={ok:true,pcb:{trackCount:0,viaCount:0,drcPassed:false,drcCount:1,drcEntries:1,drcViolations:[JSON.stringify({name:'Connection Error',list:[{errorType:'No Connection'}]})]}};
  const coldFile=path.join(p.evidence,'cold-verification.json');fs.writeFileSync(coldFile,JSON.stringify(cold));
  fs.writeFileSync(path.join(p.evidence,'receipt.json'),JSON.stringify(r));assert.equal(taskStatus(p).ok,true);
  fs.writeFileSync(coldFile,JSON.stringify({...cold,pcb:{...cold.pcb,drcViolations:[JSON.stringify({name:'Connection Error',list:[{errorType:'Safe Spacing'}]})]}}));
  assert.throws(()=>taskStatus(p),/非未连线/);fs.writeFileSync(coldFile,JSON.stringify(cold));
  assert.throws(()=>taskStatus({...p,layers:4}),/层数已改变/);
  fs.writeFileSync(project,'changed');assert.throws(()=>taskStatus(p),/交付文件已变化/);
  fs.writeFileSync(project,'project');fs.writeFileSync(p.constraints,'{"layers":4}');assert.throws(()=>taskStatus(p),/约束文件已变化/);
});
