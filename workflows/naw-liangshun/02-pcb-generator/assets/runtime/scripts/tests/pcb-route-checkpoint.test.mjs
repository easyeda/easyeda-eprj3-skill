import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {spawnSync}from 'node:child_process';
import {fileURLToPath}from 'node:url';

test('真实 worker 原子保存带输入和引擎绑定的非验收检查点，最终结果仍经过独立评估',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-route-checkpoint-'));
  try{
    const pad=(k,x)=>({k,ref:k.split(':')[0],num:'1',net:'DATA',x,y:80,hw:16,hh:16,ang:0,shape:'RECT',layer:1,multi:true});
    const a={pads:[pad('A:1',40),pad('B:1',180)],nets:[{name:'DATA',pins:['A:1','B:1']}],netWidths:{DATA:8},outlineSegs:[],bounds:{minX:0,minY:0,maxX:240,maxY:160},groundNet:'RETURN',groundLayer:15,copperLayers:2,octilinear:true};
    const input=path.join(dir,'args.json'),output=path.join(dir,'result.json');fs.writeFileSync(input,JSON.stringify(a));
    const r=spawnSync(process.execPath,[fileURLToPath(new URL('../pcb-route-worker.mjs',import.meta.url)),input,output],{encoding:'utf8',timeout:15000,windowsHide:true,env:{...process.env,ELECTRON_RUN_AS_NODE:'1'}});
    assert.equal(r.status,0,r.stderr);
    const c=JSON.parse(fs.readFileSync(path.join(dir,'result-checkpoint.json'))),final=JSON.parse(fs.readFileSync(output));
    const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
    assert.equal(c.inputSha256,sha(fs.readFileSync(input)));assert.equal(c.engineSha256,sha(JSON.stringify(c.dependencies)));
    assert.ok(c.dependencies.some(d=>d.name==='pcb-signal-escape.mjs'));assert.ok(c.dependencies.every(d=>/^[a-f0-9]{64}$/.test(d.sha256)));
    assert.equal(c.acceptance,'NOT_VERIFIED');assert.ok(c.lines.length>0);assert.equal(c.report.checkpoint.completedTasks,1);
    assert.equal(fs.existsSync(path.join(dir,'result-checkpoint.json.tmp')),false);assert.equal(final.report.repair.ok,true);assert.equal(final.report.acceptance.ok,true);
  }finally{
    const relative=path.relative(os.tmpdir(),path.resolve(dir));
    if(!relative.startsWith('..')&&!path.isAbsolute(relative)&&path.basename(dir).startsWith('pcb-route-checkpoint-'))fs.rmSync(dir,{recursive:true});
  }
});
