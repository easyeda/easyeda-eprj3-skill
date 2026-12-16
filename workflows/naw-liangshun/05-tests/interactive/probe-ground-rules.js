const info = await eda.dmt_Project.getCurrentProjectInfo();
await eda.dmt_EditorControl.openDocument(info.data[0].pcb.uuid);
return { current: await eda.pcb_Drc.getCurrentRuleConfiguration(),
  nets: await eda.pcb_Drc.getNetRules(), pairs: await eda.pcb_Drc.getNetByNetRules(),
  regions: await eda.pcb_Drc.getRegionRules() };
