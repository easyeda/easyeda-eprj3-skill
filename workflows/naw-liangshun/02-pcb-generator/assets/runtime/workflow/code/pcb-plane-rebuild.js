const info = await eda.dmt_Project.getCurrentProjectInfo();
if (!info?.data?.[0]?.pcb?.uuid) throw new Error('工程未载入');
await eda.dmt_EditorControl.openDocument(info.data[0].pcb.uuid);
await new Promise(resolve => setTimeout(resolve, 1500));
const out = { pours: [] };
const pours = [];
for (const layer of [1, 2, 15, 16]) {
  const layerPours = await eda.pcb_PrimitivePour.getAll('GND', layer);
  if (!layerPours.length) throw new Error(`层${layer}缺GND覆铜边框`);
  pours.push(...layerPours);
}
for (const p of pours) {
  const filled = await p.rebuildCopperRegion();
  out.pours.push({ id: p.getState_PrimitiveId(), net: p.getState_Net(), layer: p.getState_Layer(),
    fillCount: filled?.getState_PourFills()?.length ?? 0 });
}
out.rules = { current: await eda.pcb_Drc.getCurrentRuleConfiguration(),
  net: await eda.pcb_Drc.getNetRules(), netByNet: await eda.pcb_Drc.getNetByNetRules(),
  region: await eda.pcb_Drc.getRegionRules() };
out.saved = (await eda.pcb_Document.save()) === true;
out.ok = out.saved && out.pours.every(p => p.fillCount > 0);
return out;
