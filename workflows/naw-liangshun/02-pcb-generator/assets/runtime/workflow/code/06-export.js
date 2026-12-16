/* 06-export —— 制造文件全套导出。
   PCB: Gerber/BOM/PnP/PDF/网表 + STEP 3D/飞针测试/测试点/IPC-D-356A；
   原理图: SVG/PNG/网表/BOM/PDF。全部写入工程目录 exports/（白名单内），由 Node 侧拷贝进 reports。
   args: {exportDir} */
const A = __CLI__.args;
const exportDir = A.exportDir;
const out = { checkpoints: [] };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const cp = async (n) => {
  out.checkpoints.push(n);
  if (A.progressFile) {
    const file = new File([JSON.stringify({ ...out, updatedAt: new Date().toISOString() })], 'progress.json');
    const saved = await eda.sys_FileSystem.saveFileToFileSystem(A.progressFile, file, undefined, true);
    if (saved !== true) throw new Error('导出进度写入失败');
  }
};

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

const saveFile = async (file, name) => {
  if (!file) return { name, missing: true };
  const r = await eda.sys_FileSystem.saveFileToFileSystem(exportDir + '/' + name, file, undefined, true);
  return { name, size: file.size, saved: r === true, err: r === true ? undefined : r };
};

/** 引擎给的 File.name 扩展名不确定时，从真实文件名推导（无扩展名 → fallback） */
const extOf = (file, fallback) =>
  (file && typeof file.name === 'string' && file.name.includes('.'))
    ? file.name.slice(file.name.lastIndexOf('.'))
    : fallback;

try {
  const info = await eda.dmt_Project.getCurrentProjectInfo();
  const pcbUuid = info.data[0].pcb.uuid;
  const pageUuid = info.data[0].schematic.page[0].uuid;

  // 1. PCB 侧
  const pcbTab = await settle(() => eda.dmt_EditorControl.openDocument(pcbUuid));
  if (await eda.dmt_EditorControl.activateDocument(pcbTab) !== true) throw new Error('PCB导出页激活失败');
  await sleep(2500);
  out.pcbSaved = await eda.pcb_Document.save();
  await cp('pcb-save');
  try { out.gerber = await saveFile(await eda.pcb_ManufactureData.getGerberFile('wf-gerber'), 'gerber.zip'); } catch (e) { out.gerber = { err: String(e.message || e) }; }
  try { out.bom = await saveFile(await eda.pcb_ManufactureData.getBomFile('wf-bom', 'csv'), 'bom.csv'); } catch (e) { out.bom = { err: String(e.message || e) }; }
  try { out.pnp = await saveFile(await eda.pcb_ManufactureData.getPickAndPlaceFile('wf-pnp', 'csv', 'mm'), 'pnp.csv'); } catch (e) { out.pnp = { err: String(e.message || e) }; }
  try { out.pdf = await saveFile(await eda.pcb_ManufactureData.getPdfFile('wf-pcb-pdf'), 'pcb.pdf'); } catch (e) { out.pdf = { err: String(e.message || e) }; }
  try { out.pcbNetlist = await saveFile(await eda.pcb_ManufactureData.getNetlistFile('wf-pcb-net', 'Protel2'), 'pcb-netlist.net'); } catch (e) { out.pcbNetlist = { err: String(e.message || e) }; }
  // 制造/测试扩展包（doc api 查得的 4 个生产资料接口，参考文档未收录）：
  await cp('pcb-basic-exports');
  try {
    out.step = await saveFile(
      await eda.pcb_ManufactureData.get3DFile('wf-3d', 'step', ['Component Model', 'Via'], 'Outfit', true),
      'board.step');
  } catch (e) { out.step = { err: String(e.message || e) }; }
  try {
    const fp = await eda.pcb_ManufactureData.getFlyingProbeTestFile('wf-flying-probe');
    // 实测（2026-09-30）：飞针文件无扩展名，真实内容是 PK zip（内含 FlyingProbeTesting_*.json）→ 固定 .zip
    out.flyingProbe = await saveFile(fp, 'flying-probe.zip');
  } catch (e) { out.flyingProbe = { err: String(e.message || e) }; }
  try { out.testPoint = await saveFile(await eda.pcb_ManufactureData.getTestPointFile('wf-testpoint', 'csv'), 'testpoint.csv'); } catch (e) { out.testPoint = { err: String(e.message || e) }; }
  try {
    const ipc = await eda.pcb_ManufactureData.getIpcD356AFile('wf-ipc356a');
    // 实测：引擎名带 .356a 扩展（内容是 IPC-D-356A 文本）→ 沿用真实扩展
    out.ipc356a = await saveFile(ipc, 'ipc-d-356a' + extOf(ipc, '.txt'));
  } catch (e) { out.ipc356a = { err: String(e.message || e) }; }
  await cp('pcb-exports');

  // 2. 原理图侧
  const schTab = await settle(() => eda.dmt_EditorControl.openDocument(pageUuid));
  if (await eda.dmt_EditorControl.activateDocument(schTab) !== true) throw new Error('原理图导出页激活失败');
  await sleep(2500);
  try { out.schSvg = await saveFile(await eda.sch_ManufactureData.getSvgFile('wf-sch'), 'schematic.svg'); } catch (e) { out.schSvg = { err: String(e.message || e) }; }
  try {
    const image = await eda.sch_ManufactureData.getPngFile('wf-sch', { width: 1400 });
    out.schPng = await saveFile(image, 'schematic' + extOf(image, '.png'));
  } catch (e) { out.schPng = { err: String(e.message || e) }; }
  try { out.schNetlist = await saveFile(await eda.sch_ManufactureData.getNetlistFile('wf-sch-net', 'Protel2'), 'sch-netlist.net'); } catch (e) { out.schNetlist = { err: String(e.message || e) }; }
  try { out.schBom = await saveFile(await eda.sch_ManufactureData.getBomFile('wf-sch-bom', 'csv'), 'sch-bom.csv'); } catch (e) { out.schBom = { err: String(e.message || e) }; }
  try {
    out.schPdf = await saveFile(
      await eda.sch_ManufactureData.getExportDocumentFile('wf-sch-pdf', 'PDF', { theme: 'Default', lineWidth: 'Default' }, 'Current Schematic', { range: 'All', outputMethod: 'Merged sheet' }),
      'schematic.pdf');
  } catch (e) { out.schPdf = { err: String(e.message || e) }; }
  await cp('sch-exports');

  out.allSaved = [out.gerber, out.bom, out.pnp, out.pdf, out.pcbNetlist,
    out.step, out.flyingProbe, out.testPoint, out.ipc356a,
    out.schSvg, out.schPng, out.schNetlist, out.schBom, out.schPdf]
    .every(x => x && x.saved === true && x.size > 0);
  out.ok = out.allSaved;
  return out;
} catch (e) { out.error = String(e.message || e); out.stack = String(e.stack || '').slice(0, 600); return out; }
