/** Convert a checked suggestion into a version-bound, one-command action without copying coordinates. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ACTION_SCHEMA, ProtocolError, sha256, stableStringify, validateActionRequest } from './protocol.mjs';
import { geometryHash, taskDirs, writeJson } from './task.mjs';
const quote=s=>"'"+String(s).replaceAll("'","''")+"'";
export function candidateAction({taskId,state,board,kind,candidate,target,firstSegment=false,operationId}) {
  if(candidate.isCurrentPosition)throw new ProtocolError('PROTOCOL_INVALID','当前位置仅作比较基线，不需要执行移动');
  if(candidate.legal===false || candidate.hardStatus==='FAIL')throw new ProtocolError('CONSTRAINT_VIOLATION','非法候选不能生成执行请求');
  let action,parameters;
  if(kind==='placement') {
    if(!target?.componentId||!target?.ref)throw new ProtocolError('TARGET_NOT_FOUND','候选缺少明确器件身份');
    /* Existing serialized components are moved (not inserted); source-first
       layout accepts only move_component for the one-record rewrite. */
    action='move_component';parameters={x:candidate.x,y:candidate.y,rotationDeg:candidate.rotationDeg??target.rotationDeg??0,
      layerId:candidate.layerId??target.layerId,unit:'mil'};
  }else if(kind==='path') {
    const segments=candidate.segments||[];
    if(!segments.length)throw new ProtocolError('PROTOCOL_INVALID','路径候选缺少导线');
    if(firstSegment||segments.length===1 && !(candidate.vias||[]).length) {
      action='create_segment';parameters={...segments[0],unit:'mil',
        ...(firstSegment&&segments.length>1?{anchorMode:'start'}:candidate.anchorMode?{anchorMode:candidate.anchorMode}:{})};
    }else{action='connect_path';parameters={net:segments[0].net,segments,
      vias:candidate.vias||[],widthMil:candidate.widthMil??segments[0].widthMil,unit:'mil'};}
  }else throw new ProtocolError('PROTOCOL_INVALID','未知候选类型');
  const req={schema:ACTION_SCHEMA,taskId,attemptId:state.attemptId,operationId:operationId||'op-'+crypto.randomBytes(12).toString('hex'),
    observedRevision:state.revision,expectedGeometryHash:geometryHash(board),action,
    ...(kind==='placement'?{target:{componentId:target.componentId,ref:target.ref}}:{}),parameters,
    intent:{reason:'算法候选 '+(candidate.id||kind)+'；等待 AI 根据规则与取舍选择执行'}};
  validateActionRequest(req);return req;
}
/** One step of a checked group plan becomes one version-bound command; nothing is batched. */
export function planStepAction({taskId,taskFile,state,board,next}) {
  if(!next?.ok||next.done||!next.step)return null;
  const req={schema:ACTION_SCHEMA,taskId,attemptId:state.attemptId,operationId:'op-plan-'+crypto.randomBytes(12).toString('hex'),
    observedRevision:state.revision,expectedGeometryHash:geometryHash(board),action:next.step.action,
    parameters:{...next.step.parameters,unit:'mil'},
    intent:{reason:'同模块预演计划 '+next.planHash.slice(0,16)+' 第 '+next.position+'/'+next.totalSteps+' 步（'+next.connection+' '+(next.stepIndex+1)+'/'+next.stepCount+'）'}};
  validateActionRequest(req);
  const dir=path.join(taskDirs(taskId).candidatesDir,'actions',crypto.randomUUID());fs.mkdirSync(dir,{recursive:true});
  const file=path.join(dir,'plan-step-'+next.position+'.json');writeJson(file,req);
  return {actionRequest:req,actionRequestFile:file,executeCommand:'node pcb-agent.mjs act --task '+quote(taskFile)+' --request '+quote(file),
    executionStatus:'NOT_EXECUTED',note:'只执行这一步；成功后用 suggest {"kind":"plan_step","plan":...} 按新 revision 取下一步'};
}
export function attachCandidateActions(result,{taskId,taskFile,state,board,kind,target}) {
  if(!result.candidates?.length)return result;
  const dir=path.join(taskDirs(taskId).candidatesDir,'actions',crypto.randomUUID());fs.mkdirSync(dir,{recursive:true});
  const command=file=>'node pcb-agent.mjs act --task '+quote(taskFile)+' --request '+quote(file);
  return {...result,candidates:result.candidates.map((candidate,index)=>{
    if(candidate.isCurrentPosition)return {...candidate,actionRequest:null,actionRequestFile:null,executeCommand:null,executionStatus:'NO_ACTION_NEEDED'};
    if(candidate.reachabilityGate?.required===true&&candidate.reachabilityGate.ok!==true)
      return {...candidate,actionRequest:null,actionRequestFile:null,executeCommand:null,executionStatus:'BLOCKED_UNREACHABLE',
        blockReason:'有限可达性探针没有开放形态，不能生成布局执行请求'};
    const req=candidateAction({taskId,state,board,kind,candidate,target}),file=path.join(dir,'candidate-'+(index+1)+'.json');
    writeJson(file,req);
    const out={...candidate,candidateId:'cand-'+sha256(stableStringify(req)).slice(0,16),actionRequest:req,
      actionRequestFile:file,executeCommand:command(file),executionStatus:'NOT_EXECUTED'};
    if(kind==='path'&&candidate.segments.length>1) {
      const first=candidateAction({taskId,state,board,kind,candidate,target,firstSegment:true}),firstFile=path.join(dir,'candidate-'+(index+1)+'-first-segment.json');
      writeJson(firstFile,first);out.firstSegment={actionRequest:first,actionRequestFile:firstFile,executeCommand:command(firstFile),
        note:'只执行第一段；成功后重新 observe，余段必须绑定新 revision，不提前假定写入结果'};
    }
    return out;
  }),executionNote:'候选未写入 PCB。AI 可选一个 executeCommand，并追加 --reason 记录取舍；任何后续动作仍重新检查版本、实际几何与规则。'};
}
