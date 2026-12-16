/* agent-act —— 通过官方 API 执行一个已通过检查的动作，并返回真实对象与前后计数。
 *
 * 关键纪律（设计文档 5.2 / UR-29）：
 *   1. 执行前后各读一次对象集合，返回 before/after 计数与新增 ID；不凭 API 返回 true 就算成功。
 *   2. 原生 API 会合并近邻同网导线（既有实测），所以除了新返回的 ID，还要报告
 *      「该网络/该区域对象数量的净变化」，让上层判断是否发生了合并或删除。
 *   3. 本文件不做规则判断——检查在 Node 侧 guard.mjs 已完成。这里只执行并如实回报。
 *
 * 输入 args（走 __argsFile）：{ action, target, parameters, expect: {...} }
 */
const __rawArgs = __CLI__.args || {};
let A = __rawArgs;
const suppliedExecution=__rawArgs.__execution,suppliedArgsHash=__rawArgs.__argsSha256;
const stable=x=>x===null||typeof x!=='object'?JSON.stringify(x):Array.isArray(x)?'['+x.map(stable).join(',')+']'
 :'{'+Object.keys(x).sort().map(k=>JSON.stringify(k)+':'+stable(x[k])).join(',')+'}';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const msg = (e) => String((e && e.message) || e);
const out = { ok: false, action: A.action, created: [], modified: [], before: null, after: null };
const localDispatchState={writeStarted:false,phase:'before-write'};
const receipt=async finished=>{
 const execution=suppliedExecution||A.execution;if(!execution?.finishedPath)return;
 const value={...execution,finished,ok:out.ok,rolledBack:out.rolledBack===true,groundRebuilt:out.groundRebuilt===true,
  created:out.created,restored:out.restored,...(suppliedExecution?localDispatchState:{}),at:new Date().toISOString()};
 if(A.action==='modify_pad_heatwelding')Object.assign(value,{heatSaved:out.heatSaved===true,heatBindingHash:out.heatBindingHash||null});
 if(await eda.sys_FileSystem.saveFileToFileSystem(execution.finishedPath,new Blob([JSON.stringify(value)],{type:'application/json'}))!==true)
  throw Error('执行完成凭证写入失败，必须对账');
};
const verifyViaSet=(actual,expected)=>actual.length===expected.length&&expected.every(e=>actual.some(a=>a.net===e.net&&Math.abs(a.x-e.x)<=.02&&Math.abs(a.y-e.y)<=.02&&actual.filter(x=>x.net===e.net&&Math.abs(x.x-e.x)<=.02&&Math.abs(x.y-e.y)<=.02).length===1));
const idOf = (o) => { try { return o.getState_PrimitiveId(); } catch (e) { return null; } };
const standaloneViaInventory = async (vias, pcbUuid) => {
  const source = await eda.sys_FileManager?.getDocumentSource?.();
  if (typeof source !== 'string' || !source.length || source.length > 16*1024*1024)
    throw new Error('独立过孔精确读回缺少实时文档源');
  const ids = new Set();
  let hasPcbHeader = false;
  for (const line of source.split(String.fromCharCode(10))) {
    if (!line.trim()) continue;
    const separator = line.indexOf('||'), record = line.trimEnd();
    if (separator < 0) throw new Error('独立过孔精确读回遇到损坏源记录');
    const header = JSON.parse(line.slice(0, separator));
    const payload = record.slice(separator + 2);
    const body = JSON.parse(payload.endsWith('|') ? payload.slice(0, -1) : payload);
    if (header.type === 'DOCHEAD') {
      if (hasPcbHeader || body.docType !== 'PCB' || body.uuid !== pcbUuid)
        throw new Error('独立过孔精确读回必须绑定唯一当前 PCB');
      hasPcbHeader = true;
      continue;
    }
    if (!hasPcbHeader) throw new Error('独立过孔精确读回缺少当前 PCB 头');
    if (header.type !== 'VIA') continue;
    if (typeof header.id !== 'string' || !header.id || ids.has(header.id))
      throw new Error('独立过孔精确读回身份不唯一');
    ids.add(header.id);
  }
  if (!hasPcbHeader) throw new Error('独立过孔精确读回缺少当前 PCB 头');
  const apiIds = vias.map(idOf);
  if (apiIds.some(id => typeof id !== 'string' || !id) || new Set(apiIds).size !== apiIds.length
    || [...ids].some(id => apiIds.filter(apiId => apiId === id).length !== 1))
    throw new Error('独立过孔源/API 对象清单不完整');
  return ids;
};
const refreshStandaloneVia = async (via, ids) => {
  const id = idOf(via);
  if (!ids.has(id)) throw new Error('受控过孔不在当前独立过孔源清单中');
  if (via.isAsync?.() !== true || typeof via.reset !== 'function')
    throw new Error('独立过孔精确异步读回不可用');
  await via.reset();
  if (via.isAsync() !== true || idOf(via) !== id)
    throw new Error('独立过孔精确读回改变身份或状态');
};

const snapshot = async () => {
  const comps = (await eda.pcb_PrimitiveComponent.getAll()) || [];
  const lines = (await eda.pcb_PrimitiveLine.getAll()) || [];
  const vias = (await eda.pcb_PrimitiveVia.getAll()) || [];
  const lineIds = lines.map(idOf).filter((v) => v != null);
  const viaIds = vias.map(idOf).filter((v) => v != null);
  const compIds = comps.map(idOf).filter((v) => v != null);
  return {
    counts: { components: comps.length, lines: lines.length, vias: vias.length },
    lineIds, viaIds, compIds,
    lineNets: lines.map((l) => { try { return String(l.getState_Net() || ''); } catch (e) { return ''; } }),
  };
};

try {
  if (__rawArgs.__argsFile) {
    const file=await eda.sys_FileSystem.readFileFromFileSystem(__rawArgs.__argsFile);
    if(!file)throw Error('参数文件读不到: '+__rawArgs.__argsFile);
    const text=await file.text();
    if(suppliedArgsHash&&(typeof nativeDispatchSha256!=='function'||nativeDispatchSha256(text)!==suppliedArgsHash))
      throw Error('Dispatch argument bytes changed after preflight');
    A=JSON.parse(text);
  }
  if(suppliedExecution&&stable(suppliedExecution)!==stable(A.execution))throw Error('Dispatch execution identity differs');
  out.action=A.action;
  if(suppliedExecution)await receipt(false);
  const info = await eda.dmt_Project.getCurrentProjectInfo();
  if (!info?.data?.[0]?.pcb?.uuid) throw new Error('工程未载入（无 PCB 文档）');
  if(suppliedExecution&&(info.data.length!==1||info.data[0].pcb.uuid!==A.pcbUuid))throw Error('PCB identity changed before local dispatch');
  await eda.dmt_EditorControl.openDocument(info.data[0].pcb.uuid);
  /* 提速：固定等待 800ms 改为就绪轮询（器件可读即就绪，最多 800ms）。
     写前快照仍在 Node 侧与登记几何哈希比对，未就绪导致的少读会被 STALE_STATE 拒绝，不会误写。 */
  for (let t = 0; t < 8; t++) {
    try { if (((await eda.pcb_PrimitiveComponent.getAll()) || []).length > 0) break; } catch (e) { /* 继续等 */ }
    await sleep(100);
  }

  out.before = await snapshot();
  if (A.fault?.stage === 'before-write-delay') await sleep(A.fault.delayMs);
  const P = A.parameters || {};
  const T = A.target || {};

  const readPad = async (id,ref) => {
    const pad = await eda.pcb_PrimitivePad.get(id);
    if (!pad) throw new Error('焊盘不存在: ' + id);
    const target=A.heatBinding?.targets.find(t=>t.id===id);
    if(!target)throw Error('Missing pad owner binding');
    const ownerPins=await eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(target.parentId);
    if(!Array.isArray(ownerPins)||ownerPins.filter(p=>p.getState_PrimitiveId()===id).length!==1)
      throw Error('Pad is not a unique member of the bound component');
    const result={ref,parentId:target.parentId,failures:{}};
    for(const [field,getter] of Object.entries({id:'getState_PrimitiveId',
      padNumber:'getState_PadNumber',net:'getState_Net',x:'getState_X',y:'getState_Y',layerId:'getState_Layer',rotationDeg:'getState_Rotation',
      pad:'getState_Pad',hole:'getState_Hole',holeOffsetX:'getState_HoleOffsetX',holeOffsetY:'getState_HoleOffsetY',holeRotation:'getState_HoleRotation',
      metallization:'getState_Metallization',specialPad:'getState_SpecialPad',padType:'getState_PadType',
      mask:'getState_SolderMaskAndPasteMaskExpansion',locked:'getState_PrimitiveLock',heatWelding:'getState_HeatWelding'})){
      if(typeof pad[getter]!=='function')throw Error('Missing pad getter: '+getter);
      const value=pad[getter]();if(value===undefined)throw Error('Undefined pad getter: '+getter);
      result[field]=JSON.parse(JSON.stringify(value));
    }
    return result;
  };

  if (A.action === 'modify_pad_heatwelding') {
    const ids = Array.isArray(P.padIds) ? P.padIds : [];
    const heat = P.heatWelding;
    const binding=A.heatBinding;
    const stable=x=>x===null||typeof x!=='object'?JSON.stringify(x):Array.isArray(x)?'['+x.map(stable).join(',')+']':
      '{'+Object.keys(x).sort().map(k=>JSON.stringify(k)+':'+stable(x[k])).join(',')+'}';
    if (!ids.length || ids.length>16 || new Set(ids).size !== ids.length || ids.some(id => typeof id !== 'string' || !id.trim()))
      throw new Error('焊盘 ID 清单无效');
    if(P.unit!=='mil'||!binding||binding.schema!=='pcb-pad-heatwelding-binding/v1'
      ||binding.beforeHeatHash!==P.expectedPadHeatWeldingHash||!/^[a-f0-9]{64}$/.test(binding.sha256||'')
      ||!Array.isArray(binding.targets)||binding.targets.length!==ids.length
      ||ids.some(id=>binding.targets.filter(t=>t.id===id).length!==1))throw Error('Missing current bound pad heat plan');
    if (heat!==null&&(!heat || typeof heat !== 'object' || Array.isArray(heat)
      || !['Direct-connected', 'Divergent', 'Non-connected'].includes(heat.connectionMethod)
      || Object.keys(heat).some(k => !['connectionMethod', 'divergenceSpacing', 'divergenceLineWidth', 'divergenceAngle'].includes(k))))
      throw new Error('热焊连接参数无效');
    if(heat?.connectionMethod==='Divergent'){
      if(!Number.isFinite(heat.divergenceSpacing)||heat.divergenceSpacing<0||heat.divergenceSpacing>400
        ||!Number.isFinite(heat.divergenceLineWidth)||heat.divergenceLineWidth<=0||heat.divergenceLineWidth>400
        ||!Number.isFinite(heat.divergenceAngle)||Math.abs(heat.divergenceAngle)>360)throw Error('Invalid bounded divergent configuration');
    }else if(heat!==null&&Object.keys(heat).length!==1)throw Error('Ignored divergent fields are not accepted');
    const parents=(await eda.pcb_PrimitiveComponent.getAll())||[];
    for(const t of binding.targets){
      const matches=parents.filter(c=>idOf(c)===t.parentId);
      if(matches.length!==1||matches[0].getState_Designator()!==t.ref||matches[0].getState_PrimitiveLock()!==false)
        throw Error('Heat target parent changed or is locked');
    }
    out.beforePads = [];
    for (const id of ids) {
      const bound=binding.targets.find(t=>t.id===id),before = await readPad(id,bound.ref);
      if (before.net !== P.net||before.locked!==false||stable(before)!==stable(bound))throw Error('Heat target differs from complete bound pad: '+id);
      out.beforePads.push(before);
    }
    out.immediatePads = [];
    for (const id of ids) {
      const modified = await eda.pcb_PrimitivePad.modify(id, { heatWelding: heat });
      if (!modified) throw new Error('焊盘热焊属性修改失败: ' + id);
      out.modified.push({ kind: 'pad-heatwelding', id, heatWelding: heat });
      const bound = binding.targets.find(t => t.id === id);
      const actual = await readPad(id, bound.ref);
      out.immediatePads.push(actual);
      // Stop before touching another pad or rebuilding copper when the API ignored the edit.
      if (stable(actual) !== stable({ ...bound, heatWelding: heat }))
        throw Error('Immediate pad thermal or geometry readback mismatch: ' + id);
    }
    const pours=(await eda.pcb_PrimitivePour.getAll())||[];
    for(const pour of pours){
      let region=await pour.rebuildCopperRegion();
      if(!region)region=await pour.getCopperRegion();
      if(!region?.getState_PourFills()?.length)throw Error('Heat edit pour rebuild failed');
    }
    out.groundRebuilt=true;
    const saved = await eda.pcb_Document.save();
    if (saved !== true) throw new Error('焊盘热焊属性保存未确认');
    out.heatSaved=true;
    await sleep(400);
    out.afterPads = [];
    for (const id of ids) out.afterPads.push(await readPad(id,binding.targets.find(t=>t.id===id).ref));
    out.heatBindingHash=binding.sha256;
  } else if (A.action === 'move_component' || A.action === 'place_component') {
    const comps = (await eda.pcb_PrimitiveComponent.getAll()) || [];
    let comp = null;
    for (const c of comps) {
      const cid = idOf(c);
      const ref = (() => { try { return c.getState_Designator(); } catch (e) { return null; } })();
      if ((T.componentId && cid === T.componentId) || (T.ref && ref === T.ref)) { comp = c; break; }
    }
    if (!comp) throw new Error('目标器件不存在: ' + JSON.stringify(T));
    const cid = idOf(comp);
    const patch = { x: P.x, y: P.y };
    if (Number.isFinite(P.rotationDeg)) patch.rotation = P.rotationDeg;
    if (Number.isFinite(P.layerId)) patch.layer = P.layerId;
    const prev = {
      x: (() => { try { return comp.getState_X(); } catch (e) { return null; } })(),
      y: (() => { try { return comp.getState_Y(); } catch (e) { return null; } })(),
      rotationDeg: (() => { try { return Number(comp.getState_Rotation()) || 0; } catch (e) { return null; } })(),
      layerId: (() => { try { return comp.getState_Layer(); } catch (e) { return null; } })(),
    };
    const r = await eda.pcb_PrimitiveComponent.modify(cid, patch);
    out.modified.push({ componentId: cid, patch, prev, apiReturn: r === true || r === undefined ? r ?? null : r });
  } else if (A.action === 'create_segment') {
    localDispatchState.writeStarted=true;localDispatchState.phase='creating-segment';
    const line = await eda.pcb_PrimitiveLine.create(P.net, P.layerId, P.x1, P.y1, P.x2, P.y2, P.widthMil);
    if (!line) throw new Error('pcb_PrimitiveLine.create 返回空');
    out.created.push({ kind: 'line', id: idOf(line), requested: { net:P.net,layerId:P.layerId,x1:P.x1,y1:P.y1,x2:P.x2,y2:P.y2,widthMil:P.widthMil } });
  } else if (A.action === 'create_via') {
    localDispatchState.writeStarted=true;localDispatchState.phase='creating-via';
    const via = await eda.pcb_PrimitiveVia.create(P.net, P.x, P.y, P.holeMil, P.diameterMil, 0);
    if (!via) throw new Error('pcb_PrimitiveVia.create 返回空');
    out.created.push({ kind: 'via', id: idOf(via) });
  } else if (A.action === 'connect_path') {
    const segs = Array.isArray(P.segments) ? P.segments : [];
    if (!segs.length) throw new Error('connect_path 缺 segments');
    localDispatchState.writeStarted=true;localDispatchState.phase='connecting-path';
    for (const s of segs) {
      const line = await eda.pcb_PrimitiveLine.create(s.net, s.layerId, s.x1, s.y1, s.x2, s.y2, s.widthMil);
      if (!line) throw new Error('导线创建返回空: ' + JSON.stringify(s));
      out.created.push({ kind: 'line', id: idOf(line), requested: s });
      if (A.fault?.stage === 'partial-path-failure' && out.created.length === 1) throw new Error('INJECTED_AFTER_FIRST_PRIMITIVE');
    }
    for (const v of (Array.isArray(P.vias) ? P.vias : [])) {
      const via = await eda.pcb_PrimitiveVia.create(v.net, v.x, v.y, v.holeMil, v.diameterMil, 0);
      if (!via) throw new Error('过孔创建返回空: ' + JSON.stringify(v));
      out.created.push({ kind: 'via', id: idOf(via), requested: v });
    }
  } else if (A.action === 'restore_additions' || A.action === 'restore_replacement') {
    const plan=A.restorePlan;
    const replacement=A.action==='restore_replacement';
    if(plan?.schema!==(replacement?'pcb-local-replacement-restore/v1':'pcb-additive-path-restore/v1')
      ||!Array.isArray(plan.currentLines)||!Array.isArray(plan.currentVias)
      ||replacement&&(!Array.isArray(plan.beforeLines)||!Array.isArray(plan.beforeVias)))throw new Error('缺少受控恢复计划');
    const lines=(await eda.pcb_PrimitiveLine.getAll())||[],vias=(await eda.pcb_PrimitiveVia.getAll())||[];
    const standaloneIds=plan.currentVias.length?await standaloneViaInventory(vias,info.data[0].pcb.uuid):new Set();
    const same=(a,b)=>Math.abs(Number(a)-Number(b))<=.000051;
    if(lines.length!==plan.targetBoard.lines.length+plan.currentLines.length-(replacement?plan.beforeLines.length:0)
      ||vias.length!==plan.targetBoard.vias.length+plan.currentVias.length-(replacement?plan.beforeVias.length:0))throw new Error('恢复执行前对象集合变化');
    for(const p of plan.currentLines){
      const l=lines.find(x=>idOf(x)===p.id);
      if(!l||l.getState_Net()!==p.net||l.getState_Layer()!==p.layerId||!same(l.getState_StartX(),p.x1)||!same(l.getState_StartY(),p.y1)
        ||!same(l.getState_EndX(),p.x2)||!same(l.getState_EndY(),p.y2)||!same(l.getState_LineWidth(),p.widthMil))throw new Error('恢复导线ID或几何变化');
    }
    for(const p of plan.currentVias){
      const v=vias.find(x=>idOf(x)===p.id);
      if(v)await refreshStandaloneVia(v,standaloneIds);
      if(!v||v.getState_Net()!==p.net||!same(v.getState_X(),p.x)||!same(v.getState_Y(),p.y)
        ||!same(v.getState_Diameter(),p.diameterMil)||!same(v.getState_HoleDiameter(),p.holeMil))throw new Error('恢复过孔ID或几何变化');
    }
    if(plan.currentLines.length&&await eda.pcb_PrimitiveLine.delete(plan.currentLines.map(l=>l.id))!==true)throw new Error('恢复删除导线未成功');
    if(A.fault?.stage==='restore-after-delete')throw new Error('INJECTED_RESTORE_AFTER_DELETE');
    if(plan.currentVias.length&&await eda.pcb_PrimitiveVia.delete(plan.currentVias.map(v=>v.id))!==true)throw new Error('恢复删除过孔未成功');
    if(replacement){
      const remainingLines=(await eda.pcb_PrimitiveLine.getAll())||[],remainingVias=(await eda.pcb_PrimitiveVia.getAll())||[];
      if(remainingLines.some(l=>plan.currentLines.some(x=>x.id===idOf(l)))
        ||remainingVias.some(v=>plan.currentVias.some(x=>x.id===idOf(v))))throw new Error('恢复删除后仍有残留');
      for(const v of plan.beforeVias){
        const via=await eda.pcb_PrimitiveVia.create(v.net,v.x,v.y,v.holeMil,v.diameterMil,0);
        if(!via)throw new Error('恢复原过孔创建失败');
        out.created.push({kind:'via',id:idOf(via)});
      }
      for(const s of plan.beforeLines){
        const line=await eda.pcb_PrimitiveLine.create(s.net,s.layerId,s.x1,s.y1,s.x2,s.y2,s.widthMil);
        if(!line)throw new Error('恢复原导线创建失败');
        out.created.push({kind:'line',id:idOf(line)});
        if(A.fault?.stage==='restore-after-first-create')throw new Error('INJECTED_RESTORE_AFTER_FIRST_CREATE');
      }
    }
  } else if (A.action === 'restore_signal') {
    const plan=A.restorePlan;
    if(!Array.isArray(plan?.currentLines)||!Array.isArray(plan?.beforeLines))throw new Error('缺少受控信号线补偿计划');
    const current=(await eda.pcb_PrimitiveLine.getAll()).filter(l=>l.getState_Net()===plan.net);
    const same=(a,b)=>Math.abs(Number(a)-Number(b))<=.0002;
    if(current.length!==plan.currentLines.length||current.some(l=>{
      const p=plan.currentLines.find(x=>x.id===idOf(l));
      return !p||!same(l.getState_StartX(),p.x1)||!same(l.getState_StartY(),p.y1)||!same(l.getState_EndX(),p.x2)||!same(l.getState_EndY(),p.y2)||!same(l.getState_LineWidth(),p.widthMil)||l.getState_Layer()!==p.layerId;
    }))throw new Error('执行时补偿对象或几何已变化');
    await eda.pcb_PrimitiveLine.delete(plan.currentLines.map(l=>l.id));
    if(A.fault?.stage==='restore-after-delete')throw new Error('INJECTED_RESTORE_AFTER_DELETE');
    for(const s of plan.beforeLines){
      const line=await eda.pcb_PrimitiveLine.create(s.net,s.layerId,s.x1,s.y1,s.x2,s.y2,s.widthMil);
      if(!line)throw new Error('原导线补偿创建失败');
      out.created.push({kind:'line',id:idOf(line)});
      if(A.fault?.stage==='restore-after-first-create')throw new Error('INJECTED_RESTORE_AFTER_FIRST_CREATE');
    }
  } else if (A.action === 'apply_route') {
    const plan = A.routePlan;
    if (!Array.isArray(plan?.route?.vias)) throw new Error('缺少受控路径计划');
    const resumeViasOnly=A.resumeViasOnly===true;
    if (out.before.counts.lines || (!resumeViasOnly && out.before.counts.vias) || (await eda.pcb_PrimitivePour.getAll()).length
      || (await eda.pcb_PrimitiveFill.getAll()).some(f=>[1,2,15,16].includes(f.getState_Layer()))) throw new Error('路径写入只支持无线路且无铺铜的布局');
    if (!resumeViasOnly) for (const v of plan.route.vias) {
      const via = await eda.pcb_PrimitiveVia.create(v.net,v.x,v.y,v.holeDiameter,v.diameter,0);
      if (!via) throw new Error('路径过孔创建失败');
      out.created.push({kind:'via',id:idOf(via)});
    }
  } else if (A.action === 'restore_route_partial') {
    const plan=A.restorePlan;
    if(!Array.isArray(plan?.currentVias)||!Array.isArray(plan?.beforeVias)||plan.currentVias.length===0)throw new Error('缺少受控整批过孔回滚计划');
    if(out.before.counts.lines||!out.before.counts.vias)throw new Error('回滚要求仅有计划过孔且无线段');
    const current=(await eda.pcb_PrimitiveVia.getAll())||[];
    const actual=current.map(v=>({net:String(v.getState_Net()||''),x:v.getState_X(),y:v.getState_Y()}));
    if(!verifyViaSet(actual,plan.currentVias))throw new Error('执行时过孔集合或几何已变化');
    await eda.pcb_PrimitiveVia.delete(plan.currentVias.map(v=>v.id));
    await sleep(400);
    const remain=((await eda.pcb_PrimitiveVia.getAll())||[]).length;
    if(remain)throw new Error('过孔回滚后仍有残留');
    out.rolledBack=true;
  } else if (A.action === 'apply_layout') {
    const plan = A.layoutPlan;
    if (!plan?.layout?.positions) throw new Error('缺少绑定布局计划');
    if (out.before.counts.lines || out.before.counts.vias || (await eda.pcb_PrimitivePour.getAll()).length
      || (await eda.pcb_PrimitiveFill.getAll()).some(f=>[1,2,15,16].includes(f.getState_Layer()))) throw new Error('已有铜箔时禁止整板布局');
    const comps = (await eda.pcb_PrimitiveComponent.getAll()) || [];
    for (const c of comps) {
      const ref = c.getState_Designator(), p = plan.layout.positions[ref];
      if (!p) throw new Error('布局计划缺少器件 '+ref);
      await eda.pcb_PrimitiveComponent.modify(idOf(c), { x:p.x, y:p.y, rotation:p.rotation, layer:p.layer });
      out.modified.push({ ref, componentId:idOf(c), position:p });
    }
  } else if (A.action === 'replace_copper') {
    const plan = A.localPlan;
    if (!plan?.beforeLines?.length || !plan?.segments?.length) throw new Error('缺少受控局部替换计划');
    const affectedNets=plan.nets??[plan.net],affected=net=>affectedNets.includes(net);
    if(!Array.isArray(affectedNets)||!affectedNets.length||new Set(affectedNets).size!==affectedNets.length
      ||affectedNets.some(net=>typeof net!=='string'||!net)
      ||[...plan.beforeLines,...plan.segments,...plan.beforeVias??[],...plan.vias??[]].some(c=>!affected(c.net)))
      throw new Error('Invalid exact replacement network inventory');
    const protectedPours=plan.pourProtection?.nativePours;
    const rebuildLocalPours=async()=>{
      if(!protectedPours)return;
      out.groundRebuilt=false;
      const pours=(await eda.pcb_PrimitivePour.getAll())||[];
      if(pours.length!==protectedPours.length||pours.some(p=>!protectedPours.some(x=>x.id===idOf(p))))throw new Error('局部替换铺铜身份变化');
      for(const p of pours){
        let region=await p.rebuildCopperRegion();
        if(!region)region=await p.getCopperRegion();
        if(!region?.getState_PourFills()?.length)throw new Error('局部替换地铜重建失败');
      }
      out.groundRebuilt=true;
    };
    if(protectedPours){
      const pours=(await eda.pcb_PrimitivePour.getAll())||[];
      if(pours.length!==protectedPours.length||pours.some(p=>!protectedPours.some(x=>x.id===idOf(p))))throw new Error('执行前铺铜身份变化');
    }
    const ids = plan.beforeLines.map(l => l.id), beforeVias=plan.beforeVias||[], vias=plan.vias||[],viaIds=beforeVias.map(v=>v.id);
    const near=(a,b,t=.0002)=>Number.isFinite(a)&&Number.isFinite(b)&&Math.abs(a-b)<=t;
    const lineMatches=(l,s)=>l.getState_Net()===s.net&&l.getState_Layer()===s.layerId&&near(l.getState_LineWidth(),s.widthMil)
      &&(near(l.getState_StartX(),s.x1)&&near(l.getState_StartY(),s.y1)&&near(l.getState_EndX(),s.x2)&&near(l.getState_EndY(),s.y2)
        ||near(l.getState_StartX(),s.x2)&&near(l.getState_StartY(),s.y2)&&near(l.getState_EndX(),s.x1)&&near(l.getState_EndY(),s.y1));
    const viaMatches=(v,s,t=.0002)=>v.getState_Net()===s.net&&near(v.getState_X(),s.x)&&near(v.getState_Y(),s.y)
      &&near(v.getState_Diameter(),s.diameterMil,t)&&near(v.getState_HoleDiameter?.()??v.getState_HoleSize?.(),s.holeMil,t);
    const protectedLines=plan.protectedNetLines||[],protectedIds=protectedLines.map(l=>l.id);
    if(plan.parameters?.preserveUnselectedLines===true&&!Array.isArray(plan.protectedNetLines))throw new Error('Missing protected same-net line inventory');
    const assertProtected=lines=>{
      if(protectedLines.some(s=>lines.filter(l=>idOf(l)===s.id&&lineMatches(l,s)).length!==1))
        throw new Error('Protected same-net line identity or geometry changed');
    };
    const netLines = (await eda.pcb_PrimitiveLine.getAll()).filter(l => affected(l.getState_Net()));
    assertProtected(netLines);
    const current=netLines.filter(l=>!protectedIds.includes(idOf(l)));
    const allVias=(await eda.pcb_PrimitiveVia.getAll())||[],oldViaIds=allVias.map(idOf);
    const standaloneIds=beforeVias.length?await standaloneViaInventory(allVias,info.data[0].pcb.uuid):new Set();
    for(const p of beforeVias){
      const via=allVias.find(v=>idOf(v)===p.id);
      if(via)await refreshStandaloneVia(via,standaloneIds);
    }
    if (current.length !== ids.length || current.some(l => !plan.beforeLines.some(s=>s.id===idOf(l)&&lineMatches(l,s)))) throw new Error('执行时导线集合或几何变化');
    if (beforeVias.some(s=>!allVias.some(v=>idOf(v)===s.id&&viaMatches(v,s)))
      ||(beforeVias.length||vias.length||plan.protectedNetLines)&&(current.some(l=>l.getState_PrimitiveLock?.()!==false)
        ||allVias.some(v=>viaIds.includes(idOf(v))&&v.getState_PrimitiveLock?.()!==false))) throw new Error('执行时过孔几何或未锁定证明变化');
    try {
      localDispatchState.writeStarted=true;localDispatchState.phase='replacing-copper';
      if(await eda.pcb_PrimitiveLine.delete(ids)!==true)throw new Error('原导线删除未确认');
      if(((await eda.pcb_PrimitiveLine.getAll())||[]).some(l=>ids.includes(idOf(l))))throw new Error('原导线删除后仍有残留');
      if(viaIds.length&&await eda.pcb_PrimitiveVia.delete(viaIds)!==true)throw new Error('选中过孔删除未确认');
      if(((await eda.pcb_PrimitiveVia.getAll())||[]).some(v=>viaIds.includes(idOf(v))))throw new Error('选中过孔删除后仍有残留');
      if (A.fault?.stage === 'local-after-delete') throw new Error('INJECTED_AFTER_LOCAL_DELETE');
      for (const v of vias) {
        const via=await eda.pcb_PrimitiveVia.create(v.net,v.x,v.y,v.holeMil,v.diameterMil,0);
        if(!via)throw new Error('替代过孔创建失败');
        out.created.push({kind:'via',id:idOf(via),requested:v});
        if(A.fault?.stage==='local-after-first-create'&&out.created.length===1)throw new Error('INJECTED_AFTER_LOCAL_FIRST_CREATE');
      }
      for (const s of plan.segments) {
        const l = await eda.pcb_PrimitiveLine.create(s.net, s.layerId, s.x1, s.y1, s.x2, s.y2, s.widthMil);
        if (!l) throw new Error('替代段创建失败');
        out.created.push({ kind: 'line', id: idOf(l), requested:s });
        if (A.fault?.stage === 'local-after-first-create' && out.created.length === 1) throw new Error('INJECTED_AFTER_LOCAL_FIRST_CREATE');
      }
      assertProtected((await eda.pcb_PrimitiveLine.getAll())||[]);
      await rebuildLocalPours();
    } catch (e) {
      out.replacementError = msg(e);
      try {
        const compensationLines=(await eda.pcb_PrimitiveLine.getAll())||[];
        assertProtected(compensationLines);
        const residualLines = compensationLines.filter(l => affected(l.getState_Net())&&!protectedIds.includes(idOf(l)));
        if(residualLines.some(l=>!ids.includes(idOf(l))&&!out.created.some(x=>x.kind==='line'&&x.id===idOf(l))))throw new Error('补偿前发现无归属导线，禁止扩大删除');
        const residual=residualLines.map(idOf);
        if (residual.length&&await eda.pcb_PrimitiveLine.delete(residual)!==true)throw new Error('补偿前导线清理未确认');
        const cleanedLines=(await eda.pcb_PrimitiveLine.getAll())||[];
        assertProtected(cleanedLines);
        if(cleanedLines.some(l=>affected(l.getState_Net())&&!protectedIds.includes(idOf(l))))throw new Error('补偿前导线仍有残留');
        const compensationVias=(await eda.pcb_PrimitiveVia.getAll())||[];
        const viaResidual=compensationVias.filter(v=>viaIds.includes(idOf(v))
          ||!oldViaIds.includes(idOf(v))&&affected(v.getState_Net()));
        if(viaResidual.length){
          const compensationIds=await standaloneViaInventory(compensationVias,info.data[0].pcb.uuid);
          for(const via of viaResidual)await refreshStandaloneVia(via,compensationIds);
        }
        if(viaResidual.some(v=>!viaIds.includes(idOf(v))&&!vias.some(s=>viaMatches(v,s,.05))))throw new Error('补偿前发现无归属过孔，禁止扩大删除');
        if(viaResidual.length&&await eda.pcb_PrimitiveVia.delete(viaResidual.map(idOf))!==true)throw new Error('补偿前过孔清理未确认');
        if(((await eda.pcb_PrimitiveVia.getAll())||[]).some(v=>viaIds.includes(idOf(v))||!oldViaIds.includes(idOf(v))))throw new Error('补偿前过孔仍有残留');
        out.restored=[];
        for(const v of beforeVias) {
          const via=await eda.pcb_PrimitiveVia.create(v.net,v.x,v.y,v.holeMil,v.diameterMil,0);
          if(!via)throw new Error('原过孔补偿创建失败');
          out.restored.push({kind:'via',id:idOf(via),requested:v});
        }
        for (const s of plan.beforeLines) {
          const l = await eda.pcb_PrimitiveLine.create(s.net, s.layerId, s.x1, s.y1, s.x2, s.y2, s.widthMil);
          if (!l) throw new Error('原导线补偿创建失败');
          out.restored.push({kind:'line',id:idOf(l),requested:s});
        }
        assertProtected((await eda.pcb_PrimitiveLine.getAll())||[]);
        await rebuildLocalPours();
        out.rolledBack = true;
      } catch (restoreError) { out.rollbackError = msg(restoreError); }
      throw e;
    }
  } else if (A.action === 'finish_copper') {
    const plan = A.finishPlan;
    if (!Array.isArray(plan?.tears)) throw new Error('缺少泪滴计划');
    for (const t of plan.tears) {
      const polygon = eda.pcb_MathPolygon.createPolygon(t.path);
      const f = await eda.pcb_PrimitiveFill.create(t.layer, polygon, t.net, 0, 0.2, false);
      if (!f) throw new Error('泪滴实心 FILL 创建失败');
      out.created.push({ kind: 'fill', id: idOf(f) });
    }
    for (const p of (await eda.pcb_PrimitivePour.getAll()) || []) {
      let region = await p.rebuildCopperRegion();
      if (!region) region = await p.getCopperRegion();
      if (!region?.getState_PourFills()?.length) throw new Error('泪滴后地铜重建失败');
    }
    out.groundRebuilt=true;
  } else if (A.action === 'repair_ground_access') {
    const plan = A.groundPlan;
    if (!plan?.repairOnly || !['reservation-only','anchored-ground-fill','anchored-ground-via-fill'].includes(plan.accessMode) || !Array.isArray(plan.vias) || !Array.isArray(plan.accessLines)) throw new Error('缺少受控预留通道地接入修复计划');
    if(plan.accessMode==='anchored-ground-fill'&&(!Array.isArray(plan.fills)||!plan.fills.length||plan.vias.length||plan.accessLines.length))throw Error('Invalid additive ground FILL plan');
    if(plan.accessMode==='anchored-ground-via-fill'&&(!Array.isArray(plan.fills)||!plan.fills.length||plan.fills.length>16||!plan.vias.length||plan.vias.length>8||plan.accessLines.length))throw Error('Invalid explicit ground via/FILL plan');
    if (out.before.lineNets.includes(plan.net)) throw new Error('pour-only 工程已有普通地线，禁止继续地接入修复');
    if ((await eda.pcb_PrimitivePour.getAll()).length !== plan.layers.length) throw new Error('地接入修复前 POUR 数量与计划不符');
    for (const v of plan.vias) {
      const via = await eda.pcb_PrimitiveVia.create(plan.net, v.x, v.y, v.holeMil, v.diameterMil, 0);
      if (!via) throw new Error('地接入孔创建失败');
      out.created.push({ kind:'via', id:idOf(via) });
    }
    if(['anchored-ground-fill','anchored-ground-via-fill'].includes(plan.accessMode))for(const f of plan.fills){
      const fill=await eda.pcb_PrimitiveFill.create(f.layerId,eda.pcb_MathPolygon.createPolygon(f.polygon),plan.net,0,.2,false);
      if(!fill)throw Error('Ground bridge FILL creation failed');
      out.created.push({kind:'fill',id:idOf(fill)});
    }
    // accessLines reserve pour access space; only vias and native pours materialize copper.
    for (const p of (await eda.pcb_PrimitivePour.getAll()) || []) {
      let region=await p.rebuildCopperRegion();
      if(!region)region=await p.getCopperRegion();
      if(!region?.getState_PourFills()?.length)throw new Error('地接入修复后地铜重建失败');
    }
    out.groundRebuilt=true;
  } else if (A.action === 'apply_pours') {
    const plan = A.groundPlan;
    if (!plan || plan.accessMode !== 'reservation-only' || plan.net == null || !Array.isArray(plan.polygon)) throw new Error('缺少受控预留通道地铜计划');
    if (out.before.lineNets.includes(plan.net)) throw new Error('pour-only 工程已有普通地线，禁止继续铺铜');
    if ((await eda.pcb_PrimitivePour.getAll()).length) throw new Error('执行前发现既有 POUR，禁止替换');
    for (const v of plan.vias) {
      const via = await eda.pcb_PrimitiveVia.create(plan.net, v.x, v.y, v.holeMil, v.diameterMil, 0);
      if (!via) throw new Error('地孔创建失败');
      out.created.push({ kind: 'via', id: idOf(via) });
    }
    const polygon = eda.pcb_MathPolygon.createPolygon(plan.polygon);
    for (const layer of plan.layers) {
      const pour = await eda.pcb_PrimitivePour.create(plan.net, layer, polygon, 'solid', false,
        'interactive-' + plan.planHash.slice(0, 12) + '-L' + layer, 1, 0.2, false);
      if (!pour) throw new Error('地铜边框创建失败');
      out.created.push({ kind: 'pour', id: idOf(pour), layerId: layer });
      let region = await pour.rebuildCopperRegion();
      if (!region) region = await pour.getCopperRegion();
      if (!region?.getState_PourFills()?.length) throw new Error('地铜重建未生成填充实体');
    }
    out.groundRebuilt=true;
  } else {
    /* 保存走独立的 agent-save.js；这里不设空分支，否则「看起来支持 save」会误导后续维护者 */
    throw new Error('agent-act 不支持的动作: ' + A.action + '（保存请用 agent-save.js）');
  }

  if (A.fault?.stage === 'after-write-delay') await sleep(A.fault.delayMs);
  await sleep(400);
  out.after = await snapshot();
  /* 净变化：原生合并/删除会在这里显形，不能只看 created */
  out.delta = {
    components: out.after.counts.components - out.before.counts.components,
    lines: out.after.counts.lines - out.before.counts.lines,
    vias: out.after.counts.vias - out.before.counts.vias,
  };
  out.removedLineIds = out.before.lineIds.filter((id) => !out.after.lineIds.includes(id));
  out.removedViaIds = out.before.viaIds.filter((id) => !out.after.viaIds.includes(id));
  out.ok = true;
  localDispatchState.phase='executed';
  return out;
} catch (e) {
  out.error = msg(e);
  out.stack = String(e.stack || '').slice(0, 800);
  /* 执行中途失败：尽力再取一次快照，让上层能做部分写入判断 */
  try { out.partialAfter = await snapshot(); } catch (e2) { out.partialSnapshotError = msg(e2); }
  return out;
} finally {
  /* A renderer-side completion receipt is written only after the invocation stops mutating. */
  await receipt(true);
}
