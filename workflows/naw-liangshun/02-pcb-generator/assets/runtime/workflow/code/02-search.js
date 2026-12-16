/* 02-search —— 按料号搜索系统库并校验 LCSC 编号。args: {parts:[{part,lcsc}]}
   瞬态韧性（2026-09-30 实测）：GUI 负载下 lib_Device.search 偶发内部 TypeError
   （"Cannot read properties of undefined (reading 'type')"），单次失败不等于料号不存在
   → 每个料号最多试3次、间隔2s；确认搜不到才报错（不静默跳过）。 */
const A = __CLI__.args;
const out = { items: {}, retries: {} };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
try {
  for (const p of A.parts) {
    if (out.items[p.part]) continue;
    const t0 = Date.now();
    let hit = null;
    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const items = await eda.lib_Device.search(p.part, undefined, undefined, undefined, 5, 1);
        hit = (items || []).find(i => i.name === p.part) || (items || [])[0] || null;
        if (hit) break;
        lastErr = 'empty result';
      } catch (e) {
        lastErr = String(e.message || e);
      }
      if (attempt < 3) {
        out.retries[p.part] = (out.retries[p.part] || 0) + 1;
        await sleep(2000);
      }
    }
    if (!hit) { out.items[p.part] = { error: 'not found after3 attempts: ' + lastErr }; continue; }
    out.items[p.part] = {
      name: hit.name, uuid: hit.uuid, libraryUuid: hit.libraryUuid,
      lcsc: hit.supplierId, footprintName: hit.footprintName, footprintUuid: hit.footprintUuid,
      expectLcsc: p.lcsc, lcscMatch: hit.supplierId === p.lcsc, searchMs: Date.now() - t0,
    };
  }
  out.ok = Object.values(out.items).every(v => !v.error && v.lcscMatch);
  return out;
} catch (e) { out.error = String(e.message || e); return out; }
