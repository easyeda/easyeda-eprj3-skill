import fs from 'node:fs';
import path from 'node:path';
import {copyAndIsolate,resolveProjectSource} from '../../02-pcb-generator/scripts/from-project.mjs';
import {sourceDigest} from '../../02-pcb-generator/assets/runtime/interactive/source-digest.mjs';
import {geometryHash,physicalHash} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {sha256} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import {readBoardSession} from '../../02-pcb-generator/assets/runtime/interactive/observe.mjs';
import {readNativeBoardFile,selectNativeFile} from '../../02-pcb-generator/assets/runtime/interactive/finishing.mjs';
import {waitForProjectReady} from '../../02-pcb-generator/assets/runtime/interactive/session.mjs';
import {stageNativeDispatchArgs,preflightNativeDispatch,finishNativeDispatchArgs} from '../../02-pcb-generator/assets/runtime/interactive/native-dispatch-args.mjs';
import {writeNativeDispatchScript} from '../../02-pcb-generator/assets/runtime/interactive/native-dispatch-hash.mjs';
import {adoptedReplacementReceiptState,adoptedBeforeWriteUnchanged} from '../../02-pcb-generator/assets/runtime/interactive/adopted-rework.mjs';
import {openSession,closeSession,invokeFile,withCliTransport} from '../../02-pcb-generator/assets/runtime/workflow/lib/lceda.mjs';
import {openOfficialCliTransport} from '../../02-pcb-generator/assets/runtime/workflow/lib/lceda-mcp.mjs';

const sourceArg=process.argv.indexOf('--source'),outputArg=process.argv.indexOf('--output-root');
if(sourceArg<0||outputArg<0)throw Error('Explicit --source and --output-root are required; this probe never writes the supplied project');
const source=resolveProjectSource(path.resolve(process.argv[sourceArg+1]));
const outputRoot=path.resolve(process.argv[outputArg+1]);
const stamp=Date.now(),id='native-dispatch-reliability-'+stamp,dir=path.join(outputRoot,id);
const evidenceDir=path.resolve('runtime/evidence',id);
fs.mkdirSync(evidenceDir,{recursive:true});
const evidenceFile=path.join(evidenceDir,'native-smoke.json'),parentDigest=sourceDigest(source.dir);
const write=value=>fs.writeFileSync(evidenceFile,JSON.stringify(value,null,2));
const need=(value,message)=>{if(!value)throw Error(message);};
const copied=copyAndIsolate(source.dir,dir,id),target=resolveProjectSource(dir);
const pcbUuid=Object.values(target.manifest.profile.pcbs)[0].uuid;
const pcbFile=selectNativeFile(path.join(dir,'pcb'),pcbUuid);
const result={schema:'pcb-native-dispatch-smoke/v1',source:source.index,project:target.index,evidenceFile,
  scope:'No PCB geometry or source mutation; isolated project plus read-only probes and a deliberately blocked before-write dispatch',
  sourceDigestBefore:parentDigest,isolation:copied.proof};
let sessionId,tr,staged,execution,receipt;
try{
 tr=await openOfficialCliTransport();
 await withCliTransport(tr,async()=>{
  sessionId=await openSession(target.index,{headless:false,timeout:90000});
  need(sessionId,'Could not open isolated native probe project');
  result.readiness=await waitForProjectReady(sessionId,{timeoutMs:60000});
  need(result.readiness.ok&&result.readiness.readyProbeVersion===2,'PCB objects are not ready');
  const before=await readBoardSession(sessionId);
  need(before.ok&&before.board.readIntegrity?.complete,'Initial isolated board read is incomplete');
  const beforeNative=readNativeBoardFile(pcbFile,before.board).raw;
  result.before={geometryHash:geometryHash(before.board),physicalHash:physicalHash(before.board,{nativePrecision:true,canonicalAngles:true}),
   nativeSha256:sha256(fs.readFileSync(pcbFile)),components:before.board.components.length};
  execution={taskId:id,operationId:'blocked-before-write-'+stamp,requestHash:sha256('native-read-only-probe-'+stamp),
   finishedPath:path.join(evidenceDir,'finished.json')};
  staged=stageNativeDispatchArgs({projectDir:dir,operationId:execution.operationId,
   args:{pcbUuid,execution,segments:[],objects:[]},evidenceFile:path.join(evidenceDir,'args.json')});
  result.preflight=await preflightNativeDispatch(sessionId,staged,{componentCount:before.board.components.length});
  need(result.preflight.ok,'Native argument or receipt channel preflight failed');
  const nativeCode=writeNativeDispatchScript(path.resolve('02-pcb-generator/assets/runtime/interactive/code/agent-adopted-replace.js'),
   path.join(evidenceDir,'blocked-native.js'));
  const dispatched=await invokeFile(sessionId,nativeCode.path,{
   args:{__argsFile:staged.path.split(path.sep).join('/'),__execution:execution,__argsSha256:'0'.repeat(64)},
   timeoutMs:30000,label:'native-reliability/intentional-before-write-failure'
  });
  receipt=fs.existsSync(execution.finishedPath)?JSON.parse(fs.readFileSync(execution.finishedPath,'utf8')):null;
  result.failureProbe={dispatched,receipt,state:adoptedReplacementReceiptState(receipt,execution)};
  need(dispatched.ok&&dispatched.value?.writeStarted===false&&receipt?.error==='Dispatch argument bytes changed after preflight'
   &&result.failureProbe.state==='not-executed','Blocked dispatch lacks a matching before-write completion receipt');
  result.cleanup=finishNativeDispatchArgs(staged,receipt,execution);
  const after=await readBoardSession(sessionId);
  need(after.ok&&after.board.readIntegrity?.complete,'Final isolated board read is incomplete');
  const afterNative=readNativeBoardFile(pcbFile,after.board).raw;
  result.geometryUnchanged=adoptedBeforeWriteUnchanged({before:before.board,after:after.board,beforeRaw:beforeNative,afterRaw:afterNative});
  need(result.geometryUnchanged,'Read-only smoke probe changed PCB geometry or source');
  result.after={geometryHash:geometryHash(after.board),physicalHash:physicalHash(after.board,{nativePrecision:true,canonicalAngles:true}),
   nativeSha256:sha256(fs.readFileSync(pcbFile))};
  result.ok=true;
 });
}catch(error){result.ok=false;result.error=String(error.message||error);}
finally{
 if(sessionId){
  try{result.closed=await closeSession(sessionId,{destroy:true,timeout:60000});}
  catch(error){result.closed={ok:false,error:String(error.message||error)};}
  if(!result.closed.ok){result.ok=false;result.error??='Native probe session close failed';}
 }
 if(tr)await tr.close();
 result.sourceDigestAfter=sourceDigest(source.dir);
 result.sourceUnchanged=result.sourceDigestBefore===result.sourceDigestAfter;
 if(!result.sourceUnchanged){result.ok=false;result.error??='Original source project changed during the probe';}
 result.stagedArgumentsRetained=!!staged&&fs.existsSync(staged.path);
 write(result);
}
console.log(JSON.stringify({ok:result.ok,evidenceFile,project:target.index,readiness:result.readiness?.ok,
 preflight:result.preflight?.ok,beforeWriteReceipt:result.failureProbe?.state,geometryUnchanged:result.geometryUnchanged,
 sourceUnchanged:result.sourceUnchanged,closed:result.closed?.ok,stagedArgumentsRetained:result.stagedArgumentsRetained,error:result.error},null,2));
if(!result.ok)process.exitCode=1;
