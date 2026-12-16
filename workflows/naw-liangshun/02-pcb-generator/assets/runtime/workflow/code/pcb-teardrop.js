/* pcb-teardrop —— 泪滴：先如实探测官方 API，再决定能不能做。
   探测结论（api-types.d.ts 0.3.53.61b2011d，2026-10-15 复核）：
     · 全库 teardrop 命中 12 处，没有一处是可调用的创建接口。
     · 唯一出现 "TearDrop" 的公开签名是导出参数枚举：
         PCB_ManufactureData.getGerberFile(..., objects?: Array<... | "TearDrop">)   api-types.d.ts:8695
      它只是"导出时是否包含泪滴"的过滤项，不是生成接口。
     · EPCB_PrimitiveType（api-types.d.ts:5888）只有 ARC/COMPONENT/PAD/COMPONENT_PAD/POLYLINE/
       POUR/FILL/REGION/LINE/VIA/DIMENSION/IMAGE/OBJECT/POURED/STRING/ATTRIBUTE —— 没有 TEARDROP。
       所以 pcb_Primitive* 家族里不存在泪滴图元 API。
     · 编辑器内部确实有泪滴：TEARDROP 是原生记录类型（地阔星板 161 条），
       pro-pcb 里由消息总线主题 "addTearDrop" → "tearDropResult" 驱动，
       pro-ui 里由 doCommand("teardrop") 打开参数对话框。这两条都不是公开 API。
   因此本脚本：
     · 只读统计现有泪滴覆盖率（从文档源码里数 TEARDROP 记录）。
     · 没有官方 API 时不伪造调用：返回 ok=false / code=NO_OFFICIAL_TEARDROP_API。
     · 只有显式传 allowUiFallback:true 时才去开编辑器内置泪滴对话框（会弹窗、需人工点"应用"），
       并把"这是人工路径、不是 headless 自动化"写进返回值。
   args: { coverage?: number, allowUiFallback?: boolean, save?: boolean }
   返回: { ok, created, coveragePct, error, code? } */
const A = (typeof __CLI__ !== 'undefined' && __CLI__.args) || {};
const out = { ok: false, created: 0, coveragePct: null, error: null };

/* 关节总数 = 需要长泪滴的位置数：多引脚网络上的过孔 + 通孔焊盘。
   覆盖率口径与 pcb-junctions.mjs / rules.generated.mjs 的 copper.teardropCoverageMinPct 一致。 */
const countJoints = (lines, vias, pads) => {
  const multi = new Map();
  for (const l of lines) if (l.net) multi.set(l.net, (multi.get(l.net) || 0) + 1);
  let joints = 0;
  for (const v of vias) if (v.net && (multi.get(v.net) || 0) > 0) joints++;
  for (const p of pads) if (p.net && (multi.get(p.net) || 0) > 0) joints++;
  return joints;
};

try {
  const info = await eda.dmt_Project.getCurrentProjectInfo();
  if (!info || !info.data || !info.data[0] || !info.data[0].pcb || !info.data[0].pcb.uuid) {
    throw new Error('工程未载入');
  }
  await eda.dmt_EditorControl.openDocument(info.data[0].pcb.uuid);
  await new Promise(r => setTimeout(r, 1500));

  /* 1. 官方 API 存在性探测（不假设、不伪造） */
  out.apiProbe = {
    pcb_PrimitiveTeardrop: typeof eda.pcb_PrimitiveTeardrop,
    pcb_PrimitiveTeardropPoured: typeof eda.pcb_PrimitiveTeardropPoured,
    pcb_Document_teardropMethods: Object.getOwnPropertyNames(Object.getPrototypeOf(eda.pcb_Document || {}))
      .filter(n => /tear/i.test(n)),
    pcb_Primitive_teardropMethods: Object.getOwnPropertyNames(Object.getPrototypeOf(eda.pcb_Primitive || {}))
      .filter(n => /tear/i.test(n)),
    sys_Window_openUI: typeof eda.sys_Window.openUI,
  };
  const hasOfficialApi = out.apiProbe.pcb_PrimitiveTeardrop === 'object'
    || out.apiProbe.pcb_Document_teardropMethods.length > 0
    || out.apiProbe.pcb_Primitive_teardropMethods.length > 0;
  out.hasOfficialApi = hasOfficialApi;

  /* 2. 只读统计：现有泪滴数 / 关节数 / 覆盖率 */
  const lines = (await eda.pcb_PrimitiveLine.getAll()).map(l => {
    try { return { net: l.getState_Net() }; } catch (e) { return { net: '' }; }
  });
  const vias = (await eda.pcb_PrimitiveVia.getAll()).map(v => {
    try { return { net: v.getState_Net(), id: v.getState_PrimitiveId() }; } catch (e) { return { net: '' }; }
  });
  const pads = (await eda.pcb_PrimitivePad.getAll()).map(p => {
    try { return { net: p.getState_Net(), num: p.getState_PadNumber() }; } catch (e) { return { net: '' }; }
  });

  let tears = [];
  try {
    const src = await eda.sys_FileManager.getDocumentSource();
    if (typeof src === 'string') {
      tears = src.split(/\r?\n/).filter(l => l.includes('"type":"TEARDROP"'));
    }
    out.documentSourceRead = typeof src === 'string';
  } catch (e) {
    out.documentSourceError = String((e && e.message) || e);
  }

  const joints = countJoints(lines, vias, pads);
  out.existingTeardrops = tears.length;
  out.joints = joints;
  out.lines = lines.length;
  out.vias = vias.length;
  out.pads = pads.length;
  out.coveragePct = joints > 0 ? Math.round((tears.length / joints) * 1000) / 10 : null;
  out.coverageBasis = 'teardropRecords / (multi-net vias + multi-net through pads)';
  out.targetCoveragePct = Number.isFinite(Number(A.coverage)) ? Number(A.coverage) : null;

  if (hasOfficialApi) {
    /* 走到了这里说明这个版本真的补了官方 API —— 但本脚本没有可依据的签名，不能瞎调。 */
    out.code = 'OFFICIAL_API_PRESENT_BUT_SIGNATURE_UNVERIFIED';
    out.error = '检测到泪滴相关 API 表面，但本地 api-types.d.ts 无签名可依据；请先补探针确认签名后再实现';
    return out;
  }

  out.code = 'NO_OFFICIAL_TEARDROP_API';
  out.officialApiEvidence = [
    'api-types.d.ts:8695 getGerberFile(objects?: [...|"TearDrop"]) —— 仅导出过滤项，非生成接口',
    'api-types.d.ts:5888 EPCB_PrimitiveType 无 TEARDROP 成员',
    '全库 teardrop 命中 12 处，0 处为 create/modify 接口',
  ];
  out.internalPaths = [
    'pro-pcb 消息总线主题 "addTearDrop" → "tearDropResult"（模块内闭包，CLI 沙箱未暴露该总线）',
    'pro-ui doCommand("teardrop") → 泪滴参数对话框（弹窗，需人工点「应用」）',
  ];
  out.error = '无官方泪滴 API：无法在 headless 下程序化生成泪滴（未找到可行路径）';

  /* 3. 显式授权才走人工兜底；默认不动 */
  if (A.allowUiFallback === true) {
    try {
      await eda.sys_Window.openUI('teardrop', {});
      out.uiFallback = { opened: true, note: '已打开编辑器泪滴对话框；这是人工路径，需用户点「应用」，不是 headless 自动化' };
    } catch (e) {
      out.uiFallback = { opened: false, error: String((e && e.message) || e) };
    }
  } else {
    out.uiFallback = { opened: false, note: '未尝试 UI 兜底（需显式传 allowUiFallback:true）' };
  }

  return out;
} catch (e) {
  out.error = String((e && e.message) || e);
  out.stack = String((e && e.stack) || '').slice(0, 500);
  return out;
}