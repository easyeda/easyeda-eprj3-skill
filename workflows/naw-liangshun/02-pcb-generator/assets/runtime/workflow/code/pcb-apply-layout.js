/* 把工作流算出的通道布局写进 PCB。
   入参 args.positions = { 位号: { pad: 焊盘号, x, y } }，x/y 是该焊盘的目标位置。
   只平移、不改旋转：旋转会绕封装原点重算所有焊盘，平移的语义最确定。
   一个参考焊盘就能定出整颗器件的位移。 */
const A = __CLI__.args || {};
const out = { ok: false, moved: [], skipped: [] };
try {
  const positions = A.positions || {};
  const comps = (await eda.pcb_PrimitiveComponent.getAll()) || [];
  for (const c of comps) {
    const ref = c.getState_Designator();
    const t = positions[ref];
    if (!t || !Number.isFinite(t.x) || !Number.isFinite(t.y)) continue;
    const id = c.getState_PrimitiveId();
    const pins = (await eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(id)) || [];
    const pin = pins.find((p) => String(p.padNumber) === String(t.pad));
    if (!pin) { out.skipped.push({ ref, reason: 'pad not found: ' + t.pad }); continue; }
    const dx = t.x - pin.x, dy = t.y - pin.y;
    if (Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01) { out.moved.push({ ref, dx: 0, dy: 0 }); continue; }
    await eda.pcb_PrimitiveComponent.modify(id, { x: c.getState_X() + dx, y: c.getState_Y() + dy });
    out.moved.push({ ref, dx: Math.round(dx * 100) / 100, dy: Math.round(dy * 100) / 100 });
  }
  out.saved = (await eda.pcb_Document.save()) === true;
  out.ok = out.saved;
  return out;
} catch (e) {
  out.error = String(e.message || e);
  out.stack = String(e.stack || '').slice(0, 800);
  return out;
}
