import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {ensureTaskDirs,writeJson,writeState} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {runAgentCommand} from '../../pcb-agent.mjs';

test('CLI rejects removed, added, missing or changed bound inputs before opening a native session',async()=>{
  const taskId='test-input-bindings-'+process.pid,dirs=ensureTaskDirs(taskId);
  const taskFile=path.join(dirs.base,'input.json'),decisionFile=path.join(dirs.base,'decision.json');
  const files={netlist:path.join(dirs.base,'input.net'),constraints:path.join(dirs.base,'constraints.json')};
  const hash=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const reset=()=>{
    fs.writeFileSync(files.netlist,'independent netlist fixture');writeJson(files.constraints,{});
    return {schema:'pcb-interactive-task/v1',taskId,source:dirs.base,mode:'interactive',...files};
  };
  writeJson(decisionFile,{approved:true,source:'Synthetic input binding rejection test'});
  try{
    for(const key of ['netlist','constraints'])for(const change of ['removed-path','added-path','missing-file','changed-content']){
      const task=reset(),bindings={netlistSha256:hash(files.netlist),constraintsSha256:hash(files.constraints)};
      if(change==='removed-path')delete task[key];
      if(change==='added-path')delete bindings[key+'Sha256'];
      if(change==='missing-file')fs.unlinkSync(files[key]);
      if(change==='changed-content')fs.writeFileSync(files[key],key==='constraints'?'{"changed":true}':'changed netlist');
      writeJson(taskFile,task);writeState(taskId,{status:'READY',revision:0,bindings});
      for(const [command,args] of [
        ['approve',{stage:'routing',decision:decisionFile}],['route',{}],
        ['finalize',{target:'pcb'}],['manufacture',{}],['save',{'for-review':true}],
      ]){
        const result=await runAgentCommand(command,{task:taskFile,...args});
        assert.equal(result.ok,false,key+' '+change+' '+command);
        assert.equal(result.error?.code||result.code,'STALE_STATE',JSON.stringify(result));
      }
      assert.equal(fs.existsSync(path.join(dirs.base,'session.json')),false);
      assert.equal(fs.existsSync(path.join(dirs.evidenceDir,'manufacture.json')),false);
    }
  }finally{
    assert.ok(dirs.base.startsWith(path.resolve('runtime/interactive')+path.sep));
    fs.rmSync(dirs.base,{recursive:true,force:true});
  }
});
