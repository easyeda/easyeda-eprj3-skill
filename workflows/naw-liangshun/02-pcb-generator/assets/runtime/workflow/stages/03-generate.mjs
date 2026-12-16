/**
 * 阶段 03 · Generate —— 创建 EPRJ3 工程 + 放件 + 网络标志 + 锚点连线 + 保存
 *
 * 实测事实（2026-09-30，4.1.69）：
 * - createProject 第7参 fileFormat=EPRJ3（半离线生效）→ 落盘文件夹工程；
 *   首次创建可能返回 null 但落盘成功（容错：轮询 friendlyName 自动切换 / openProject(uuid)）
 * - 放件纪律：create → 读属性快照 → 一次 modify 写回位号+属性 → 读回引脚真实坐标
 * - 连线：锚点解析（引脚/网络标志/固定折点），端点吸附 0.01 防浮点漂移，逐段正交校验
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { invokeFile, invokeFileArgs } from '../lib/lceda.mjs';
import { projectRoots } from '../config.mjs';

const CODE = fileURLToPath(new URL('../code/03-create.js', import.meta.url));
const PLACE = fileURLToPath(new URL('../code/03-place.js', import.meta.url));

export default {
  id: '03',
  name: 'generate',
  desc: '建 EPRJ3 工程、放置器件、正交连线、保存原理图',
  needsSession: true,

  async run(ctx) {
    const stamp = path.basename(ctx.runDir).slice(-8).replace(/-/g, '');
    // --name 精确命名：不加时间戳后缀；同名目录已存在则自动退回后缀防冲突
    const clash = ctx.projectName
      ? projectRoots().some(r => fs.existsSync(path.join(r, ctx.projectName)))
      : false;
    const friendly = ctx.projectName && !clash
      ? ctx.projectName
      : `${ctx.projectName || ctx.circuit.project.friendlyName}-${stamp}`;
    const slug = ctx.projectName
      ? friendly.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
      : `${ctx.circuit.project.slug}-${stamp}`;
    ctx.log(`  创建 EPRJ3 工程：${friendly}`);

    // 1. 建工程
    const r1 = await invokeFile(ctx.sessionId, CODE, {
      args: { friendlyName: friendly, slug, description: ctx.circuit.project.description },
      timeoutMs: 120_000, exe: ctx.exe, label: '03/create',
    });
    if (!r1.ok) return { ok: false, error: r1.error, needsReconcile: r1.needsReconcile };
    const v1 = r1.value || {};
    if (!v1.ok) return { ok: false, error: v1.error || 'createProject failed', detail: v1 };
    Object.assign(ctx.state, {
      friendlyName: friendly,
      projectUuid: v1.projectUuid, schUuid: v1.schUuid, pageUuid: v1.pageUuid, pcbUuid: v1.pcbUuid,
    });

    // 2. 定位落盘目录（文件夹名 = friendlyName）
    const root = projectRoots().find(r => fs.existsSync(path.join(r, friendly)));
    if (!root) return { ok: false, error: `project folder not found under APP_PROJECT_DIR: ${friendly}`, roots: projectRoots() };
    const projectDir = path.join(root, friendly).replace(/\\/g, '/');
    const projectPath = `${projectDir}/${friendly}.eprj3`;
    if (!fs.existsSync(projectPath)) return { ok: false, error: `eprj3 index not found: ${projectPath}` };
    const exportDir = `${projectDir}/exports`;
    fs.mkdirSync(exportDir, { recursive: true });
    Object.assign(ctx.state, { projectDir, projectPath, exportDir });

    // 3. 放件 + 连线 + 保存
    ctx.log('  搜料→放件→网络标志→锚点连线…');
    const t0 = Date.now();
    /* 修复：invoke 预算按设计规模自适应。原固定 300s 对 21 器件/51 线的 MCU 板不够
       （48 脚符号摆件 + 51 条锚点连线实测 >300s），超时会让编辑器侧继续跑而结果被丢弃。 */
    const placeBudget = Math.min(1_200_000,
      300_000 + ctx.circuit.components.length * 15_000 + ctx.circuit.wires.length * 8_000);
    /* 参数落盘后走文件：电路 JSON 内联进命令行会撞 Windows 32767 字符上限
       （35 器件即报 spawn ENAMETOOLONG，2026-10-20 实测）。落盘位置随运行留档。 */
    const argsDir = path.join(ctx.runDir, '03-generate');
    fs.mkdirSync(argsDir, { recursive: true });
    const placeArgsFile = path.join(argsDir, 'place-args.json');
    fs.writeFileSync(placeArgsFile, JSON.stringify({ circuit: ctx.circuit }, null, 2), 'utf8');
    const r2 = await invokeFileArgs(ctx.sessionId, PLACE, {
      argsFile: placeArgsFile,
      timeoutMs: placeBudget, exe: ctx.exe, label: '03/place',
    });
    if (!r2.ok) return { ok: false, error: r2.error, needsReconcile: r2.needsReconcile };
    const v2 = r2.value || {};
    if (!v2.ok) return { ok: false, error: v2.error || 'place failed', detail: v2 };

    // 4. 读回自检：位号唯一 + 数量对得上
    const refs = (v2.readback?.designators || []).filter(d => !['sheet', 'netflag'].includes(d));
    const uniq = new Set(refs);
    const expectRefs = ctx.circuit.components.map(c => c.ref).sort().join(',');
    const actualRefs = [...uniq].sort().join(',');
    const designatorOk = uniq.size === refs.length && actualRefs === expectRefs;
    if (!designatorOk) {
      return { ok: false, error: '位号读回不一致', expectRefs, actualRefs, raw: v2.readback };
    }

    return {
      ok: true,
      projectPath, projectDir, exportDir,
      projectUuid: v1.projectUuid, pageUuid: v1.pageUuid, pcbUuid: v1.pcbUuid,
      placed: v2.placed, wires: v2.wires, flags: v2.flags, readback: v2.readback,
      /* 功能分区框 + 区域标题的落盘结果：失败时把 rectError/textError 带出来，
         否则 API 报错会被静默吞掉（2026-10-15 实测：框一条没建上却全绿）。 */
      regions: v2.regions,
      deoverlap: v2.deoverlap,   // 器件/模块让位记录（排障用）
      alignPose: v2.alignPose, alignReplied: v2.alignReplied,   // 两遍落位的对齐坐标
      localWires: v2.localWires, localWireErrors: v2.localWireErrors,   // 实线成链结果 / 建线失败
      routeFalls: v2.routeFalls, fallbackLabels: v2.fallbackLabels,   // 降级组与 L2 兜底补签（连线纪律证据）
      uncoveredPins: v2.uncoveredPins, labelStubsErr: (v2.labelStubs || []).filter((x) => x.error),   // L2 终检与短线失败（排障证据）
      labelFalls: v2.labelFalls, labelFails: v2.labelFails,   // 标签兜底与失败（排障证据）
      ncCount: v2.ncCount,       // 打了 NC 标记的引脚数
      metrics: {
        components: refs.length,
        wireGroups: v2.readback?.wireGroups,
        searchMs: v2.searchMs,
        buildMs: Date.now() - t0,
      },
    };
  },
};
