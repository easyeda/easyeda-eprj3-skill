#!/usr/bin/env node
/**
 * 通用 PCB 工作流离线门禁。
 * 只检查 PCB 生成相关内容：规则、输入契约、自动布局、无固定工程数据。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const WORKSPACE = path.resolve(import.meta.dirname, '..');
const GENERATOR = path.join(WORKSPACE, '02-pcb-generator');
const SCRIPTS = path.join(GENERATOR, 'assets', 'runtime', 'scripts');
const EXAMPLES = path.join(GENERATOR, 'references', 'examples');

const { autoPlace, estimateSize } = await import(pathToUrl(path.join(SCRIPTS, 'pcb-auto-place.mjs')));
const { autoSections } = await import(pathToUrl(path.join(SCRIPTS, 'sch-layout.mjs')));
const { pcbRules } = await import(pathToUrl(path.join(SCRIPTS, 'pcb-rules.mjs')));

function pathToUrl(p) { return 'file:///' + p.replace(/\\/g, '/'); }

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail }); };
const MIL = 39.3701;

function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
}

function textFiles(dir) {
  return walk(dir).filter((file) => /\.(mjs|js|json|md|ps1)$/i.test(file));
}

/* 1. 不保留插件安装/插件源码 */
{
  const forbidden = ['03-plugin', '06-docs/dsh-asar-extract', '02-pcb-generator/agents'];
  const found = forbidden.filter((rel) => fs.existsSync(path.join(WORKSPACE, rel)));
  check('无插件安装目录', found.length === 0, found.join(', '));
  const badRefs = textFiles(GENERATOR).filter((file) => {
    const text = fs.readFileSync(file, 'utf8');
    return /sync-skill|dsh-readonly-template|03-plugin|node_modules/.test(text);
  });
  check('生成器无插件安装引用', badRefs.length === 0, badRefs.map((f) => path.relative(WORKSPACE, f)).slice(0, 5).join(' | '));
  const skillFiles = walk(GENERATOR).filter((file) => path.basename(file) === 'SKILL.md');
  check('无技能安装元数据', skillFiles.length === 0, skillFiles.map((f) => path.relative(WORKSPACE, f)).join(' | '));
}

/* 2. 规则可加载 */
{
  check('规则 JSON 可加载', Number.isFinite(pcbRules.viaDiameter), 'viaDiameter=' + pcbRules.viaDiameter.toFixed(2) + 'mil');
  check('规则生成物目录存在', fs.existsSync(path.join(SCRIPTS, 'rules.generated.mjs')), 'rules.generated.mjs');
  const qualityRules = JSON.parse(fs.readFileSync(path.join(GENERATOR, 'assets', 'runtime', 'design-rules-json', 'pcb-routing-quality-rules.json'), 'utf8'));
  const r1 = qualityRules.rules.find((r) => r.id === 'R1');
  const r7 = qualityRules.rules.find((r) => r.id === 'R7');
  check('差分规则不绑定工程网络', Array.isArray(r1?.scope?.nets) && r1.scope.nets.length === 0, 'R1.scope.nets');
  check('等长规则不绑定工程路径', Array.isArray(r7?.requirement?.groups) && r7.requirement.groups.length === 0, 'R7.requirement.groups');
  const compiled = spawnSync(process.execPath, [path.join(WORKSPACE, '01-workflow-engine', 'compile-rules.mjs'), '--check'], { encoding: 'utf8', windowsHide: true });
  check('规则生成物与源一致', compiled.status === 0, (compiled.stdout || compiled.stderr || '').trim().slice(0, 300));
}

/* 3. 生成器只保留参数化入口 */
{
  const run = fs.readFileSync(path.join(GENERATOR, 'scripts', 'run-eda.mjs'), 'utf8');
  check('生成器不含固定复杂工程', !/create-complex|ai-debug|complex-warning-baseline/.test(run), 'run-eda.mjs');
  check('生成器不要求固定位置', !/positions\?\.[A-Za-z]/.test(run) || !/readDesign/.test(run), 'run-eda.mjs');
}

/* 4. 样例电路都能从网表推导布局 */
{
  const samples = fs.readdirSync(EXAMPLES).filter((f) => f.endsWith('.json'));
  for (const file of samples) {
    const circuit = JSON.parse(fs.readFileSync(path.join(EXAMPLES, file), 'utf8'));
    const comps = circuit.components.map((x) => ({ ref: x.ref, part: x.part }));
    const nets = (circuit.nets || circuit.expectGroups || []).map((g) => ({ name: g.name, pins: g.pins }));
    const tag = file.replace('.json', '');
    const sections = autoSections({ comps, nets });
    const covered = sections.flatMap((s) => s.refs);
    check(tag + ' 分块完整唯一', covered.length === comps.length && new Set(covered).size === comps.length, sections.length + ' 块 / ' + comps.length + ' 器件');
    const layout = autoPlace({ comps, nets });
    if(!layout.ok)throw Error('初始布局失败: '+JSON.stringify(layout.diagnostics));
    const refs = comps.map((x) => x.ref);
    const bounds = layout.outline;
    let outside = 0;
    let overlaps = 0;
    for (const ref of refs) {
      const point = layout.positions.get(ref);
      const size = estimateSize(ref);
      if (point[0] - size.w / 2 < bounds.minX - 1 || point[0] + size.w / 2 > bounds.maxX + 1 || point[1] - size.h / 2 < bounds.minY - 1 || point[1] + size.h / 2 > bounds.maxY + 1) outside++;
    }
    for (let i = 0; i < refs.length; i++) for (let j = i + 1; j < refs.length; j++) {
      const a = layout.positions.get(refs[i]);
      const b = layout.positions.get(refs[j]);
      const sa = estimateSize(refs[i]);
      const sb = estimateSize(refs[j]);
      if (Math.abs(a[0] - b[0]) < (sa.w + sb.w) / 2 - 1 && Math.abs(a[1] - b[1]) < (sa.h + sb.h) / 2 - 1) overlaps++;
    }
    check(tag + ' 布局不越框', outside === 0, '越框 ' + outside);
    check(tag + ' 布局无重叠', overlaps === 0, '重叠 ' + overlaps);
    check(tag + ' 全部器件有坐标', refs.every((ref) => Array.isArray(layout.positions.get(ref))), refs.length + ' 个');
  }
}

/* 5. 最小输入 dry-run */
{
  const input = path.join(EXAMPLES, 'two-channel-filter.json');
  const run = spawnSync(process.execPath, [path.join(GENERATOR, 'scripts', 'run-eda.mjs'), '--input', input, '--dry-run'], { encoding: 'utf8', windowsHide: true, cwd: WORKSPACE });
  check('最小输入可 dry-run', run.status === 0, (run.stderr || run.stdout || '').trim().slice(0, 300));
}

/* 6. 离线模拟跑（不启动 EDA）：权威级检查必须全过 */
{
  const input = path.join(EXAMPLES, 'two-channel-filter.json');
  const run = spawnSync(process.execPath, [path.join(GENERATOR, 'scripts', 'simulate-run.mjs'), '--input', input, '--json'],
    { encoding: 'utf8', windowsHide: true, cwd: WORKSPACE, timeout: 300_000 });
  /* 布线器会把进度行写进 stdout，所以按显式标记取 JSON 段，不假设 stdout 纯净。 */
  let sim = null;
  try {
    const m = /<<<SIMULATION_JSON_BEGIN>>>\r?\n([\s\S]*?)\r?\n<<<SIMULATION_JSON_END>>>/.exec(run.stdout || '');
    sim = JSON.parse(m ? m[1] : run.stdout);
  } catch { /* 取不到时下面按失败处理 */ }
  check('离线模拟跑可执行', run.status === 0 && !!sim, sim ? '' : (run.stderr || run.stdout || '').trim().slice(0, 300));
  if (sim) {
    check('离线模拟权威检查全过', sim.summary.authoritative.failed === 0,
      sim.summary.authoritative.passed + '/' + sim.summary.authoritative.checks);
    check('离线模拟不冒充真跑', sim.edaStarted === false && Array.isArray(sim.summary.notVerified) && sim.summary.notVerified.length > 0,
      'edaStarted=' + sim.edaStarted + ' notVerified=' + (sim.summary.notVerified || []).length);
  }
}

/* 7. 布局在板框偏紧时必须能自愈（AD834 回归：曾 6 处重叠） */
{
  const { autoPlace: place } = await import(pathToUrl(path.join(SCRIPTS, 'pcb-auto-place.mjs')));
  const comps = Array.from({ length: 26 }, (_, i) => ({ ref: (i < 5 ? 'U' : i < 12 ? 'R' : 'C') + (i + 1) }));
  const nets = comps.slice(1).map((c, i) => ({ name: 'N' + i, pins: [comps[i].ref + '.1', c.ref + '.1'] }));
  /* 故意给一个偏紧的板框，且声明它可放大 */
  const tight = { minX: 0, minY: 0, maxX: 40 * MIL, maxY: 40 * MIL };
  const r = place({ comps, nets, outline: tight, options: { allowOutlineGrow: true } });
  let ov = 0;
  const list = [...r.positions];
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
    const [ra, pa] = list[i], [rb, pb] = list[j];
    const sa = estimateSize(ra), sb = estimateSize(rb);
    if (Math.abs(pa[0] - pb[0]) < (sa.w + sb.w) / 2 - 1 && Math.abs(pa[1] - pb[1]) < (sa.h + sb.h) / 2 - 1) ov++;
  }
  check('板框偏紧时自动扩框消解重叠', ov === 0, '残留重叠 ' + ov + ' · 尝试 ' + r.diagnostics.outlineTries + ' 次');

  /* 显式机械尺寸不得被擅自放大 */
  const fixed = place({ comps, nets, outline: tight });
  check('显式板框不被擅自放大', fixed.diagnostics.outlineTries === 1 && fixed.outline.maxX === tight.maxX,
    'tries=' + fixed.diagnostics.outlineTries + ' maxX=' + fixed.outline.maxX);
}

/* 8. 「已有原理图 → 只跑 PCB」入口的静态契约 */
{
  const fp = path.join(GENERATOR, 'scripts', 'from-project.mjs');
  check('from-project 入口存在', fs.existsSync(fp), 'scripts/from-project.mjs');
  if (fs.existsSync(fp)) {
    const src = fs.readFileSync(fp, 'utf8');
    /* 红线：不得写死任何具体工程的位号/坐标/走线 */
    check('from-project 无写死工程数据', !/wei-pcb-ai|ad834|stm32led|地阔星/i.test(src), '不含具体工程名');
    check('from-project 从网表反推契约', /parseNetlistComponents/.test(src) && /parseNetlistNets/.test(src), '网表解析函数');
    check('from-project 不改源工程', /copyAndIsolate/.test(src) && /isolateProjectDocuments/.test(src), '复制隔离');
    /* 大参数必须走文件：电路 JSON 内联命令行会撞 32767 上限 */
    const stage05 = fs.readFileSync(path.join(SCRIPTS, '..', 'workflow', 'stages', '05-pcb.mjs'), 'utf8');
    check('阶段05 参数走文件（不内联命令行）', /invokeFileArgs/.test(stage05) && /argsFile/.test(stage05), 'invokeFileArgs');
    const stage03 = fs.readFileSync(path.join(SCRIPTS, '..', 'workflow', 'stages', '03-generate.mjs'), 'utf8');
    check('阶段03 参数走文件（不内联命令行）', /invokeFileArgs/.test(stage03) && /argsFile/.test(stage03), 'invokeFileArgs');
    const lib = fs.readFileSync(path.join(SCRIPTS, '..', 'workflow', 'lib', 'lceda.mjs'), 'utf8');
    check('invokeFileArgs 已实现', /export function invokeFileArgs/.test(lib), 'lceda.mjs');
    check('参数文件读取片段已导出', /ARGS_FROM_FILE_SNIPPET/.test(lib), 'ARGS_FROM_FILE_SNIPPET');
  }
}

/* 9. 布线引擎：必须用纯 Node 迷宫布线，不得回退到 EDA 原生 autoRouting */
{
  const st = fs.readFileSync(path.join(SCRIPTS, '..', 'workflow', 'stages', '05-pcb.mjs'), 'utf8');
  const repair=fs.readFileSync(path.join(SCRIPTS,'pcb-route-repair.mjs'),'utf8');
  const worker=fs.readFileSync(path.join(SCRIPTS,'pcb-route-worker.mjs'),'utf8');
  check('阶段05 用纯 Node 迷宫布线', /runRouteWorker\s*\(/.test(st) && /ROUTE_WORKER/.test(st) && /pcb-route-repair/.test(st)
    && /routeWithRepair\s*\(/.test(worker) && /pcbRoute\s*\(/.test(repair) && /p2-pcbmaze/.test(repair),'stage/worker → routeWithRepair → pcbRoute');
  check('布线子进程失败不在主进程同步重跑', !/routeWithRepair\s*\(/.test(st), '失败保留检查点，独立入口关闭writer');
  check('网络目标宽度从共享合同进入搜索',/bound\.contract\.routeWidths/.test(st) && /netWidths/.test(repair),'shared contract');
  check('离线修复具备预算与独立验收',/maxAttempts/.test(repair) && /deadlineMs/.test(repair) && /assessRoute\(args,candidate\)/.test(repair),'bounded repair');
  check('必需项失败在写盘前停止',/if\(!routed\.report\.acceptance\.ok/.test(st),'fail closed before apply');
  check('阶段05 声明 buildOnly（先放件后离线布线）', /buildOnly:\s*true/.test(st), 'buildOnly');
  check('阶段05 不依赖原生 autoRouting 出结果', !/out\.route\s*=\s*\{\s*\.\.\.route,\s*wallMs/.test(st) || /engine:\s*'pcbRoute'/.test(st), 'engine=pcbRoute');
  const code = fs.readFileSync(path.join(SCRIPTS, '..', 'workflow', 'code', '05-pcb.js'), 'utf8');
  check('05-pcb.js 支持 buildOnly 分支', /A\.buildOnly\s*===\s*true/.test(code), 'buildOnly');
  for (const f of ['pcb-apply-route.js', 'pcb-replace-lines.js', 'pcb-clean-stubs.js', 'pcb-final-drc.js']) {
    check('写回工具存在 ' + f, fs.existsSync(path.join(SCRIPTS, '..', 'workflow', 'code', f)), f);
  }
  check('PCB 文件按工程索引选取', /export function pickPcbFile/.test(st) && /pickPcbFile\(pcbDir/.test(st), 'pickPcbFile');
  check('阶段05 无写死工程数据', !/wei-pcb-ai|ad834|AD834|stm32led|地阔星/i.test(st), '通用');
}

const failed = results.filter((x) => !x.ok);
if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ ok: failed.length === 0, results }, null, 2));
} else {
  for (const item of results) console.log((item.ok ? 'OK  ' : 'FAIL') + '  ' + item.name + (item.detail ? '  (' + item.detail + ')' : ''));
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
}
process.exitCode = failed.length ? 1 : 0;
