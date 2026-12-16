#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { doctor, openSession, closeSession, invokeFile, sleep, sessionList, nodeEnv } from '../assets/runtime/workflow/lib/lceda.mjs';
import { projectRoots, exe, defaultOutputDir } from '../assets/runtime/workflow/config.mjs';
import { checkColdNetlists } from '../assets/runtime/workflow/lib/cold-netlist.mjs';
import { normalizeCircuit } from '../assets/runtime/workflow/lib/normalize.mjs';
import { nativePcbGeometry } from '../assets/runtime/scripts/pcb-native-geometry.mjs';
import { buildRequiredPcbPolicy, objectHash, verifyRequiredPcbFile } from '../assets/runtime/scripts/pcb-required-quality.mjs';
import { verifyProjectConstraints } from '../assets/runtime/workflow/lib/project-constraints.mjs';
import { verifyLayout } from '../assets/runtime/workflow/lib/layout-only.mjs';
import { pickPcbFile } from '../assets/runtime/workflow/stages/05-pcb.mjs';
import {pcbLayoutDrcIsClean} from '../assets/runtime/workflow/lib/quality.mjs';
import { independentWorkDir, relocateGeneratedProject, closedProjectSessionProof } from '../assets/runtime/workflow/lib/delivery-paths.mjs';

const skill = path.resolve(import.meta.dirname, '..');
const workspace = path.resolve(skill, '..');
const assetsRuntime = path.join(skill, 'assets', 'runtime');
const runtime = process.env.PCB_WORKFLOW_RUNTIME || path.join(workspace, 'runtime');
const reports = path.join(runtime, 'reports');
const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // tmp+rename 原子落盘（同目录同盘）：收据/证据写一半崩溃不再留下半截 JSON。
  // 调用面：receipt.json（三次）、sessions-before-cold / cold-session / cold-verification /
  // session-close / warning-baseline-check —— 全是 JSON 收据与证据。
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 清理残留失败不掩盖原错误 */ }
    throw e;
  }
};
const files = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e =>
  e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]);
const requireTrue = (condition, message) => { if (!condition) throw new Error(message); };
const stamp = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit',
  day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(new Date()).replace(/\D/g, '');

function options(argv) {
  const o = { mode: 'new', output: defaultOutputDir(workspace) };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (['--help', '--check', '--dry-run'].includes(key)) o[key.slice(2)] = true;
    else if (['--mode', '--input', '--name', '--output'].includes(key)) {
      requireTrue(argv[i + 1] && !argv[i + 1].startsWith('--'), key + '缺参数');
      o[key.slice(2)] = argv[++i];
    } else throw new Error('未知参数: ' + key);
  }
  return o;
}

function validateCircuit(c) {
  requireTrue(c.name && c.project?.slug && c.project?.friendlyName, '缺电路名称或project');
  for (const key of ['components', 'flags', 'wires', 'expectGroups']) requireTrue(Array.isArray(c[key]), key + '须为数组');
  requireTrue(c.components.length && c.wires.length && c.expectGroups.length, '器件、连线、期望网络不能为空');
  const refs = new Set(), flags = new Set();
  for (const p of c.components) {
    requireTrue(/^[A-Za-z]+\d+$/.test(p.ref) && !refs.has(p.ref), '位号不支持或重复: ' + p.ref);
    refs.add(p.ref);
    /* rot 可缺省（最小契约不填朝向，按 0 处理，见 03-place.js 的 comp.rot ?? 0） */
    requireTrue(p.part && /^C\d+$/.test(p.lcsc) && p.value && [p.x, p.y].every(Number.isFinite)
      && (p.rot === undefined || Number.isFinite(p.rot)), '器件数据不完整: ' + p.ref);
    requireTrue(Array.isArray(c.pcb?.positions?.[p.ref]) && c.pcb.positions[p.ref].length === 2 &&
      c.pcb.positions[p.ref].every(Number.isFinite), '自动布局后缺PCB坐标: ' + p.ref);
  }
  for (const f of c.flags) {
    requireTrue(/^[A-Za-z0-9_]+$/.test(f.name) && !flags.has(f.name) && ['Power', 'Ground'].includes(f.type)
      && [f.x, f.y].every(Number.isFinite), 'flag无效: ' + f.name);
    flags.add(f.name);
  }
  const pin = p => typeof p === 'string' && /^[A-Za-z]+\d+\.[^.\s]+$/.test(p) && refs.has(p.slice(0, p.indexOf('.')));
  const wireIds = new Set();
  for (const w of c.wires) {
    /* netLabel 型连线（引脚 → 同名标签）只有一个锚点，是合法形态；
       普通连线（真实走线）至少两个端点。 */
    const minPath = w.netLabel ? 1 : 2;
    requireTrue(w.id && !wireIds.has(w.id) && Array.isArray(w.path) && w.path.length >= minPath, '连线ID或路径无效');
    wireIds.add(w.id);
    for (const p of w.path) requireTrue(pin(p) || flags.has(p) ||
      (Array.isArray(p) && p.length === 2 && p.every(Number.isFinite)), '未知连线端点: ' + JSON.stringify(p));
  }
  const groupNames = new Set(), pins = new Set();
  for (const g of c.expectGroups) {
    requireTrue(g.name && !groupNames.has(g.name) && Array.isArray(g.pins) && g.pins.length, '期望网络名称重复或引脚为空');
    groupNames.add(g.name);
    if (g.exactNet !== undefined) requireTrue(/^[A-Za-z0-9_]+$/.test(g.exactNet), '新增网名须用字母数字下划线');
    for (const p of g.pins) {
      requireTrue(pin(p) && !pins.has(p), '期望引脚无效或重复: ' + p);
      pins.add(p);
    }
  }
  const a = c.pcb?.outline;
  requireTrue(Array.isArray(a) && a.length >= 11 && a[2] === 'L' &&
    a.filter(v => v !== 'L').every(Number.isFinite) && a[0] === a.at(-2) && a[1] === a.at(-1), 'PCB板框须闭合且带L标记');
}

async function child(entry, args) {
  await new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [path.join(assetsRuntime, 'workflow', entry), ...args],
      // nodeEnv：子进程也是 Node 脚本，必须保留 ELECTRON_RUN_AS_NODE（宿主为 Electron 时
      // process.execPath 是 Electron；用 cleanEnv 会让子进程静默 exit 0 什么都不干）。
      { cwd: assetsRuntime, env: { ...nodeEnv(), PCB_WORKFLOW_REPORTS: reports }, stdio: 'inherit', windowsHide: true });
    p.on('error', reject);
    p.on('exit', (code, signal) => code === 0 ? resolve() : reject(new Error('生成入口失败: code=' + code + ', signal=' + signal)));
  });
}

export function checkCold(v, circuit, name) {
  const layoutOnly = circuit.pcb?.layoutOnly === true;
  requireTrue(v?.ok === true && v.project?.friendly === name && v.project.pageCount === (circuit._provenance?.pageCount || 1), '冷开工程不完整或名称不符');
  requireTrue((layoutOnly || v.pcb?.drcPassed === true && v.pcb.drcCount === 0 && v.pcb.drcEntries === 0) &&
    !v.pcb.drcErr && Array.isArray(v.pcb.drcViolations), 'PCB冷开DRC未通过或检查缺失');
  if(layoutOnly){
    requireTrue(pcbLayoutDrcIsClean(v.pcb),'布局冷开存在非未连线的PCB DRC，或计数/详细证据缺失，必须先修复');
  }
  requireTrue(v.pcb.comps === circuit.components.length, 'PCB器件数与输入不符');
  requireTrue(v.pcb.copperLayers === circuit.pcb.layers, '冷开后铜层数与项目方案不符');
  for (const pair of circuit.projectPlan?.differentialPairs || []) {
    requireTrue(Array.isArray(v.pcb.rules?.differentialPairs) && v.pcb.rules.differentialPairs.some(p => p.positiveNet === pair.positive && p.negativeNet === pair.negative),
      '冷开后差分规则缺失或网络被改写: ' + pair.name);
  }
  const lengthGroups = circuit.projectPlan?.equalLengthGroups || [];
  const nativeGroups = lengthGroups.length && !lengthGroups[0].paths ? [{ name: 'WORKFLOW_EQUAL_LENGTH', paths: lengthGroups }] : lengthGroups;
  for (const group of nativeGroups.filter(g => g.paths.every(p => p.segments.length === 1))) {
    const nets = [...new Set(group.paths.map(p => p.segments[0].net))].sort();
    requireTrue(v.pcb.rules?.equalLengthGroups?.some(g => g.name === group.name && JSON.stringify([...g.nets].sort()) === JSON.stringify(nets)), '冷开后等长组缺失: ' + group.name);
  }
  requireTrue(v.schDrc && !v.schDrc.err && typeof v.schDrc.passed === 'boolean' &&
    Array.isArray(v.schDrc.violations) && v.schDrc.count === v.schDrc.violations.length, '原理图DRC缺失或条目被截断');
  const warnings = v.schDrc.violations.map(s => JSON.parse(s));
  requireTrue(layoutOnly || warnings.every(w => w.type !== 'error'), '原理图存在error');
  /* 冷开复核的警告白名单（与 stages/04-review.mjs 同口径）：
     ① 悬空类 SHOWDANDLING / SHOWFLOATING / CHECKFLOATPIN；
     ② 【同网】ONENETNAME（net 形如 "GND、GND"）—— 两个同名标签相邻被并成一个网对象，
        电气等价；异网 ONENETNAME 仍然拦下。 */
  const toleratedWarn = (w) => {
    if (w.type !== 'warn') return false;
    if (['SHOWDANDLING', 'SHOWFLOATING', 'CHECKFLOATPIN'].includes(w.rule)) return true;
    if (w.rule === 'ONENETNAME' && typeof w.net === 'string') {
      const names = w.net.split(/[、,]/).map((x) => x.trim()).filter(Boolean);
      return names.length >= 2 && new Set(names).size === 1;
    }
    return false;
  };
  requireTrue(layoutOnly || !warnings.length || warnings.every(toleratedWarn), '原理图存在未经裁定的警告');
  requireTrue(layoutOnly || warnings.length || v.schDrc.passed === true, '原理图bool检查未通过且缺少说明');
  return { ...checkColdNetlists(v,circuit), warnings, pcbDrcErrors: v.pcb.drcCount,
    mode:layoutOnly?'layout-only':'routed',
    routingStatus:layoutOnly?'NOT_ROUTED':'VERIFIED',schematicDrcPassed:v.schDrc.passed };
}

export async function verifyNew(state, circuit, name, evidence, {groundAccessPlan}={}) {
  const pcbBeforeName=pickPcbFile(path.join(state.projectDir,'pcb'),state.projectPath);
  requireTrue(pcbBeforeName,'冷开验收找不到主PCB文件');
  const pcbBeforeFile=path.join(state.projectDir,'pcb',pcbBeforeName);
  const pcbBeforeHash=hash(pcbBeforeFile);
  const listed = await sessionList();
  write(path.join(evidence, 'sessions-before-cold.json'), listed);
  requireTrue(listed.ok && Array.isArray(listed.value), '会话对账失败');
  requireTrue(!listed.value.some(s => s.status === 'alive' && (s.path?.includes(name) || s.title?.includes(name))),
    '目标工程仍在会话中，不能并发冷开');
  const sid = await openSession(state.projectPath, { headless: true, timeout: 60000 });
  requireTrue(sid, '冷开失败');
  write(path.join(evidence, 'cold-session.json'), { sessionId: sid, project: state.projectPath });
  let gates, cold;
  try {
    await sleep(5000);
    let ready = false;
    for (let i = 0; i < 25; i++) {
      const p = await invokeFile(sid, path.join(assetsRuntime, 'workflow/code/p2-probe.js'), { timeoutMs: 15000 });
      requireTrue(p.ok, '冷开载入探针失败: ' + JSON.stringify(p.error));
      if (p.value?.friendly === name && p.value.pages === (circuit._provenance?.pageCount || 1) && p.value.pcb) { ready = true; break; }
      await sleep(1500);
    }
    requireTrue(ready, '冷开完整结构未载入');
    const r = await invokeFile(sid, path.join(assetsRuntime, 'workflow/code/p2-verify.js'), { timeoutMs: 300000 });
    write(path.join(evidence, 'cold-verification.json'), r);
    requireTrue(r.ok, '冷开实际检查失败: ' + JSON.stringify(r.error));
    cold=r.value;
    gates = checkCold(cold, circuit, name);
  } finally {
    const close = await closeSession(sid, { timeout: 120000 });
    write(path.join(evidence, 'session-close.json'), close);
    requireTrue(close.ok, '自建冷开会话关闭失败，须对账');
  }
  const pcbName = pickPcbFile(path.join(state.projectDir, 'pcb'), state.projectPath);
  requireTrue(pcbName, '冷开验收找不到主PCB文件');
  const geometry = nativePcbGeometry(path.join(state.projectDir, 'pcb', pcbName),{layoutOnly:circuit.pcb?.layoutOnly===true});
  // This is an executor-preserved geometry plan, never a task-supplied verdict.
  // The constraint verifier rechecks options, pad coverage, paths, vias and
  // actual copper; native cold DRC above remains mandatory.
  if(groundAccessPlan)write(path.join(evidence,'preserved-ground-access.json'),{plan:groundAccessPlan,inputSha256:objectHash(circuit),planSha256:objectHash(groundAccessPlan),pcbSha256:hash(path.join(state.projectDir,'pcb',pcbName))});
  const constraints = verifyProjectConstraints(geometry, circuit, {groundAccessPlan});
  write(path.join(evidence, 'project-constraints.json'), constraints);
  requireTrue(constraints.ok, '冷开后项目约束未全部通过: ' + JSON.stringify(constraints.checks.filter(c => c.status !== 'PASS')));
  if(circuit.pcb?.layoutOnly){const layout=verifyLayout(geometry,circuit);write(path.join(evidence,'cold-layout.json'),layout);requireTrue(layout.ok,'冷开布局未通过: '+JSON.stringify(layout));return {...gates,layout,projectConstraints:constraints,validationScope:'仅布局、机械锚点及已有网表；DRC与电气问题原样记录，尚未布线'};}
  const binding={pcbSha256:pcbBeforeHash,coldEvidenceSha256:objectHash(cold),inputSha256:objectHash(circuit),contractSha256:objectHash(buildRequiredPcbPolicy(circuit))};
  write(path.join(evidence,'cold-artifact-binding.json'),binding);
  const requiredQuality=verifyRequiredPcbFile(path.join(state.projectDir,'pcb',pcbName),circuit,{cold,coldBinding:binding});
  write(path.join(evidence,'required-quality.json'),requiredQuality);
  requireTrue(requiredQuality.ok,'必需铜箔验收未通过，禁止交付: '+JSON.stringify(requiredQuality.checks.filter(c=>!['PASS','NOT_APPLICABLE'].includes(c.status))));
  return { ...gates, projectConstraints: constraints, requiredQuality, validationScope: '原生DRC、逐引脚网表、已实现项目约束及必需铜箔规则；制造DFM/阻抗/载流/RF等未验证项另列' };
}

export function copyProject(source, target, name, {circuit,evidence,gates}={}) {
  requireTrue(fs.existsSync(path.join(source, name + '.eprj3')), '原生工程入口不存在');
  requireTrue(!fs.existsSync(target), '交付目标已存在');
  requireTrue(circuit && evidence && gates,'交付必须带独立验收输入和证据');
  const pcbName=pickPcbFile(path.join(source,'pcb'),path.join(source,name+'.eprj3'));
  requireTrue(pcbName,'交付源缺PCB');
  const pcbFile=path.join(source,'pcb',pcbName),verifiedHash=hash(pcbFile);
  if(circuit.pcb?.layoutOnly){
    const data=nativePcbGeometry(pcbFile,{layoutOnly:true});
    requireTrue(gates.layout?.ok && verifyLayout(data,circuit).ok && verifyProjectConstraints(data,circuit).ok,'布局交付缺少有效验收');
  }else{
    const cold=read(path.join(evidence,'cold-verification.json')).value;
    const binding=read(path.join(evidence,'cold-artifact-binding.json'));
    const quality=verifyRequiredPcbFile(pcbFile,circuit,{cold,coldBinding:binding});
    write(path.join(evidence,'pre-delivery-required-quality.json'),quality);
    requireTrue(gates.requiredQuality?.ok && quality.ok,'交付前必需规则未通过，禁止创建交付目录');
  }
  const staging=target+'.pending-'+process.pid+'-'+Date.now();
  requireTrue(!fs.existsSync(staging),'交付暂存目录已存在');
  const proof = [];
  for (const from of files(source)) {
    const relative = path.relative(source, from), to = path.join(staging, relative);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
    requireTrue(hash(from) === hash(to), '交付哈希不一致: ' + relative);
    proof.push({ path: relative.replaceAll('\\', '/'), sha256: hash(to), bytes: fs.statSync(to).size });
  }
  requireTrue(hash(path.join(staging,'pcb',pcbName))===verifiedHash,'复制期间PCB变化，保留暂存证据并停止交付');
  fs.renameSync(staging,target);
  return proof;
}

async function main() {
  const o = options(process.argv.slice(2));
  if (o.help) {
    console.log('用法: node scripts/run-eda.mjs --input 电路.json [--output 目录] [--name 工程名]\n'
      + '      --check 环境检查；--dry-run 只验证输入和输出计划，不创建工程');
    return;
  }
  requireTrue(Number(process.versions.node.split('.')[0]) >= 22, '需要Node.js22以上');
  if (o.check) {
    const r = await doctor();
    console.log(JSON.stringify({ executable: exe, projectRoots: projectRoots(), doctor: r }, null, 2));
    requireTrue(r.ok && r.value?.connected === true && r.value?.versionMatch === true, '环境检查未通过');
    return;
  }
  requireTrue(o.mode === 'new', '当前工作流只支持参数化的 new 模式');
  requireTrue(o.input, '必须提供 --input 电路 JSON，不能依赖内置工程');
  const input = path.resolve(o.input);
  requireTrue(fs.existsSync(input), '电路输入不存在: ' + input);
  const s = stamp();
  const name = o.name || 'pcb-auto-' + s.slice(0, 8) + '-' + s.slice(8);
  requireTrue(/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name), '工程名只允许字母、数字、点、下划线和短横线');
  const output = path.resolve(o.output);
  const target = path.join(output, name);
  const relativeOutput = path.relative(skill, output);
  requireTrue(relativeOutput.startsWith('..' + path.sep) || relativeOutput === '..' || path.isAbsolute(relativeOutput),
    '交付目录须在源码包以外');
  const evidence = path.join(runtime, 'evidence', 'runs', name);
  requireTrue(!fs.existsSync(target) && !fs.existsSync(evidence) &&
    !fs.existsSync(path.join(reports, name)) && !projectRoots().some(root => fs.existsSync(path.join(root, name))), '名称已使用，换新编号');

  /* 输入契约：最少只需 components + nets；坐标、板框、折点均由 normalizeCircuit 计算。
     不读取内置工程，不把任何具体器件位置或布线路径写进工作流。 */
  const normalized = normalizeCircuit(read(input));
  requireTrue(!normalized.errors?.length, '项目约束未通过: ' + normalized.errors?.join('; '));
  const circuit = normalized.circuit;
  validateCircuit(circuit);
  const receipt = { name, mode: 'new', startedAt: new Date().toISOString(), output, target,
    input, inputSha256: hash(input), status: 'NOT_VERIFIED', customQualityRules: 'NOT_VERIFIED' };
  if (o['dry-run']) {
    console.log(JSON.stringify({ ...receipt, dryRun: true, components: circuit.components.length,
      nets: circuit.expectGroups.length, layoutEngine: circuit.pcb?.layoutEngine || 'native' }, null, 2));
    return;
  }
  const receiptFile = path.join(evidence, 'receipt.json');
  write(receiptFile, receipt);
  write(path.join(evidence,'circuit.json'),circuit);
  try {
    const before = new Set(fs.existsSync(reports) ? fs.readdirSync(reports) : []);
    await child('run.mjs', ['--circuit', input, '--name', name]);
    const found = fs.readdirSync(reports).filter(d => !before.has(d) && fs.existsSync(path.join(reports, d, 'summary.json')))
      .map(d => ({ dir: path.join(reports, d), summary: read(path.join(reports, d, 'summary.json')) }))
      .filter(x => path.basename(x.summary.state?.projectDir || '') === name);
    requireTrue(found.length === 1, '无法唯一定位本次六阶段报告');
    const { dir: reportDir, summary } = found[0];
    requireTrue(summary.allOk === true && summary.results?.length === 6 && summary.results.every(x => x.ok === true), '六阶段未全部完成');
    const manufactured = read(path.join(reportDir, '06-deliver.json'));
    requireTrue(manufactured.ok && Array.isArray(manufactured.manifest) && manufactured.manifest.length > 0 &&
      manufactured.manifest.every(f => fs.existsSync(path.join(summary.state.exportDir, f.file)) &&
        fs.statSync(path.join(summary.state.exportDir, f.file)).size > 0), '制造资料缺失');
    if (independentWorkDir(summary.state.projectDir, target) !== path.resolve(summary.state.projectDir)) {
      const listed = await sessionList();
      write(path.join(evidence, 'sessions-before-relocation.json'), listed);
      const closeEvidence = read(path.join(reportDir, 'session-close.json'));
      const sessionProof = closedProjectSessionProof(listed, { projectPath: summary.state.projectPath,
        sessionId: summary.state.sessionId, closeEvidence });
      const relocated = relocateGeneratedProject(summary.state, target, name);
      summary.state = relocated.state;
      write(path.join(evidence, 'working-project-relocation.json'), { ...relocated.relocation, sessionProof });
    }
    const gates = await verifyNew(summary.state, circuit, name, evidence);
    requireTrue(hash(input) === receipt.inputSha256, '运行中设计输入被修改');
    const proof = copyProject(summary.state.projectDir, target, name,{circuit,evidence,gates});
    try {
      const pcbName = pickPcbFile(path.join(target, 'pcb'), path.join(target, name + '.eprj3'));
      const deliveredPcb = pcbName && path.join(target, 'pcb', pcbName);
      requireTrue(!!deliveredPcb, '交付工程里没找到 PCB 原生文档');
      const { inspectPcb } = await import('../assets/runtime/scripts/pcb-engineer-quality.mjs');
      const q = inspectPcb(deliveredPcb);
      write(path.join(evidence, 'engineer-quality.json'), { checkedFile: deliveredPcb, ...q });
      receipt.engineerQuality = { score: q.summary.score, pass: q.summary.pass, warn: q.summary.warn,
        fail: q.summary.fail, status: 'REPORTED' };
    } catch (e) {
      receipt.engineerQuality = { status: 'NOT_VERIFIED', error: String(e.message || e) };
    }
    Object.assign(receipt, { reportDir, project: path.join(target, name + '.eprj3'), files: proof,
      gates: { ...gates, manufactureFiles: manufactured.manifest.length }, totalGenerationMs: summary.totalMs });
    receipt.status = 'GENERATION_VERIFIED';
    receipt.customQualityRules = 'IMPLEMENTED_PROJECT_CONSTRAINTS_VERIFIED';
    receipt.pendingChecks = circuit.projectPlan?.pending || [];
    receipt.finishedAt = new Date().toISOString();
    write(receiptFile, receipt);
    console.log('已完成工程生成、冷开检查与交付。');
    console.log('工程: ' + receipt.project);
    console.log('证据: ' + receiptFile);
  } catch (e) {
    receipt.status = 'FAILED';
    receipt.error = String(e.message || e);
    receipt.finishedAt = new Date().toISOString();
    write(receiptFile, receipt);
    throw e;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  main().catch(e => { console.error(String(e.message || e)); process.exitCode = 1; });
}
