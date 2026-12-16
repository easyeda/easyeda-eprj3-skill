#!/usr/bin/env node
/**
 * from-project.mjs —— 从「已有原理图的 EPRJ3 工程」跑 PCB（不新建工程）。
 *
 * 定位：工作流原先只有「给电路 JSON、从零新建工程」这一个入口。很多真实场景是
 *       原理图已经画好了（人画的、或上一轮工作流生成的），只需要在它上面把 PCB 做出来。
 *       这个入口补上那条路：复制工程 → 改名隔离 → 从原理图导出网表 → 反推电路契约 → 只跑 PCB。
 *
 * 关键纪律：
 *   · 不改源工程。一切在复制出来的新工程上做。
 *   · 电路契约（器件/网络）从原理图【网表真值】反推，不是手写、不读旧工程数据。
 *   · 不写死任何器件位置或走线：位置与布线全部由工作流算法生成。
 *
 * 用法：
 *   node scripts/from-project.mjs --source "<源工程目录>" --name <新工程名> [--output <目录>] [--dry-run]
 *   node scripts/from-project.mjs --source "<源工程目录>" --name <新工程名> --upto 05
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { doctor, openSession, closeSession, invokeFile, nodeEnv, sleep } from '../assets/runtime/workflow/lib/lceda.mjs';
import { projectRoots, exe, defaultOutputDir } from '../assets/runtime/workflow/config.mjs';
import { isolateProjectDocuments } from '../assets/runtime/scripts/p2-lib.mjs';
import { normalizeCircuit } from '../assets/runtime/workflow/lib/normalize.mjs';
import { verifyNew, copyProject } from './run-eda.mjs';
import { parseJlcNetlist } from '../assets/runtime/workflow/lib/jlc-netlist.mjs';
import { independentWorkDir } from '../assets/runtime/workflow/lib/delivery-paths.mjs';

const skill = path.resolve(import.meta.dirname, '..');
const workspace = path.resolve(skill, '..');
const assetsRuntime = path.join(skill, 'assets', 'runtime');
const runtime = process.env.PCB_WORKFLOW_RUNTIME || path.join(workspace, 'runtime');
const hash = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const requireTrue = (c, m) => { if (!c) throw new Error(m); };
const files = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  requireTrue(!e.isSymbolicLink(), '源工程内不允许符号链接/目录联接: ' + path.join(dir, e.name));
  return e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)];
});
const write = (f, v) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(v, null, 2), 'utf8');
  fs.renameSync(tmp, f);
};

/* ══════════ Protel2 网表 → 电路契约（纯函数，可单测）══════════
   网表是原理图的电气真值：器件块给出位号/型号/LCSC，网络块给出 pin→net。
   电路契约只从这两样反推，不读任何旧工程的坐标或布线数据。 */

/** 解析器件块：返回 [{ref, part, lcsc, value, footprint, uniqueId}] */
export function parseNetlistComponents(txt) {
  const out = [];
  for (const m of txt.matchAll(/\[\s*\r?\n([\s\S]*?)\r?\n\]/g)) {
    const lines = m[1].split(/\r?\n/).map((l) => l.replace(/\r$/, ''));
    const kv = new Map();
    for (let i = 0; i + 1 < lines.length; i += 2) kv.set(lines[i].trim(), lines[i + 1].trim());
    const ref = kv.get('DESIGNATOR');
    if (!ref || /[\s.:]/.test(ref)) continue;
    out.push({
      ref,
      part: kv.get('PARTTYPE') || kv.get('Device') || '',
      lcsc: kv.get('Supplier Part') || '',
      value: kv.get('Value') || kv.get('Name') || kv.get('PARTTYPE') || '',
      footprint: kv.get('FOOTPRINT') || '',
      uniqueId: kv.get('Unique ID') || '',
    });
  }
  return out;
}

/** 解析网络块：返回 [{name, pins:['R1.1', ...]}]（pins 已排序去重） */
export function parseNetlistNets(txt) {
  const nets = [];
  for (const m of txt.matchAll(/\(\s*\r?\n([\s\S]*?)\r?\n\)/g)) {
    const lines = m[1].split(/\r?\n/).map((l) => l.replace(/\r$/, '').trim()).filter(Boolean);
    if (!lines.length) continue;
    const name = lines[0].trim();
    if (!name) continue;
    const pins = new Set();
    for (const line of lines.slice(1)) {
      const tok = line.split(/\s+/)[0];
      const d = tok.indexOf('-');
      if (d > 0) pins.add(`${tok.slice(0, d)}.${tok.slice(d + 1)}`);
    }
    if (pins.size) nets.push({ name, pins: [...pins].sort() });
  }
  return nets;
}

/** 复制源工程到新目录并改名隔离：文档 uuid 与工程名都换掉，库/器件身份/网络保留。 */
export function copyAndIsolate(sourceDir, targetDir, newName) {
  requireTrue(fs.existsSync(sourceDir), '源工程目录不存在: ' + sourceDir);
  requireTrue(!fs.existsSync(targetDir), '目标工程已存在: ' + targetDir);
  requireTrue(!isInside(sourceDir, targetDir), '工作副本不能位于源工程内');
  const srcIndex = resolveProjectSource(sourceDir).index;
  const manifest = JSON.parse(fs.readFileSync(srcIndex, 'utf8'));
  const { manifest: isolated, remap } = isolateProjectDocuments(manifest, newName);
  const proof = [], excludedArtifacts = [];
  fs.mkdirSync(targetDir, { recursive: true });
  for (const from of files(sourceDir)) {
    const rel = path.relative(sourceDir, from);
    // Old reports can contain native checkpoints with the same document UUID.
    if (/^(?:exports|reports)(?:[\\/]|$)/i.test(rel)) {
      excludedArtifacts.push({ path: rel.replaceAll('\\', '/'), sha256: hash(from), reason: 'prior-run-artifact' });
      continue;
    }
    const to = path.join(targetDir, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    if (rel === path.basename(srcIndex)) continue;   /* 索引单独写改名版 */
    /* 文本类文档做 uuid 改写；二进制/图片原样复制 */
    if (/\.(esch2|epcb2|ecfg|epan2|evar)$/i.test(rel)) {
      const text = fs.readFileSync(from, 'utf8');
      fs.writeFileSync(to, remap(text), 'utf8');
    } else {
      fs.copyFileSync(from, to);
    }
    proof.push({ path: rel.replaceAll('\\', '/'), bytes: fs.statSync(to).size });
  }
  fs.writeFileSync(path.join(targetDir, newName + '.eprj3'), JSON.stringify(isolated, null, 2), 'utf8');
  fs.mkdirSync(path.join(targetDir, 'pcb'), { recursive: true });
  proof.push({ path: newName + '.eprj3', bytes: fs.statSync(path.join(targetDir, newName + '.eprj3')).size });
  return { proof, excludedArtifacts, manifest: isolated, sourceIndex: srcIndex };
}

/** 网表 → 电路契约。既有工程保留源器件/封装身份，不因缺少采购编号而重搜替换。 */
export function buildCircuit({ name, components, nets, description }) {
  const missing = components.filter((c) => !c.part).map((c) => c.ref);
  requireTrue(missing.length === 0, '网表里有器件缺型号: ' + missing.join(', '));
  const noLcsc = components.filter((c) => !/^C\d+$/.test(c.lcsc || '')).map((c) => c.ref);
  return {
    name,
    description: description || ('从已有原理图工程反推的电路契约：' + name),
    project: { friendlyName: name, slug: name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''), description: 'PCB generated from existing schematic' },
    components: components.map((c) => ({ ...c })),
    nets,
    _provenance: { source: 'existing-schematic-netlist', noLcscRefs: noLcsc },
  };
}

export function options(argv) {
  const o = { output: defaultOutputDir(workspace), upto: '06', dryRun: false, layers: null, layout: null };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--dry-run') o.dryRun = true;
    else if (k === '--layout-only') o.layoutOnly = true;
    else if (k === '--help') o.help = true;
    else if (['--source', '--name', '--output', '--upto', '--layers', '--layout', '--netlist', '--constraints'].includes(k)) {
      requireTrue(argv[i + 1] && !argv[i + 1].startsWith('--'), k + '缺参数');
      o[k.slice(2)] = argv[++i];
    } else throw new Error('未知参数: ' + k);
  }
  return o;
}

function isInside(parent, child) {
  const physical = value => {
    let existing = path.resolve(value), suffix = [];
    while (!fs.existsSync(existing)) { suffix.unshift(path.basename(existing)); const next = path.dirname(existing); if (next === existing) break; existing = next; }
    return path.join(fs.realpathSync(existing), ...suffix);
  };
  const rel = path.relative(physical(parent), physical(child));
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

export function resolveProjectSource(input) {
  const absolute = path.resolve(input);
  requireTrue(fs.existsSync(absolute), '源工程不存在: ' + absolute);
  const dir = fs.statSync(absolute).isDirectory() ? absolute : path.dirname(absolute);
  const indices = fs.readdirSync(dir).filter(n => n.toLowerCase().endsWith('.eprj3'));
  requireTrue(indices.length === 1, '工程目录必须只包含一个 EPRJ3 索引，避免把另一工程一并复制');
  const index = fs.statSync(absolute).isFile() ? absolute : indices.length === 1 ? path.join(dir, indices[0]) : null;
  requireTrue(index && /\.eprj3$/i.test(index), '需要唯一的 EPRJ3 工程索引（请提供完整文件夹工程）');
  const manifest = JSON.parse(fs.readFileSync(index, 'utf8'));
  requireTrue(manifest.profile && Object.keys(manifest.profile.schematics || {}).length === 1,
    '当前入口要求选定单个原理图；多 Board/多原理图工程须先明确目标，禁止默认处理第一项');
  requireTrue(Object.keys(manifest.profile.boards || {}).length <= 1 && Object.keys(manifest.profile.pcbs || {}).length <= 1,
    '当前入口不接受未选定目标的多 Board/多 PCB 工程');
  return { dir, index, manifest };
}

export function compareNetlists(actual, expected) {
  const index = nets => {
    const m = new Map(), groups = new Map();
    for (const n of nets) for (const p of n.pins || []) {
      requireTrue(typeof p === 'string' && p.includes('.'), '网表引脚格式无效: ' + p);
      if (m.has(p)) throw new Error('网表引脚重复归属: ' + p);
      m.set(p, n.name);
      if (!groups.has(n.name)) groups.set(n.name, []);
      groups.get(n.name).push(p);
    }
    requireTrue(m.size > 0, '网表没有连接引脚');
    return { m, signatures: new Map([...groups].map(([name, ps]) => [name, JSON.stringify(ps.sort())])) };
  };
  const ai = index(actual), bi = index(expected), a = ai.m, b = bi.m, differences = [];
  for (const pin of new Set([...a.keys(), ...b.keys()])) {
    if (!a.has(pin) || !b.has(pin)) { differences.push({ pin, actual: a.get(pin), expected: b.get(pin), reason: '引脚集合不同' }); continue; }
    const an = a.get(pin), bn = b.get(pin);
    if (ai.signatures.get(an) !== bi.signatures.get(bn) || (an !== bn && !(/^\$\d*N\d+$/i.test(an) && /^\$\d*N\d+$/i.test(bn)))) {
      differences.push({ pin, actual: an, expected: bn, reason: '网络连接或显式名称不同' });
    }
  }
  return { ok: !differences.length, pins: b.size, differences };
}

export function readExternalNetlist(file) {
  const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const json = text.trimStart().startsWith('{') ? JSON.parse(text) : null;
  const native = json?.components ? parseJlcNetlist(json) : null;
  const nets = native?.nets || (json ? json.nets : parseNetlistNets(text));
  requireTrue(Array.isArray(nets) && nets.length && nets.every(n => typeof n.name === 'string' && Array.isArray(n.pins)),
    '独立网表需为 JLCEDA/enet v2、Protel2 或 {nets:[{name,pins}]} JSON；其它格式需明确转换');
  compareNetlists(nets, nets);
  return { nets, sha256: hash(file), format: native ? 'JLCEDA-enet-v2' : json ? 'nets-json' : 'Protel2' };
}

function sourceDigest(dir) {
  return crypto.createHash('sha256').update(files(dir).sort().map(f => path.relative(dir, f) + ':' + hash(f)).join('\n')).digest('hex');
}

async function child(entry, args) {
  await new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [path.join(assetsRuntime, 'workflow', entry), ...args],
      { cwd: assetsRuntime, env: { ...nodeEnv(), PCB_WORKFLOW_REPORTS: path.join(runtime, 'reports') }, stdio: 'inherit', windowsHide: true });
    p.on('error', reject);
    p.on('exit', (code, signal) => code === 0 ? resolve() : reject(new Error('子流程失败: code=' + code + ', signal=' + signal)));
  });
}

export async function main(argv = process.argv.slice(2)) {
  const o = options(argv);
  if (o.help) {
    console.log('用法: node scripts/from-project.mjs --source "<工程目录或eprj3索引>" --name <新工程名> [--netlist <Protel2|JLCEDA-v2.enet|nets-JSON>] [--constraints <PCB约束JSON>] [--output <目录>] [--upto 05|06] [--layout-only] [--layers auto|2|4] [--layout native|ours|channel] [--dry-run]');
    console.log('  从「已有原理图」的 EPRJ3 工程跑 PCB：复制→改名隔离→导出网表→反推契约→跑 PCB 阶段。');
    return 0;
  }
  requireTrue(Number(process.versions.node.split('.')[0]) >= 22, '需要 Node.js 22 以上');
  requireTrue(o.source, '必须提供 --source 源工程目录');
  requireTrue(o.name, '必须提供 --name 新工程名');
  requireTrue(/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(o.name), '工程名只允许字母、数字、点、下划线和短横线');
  requireTrue(!/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(o.name) && !o.name.endsWith('.'), '工程名不能使用 Windows 保留名称或以点结尾');

  requireTrue([5, 6].includes(Number(o.upto)), '--upto 只允许 05 或 06');
  if (o.layoutOnly) o.upto = '05';
  if (o.layers) requireTrue(['auto', '2', '4'].includes(o.layers), '--layers 只允许 auto、2、4（其它层数尚未验证）');
  if (o.layout) requireTrue(['native', 'ours', 'channel'].includes(o.layout), '--layout 无效');
  const sourceInfo = resolveProjectSource(o.source), source = sourceInfo.dir;
  const external = o.netlist ? readExternalNetlist(path.resolve(o.netlist)) : null;
  const constraintsPath = o.constraints ? path.resolve(o.constraints) : null;
  const constraints = constraintsPath ? JSON.parse(fs.readFileSync(constraintsPath, 'utf8')) : {};
  requireTrue(constraints && typeof constraints === 'object' && !Array.isArray(constraints), '约束文件须为 PCB 约束对象');
  if((constraints.pcb||constraints).layoutOnly===true){o.layoutOnly=true;o.upto='05';}
  const roots = projectRoots();
  const root = roots.find((r) => fs.existsSync(path.join(r, o.name)));
  requireTrue(!root, '目标工程名已存在于工程目录: ' + o.name);
  const delivered = path.join(path.resolve(o.output), o.name);
  const target = independentWorkDir(roots[0] ? path.join(roots[0], o.name) : path.join(source, '..', o.name), delivered);
  requireTrue(!fs.existsSync(target), '目标工程已存在: ' + target);
  requireTrue(!isInside(source, target) && !isInside(source, delivered), '工作副本和交付目录必须位于源工程之外');
  requireTrue(!isInside(target, delivered) && !isInside(delivered, target), '工作副本与交付目录必须相互独立');
  requireTrue(!fs.existsSync(delivered), '交付目录已存在: ' + delivered);
  const evidence = path.join(runtime, 'evidence', 'from-project', o.name);
  requireTrue(!fs.existsSync(evidence), '本次名称已存在验收记录，请换新名称');
  const dryPlan = { mode: 'from-project', source, index: sourceInfo.index, workProject: target, output: delivered,
    pages: Object.keys(sourceInfo.manifest.profile.sheets || {}).length,
    createPcbIfMissing: !Object.keys(sourceInfo.manifest.profile.pcbs || {}).length,
    externalNetlist: external ? { path: path.resolve(o.netlist), format: external.format, sha256: external.sha256 } : null,
    constraints, layers: o.layers || constraints.layers || 'auto',
    stages: ['副本隔离', '源原理图网表读回与独立网表核对', '创建/关联PCB', o.layoutOnly?'仅PCB布局（不布线/铺铜）':'PCB布局布线', '关闭writer后冷开验收', '复制到output并哈希核对'] };
  if (o.dryRun) { console.log(JSON.stringify({ ...dryPlan, dryRun: true, edaStarted: false }, null, 2)); return 0; }

  const reports = path.join(runtime, 'reports');
  const sourceHash = sourceDigest(source);
  const receipt = { name: o.name, mode: 'from-project', startedAt: new Date().toISOString(),
    source, target, delivered, status: 'NOT_VERIFIED', sourceHash, externalNetlist: dryPlan.externalNetlist,
    constraintsSha256: constraintsPath ? hash(constraintsPath) : null };
  const receiptFile = path.join(evidence, 'receipt.json');
  const lock = path.join(runtime, 'locks', o.name + '.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const lockFd = fs.openSync(lock, 'wx');
  let sid = null;
  const closeWriter = async () => {
    if (!sid) return;
    const closing = sid; sid = null;
    const closed = await closeSession(closing, { timeout: 120000, label: 'from-project/close-writer' });
    write(path.join(evidence, 'writer-close.json'), closed);
    requireTrue(closed.ok, '写会话关闭失败，禁止冷开或交付，须先对账');
  };
  try {
    fs.writeFileSync(lockFd, JSON.stringify({ pid: process.pid, source, target }));
    write(receiptFile, receipt);
    /* ① 复制 + 改名隔离（不动源工程） */
    console.log('▶ 复制并改名隔离: ' + path.basename(source) + ' → ' + o.name);
    const copied = copyAndIsolate(source, target, o.name);
    receipt.copiedFiles = copied.proof.length;
    write(receiptFile, receipt);

    /* ② 环境门禁 */
    const doc = await doctor({ exe });
    requireTrue(doc.ok && doc.value?.connected === true && doc.value?.versionMatch === true, '环境检查未通过');

    /* ③ 打开新工程，导出原理图网表 */
    const projectPath = path.join(target, o.name + '.eprj3');
    const exportDir = path.join(target, 'exports');
    fs.mkdirSync(exportDir, { recursive: true });
    let netlist = null, jlc = null, schematicPositions = {};
    {
      sid = await openSession(projectPath, { headless: true, timeout: 60000 });
      requireTrue(sid, '打开新工程失败');
      await sleep(5000);
      const r = await invokeFile(sid, path.join(assetsRuntime, 'workflow/code/from-project-netlist.js'),
        { args: { exportDir }, timeoutMs: 240000, label: 'from-project/netlist' });
      requireTrue(r.ok, '网表导出调用失败: ' + JSON.stringify(r.error));
      const v = r.value || {};
      requireTrue(v.ok === true, '网表导出失败: ' + (v.error || '未知'));
      netlist = v.netlistText;
      requireTrue(typeof netlist === 'string' && netlist.length > 0, '网表为空');
      receipt.pageCount = v.pageCount;
      receipt.channelCount = v.jlcNetlistText ? 1 : 0;
      if (v.jlcNetlistText) jlc = parseJlcNetlist(v.jlcNetlistText);
      schematicPositions = v.componentPositions || {};
      console.log('  原理图页 ' + v.pageCount + ' · 网表 ' + netlist.length + ' 字节');
    }

    /* ④ 网表 → 电路契约 */
    const comps = jlc?.components || parseNetlistComponents(netlist);
    const nets = jlc?.nets || parseNetlistNets(netlist);
    requireTrue(comps.length > 0, '网表里解析不出器件');
    requireTrue(nets.length > 0, '网表里解析不出网络');
    if (external) {
      receipt.netlistComparison = compareNetlists(nets, external.nets);
      write(path.join(evidence, 'external-netlist-check.json'), receipt.netlistComparison);
      requireTrue(receipt.netlistComparison.ok, '独立网表与原理图不一致，已停止: ' + JSON.stringify(receipt.netlistComparison.differences.slice(0, 10)));
    }
    const circuit = buildCircuit({ name: o.name, components: comps, nets });
    for (const c of circuit.components) if (schematicPositions[c.ref]) [c.x,c.y] = schematicPositions[c.ref];
    circuit._provenance.pageCount = receipt.pageCount;
    circuit.pcb = { ...(constraints.pcb || constraints),
      ...(o.layoutOnly ? { layoutOnly: true, layoutEngine: 'ours' } : {}),
      ...(o.layers ? { layers: o.layers === 'auto' ? 'auto' : Number(o.layers) } : {}),
      ...(o.layout ? { layoutEngine: o.layout } : {}) };
    const normalized = normalizeCircuit(circuit);
    requireTrue(!normalized.errors?.length, '项目约束未通过: ' + normalized.errors?.join('; '));
    const circuitFile = path.join(evidence, 'circuit.json');
    write(circuitFile, normalized.circuit);
    write(path.join(evidence, 'project-plan.json'), normalized.circuit.projectPlan);
    receipt.components = comps.length;
    receipt.nets = nets.length;
    receipt.circuitFile = circuitFile;
    console.log('  电路契约: ' + comps.length + ' 器件 / ' + nets.length + ' 网络 → ' + circuitFile);

    /* 只有原理图时，在已隔离且网表一致的副本上创建并关联PCB。 */
    {
      const schematic = Object.values(copied.manifest.profile.schematics)[0];
      const board = Object.values(copied.manifest.profile.boards || {})[0];
      const prepared = await invokeFile(sid, path.join(assetsRuntime, 'workflow/code/from-project-prepare.js'), {
        args: { schematicUuid: schematic.uuid, boardName: board?.title }, timeoutMs: 180000, label: 'from-project/prepare-pcb' });
      write(path.join(evidence, 'pcb-preparation.json'), prepared);
      requireTrue(prepared.ok && prepared.value?.ok === true, 'PCB文档创建/关联失败: ' + JSON.stringify(prepared.error || prepared.value));
    }

    /* ⑤ 只跑 PCB 阶段（原理图已存在，从 05 起） */
    console.log('▶ 从阶段 05 起跑 PCB（原理图沿用工程内已有内容）');
    const before = new Set(fs.existsSync(reports) ? fs.readdirSync(reports) : []);
    await child('run.mjs', ['--circuit', circuitFile, '--name', o.name, '--project', projectPath,
      '--from', '05', '--upto', o.upto, '--session', sid]);
    await closeWriter();
    const found = fs.readdirSync(reports).filter(d => !before.has(d) && fs.existsSync(path.join(reports, d, 'summary.json')))
      .map(d => ({ dir: path.join(reports, d), summary: JSON.parse(fs.readFileSync(path.join(reports, d, 'summary.json'), 'utf8')) }))
      .filter(x => path.resolve(x.summary.state?.projectPath || '') === path.resolve(projectPath));
    requireTrue(found.length === 1 && found[0].summary.allOk === true, '无法确认本次PCB阶段报告');
    receipt.reportDir = found[0].dir;
    if (Number(o.upto) === 6) {
      const manufacture = JSON.parse(fs.readFileSync(path.join(found[0].dir, '06-deliver.json'), 'utf8'));
      requireTrue(manufacture.ok && Array.isArray(manufacture.manifest) && manufacture.manifest.length && manufacture.manifest.every(f =>
        fs.existsSync(path.join(found[0].summary.state.exportDir, f.file)) && fs.statSync(path.join(found[0].summary.state.exportDir, f.file)).size > 0), '制造资料缺失或为空');
      receipt.manufactureFiles = manufacture.manifest.length;
    }
    receipt.gates = await verifyNew(found[0].summary.state, normalized.circuit, o.name, evidence);
    receipt.pendingChecks = [...normalized.circuit.projectPlan.pending,...(o.layoutOnly ? [
      {rule:'ROUTING_AND_COPPER',status:'NOT_ROUTED'},
      ...(receipt.gates.warnings.length?[{rule:'SOURCE_SCHEMATIC_FINDINGS',status:'REVIEW_REQUIRED',count:receipt.gates.warnings.length}]:[]),
      {rule:'MECHANICAL_BODY_3D',status:'NOT_VERIFIED'},
      {rule:'MANUFACTURING',status:'NOT_VERIFIED'}
    ] : [])];
    receipt.verificationScope = o.layoutOnly ? '仅布局/机械锚点及已有网表；原理图电气问题记录待处理，尚未布线或铺铜' : '已实现的几何/网表/DRC约束；不替代阻抗、载流、RF与机械/制造验收';
    requireTrue(sourceDigest(source) === sourceHash, '源工程在执行期间发生变化，验收基线已失效');
    if (external) requireTrue(hash(path.resolve(o.netlist)) === external.sha256, '独立网表在运行中被修改');
    if (constraintsPath) requireTrue(hash(constraintsPath) === receipt.constraintsSha256, '约束文件在运行中被修改');
    receipt.files = copyProject(target, delivered, o.name,{circuit:normalized.circuit,evidence,gates:receipt.gates});
    receipt.project = path.join(delivered, o.name + '.eprj3');
    receipt.status = o.layoutOnly ? 'LAYOUT_VERIFIED' : Number(o.upto) === 6 ? 'GENERATION_VERIFIED' : 'PCB_VERIFIED';
    receipt.finishedAt = new Date().toISOString();
    write(receiptFile, receipt);
    console.log('已完成冷开验收与交付。工程: ' + receipt.project);
    console.log('证据: ' + receiptFile);
    return 0;
  } catch (e) {
    receipt.status = 'FAILED';
    receipt.error = String(e.message || e);
    receipt.finishedAt = new Date().toISOString();
    write(receiptFile, receipt);
    throw e;
  } finally {
    try { await closeWriter(); }
    finally { fs.closeSync(lockFd); fs.rmSync(lock, { force: true }); }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  main().then((c) => { process.exitCode = c; })
    .catch((e) => { console.error(String(e.message || e)); process.exitCode = 1; });
}
