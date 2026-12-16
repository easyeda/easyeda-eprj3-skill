import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {ProtocolError,sha256,stableStringify} from './protocol.mjs';
import {requireState,readOperations,assertNoPendingWrites,geometryHash,physicalHash,canonicalNativeStackup,writeState,writeEvidence,appendOperation} from './task.mjs';
import {withWriterLease,closeWriterSession,openWriterSession} from './session.mjs';
import {readBoard} from './observe.mjs';
import {readBoundNative} from './finishing.mjs';
import {savedLayoutBranchSource} from './review.mjs';
import {projectFiles} from './versions.mjs';
import {resolveProjectSource} from '../../../scripts/from-project.mjs';
import {isolateProjectDocuments} from '../scripts/p2-lib.mjs';

const fail=message=>{throw new ProtocolError('STALE_STATE',message);};
const equal=(a,b)=>stableStringify(a)===stableStringify(b);
const noCopper=b=>b&&['lines','vias','pours','solidFills'].every(k=>Array.isArray(b[k])?b[k].length===0:k==='solidFills'&&b[k]===undefined);

export function assertLayoutBaselineRefreshAllowed(state,operations){
  const branch=state.branchedFrom,review=state.workflow?.currentReview,at=Date.parse(branch?.at);
  if(state.status!=='READY'||state.workflow?.stage!=='LAYOUT'||state.workflow.reviewRequired!==true
    ||state.workflow.routingApproval||!review||branch?.savedLayoutId!==review.reviewId
    ||state.revision!==branch.revision||state.revision!==review.revision||!Number.isFinite(at)||state.layoutBaselineRefresh)
    fail('布局基线刷新仅限尚未派发几何的新隔离布局分支，且必须绑定来源审阅版');
  if(operations.some(o=>['geometry-dispatch','external-branch-baseline','layout-baseline-refresh'].includes(o.kind)
    &&(!Number.isFinite(Date.parse(o.at))||Date.parse(o.at)>=at)))fail('分支已有几何派发或基线变更，必须先对账，不能刷新');
  return review;
}

/** This deliberately requires the original isolated copy byte for byte. It is
 * not a general import of external edits or an exception to stale-state checks. */
export function isolatedLayoutBaselineProof(taskId,state){
  const review=state.workflow.currentReview;
  savedLayoutBranchSource(state,review.reviewId);
  const original=resolveProjectSource(review.projectPath),current=resolveProjectSource(state.bindings.projectPath);
  if(path.resolve(original.dir)===path.resolve(current.dir)||path.resolve(current.dir)!==path.resolve(state.bindings.targetDir))
    fail('布局基线必须使用独立工程目录');
  const isolated=isolateProjectDocuments(original.manifest,taskId);
  if(!equal(isolated.manifest,current.manifest))fail('隔离工程索引与来源审阅版不一致');
  const expectedFiles=new Set([path.resolve(current.index)]),files=[];
  for(const file of projectFiles(original.dir)){
    const rel=path.relative(original.dir,file.path);
    if(file.path===original.index||/^(?:exports|reports)(?:[\\/]|$)/i.test(rel))continue;
    const target=path.join(current.dir,rel),before=fs.readFileSync(file.path);
    const expected=/\.(esch2|epcb2|ecfg|epan2|evar)$/i.test(rel)?Buffer.from(isolated.remap(before.toString('utf8'))):before;
    if(!fs.existsSync(target)||!expected.equals(fs.readFileSync(target)))fail('隔离工程不再是来源审阅版的精确副本: '+rel);
    expectedFiles.add(path.resolve(target));files.push({path:target,sha256:sha256(expected),sourcePath:file.path,sourceSha256:sha256(before)});
  }
  const actualFiles=projectFiles(current.dir);
  if(actualFiles.length!==expectedFiles.size||actualFiles.some(f=>!expectedFiles.has(path.resolve(f.path))))fail('隔离工程存在来源副本以外的文件');
  files.push({path:current.index,sha256:sha256(fs.readFileSync(current.index)),sourcePath:original.index,sourceSha256:sha256(fs.readFileSync(original.index))});
  return {sourceReviewId:review.reviewId,sourceReviewPath:review.coordinatesPath,sourceReviewSha256:sha256(fs.readFileSync(review.coordinatesPath)),
    projectPath:current.index,documentIds:isolated.ids,files:files.sort((a,b)=>a.path.localeCompare(b.path)),scope:'Exact isolated project bytes; no external geometry or source changes adopted'};
}

export function verifyLayoutBaselineBoard(board,raw,review){
  if(board.readIntegrity?.complete!==true||!noCopper(board)||!noCopper(review.board)||!board.components?.length)
    fail('布局基线要求完整读回的纯布局与纯布局来源');
  const components=raw.docs.filter(d=>d.docType==='PCB').flatMap(d=>d.recs.filter(r=>r.type==='COMPONENT'));
  if(components.length!==board.components.length||new Set(board.components.map(c=>c.componentId)).size!==components.length
    ||new Set(board.components.map(c=>c.ref)).size!==components.length)fail('布局基线器件身份或位号不唯一');
  const byId=new Map(board.components.map(c=>[c.componentId,c]));
  for(const r of components){const c=byId.get(r.id),b=r.body;
    if(!c||![c.x,c.y,c.rotationDeg,b.x,b.y,b.angle].every(Number.isFinite)||c.ref!==b.attrs?.Designator||Math.abs(c.x-b.x)>.00011||Math.abs(c.y-b.y)>.00011
      ||Math.abs(Math.atan2(Math.sin((c.rotationDeg-b.angle)*Math.PI/180),Math.cos((c.rotationDeg-b.angle)*Math.PI/180)))>1e-6||c.layerId!==b.layerId)
      fail('布局基线实际器件与原生源不符');
  }
  const pads=board.components.flatMap(c=>(c.pads||[]).map(p=>({componentId:c.componentId,...p}))),byPad=new Map(pads.map(p=>[p.nativeMechanical?.fields?.primitiveId,p]));
  if(byPad.size!==pads.length||byPad.has(undefined)||pads.length!==raw.pads.length)fail('布局基线实际焊盘身份不完整或不唯一');
  for(const p of raw.pads){const a=byPad.get(p.id),c=board.components.find(c=>c.ref===p.ref);
    if(!a||a.componentId!==c?.componentId||a.nativeMechanical?.fields?.parentId!==c.componentId||a.through!==p.through||a.layerId!==p.layer
      ||String(a.padNumber)!==String(p.num)||a.net!==p.net)
      fail('布局基线实际焊盘未绑定原生器件、层或通孔分类');
  }
  const stack=canonicalNativeStackup(board.nativeStackup);
  if(!stack||stack.unit!=='mil'||!Array.isArray(stack.layers)||!stack.layers.length||!Number.isFinite(stack.totalThickness)||stack.totalThickness<=0
    ||new Set(stack.layers.map(l=>l.layerId)).size!==stack.layers.length
    ||stack.layers.some(l=>!Number.isInteger(l.layerId)||!Number.isFinite(l.thickness)||l.thickness<0||!['copper','dielectric','other'].includes(l.kind))
    ||Math.abs(stack.layers.reduce((sum,l)=>sum+l.thickness,0)-stack.totalThickness)>stack.layers.length*.000500001+1e-7
    ||stack.layers.filter(l=>l.kind==='copper').length!==board.copperLayers)fail('新增原生叠层事实不完整');
  if(review.board.nativeStackup&&!equal(canonicalNativeStackup(review.board.nativeStackup),stack))fail('来源布局已有的叠层事实发生变化');
  return {components:components.length,pads:pads.length,copperLayers:board.copperLayers,nativeStackup:board.nativeStackup,
    scope:'New native facts retained; historical absence of stackup is not proof of prior native thickness'};
}

/** Rebind reader-version facts only after closing the writer, proving unchanged
 * source bytes and cold-opening the original isolated copy. No geometry/save API. */
export async function refreshLayoutBaseline(taskId,io={}){return withWriterLease(taskId,async()=>{
  const state=requireState(taskId),operations=readOperations(taskId);
  const review=assertLayoutBaselineRefreshAllowed(state,operations);assertNoPendingWrites(taskId);
  const sourceReview=JSON.parse(fs.readFileSync(review.coordinatesPath,'utf8'));
  const prove=io.proveProject||isolatedLayoutBaselineProof,read=io.readBoard||readBoard,bound=io.readBoundNative||readBoundNative;
  const close=io.closeWriterSession||closeWriterSession,open=io.openWriterSession||openWriterSession;
  const evidenceFile='layout-baseline-'+Date.now()+'-'+crypto.randomBytes(4).toString('hex')+'.json';
  const evidence={schema:'pcb-layout-baseline-refresh/v1',taskId,revision:state.revision,at:new Date().toISOString(),sourceReviewId:review.reviewId,writeDispatched:false};
  let coldOpened=false;
  try{
    evidence.projectBefore=prove(taskId,state);
    const before=await read(taskId);if(!before.ok)fail('布局基线写会话读回失败');
    if(geometryHash(before.board)===state.geometryHash)fail('当前几何基线已匹配，无需刷新');
    verifyLayoutBaselineBoard(before.board,bound(taskId,before.board).raw,sourceReview);
    evidence.beforeBoard=before.board;
    evidence.writerClose=await close(taskId);if(!evidence.writerClose.ok)fail('布局基线writer关闭失败');
    evidence.projectAfterClose=prove(taskId,state);
    if(!equal(evidence.projectBefore,evidence.projectAfterClose))fail('关闭writer时工程发生变化');
    coldOpened=true;
    evidence.coldOpen=await open(taskId,state.bindings.projectPath);
    if(!evidence.coldOpen.ok||evidence.coldOpen.reused)fail('布局基线未取得独立冷开会话');
    const actual=await read(taskId);if(!actual.ok)fail('布局基线冷开读回失败');
    evidence.boardProof=verifyLayoutBaselineBoard(actual.board,bound(taskId,actual.board).raw,sourceReview);
    evidence.coldBoard=actual.board;
    if(physicalHash(before.board,{nativePrecision:true,canonicalAngles:true})!==physicalHash(actual.board,{nativePrecision:true,canonicalAngles:true}))
      fail('布局基线冷开前后实际读回不一致');
    evidence.coldClose=await close(taskId);coldOpened=!evidence.coldClose.ok;
    if(!evidence.coldClose.ok)fail('布局基线冷开会话关闭失败');
    evidence.projectAfterColdClose=prove(taskId,state);
    if(!equal(evidence.projectBefore,evidence.projectAfterColdClose))fail('冷开关闭后工程发生变化');
    const current=requireState(taskId);
    if(current.revision!==state.revision||current.geometryHash!==state.geometryHash)fail('基线刷新期间任务版本发生变化');
    const actualHash=geometryHash(actual.board),revision=state.revision+1;
    evidence.ok=true;evidence.afterGeometryHash=actualHash;evidence.committedRevision=revision;
    writeEvidence(taskId,evidenceFile,evidence);
    writeState(taskId,{...current,revision,geometryHash:actualHash,layoutBaselineRefresh:{at:evidence.at,evidence:evidenceFile,sourceReviewId:review.reviewId},
      workflow:{...current.workflow,stage:'LAYOUT',currentReview:null,routingApproval:null,continuationApproval:null,lastInvalidatedReview:review.reviewId}});
    appendOperation(taskId,{kind:'layout-baseline-refresh',at:evidence.at,committedRevision:revision,beforeGeometryHash:state.geometryHash,afterGeometryHash:actualHash,evidence:evidenceFile,sourceReviewId:review.reviewId,writeDispatched:false});
    return {ok:true,status:'LAYOUT_BASELINE_REFRESHED',revision,geometryHash:actualHash,evidence:evidenceFile,writerClosed:true,routingApproved:false,
      note:'保留新增原生事实并推进版本；来源审阅保留，当前布局须重新保存审阅，继续前resume'};
  }catch(error){
    evidence.ok=false;evidence.error=String(error.message||error);
    if(coldOpened)evidence.failureClose=await close(taskId).catch(e=>({ok:false,message:String(e.message||e)}));
    writeEvidence(taskId,evidenceFile,evidence);appendOperation(taskId,{kind:'layout-baseline-refresh-rejected',at:new Date().toISOString(),revision:state.revision,evidence:evidenceFile,message:evidence.error});
    throw error;
  }
});}
