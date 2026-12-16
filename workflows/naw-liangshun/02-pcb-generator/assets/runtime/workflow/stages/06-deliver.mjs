/**
 * 阶段 06 · Deliver —— 制造文件全套导出 + 拷贝落盘校验
 *
 * 写入白名单（实测）：saveFileToFileSystem 只允许工程目录树
 * （EDA 自身的 APP_PROJECT_DIR，见 workflow/config.mjs → projectRoots()），reports 工作区不可写
 * → 先落 <工程>/exports/，Node 侧再拷进 reports/<ts>/06-deliver/ 并逐个校验非空。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { invokeFile } from '../lib/lceda.mjs';

const CODE = fileURLToPath(new URL('../code/06-export.js', import.meta.url));

/** 固定名导出；飞针/IPC/多页原理图图片按引擎返回的实际文件名归档。 */
const EXPECT_FIXED = ['gerber.zip', 'bom.csv', 'pnp.csv', 'pcb.pdf', 'pcb-netlist.net',
  'board.step', 'testpoint.csv',
  'schematic.svg', 'sch-netlist.net', 'sch-bom.csv', 'schematic.pdf', 'pcb.png'];

export default {
  id: '06',
  name: 'deliver',
  desc: '导出制造包（Gerber/BOM/PnP/PDF/网表 + STEP/飞针/测试点/IPC）并校验落盘',
  needsSession: true,

  async run(ctx) {
    const exportDir = ctx.state.exportDir;
    if (!exportDir) return { ok: false, error: 'missing exportDir in state（需先跑 stage03 或用 --project 续跑）' };

    const r = await invokeFile(ctx.sessionId, CODE, {
      args: { exportDir },
      timeoutMs: 300_000, exe: ctx.exe, label: '06/export',
    });
    if (!r.ok) return { ok: false, error: r.error, needsReconcile: r.needsReconcile };
    const v = r.value || {};
    if (v.error) return { ok: false, error: v.error, detail: v };
    if (v.ok !== true) return { ok: false, error: '制造文件未全部导出成功', detail: v };

    // 拷贝 + 校验（pcb.png 来自 stage05，一并归档）
    const dynamic = [v.flyingProbe?.name, v.ipc356a?.name, v.schPng?.name]
      .filter(x => typeof x === 'string' && x.length > 0);
    const EXPECT = [...new Set([...EXPECT_FIXED, ...dynamic])];
    const outDir = path.join(ctx.runDir, '06-deliver');
    fs.mkdirSync(outDir, { recursive: true });
    const manifest = [];
    const missing = [];
    for (const f of EXPECT) {
      const src = path.join(exportDir, f);
      if (fs.existsSync(src)) {
        const size = fs.statSync(src).size;
        if (size > 0) {
          fs.copyFileSync(src, path.join(outDir, f));
          manifest.push({ file: f, size });
        } else { missing.push(`${f} (empty)`); }
      } else { missing.push(`${f} (missing)`); }
    }

    const ok = missing.length === 0 && manifest.length === EXPECT.length;
    return {
      ok,
      error: ok ? undefined : `导出缺失: ${missing.join(', ')}`,
      exportDir,
      manifest,
      metrics: { files: manifest.length, totalBytes: manifest.reduce((s, m) => s + m.size, 0) },
    };
  },
};
