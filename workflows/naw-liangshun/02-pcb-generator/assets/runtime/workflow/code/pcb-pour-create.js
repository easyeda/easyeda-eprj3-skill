/* pcb-pour-create —— 布线后按铜层创建 GND（或指定网络）实心铺铜边框，并逐个 rebuild 复核填充。
   用途：补齐 pcb-plane-rebuild.js 只 rebuild、不 create 的缺口（Codex 线此前没有创建脚本）。
   API 依据（嘉立创 EDA 专业版 api-types.d.ts，0.3.53.61b2011d；活体探针 pour-probe.js 已验签名）：
     pcb_PrimitivePour.create(net, layer, complexPolygon, pourFillMethod?, preserveSilos?,
                              pourName?, pourPriority?, lineWidth?, primitiveLock?)
       → Promise<IPCB_PrimitivePour | undefined>；官方示例注明 net 不能传空字符串。
       没有「一键铺铜」接口（公开 API 无 pourAll/autoPour 之类），必须逐个铜层调一次。
     第三个参数 complexPolygon 必须由调用方提供，API 不会自动按板框生成 → 本脚本显式读出板框 POLY 再转多边形。
     pour.rebuildCopperRegion() → Promise<IPCB_PrimitivePoured | undefined>  // 单对象方法，不是全板方法
     poured.getState_PourFills() → Array；length > 0 才算真有填充（POUR 边框存在 ≠ 有填充）
     pcb_PrimitivePoured.create() 是 @internal（调用无效），填充只能由 rebuildCopperRegion 生成；
     官方示例同时提示：纯 API 创建的覆铜调 rebuild 可能抛内部错误 → 本脚本 catch 后读回复核，不静默当成功。
     pcb_PrimitivePour.getAll(net?, layer?, lock?) / pcb_Layer.getTheNumberOfCopperLayers()
     pcb_PrimitivePolyline.getAll()（layer 11 = 板框）→ pcb_MathPolygon.createPolygon(path)
   时序约束：铺铜必须在布线之后创建。板级 POUR 先于 autoRouting 存在会把 keep 模式第二遍布线
     堵到 9/12 布通率（由历史实测轨迹与多轮验证得出）。
     流水线固定顺序：布线 → 铺铜创建(pcb-pour-create) → 填充重建(pcb-plane-rebuild) → 冷开验证(p2-verify)。
   args: { netName?: 'GND', layers?: number[] }
     layers 缺省按实际铜层数取：2 层 → [1,2]，4 层 → [1,2,15,16]。
     另接受 outlinePath?: number[] 覆盖板框来源（默认读 layer 11 的 POLY）。
   返回 plain object：{ ok, created:[], skipped:[], failed:[], pours:[], error? } —— 不往外抛异常。
   幂等：该层已有同网络 POUR → 跳过创建，只做只读填充复核。 */
/* 参数可走文件：__argsFile 存在时从盘上读完整参数（与 05-pcb.js 同一约定）。 */
const __rawArgs = __CLI__.args || {};
let A = __rawArgs;
if (__rawArgs.__argsFile) {
  const __f = await eda.sys_FileSystem.readFileFromFileSystem(__rawArgs.__argsFile);
  if (!__f) throw new Error("参数文件读不到: " + __rawArgs.__argsFile);
  A = JSON.parse(await __f.text());
}
const out = { ok: false, created: [], skipped: [], failed: [], pours: [] };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const msg = (e) => String((e && e.message) || e);

/* 板框路径读取：api-types 公开的是 PCB_PrimitivePolyline.getState_Polygon()，
   而仓库既有脚本用的是 getState_Path()（两者只差字段名）。按顺序试探，取第一个给出坐标序列的，
   避免版本差异导致误报；一个都读不到就报错退出，绝不伪造矩形。 */
const readBoardPath = (poly) => {
  for (const fn of ['getState_Polygon', 'getState_Path', 'getState_Points']) {
    try {
      if (typeof poly[fn] !== 'function') continue;
      const value = poly[fn]();
      const v = value && typeof value.getSource === 'function' ? value.getSource() : value;
      if (Array.isArray(v) && v.length >= 6) return { path: v, from: fn };
    } catch (e) { /* 试下一个取值器 */ }
  }
  return null;
};

try {
  const info = await eda.dmt_Project.getCurrentProjectInfo();
  if (!info?.data?.[0]?.pcb?.uuid) throw new Error('工程未载入（无 PCB 文档）');
  await eda.dmt_EditorControl.openDocument(info.data[0].pcb.uuid);
  await sleep(1500);

  const netName = A.netName || 'GND';
  const copperCount = await eda.pcb_Layer.getTheNumberOfCopperLayers();
  if (![2,4].includes(copperCount)) throw new Error('尚未验证该铜层数: '+copperCount);
  const defaultLayers = copperCount===2 ? [1,2] : [1,2,15,16];
  const layers = (Array.isArray(A.layers) && A.layers.length)
    ? A.layers.filter(l => typeof l === 'number')
    : defaultLayers;
  out.netName = netName;
  out.copperLayers = copperCount;
  out.layers = layers;
  if (layers.length!==defaultLayers.length || layers.some(l=>!defaultLayers.includes(l))) throw new Error('铺铜层与实际启用铜层不符');
  if (!layers.length) throw new Error('无可用铜层（copperLayers=' + copperCount + '）');
  if (A.replace === true) {
    const old = await eda.pcb_PrimitivePour.getAll(netName);
    if (old.length) await eda.pcb_PrimitivePour.delete(old.map(p => p.getState_PrimitiveId()));
    out.replaced = old.length;
  }

  /* 板框 → 多边形 */
  let outlinePath = A.outlinePath;
  let pathFrom = 'args.outlinePath';
  if (!outlinePath) {
    const polys = await eda.pcb_PrimitivePolyline.getAll();
    const board = (polys || []).find(p => { try { return p.getState_Layer() === 11; } catch (e) { return false; } });
    if (!board) throw new Error('未找到板框 POLY（layer 11），且未传 args.outlinePath');
    const got = readBoardPath(board);
    if (!got) throw new Error('板框 POLY 读不到坐标（getState_Polygon/getState_Path 均无有效路径）');
    outlinePath = got.path;
    pathFrom = got.from;
  }
  out.outline = { from: pathFrom, coords: outlinePath.length };
  const polygon = eda.pcb_MathPolygon.createPolygon(outlinePath);
  if (!polygon) throw new Error('pcb_MathPolygon.createPolygon 返回空');

  const layerNames = { 1: 'Top', 2: 'Bottom', 15: 'Inner1', 16: 'Inner2' };
  for (const layer of layers) {
    const entry = { layer, net: netName };
    try {
      const existing = (await eda.pcb_PrimitivePour.getAll(netName, layer)) || [];
      let pour = existing[0] || null;
      if (pour) {
        entry.reused = true;
      } else {
        entry.name = (layerNames[layer] || ('Layer' + layer)) + ' ' + netName;
        pour = await eda.pcb_PrimitivePour.create(netName, layer, polygon, 'solid', false, entry.name, 1, 0.2, false);
      }
      entry.id = (pour && pour.getState_PrimitiveId) ? pour.getState_PrimitiveId() : null;
      if (!entry.id) throw new Error(entry.reused ? '已有铺铜实例读不到 id' : 'pcb_PrimitivePour.create 返回空（创建失败）');

      /* 单个 POUR 的填充重建；抛错如实记录，随后读回复核 */
      let filled = null;
      try { filled = await pour.rebuildCopperRegion(); }
      catch (e) { entry.rebuildError = msg(e); }
      let region = filled || null;
      if (!region) { try { region = await pour.getCopperRegion(); } catch (e) { entry.readError = msg(e); } }
      const fills = (region && region.getState_PourFills) ? region.getState_PourFills() : null;
      entry.fillCount = Array.isArray(fills) ? fills.length : 0;

      out.pours.push(entry);
      if (entry.fillCount > 0) {
        if (entry.reused) out.skipped.push(entry); else out.created.push(entry);
      } else {
        entry.reason = entry.reused ? '该层已有 POUR 边框但无填充（交 pcb-plane-rebuild 重建）' : 'rebuild 后填充为空';
        out.failed.push(entry);
      }
    } catch (e) {
      entry.reason = msg(e);
      out.failed.push(entry);
      out.pours.push(entry);
    }
  }

  /* 铺铜记录不落盘不会留存 */
  try { out.saved = (await eda.pcb_Document.save()) === true; }
  catch (e) { out.saved = false; out.saveErr = msg(e); }

  out.ok = out.failed.length === 0 && out.saved === true;
  if (!out.ok) {
    out.error = out.failed.length
      ? ('未通过层: ' + out.failed.map(f => 'L' + f.layer + '(' + f.reason + ')').join('; '))
      : ('PCB 保存失败: ' + (out.saveErr || 'pcb_Document.save() 未返回 true'));
  }
  return out;
} catch (e) {
  out.error = msg(e);
  out.stack = String((e && e.stack) || '').slice(0, 500);
  return out;
}
