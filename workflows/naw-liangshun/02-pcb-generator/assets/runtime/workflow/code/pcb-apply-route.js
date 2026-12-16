/* pcb-apply-route —— 把离线八方向迷宫布线结果写入 PCB。
   输入 route.lines / route.vias 已由 p2-pcbmaze.mjs 生成；这里只做 EDA 图元落盘。
   地网排除与目标宽度来自必需规则合同；不接受窄线占位或缺失宽度。 */
/* 参数可走文件：__argsFile 存在时从盘上读完整参数（与 05-pcb.js 同一约定）。 */
const __rawArgs = __CLI__.args || {};
let A = __rawArgs;
if (__rawArgs.__argsFile) {
  const __f = await eda.sys_FileSystem.readFileFromFileSystem(__rawArgs.__argsFile);
  if (!__f) throw new Error("参数文件读不到: " + __rawArgs.__argsFile);
  A = JSON.parse(await __f.text());
}
const out = { ok: false, lines: 0, vias: 0, skipped: [], failed: [], layers: [] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const GND = new Set(A.contract?.ground.mode === 'route' ? [] : (A.contract?.ground.nets || []));
const isGnd = (n) => GND.has(String(n || ''));
try {
  if(!A.contract?.ok)throw new Error('缺有效必需规则合同');
  if (!A.routeFile) throw new Error('缺 routeFile');
  const routeFile = await eda.sys_FileSystem.readFileFromFileSystem(A.routeFile);
  if (!routeFile) throw new Error('读不到布线文件: ' + A.routeFile);
  const ROUTE = JSON.parse(await routeFile.text());
  // Validate the complete write request before opening/mutating the PCB.
  if(!Array.isArray(ROUTE.lines)||!Array.isArray(ROUTE.vias)||!Array.isArray(ROUTE.report?.failed)||ROUTE.report.failed.length)
    throw new Error('缺少完整且无失败网络的布线结果');
  const neckConsumed=new Map(),approvedWidths=new Set();
  const allowNeck=l=>{
    const target=A.contract.powerNets?.find(p=>p.name===l.net),size=Math.hypot(l.x2-l.x1,l.y2-l.y1);
    for(const e of target?.neckExceptions||[]){
      const p=A.neckPads?.find(p=>p.net===l.net&&(p.k===e.pad||p.ref+'.'+p.num===e.pad)&&(p.through||p.layer===l.layer));
      if(p&&e.reason&&e.layer===l.layer&&l.w>=e.minWidthMil-.005&&Math.max(Math.hypot(l.x1-p.x,l.y1-p.y),Math.hypot(l.x2-p.x,l.y2-p.y))<=e.maxDistanceMil+.005&&(neckConsumed.get(e)||0)+size<=e.maxLengthMil+.005){neckConsumed.set(e,(neckConsumed.get(e)||0)+size);return true;}
    }return false;
  };
  for(const l of ROUTE.lines){
    const target=A.contract.routeWidths?.[l?.net];
    if(!l||isGnd(l.net)||![l.x1,l.y1,l.x2,l.y2,l.w,target].every(Number.isFinite)||l.w<target-.005&&!allowNeck(l)||![1,2,15,16].includes(l.layer))
      throw new Error('走线请求违反地网/几何/目标线宽合同');
    approvedWidths.add(l);
  }
  for(const v of ROUTE.vias)if(!v||isGnd(v.net)||![v.x,v.y,v.diameter,v.holeDiameter,A.contract.routeWidths?.[v.net]].every(Number.isFinite)
    ||v.holeDiameter<=0||v.diameter<=v.holeDiameter)throw new Error('缺失或无效的实际过孔尺寸/网络');
  const info = await eda.dmt_Project.getCurrentProjectInfo();
  const pcbUuid = info.data[0].pcb.uuid;
  await eda.dmt_EditorControl.openDocument(pcbUuid);
  await sleep(1200);
  /* 清掉旧走线/过孔；信号与 GND 扇出都从本次路由结果重新落盘。 */
  const oldLines = await eda.pcb_PrimitiveLine.getAll();
  const delLines = [];
  for (const l of oldLines) { try { delLines.push(l.getState_PrimitiveId()); } catch (e) { } }
  if (delLines.length) await eda.pcb_PrimitiveLine.delete(delLines);
  const oldVias = await eda.pcb_PrimitiveVia.getAll();
  const delVias = [];
  for (const v of oldVias) { try { delVias.push(v.getState_PrimitiveId()); } catch (e) { } }
  if (delVias.length) await eda.pcb_PrimitiveVia.delete(delVias);
  out.removed = { lines: delLines.length, vias: delVias.length };
  const seenLines = new Set();
  for (const l of ROUTE.lines || []) {
    if (!l || isGnd(l.net)) { out.skipped.push({ net: l && l.net, reason: 'gnd' }); continue; }
    const lk = `${l.net}/${l.layer}/${Math.round(l.x1 * 10)}/${Math.round(l.y1 * 10)}/${Math.round(l.x2 * 10)}/${Math.round(l.y2 * 10)}`;
    const rk = `${l.net}/${l.layer}/${Math.round(l.x2 * 10)}/${Math.round(l.y2 * 10)}/${Math.round(l.x1 * 10)}/${Math.round(l.y1 * 10)}`;
    if (seenLines.has(lk) || seenLines.has(rk)) { out.skipped.push({ net: l.net, reason: 'duplicate-line' }); continue; }
    seenLines.add(lk);
    try {
      const w=l.w,target=A.contract.routeWidths?.[l.net];
      if(!approvedWidths.has(l))throw new Error('走线未通过完整目标/收颈预算校验');
      const obj = await eda.pcb_PrimitiveLine.create(l.net, l.layer, l.x1, l.y1, l.x2, l.y2, w);
      if (!obj) throw new Error('create 返回空');
      out.lines++;
    } catch (e) { out.failed.push({ kind: 'line', net: l.net, error: String(e.message || e) }); }
  }
  const seenVias = new Set();
  for (const v of ROUTE.vias || []) {
    if (!v || isGnd(v.net)) { out.skipped.push({ net: v && v.net, reason: 'gnd' }); continue; }
    const vk = `${v.net}/${Math.round(v.x * 10)}/${Math.round(v.y * 10)}`;
    if (seenVias.has(vk)) { out.skipped.push({ net: v.net, reason: 'duplicate-via' }); continue; }
    seenVias.add(vk);
    try {
      if(![v.diameter,v.holeDiameter].every(Number.isFinite)||v.holeDiameter<=0||v.diameter<=v.holeDiameter)throw new Error('缺失或无效的实际过孔尺寸');
      const obj = await eda.pcb_PrimitiveVia.create(v.net, v.x, v.y, v.holeDiameter, v.diameter, 0);
      if (!obj) throw new Error('create 返回空');
      out.vias++;
    } catch (e) { out.failed.push({ kind: 'via', net: v.net, error: String(e.message || e) }); }
  }
  out.layers = [...new Set((ROUTE.lines || []).map((l) => l.layer))].sort((a, b) => a - b);
  out.saved = (await eda.pcb_Document.save()) === true;
  out.ok = out.saved && out.failed.length === 0 && Array.isArray(ROUTE.report?.failed) && ROUTE.report.failed.length === 0;
  if (!out.ok && !out.failed.length) out.error = '布线结果未完整应用/保存';
  return out;
} catch (e) {
  out.error = String(e.message || e);
  out.stack = String(e.stack || '').slice(0, 800);
  return out;
}
