/* 04-review —— 保存→等待拓扑→原理图 DRC→导出网表/SVG/PNG（落工程 exports 目录）。
   args: {exportDir}   网表文本随返回值带回，由 Node 侧做逐 pin 连接验收。 */
const A = __CLI__.args;
const exportDir = A.exportDir;
const out = { checkpoints: [] };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const cp = (n) => out.checkpoints.push(n);

/* 画布订阅瞬态守卫（同 05-pcb.js）：该类报错=RPC未送达，安全重试≤3次×1.5s */
const SUB_ERR = /订阅|画布/;
const settle = async (fn) => {
  for (let i = 0; i < 3; i++) {
    try { return await fn(); } catch (e) {
      const msg = String((e && e.message) || e);
      if (!SUB_ERR.test(msg)) throw e;
      out.settleRetries = (out.settleRetries || 0) + 1;
      if (i === 2) throw e;
      await sleep(1500);
    }
  }
};

try {
  const info = await eda.dmt_Project.getCurrentProjectInfo();
  const pageUuid = info.data[0].schematic.page[0].uuid;
  await settle(() => eda.dmt_EditorControl.openDocument(pageUuid));
  await sleep(2000);
  await eda.sch_Document.save();
  await sleep(8000); // 官方纪律：save 后等 8-10s 让拓扑计算完成
  cp('settle');

  // DRC：verbose 数组 + 布尔双查，如实三态
  const violations = await settle(() => eda.sch_Drc.check(true, false, true));
  const passed = await settle(() => eda.sch_Drc.check(true, false, false));
  out.drc = {
    passed,
    count: Array.isArray(violations) ? violations.length : null,
    violations: Array.isArray(violations)
      ? violations.slice(0, 50).map(v => (typeof v === 'string' ? v : JSON.stringify(v)))
      : String(violations),
  };
  cp('drc');

  // 网表（Protel2 文本；连接验收的数据源）
  try {
    const f = await eda.sch_ManufactureData.getNetlistFile('wf-netlist', 'Protel2');
    if (f) {
      out.netlistText = await f.text();
      const r = await eda.sys_FileSystem.saveFileToFileSystem(exportDir + '/sch-netlist.net', new Blob([out.netlistText], { type: 'text/plain' }), undefined, true);
      out.netlistSaved = r === true;
    }
  } catch (e) { out.netlistErr = String(e.message || e); }
  cp('netlist');

  // SVG + PNG 存档
  try {
    const svg = await eda.sch_ManufactureData.getSvgFile('wf-schematic');
    if (svg) { const r = await eda.sys_FileSystem.saveFileToFileSystem(exportDir + '/schematic.svg', svg, undefined, true); out.svg = { size: svg.size, saved: r === true }; }
  } catch (e) { out.svgErr = String(e.message || e); }
  try {
    const png = await eda.sch_ManufactureData.getPngFile('wf-schematic', { width: 1400 });
    if (png) { const r = await eda.sys_FileSystem.saveFileToFileSystem(exportDir + '/schematic.png', png, undefined, true); out.png = { size: png.size, saved: r === true }; }
  } catch (e) { out.pngErr = String(e.message || e); }
  cp('export');

  // 组件读回（位号唯一性检查的原始数据）
  const comps = await eda.sch_PrimitiveComponent.getAll();
  out.components = comps.map(c => ({ ref: c.getState_Designator(), type: c.getState_ComponentType() }));
  out.ok = true;
  return out;
} catch (e) { out.error = String(e.message || e); out.stack = String(e.stack || '').slice(0, 600); return out; }
