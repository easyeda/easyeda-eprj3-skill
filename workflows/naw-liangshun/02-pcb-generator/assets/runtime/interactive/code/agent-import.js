/* agent-import —— 在隔离副本上把源原理图的器件与网络导入新建 PCB，并补齐板框。
 *
 * 依据既有实测（05-pcb.js / WORKFLOW.md）：
 *   · pcb_Document.importChanges(schematicUuid, true) 是**强制**导入，保留源器件身份与封装，
 *     不按型号重搜、不猜焊盘映射。失败即停止，不回退到猜测路径。
 *   · 本机 UI 实现的 dialogApply 没有 await 底层 apply；force=true 返回 true 也可能仍在异步放件。
 *     所以只能**轮询事实**，绝不能重复调用导入（否则会重复放件）。
 *   · 原生导入只创建器件，板框仍需独立补齐。
 *
 * 输入 args（走 __argsFile）：{ schematicUuid, expectComponents, outlineMarginMil, createOutline }
 */
const __rawArgs = __CLI__.args || {};
let A = __rawArgs;
if (__rawArgs.__argsFile) {
  const __f = await eda.sys_FileSystem.readFileFromFileSystem(__rawArgs.__argsFile);
  if (!__f) throw new Error('参数文件读不到: ' + __rawArgs.__argsFile);
  A = JSON.parse(await __f.text());
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const msg = (e) => String((e && e.message) || e);
const out = { ok: false };
const sourceIdentity = source => {
  if(typeof source!=='string')throw Error('PCB source must be text');
  const lines=source.split(/\r?\n/);
  const index=lines.findIndex(line=>line.trim());
  if(index<0)throw Error('PCB source is empty');
  const split=lines[index].indexOf('||'),head=JSON.parse(lines[index].slice(0,split));
  const meta=JSON.parse(lines[index].slice(split+2).replace(/\|\s*$/,''));
  if(head.type!=='DOCHEAD'||meta.docType!=='PCB'||!Number.isFinite(meta.updateTime)
    ||!/^\d{13}$/.test(String(meta.version))||!/^[a-f0-9]{16}$/i.test(String(meta.client)))throw Error('Unsupported PCB source header');
  delete meta.updateTime;delete meta.version;delete meta.client;
  lines[index]=JSON.stringify(head)+'||'+JSON.stringify(meta)+'|';
  return lines.join(String.fromCharCode(10));
};

const padBox = (p) => {
  if(p.pad?.[0]==='POLYGON') {
    const path=p.pad[1],ns=Array.isArray(path)?path.filter(v=>typeof v==='number'):[];
    if(!ns.length||ns.length%2||!ns.every(Number.isFinite)||path.some(v=>typeof v!=='number'&&v!=='L'))throw new Error('导入焊盘多边形无法完整读取');
    return {hw:Math.max(...ns.filter((_,i)=>i%2===0).map(x=>Math.abs(x-p.x))),
      hh:Math.max(...ns.filter((_,i)=>i%2===1).map(y=>Math.abs(y-p.y)))};
  }
  let w = null, h = null;
  try {
    if (Array.isArray(p.pad) && p.pad.length >= 3) {
      const pw = Number(p.pad[1]), ph = Number(p.pad[2]);
      if (Number.isFinite(pw) && Number.isFinite(ph)) { w = pw; h = ph; }
    }
  } catch (e) { }
  if(!(w>0&&h>0))throw new Error('导入焊盘尺寸不可读，禁止用缺省尺寸估算');
  const t = (Number(p.rotation) || 0) * Math.PI / 180;
  const cs = Math.abs(Math.cos(t)), sn = Math.abs(Math.sin(t));
  return { hw: (cs * w + sn * h) / 2, hh: (sn * w + cs * h) / 2 };
};

const readBoardPath = (poly) => {
  for (const fn of ['getState_Polygon', 'getState_Path', 'getState_Points']) {
    try {
      if (typeof poly[fn] !== 'function') continue;
      const value = poly[fn]();
      const v = value && typeof value.getSource === 'function' ? value.getSource() : value;
      if (Array.isArray(v) && v.length >= 6) return v;
    } catch (e) { }
  }
  return null;
};

try {
  if (!A.schematicUuid) throw new Error('缺少明确的原理图 UUID');
  const info0 = await eda.dmt_Project.getCurrentProjectInfo();
  if (!info0?.data?.length) throw new Error('工程未载入');
  const entries = info => (info.data || []).flatMap(entry => entry.schematic ? [{ board: entry, schematic: entry.schematic }]
    : entry.itemType === 'Schematic' ? [{ board: null, schematic: entry }] : []);
  const candidates = entries(info0);
  if (candidates.length > 1) throw new Error('工程包含多个原理图，禁止猜测导入目标或重复身份');
  const selected = candidates.find(item => item.schematic.uuid === A.schematicUuid);
  if (!selected) throw new Error('当前工程里找不到指定的原理图；禁止在旧焦点工程上导入');
  const entry = selected.board;
  if (!entry) throw new Error('源原理图已加载但尚未关联Board；先恢复SCH配置或明确建立关联');
  if (!entry.pcb?.uuid) throw new Error('该原理图尚未关联 PCB；先运行 prepare-pcb');
  await eda.dmt_EditorControl.openDocument(entry.pcb.uuid);
  await sleep(1500);
  const focused = await eda.dmt_Project.getCurrentProjectInfo(), focusedEntries = entries(focused || {});
  if (!info0.uuid || focused?.uuid !== info0.uuid || focusedEntries.length !== 1
    || focusedEntries[0].schematic.uuid !== A.schematicUuid || focusedEntries[0].board?.pcb?.uuid !== entry.pcb.uuid) {
    throw new Error('导入前工程或原理图/PCB关联已变化');
  }

  /* 幂等保护：已有器件时不再导入（避免重复放件）。
     但「已有」不等于「已完整」——部分导入（如 6 个里只进了 3 个）同样是 before>0，
     若因此静默通过，上层就会拿一块缺件的板继续操作。所以这里必须核对数量。 */
  let before = ((await eda.pcb_PrimitiveComponent.getAll()) || []).length;
  out.componentsBefore = before;
  const expectCount = Number(A.expectComponents) || 0;
  if (before > 0) {
    out.skippedImport = 'PCB 已有器件，跳过导入（幂等保护，避免重复放件）';
    if (expectCount && before !== expectCount) {
      throw new Error('PCB 已有 ' + before + ' 个器件，与源网表期望的 ' + expectCount
        + ' 个不符：这是部分导入或残留，不能用现有状态继续（旧副本保留，请换新 taskId 重做准备）');
    }
  } else {
    const imported = await eda.pcb_Document.importChanges(A.schematicUuid, true);
    if (imported !== true) throw new Error('原生强制导入原理图失败；保留源器件身份，不回退到按型号重搜');
    out.importReturned = true;
    /* 只轮询事实，不重复导入 */
    out.importReadback = [];
    const expect = expectCount;
    for (let attempt = 0; attempt < 40; attempt++) {
      const comps = (await eda.pcb_PrimitiveComponent.getAll()) || [];
      out.importReadback.push({ attempt, components: comps.length });
      if (expect && comps.length === expect) break;
      if (!expect && comps.length > 0 && attempt > 3) break;
      await sleep(1000);
    }
    before = ((await eda.pcb_PrimitiveComponent.getAll()) || []).length;
    if (expect && before !== expect) {
      throw new Error('原生导入器件数与源网表不符: ' + before + '/' + expect);
    }
    if (before === 0) throw new Error('导入后 PCB 仍为 0 器件');
  }

  const setup = A.setup || {};
  const sameSetupPose = c => {
    const ref=c.getState_Designator(),pos=setup.positions?.[ref],rot=setup.rotations?.[ref],layer=setup.componentLayers?.[ref];
    return (pos==null || Math.hypot(c.getState_X()-pos[0],c.getState_Y()-pos[1])<=.000001)
      && (rot==null || Math.abs((((c.getState_Rotation()-rot)%360)+540)%360-180)<=.000001)
      && (layer==null || c.getState_Layer()===layer);
  };
  const setupChanges = setup.outline || setup.layers!=null && await eda.pcb_Layer.getTheNumberOfCopperLayers()!==setup.layers
    || ((await eda.pcb_PrimitiveComponent.getAll()) || []).some(c=>!sameSetupPose(c));
  const setupVias=(await eda.pcb_PrimitiveVia.getAll())||[];
  let footprintViasProven=false;
  if(setupChanges&&setupVias.length&&!(await eda.pcb_PrimitiveLine.getAll()).length
    &&!(await eda.pcb_PrimitivePour.getAll()).length&&!(await eda.pcb_PrimitiveFill.getAll()).some(f=>[1,2,15,16].includes(f.getState_Layer()))){
    const proof=A.footprintViaInitializationProof;
    if(!proof){
      out.ok=true;out.initializationDeferred=true;out.componentCount=before;out.reason='Current source-bound footprint VIA proof is required';
      return out;
    }
    if(proof.schema!=='footprint-via-initialization/v1'||proof.pcbUuid!==entry.pcb.uuid
      ||typeof proof.documentSource!=='string'||sourceIdentity(proof.documentSource)!==sourceIdentity(await eda.sys_FileManager.getDocumentSource())
      ||!Array.isArray(proof.vias)||proof.vias.length!==setupVias.length)throw Error('封装过孔初始化证明过期或不完整');
    const seen=new Set();
    for(const v of setupVias){
      const id=v.getState_PrimitiveId(),matches=proof.vias.filter(x=>x.id===id),p=matches[0];
      if(seen.has(id)||matches.length!==1||!p.footprintVia||p.footprintVia.schema!=='native-footprint-via/v1'
        ||p.net!==String(v.getState_Net()||'')||p.x!==v.getState_X()||p.y!==v.getState_Y()
        ||p.diameterMil!==Number(v.getState_Diameter())||p.holeMil!==Number(v.getState_HoleDiameter?.()??v.getState_HoleSize?.()??NaN)
        ||p.viaType!==v.getState_ViaType()||p.locked!==v.getState_PrimitiveLock())throw Error('封装过孔初始化 API 读回变化');
      seen.add(id);
    }
    footprintViasProven=true;out.footprintViaCount=setupVias.length;
  }
  if (setupChanges && ((await eda.pcb_PrimitiveLine.getAll()).length || setupVias.length&&!footprintViasProven
    || (await eda.pcb_PrimitivePour.getAll()).length || (await eda.pcb_PrimitiveFill.getAll()).some(f => [1,2,15,16].includes(f.getState_Layer())))) {
    throw new Error('有既有铜箔的 PCB 不允许作为初始化空板修改层数或机械位置');
  }
  if (setup.layers != null) {
    if (![2,4].includes(setup.layers)) throw new Error('非法铜层初始化');
    if (await eda.pcb_Layer.getTheNumberOfCopperLayers() !== setup.layers) {
      await eda.pcb_Layer.setTheNumberOfCopperLayers(setup.layers);
      for (let i=0; i<10 && await eda.pcb_Layer.getTheNumberOfCopperLayers() !== setup.layers; i++) await sleep(200);
    }
    if (await eda.pcb_Layer.getTheNumberOfCopperLayers() !== setup.layers) throw new Error('铜层初始化读回不符');
  }
  out.initialized = [];
  out.unchangedPositions = [];
  for (const c of (await eda.pcb_PrimitiveComponent.getAll()) || []) {
    const ref = c.getState_Designator(), pos = setup.positions?.[ref], rot = setup.rotations?.[ref], layer = setup.componentLayers?.[ref];
    if (pos == null && rot == null && layer == null) continue;
    if (sameSetupPose(c)) {
      out.unchangedPositions.push(ref);
      continue;
    }
    const patch = {};
    if (pos != null) { patch.x=pos[0]; patch.y=pos[1]; }
    if (rot != null) patch.rotation=rot;
    if (layer != null) patch.layer=layer;
    await eda.pcb_PrimitiveComponent.modify(c.getState_PrimitiveId(), patch);
    out.initialized.push({ref,patch});
  }

  /* 器件与焊盘事实 */
  const comps = (await eda.pcb_PrimitiveComponent.getAll()) || [];
  let padTotal = 0;
  let netsTotal = 0;
  const boxes = [];
  for (const c of comps) {
    const pins = (await eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(c.getState_PrimitiveId())) || [];
    padTotal += pins.length;
    for (const p of pins) {
      const b = padBox(p);
      if (Number.isFinite(p.x) && Number.isFinite(p.y)) {
        boxes.push({ x0: p.x - b.hw, x1: p.x + b.hw, y0: p.y - b.hh, y1: p.y + b.hh });
      }
      if (String(p.net || '')) netsTotal++;
    }
  }
  out.componentCount = comps.length;
  out.padCount = padTotal;
  out.assignedPadCount = netsTotal;

  /* 板框：缺失时按器件实际外框 + margin 估算矩形，并明确标注 estimated */
  const polys = (await eda.pcb_PrimitivePolyline.getAll()) || [];
  const existingOutline = polys.find((p) => { try { return p.getState_Layer() === 11; } catch (e) { return false; } });
  if (existingOutline) {
    const path = readBoardPath(existingOutline);
    out.outline = { created: false, existing: true, readable: !!path, coords: path ? path.length : null };
  } else if (boxes.length && A.createOutline !== false) {
    const margin = Number(A.outlineMarginMil) || 100;
    const x0 = Math.floor(Math.min(...boxes.map((b) => b.x0)) - margin);
    const y0 = Math.floor(Math.min(...boxes.map((b) => b.y0)) - margin);
    const x1 = Math.ceil(Math.max(...boxes.map((b) => b.x1)) + margin);
    const y1 = Math.ceil(Math.max(...boxes.map((b) => b.y1)) + margin);
    const path = setup.outline || [x0, y0, 'L', x1, y0, x1, y1, x0, y1, x0, y0];
    const poly = await eda.pcb_PrimitivePolyline.create('', 11, eda.pcb_MathPolygon.createPolygon(path), 10, false);
    if (!poly) throw new Error('创建估算板框失败');
    out.outline = {
      created: true, existing: false, estimated: !setup.outline,
      path, marginMil: setup.outline ? null : margin,
      note: setup.outline ? '采用项目显式板框，实际顶点由初始化读回逐项核对'
        : '板框由器件实际焊盘外框 + ' + margin + 'mil 边距估算，不是已确认的机械尺寸',
    };
  } else {
    out.outline = { created: false, existing: false, error: '无板框且无法估算（没有焊盘几何）' };
  }

  out.layers = await (async () => { try { return await eda.pcb_Layer.getTheNumberOfCopperLayers(); } catch (e) { return null; } })();
  out.saved = (await eda.pcb_Document.save()) === true;
  if (!out.saved) throw new Error('初始化保存未返回 true');
  out.ok = true;
  return out;
} catch (e) {
  out.error = msg(e);
  out.stack = String(e.stack || '').slice(0, 800);
  return out;
}
