/* 用 cleanCopper 的结果替换非 GND 线：合并共线、删除退化微段、保留盘心/孔节点。 */
/* 参数可走文件：__argsFile 存在时从盘上读完整参数（与 05-pcb.js 同一约定）。 */
const __rawArgs = __CLI__.args || {};
let A = __rawArgs;
if (__rawArgs.__argsFile) {
  const __f = await eda.sys_FileSystem.readFileFromFileSystem(__rawArgs.__argsFile);
  if (!__f) throw new Error("参数文件读不到: " + __rawArgs.__argsFile);
  A = JSON.parse(await __f.text());
}
const out = { ok: false, removed: 0, created: 0, failed: [] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  if (!A.lineFile) throw new Error('缺 lineFile');
  const f = await eda.sys_FileSystem.readFileFromFileSystem(A.lineFile);
  if (!f) throw new Error('读不到线文件: ' + A.lineFile);
  const data = JSON.parse(await f.text());
  const lines = Array.isArray(data) ? data : data.lines || [];
  if (![A.expectedLines, A.expectedVias, A.expectedComponents, A.groundNets].every(Array.isArray)) throw new Error('缺清理前铜箔/元件快照或地网定义，禁止替换');
  const ground = new Set(A.groundNets);
  if (lines.some(l => !l || !l.net || ground.has(l.net) || ![l.x1,l.y1,l.x2,l.y2,l.w,l.layer].every(Number.isFinite) || l.w <= 0)) throw new Error('替换线无效或含普通地线');
  const info = await eda.dmt_Project.getCurrentProjectInfo();
  const pcbUuid = info.data[0].pcb.uuid;
  await eda.dmt_EditorControl.openDocument(pcbUuid);
  await sleep(1000);
  const old = await eda.pcb_PrimitiveLine.getAll();
  const liveLines = old.map(l => ({ net: l.getState_Net(), layer: l.getState_Layer(),
    x1: l.getState_StartX(), y1: l.getState_StartY(), x2: l.getState_EndX(), y2: l.getState_EndY(), w: l.getState_LineWidth() }));
  const liveVias = (await eda.pcb_PrimitiveVia.getAll()).map(v => ({ net: v.getState_Net(), x: v.getState_X(), y: v.getState_Y(), diameter: v.getState_Diameter(), holeDiameter: v.getState_HoleDiameter() }));
  const liveComponents = (await eda.pcb_PrimitiveComponent.getAll()).map(c => ({ ref: c.getState_Designator(), x: c.getState_X(), y: c.getState_Y(), rotation: c.getState_Rotation(), layer: c.getState_Layer() }));
  const matches = (actual, expected, keys) => {
    if (actual.length !== expected.length) return false;
    const available = [...actual];
    for (const e of expected) {
      const i = available.findIndex(a => keys.every(k => typeof e[k] === 'number' ? Number.isFinite(a[k]) && Math.abs(a[k] - e[k]) <= .001 : a[k] === e[k]));
      if (i < 0) return false;
      available.splice(i, 1);
    }
    return true;
  };
  if (!matches(liveLines, A.expectedLines, ['net','layer','x1','y1','x2','y2','w'])
    || !matches(liveVias, A.expectedVias, ['net','x','y','diameter','holeDiameter'])
    || !matches(liveComponents, A.expectedComponents, ['ref','x','y','rotation','layer'])) throw new Error('清理计划后铜箔或元件已变化，停止且不修改；须重新读取并验收');
  const drop = [];
  for (const l of old) if (!ground.has(l.getState_Net())) drop.push(l.getState_PrimitiveId());
  if (drop.length) { await eda.pcb_PrimitiveLine.delete(drop); out.removed = drop.length; }
  for (const l of lines) {
    try {
      const obj = await eda.pcb_PrimitiveLine.create(l.net, l.layer, l.x1, l.y1, l.x2, l.y2, l.w);
      if (!obj) throw new Error('create 返回空');
      out.created++;
    } catch (e) { out.failed.push({ net: l.net, error: String(e.message || e) }); }
  }
  out.saved = (await eda.pcb_Document.save()) === true;
  out.ok = out.saved && out.failed.length === 0;
  return out;
} catch (e) {
  out.error = String(e.message || e);
  out.stack = String(e.stack || '').slice(0, 800);
  return out;
}
