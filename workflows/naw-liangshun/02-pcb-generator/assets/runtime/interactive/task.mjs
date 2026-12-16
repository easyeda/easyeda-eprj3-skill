/**
 * task.mjs —— 交互任务的身份、状态、修订号与操作日志
 *
 * 三件事实必须持久化，否则「重复提交不重复创建」「旧状态拒绝」都无从谈起：
 *   1. state.json        当前 revision、任务状态、绑定的工程/会话/约束哈希
 *   2. operations.jsonl  追加式动作日志（幂等查询与审计的唯一依据）
 *   3. evidence/         每次动作的请求、读回、差异证据
 *
 * revision 语义：每次**成功提交**的写动作 +1；被拒绝的动作不推进版本。
 * 这样模型看到的 revision 就是「工程上已确认生效的改动次数」，与磁盘事实对齐。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  ERROR_CODES, TASK_STATES, WRITABLE_STATES,
  ProtocolError, sha256, stableStringify, actionRequestHash,
  validatePadHeatWeldingParameters,
} from './protocol.mjs';

/* ── 目录布局 ─────────────────────────────────────────────────── */

export function taskDirs(taskId) {
  const root = import.meta.dirname;
  const base = path.resolve(root, '..', '..', '..', '..', 'runtime', 'interactive', taskId);
  return {
    base,
    taskFile: path.join(base, 'task.json'),
    planFile: path.join(base, 'plan.json'),
    approvalFile: path.join(base, 'approval.json'),
    stateFile: path.join(base, 'state.json'),
    operationsFile: path.join(base, 'operations.jsonl'),
    attemptsDir: path.join(base, 'attempts'),
    candidatesDir: path.join(base, 'candidates'),
    checkpointsDir: path.join(base, 'checkpoints'),
    evidenceDir: path.join(base, 'evidence'),
    receiptFile: path.join(base, 'receipt.json'),
    lockFile: path.join(base, 'writer.lock'),
  };
}

export function ensureTaskDirs(taskId) {
  const d = taskDirs(taskId);
  for (const key of ['base', 'attemptsDir', 'candidatesDir', 'checkpointsDir', 'evidenceDir']) {
    fs.mkdirSync(d[key], { recursive: true });
  }
  return d;
}

/* ── 读写小工具 ───────────────────────────────────────────────── */

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

/** 原子写：先写临时文件再 rename，避免中途崩溃留下半截 JSON */
export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  const retryDelays = [10, 20, 40, 80, 160];
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      break;
    } catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)
        || attempt >= retryDelays.length) throw error;
      // Windows readers and scanners can briefly hold the destination open.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, retryDelays[attempt]);
    }
  }
  return file;
}

/* ── 状态 ─────────────────────────────────────────────────────── */

export const INITIAL_STATE = Object.freeze({
  revision: 0,
  status: 'ANALYZED',
  attemptId: null,
  geometryHash: null,
  lastOperationId: null,
  counts: { actions: 0, accepted: 0, rejected: 0, deduplicated: 0 },
});

export function readState(taskId) {
  const d = taskDirs(taskId);
  const s = readJson(d.stateFile, null);
  if (!s) return null;
  return { ...structuredClone(INITIAL_STATE), ...s };
}

/**
 * 唯一的 state 写入口。状态迁移在这里校验一次，避免每条路径各写一遍（也避免漏写）。
 * 没有旧 state（首次 prepare 写基线）时跳过校验；状态没变也跳过。
 */
export function writeState(taskId, state) {
  const d = taskDirs(taskId);
  const prev = readJson(d.stateFile, null);
  if (prev && prev.status && state.status && prev.status !== state.status) {
    validateStateTransition(prev.status, state.status);
  }
  state.updatedAt = new Date().toISOString();
  return writeJson(d.stateFile, state);
}

export function requireState(taskId) {
  const s = readState(taskId);
  if (!s) {
    throw new ProtocolError('PROTOCOL_INVALID',
      '任务尚未 prepare：缺少 state.json。先运行 prepare 建立隔离副本并导入 PCB');
  }
  return s;
}

export function assertWritable(taskId, state) {
  if (!WRITABLE_STATES.has(state.status)) {
    /* RECOVERY_REQUIRED 的下一步是对账，不是改请求——用专门错误码，让 nextStep 直接落到 reconcile */
    const code = state.status === 'RECOVERY_REQUIRED'
      ? ERROR_CODES.STATE_NOT_WRITABLE
      : ERROR_CODES.PROTOCOL_INVALID;
    throw new ProtocolError(code,
      '任务状态 ' + state.status + ' 不接受写动作；允许 ' + [...WRITABLE_STATES].join('/'),
      { status: state.status, allowedStates: [...WRITABLE_STATES] });
  }
  return state;
}

/** 修订号检查：观察版本过期即拒绝，要求重新 observe（UR-28） */
export function assertRevision(state, observedRevision) {
  if (observedRevision !== state.revision) {
    throw new ProtocolError(ERROR_CODES.STALE_STATE,
      'observedRevision=' + observedRevision + ' 已过期，当前 revision=' + state.revision + '；请重新 observe 后提交',
      { observedRevision, currentRevision: state.revision });
  }
  return state;
}

/* ── 操作日志 ─────────────────────────────────────────────────── */

export function readOperations(taskId) {
  const d = taskDirs(taskId);
  if (!fs.existsSync(d.operationsFile)) return [];
  const out = [];
  for (const line of fs.readFileSync(d.operationsFile, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try { out.push(JSON.parse(t)); } catch {
      throw new ProtocolError(ERROR_CODES.RECOVERY_REQUIRED, '操作日志存在损坏记录，禁止静默跳过后继续写入');
    }
  }
  return out;
}

export function appendOperation(taskId, record) {
  const d = taskDirs(taskId);
  fs.mkdirSync(d.base, { recursive: true });
  fs.appendFileSync(d.operationsFile, JSON.stringify(record) + '\n', 'utf8');
}

/** 按 operationId 查已提交记录（幂等的判据） */
export function findOperation(taskId, operationId) {
  const ops = readOperations(taskId);
  for (let i = ops.length - 1; i >= 0; i--) {
    if (ops[i].operationId === operationId) return ops[i];
  }
  return null;
}

/**
 * 幂等判定（三态，不能只看「有没有记录」）：
 *
 *   commit 已存在 + 同 hash      → DEDUPLICATED：返回原结果，**不重复创建对象**
 *   prepare 已存在但无终态记录   → 上一次可能在写入中途崩溃：必须对账，不许重发
 *   reject/uncertain + 同 hash   → 允许用同一 operationId 重试（上次没有已确认写入），
 *                                  但要在日志里留 retry 痕迹
 *   任何记录 + 不同 hash         → OPERATION_CONFLICT（幂等键不能复用于不同参数）
 */
export function checkIdempotency(taskId, request) {
  const hash = actionRequestHash(request);
  const recs = readOperations(taskId).filter((r) => r.operationId === request.operationId);
  if (!recs.length) return null;

  const conflict = recs.find((r) => r.requestHash && r.requestHash !== hash);
  if (conflict) {
    throw new ProtocolError(ERROR_CODES.OPERATION_CONFLICT,
      'operationId ' + request.operationId + ' 已用于不同参数的动作；幂等键不能复用',
      { operationId: request.operationId, priorHash: conflict.requestHash, newHash: hash, priorAction: conflict.action });
  }

  if (unresolvedWrites(recs).length) throw new ProtocolError(ERROR_CODES.WRITE_UNCERTAIN,
    'operationId ' + request.operationId + ' 的最新写操作未结算；先 reconcile --resolve');
  const committed = recs.find((r) => r.kind === 'commit');
  if (committed) return { deduplicated: true, prior: committed };

  const hasTerminal = recs.some((r) => r.kind === 'reject');
  if (!hasTerminal) {
    /* 只有 prepare：上一次动作的结局未知，禁止复用同一个 operationId 继续写 */
    throw new ProtocolError(ERROR_CODES.WRITE_UNCERTAIN,
      'operationId ' + request.operationId + ' 有一条未收尾的 prepare 记录，上次写入结局未知；先对账，不要重发',
      { operationId: request.operationId, prepareAt: recs[recs.length - 1].at });
  }
  return { retry: true, prior: recs[recs.length - 1] };
}

/** An uncertain write remains pending until a readback-backed commit/reject closes its latest prepare. */
export function unresolvedWrites(ops) {
  const pending = new Map();
  for (const r of ops) {
    if (!r.operationId) continue;
    if (r.kind === 'prepare') pending.set(r.operationId, r);
    if (r.kind === 'commit' || r.kind === 'reject' || r.kind === 'route-via-partial') pending.delete(r.operationId);
  }
  return [...pending.values()];
}

export function assertNoPendingWrites(taskId,{allowRoutePartial=false}={}) {
  let pending = unresolvedWrites(readOperations(taskId));
  if(allowRoutePartial)pending=pending.filter(p=>!readOperations(taskId).some(r=>r.kind==='route-via-partial'&&r.operationId===p.operationId));
  if (pending.length) throw new ProtocolError(ERROR_CODES.RECOVERY_REQUIRED,
    '存在未结算写操作；先 reconcile --resolve，禁止继续写入或重新发送',
    { operations: pending.map((p) => p.operationId) });
}

export function nextAttemptId(state, ops) {
  const values = [state?.attemptId, ...ops.map((r) => r.attemptId)]
    .map((v) => /^attempt-(\d+)$/.exec(v || '')).filter(Boolean).map((m) => Number(m[1]));
  return 'attempt-' + String(Math.max(0, ...values) + 1).padStart(4, '0');
}

/** Identity and geometry fingerprint, including pour configuration and via drill dimensions. */
export function canonicalAngle(value){return Number.isFinite(value)?((value%360)+360)%360:value;}
/** Representation-only normalization. Positions, faces, identities and pad
 * copper stay untouched. Legacy physical receipts retain their original hash.
 */
export function canonicalBoardAngles(value){
  if(Array.isArray(value))return value.map(canonicalBoardAngles);
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,k==='rotationDeg'?canonicalAngle(v):canonicalBoardAngles(v)]));
  return value;
}
/** EDA saves physical thickness to 0.001 mil and may return absent non-dielectric constants as 0. */
export function canonicalNativeStackup(stackup){
  if(!stackup||typeof stackup!=='object'||Array.isArray(stackup))return null;
  const rawUnit=String(stackup.unit??'').trim().toLowerCase();
  const factor=rawUnit==='mm'?1000/25.4:1;
  const unit=rawUnit==='mm'||rawUnit==='mil'?'mil':stackup.unit;
  const roundMil=value=>Math.round(value*1000)/1000;
  const layers=Array.isArray(stackup.layers)?stackup.layers.map(layer=>{
    if(!layer||typeof layer!=='object'||Array.isArray(layer))return layer;
    const row={...layer};
    if(row.layerId===undefined&&row.id!==undefined){row.layerId=row.id;delete row.id;}
    if(Number.isFinite(row.thickness))row.thickness=roundMil(row.thickness*factor);
    if(row.kind!=='dielectric'){
      for(const key of ['permittivity','lossTangent'])if(row[key]===null||row[key]===0)row[key]=null;
    }
    return row;
  }):stackup.layers;
  const completeLayers=Array.isArray(layers)&&layers.length>0&&layers.every(layer=>Number.isFinite(layer?.thickness));
  const layerTotal=completeLayers?roundMil(layers.reduce((sum,layer)=>sum+layer.thickness,0)):null;
  const reportedTotal=Number.isFinite(stackup.totalThickness)?roundMil(stackup.totalThickness*factor):null;
  const getterRoundingAllowance=completeLayers?layers.length*0.000500001:0;
  const totalThickness=layerTotal!==null&&reportedTotal!==null
    &&Math.abs(layerTotal-reportedTotal)<=getterRoundingAllowance+1e-7?layerTotal
    :reportedTotal??stackup.totalThickness;
  return {...stackup,unit,layers,totalThickness};
}
/** Kept outside components so old physical/layout fingerprints remain reproducible. */
export function padHeatWeldingHash(board) {
  const s=board?.padHeatWelding;
  if(s?.schema!=='pcb-pad-heatwelding/v1'||s.complete!==true||!Array.isArray(s.pads))return null;
  const ids=s.pads.map(p=>p.id);
  if(ids.some(id=>typeof id!=='string'||!id)||new Set(ids).size!==ids.length)return null;
  return sha256(stableStringify({schema:s.schema,pads:[...s.pads].sort((a,b)=>a.id.localeCompare(b.id))}));
}

const heatSourceFields=['connectMode','spokeSpace','spokeWidth','spokeAngle'];
const thermalFields=['id','parentId','ref','padNumber','net','x','y','layerId','rotationDeg','pad','hole','holeOffsetX','holeOffsetY','holeRotation',
  'metallization','specialPad','padType','mask','locked','heatWelding'];
const heatEqual=(a,b)=>stableStringify(a)===stableStringify(b);
const heatFail=message=>{throw new ProtocolError('CONSTRAINT_VIOLATION',message);};
function savedHeatMatches(fields, requested, beforeFields) {
  if(!fields)return false;
  const value=key=>fields[key]??null;
  if(requested===null)return heatSourceFields.every(key=>value(key)===null);
  if(value('connectMode')!==requested.connectionMethod)return false;
  if(requested.connectionMethod==='Divergent')return [
    ['spokeSpace','divergenceSpacing'],['spokeWidth','divergenceLineWidth'],['spokeAngle','divergenceAngle'],
  ].every(([source,api])=>Number.isFinite(value(source))&&value(source)===requested[api]);
  return heatSourceFields.slice(1).every(key=>heatEqual(value(key),beforeFields[key]??null));
}

function heatSourceProjection(raw,records) {
  if(!raw?.ok||raw.invalid?.length||!Array.isArray(raw.docs))heatFail('Incomplete native pad source');
  const keys=new Set(records.map(r=>stableStringify([r.docUuid,r.recordId])));
  const found=new Set(),docs=raw.docs.map(d=>({docType:d.docType,meta:d.meta,records:d.recs.filter(r=>r.type!=='POURED').map(r=>{
    const key=stableStringify([d.meta.uuid,r.id]),body=structuredClone(r.body);
    if(r.type==='PAD'&&keys.has(key)){found.add(key);for(const field of heatSourceFields)delete body[field];}
    return {type:r.type,id:r.id,body};
  }).sort((a,b)=>stableStringify(a).localeCompare(stableStringify(b)))})).sort((a,b)=>stableStringify(a).localeCompare(stableStringify(b)));
  if(found.size!==keys.size)heatFail('Native heat pad source identity changed');
  return sha256(stableStringify(docs));
}

export function bindPadHeatWelding(board,request,raw) {
  const p=validatePadHeatWeldingParameters(request.parameters),hash=padHeatWeldingHash(board);
  if(!hash||board.readIntegrity?.complete!==true||hash!==p.expectedPadHeatWeldingHash)heatFail('Pad thermal readback is incomplete or stale');
  const snapshot=board.padHeatWelding.pads,all=board.components.flatMap(c=>(c.pads||[]).map(p=>({component:c,pad:p})));
  if(snapshot.length!==all.length)heatFail('Pad thermal snapshot does not cover the physical board');
  for(const s of snapshot){
    const owners=all.filter(({component,pad})=>pad.nativeMechanical?.fields?.primitiveId===s.id&&component.componentId===s.parentId&&component.ref===s.ref);
    if(owners.length!==1||thermalFields.some(k=>!Object.hasOwn(s,k))||s.failures&&Object.keys(s.failures).length
      ||!Number.isFinite(s.x)||!Number.isFinite(s.y)||!Number.isFinite(s.rotationDeg)||!Array.isArray(s.pad)
      ||![1,2,12,15,16].includes(s.layerId)||typeof s.locked!=='boolean')heatFail('Pad thermal identity or geometry is incomplete');
    const actual=owners[0].pad;
    if(s.net!==actual.net||String(s.padNumber)!==String(actual.padNumber)||s.layerId!==actual.layerId
      ||Math.abs(s.x-actual.x)>.050001||Math.abs(s.y-actual.y)>.050001)heatFail('Thermal snapshot differs from authoritative physical pad readback');
  }
  const targets=p.padIds.map(id=>snapshot.find(s=>s.id===id));
  if(targets.some(s=>!s||s.net!==p.net||s.locked!==false||board.components.find(c=>c.componentId===s.parentId)?.locked!==false))
    heatFail('Heat target is missing, belongs to another net, or is locked');
  const main=raw?.docs?.filter(d=>d.docType==='PCB');
  if(main?.length!==1||main[0].meta.uuid!==board.project?.pcbUuid)heatFail('Heat source must match the current native PCB');
  const records=[];
  for(const target of targets){
    const comps=main[0].recs.filter(r=>r.type==='COMPONENT'&&(r.body.id||r.id)===target.parentId&&r.body.attrs?.Designator===target.ref);
    if(comps.length!==1)heatFail('Heat target parent is not unique in saved source');
    const c=comps[0],device=raw.docs.find(d=>d.docType==='DEVICE'&&d.meta.uuid===c.body.attrs?.Device),
      footprint=c.body.attrs?.Footprint??device?.recs.find(r=>r.type==='META')?.body?.attributes?.Footprint;
    const hits=raw.docs.filter(d=>d.docType==='FOOTPRINT'&&d.meta.uuid===footprint).flatMap(d=>d.recs.filter(r=>r.type==='PAD'
      &&String((c.body.id||c.id))+String(r.id)===target.id&&String(r.body.num)===String(target.padNumber)).map(r=>({docUuid:d.meta.uuid,recordId:r.id,
        physicalPadIds:[target.id],beforeHeatFields:Object.fromEntries(heatSourceFields.filter(k=>Object.hasOwn(r.body,k)).map(k=>[k,r.body[k]]))})));
    if(hits.length!==1)heatFail('Heat target has no unique saved physical pad');
    const source=hits[0];
    const users=main[0].recs.filter(r=>r.type==='COMPONENT').filter(r=>{
      const dv=raw.docs.find(d=>d.docType==='DEVICE'&&d.meta.uuid===r.body.attrs?.Device);
      return (r.body.attrs?.Footprint??dv?.recs.find(x=>x.type==='META')?.body?.attributes?.Footprint)===footprint;
    });
    if(users.some(r=>!p.padIds.includes(String(r.body.id||r.id)+String(source.recordId))))heatFail('Shared footprint thermal edit would affect an unrequested physical pad');
    const existing=records.find(r=>r.docUuid===source.docUuid&&r.recordId===source.recordId);
    if(existing)existing.physicalPadIds.push(target.id);else records.push(source);
  }
  const body={schema:'pcb-pad-heatwelding-binding/v1',parametersHash:sha256(stableStringify(p)),beforeHeatHash:hash,
    targets,sourceRecords:records,protectedSourceHash:heatSourceProjection(raw,records)};
  return {...body,sha256:sha256(stableStringify(body))};
}

export function verifyPadHeatWelding(before,after,request,binding,{sourceAfter,groundRebuilt=false,saved=false}={}) {
  try{
    validatePadHeatWeldingParameters(request.parameters);
    if(!binding)throw Error('Missing bound heat before-image');
    const {sha256:hash,...body}=binding;
    if(hash!==sha256(stableStringify(body))||body.schema!=='pcb-pad-heatwelding-binding/v1'
      ||body.parametersHash!==sha256(stableStringify(request.parameters))||body.beforeHeatHash!==padHeatWeldingHash(before)
      ||request.parameters.expectedPadHeatWeldingHash!==body.beforeHeatHash)throw Error('Heat binding hash mismatch');
    if(!padHeatWeldingHash(after)||after.readIntegrity?.complete!==true)throw Error('Missing complete heat readback');
    if(saved!==true)throw Error('Native heat save was not confirmed');
    const ids=request.parameters.padIds,expected=structuredClone(before.padHeatWelding);
    for(const target of body.targets){
      const prior=expected.pads.find(p=>p.id===target.id);
      if(!prior||!heatEqual(prior,target)||!ids.includes(target.id))throw Error('Heat target differs from before-image');
      prior.heatWelding=request.parameters.heatWelding;
    }
    if(body.targets.length!==ids.length||!heatEqual(expected,{...after.padHeatWelding,pads:[...after.padHeatWelding.pads].sort((a,b)=>
      expected.pads.findIndex(p=>p.id===a.id)-expected.pads.findIndex(p=>p.id===b.id))}))throw Error('Unexpected pad thermal or geometry change');
    const protectedBoard=b=>({...b,pours:(b.pours||[]).map(({fillCount,...p})=>p)});
    if(physicalHash(protectedBoard(before))!==physicalHash(protectedBoard(after)))throw Error('Protected board geometry changed');
    if((before.pours||[]).length&&(!groundRebuilt||after.pours.some(p=>!(p.fillCount>0))))throw Error('Native pours were not rebuilt');
    if(!sourceAfter||heatSourceProjection(sourceAfter,body.sourceRecords)!==body.protectedSourceHash)throw Error('Protected saved source changed or was not read');
    if(body.sourceRecords.some(source=>{
      const doc=sourceAfter.docs.find(d=>d.meta.uuid===source.docUuid),record=doc?.recs.find(r=>r.type==='PAD'&&r.id===source.recordId);
      const fields=record&&Object.fromEntries(heatSourceFields.filter(k=>Object.hasOwn(record.body,k)).map(k=>[k,record.body[k]]));
      return !savedHeatMatches(fields,request.parameters.heatWelding,source.beforeHeatFields);
    }))throw Error('Saved source does not match the requested thermal configuration');
    return {ok:true,reconcile:false,affectedNets:[request.parameters.net],diff:{padIds:ids,net:request.parameters.net,
      beforeHeatHash:body.beforeHeatHash,afterHeatHash:padHeatWeldingHash(after),bindingHash:hash,
      requestedHeatWelding:request.parameters.heatWelding,status:'PAD_HEAT_SAVED_COLD_CONNECTIVITY_PENDING'}};
  }catch(error){return {ok:false,reconcile:true,message:String(error.message||error)};}
}

export function padHeatWeldingUnchanged(before,after,binding,sourceAfter) {
  return !!binding&&binding.beforeHeatHash===padHeatWeldingHash(before)&&binding.beforeHeatHash===padHeatWeldingHash(after)
    &&physicalHash(before)===physicalHash(after)&&!!sourceAfter
    &&heatSourceProjection(sourceAfter,binding.sourceRecords)===binding.protectedSourceHash
    &&binding.sourceRecords.every(source=>{
      const record=sourceAfter.docs.find(d=>d.meta.uuid===source.docUuid)?.recs.find(r=>r.type==='PAD'&&r.id===source.recordId);
      return record&&heatEqual(source.beforeHeatFields,Object.fromEntries(heatSourceFields.filter(k=>Object.hasOwn(record.body,k)).map(k=>[k,record.body[k]])));
    });
}

export function physicalHash(board, { nativePrecision = false, canonicalAngles = false } = {}) {
  if(canonicalAngles)board=canonicalBoardAngles(board);
  const normalize = x => !nativePrecision ? x : typeof x==='number' && Number.isFinite(x) ? Math.round(x*10000)/10000
    : Array.isArray(x) ? x.map(normalize) : x && typeof x==='object' ? Object.fromEntries(Object.entries(x).map(([k,v])=>[k,normalize(v)])) : x;
  const sorted = (xs) => (xs || []).map((x) => stableStringify(canonicalAngles?canonicalBoardAngles(normalize(x)):normalize(x))).sort();
  const nativeStackup=board.nativeStackup?canonicalNativeStackup(board.nativeStackup):null;
  return sha256(stableStringify(normalize({
    components: sorted(board.components), lines: sorted(board.lines), vias: sorted(board.vias),
    pours: sorted(board.pours), outline: board.outline, copperLayers: board.copperLayers,
    nativeGroundRules: board.nativeGroundRules,
    ...(nativeStackup ? { nativeStackup } : {}),
    ...(board.solidFills?.length ? { solidFills: sorted(board.solidFills) } : {}),
    ...(board.unsupportedCopper?.length ? { unsupportedCopper: sorted(board.unsupportedCopper) } : {}),
  })));
}

/* ── 证据 ─────────────────────────────────────────────────────── */

export function evidencePath(taskId, name) {
  const d = ensureTaskDirs(taskId);
  return path.join(d.evidenceDir, name);
}

export function writeEvidence(taskId, name, payload) {
  return writeJson(evidencePath(taskId, name), payload);
}

/* ── 几何哈希 ─────────────────────────────────────────────────── */

/**
 * 几何摘要：绑定的板级事实（器件位置/朝向/面别 + 铜箔 + 板框 + 层数）。
 *
 * 注意：EDA 侧 agent-observe.js 返回的是对象**数组**（components/lines/vias/pours），
 * 不是计数字段。早期版本按 board.counts?.lines 取值，导致铜箔变化不进哈希——
 * 那会让「读回是否真的变了」永远为假。这里一律从数组长度计算，并对两种输入都成立。
 */
export function geometryHash(board,{legacyAngles=false}={}) {
  const comps = (board.components || [])
    .map((c) => [c.ref, round(c.x), round(c.y), legacyAngles?round(c.rotationDeg):canonicalAngle(round(canonicalAngle(c.rotationDeg))), c.layerId].join(':'))
    .sort();
  const outline = (board.outline?.bbox
    ? ['x' + round(board.outline.bbox.x0), round(board.outline.bbox.y0), round(board.outline.bbox.x1), round(board.outline.bbox.y1)].join(',')
    : 'none');
  const n = (arr, key) => (Array.isArray(arr) ? arr.length : (board.counts?.[key] ?? 0));
  const counts = [
    'L' + n(board.lines, 'lines'),
    'V' + n(board.vias, 'vias'),
    'P' + n(board.pours, 'pours'),
    'C' + n(board.components, 'components'),
  ].join('');
  /* 铜箔内容也要进摘要：只比数量会漏掉「删一段又加一段」的替换 */
  const copper = (board.lines || [])
    .map((l) => [String(l.net), l.layerId, round(l.x1), round(l.y1), round(l.x2), round(l.y2), round(l.widthMil)].join(':'))
    .sort();
  const vias = (board.vias || [])
    .map((v) => [String(v.net), round(v.x), round(v.y), round(v.diameterMil)].join(':'))
    .sort();
  return sha256(stableStringify({
    comps, outline, counts, copper, vias, copperLayers: board.copperLayers ?? null,
    ...(board.nativeStackup ? { nativeStackup: canonicalNativeStackup(board.nativeStackup) } : {}),
    ...(board.solidFills?.length ? { solidFills: board.solidFills.map(x=>stableStringify(x)).sort() } : {}),
    ...(board.unsupportedCopper?.length ? { unsupportedCopper: board.unsupportedCopper.map(x=>stableStringify(x)).sort() } : {}),
  }));
}

function round(v) {
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
}

/* ── 任务文件 ─────────────────────────────────────────────────── */

/* ── 状态迁移校验 ─────────────────────────────────────────────── */

/**
 * 允许的状态迁移表。
 *
 * 为什么要有这张表：任务状态是自动化判断的依据（例如「能否接受写动作」按 status 决定）。
 * 如果允许任意赋值，一条错误路径就能把 FAILED 改成 READY 然后继续写板，
 * 而账上看起来一切正常。这里把不可逆与需要人工介入的边界显式化。
 */
const ALLOWED_TRANSITIONS = Object.freeze({
  /* AWAITING_APPROVAL 是「用户尚未/撤回批准」的落点，所以任何已就绪状态都可以退回它 */
  ANALYZED: ['AWAITING_APPROVAL', 'READY', 'FAILED'],
  AWAITING_APPROVAL: ['READY', 'ANALYZED', 'FAILED'],
  READY: ['ACTIVE', 'PARTIAL_SAVED', 'RECOVERY_REQUIRED', 'FAILED', 'READY', 'AWAITING_APPROVAL'],
  ACTIVE: ['READY', 'ACTIVE', 'PARTIAL_SAVED', 'RECOVERY_REQUIRED', 'FAILED', 'AWAITING_APPROVAL'],
  PARTIAL_SAVED: ['ACTIVE', 'READY', 'PARTIAL_SAVED', 'RECOVERY_REQUIRED', 'FAILED', 'FINALIZING', 'AWAITING_APPROVAL'],
  RECOVERY_REQUIRED: ['READY', 'ACTIVE', 'PARTIAL_SAVED', 'FAILED', 'AWAITING_APPROVAL'],
  FINALIZING: ['PARTIAL_SAVED', 'PCB_VERIFIED', 'RECOVERY_REQUIRED', 'FAILED'],
  /* 终态：只有明确的新一轮（READY）或退回待批能重开，其余一律不许原地复活 */
  FAILED: ['READY', 'ANALYZED'],
  LAYOUT_VERIFIED: ['READY'],
  PCB_VERIFIED: ['READY'],
  GENERATION_VERIFIED: ['READY'],
});

export function validateStateTransition(from, to) {
  if (!TASK_STATES.includes(to)) {
    throw new ProtocolError(ERROR_CODES.PROTOCOL_INVALID, '未知任务状态: ' + to);
  }
  if (from === to) return to;
  const allowed = ALLOWED_TRANSITIONS[from];
  if (!allowed) {
    throw new ProtocolError(ERROR_CODES.PROTOCOL_INVALID, '状态 ' + from + ' 没有声明可迁移目标');
  }
  if (!allowed.includes(to)) {
    throw new ProtocolError(ERROR_CODES.PROTOCOL_INVALID,
      '不允许的状态迁移: ' + from + ' → ' + to + '；允许: ' + allowed.join(' / '),
      { from, to, allowed });
  }
  return to;
}

