import { confirmedSessionClose } from './cold-audit.mjs';
import {verifyBoardThickness} from '../workflow/lib/board-thickness.mjs';
import {placementOnlyDeclaration,placementOnlyResult} from './placement-only.mjs';
import {diagnosticThicknessRoutingDeclaration,diagnosticThicknessInitialization} from './diagnostic-thickness-routing.mjs';

export function verifyInitializationStackup(board, setup) {
  const expected=setup?.layers, expectedIds=expected===2?[1,2]:expected===4?[1,2,15,16]:null;
  const stack=board?.nativeStackup, layers=Array.isArray(stack?.layers)?stack.layers:[];
  const copper=layers.filter(layer=>layer?.kind==='copper');
  const actualIds=copper.map(layer=>layer.layerId).sort((a,b)=>a-b);
  const readable=layers.length>0 && ['mil','mm'].includes(String(stack?.unit||'').toLowerCase())
    && Number.isFinite(stack?.totalThickness) && stack.totalThickness>0
    && copper.every(layer=>Number.isFinite(layer.thickness)&&layer.thickness>0);
  const checks=[
    {rule:'INITIALIZATION_COPPER_COUNT',status:expectedIds&&board?.copperLayers===expected?'PASS':'FAIL',expected,actual:board?.copperLayers??null},
    {rule:'INITIALIZATION_STACKUP_COPPER_IDS',status:readable&&expectedIds&&JSON.stringify(actualIds)===JSON.stringify(expectedIds)?'PASS':'FAIL',expected:expectedIds,actual:actualIds},
    ...verifyBoardThickness(setup,board).checks,
  ];
  return diagnosticThicknessInitialization(setup,placementOnlyResult(setup,{ok:checks.every(check=>check.status==='PASS'),checks,
    scope:'Native copper-layer count, physical stackup copper identities and any declared nominal thickness; no impedance or manufacturing acceptance'},board,{taskId:setup?.taskId}),board,{taskId:setup?.taskId});
}

/** Layer-count changes can leave the writer's stackup cache stale until a new renderer opens the saved project. */
export async function coldInitializationBaseline({importResult, writerSessionId, setup, closeWriter, openCold, readCold, closeCold, recoverOpenedSession}) {
  placementOnlyDeclaration(setup,{taskId:setup?.taskId});
  diagnosticThicknessRoutingDeclaration(setup,{taskId:setup?.taskId});
  if(importResult?.saved!==true || !writerSessionId)
    return {ok:false,code:'READBACK_MISMATCH',message:'初始化保存或写会话身份尚未确认，禁止建立冷开基线'};
  let writerClose;
  try {writerClose=await closeWriter();}
  catch(error){writerClose={ok:false,message:String(error?.message||error)};}
  if(!confirmedSessionClose(writerClose,writerSessionId))
    return {ok:false,code:'RECOVERY_REQUIRED',message:'初始化writer关闭未被原生确认，禁止冷开',writerSessionClose:writerClose};
  let opened, result;
  try {
    opened=await openCold();
    if(opened?.ok!==true || !opened.sessionId)
      result={ok:false,code:'SESSION_LOST',message:'初始化冷开未就绪',detail:opened};
    else if(opened.reused || opened.sessionId===writerSessionId)
      result={ok:false,code:'READBACK_MISMATCH',message:'初始化基线必须来自新会话，禁止复用writer'};
    else {
      const read=await readCold(opened);
      if(read?.ok!==true || read.board?.readIntegrity?.complete!==true)
        result={ok:false,code:'READBACK_MISMATCH',message:'初始化冷开几何读取不完整',detail:read};
      else if(!Array.isArray(read.board.components) || !Number.isInteger(importResult.componentCount)
        || importResult.componentCount<=0 || read.board.components.length!==importResult.componentCount)
        result={ok:false,code:'READBACK_MISMATCH',message:'初始化冷开器件数量与已保存导入结果不符'};
      else {
        const stackupCheck=verifyInitializationStackup(read.board,setup);
        result=stackupCheck.ok?{ok:true,board:read.board,stackupCheck,
          ...(stackupCheck.placementOnly?{placementOnly:stackupCheck.placementOnly,scopeStatus:stackupCheck.scopeStatus,
            strictOk:stackupCheck.strictOk,deferredChecks:stackupCheck.deferredChecks}:{}),
          ...(stackupCheck.diagnosticThicknessRouting?{diagnosticThicknessRouting:stackupCheck.diagnosticThicknessRouting,scopeStatus:stackupCheck.scopeStatus,
            strictOk:stackupCheck.strictOk,deferredChecks:stackupCheck.deferredChecks,pcbVerified:false,manufacturingAllowed:false}:{})}
          :{ok:false,code:'READBACK_MISMATCH',message:'初始化冷开铜层、实际叠层或声明的名义板厚未通过',stackupCheck};
      }
    }
  } catch(error) {
    result={ok:false,code:'READBACK_MISMATCH',message:'初始化冷开失败: '+String(error?.message||error)};
  }
  const proof={writerSessionClose:writerClose,coldOpen:opened||null};
  if(result.ok)return {...result,...proof,sessionId:opened.sessionId};
  if(!opened?.sessionId && recoverOpenedSession) {
    try {const current=await recoverOpenedSession();if(current?.sessionId!==writerSessionId&&!current?.closedAt)opened=current;}
    catch { /* The failed open remains a failure when its session cannot be recovered. */ }
  }
  if(opened?.sessionId && opened.sessionId!==writerSessionId && !opened.reused) {
    let closed;
    try {closed=await closeCold(opened);}
    catch(error){closed={ok:false,message:String(error?.message||error)};}
    if(!confirmedSessionClose(closed,opened.sessionId))return {ok:false,code:'RECOVERY_REQUIRED',
      message:'初始化失败后的冷开会话关闭未确认',...proof,coldSessionClose:closed,auditFailure:result};
    return {...result,...proof,coldSessionClose:closed};
  }
  return {...result,...proof};
}
