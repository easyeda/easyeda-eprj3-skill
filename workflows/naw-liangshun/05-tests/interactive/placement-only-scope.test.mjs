import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {routingPermission,assertStageAllows,approveReviewedLayout} from '../../02-pcb-generator/assets/runtime/interactive/stages.mjs';
import {evaluatePcbCompletion} from '../../02-pcb-generator/assets/runtime/interactive/completion.mjs';
import {manufacturingPreflight,manufacturingStatus} from '../../02-pcb-generator/assets/runtime/interactive/manufacturing.mjs';
import {ensureTaskDirs,writeState,writeJson} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {runAgentCommand} from '../../pcb-agent.mjs';

const binding={schema:'pcb-placement-only-binding/v1',taskId:'restricted',scope:'placement-only'};
test('placement-only scope blocks all copper actions, approval and finalization even with a forged routing stage',()=>{
  for(const [state,constraints] of [
    [{bindings:{placementOnly:binding},workflow:{stage:'ROUTING',routingApproval:{approved:true}}},{}],
    [{bindings:{},workflow:{stage:'ROUTING',routingApproval:{approved:true}}},{pcb:{placementOnly:{}}}],
    [{bindings:{placementOnly:binding}},{}],
  ]){
    assert.equal(routingPermission(state,{},constraints).allowed,false);
    for(const action of ['create_segment','connect_path','create_via','plan_ground','apply_pours','finish_copper','replace_copper','apply_route','repair_ground_access','finalize'])
      assert.throws(()=>assertStageAllows(state,{action},{},constraints),e=>e.code==='CONSTRAINT_VIOLATION',action);
    assert.doesNotThrow(()=>assertStageAllows(state,{action:'move_component'},{},constraints));
    assert.throws(()=>approveReviewedLayout(state,null,{}, {approved:true},constraints),e=>e.code==='CONSTRAINT_VIOLATION');
  }
});
test('persistent or declared placement-only scope independently blocks PCB completion and manufacturing',()=>{
  for(const [state,constraints] of [[{bindings:{placementOnly:binding}},{}],[{bindings:{}},{pcb:{placementOnly:{}}}]]){
    const completed=evaluatePcbCompletion({target:'pcb',state,constraints});
    assert.equal(completed.eligible,false);
    assert.equal(completed.checks.find(c=>c.rule==='PLACEMENT_ONLY_EXCLUDED').status,'NOT_VERIFIED');
    const manufacturing=manufacturingPreflight({state,constraints});
    assert.equal(manufacturing.ok,false);
    assert.equal(manufacturing.checks.find(c=>c.rule==='PLACEMENT_ONLY_EXCLUDED').status,'NOT_VERIFIED');
    assert.equal(manufacturingStatus('unused',state,{constraints}).status,'NOT_VERIFIED');
  }
});
test('CLI denies routing approval, automatic route and branching before any native session is opened',async()=>{
  const taskId='test-placement-scope-'+process.pid,dirs=ensureTaskDirs(taskId),taskFile=path.join(dirs.base,'input.json');
  const decisionFile=path.join(dirs.base,'decision.json');
  writeJson(taskFile,{schema:'pcb-interactive-task/v1',taskId,source:dirs.base,mode:'interactive'});
  writeJson(decisionFile,{approved:true,source:'Synthetic scope rejection test'});
  writeState(taskId,{status:'READY',revision:0,bindings:{placementOnly:{...binding,taskId}}});
  try{
    for(const [command,args] of [['approve',{stage:'routing',decision:decisionFile}],['route',{}],['branch',{name:taskId+'-child'}]]){
      const result=await runAgentCommand(command,{task:taskFile,...args});
      assert.equal(result.ok,false,command);assert.equal(result.error?.code||result.code,'CONSTRAINT_VIOLATION',JSON.stringify(result));
    }
    assert.equal(fs.existsSync(path.join(dirs.base,'session.json')),false);
    const status=await runAgentCommand('status',{task:taskFile});
    assert.equal(status.finalStatus,'NOT_VERIFIED');assert.equal(status.routingAllowed,false);assert.equal(status.pcbVerified,false);
    assert.equal(status.scopeInputsCurrent,false);
  }finally{
    assert.ok(dirs.base.startsWith(path.resolve('runtime/interactive')+path.sep));
    fs.rmSync(dirs.base,{recursive:true,force:true});
  }
});
