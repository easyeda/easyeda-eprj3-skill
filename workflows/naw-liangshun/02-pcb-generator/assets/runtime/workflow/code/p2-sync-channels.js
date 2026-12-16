// 仅同步引擎生成的 Channel ID；不改器件型号、封装、网络或铜箔。
const info = await eda.dmt_Project.getCurrentProjectInfo();
const data = info?.data?.[0];
if (!data?.schematic?.page?.length || !data.pcb?.uuid) throw new Error('工程未载入');
await eda.dmt_EditorControl.openDocument(data.schematic.page[0].uuid);
await new Promise(r => setTimeout(r, 1500));
const file = await eda.sch_ManufactureData.getNetlistFile('channel-sync', 'JLCEDA');
if (!file) throw new Error('原理图网表导出失败');
const schematic = JSON.parse(await file.text());
await eda.dmt_EditorControl.openDocument(data.pcb.uuid);
await new Promise(r => setTimeout(r, 1500));
const components = await eda.pcb_PrimitiveComponent.getAll();
const changes = [];
// 先检查所有身份，再开始串行写，避免输入有歧义时部分修改。
for (const c of components) {
  const uid = c.getState_UniqueId(), ref = c.getState_Designator();
  const expected = schematic.components[uid]?.props;
  if (!expected || expected.Designator !== ref || !expected['Channel ID']) {
    throw new Error(`器件身份不一致 ${ref}:${uid}`);
  }
  changes.push({ c, uid, ref, channel: expected['Channel ID'] });
}
for (const { c, channel } of changes) {
  const updated = await eda.pcb_PrimitiveComponent.modify(c, {
    otherProperty: { ...c.getState_OtherProperty(), 'Channel ID': channel },
  });
  if (!updated) throw new Error(`Channel ID 写入失败 ${c.getState_Designator()}`);
}
const actual = JSON.parse(await eda.pcb_Net.getNetlist('JLCEDA'));
for (const { uid, ref, channel } of changes) {
  if (actual.components[uid]?.props?.['Channel ID'] !== channel) throw new Error(`Channel ID 读回不一致 ${ref}`);
}
const saved = await eda.pcb_Document.save();
if (saved !== true) throw new Error('PCB 保存失败');
const verbose = await eda.pcb_Drc.check(true, false, true);
const drcPassed = await eda.pcb_Drc.check(true, false, false);
return { project: info.friendlyName, saved, drcPassed, changes: changes.map(({ uid, ref, channel }) => ({ uid, ref, channel })),
  drc: verbose.map(v => {
    const parsed = typeof v === 'string' ? JSON.parse(v) : v;
    return { name: parsed.name, count: parsed.count };
  }) };
