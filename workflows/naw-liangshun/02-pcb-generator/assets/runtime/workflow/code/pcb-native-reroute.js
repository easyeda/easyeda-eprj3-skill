/* 用嘉立创原生 autoRouting 补布离线布线器没布通的网络。
   保留已有导线/过孔（existingPrimitiveMode=keep），只布指定网络，只用板子真实存在的铜层。
   必须在 GND 铺铜之前调用：铺铜存在时原生布线器会把它当障碍。 */
const A = __CLI__.args || {};
const out = { ok: false, attempted: false };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  const nets = Array.isArray(A.nets) ? A.nets.filter(Boolean) : [];
  if (!nets.length) { out.ok = true; out.skipped = 'no failed nets'; return out; }
  const info = await eda.dmt_Project.getCurrentProjectInfo();
  await eda.dmt_EditorControl.openDocument(info.data[0].pcb.uuid);
  await sleep(1500);
  out.attempted = true;
  out.nets = nets;
  const t0 = Date.now();
  out.result = await eda.pcb_Document.autoRouting({
    RoutingNets: nets,
    layers: Array.isArray(A.layers) && A.layers.length ? A.layers : [1, 2],
    existingPrimitiveMode: 'keep',
    optimization: 1,
    cornerStyle: A.cornerStyle ?? 0,
  });
  out.wallMs = Date.now() - t0;
  out.saved = (await eda.pcb_Document.save()) === true;
  out.ok = out.saved;
  return out;
} catch (e) {
  out.error = String(e.message || e);
  out.stack = String(e.stack || '').slice(0, 800);
  return out;
}
