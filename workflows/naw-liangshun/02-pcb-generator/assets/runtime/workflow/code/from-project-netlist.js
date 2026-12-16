/* from-project-netlist —— 只读导出：打开原理图页，导出 Protel2 网表 + JLCEDA 网表（含 Channel ID）。
   用途：从「已有原理图」的工程反推电路契约（器件/网络），喂给 PCB 阶段。
   args: {exportDir}  网表同时落盘到 exports/，便于审查留档。 */
const A = __CLI__.args;
const exportDir = A.exportDir;
const out = { checkpoints: [] };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const cp = (n) => out.checkpoints.push(n);

/* 画布订阅瞬态守卫（同 04-review.js）：该类报错 = RPC 未送达，安全重试 ≤3 次 */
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

/* 工程加载竞态：sessionId 不等于工程已加载。getCurrentProjectInfo() 在就绪前
   返回 undefined（实测约 5-8s 后才返回完整结构），必须轮询等完整结构。 */
const schematicEntries = p => (p?.data || []).flatMap(entry => entry.schematic ? [entry.schematic]
  : entry.itemType === 'Schematic' ? [entry] : []);
let info = null, schematic = null;
for (let i = 0; i < 30; i++) {
  try {
    const p = await eda.dmt_Project.getCurrentProjectInfo(), entries = schematicEntries(p);
    if (entries.length > 1) { out.error = '工程包含多个原理图，必须先明确唯一源原理图'; return out; }
    if (p?.uuid && entries[0]?.uuid && Array.isArray(entries[0].page) && entries[0].page.length) {
      info = p; schematic = entries[0]; break;
    }
  } catch (e) { /* not ready */ }
  await sleep(1000);
}
if (!info) { out.error = '工程加载超时（结构未就绪）'; return out; }

try {
  out.friendlyName = info.friendlyName;
  out.projectUuid = info.uuid;
  out.schematicUuid = schematic.uuid;
  const pages = schematic.page || [];
  out.pageCount = pages.length;
  if (!pages.length) { out.error = '工程没有原理图页'; return out; }
  out.pageTitles = pages.map(p => p.title || p.name || '');

  /* 打开目标原理图的一页，调用原理图级网表导出；多页的实际覆盖仍须由独立网表逐引脚核对。 */
  const pageUuid = pages[0].uuid;
  await settle(() => eda.dmt_EditorControl.openDocument(pageUuid));
  await sleep(2000);
  await settle(() => eda.sch_Document.save());
  await sleep(8000);   // 官方纪律：save 后等 8-10s 让拓扑计算完成
  cp('settle');

  const f = await settle(() => eda.sch_ManufactureData.getNetlistFile('wf-fromproject', 'Protel2'));
  if (!f) { out.error = '网表导出失败（拿不到就说拿不到）'; return out; }
  out.netlistText = await f.text();
  try {
    out.netlistSaved = await eda.sys_FileSystem.saveFileToFileSystem(
      exportDir + '/sch-netlist.net', new Blob([out.netlistText], { type: 'text/plain' }), undefined, true) === true;
  } catch (e) { out.netlistSaveErr = String(e.message || e); }
  cp('netlist');

  /* JLCEDA 网表带 Channel ID —— PCB 侧需要真值，不能猜 $1I(2+i) */
  try {
    const jf = await eda.sch_ManufactureData.getNetlistFile('wf-fromproject-ch', 'JLCEDA');
    if (jf) out.jlcNetlistText = await jf.text();
  } catch (e) { out.channelReadErr = String(e.message || e); }
  cp('channel');

  const comps = await eda.sch_PrimitiveComponent.getAll();
  out.componentCount = comps.length;
  out.componentPositions = {};
  for (const c of comps) { const ref = c.getState_Designator(); if (ref) out.componentPositions[ref] = [c.getState_X(), c.getState_Y()]; }
  out.ok = true;
  return out;
} catch (e) { out.error = String(e.message || e); out.stack = String(e.stack || '').slice(0, 600); return out; }
