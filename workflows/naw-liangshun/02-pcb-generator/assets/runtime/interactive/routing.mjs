/** Bounded route planning and closed-writer exact copper application inside the interactive journal. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { projectPlan } from '../workflow/lib/project-plan.mjs';
import { bindRequiredNetRoles } from '../scripts/pcb-required-quality.mjs';
import { planPlacementEscapes } from '../scripts/pcb-placement-escapes.mjs';
import { routeHybrid } from '../scripts/pcb-hybrid-route.mjs';
import { createFreeroutingSolver } from '../scripts/pcb-freerouting-runner.mjs';
import { assessRoute } from '../scripts/pcb-route-repair.mjs';
import { patchClosedExactCopper } from '../scripts/pcb-native-exact-copper.mjs';
import { nativePcbGeometry } from '../scripts/pcb-native-geometry.mjs';
import { pcbRules } from '../scripts/pcb-rules.mjs';
import { ProtocolError, sha256, stableStringify } from './protocol.mjs';
import { coveredLine } from './copper-proof.mjs';
import { assertNoPendingWrites, assertRevision, assertWritable, requireState, physicalHash, geometryHash,
  taskDirs, writeJson, appendOperation, readOperations } from './task.mjs';
import { withWriterLease, closeWriterSession, openWriterSession } from './session.mjs';
import { readBoard } from './observe.mjs';
import { projectCircuit, verifyProjectNative } from './layout.mjs';
import { readBoundNative, nativeFile, saveForFinishing } from './finishing.mjs';

const fail=m=>{throw new ProtocolError('CONSTRAINT_VIOLATION',m);};
const json=x=>JSON.parse(JSON.stringify(x));
const round=x=>Math.round(x*10000)/10000;
const shaFile=f=>sha256(fs.readFileSync(f));
function engineHash(){
  const base=path.join(import.meta.dirname,'..','scripts');
  return sha256(stableStringify(fs.readdirSync(base).filter(n=>n.endsWith('.mjs')).sort().map(n=>[n,shaFile(path.join(base,n))])));
}
export function routingInput(raw,circuit,{routeViasOnly=false}={}) {
  if(raw.lines.length||(!routeViasOnly&&raw.vias.length)||raw.pours.length||raw.solidFills.length)fail('初版整板路径规划只支持尚无铜箔的实际布局');
  const plan=projectPlan(circuit,{geometry:raw}),bound=bindRequiredNetRoles(raw,circuit);
  if(!plan.ok||!bound.ok)fail('项目规则或网络角色不能绑定到实际焊盘');
  if(plan.differentialPairs.length||plan.equalLengthGroups.length)fail('混合规划尚不支持声明的差分或等长任务，不能退化为普通信号');
  const grounds=bound.contract.ground.nets;
  if(grounds.length!==1||circuit.pcb.gndByPour!==true)fail('本轮整板交互规划只开放明确单地网的铺铜工程');
  const byNet=new Map();
  for(const p of raw.pads)if(p.net&&!grounds.includes(p.net)){
    if(!byNet.has(p.net))byNet.set(p.net,[]);byNet.get(p.net).push(p.k);
  }
  const signalNets=[...byNet].map(([name,pins])=>({name,pins})),nets=[...grounds.map(name=>({name,pins:[]})),...signalNets];
  const numbers=circuit.pcb.outline?.filter(Number.isFinite);
  if(!numbers?.length)fail('整板路径规划要求显式矩形板框');
  const xs=numbers.filter((_,i)=>i%2===0),ys=numbers.filter((_,i)=>i%2===1);
  const outlineSegs=Array.from({length:numbers.length/2-1},(_,i)=>({x1:numbers[i*2],y1:numbers[i*2+1],x2:numbers[i*2+2],y2:numbers[i*2+3]}));
  const prepared=planPlacementEscapes(raw,circuit);if(!prepared.ok)fail('信号与地接入空间不能合法预留：'+stableStringify(prepared.report));
  return json({pads:raw.pads.map(p=>({...p,x:p.rx??p.x,y:p.ry??p.y})),nets,signalNets,outlineSegs,
    bounds:{minX:Math.min(...xs),maxX:Math.max(...xs),minY:Math.min(...ys),maxY:Math.max(...ys)},reserved:[],protectedNets:[],
    netWidths:Object.fromEntries(nets.map(n=>[n.name,bound.contract.routeWidths[n.name]])),
    neckExceptions:Object.fromEntries(bound.contract.powerNets.filter(p=>p.neckExceptions?.length).map(p=>[p.name,p.neckExceptions])),
    gridMil:circuit.pcb.routeGridMil??1,dpPairs:[],groundLayer:15,groundNet:grounds[0],octilinear:true,copperLayers:raw.copperLayers.length,
    repair:circuit.pcb.routeRepair,priorityNets:bound.contract.powerNets.map(n=>n.name),signalFanout:circuit.pcb.signalFanout,
    fanoutPlan:prepared.report.outwardFanout,groundAccess:circuit.pcb.groundAccess,groundAccessPlan:prepared.report.groundAccess});
}
export async function planRouteAction(taskId,request,constraints) {
  return withWriterLease(taskId,async()=>{
    const state=requireState(taskId);assertWritable(taskId,state);assertNoPendingWrites(taskId);assertRevision(state,request.observedRevision);
    const r=await readBoard(taskId);if(!r.ok)return r;
    if(geometryHash(r.board)!==state.geometryHash)throw new ProtocolError('STALE_STATE','实际板未登记');
    await saveForFinishing(taskId);
    const layout=verifyProjectNative(taskId,r.board,constraints);if(layout.status!=='PASS')fail('布线前项目布局约束未通过：'+stableStringify(layout));
    const {raw}=readBoundNative(taskId,r.board),args=routingInput(raw,projectCircuit(taskId,constraints),{routeViasOnly:request.parameters.resumeViasOnly===true}),P=request.parameters;
    if(P.deferGroundToPour===true){args.groundAccess=false;args.groundAccessPlan={enabled:false};}
    if(P.resumeViasOnly===true){args.initialCopper={lines:[],vias:raw.vias.map(v=>({net:v.net,x:v.x,y:v.y,diameter:v.diameterMil??v.diameter,holeDiameter:v.holeMil??v.holeDiameter}))};}
    const dir=path.join(taskDirs(taskId).evidenceDir,'route-job-'+crypto.randomUUID());fs.mkdirSync(dir);
    writeJson(path.join(dir,'input.json'),args);
    const startedEngine=engineHash();
    let route,keepAlivePromise=null,keepAliveError=null;
    if(P.candidateFile){
      const candidatePath=path.resolve(P.candidateFile);
      if(!fs.existsSync(candidatePath))fail('外部布线候选不存在: '+candidatePath);
      const supplied=JSON.parse(fs.readFileSync(candidatePath,'utf8'));
      if(!Array.isArray(supplied.lines)||!Array.isArray(supplied.vias))fail('外部布线候选缺少 lines/vias');
      writeJson(path.join(dir,'candidate-source.json'),supplied);
      route={...supplied,report:{...(supplied.report||{}),engine:'external-validated-candidate',source:candidatePath}};
    }
    const timer=setInterval(()=>{
      if(keepAlivePromise)return;
      keepAlivePromise=readBoard(taskId,{timeoutMs:20000}).then(current=>{
        if(!current.ok||geometryHash(current.board)!==state.geometryHash)keepAliveError='离线规划期间会话丢失或实际布局改变';
      }).catch(e=>{keepAliveError=e.message;}).finally(()=>{keepAlivePromise=null;});
    },45000);
    try { if(!route) route=await routeHybrid(args,{solve:createFreeroutingSolver({directory:path.join(dir,'solver')}),
      timeBudgetMs:P.timeBudgetMs,maxAttempts:P.maxAttempts,onCheckpoint:c=>{
        const file='checkpoint-'+c.attempt+'-'+c.phase+'-'+crypto.randomUUID()+'.json';writeJson(path.join(dir,file),c);
        const row={at:new Date().toISOString(),attempt:c.attempt,phase:c.phase,summary:c.assessment?.summary??c.summary,checkpoint:file};
        fs.appendFileSync(path.join(dir,'progress.jsonl'),JSON.stringify(row)+'\n');console.log('route-progress '+JSON.stringify(row));
      }}); }
    catch(e) {
      writeJson(path.join(dir,'failure.json'),{message:e.message});
      appendOperation(taskId,{kind:'route-plan-failed',at:new Date().toISOString(),operationId:request.operationId,revision:state.revision,job:dir,error:e.message});
      return {ok:false,status:'NO_ACCEPTABLE_ROUTE',revision:state.revision,job:dir,message:e.message,
        note:'离线路径规划停止，失败证据已保留；未写入原生铜箔'};
    } finally {clearInterval(timer);if(keepAlivePromise)await keepAlivePromise;}
    if(keepAliveError)fail(keepAliveError+'；候选仅供诊断');
    writeJson(path.join(dir,'candidate.json'),route);
    const round8=x=>typeof x==='number'?Math.round(x*1e8)/1e8:x;
    const quantized={...route,lines:route.lines.map(l=>Object.fromEntries(Object.entries(l).map(([k,v])=>[k,round8(v)]))),
      vias:route.vias.map(v=>Object.fromEntries(Object.entries({...v,diameter:v.diameter??pcbRules.viaDiameter,
        holeDiameter:v.holeDiameter??pcbRules.viaHole}).map(([k,x])=>[k,round8(x)])))};
    quantized.report=route.report??quantized.report;
    const degenerate=degenerateRouteLines(quantized.lines);
    if(degenerate.length)fail('布线候选量化后含 '+degenerate.length+' 段长度不超过 0.001mil 的退化线段；拒绝写入');
    const lineKeys=new Set();
    quantized.lines=quantized.lines.filter(line=>{const key=stableStringify([line.net,line.layer,line.x1,line.y1,line.x2,line.y2,line.w]);if(lineKeys.has(key))return false;lineKeys.add(key);return true;});
    const assessment=assessRoute(args,quantized);writeJson(path.join(dir,'quantized-assessment.json'),assessment);
    if(!assessment.ok) {
      appendOperation(taskId,{kind:'route-plan-failed',at:new Date().toISOString(),operationId:request.operationId,revision:state.revision,job:dir,summary:assessment.summary});
      return {ok:false,status:'NO_ACCEPTABLE_ROUTE',revision:state.revision,summary:assessment.summary,repair:route.report.repair,
        candidate:path.join(dir,'candidate.json'),note:'离线候选未通过完整规则；没有写入原生铜箔'};
    }
    if(startedEngine!==engineHash())fail('规划过程中路由实现改变，候选不能绑定');
    const body=json({schema:'pcb-interactive-route-plan/v1',taskId,revision:state.revision,physicalHash:physicalHash(r.board),
      constraintsHash:sha256(stableStringify(constraints)),engineHash:startedEngine,engine:P.candidateFile?'external-validated-candidate':'hybrid',args,route:quantized,assessment,job:dir});
    const plan={...body,planHash:sha256(stableStringify(body))};
    writeJson(path.join(taskDirs(taskId).candidatesDir,'route-'+plan.planHash+'.json'),plan);
    appendOperation(taskId,{kind:'route-plan',at:new Date().toISOString(),operationId:request.operationId,revision:state.revision,planHash:plan.planHash,job:dir});
    return {ok:true,status:'PLANNED',revision:state.revision,planHash:plan.planHash,summary:assessment.summary,
      lines:route.lines.length,vias:route.vias.length,job:dir,note:'已通过离线验收的路径候选；尚未写入原生铜箔，地孔和地铜连通仍待原生验证'};
  });
}
export function loadRoutePlan(taskId,hash,board,constraints) {
  if(!/^[a-f0-9]{64}$/.test(hash))fail('非法 route planHash');
  const plan=JSON.parse(fs.readFileSync(path.join(taskDirs(taskId).candidatesDir,'route-'+hash+'.json'),'utf8')),
    {planHash,...body}=plan;
  if(planHash!==hash||sha256(stableStringify(body))!==hash||plan.taskId!==taskId)fail('路径计划内容不符');
  if(plan.revision!==requireState(taskId).revision||plan.physicalHash!==physicalHash(board)
    ||plan.constraintsHash!==sha256(stableStringify(constraints))||plan.engineHash!==engineHash())throw new ProtocolError('STALE_STATE','路径计划、输入或路由实现已过期');
  const {raw}=readBoundNative(taskId,board),args=routingInput(raw,projectCircuit(taskId,constraints));
  if(plan.args?.groundAccess===false){args.groundAccess=false;args.groundAccessPlan={enabled:false};}
  if(stableStringify(args)!==stableStringify(plan.args)||!assessRoute(args,plan.route).ok)fail('路径计划不能从当前实际几何复验');
  return plan;
}
const lineKey=l=>stableStringify([l.net,l.layerId??l.layer,...[[l.x1,l.y1],[l.x2,l.y2]].sort((a,b)=>a[0]-b[0]||a[1]-b[1]).flat(),l.widthMil??l.w].map(x=>typeof x==='number'?round(x):x));
const viaKey=v=>stableStringify([v.net,v.x,v.y,v.diameterMil??v.diameter,v.holeMil??v.holeDiameter].map(x=>typeof x==='number'?round(x):x));
const sameVia=(a,b)=>a.net===b.net&&Math.hypot((a.x??NaN)-(b.x??NaN),(a.y??NaN)-(b.y??NaN))<=0.02
  &&Math.abs((a.diameter??a.diameterMil??pcbRules.viaDiameter)-(b.diameter??b.diameterMil??pcbRules.viaDiameter))<=0.05
  &&Math.abs((a.holeDiameter??a.holeMil??pcbRules.viaHole)-(b.holeDiameter??b.holeMil??pcbRules.viaHole))<=0.05;
function pointSegmentDistance(px,py,x1,y1,x2,y2){const dx=x2-x1,dy=y2-y1,len2=dx*dx+dy*dy;if(!(len2>0))return Math.hypot(px-x1,py-y1);const t=Math.max(0,Math.min(1,((px-x1)*dx+(py-y1)*dy)/len2));return Math.hypot(px-(x1+t*dx),py-(y1+t*dy));}
export function verifyRouteApplication(before,after,plan,{linesPending=false}={}) {
  if(!plan)return {ok:false,message:'缺少绑定路径计划'};
  const expectedLines=linesPending?[]:plan.route.lines;
  const a={...before,lines:[],vias:[]},b={...after,lines:[],vias:[]};
  const norm=line=>{const layer=line.layerId??line.layer;const width=line.widthMil??line.w;
    const p1=[line.x1,line.y1],p2=[line.x2,line.y2];const forward=p1[0]<p2[0]||(p1[0]===p2[0]&&p1[1]<=p2[1]);
    return {net:line.net,layer,layerId:layer,width,widthMil:width,x1:round(forward?p1[0]:p2[0]),y1:round(forward?p1[1]:p2[1]),x2:round(forward?p2[0]:p1[0]),y2:round(forward?p2[1]:p1[1])};};
  const key=line=>stableStringify(norm(line)),sort=xs=>xs.map(key).sort();
  const exactLines=stableStringify(sort(after.lines))===stableStringify(sort(expectedLines));
  const planned=expectedLines.map(norm),actual=after.lines.map(norm);
  const covered=planned.every(line=>coveredLine(line,actual));
  const noExtra=actual.every(actualLine=>coveredLine(actualLine,planned));
  const viaOk=after.vias.length===plan.route.vias.length&&plan.route.vias.every(p=>after.vias.filter(a=>sameVia(a,p)).length===1);
  const ok=after.readIntegrity?.complete!==false&&before.lines.length===0&&before.vias.length===0
    &&physicalHash(a,{nativePrecision:true})===physicalHash(b,{nativePrecision:true})&&(exactLines||(covered&&noExtra))&&viaOk;
  return {ok,message:ok?null:'实际路径、孔或布局保护对象与计划不符',affectedNets:[...new Set(expectedLines.map(l=>l.net))],
    diff:{routePlanHash:plan.planHash,createdLineIds:after.lines.map(l=>l.id),createdViaIds:after.vias.map(v=>v.id),
      exactLines,covered,noExtra,viaOk,groundAccessPlan:plan.route.groundAccessPlan,status:'SIGNALS_WRITTEN_GROUND_CONNECTIVITY_PENDING'}};
}
export function loadRoutePartialRestorePlan(taskId,board,originalOperationId) {
  if(typeof originalOperationId!=='string'||!originalOperationId.startsWith('op-'))fail('非法原操作号');
  const ops=readOperations(taskId);
  const partial=[...ops].reverse().find(r=>r.kind==='route-via-partial'&&r.operationId===originalOperationId);
  const prep=ops.find(r=>r.kind==='prepare'&&r.operationId===originalOperationId);
  if(!partial||!prep?.beforeEvidence)throw new ProtocolError('RECOVERY_REQUIRED','未找到已核验的唯一途经部分写入');
  const image=JSON.parse(fs.readFileSync(path.join(taskDirs(taskId).evidenceDir,prep.beforeEvidence),'utf8'));
  if(image.board.lines.length||image.board.vias.length||board.lines.length)throw new ProtocolError('RECOVERY_REQUIRED','回滚只允许写前纯布局且当前仅有计划过孔');
  const currentVias=board.vias||[];
  return {schema:'pcb-route-partial-restore/v1',originalOperationId,planHash:partial.planHash,
    beforePhysicalHash:physicalHash(image.board,{nativePrecision:true}),currentVias,
    beforeVias:image.board.vias||[]};
}
export function verifyRouteNative(taskId,board,plan) {
  try {
    const {raw}=readBoundNative(taskId,board),proof=assessRoute(plan.args,{lines:raw.lines,vias:raw.vias,report:{failed:[]}});
    return {status:proof.ok?'PASS':'FAIL',proof};
  }catch(e){return {status:'NOT_VERIFIED',reason:e.message};}
}
export function degenerateRouteLines(lines) {
  return (lines || []).filter(line => !Number.isFinite(line?.x1) || !Number.isFinite(line?.y1) || !Number.isFinite(line?.x2) || !Number.isFinite(line?.y2) || Math.hypot(line.x2-line.x1,line.y2-line.y1)<=0.001) ;
}
export function routeSignalNetNames(plan) {
  const ground = plan?.args?.groundNet;
  const used = new Set((plan?.route?.lines || []).map(line => line.net).filter(net => typeof net === 'string' && net && net !== ground));
  return (plan?.args?.nets || []).map(net => net.name).filter(name => name !== ground && used.has(name));
}
export async function applyClosedRoute(taskId,before,plan) {
  const r=await readBoard(taskId);if(!r.ok||!verifyRouteApplication(before,r.board,plan,{linesPending:true}).ok)fail('原生过孔或保护对象读回不符，不能进入关闭文件适配');
  await saveForFinishing(taskId);const file=nativeFile(taskId),closed=await closeWriterSession(taskId);
  if(!closed.ok)throw new ProtocolError('RECOVERY_REQUIRED','精确铜箔适配前 writer 关闭未确认');
  const raw=nativePcbGeometry(file);
  const patched=patchClosedExactCopper({file,expectedSha256:shaFile(file),closeProof:{ok:closed.ok,value:closed.raw},
    lines:plan.route.lines,nets:routeSignalNetNames(plan),groundNets:[plan.args.groundNet],
    copperLayers:raw.copperLayers,assess:lines=>assessRoute(plan.args,{lines,vias:raw.vias,report:{failed:[]}})});
  appendOperation(taskId,{kind:'closed-route-patch',at:new Date().toISOString(),planHash:plan.planHash,proof:patched});
  const opened=await openWriterSession(taskId,requireState(taskId).bindings.projectPath);
  if(!opened.ok)throw new ProtocolError('RECOVERY_REQUIRED','原生适配后重开失败，先 resume 和对账');
  return patched;
}







