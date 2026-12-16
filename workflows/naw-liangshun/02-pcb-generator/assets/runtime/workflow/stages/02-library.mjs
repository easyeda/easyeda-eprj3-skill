/**
 * 阶段 02 · Library —— 器件搜索与料号绑定
 * 职责：按 circuit.json 搜索系统库，校验 LCSC C 编号一致；搜不到/编号不符即失败（不静默跳过）。
 * 实测基线：4.1.69 半离线系统库，3 料号约 3~4s；返回 ILIB_DeviceSearchItem。
 */
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { invokeFile } from '../lib/lceda.mjs';

const CODE = fileURLToPath(new URL('../code/02-search.js', import.meta.url));

export default {
  id: '02',
  name: 'library',
  desc: '搜索器件并绑定立创 C 编号（搜不到即失败）',
  needsSession: true,

  async run(ctx) {
    const parts = [];
    const seen = new Set();
    for (const c of ctx.circuit.components) {
      if (seen.has(c.part)) continue;
      seen.add(c.part);
      parts.push({ part: c.part, lcsc: c.lcsc });
    }
    ctx.log(`  搜索 ${parts.length} 个料号…`);

    const r = await invokeFile(ctx.sessionId, CODE, {
      args: { parts },
      timeoutMs: 180_000,
      exe: ctx.exe,
      label: '02/search',
    });
    if (!r.ok) return { ok: false, error: r.error, needsReconcile: r.needsReconcile };
    const v = r.value || {};
    if (v.error) return { ok: false, error: v.error };
    if (!v.ok) {
      const bad = Object.entries(v.items || {}).filter(([, it]) => it.error || !it.lcscMatch);
      return { ok: false, error: 'device search / LCSC 校验失败', bad };
    }

    const totalSearchMs = Object.values(v.items).reduce((s, i) => s + (i.searchMs || 0), 0);
    return { ok: true, items: v.items, metrics: { searched: parts.length, totalSearchMs } };
  },
};
