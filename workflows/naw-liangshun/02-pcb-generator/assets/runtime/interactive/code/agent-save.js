/* agent-save —— 保存原生工程并回报实际结果。
 *
 * 纪律：pcb_Document.save() 的返回值不是「已落盘」的证据，
 * 上层还会在关闭写会话后用新会话冷开读回（finalize）。本脚本如实返回
 * 调用结果与保存前后对象计数，便于对账。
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
try {
  const info = await eda.dmt_Project.getCurrentProjectInfo();
  if (!info?.data?.[0]?.pcb?.uuid) throw new Error('工程未载入（无 PCB 文档）');
  await eda.dmt_EditorControl.openDocument(info.data[0].pcb.uuid);
  await sleep(600);
  out.counts = {
    components: ((await eda.pcb_PrimitiveComponent.getAll()) || []).length,
    lines: ((await eda.pcb_PrimitiveLine.getAll()) || []).length,
    vias: ((await eda.pcb_PrimitiveVia.getAll()) || []).length,
    pours: null,
  };
  try { out.counts.pours = ((await eda.pcb_PrimitivePour.getAll()) || []).length; } catch (e) { out.counts.pours = null; }
  const r = await eda.pcb_Document.save();
  out.saveReturned = r === true ? true : r === false ? false : r ?? null;
  out.ok = r === true;
  if (!out.ok) out.error = 'pcb_Document.save() 未返回 true，不能认为已保存';
  return out;
} catch (e) {
  out.error = msg(e);
  out.stack = String(e.stack || '').slice(0, 800);
  return out;
}
