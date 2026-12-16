#!/usr/bin/env node
/**
 * run.mjs —— 六阶段全流程工作流编排器（原理图 → PCB → 制造文件）
 *
 * 用法：
 *   node workflow/run.mjs                 # 从 01 跑到 06（新建 eprj3 工程）
 *   node workflow/run.mjs --from 04 --project "<APP_PROJECT_DIR>/<工程>/<工程>.eprj3"
 *   node workflow/run.mjs --visible       # 可见窗口跑（调试/演示用）
 *   node workflow/run.mjs --dry-run       # 只打印执行计划
 *
 * 设计要点（见 06-docs/02-设计方案.md）：
 * - 串行执行：并发写同一工程 = 串页/重复位号根因
 * - 每阶段：判 ok → 写 reports/<时间戳>/<阶段>.json 摘要 → 才进下一阶段
 * - 状态落盘 state.json：断点续跑（--from N 需配 --project）
 * - 失败即停；CLI 超时≠操作取消 → 先 session list 对账，禁止盲重试
 * - finally 保证 session close --destroy（窗口不堆积）
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_EXE, doctor, openSession, closeSession, sessionList, cli, waitFor,
  makeReporter, newRunDir,
} from './lib/lceda.mjs';
import { normalizeCircuit } from './lib/normalize.mjs';
import stage01 from './stages/01-discover.mjs';
import stage02 from './stages/02-library.mjs';
import stage03 from './stages/03-generate.mjs';
import stage04 from './stages/04-review.mjs';
import stage05 from './stages/05-pcb.mjs';
import stage06 from './stages/06-deliver.mjs';

const STAGES = [stage01, stage02, stage03, stage04, stage05, stage06];
const DEFAULT_CIRCUIT = new URL('./schema/circuit.json', import.meta.url);

function parseArgs(argv) {
  const o = { from: '01', upto: '06', dryRun: false, exe: DEFAULT_EXE, project: null, circuit: null, visible: false, name: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') o.dryRun = true;
    else if (a === '--visible') o.visible = true;
    else if (a === '--from') o.from = argv[++i];
    else if (a === '--exe') o.exe = argv[++i];
    else if (a === '--project') o.project = argv[++i];
    else if (a === '--session') o.session = argv[++i];
    else if (a === '--circuit') o.circuit = argv[++i];
    else if (a === '--name') o.name = argv[++i];
    else if (a === '--upto') o.upto = argv[++i];
    else if (a === '--help' || a === '-h') { printHelp(); process.exit(0); }
  }
  // --from 归一化：接受 '4' / '04'，只允许 01–06。
  // 修复：此前直接拿原始字符串与阶段 id 比较，`--from 4` 会过滤出**空计划**，
  // results.length(0) === plan.length(0) → allOk=true、exit 0 —— 一个阶段没跑却报「全部完成」。
  const n = Number(o.from);
  if (!Number.isInteger(n) || n < 1 || n > STAGES.length) {
    console.error(`✖ --from 非法: "${o.from}"（只接受 01–${String(STAGES.length).padStart(2, '0')}，如 --from 04）`);
    process.exit(2);
  }
  o.from = String(n).padStart(2, '0');
  const m2 = Number(o.upto);
  if (!Number.isInteger(m2) || m2 < 1 || m2 > STAGES.length) {
    console.error(`✖ --upto 非法: "${o.upto}"（只接受 01–${String(STAGES.length).padStart(2, '0')}）`);
    process.exit(2);
  }
  o.upto = String(m2).padStart(2, '0');
  return o;
}

function printHelp() {
  console.log(`用法: node workflow/run.mjs [选项]
  --from <NN>       从指定阶段续跑（04-06 需同时给 --project）
  --upto <NN>       跑到指定阶段为止（检查点暂停用，如 --upto 02）
  --project <path>  续跑的目标 eprj3 工程
  --session <id>    复用入口编排器持有的写会话；由调用方负责关闭（内部使用）
  --circuit <json>  电路参数（默认 workflow/schema/circuit.json）
  --name <名称>     新建工程的精确名称（不加时间戳后缀；同名目录已存在则自动退回后缀防冲突）
  --exe <path>      lceda-pro.exe 路径
  --visible         可见窗口模式（默认 headless）
  --dry-run         只打印执行计划`);
}

async function main() {
  const opt = parseArgs(process.argv.slice(2));
  const startedAt = Date.now();
  const runDir = newRunDir();
  const reporter = makeReporter(runDir);

  const rawCircuit = JSON.parse(fs.readFileSync(opt.circuit || fileURLToPath(DEFAULT_CIRCUIT), 'utf8'));
  /* 输入契约放宽：缺坐标/缺板框时用算法补全，已带坐标的老 JSON 原样透传 */
  const normalized = normalizeCircuit(rawCircuit);
  const circuit = normalized.circuit;
  const plan = STAGES.filter(s => s.id >= opt.from && s.id <= opt.upto);
  if (plan.length === 0) {
    console.error(`✖ 执行计划为空：--from ${opt.from} 之后没有可跑的阶段`);
    return { ok: false, reason: 'empty-plan' };
  }

  if (normalized.log.length) for (const l of normalized.log) console.log('  [自动补全] ' + l);
  /* 归一化报了阻断错误就必须停：旧行为只打日志、拿着半成品继续跑，
     结果在几个阶段之后崩在无关的地方（例如 05-pcb 的 undefined.reduce），
     排障成本极高。这里直接失败并给出可操作的原因。 */
  if (Array.isArray(normalized.errors) && normalized.errors.length) {
    console.error('✖ 电路契约校验未通过，已在入口停止：');
    for (const e of normalized.errors) console.error('  · ' + e);
    return { ok: false, reason: 'invalid-circuit', errors: normalized.errors };
  }
  console.log('═'.repeat(64));
  console.log(`全流程工作流 · ${plan.length} 个阶段 · 输出 ${runDir}`);
  console.log(`exe: ${opt.exe}`);
  console.log(`电路: ${circuit.name} · 工程: ${opt.project || (opt.name ? opt.name + '（新建·精确名）' : '(新建)')}`);
  console.log('═'.repeat(64));

  if (opt.dryRun) {
    plan.forEach(s => console.log(`  [dry-run] ${s.id} ${s.name} — ${s.desc}`));
    return { ok: true, dryRun: true };
  }

  // 续跑（--from 04+）必须有工程（opt.from 已归一化为两位补零，这里用数字比较）
  if (Number(opt.from) >= 4 && !opt.project) {
    console.error('✖ --from 04 及之后需要 --project <eprj3路径>（工程要接着跑，不能新建）');
    // 早退也要落 00-env 报告：run-eda.mjs 靠 reports/<时间戳>/ 下的阶段报告定位本次失败
    reporter.stage('00-env', { ok: false, reason: 'resume-needs-project', from: opt.from });
    return { ok: false, reason: 'resume-needs-project' };
  }

  // ── 阶段 0：环境门禁 ─────────────────────────────────────
  const doc = await doctor({ exe: opt.exe, label: 'doctor' });
  if (!doc.ok || !doc.value?.connected) {
    console.error('✖ 桥接不可用：请确认嘉立创EDA客户端正在运行，然后重试。');
    reporter.stage('00-env', { ok: false, reason: 'bridge-down', exe: opt.exe });
    return { ok: false, reason: 'bridge-down' };
  }
  if (doc.value.versionMatch !== true) {
    console.error(`✖ CLI 与编辑器版本不匹配：${JSON.stringify(doc.value)}`);
    reporter.stage('00-env', { ok: false, reason: 'version-mismatch', exe: opt.exe, doc: doc.value });
    return { ok: false, reason: 'version-mismatch' };
  }
  reporter.stage('00-env', { ...doc, runDir, exe: opt.exe, startedAt: new Date(startedAt).toISOString() });
  console.log(`  桥接 ${doc.value.endpoint} · ${doc.value.bridgeVersion}`);

  // ── 状态（续跑预置 / 新跑为空，stage03 回填）─────────────
  const state = {};
  if (opt.project) {
    const p = opt.project.replace(/\\/g, '/');
    state.projectPath = p;
    state.projectDir = path.dirname(p);
    state.exportDir = `${state.projectDir}/exports`;
    fs.mkdirSync(state.exportDir, { recursive: true });
  }
  const persistState = () => {
    // tmp+rename 原子落盘（同目录同盘）：断点续跑读到的 state.json 不再可能是写一半的半截 JSON
    const file = path.join(runDir, 'state.json');
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  };

  const needsSession = plan.some(s => s.needsSession);
  let sessionId = null;
  try {
    if (needsSession) {
      sessionId = opt.session || (opt.project
        ? await openSession(opt.project, { exe: opt.exe, headless: !opt.visible })
        : await openSession(null, { exe: opt.exe, headless: !opt.visible }));
      if (!sessionId) {
        console.error('✖ 打开会话失败（详见上方日志）');
        reporter.stage('00-env', { ok: false, reason: 'open-failed' });
        return { ok: false, reason: 'open-failed' };
      }
      console.log(`▶ session: ${sessionId}${opt.visible ? ' (visible)' : ' (headless)'}`);

      // 纪律：sessionId ≠ 工程已加载 —— 续跑打开已有工程时必须轮询确认
      // 且必须等到【完整结构】（schematic.page / pcb 的 uuid 都就位），否则后续阶段读 .uuid 会撞 null
      if (opt.project) {
        const loaded = await waitFor(async () => {
          const r = await cli(
            ['invoke', '--session', sessionId, '--ext-uuid', 'eda', '--timeout', '10000',
             '--code', `try {
               const i = await eda.dmt_Project.getCurrentProjectInfo();
               const ok = i && i.uuid && i.data && i.data[0] &&
                 i.data[0].schematic && i.data[0].schematic.page && i.data[0].schematic.page[0] &&
                 i.data[0].schematic.page[0].uuid && i.data[0].pcb && i.data[0].pcb.uuid;
               return ok ? { uuid: i.uuid, friendly: i.friendlyName, page: i.data[0].schematic.page[0].uuid, pcb: i.data[0].pcb.uuid } : null;
             } catch (e) { return null; }`],
            { exe: opt.exe, label: 'wait/project-loaded' });
          return r.ok && r.value ? r.value : null;
        }, { tries: 30, interval: 1000, what: 'project loaded (full structure)' });
        if (!loaded) {
          console.error('✖ 工程加载超时（sessionId ≠ 已加载）');
          reporter.stage('00-env', { ok: false, reason: 'project-load-timeout', projectPath: opt.project });
          return { ok: false, reason: 'project-load-timeout' };
        }
        console.log(`  工程已加载: ${loaded.friendly}`);
        if (opt.name && loaded.friendly !== opt.name) throw new Error('会话加载工程与指定名称不符，禁止写入');
        state.projectUuid = loaded.uuid;
      }
    }

    const ctx = { exe: opt.exe, sessionId, runDir, reporter, log: console.log, circuit, state, projectName: opt.name || null };
    reporter.stage('project-plan', circuit.projectPlan || { status: 'NOT_VERIFIED' });
    const results = [];

    for (const st of plan) {
      console.log('\n' + '─'.repeat(64));
      console.log(`▶ 阶段 ${st.id} ${st.name}`);
      console.log('─'.repeat(64));
      const t0 = Date.now();
      let res;
      try {
        res = await st.run(ctx);
      } catch (e) {
        res = { ok: false, error: String((e && e.stack) || e) };
      }
      res = { stage: `${st.id}-${st.name}`, durationMs: Date.now() - t0, ...res };
      reporter.stage(`${st.id}-${st.name}`, res);
      persistState();
      results.push(res);
      if (!res.ok) {
        console.error(`✖ 阶段 ${st.id} 失败，停止。修复后可续跑：--from ${st.id}${state.projectPath ? ` --project "${state.projectPath}"` : ''}`);
        if (res.error) console.error(`  原因: ${typeof res.error === 'string' ? res.error : JSON.stringify(res.error)}`);
        if (res.needsReconcile) {
          const chk = await sessionList({ exe: opt.exe, label: 'reconcile/session-list' });
          console.log('  对账（CLI 超时≠操作已取消，禁止盲重试）：', JSON.stringify(chk.value));
        }
        break;
      }
    }

    const allOk = results.every(r => r.ok) && results.length === plan.length;
    const totalMs = Date.now() - startedAt;
    console.log('\n' + '═'.repeat(64));
    console.log(allOk ? '✔ 全部阶段完成' : `⚠ 完成 ${results.filter(r => r.ok).length}/${plan.length}，有失败项`);
    console.log(`产物目录: ${runDir}`);
    if (state.projectPath) console.log(`工程: ${state.projectPath}`);
    console.log('═'.repeat(64));
    reporter.stage('summary', { allOk, results: results.map(r => ({ stage: r.stage, ok: r.ok, durationMs: r.durationMs, metrics: r.metrics, error: r.error })), totalMs, state });
    try {
      writeSummaryMd(runDir, { results, state, startedAt, totalMs, allOk, bridge: doc.value });
    } catch (e) { console.warn('[summary.md] 生成失败（不影响结果）:', String(e.message || e)); }
    return { ok: allOk, runDir };
  } finally {
    if (sessionId && !opt.session) {
      const closed = await closeSession(sessionId, { exe: opt.exe, label: 'close' });
      reporter.stage('session-close', closed);
      if (!closed.ok) throw new Error('生成会话关闭失败，禁止继续冷开/交付；请先session list对账');
    } else if (sessionId) {
      reporter.stage('session-owner', { sessionId, ownership: 'caller', closeRequiredBeforeColdOpen: true });
    }
  }
}

/** 生成人读版 summary.md（演示时直接打开这一份就够） */
function writeSummaryMd(runDir, { results, state, startedAt, totalMs, allOk, bridge }) {
  const fmtMs = (ms) => ms >= 1000 ? (ms / 1000).toFixed(1) + 's' : ms + 'ms';
  const L = [];
  L.push('# 工作流运行报告', '');
  L.push(`- 时间：${new Date(startedAt).toISOString()}（总耗时 ${fmtMs(totalMs)}）`);
  L.push(`- 结果：${allOk ? '✅ 全部阶段通过' : '❌ 有失败项（详见下表）'}`);
  L.push(`- 桥接：${bridge?.endpoint || '?'} · ${bridge?.bridgeVersion || '?'}（versionMatch=${bridge?.versionMatch}）`);
  if (state.projectPath) L.push(`- 工程：\`${state.projectPath}\`（EPRJ3 文件夹工程）`);
  L.push('', '## 阶段结果', '', '| 阶段 | 结果 | 耗时 | 关键度量 |', '|---|---|---|---|');
  for (const r of results) {
    const m = r.metrics || {};
    const detail = Object.entries(m)
      .filter(([k]) => !['searchMs', 'buildMs'].includes(k))
      .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join('/') : v}`).join('，') || '—';
    L.push(`| ${r.stage} | ${r.ok ? '✅' : '❌'} | ${fmtMs(r.durationMs || 0)} | ${detail}${r.ok ? '' : ` ⚠️ ${String(r.error || '').slice(0, 90)}`} |`);
  }
  const rev = results.find(r => r.stage === '04-review' && Array.isArray(r.acceptance));
  if (rev) {
    L.push('', '## 连接验收明细（stage04 自建，逐 pin→net）', '', '| 验收项 | 结果 | 实际值 |', '|---|---|---|');
    for (const a of rev.acceptance) L.push(`| ${a.criterion} | ${a.passed ? '✅' : '❌'} | ${a.detail ?? ''} |`);
  }
  L.push('', '## 产物清单', '');
  const walk = (dir, prefix = '') => {
    const out = [];
    if (!fs.existsSync(dir)) return out;
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) out.push(...walk(path.join(dir, e.name), rel));
      else if (e.name !== 'summary.md') out.push(`- \`${rel}\`（${fs.statSync(path.join(dir, e.name)).size} B）`);
    }
    return out;
  };
  L.push(...walk(runDir), '');
  L.push('## 图形证据', '');
  if (fs.existsSync(path.join(runDir, '04-review/schematic.png'))) L.push('![原理图](04-review/schematic.png)');
  if (fs.existsSync(path.join(runDir, '05-pcb/pcb.png'))) L.push('![PCB](05-pcb/pcb.png)');
  L.push('');
  // tmp+rename 原子落盘：人读版摘要不再可能出现写一半的半截文件
  const file = path.join(runDir, 'summary.md');
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, L.join('\n'), 'utf8');
  fs.renameSync(tmp, file);
  console.log(`[report] ${file}`);
}

import { fileURLToPath } from 'node:url';
main().then(r => process.exit(r && r.ok ? 0 : 1))
  .catch(e => { console.error(e); process.exit(2); });
