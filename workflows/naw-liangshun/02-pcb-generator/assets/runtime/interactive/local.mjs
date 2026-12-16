/** Bounded replacement of a complete, owned signal-net trace set. Planning never deletes copper. */
import fs from 'node:fs';
import path from 'node:path';
import { ProtocolError, sha256, stableStringify, actionRequestHash } from './protocol.mjs';
import { assertNoPendingWrites, assertRevision, assertWritable, geometryHash, physicalHash,
  requireState, readOperations, taskDirs, writeJson, appendOperation } from './task.mjs';
import { readBoard } from './observe.mjs';
import { buildRules, checkSegment, checkVia } from './guard.mjs';
import { netConnectivity } from './geometry.mjs';
import { withWriterLease } from './session.mjs';
import {bindFanoutRules,fanoutProgress} from './fanout.mjs';
import {saveForFinishing,readBoundNative} from './finishing.mjs';
import {projectCircuit} from './layout.mjs';
import {bindRequiredRoutingRules} from './required-routing.mjs';
import {coveredLine,requestedViaMatches,linePartitionMatches} from './copper-proof.mjs';
import {localRepairScope} from './local-authorization.mjs';
import {parseSimpleOutline} from '../scripts/pcb-simple-outline.mjs';
import {sameSimpleOutline} from '../scripts/pcb-simple-outline.mjs';
import {buildGroundPlan,groundPlannerGeometry} from './ground.mjs';
import {refreshGroundReservations} from './ground-refresh.mjs';
import {verifyGroundAccess} from '../scripts/pcb-ground-access.mjs';

const fail = (message) => { throw new ProtocolError('CONSTRAINT_VIOLATION', message); };
const eq = (a,b) => stableStringify(a) === stableStringify(b);
const padPartition=connectivity=>connectivity.groups.map(g=>g.pads.map(p=>[p.ref,String(p.padNumber),p.copperIsland??null])
  .sort((a,b)=>stableStringify(a).localeCompare(stableStringify(b))))
  .sort((a,b)=>stableStringify(a).localeCompare(stableStringify(b)));
const layoutProjection=board=>({outline:board.outline,copperLayers:board.copperLayers,
  components:(board.components||[]).map(c=>({ref:c.ref,x:c.x,y:c.y,rotationDeg:c.rotationDeg,layerId:c.layerId,
    pads:[...(c.pads||[])].sort((a,b)=>stableStringify(a).localeCompare(stableStringify(b)))}))
    .sort((a,b)=>stableStringify(a).localeCompare(stableStringify(b)))});

/** Only IDs demonstrably new in a committed write, or verified compensation, are owned. */
export function ownedLineIds(ops, readBefore, selected) {
  return ownedCopperIds(ops,readBefore,'lines','Line',selected);
}
export function ownedViaIds(ops, readBefore, selected) {
  return ownedCopperIds(ops,readBefore,'vias','Via',selected);
}
function ownedCopperIds(ops, readBefore, collection, kind, selected) {
  const owned = new Set();
  for (const [index,r] of ops.entries()) {
    if (kind === 'Via' && r.kind === 'reject' && r.verdict === 'NOT_PERSISTED_SAVED_CHECKPOINT') {
      for (const id of r.lostViaIds || []) owned.delete(id);
    }
    if (r.kind === 'commit') {
      const removed=r.diff?.['removed'+kind+'Ids']||[],created=r.diff?.['created'+kind+'Ids']||[];
      if(![...removed,...created].some(id=>!selected||selected.has(id)))continue;
      const prep = ops.slice(0,index).reverse().find(p=>p.kind==='prepare' && p.operationId===r.operationId && p.requestHash===r.requestHash);
      const before = prep?.beforeEvidence && readBefore(prep.beforeEvidence)?.board;
      if (!before || physicalHash(before)!==prep.beforePhysicalHash) continue;
      const old = new Set((before[collection]||[]).map(l=>l.id));
      for (const id of removed) owned.delete(id);
      for (const id of created) if ((!selected||selected.has(id))&&!old.has(id)) owned.add(id);
    }
    if (r.kind === 'rollback' && r.verified === true) {
      for (const id of r['removed'+kind+'Ids'] || []) owned.delete(id);
      for (const id of r['restored'+kind+'Ids'] || []) if(!selected||selected.has(id))owned.add(id);
    }
  }
  return owned;
}

function ownership(taskId) {
  const ops=readOperations(taskId), read=name=>{
    try { return JSON.parse(fs.readFileSync(path.join(taskDirs(taskId).evidenceDir,name),'utf8')); }
    catch { return null; }
  };
  return {owned:ownedLineIds(ops,read),ownedVias:ownedViaIds(ops,read)};
}

export function buildLocalPlan(board, constraints, P, {taskId,revision,state,owned,ownedVias=new Set(),unlocked,nativePours,rules=buildRules(constraints)}) {
  const options={taskId,revision,state,owned,ownedVias,unlocked,nativePours,rules};
  const scope=localRepairScope({taskId,revision,state,board,constraints,parameters:P});
  if(scope.jointRepair)return buildJointLocalPlan(board,constraints,P,options,scope);
  if(P.nets!==undefined)fail('Multiple nets require a bound joint repair authorization');
  return buildSingleLocalPlan(board,constraints,P,options,scope);
}

function buildSingleLocalPlan(board,constraints,P,{taskId,revision,state,owned,ownedVias,unlocked,nativePours,rules},scope){
  const {limits,authorization,completion,connectedRepair,topologyRepair}=scope;
  if(topologyRepair&&board.pours?.length)fail('保持焊盘分组的局部整理不支持已有铺铜');
  if (board.readIntegrity?.complete===false || board.solidFills?.length) fail('局部替换需要完整读回且尚无 FILL 的工程');
  if(board.pours?.length) {
    const layers=board.copperLayers===2?[1,2]:board.copperLayers===4?[1,2,15,16]:[];
    const net=board.pours[0].net;
    if(!rules.groundNets.has(net)||!layers.length||board.pours.length!==layers.length
      ||layers.some(l=>board.pours.filter(p=>p.layerId===l).length!==1)
      ||board.pours.some(p=>p.net!==net||!p.id||!(p.fillCount>0)||p.preserveSilos!==false
        ||p.fillMethod!=='solid'||!parseSimpleOutline({path:p.polygon}).ok)
      ||board.lines.some(l=>l.net===net)||!Array.isArray(nativePours)||nativePours.length!==board.pours.length
      ||board.pours.some(p=>nativePours.filter(x=>x.id===p.id).length!==1))
      fail('已有 POUR 仅支持完整原生定义绑定的单地网、各铜层实心铺铜');
  }
  if (rules.groundNets.has(P.net) || !P.net) fail('局部替换仅支持显式信号网，禁止拆地铜');
  const {x0,y0,x1,y1}=P;
  if (![x0,y0,x1,y1].every(Number.isFinite) || x0>=x1 || y0>=y1 || (x1-x0)*(y1-y0)>limits.maxAreaMil2) fail('局部区域无效或超过面积预算');
  if (!Array.isArray(P.lineIds) || !P.lineIds.length || P.lineIds.some(id=>typeof id!=='string'||!id)
    ||new Set(P.lineIds).size!==P.lineIds.length || P.lineIds.length>limits.maxRemovedLines) fail('删除 ID 清单为空、重复或超过预算');
  const subset=P.preserveUnselectedLines===true;
  if(subset&&(!(connectedRepair||topologyRepair)||board.pours?.length))fail('部分导线替换需要无铺铜且绑定连通或焊盘分组保护授权');
  const netLines=board.lines.filter(l=>l.net===P.net);
  const lines=subset?netLines.filter(l=>P.lineIds.includes(l.id)):netLines;
  if (lines.length!==P.lineIds.length || lines.some(l=>!P.lineIds.includes(l.id))) fail('必须完整选中此信号网的导线，或显式保护未选导线');
  const protectedNetLines=subset?netLines.filter(l=>!P.lineIds.includes(l.id)):[];
  if (lines.some(l=>!owned.has(l.id))) fail('选中导线缺少已提交的新建归属证据');
  if (lines.some(l=>l.locked===true)) fail('选中导线已锁定，禁止局部拆除');
  if((completion||connectedRepair||topologyRepair)&&lines.some(l=>!unlocked?.lineIds?.includes(l.id))) fail('绑定局部替换需要全部选中导线的当前原生未锁定证明');
  const viaIds=P.viaIds??[], requestedVias=P.vias??[];
  if (!Array.isArray(viaIds)||viaIds.some(id=>typeof id!=='string'||!id)||new Set(viaIds).size!==viaIds.length
    ||!Array.isArray(requestedVias)) fail('过孔 ID 或替代清单无效');
  if ((viaIds.length||requestedVias.length) && (!['maxRemovedVias','maxAddedVias'].every(k=>Number.isInteger(limits[k])&&limits[k]>=0)
    ||viaIds.length>limits.maxRemovedVias||requestedVias.length>limits.maxAddedVias)) fail('缺少显式过孔局部预算或超过预算');
  const beforeVias=(board.vias||[]).filter(v=>viaIds.includes(v.id));
  if (beforeVias.length!==viaIds.length||beforeVias.some(v=>v.net!==P.net)) fail('选中过孔不存在或不属于指定信号网');
  if (beforeVias.some(v=>!ownedVias.has(v.id))) fail('选中过孔缺少已提交的新建归属证据');
  if (beforeVias.some(v=>v.locked===true)||((viaIds.length||requestedVias.length)&&
    (lines.some(l=>!unlocked?.lineIds?.includes(l.id))||beforeVias.some(v=>!unlocked?.viaIds?.includes(v.id))))) fail('拆除对象缺少当前原生未锁定证明');
  const inside=l=>Math.min(l.x1,l.x2)-l.widthMil/2>=x0 && Math.max(l.x1,l.x2)+l.widthMil/2<=x1
    && Math.min(l.y1,l.y2)-l.widthMil/2>=y0 && Math.max(l.y1,l.y2)+l.widthMil/2<=y1;
  if (!lines.every(inside)) fail('选中铜箔超出局部区域');
  const viaInside=v=>v.x-v.diameterMil/2>=x0&&v.x+v.diameterMil/2<=x1&&v.y-v.diameterMil/2>=y0&&v.y+v.diameterMil/2<=y1;
  if (!beforeVias.every(viaInside)) fail('选中过孔超出局部区域');
  const vias=requestedVias.map(v=>({...v,net:P.net}));
  for (const [i,v] of vias.entries()) if (!requestedVias[i]||typeof requestedVias[i]!=='object'||Array.isArray(requestedVias[i])
    ||requestedVias[i].net!=null&&requestedVias[i].net!==P.net
    ||Object.keys(v).some(k=>!['net','x','y','diameterMil','holeMil'].includes(k))
    ||![v.x,v.y,v.diameterMil,v.holeMil].every(Number.isFinite)||v.holeMil<=0||v.diameterMil<=v.holeMil||!viaInside(v)) fail('替代过孔字段、几何、网络或区域不合法');
  if (!Array.isArray(P.segments) || !P.segments.length || P.segments.length>limits.maxAddedLines) fail('替代路径为空或超过预算');
  if (P.segments.some(s=>!s || typeof s!=='object' || Array.isArray(s) || s.net!=null && s.net!==P.net)) fail('替代段必须属于指定信号网');
  const segments=P.segments.map(s=>({...s,net:P.net,widthMil:s.widthMil??P.widthMil}));
  for (const s of segments) {
    if (Object.keys(s).some(k=>!['net','layerId','x1','y1','x2','y2','widthMil'].includes(k))
      || ![s.x1,s.y1,s.x2,s.y2,s.widthMil].every(Number.isFinite) || s.widthMil<=0
      || Math.hypot(s.x2-s.x1,s.y2-s.y1)<.6 || !inside(s)) fail('替代段字段、几何或区域不合法；原生线段不得短于0.6mil');
  }
  const base={...board,lines:board.lines.filter(l=>subset?!P.lineIds.includes(l.id):l.net!==P.net),vias:(board.vias||[]).filter(v=>!viaIds.includes(v.id))};
  // A replacement is one transaction: prove its complete exit coverage before checking its individual objects.
  const finalBoard={...base,lines:[...base.lines,...segments],vias:[...base.vias,...vias]};
  const finalExits=fanoutProgress(finalBoard,rules,P.net);
  if(!finalExits.ok||finalExits.missing.length)fail('替代路径必须实际覆盖此网的工程出口，不能留下待补短线');
  let virtual=base;
  for (const v of vias) {
    const c=checkVia(virtual,v,rules,{fanoutBoard:finalBoard});
    if (!c.ok) fail('替代过孔未通过孔距、净空或板边检查：'+stableStringify(c.checks.filter(x=>x.status==='FAIL')));
    virtual={...virtual,vias:[...virtual.vias,v]};
  }
  for (const s of segments) {
    const c=checkSegment(virtual,s,rules,{anchor:'none',fanoutBoard:finalBoard});
    if (!c.ok) fail('替代路径未通过线宽、层、净空或板边检查：'+stableStringify(c.checks.filter(x=>x.status==='FAIL')));
    virtual={...virtual,lines:[...virtual.lines,s]};
  }
  const proposed=virtual, old=netConnectivity(board,P.net), next=netConnectivity(proposed,P.net);
  const exits=fanoutProgress(proposed,rules,P.net);
  if(!exits.ok||exits.missing.length)fail('替代路径必须实际覆盖此网的工程出口，不能留下待补短线');
  if(completion&&old.connected)fail('完成未连网络授权仅用于当前尚未连通的网络');
  if(topologyRepair&&(old.status==='NOT_VERIFIED'||next.status==='NOT_VERIFIED'||old.connected||!eq(padPartition(old),padPartition(next))
    ||old.groups.some(g=>!g.pads.length)||next.groups.some(g=>!g.pads.length)))
    fail('局部整理必须保持未连网络的每个焊盘连接分组，且不能保留或新增悬空铜箔');
  if (old.padCount<2 || !topologyRepair&&(!old.connected&&!completion || !next.connected) || next.groups.reduce((n,g)=>n+g.segments.length,0)!==segments.length+protectedNetLines.length
    ||next.groups.reduce((n,g)=>n+g.vias.length,0)!==proposed.vias.filter(v=>v.net===P.net).length) fail('必须保持此网全部焊盘连通，且不允许悬空铜段或过孔');
  const plan={schema:'pcb-local-repair-plan/v1',taskId,revision,net:P.net,parameters:P,
    physicalHash:physicalHash(board),constraintsHash:sha256(stableStringify(constraints)),
    ...(authorization?{repairAuthorization:authorization,effectiveLimits:limits}:{}),
    ...(completion?{completion:{beforeGroupCount:old.groupCount,afterGroupCount:next.groupCount,padCount:next.padCount}}:{}),
    ...(topologyRepair?{topology:{padGroups:padPartition(old)}}:{}),
    ...(rules.requiredRouting?{requiredRoutingHash:rules.requiredRouting.contractSha256}:{}),beforeLines:lines,segments,
    ...(subset?{protectedNetLines}:{}),
    ...(board.pours?.length?{pourProtection:{nativePours}}:{}),
    ...(viaIds.length||requestedVias.length?{beforeVias,vias}:{}),
    ...(subset||viaIds.length||requestedVias.length?{unlocked}:{} )};
  return {...plan,planHash:sha256(stableStringify(plan))};
}

function buildJointLocalPlan(board,constraints,P,options,scope){
  const {nets,lineIds,viaIds=[],segments,vias=[]}=P;
  if(board.pours?.length||board.solidFills?.length||!Array.isArray(segments)||!segments.length
    ||!Array.isArray(vias)||!Array.isArray(lineIds)||new Set(lineIds).size!==lineIds.length
    ||new Set(viaIds).size!==viaIds.length||lineIds.length>scope.limits.maxRemovedLines
    ||segments.length>scope.limits.maxAddedLines||viaIds.length>scope.limits.maxRemovedVias
    ||vias.length>scope.limits.maxAddedVias)fail('Joint repair inventories exceed their exact finite scope');
  const beforeLines=board.lines.filter(l=>lineIds.includes(l.id)),beforeVias=board.vias.filter(v=>viaIds.includes(v.id));
  if(beforeLines.length!==lineIds.length||beforeVias.length!==viaIds.length
    ||[...beforeLines,...beforeVias,...segments,...vias].some(c=>!nets.includes(c.net))
    ||nets.some(net=>!beforeLines.some(l=>l.net===net)||!segments.some(l=>l.net===net)))
    fail('Joint repair objects must belong to every exact selected net');
  // Validate each complete net against every other final replacement, never an empty corridor.
  const parts=nets.map(net=>{
    const virtual={...board,lines:[...board.lines.filter(l=>l.net===net||!lineIds.includes(l.id)),...segments.filter(l=>l.net!==net)],
      vias:[...board.vias.filter(v=>v.net===net||!viaIds.includes(v.id)),...vias.filter(v=>v.net!==net)]};
    const {nets:ignored,repairAuthorization,...single}=P;
    Object.assign(single,{net,lineIds:beforeLines.filter(l=>l.net===net).map(l=>l.id),viaIds:beforeVias.filter(v=>v.net===net).map(v=>v.id),
      segments:segments.filter(l=>l.net===net),vias:vias.filter(v=>v.net===net)});
    return buildSingleLocalPlan(virtual,constraints,single,options,{...scope,jointRepair:false,connectedRepair:true});
  });
  const plan={schema:'pcb-local-repair-plan/v1',taskId:options.taskId,revision:options.revision,net:P.net,nets:[...nets],parameters:P,
    physicalHash:physicalHash(board),constraintsHash:sha256(stableStringify(constraints)),
    repairAuthorization:scope.authorization,effectiveLimits:scope.limits,beforeLines,beforeVias,
    segments:parts.flatMap(p=>p.segments),vias:parts.flatMap(p=>p.vias??[]),
    protectedNetLines:board.lines.filter(l=>nets.includes(l.net)&&!lineIds.includes(l.id)),unlocked:options.unlocked,
    ...(options.rules.requiredRouting?{requiredRoutingHash:options.rules.requiredRouting.contractSha256}:{})};
  return {...plan,planHash:sha256(stableStringify(plan))};
}

export async function planLocal(taskId,request,constraints) {
  return withWriterLease(taskId,async()=>{
    const state=requireState(taskId);assertWritable(taskId,state);assertNoPendingWrites(taskId);assertRevision(state,request.observedRevision);
    const actual=await readBoard(taskId);if(!actual.ok)return actual;
    if (state.geometryHash!==geometryHash(actual.board)) throw new ProtocolError('STALE_STATE','实际板与登记版本不符');
    if (request.expectedGeometryHash && request.expectedGeometryHash!==geometryHash(actual.board)) throw new ProtocolError('STALE_STATE','请求绑定的实际几何已过期');
    localRepairScope({taskId,revision:state.revision,state,board:actual.board,constraints,parameters:request.parameters});
    const binding=await bindLocalRules(taskId,actual.board,constraints,request.parameters);
    const plan=buildLocalPlan(actual.board,constraints,request.parameters,{taskId,revision:state.revision,state,...(binding.owned?{}:ownership(taskId)),...binding});
    writeJson(path.join(taskDirs(taskId).candidatesDir,'local-'+plan.planHash+'.json'),plan);
    appendOperation(taskId,{kind:'local-plan',operationId:request.operationId,at:new Date().toISOString(),planHash:plan.planHash,revision:state.revision});
    return {ok:true,status:'PLANNED',revision:state.revision,planHash:plan.planHash,plan,note:'只生成替换计划，尚未删除或创建铜箔'};
  });
}

export async function loadLocalPlan(taskId,hash,board,constraints) {
  if(!/^[a-f0-9]{64}$/.test(hash))fail('非法 local planHash');
  const p=JSON.parse(fs.readFileSync(path.join(taskDirs(taskId).candidatesDir,'local-'+hash+'.json'),'utf8'));
  const state=requireState(taskId);
  if(p.taskId!==taskId || p.revision!==state.revision || p.physicalHash!==physicalHash(board)) throw new ProtocolError('STALE_STATE','局部计划已过期');
  localRepairScope({taskId,revision:p.revision,state,board,constraints,parameters:p.parameters});
  const binding=await bindLocalRules(taskId,board,constraints,p.parameters);
  const recomputed=buildLocalPlan(board,constraints,p.parameters,{taskId,revision:p.revision,state,...(binding.owned?{}:ownership(taskId)),...binding});
  if(recomputed.planHash!==hash || !eq(recomputed,p))fail('局部计划内容或约束绑定不符');
  return p;
}

async function bindLocalRules(taskId,board,constraints,P) {
  const circuit=projectCircuit(taskId,constraints);
  let rules=bindRequiredRoutingRules(board,buildRules(constraints),circuit),unlocked;
  let nativePours,verifiedOwnership;
  if(rules.signalFanout||rules.groundAccess||board.pours?.length||P.preserveUnselectedLines===true||(P.viaIds||[]).length||(P.vias||[]).length) {
    await saveForFinishing(taskId);
    const {raw}=readBoundNative(taskId,board),docs=raw.docs.filter(d=>d.docType==='PCB');
    if(docs.length!==1)fail('局部替换需要唯一且匹配当前读回的原生 PCB');
    unlocked={lineIds:[],viaIds:[]};
    for(const r of docs[0].recs)if(r.body?.locked===false) {
      if(r.type==='LINE')unlocked.lineIds.push(r.id);
      if(r.type==='VIA')unlocked.viaIds.push(r.id);
    }
    unlocked.lineIds.sort();unlocked.viaIds.sort();
    rules=bindFanoutRules(board,rules,raw,circuit);
    if(P.nets!==undefined||P.preserveUnselectedLines===true){
      const {routingCreatedOwnership,replayAdoptedCopperOwnership,selectCommittedAdoptedCopper}=await import('./attached-placement-task.mjs');
      const dir=taskDirs(taskId),operations=readOperations(taskId);
      const state=requireState(taskId),binding=state.adoptedRouting;
      const selected=[...(P.lineIds??[]),...(P.viaIds??[])];
      let history;
      const readHistory=()=>{
        const bytes=fs.readFileSync(binding.path);
        if(sha256(bytes)!==binding.sha256)fail('采用来源归属绑定已改变');
        const adoption=JSON.parse(bytes);
        if(adoption.taskId!==taskId||adoption.schema!=='pcb-routed-source-adoption/v1')fail('采用来源任务身份不符');
        return {...replayAdoptedCopperOwnership({taskId,adoption,board,raw,circuit,coordSources:state.coordSources,operations,scoped:true}),adoption};
      };
      const objects=routingCreatedOwnership({board,raw,operations,selected:new Set(selected),
        readEvidence:name=>JSON.parse(fs.readFileSync(path.join(dir.evidenceDir,name),'utf8')),
        ...(binding?{adoptedAncestor:(...args)=>(history??=readHistory()).adoptedAncestor(...args)}:{})});
      const missing=new Set(selected.filter(id=>!objects.some(o=>o.id===id)));
      if(binding&&missing.size){
        history??=readHistory();
        const candidates=selectCommittedAdoptedCopper({adoption:history.adoption,verified:history.objects.filter(o=>missing.has(o.id)),board,raw});
        objects.push(...candidates.filter(o=>history.adoptedAncestor(o.type,(o.type==='LINE'?board.lines:board.vias).find(r=>r.id===o.id))));
      }
      verifiedOwnership={owned:new Set(objects.filter(o=>o.type==='LINE').map(o=>o.id)),
        ownedVias:new Set(objects.filter(o=>o.type==='VIA').map(o=>o.id))};
    }
    if(board.pours?.length&&rules.groundAccess) {
      const ops=readOperations(taskId),dir=taskDirs(taskId);
      rules=bindAppliedGroundReservations({taskId,board,constraints,rules,raw,circuit,ops,
        readPlan:hash=>JSON.parse(fs.readFileSync(path.join(dir.candidatesDir,'ground-'+hash+'.json'),'utf8')),
        readBefore:name=>JSON.parse(fs.readFileSync(path.join(dir.evidenceDir,name),'utf8'))});
    }
    if(board.pours?.length)nativePours=localNativePours(raw);
  }
  return {rules,unlocked,nativePours,...verifiedOwnership};
}

/** Reproduce the committed initial reservation from its pre-write evidence. */
export function bindAppliedGroundReservations({taskId,board,constraints,rules,raw,circuit,ops,readPlan,readBefore}) {
  const commits=ops.filter(r=>r.kind==='commit'&&r.action==='apply_pours');
  if(commits.length!==1||ops.some(r=>r.kind==='commit'&&r.action==='repair_ground_access'))
    fail('已有铺铜缺少唯一首版计划，或存在尚不支持的后续地接入修复');
  const commit=commits[0], hash=commit.diff?.planHash;
  if(!/^[a-f0-9]{64}$/.test(hash||''))fail('已提交地铜计划哈希无效');
  const prepares=ops.filter(r=>r.kind==='prepare'&&r.operationId===commit.operationId&&r.requestHash===commit.requestHash);
  if(prepares.length!==1)fail('已提交地铜缺少唯一写前证据');
  const prep=prepares[0]; let plan,evidence;
  try {plan=readPlan(hash);evidence=readBefore(prep.beforeEvidence);}catch {fail('已提交地铜计划或写前证据缺失');}
  const before=evidence?.board,request=evidence?.request;
  if(!before||!request||physicalHash(before)!==prep.beforePhysicalHash||geometryHash(before)!==prep.beforeGeometryHash
    ||actionRequestHash(request)!==prep.requestHash||request.operationId!==commit.operationId
    ||request.action!=='apply_pours'||request.parameters?.planHash!==hash
    ||plan?.planHash!==hash||!eq(plan,evidence.groundPlan)
    ||request.taskId!==taskId||plan.taskId!==taskId||plan.revision!==prep.observedRevision
    ||request.observedRevision!==plan.revision||commit.committedRevision!==plan.revision+1
    ||plan.constraintsHash!==sha256(stableStringify(constraints))||plan.repairOnly
    ||plan.accessMode!=='reservation-only') fail('已提交地铜的任务、约束或写前证据不符');
  const fresh=bindFanoutRules(before,buildRules(constraints),raw,circuit);
  const scope=plan.reservationRefresh?{originalSignature:plan.reservationRefresh.originalSignature,padKeys:plan.reservationRefresh.padKeys}:null;
  const reviewId=plan.reservationRefresh?.reviewId??null;
  const rebuilt=buildGroundPlan(before,constraints,{taskId,revision:plan.revision,net:plan.net,rules:fresh,reservationRefresh:scope,reviewId});
  // The API may reorder components and pads after reopening; compare every layout field.
  if(!eq(rebuilt,plan)||!eq(layoutProjection(before),layoutProjection(board))
    ||rules.fanoutBinding?.projectOptionsKey!==plan.reservationBinding?.projectOptionsKey)
    fail('当前原生焊盘或布局不能重现已提交的地接入预留');
  let access=fresh.fanoutBinding.groundAccessPlan;
  const args=groundPlannerGeometry(before,constraints,plan.net);
  args.pads=fresh.fanoutBinding.nativePads.map(p=>({...p,x:p.rx??p.x,y:p.ry??p.y}));
  if(scope)access=refreshGroundReservations(access,args,scope).plan;
  if(access.signature!==plan.reservationBinding.signature)fail('已提交地接入预留签名不符');
  const pourIds=commit.diff?.createdPourIds,viaIds=commit.diff?.createdViaIds;
  if(!Array.isArray(pourIds)||!Array.isArray(viaIds)||new Set(pourIds).size!==plan.layers.length
    ||new Set(viaIds).size!==plan.vias.length||board.pours.length!==plan.layers.length
    ||board.pours.some(p=>!pourIds.includes(p.id)||p.net!==plan.net||!plan.layers.includes(p.layerId)
      ||!sameSimpleOutline(p.polygon,plan.polygon,1e-7))
    ||board.vias.filter(v=>v.net===plan.net).length!==plan.vias.length
    ||board.vias.some(v=>v.net===plan.net&&!viaIds.includes(v.id))
    ||plan.vias.some(v=>board.vias.filter(a=>viaIds.includes(a.id)&&a.net===v.net
      &&Math.hypot(a.x-v.x,a.y-v.y)<.6&&Math.abs(a.diameterMil-v.diameterMil)<.6&&Math.abs(a.holeMil-v.holeMil)<.6).length!==1))
    fail('当前铺铜或实际地孔与已提交计划不符');
  const current=groundPlannerGeometry(board,constraints,plan.net);
  current.pads=rules.fanoutBinding.nativePads.map(p=>({...p,x:p.rx??p.x,y:p.ry??p.y}));
  const proof=verifyGroundAccess(access,{lines:current.lines,vias:[...current.vias,...access.vias]},current);
  if(!proof.ok)fail('已执行地接入预留与当前铜箔不符：'+stableStringify(proof.violations));
  return {...rules,fanoutBinding:{...rules.fanoutBinding,groundAccessPlan:access,appliedGroundPlanHash:hash}};
}

export function localNativePours(raw) {
  const docs=raw.docs.filter(d=>d.docType==='PCB');
  if(docs.length!==1)fail('局部替换需要唯一原生 PCB 铺铜定义');
  return docs[0].recs.filter(r=>r.type==='POUR').map(r=>({id:r.id,body:r.body})).sort((a,b)=>a.id.localeCompare(b.id));
}
export function verifyLocalNativePours(plan,raw) {
  return !plan.pourProtection||eq(plan.pourProtection.nativePours,localNativePours(raw));
}

export function verifyLocal(before,after,plan,{rollback=false,groundRebuilt=false,protectedNativePrecision=false,creationInventory}={}) {
  if(!plan)return {ok:false,message:'缺少局部计划'};
  const nets=plan.nets??[plan.net],affected=net=>nets.includes(net);
  const protectedIds=new Set((plan.protectedNetLines||[]).map(l=>l.id));
  const selectedIds=new Set(plan.beforeLines.map(l=>l.id));
  const expected=rollback?plan.beforeLines:plan.segments, actual=after.lines.filter(l=>affected(l.net)&&!protectedIds.has(l.id));
  const selectedViaIds=(plan.beforeVias||[]).map(v=>v.id),beforeViaIds=new Set((before.vias||[]).map(v=>v.id));
  const actualVias=(after.vias||[]).filter(v=>rollback?selectedViaIds.includes(v.id)||!beforeViaIds.has(v.id):!beforeViaIds.has(v.id));
  const expectedVias=rollback?plan.beforeVias||[]:plan.vias||[],remaining=[...actualVias];
  const viaMatch=expectedVias.every(v=>{const i=remaining.findIndex(x=>requestedViaMatches(x,v)&&(!rollback
    ||Math.abs(x.diameterMil-v.diameterMil)<=.0002&&Math.abs(x.holeMil-v.holeMil)<=.0002));if(i<0)return false;remaining.splice(i,1);return true;})&&remaining.length===0;
  const uniqueIds=xs=>xs.every(x=>typeof x.id==='string'&&x.id)&&new Set(xs.map(x=>x.id)).size===xs.length;
  const lineMatch=expected.every(l=>coveredLine(l,actual))&&actual.every(l=>coveredLine(l,expected))&&linePartitionMatches(expected,actual);
  const inventoryMatch=creationInventory===undefined||Array.isArray(creationInventory)
    &&creationInventory.every(c=>['line','via'].includes(c.kind)&&typeof c.id==='string')
    &&new Set(creationInventory.map(c=>c.id)).size===creationInventory.length
    &&['line','via'].every(kind=>{const entries=creationInventory.filter(c=>c.kind===kind),ids=entries.map(c=>c.id),objects=kind==='line'?actual:actualVias;
      const exact=ids.length===objects.length&&objects.every(o=>ids.includes(o.id));
      // LINE creation IDs may disappear when later vias split their copper.
      return exact||kind==='line'&&entries.length===expected.length&&entries.every(c=>c.requested)
        &&linePartitionMatches(expected,entries.map(c=>c.requested))&&linePartitionMatches(expected,objects);});
  const a={...before,lines:before.lines.filter(l=>plan.protectedNetLines?!selectedIds.has(l.id):!affected(l.net)),vias:(before.vias||[]).filter(v=>!selectedViaIds.includes(v.id))},
    b={...after,lines:after.lines.filter(l=>plan.protectedNetLines?!actual.includes(l):!affected(l.net)),vias:(after.vias||[]).filter(v=>!actualVias.includes(v))};
  const hasPours=!!(before.pours?.length||after.pours?.length);
  const rebuilt=!hasPours||!!plan.pourProtection&&groundRebuilt===true
    &&(after.pours||[]).every(p=>Number.isInteger(p.fillCount)&&p.fillCount>0);
  // Native fill counts are derived by rebuilding; all POUR definitions remain protected.
  if(hasPours)for(const x of [a,b])x.pours=(x.pours||[]).map(({fillCount,...p})=>p);
  const ok=after.readIntegrity?.complete!==false && [before.lines,after.lines,before.vias||[],after.vias||[]].every(uniqueIds)
    &&rebuilt&&physicalHash(a,{nativePrecision:protectedNativePrecision})===physicalHash(b,{nativePrecision:protectedNativePrecision}) && lineMatch && viaMatch&&inventoryMatch
    &&(plan.topology?netConnectivity(after,plan.net).status!=='NOT_VERIFIED'&&eq(padPartition(netConnectivity(after,plan.net)),plan.topology.padGroups)
      &&netConnectivity(after,plan.net).groups.every(g=>g.pads.length>0)
      :(!(plan.protectedNetLines||!rollback&&plan.completion)||nets.every(net=>netConnectivity(after,net).connected)))
    && (rollback || plan.beforeLines.every(l=>!after.lines.some(x=>x.id===l.id))&&selectedViaIds.every(id=>!(after.vias||[]).some(v=>v.id===id)));
  return {ok,message:ok?null:'局部替换/补偿的实际铜箔或保护对象不符',affectedNets:nets,
    diff:{planHash:plan.planHash,removedLineIds:plan.beforeLines.map(l=>l.id),createdLineIds:actual.map(l=>l.id),
      removedViaIds:selectedViaIds,createdViaIds:actualVias.map(v=>v.id),rollback,
      ...(hasPours?{groundRebuilt,groundConnectivity:'PENDING_COLD_DRC'}:{})}};
}
