/* agent-undo —— 撤回/补偿执行：移回原位，或删除本次创建的原生对象。
 *
 * 安全边界：只删除**明确指定 ID** 的图元，绝不按「所有同网铜箔」或几何范围批量删除。
 * 这是设计文档 5.3「不批量删除未知对象」与 UR-12「非退化修改」的最小落实。
 */
const __rawArgs = __CLI__.args || {};
let A = __rawArgs;
if (__rawArgs.__argsFile) {
  const __f = await eda.sys_FileSystem.readFileFromFileSystem(__rawArgs.__argsFile);
  if (!__f) throw new Error('参数文件读不到: ' + __rawArgs.__argsFile);
  A = JSON.parse(await __f.text());
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const msg = (e) => String((e && e.message) || e);
const idOf = (o) => { try { return o.getState_PrimitiveId(); } catch (e) { return null; } };
const out = { ok: false, action: A.action };
try {
  const info = await eda.dmt_Project.getCurrentProjectInfo();
  if (!info?.data?.[0]?.pcb?.uuid) throw new Error('工程未载入（无 PCB 文档）');
  await eda.dmt_EditorControl.openDocument(info.data[0].pcb.uuid);
  await sleep(600);

  if (A.action === 'place_component') {
    const comps = (await eda.pcb_PrimitiveComponent.getAll()) || [];
    const T = A.target || {};
    const P = A.parameters || {};
    let comp = null;
    for (const c of comps) {
      const ref = (() => { try { return c.getState_Designator(); } catch (e) { return null; } })();
      const cid = idOf(c);
      if ((T.componentId && cid === T.componentId) || (T.ref && ref === T.ref)) { comp = c; break; }
    }
    if (!comp) throw new Error('补偿目标器件不存在');
    const patch = { x: P.x, y: P.y };
    /* 旋转必须一起恢复：只移回位置会留下「位置对了、朝向还是改过的」假撤回 */
    if (Number.isFinite(P.rotationDeg)) patch.rotation = P.rotationDeg;
    await eda.pcb_PrimitiveComponent.modify(idOf(comp), patch);
    out.restored = {
      ref: (() => { try { return comp.getState_Designator(); } catch (e) { return null; } })(),
      x: P.x, y: P.y, rotationDeg: Number.isFinite(P.rotationDeg) ? P.rotationDeg : null,
    };
  } else if (A.action === 'delete_primitives') {
    const lineIds = (A.lineIds || []).filter((v) => v != null);
    const viaIds = (A.viaIds || []).filter((v) => v != null);
    if (!lineIds.length && !viaIds.length) throw new Error('没有指定要删除的图元 ID');
    /* 删除前确认这些 ID 确实存在，避免删空导致「假成功」 */
    const existingLines = new Set(((await eda.pcb_PrimitiveLine.getAll()) || []).map(idOf).filter((v) => v != null));
    const existingVias = new Set(((await eda.pcb_PrimitiveVia.getAll()) || []).map(idOf).filter((v) => v != null));
    const missingLines = lineIds.filter((id) => !existingLines.has(id));
    const missingVias = viaIds.filter((id) => !existingVias.has(id));
    out.missing = { lines: missingLines, vias: missingVias };
    const delLines = lineIds.filter((id) => existingLines.has(id));
    const delVias = viaIds.filter((id) => existingVias.has(id));
    if (delLines.length) await eda.pcb_PrimitiveLine.delete(delLines);
    if (delVias.length) await eda.pcb_PrimitiveVia.delete(delVias);
    out.deleted = { lines: delLines.length, vias: delVias.length };
    if (missingLines.length || missingVias.length) {
      out.note = '部分 ID 在删除时已不存在（可能被原生合并），已如实记录';
    }
  } else {
    throw new Error('未实现的补偿动作: ' + A.action);
  }

  await sleep(300);
  out.after = {
    lines: ((await eda.pcb_PrimitiveLine.getAll()) || []).length,
    vias: ((await eda.pcb_PrimitiveVia.getAll()) || []).length,
    components: ((await eda.pcb_PrimitiveComponent.getAll()) || []).length,
  };
  out.ok = true;
  return out;
} catch (e) {
  out.error = msg(e);
  out.stack = String(e.stack || '').slice(0, 600);
  return out;
}
