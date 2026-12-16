/* 03-create —— 创建 EPRJ3 文件夹工程并等待加载。args: {friendlyName, slug, description} */
const A = __CLI__.args;
const out = {};
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
try {
  const ret = await eda.dmt_Project.createProject(
    A.friendlyName, A.slug, undefined, undefined, A.description,
    undefined, EDMT_ProjectFileFormat.EPRJ3
  );
  out.createReturn = ret === null ? 'null' : (ret || 'undefined');

  // 可能自动切换到新工程；否则用返回 uuid 打开。
  // ⚠ 压测抓过的坑（10跑2挂）：工程名先出现、schematic/pcb 结构后建好，
  //   只等 friendlyName 会抢跑 → null.uuid。必须等【完整结构】就位。
  const fullStructure = (p) => !!(
    p && p.uuid && p.data && p.data[0] &&
    p.data[0].schematic && p.data[0].schematic.uuid &&
    p.data[0].schematic.page && p.data[0].schematic.page[0] && p.data[0].schematic.page[0].uuid &&
    p.data[0].pcb && p.data[0].pcb.uuid
  );
  let info = null;
  const waitSwitch = async (pred, tries) => {
    for (let i = 0; i < tries; i++) {
      await sleep(1000);
      try {
        const p = await eda.dmt_Project.getCurrentProjectInfo();
        if (fullStructure(p) && pred(p)) return p;
      } catch (e) { /* not ready */ }
    }
    return null;
  };
  info = await waitSwitch(p => p.friendlyName === A.friendlyName, 15);
  if (!info && ret && ret !== 'null' && ret !== 'undefined') {
    try { await eda.dmt_Project.openProject(ret); } catch (e) { /* maybe already open */ }
    info = await waitSwitch(p => p.uuid === ret, 20);
  }
  if (!info) { out.error = 'project not loaded after create (structure incomplete)'; return out; }
  out.projectUuid = info.uuid;
  out.schUuid = info.data[0].schematic.uuid;
  out.pageUuid = info.data[0].schematic.page[0].uuid;
  out.pcbUuid = info.data[0].pcb.uuid;
  out.boardName = info.data[0].name;
  out.ok = true;
  return out;
} catch (e) { out.error = String(e.message || e); out.stack = String(e.stack || '').slice(0, 400); return out; }
