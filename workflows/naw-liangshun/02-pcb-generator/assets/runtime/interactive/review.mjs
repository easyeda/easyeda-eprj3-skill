import fs from 'node:fs';
import path from 'node:path';
import {ProtocolError,sha256,stableStringify,actionRequestHash} from './protocol.mjs';
import {assertNoPendingWrites,requireState,geometryHash,physicalHash,writeState,appendOperation,writeJson,writeEvidence,evidencePath,readOperations} from './task.mjs';
import {withWriterLease,closeWriterSession,openWriterSession,readSession} from './session.mjs';
import {readBoard} from './observe.mjs';
import {verifyLayoutNative,verifyProjectNative,verifyPlacementNativeApplication,layoutCircuitForState,verifyNativePlacementGeometry,bindNativeLayoutOutline} from './layout.mjs';
import {layoutFingerprint,reviewLayoutCurrent,initialWorkflow,reviewFilesCurrent,assertAuthoringLayoutComplete,routingPermission} from './stages.mjs';
import {preserveProjectVersion,projectFiles,refreshProjectVersionManifest} from './versions.mjs';
import {readBoundLayoutNative,readBoundNative,selectNativeFile,nativeMatchesBoard,saveForFinishing} from './finishing.mjs';
import {verifyComponentMove} from './placement-proof.mjs';
import {verifyProjectConstraints} from '../workflow/lib/project-constraints.mjs';
import {taskBudgetStatus} from './budget.mjs';
import {nativePcbGeometry} from '../scripts/pcb-native-geometry.mjs';
import {resolveProjectSource} from '../../../scripts/from-project.mjs';
import {layoutEnvelopes} from '../workflow/lib/layout-only.mjs';
import {layoutDrcEvidence} from '../workflow/lib/quality.mjs';
import {evaluateDiagnosticRoutingException} from './diagnostic-routing.mjs';
import {diagnosticThicknessReview} from './diagnostic-thickness-routing.mjs';
import {completeColdAudit,confirmedSessionClose} from './cold-audit.mjs';
import {planAttachedPlacement,verifyAttachedPlacement} from './attached-placement.mjs';
import {replayAdoptedCopperOwnership,routingCreatedOwnership} from './attached-placement-task.mjs';
import {adoptedExistingCopperChecks} from './adopted-review.mjs';
import {buildRules} from './guard.mjs';
import {bindFanoutRules} from './fanout.mjs';
import {bindRequiredRoutingRules} from './required-routing.mjs';
const esc=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export function layoutReviewAcceptance({layout,project,nativeDrcGate,diagnosticAcceptance,diagnosticThicknessAcceptance}){
  if(diagnosticThicknessAcceptance){
    if(diagnosticThicknessAcceptance.ok!==true||diagnosticThicknessAcceptance.routingAllowed!==true
      ||diagnosticThicknessAcceptance.status!=='DIAGNOSTIC_ROUTING_NOT_VERIFIED')return false;
  }else if(layout?.status!=='PASS'||project?.status!=='PASS')return false;
  if(diagnosticAcceptance)return nativeDrcGate?.ok===false&&nativeDrcGate.status==='FAIL'
    &&diagnosticAcceptance.ok===true&&diagnosticAcceptance.routingAllowed===true
    &&diagnosticAcceptance.status==='EXCEPTION_ACCEPTED_NOT_VERIFIED';
  return nativeDrcGate?.ok===true;
}
export function diagnosticReviewAcceptance({board,raw,constraints,nativeFile}){
  const config=(constraints.pcb||constraints).diagnosticRouting;
  if(!config)return {};
  try{
    if(!config||typeof config!=='object'||Array.isArray(config)
      ||Object.keys(config).some(k=>!['exceptionPath','exceptionSha256','documentUuidMapPath','documentUuidMapSha256'].includes(k)))
      throw Error('诊断布线配置字段不完整或未知');
    const readBound=(file,expected)=>{
      if(typeof file!=='string'||!path.isAbsolute(file)||!/^[a-f0-9]{64}$/.test(expected)
        ||sha256(fs.readFileSync(file))!==expected)throw Error('诊断布线配置引用的文件哈希不符');
      return JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
    };
    const exception=readBound(config.exceptionPath,config.exceptionSha256);
    const map=config.documentUuidMapPath?readBound(config.documentUuidMapPath,config.documentUuidMapSha256):[];
    if(!config.documentUuidMapPath&&config.documentUuidMapSha256)throw Error('诊断布线 UUID 映射缺少文件');
    const diagnosticAcceptance=evaluateDiagnosticRoutingException({board,raw,exception,documentUuidMap:map.pairs||map});
    return {diagnosticException:exception,diagnosticAcceptance,
      diagnosticBinding:{schema:'pcb-diagnostic-routing-binding/v1',...config,nativeFile:path.resolve(nativeFile),exceptionHash:exception.exceptionHash}};
  }catch(error){return {diagnosticAcceptance:{ok:false,status:'NOT_VERIFIED',routingAllowed:false,manufacturingAllowed:false,reason:String(error.message||error)}};}
}
/**
 * Resolve a saved layout for an independent branch. The parent task must still
 * be bound to that exact layout fingerprint/inputs; requiring its current stage
 * to be awaiting review would incorrectly forbid a clean branch from a layout
 * that was already approved for routing. The actual saved native project and
 * the no-copper proof are revalidated below.
 */
export function savedLayoutBranchSource(state,reviewId){
  const r=state.workflow?.currentReview;
  if(!r||r.reviewId!==reviewId||!reviewFilesCurrent(r))throw new ProtocolError('STALE_STATE','只能从哈希完整的已保存布局建立副本');
  const inputs=!!state.bindings&&['sourceHash','netlistSha256','constraintsSha256'].every(k=>r.bindings?.[k]===state.bindings[k]);
  if(!inputs)throw new ProtocolError('STALE_STATE','父任务输入与目标布局审阅不一致');
  const doc=JSON.parse(fs.readFileSync(r.coordinatesPath,'utf8')),source=resolveProjectSource(r.projectPath),pcbs=Object.values(source.manifest.profile.pcbs||{});
  if(pcbs.length!==1||!reviewLayoutCurrent(r,doc.board)||doc.board.lines.length||doc.board.vias.length||doc.board.pours.length||doc.board.solidFills?.length)throw new ProtocolError('STALE_STATE','留档不是该布局指纹对应的纯布局');
  const raw=nativePcbGeometry(selectNativeFile(path.join(source.dir,'pcb'),pcbs[0].uuid));
  if(!nativeMatchesBoard(raw,doc.board))throw new ProtocolError('READBACK_MISMATCH','原生留档文件与冷开布局证据不一致');
  return {projectPath:r.projectPath,reviewId:r.reviewId,revision:r.revision,layoutFingerprint:r.layoutFingerprint};
}
export function layoutPreview(board,review){
  const all=board.components.flatMap(c=>c.pads||[]),xs=all.map(p=>p.x),ys=all.map(p=>p.y);
  const b=board.outline?.bounds||board.outline?.bbox||{},x0=b.minX??b.x0??Math.min(...xs)-50,x1=b.maxX??b.x1??Math.max(...xs)+50,y0=b.minY??b.y0??Math.min(...ys)-50,y1=b.maxY??b.y1??Math.max(...ys)+50;
  const pads=board.components.map(c=>(c.pads||[]).map(p=>{const w=p.w??p.hw*2,h=p.h??p.hh*2;const poly=p.polygonPoints;
    const shape=Array.isArray(poly)&&poly.length?`<polygon points="${poly.map(([x,y])=>`${x},${-y}`).join(' ')}"/>`:`<rect x="${p.x-w/2}" y="${-p.y-h/2}" width="${w}" height="${h}" transform="rotate(${-Number(p.rotationDeg||0)} ${p.x} ${-p.y})"/>`;
    return `<g class="pad layer${c.layerId}" data-ref="${esc(c.ref)}"><title>${esc(c.ref)}.${esc(p.padNumber)} · ${esc(p.net)}</title>${shape}</g>`;}).join('')+`<text x="${c.x}" y="${-c.y-28}" text-anchor="middle">${esc(c.ref)}</text>`).join('');
  const rows=board.components.map(c=>`<tr><td>${esc(c.ref)}</td><td>${c.x.toFixed(4)}</td><td>${c.y.toFixed(4)}</td><td>${c.rotationDeg}</td><td>${c.layerId===1?'顶层':'底层'}</td><td>${esc((c.pads||[]).map(p=>p.padNumber+': '+p.net).join('；'))}</td></tr>`).join('');
  const envelopes=(review.nativeEnvelopes||[]).map(e=>`<rect x="${e.box.x0}" y="${-e.box.y1}" width="${e.box.x1-e.box.x0}" height="${e.box.y1-e.box.y0}" fill="none" stroke="#b0bdcf" stroke-dasharray="4 3" stroke-width="1"><title>${esc(e.ref)}：可用原生外廓的保守外接范围</title></rect>`).join('');
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>PCB布局审阅 ${esc(review.reviewId)}</title><style>body{font:16px system-ui;background:#111827;color:#e5e7eb;margin:28px}a{color:#7dd3fc}svg{background:#172536;width:100%;max-height:65vh;border:1px solid #475569}.pad{fill:#ef9b54;stroke:#8a4e20;stroke-width:.5}.layer2{fill:#60a5fa}text{fill:white;font:12px sans-serif}table{border-collapse:collapse;width:100%}td,th{padding:10px;text-align:left;border-bottom:1px solid #475569}button{padding:8px;margin:8px}</style><h1>布局等待审阅</h1><p>版本 ${esc(review.reviewId)} · revision ${review.revision} · 坐标单位 mil</p><p>基于真实读回的焊盘、位置与角度。虚线为可用原生外廓的保守外接范围；预览不含完整丝印、器件本体三维外形；完整细节请打开同目录原生EPRJ3工程。当前尚未布线，未连提示属于本阶段状态。</p><p>请指出位号、期望方向/位置或模块关系。确认此版并要求布线后，AI才进入布线。</p><button onclick="document.querySelectorAll('.layer2').forEach(x=>x.style.display=x.style.display==='none'?'':'none')">显示/隐藏底层焊盘</button><svg viewBox="${x0-20} ${-y1-20} ${x1-x0+40} ${y1-y0+40}" role="img" aria-label="实际焊盘布局"><rect x="${x0}" y="${-y1}" width="${x1-x0}" height="${y1-y0}" fill="none" stroke="#86efac" stroke-width="2"/>${envelopes}${pads}</svg><h2>器件位置与网络</h2><table><thead><tr><th>位号</th><th>X</th><th>Y</th><th>角度</th><th>面别</th><th>焊盘网络</th></tr></thead><tbody>${rows}</tbody></table><p>布局指纹：${esc(review.layoutFingerprint)}</p></html>`;
}
export async function saveLayoutReview(taskId,constraints,io={}){
  const lease=io.withWriterLease||withWriterLease;
  return lease(taskId,async()=>{
    const getState=io.requireState||requireState,session=io.readSession||readSession;
    const read=io.readBoard||readBoard,close=io.closeWriterSession||closeWriterSession;
    const open=io.openWriterSession||openWriterSession,bound=io.readBoundNative||readBoundLayoutNative;
    const hashNative=io.hashNative||((file)=>sha256(fs.readFileSync(file)));
    const files=io.projectFiles||projectFiles,preserve=io.preserveProjectVersion||preserveProjectVersion;
    const refreshManifest=io.refreshProjectVersionManifest||refreshProjectVersionManifest;
    const storeState=io.writeState||writeState,record=io.appendOperation||appendOperation;
    const evidence=io.writeEvidence||writeEvidence,json=io.writeJson||writeJson;
    let state=getState(taskId);(io.assertNoPendingWrites||assertNoPendingWrites)(taskId);
    const lifecycle={schema:'pcb-layout-review-lifecycle/v1',taskId,revision:state.revision,at:new Date().toISOString(),steps:[]};
    const adopted=io.adoptedRoutingReview===true;
    const adoptedProof=async(board,raw)=>(io.verifyAdoptedReviewBoard||(await import('./adopted-review.mjs')).verifyAdoptedReviewBoard)(taskId,constraints,state,board,raw,io.paths);
    let writerId,writerCloseAttempted=false,writerClosed=false,result,authoringProvenance,frozenNative,postCloseNativeFailure;
    const closeWriter=async()=>{
      writerCloseAttempted=true;
      try{lifecycle.writerSessionClose=await close(taskId);}
      catch(error){lifecycle.writerSessionClose={ok:false,message:String(error?.message||error)};}
      writerClosed=confirmedSessionClose(lifecycle.writerSessionClose,writerId);
      lifecycle.steps.push({step:'close-writer',ok:writerClosed});
      return writerClosed;
    };
    try{
      const currentSession=session(taskId);
      writerId=currentSession?.closedAt?null:currentSession?.sessionId;
      const before=await read(taskId);if(!before.ok)throw before;
      lifecycle.beforeBoard=before.board;
      if(before.board.readIntegrity?.complete===false||geometryHash(before.board)!==state.geometryHash)throw new ProtocolError('STALE_STATE','审阅前实际板不完整或与当前版本不符');
      const hasCopper=b=>b.lines.length||b.vias.some(v=>!v.footprintVia)||b.pours.length||b.solidFills?.length;
      if(hasCopper(before.board)&&!adopted)throw new ProtocolError('CONSTRAINT_VIOLATION','布局审阅入口要求尚无铜箔；已有布线须先按影响范围返工，不能冒充纯布局');
      if(adopted){const current=await adoptedProof(before.board,bound(taskId,before.board).raw);
        lifecycle.adoptedPreflight=current;if(!current.ok)throw new ProtocolError('CONSTRAINT_VIOLATION','Existing adopted copper or strict placement preflight failed',current);}
      authoringProvenance=assertAuthoringLayoutComplete(state);
      const save=io.saveProject||(await import('./journal.mjs')).saveProject;
      const saved=await save(taskId,{reason:'layout-review'});if(!saved.ok)throw saved;
      lifecycle.steps.push({step:'save',ok:true});
      // Native bytes bind exact pads despite the API's 0.1 mil rounding.
      const savedNative=bound(taskId,before.board),savedNativeSha256=hashNative(savedNative.file);
      if(!await closeWriter())throw new ProtocolError('RECOVERY_REQUIRED','审阅前writer关闭未确认，禁止冷开');
      if(adopted)lifecycle.adoptedSavedFiles=files(path.dirname(state.bindings.projectPath));
      result=await completeColdAudit({
        previousSessionId:writerId,recoverOpenedSession:()=>session(taskId),
        open:()=>open(taskId,state.bindings.projectPath),
        close:async opened=>{
          const closed=await close(taskId);
          lifecycle.steps.push({step:'close-cold-audit',ok:confirmedSessionClose(closed,opened.sessionId)});
          return closed;
        },
        hashFiles:()=>{
          // Closing the native session can persist more bytes. Bind the final
          // disk state to the board and exact PCB bytes measured before close.
          try{
            const closedNative=bound(taskId,frozenNative.board),closedNativeSha256=hashNative(closedNative.file);
            lifecycle.postCloseNative={file:closedNative.file,coldNativeSha256:frozenNative.sha256,closedNativeSha256,
              sameFile:path.resolve(closedNative.file)===path.resolve(frozenNative.file)};
            if(!lifecycle.postCloseNative.sameFile||closedNativeSha256!==frozenNative.sha256)
              throw new ProtocolError('READBACK_MISMATCH','冷开会话关闭后原生 PCB 文件变化，禁止生成布局审阅');
            Object.assign(frozenNative.proof,{postCloseNativeSha256:closedNativeSha256,postCloseNativeBound:true});
            lifecycle.steps.push({step:'post-close-native',ok:true});
          }catch(error){
            postCloseNativeFailure={code:error.code||'READBACK_MISMATCH',message:String(error?.message||error)};
            lifecycle.steps.push({step:'post-close-native',ok:false,...postCloseNativeFailure});
            throw error;
          }
          const currentFiles=files(path.dirname(state.bindings.projectPath));
          if(adopted&&stableStringify(currentFiles)!==stableStringify(lifecycle.adoptedSavedFiles))
            throw new ProtocolError('READBACK_MISMATCH','Adopted project files changed during cold audit');
          return currentFiles;
        },
        audit:async opened=>{
          const actual=await read(taskId,{includeDrc:true});if(!actual.ok)return actual;
          lifecycle.coldBoard=actual.board;
          const {raw,file:coldNativeFile}=bound(taskId,actual.board),coldNativeSha256=hashNative(coldNativeFile);
          const sameComponents=before.board.components.length===actual.board.components.length&&before.board.components.every(c=>{
            const a=actual.board.components.find(x=>x.componentId===c.componentId&&x.ref===c.ref);
            return a&&Math.abs(a.x-c.x)<=.000051&&Math.abs(a.y-c.y)<=.000051&&Math.abs((((a.rotationDeg-c.rotationDeg)%360)+540)%360-180)<=.000001&&a.layerId===c.layerId&&a.locked===c.locked;});
          const exactNativeConsistent=savedNativeSha256===coldNativeSha256&&sameComponents;
          if(actual.board.readIntegrity?.complete===false||!adopted&&hasCopper(actual.board)||adopted
            &&(savedNativeSha256!==coldNativeSha256||physicalHash(before.board,{nativePrecision:true,canonicalAngles:true})!==physicalHash(actual.board,{nativePrecision:true,canonicalAngles:true}))||!exactNativeConsistent
            &&physicalHash(before.board,{nativePrecision:true,canonicalAngles:true})!==physicalHash(actual.board,{nativePrecision:true,canonicalAngles:true}))throw new ProtocolError('READBACK_MISMATCH','布局保存后冷开与写前板不一致');
          const adoptedRoutingReview=adopted?await adoptedProof(actual.board,raw):null;
          const layout=adopted?adoptedRoutingReview.layout:(io.verifyLayoutNative||verifyLayoutNative)(taskId,actual.board,constraints);
          const project=adopted?adoptedRoutingReview.project:(io.verifyProjectNative||verifyProjectNative)(taskId,actual.board,constraints,{layoutOnly:true});
          let adoptedNetlists;
          if(adopted){
            const run=io.exportNetlists?await io.exportNetlists(opened,actual.board):await (await import('../workflow/lib/lceda.mjs')).invokeFile(
              opened.sessionId,path.join(import.meta.dirname,'code','agent-final-netlists.js'),{args:{pcbUuid:actual.board.project?.pcbUuid,schematicUuid:actual.board.project?.schematicUuid},timeoutMs:180000,label:'interactive/adopted-review-netlists'});
            const exported=run.ok?run.value:{ok:false,error:run.error};
            const checks=(io.verifyFinalNetlists||(await import('./final-netlist.mjs')).verifyFinalNetlists)(taskId,actual.board,exported);
            adoptedNetlists={exported,checks};
            evidence(taskId,'adopted-review-netlists-'+state.revision+'-'+Date.now()+'.json',adoptedNetlists);
            if(!['COMPONENT_IDENTITY','NET_TOPOLOGY_READBACK','INDEPENDENT_NETLIST'].every(k=>checks[k]?.status==='PASS'))
              throw new ProtocolError('CONSTRAINT_VIOLATION','Fresh adopted review netlists failed',checks);
            const restored=await read(taskId);if(!restored.ok||physicalHash(actual.board,{nativePrecision:true,canonicalAngles:true})!==physicalHash(restored.board,{nativePrecision:true,canonicalAngles:true}))
              throw new ProtocolError('READBACK_MISMATCH','Netlist export changed the physical board');
          }
          const nativeDrcGate=(io.layoutDrcEvidence||layoutDrcEvidence)(actual.board);
          const diagnostic=(io.diagnosticReviewAcceptance||diagnosticReviewAcceptance)({board:actual.board,raw,constraints,nativeFile:coldNativeFile});
          const diagnosticThicknessAcceptance=diagnosticThicknessReview({pcb:constraints.pcb||constraints,state,taskId,
            board:actual.board,raw,layout,project,diagnosticAcceptance:diagnostic.diagnosticAcceptance});
          const nativeEnvelopes=(io.layoutEnvelopes||layoutEnvelopes)(raw,{pcb:constraints.pcb||constraints});
          const coldProof={savedNativeSha256,coldNativeSha256,exactNativeConsistent,sameComponents,bothNativeReadbacksBound:true};
          frozenNative={board:actual.board,file:coldNativeFile,sha256:coldNativeSha256,proof:coldProof};
          return {ok:true,accepted:(!adopted||adoptedRoutingReview.ok)&&layoutReviewAcceptance({layout,project,nativeDrcGate,diagnosticAcceptance:diagnostic.diagnosticAcceptance,diagnosticThicknessAcceptance}),
            ...(adopted?{adoptedRoutingReview,adoptedNetlists}:{}),
            board:actual.board,layout,project,nativeDrcGate,...diagnostic,...(diagnosticThicknessAcceptance?{diagnosticThicknessAcceptance}:{}),nativeEnvelopes,
            coldProof};
        },
      });
    }catch(error){result={ok:false,code:error.code||'READBACK_MISMATCH',message:String(error?.message||error),...(error.detail?{detail:error.detail}:{})};}
    finally{
      // Pending writes were rejected before ownership; every owned writer is closed once.
      if(writerId&&!writerCloseAttempted&&!await closeWriter())result={ok:false,code:'RECOVERY_REQUIRED',message:'布局审阅失败且writer关闭未确认，须先对账',auditFailure:result};
    }
    const reject=failed=>{
      if(failed.code==='RECOVERY_REQUIRED')storeState(taskId,{...getState(taskId),status:'RECOVERY_REQUIRED'});
      const failureEvidence='layout-review-failed-'+state.revision+'-'+Date.now()+'.json';
      evidence(taskId,failureEvidence,{...lifecycle,...failed,writerSessionClose:lifecycle.writerSessionClose||null});
      record(taskId,{kind:'layout-review-rejected',at:new Date().toISOString(),revision:state.revision,evidence:failureEvidence,code:failed.code,
        ...(failed.failureVersion?{failureVersion:failed.failureVersion}:{})});
      return {...failed,writerSessionClose:lifecycle.writerSessionClose||null,evidence:failureEvidence};
    };
    if(!result?.ok){
      if(postCloseNativeFailure){
        let failureVersion;
        try{failureVersion=preserve(taskId,state,{kind:'failure'});}
        catch(error){return reject({...result,postCloseNativeFailure,archiveFailure:String(error?.message||error)});}
        return reject({...result,postCloseNativeFailure,failureVersion});
      }
      return reject(result||{ok:false,code:'READBACK_MISMATCH',message:'布局审阅未取得结果'});
    }
    try{
      const {board,layout,project,nativeDrcGate,nativeEnvelopes,coldProof,coldSessionClose,deliveryFiles,...diagnostic}=result;
      delete diagnostic.ok;delete diagnostic.accepted;
      if(!result.accepted){
        const failureVersion=preserve(taskId,state,{kind:'failure'});
        return reject({ok:false,code:'CONSTRAINT_VIOLATION',message:'布局几何、项目约束或原生DRC未通过；失败工程已保留，修改前resume',
          layout,project,nativeDrcGate,...diagnostic,coldSessionClose,failureVersion});
      }
      const version=preserve(taskId,state,{kind:'layout'});
      const review={schema:'pcb-layout-review/v1',reviewId:version.versionId,revision:state.revision,at:new Date().toISOString(),layoutFingerprint:layoutFingerprint(board),bindings:state.bindings,
        projectPath:version.projectPath,workingProjectPath:state.bindings.projectPath,dir:version.dir,coordinatesPath:path.join(version.dir,'layout-review.json'),layout,project,
        ...(adopted?{containsExistingCopper:true,acceptanceScope:'ROUTING_ENTRY_ONLY',pcbVerified:false}:{}),
        authoringMode:state.authoringMode||null,adoptedLayout:state.adoptedLayout?structuredClone(state.adoptedLayout):null,authoringProvenance,coordSources:structuredClone(state.coordSources||{}),
        coldOpenConsistent:true,coldProof,writerSessionClose:lifecycle.writerSessionClose,coldSessionClose,deliveryFiles,
        drc:board.drc,nativeDrcGate,...diagnostic,nativeEnvelopes,notVerified:['USER_LAYOUT_ACCEPTANCE','ROUTING','GROUND_POUR_CONNECTIVITY','TEARDROP','DFM',...(diagnostic.diagnosticAcceptance?['DIAGNOSTIC_ROUTING_MECHANICAL_EXCEPTION']:[]),...(diagnostic.diagnosticThicknessAcceptance?['BOARD_THICKNESS','DIAGNOSTIC_THICKNESS_ROUTING']:[])],board};
      // The review cannot hash itself; native files and task identity bind its geometry.
      // The review is written after the project snapshot. Keep the manifest
      // out of the review binding, then refresh it so the new review digest is
      // recorded without creating a manifest/review hash cycle.
      const manifestPath=path.join(version.dir,'version-manifest.json');
      review.files=files(version.dir).filter(f=>f.path!==review.coordinatesPath&&f.path!==manifestPath);
      json(review.coordinatesPath,review);
      refreshManifest(version);
      const stateReview={...review};delete stateReview.board;
      state={...getState(taskId),geometryHash:geometryHash(board),workflow:{...(state.workflow||initialWorkflow()),stage:'AWAITING_LAYOUT_REVIEW',currentReview:stateReview,routingApproval:null}};
      storeState(taskId,state);record(taskId,{kind:'layout-review',at:review.at,revision:state.revision,reviewId:review.reviewId,layoutFingerprint:review.layoutFingerprint,projectPath:review.projectPath});
      return {ok:true,status:'AWAITING_LAYOUT_REVIEW',revision:state.revision,reviewId:review.reviewId,projectPath:state.bindings.projectPath,savedVersionPath:review.projectPath,coordinatesPath:review.coordinatesPath,
        layout,project,nativeDrcGate,...diagnostic,coldOpenConsistent:true,writerSessionClose:lifecycle.writerSessionClose,coldSessionClose,
        note:'布局已完成并保存到嘉立创EDA原生工程，等待用户确认；用户明确要求布线后才开始执行布线命令。尚非PCB验收通过。'};
    }catch(error){return reject({ok:false,code:error.code||'READBACK_MISMATCH',message:String(error?.message||error),coldSessionClose:result.coldSessionClose});}
  });
}
/** Recheck one committed unrouted-target move without promoting it to a cold-open layout review. */
export function routedPlacementReviewProof({state,board,raw,before,request,circuit,commit,prepare}){
  const fail=message=>{throw new ProtocolError('CONSTRAINT_VIOLATION',message);};
  const pending=state.workflow?.routedPlacementReview,review=pending?.review,approval=pending?.approval;
  if(state.workflow?.stage!=='LAYOUT'||state.workflow.currentReview||!review||!approval?.approved
    ||approval.reviewId!==review.reviewId||approval.layoutFingerprint!==review.layoutFingerprint
    ||review.diagnosticException||review.diagnosticThicknessAcceptance||circuit.pcb.boardThickness
    ||!routingPermission({...state,workflow:{...state.workflow,stage:'ROUTING',currentReview:review,routingApproval:approval}},before.board,circuit).allowed
    ||['sourceHash','netlistSha256','constraintsSha256'].some(k=>review.bindings?.[k]!==state.bindings?.[k]))fail('Prior routing review is not current or supported');
  const attached=pending.kind==='attached';
  if(commit?.kind!=='commit'||commit.operationId!==pending.operationId||state.lastOperationId!==pending.operationId
    ||commit.observedRevision!==pending.revision||commit.committedRevision!==state.revision||state.revision!==pending.revision+1
    ||prepare?.kind!=='prepare'||prepare.operationId!==pending.operationId||prepare.beforeGeometryHash!==geometryHash(before.board)
    ||!reviewLayoutCurrent(review,before.board)||geometryHash(board)!==state.geometryHash
    ||commit.afterPhysicalHash!==physicalHash(board)||commit.requestHash!==prepare.requestHash
    ||(attached?sha256(stableStringify(request??{})):actionRequestHash(request??{}))!==prepare.requestHash
    ||(attached?commit.action!=='adopted-attached-placement'||prepare.action!==commit.action
      :!['move_component','place_component'].includes(request?.action)||request.parameters?.designator))fail('Exactly one verified source placement commit is required');
  if(attached){
    if(stableStringify(before.routingParent)!==stableStringify({review,approval})
      ||physicalHash(before.board)!==prepare.beforePhysicalHash)fail('Attached routing parent or source evidence changed');
    const taskId=request.taskId??before.execution?.taskId,binding=state.adoptedRouting;
    if(!binding||sha256(fs.readFileSync(binding.path))!==binding.sha256)fail('Adoption binding changed');
    const adoption=JSON.parse(fs.readFileSync(binding.path,'utf8')),ops=readOperations(taskId),
      read=name=>JSON.parse(fs.readFileSync(evidencePath(taskId,name),'utf8'));
    const operations=ops.slice(0,ops.indexOf(prepare));
    const {objects:inventory,adoptedAncestor}=replayAdoptedCopperOwnership({taskId,adoption,board:before.board,raw:before.raw,circuit,coordSources:state.coordSources,operations});
    const owned=new Map(inventory.map(o=>[o.type+':'+o.id,o]));
    for(const o of routingCreatedOwnership({board:before.board,raw:before.raw,operations,readEvidence:read,adoptedAncestor}))owned.set(o.type+':'+o.id,o);
    const plan=planAttachedPlacement({taskId,adoption,board:before.board,raw:before.raw,circuit,request,coordSources:state.coordSources,copperOwnership:[...owned.values()],enforceRequiredRouting:before.plan.requiredRouting===true});
    // The cache key and layout findings must match; hit/miss is only telemetry.
    const comparable=value=>{
      const copy=structuredClone(value);
      for(const d of copy.project?.project?.diagnostics??[])
        if(d.rule==='FUNCTIONAL_ROW_AND_SPACING'&&['HIT','MISS'].includes(d.cache?.status))delete d.cache.status;
      return copy;
    };
    const previous=comparable(before.plan),replayed=comparable(plan);
    if(stableStringify(replayed)!==stableStringify(previous))fail('Attached routing plan cannot be reproduced: '+Object.keys(replayed).filter(k=>stableStringify(replayed[k])!==stableStringify(previous[k])).join(',')+' '+Object.keys(plan.sourceBinding).filter(k=>stableStringify(plan.sourceBinding[k])!==stableStringify(before.plan.sourceBinding[k])).join(','));
    const proof=verifyAttachedPlacement({taskId,before:before.board,raw:before.raw,after:board,afterRaw:raw,plan,circuit,coordSources:state.coordSources});
    const bound=bindNativeLayoutOutline(raw,circuit,board),geometry=verifyNativePlacementGeometry(bound.raw,bound.circuit,{allowExistingCopper:true}),project=verifyProjectConstraints(bound.raw,bound.circuit);
    const copper=adoptedExistingCopperChecks(board,bindRequiredRoutingRules(board,bindFanoutRules(board,buildRules(circuit),raw,circuit),circuit));
    if(!proof.ok||!geometry.ok||!project.ok||!copper.ok)fail('Attached routing placement or complete current copper failed strict review');
    return {ok:true,source:proof.component,placement:proof.placement,topology:proof.topology,geometry,project,copper,scope:'One journaled attached placement; final cold-open and DRC pending'};
  }
  if(sha256(stableStringify(before.placementContext))!==prepare.placementContextHash
    ||before.placementSourceBinding?.sha256!==prepare.placementSourceBindingHash)fail('Placement source evidence changed');
  const source=verifyComponentMove(before.board,board,request,{sourceBinding:before.placementSourceBinding,sourceAfter:raw});
  const placement=verifyPlacementNativeApplication(before.placementContext.raw,raw,circuit,request,
    {coordSources:before.placementContext.coordSources,beforeBoard:before.board,afterBoard:board});
  const bound=bindNativeLayoutOutline(raw,circuit,board);
  const geometry=verifyNativePlacementGeometry(bound.raw,bound.circuit,{allowExistingCopper:true}),project=verifyProjectConstraints(bound.raw,bound.circuit);
  if(!source.ok||!placement.ok||placement.incremental.copperPlacement?.ok!==true||placement.pending.length
    ||!geometry.ok||!project.ok)fail('Current placement, preserved copper or declared constraints failed recheck');
  return {ok:true,source,placement,geometry,project,scope:'Single committed unrouted-target move; live native readback; final cold-open and DRC pending'};
}
export async function saveRoutedPlacementReview(taskId,constraints){return withWriterLease(taskId,async()=>{
  assertNoPendingWrites(taskId);const state=requireState(taskId),pending=state.workflow?.routedPlacementReview;
  if(!pending)throw new ProtocolError('CONSTRAINT_VIOLATION','No committed routed-board placement requires review');
  const budget=taskBudgetStatus(taskId);if(!budget.enforced||!budget.canDispatch)throw new ProtocolError('BUDGET_EXHAUSTED','Current routing budget required; review cannot renew it');
  const load=(name,hash)=>{const file=evidencePath(taskId,name);if(hash&&sha256(fs.readFileSync(file))!==hash)throw new ProtocolError('STALE_STATE','Placement evidence changed');return {file,value:JSON.parse(fs.readFileSync(file,'utf8'))};};
  const act=load(pending.evidence,pending.evidenceSha256),ops=readOperations(taskId);
  const commit=ops.findLast(o=>o.kind==='commit'&&o.operationId===pending.operationId),prepare=ops.findLast(o=>o.kind==='prepare'&&o.operationId===pending.operationId);
  if(!prepare||!commit||(pending.kind==='attached'?act.value.proof?.ok!==true:act.value.verify?.ok!==true))throw new ProtocolError('CONSTRAINT_VIOLATION','Committed placement evidence missing');
  const before=load(prepare.beforeEvidence);await saveForFinishing(taskId);
  const actual=await readBoard(taskId);if(!actual.ok)throw new ProtocolError('READBACK_MISMATCH','Current board unreadable');
  const {raw,file:nativeFile}=readBoundNative(taskId,actual.board),circuit=layoutCircuitForState(taskId,constraints,state,{layoutOnly:true});
  const proof=routedPlacementReviewProof({state,board:actual.board,raw:{...raw,nativeStackup:actual.board.nativeStackup??raw.nativeStackup},before:before.value,request:act.value.request??(pending.kind==='attached'?before.value.request:undefined),circuit,commit,prepare});
  const reviewId='routing-placement-'+Date.now(),file=evidencePath(taskId,reviewId+'.json');
  const review={schema:'pcb-layout-review/v1',reviewId,revision:state.revision,at:new Date().toISOString(),layoutFingerprint:layoutFingerprint(actual.board),
    bindings:state.bindings,projectPath:state.bindings.projectPath,workingProjectPath:state.bindings.projectPath,coordinatesPath:file,parentReviewId:pending.review.reviewId,
    coldOpenConsistent:false,nativeDrcGate:{ok:false,status:'NOT_VERIFIED'},
    layout:{status:'PASS',geometry:proof.geometry},project:{status:'PASS',project:proof.project},
    routedPlacement:{operationId:pending.operationId,proof,nativeFile,nativeSha256:sha256(fs.readFileSync(nativeFile))},
    notVerified:['FINAL_COLD_OPEN','FINAL_NATIVE_DRC','ROUTING','GROUND_POUR_CONNECTIVITY','CURRENT_CAPACITY','MANUFACTURING'],board:actual.board,
    files:[...pending.review.files.filter(f=>f.path!==pending.review.coordinatesPath),{path:act.file,sha256:sha256(fs.readFileSync(act.file))},{path:before.file,sha256:sha256(fs.readFileSync(before.file))}]};
  writeJson(file,review);const stateReview={...review};delete stateReview.board;
  stateReview.files=[...review.files,{path:file,sha256:sha256(fs.readFileSync(file))}];
  writeState(taskId,{...state,workflow:{...state.workflow,currentReview:stateReview,routingApproval:null,stage:'AWAITING_LAYOUT_REVIEW',routedPlacementReview:null}});
  appendOperation(taskId,{kind:'routing-placement-review',at:review.at,revision:state.revision,reviewId,evidence:file,budgetUnchanged:true});
  return {ok:true,status:'AWAITING_LAYOUT_REVIEW',reviewId,revision:state.revision,coordinatesPath:file,budgetUnchanged:true,finalStatus:'NOT_VERIFIED'};
});}
export async function saveSnapshot(taskId,{kind='partial',recoveryEvidence=false}={}){return withWriterLease(taskId,async()=>{
  if(!['partial','failure'].includes(kind))throw new ProtocolError('PROTOCOL_INVALID','snapshot仅支持partial或failure');
  const {saveProject}=await import('./journal.mjs'),saved=await saveProject(taskId,{reason:'preserve-'+kind,recoveryEvidence});if(!saved.ok)return saved;
  const closed=await closeWriterSession(taskId);if(!closed.ok)return {ok:false,code:'RECOVERY_REQUIRED',message:'保存版本前关闭writer失败'};
  const state=requireState(taskId),version=preserveProjectVersion(taskId,state,{kind});
  appendOperation(taskId,{kind:'project-version',at:new Date().toISOString(),revision:state.revision,version});
  return {ok:true,status:state.status,isComplete:false,version,note:'已保留独立原生版本，未赋予布局或PCB通过状态；继续修改前resume'};
});}
