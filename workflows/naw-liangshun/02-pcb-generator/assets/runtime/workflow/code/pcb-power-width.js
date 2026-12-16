/* pcb-power-width —— 布线后把电源网络线宽抬到规则档位。
   背景（实测 wei-pcb-ai-20261014-ma04）：全部网络线宽 9.78mil，GND/3V3/P5V 与信号同宽。
   规则源：rules.generated.mjs 的 trace.powerTrunkMinMil（当前 20mil）。
   注入脚本不能 import，所以目标值由调用方（stages/05-pcb.mjs）通过 args 传入；
   未传时用 DEFAULT_MIN_WIDTH_MIL = 20 兜底（与当前编译产物一致）。
   API 依据 api-types.d.ts:22363
     PCB_PrimitiveLine.modify(primitiveId, { net?, layer?, startX?, startY?, endX?, endY?, lineWidth?, primitiveLock? })
   args: { nets?: string[], minWidthMil?: number, layers?: number[], save?: boolean }
   幂等：线宽 >= 目标值的不动。 */
const A = (typeof __CLI__ !== 'undefined' && __CLI__.args) || {};
const DEFAULT_MIN_WIDTH_MIL = 20;
const DEFAULT_POWER_NET = /^(GND|VCC|VDD|\+?\d+V\d*|VBUS|AVCC|P5V|3V3|5V)$/i;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const out = { ok: false, changed: 0, skipped: 0, widths: {}, error: null };

try {
  const info = await eda.dmt_Project.getCurrentProjectInfo();
  if (!info || !info.data || !info.data[0] || !info.data[0].pcb || !info.data[0].pcb.uuid) {
    throw new Error('工程未载入');
  }
  await eda.dmt_EditorControl.openDocument(info.data[0].pcb.uuid);
  await sleep(1500);

  const target = Number(A.minWidthMil);
  const minWidthMil = Number.isFinite(target) && target > 0 ? target : DEFAULT_MIN_WIDTH_MIL;
  const explicitNets = Array.isArray(A.nets) && A.nets.length ? new Set(A.nets) : null;
  const layerFilter = Array.isArray(A.layers) && A.layers.length ? new Set(A.layers) : null;
  out.minWidthMil = minWidthMil;
  out.source = Number.isFinite(target) && target > 0 ? 'args' : 'default(trace.powerTrunkMinMil)';

  const isPowerNet = (net) => explicitNets ? explicitNets.has(net) : DEFAULT_POWER_NET.test(net);

  const all = await eda.pcb_PrimitiveLine.getAll();
  out.totalLines = all.length;
  const perLine = [];
  for (const line of all) {
    let net = '', width = NaN, layer = null, id = null;
    try {
      net = line.getState_Net();
      width = line.getState_LineWidth();
      layer = line.getState_Layer();
      id = line.getState_PrimitiveId();
    } catch (e) { continue; }
    if (!net || !isPowerNet(net)) continue;
    if (layerFilter && !layerFilter.has(layer)) continue;
    if (!Number.isFinite(width)) { out.skipped++; continue; }
    if (width + 1e-6 >= minWidthMil) {
      out.skipped++;
      if (!out.widths[net] || out.widths[net] < width) out.widths[net] = width;
      continue;
    }
    try {
      const updated = await eda.pcb_PrimitiveLine.modify(id, { lineWidth: minWidthMil });
      if (!updated) throw new Error('modify 返回空');
      out.changed++;
      out.widths[net] = minWidthMil;
      perLine.push({ id, net, layer, from: width, to: minWidthMil });
    } catch (e) {
      out.skipped++;
      perLine.push({ id, net, layer, from: width, error: String((e && e.message) || e) });
    }
  }
  out.lines = perLine;
  if (A.save !== false) out.saved = (await eda.pcb_Document.save()) === true;
  out.ok = out.changed >= 0 && !out.error && (A.save === false || out.saved === true);
  if (!out.ok && !out.error) out.error = 'PCB 保存失败';
  return out;
} catch (e) {
  out.error = String((e && e.message) || e);
  out.stack = String((e && e.stack) || '').slice(0, 500);
  return out;
}