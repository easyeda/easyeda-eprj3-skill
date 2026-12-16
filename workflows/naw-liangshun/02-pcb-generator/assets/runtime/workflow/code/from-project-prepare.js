/* Only runs on an isolated copy after schematic/external netlist comparison. */
const A = __CLI__.args || {};
const sleep = ms => new Promise(r => setTimeout(r, ms));
try {
  if (!A.schematicUuid) throw new Error('缺少明确的原理图UUID');
  const entries = p => (p?.data || []).flatMap(entry => entry.schematic ? [{ board: entry, schematic: entry.schematic }]
    : entry.itemType === 'Schematic' ? [{ board: null, schematic: entry }] : []);
  let info, existing, selected;
  for (let i = 0; i < 30; i++) {
    info = await eda.dmt_Project.getCurrentProjectInfo();
    const candidates = entries(info);
    if (candidates.length > 1) throw new Error('工程包含多个原理图，禁止猜测目标或重复身份');
    selected = candidates.find(item => item.schematic.uuid === A.schematicUuid);
    if (info?.uuid && selected) break;
    await sleep(1000);
  }
  if (!info?.uuid || !selected) throw new Error('未读到明确的源原理图，禁止在旧焦点工程上创建PCB');
  if (!selected.board) throw new Error('源原理图已加载但尚未关联Board；先恢复SCH配置或明确建立关联，禁止猜测板子归属');
  existing = selected.board;
  if (existing && existing.pcb && existing.pcb.uuid) return { ok: true, created: false, pcbUuid: existing.pcb.uuid };
  const pageUuid = existing.schematic.page && existing.schematic.page[0] && existing.schematic.page[0].uuid;
  if (!pageUuid) throw new Error('源原理图缺少可聚焦页面');
  await eda.dmt_EditorControl.openDocument(pageUuid);
  await sleep(1500);
  const focused = await eda.dmt_Project.getCurrentProjectInfo();
  if (!focused || focused.uuid !== info.uuid) throw new Error('原理图焦点工程与待创建工程不符');
  const focusedEntries = entries(focused);
  if (focusedEntries.length !== 1 || focusedEntries[0].schematic.uuid !== A.schematicUuid || !focusedEntries[0].board
    || focusedEntries[0].board.pcb?.uuid || focusedEntries[0].board.name !== existing.name) {
    throw new Error('创建前原理图或板子关联已变化');
  }
  const boardName = existing.name || A.boardName;
  if (!boardName) throw new Error('当前Board名称不可读，禁止隐式创建另一块板');
  const pcbUuid = await eda.dmt_Pcb.createPcb(boardName);
  if (!pcbUuid) throw new Error('createPcb未返回UUID');
  for (let i = 0; i < 30; i++) {
    info = await eda.dmt_Project.getCurrentProjectInfo();
    if (info?.uuid !== focused.uuid) throw new Error('PCB创建后工程焦点已变化；保留当前结果等待对账');
    const candidates = entries(info);
    if (candidates.length > 1) throw new Error('PCB创建后原理图范围不唯一；保留当前结果等待对账');
    const linked = candidates.find(item => item.schematic.uuid === A.schematicUuid && item.board?.pcb?.uuid === pcbUuid);
    if (linked) return { ok: true, created: true, pcbUuid, boardName };
    await sleep(1000);
  }
  throw new Error('PCB已创建但关联读回超时');
} catch (e) { return { ok: false, error: String(e.message || e) }; }
