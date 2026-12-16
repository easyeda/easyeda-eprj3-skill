/* 独立会话最终 DRC：保存后重新打开 PCB，避免同会话热检查的瞬态 Connection。 */
const out = { passed: false, count: null, types: [], violations: [] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  /* 冷开会话刚建立时工程可能还没载入，getCurrentProjectInfo 返回空 → 等它就绪 */
  let info = null;
  for (let i = 0; i < 30; i++) {
    try { info = await eda.dmt_Project.getCurrentProjectInfo(); } catch (e) { info = null; }
    if (info && info.data && info.data[0] && info.data[0].pcb && info.data[0].pcb.uuid) break;
    info = null;
    await sleep(1500);
  }
  if (!info) throw new Error('冷开工程 45s 内未载入');
  const pcbUuid = info.data[0].pcb.uuid;
  await eda.dmt_EditorControl.openDocument(pcbUuid);
  await sleep(2500);
  await eda.pcb_Document.save();
  await sleep(1200);
  const drc = await eda.pcb_Drc.check(true, false, true);
  out.passed = await eda.pcb_Drc.check(true, false, false);
  const list = Array.isArray(drc) ? drc : [];
  out.count = Array.isArray(drc) ? list.length : null;
  out.types = list.map((x) => {
    try { const j = typeof x === 'string' ? JSON.parse(x) : x; return j.name + '(' + j.count + ')'; }
    catch (e) { return String(x).slice(0, 80); }
  });
  out.violations = list.slice(0, 30).map((x) => typeof x === 'string' ? x : JSON.stringify(x));
  out.ok = out.passed === true && out.count === 0;
  return out;
} catch (e) {
  out.error = String(e.message || e);
  out.stack = String(e.stack || '').slice(0, 800);
  return out;
}
