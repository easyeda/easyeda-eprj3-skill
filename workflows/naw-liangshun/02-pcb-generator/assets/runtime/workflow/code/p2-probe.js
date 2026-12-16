/* p2-probe —— 冷开载入探针（只读）：返回页数/工程名（B1 坑：sessionId≠工程已加载；06-docs/07 §8）
   pages===6 才算载入成功；若编辑器不认页面会得到 pages=0（06-docs/07 §6.1 坑① 时代的症状） */
try {
  const i = await eda.dmt_Project.getCurrentProjectInfo();
  if (i && i.uuid && i.data && i.data[0] && i.data[0].schematic && Array.isArray(i.data[0].schematic.page)) {
    return {
      friendly: i.friendlyName,
      pages: i.data[0].schematic.page.length,
      titles: i.data[0].schematic.page.map(p => p.title || p.name || ''),
      pcb: !!(i.data[0].pcb && i.data[0].pcb.uuid),
    };
  }
  return null;
} catch (e) {
  return null;
}
