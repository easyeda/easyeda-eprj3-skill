#!/usr/bin/env node
/**
 * cli-contract.mjs —— 嘉立创 EDA CLI 契约离线核对（不启动 EDA）。
 *
 * 依据：官方《命令行客户端》文档 https://prodocs.lceda.cn/cn/api/guide/cli.html
 * 做法：读本机已安装客户端，核对工作流用到的每条子命令/选项确实存在，
 *       并把官方文档口径与本机实现口径的差异如实记录。
 *
 * 为什么需要：CLI 选项在文档与实现之间会漂移（例：--code-file 官方文档未列出，
 * 但本机实现支持）。真跑前先把这件事查清楚，避免跑一半才发现参数不被识别。
 *
 * 边界：本模块只读磁盘文件，不打开编辑器、不建立会话；因此它只能证明
 *       「选项在实现里存在」，不能证明「端点真的响应」。后者标 NOT_VERIFIED。
 */
import fs from 'node:fs';
import path from 'node:path';
import { exe, dataDir } from '../assets/runtime/workflow/config.mjs';

/** 官方文档列出的命令与选项（2026-10-19 抓取，V4.1.60+ 口径）。 */
export const DOCUMENTED = {
  commands: ['activate', 'open', 'stop', 'doctor', 'session list', 'session close',
    'session abort', 'invoke', 'functions', 'doc api', 'doc external', 'doc format'],
  globalFlags: ['--help', '--search', '--mcp'],
  invokeOptions: ['--session', '--code', '--fn', '--args', '--ext-uuid', '--timeout'],
  invokeTimeoutRangeMs: [1, 1_800_000],
};

/** 工作流实际使用的 CLI 调用面（与 lib/lceda.mjs 一一对应）。 */
export const USED = [
  { call: 'doctor', args: ['doctor'], label: '阶段01 环境探测' },
  { call: 'doc api', args: ['doc', 'api'], label: '阶段01 API 能力清单' },
  { call: 'open', args: ['open', '--path', '<path>', '--headless', '<bool>'], label: '会话建立' },
  { call: 'invoke(--code-file)', args: ['invoke', '--session', '<id>', '--ext-uuid', 'eda',
    '--timeout', '<ms>', '--code-file', '<file>'], label: '阶段02-05 编辑器内执行' },
  { call: 'session list', args: ['session', 'list'], label: '超时对账' },
  { call: 'session close', args: ['session', 'close', '--session', '<id>', '--destroy'], label: '收尾' },
];

/** 从可执行文件路径推出客户端安装目录。 */
export function installRoot(exePath = exe) {
  return path.dirname(exePath);
}

/** 读取客户端版本号（version 文件，例：v41.2.1-jlc-sa-win-x64.6）。 */
export function readVersion(exePath = exe) {
  const root = installRoot(exePath);
  for (const name of ['version', 'resources/app/version.txt']) {
    const f = path.join(root, name);
    try { if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8').trim(); } catch { /* 继续找下一个 */ }
  }
  return null;
}

/** 读 CLI 实现体（resources/app/app.js）。读不到就返回 null，由调用方标 NOT_VERIFIED。 */
export function readCliBundle(exePath = exe) {
  const f = path.join(installRoot(exePath), 'resources', 'app', 'app.js');
  try { return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null; } catch { return null; }
}

export function invokeSchemaSurface(bundle) {
  const sections=[...bundle.matchAll(/\.command\(\s*["']invoke["']\s*,/g)].map(m=>
    bundle.slice(m.index+m[0].length,m.index+1800).split(/\.command\(/)[0]);
  const properties=['session','code','codeFile','args','extUuid','timeout'];
  return Object.fromEntries(properties.map(name=>[name,sections.some(section=>
    new RegExp('(?:\\{|,)'+name+':').test(section))]));
}

/** 逐条核对工作流用到的调用面在实现里是否存在。 */
export function auditCliSurface({ exePath = exe } = {}) {
  const version = readVersion(exePath);
  const bundle = readCliBundle(exePath);
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail });

  add('客户端已安装', fs.existsSync(exePath), exePath);
  add('版本号可读', !!version, version || 'version 文件缺失');
  add('CLI 实现体可读', !!bundle, bundle ? 'resources/app/app.js' : 'resources/app/app.js 缺失');
  if (!bundle) {
    return { version, bundleReadable: false, checks, verdict: 'NOT_VERIFIED', note: '客户端/实现体缺失，CLI契约没有完成核对', endpoint: 'NOT_VERIFIED',
      reason: '读不到 CLI 实现体，无法离线核对选项；需真跑 doctor 确认' };
  }

  /* 子命令检测：压缩后的实现把命令名抽成常量（例：su="doctor"、vg="doc.api"），
     注册处用 `.command(<变量>,{...})`。所以按【字符串常量 + .command( 调用数】判定，
     不去匹配具体的注册表达式 —— 那种匹配会被压缩改名打穿。 */
  const cmdCount = (bundle.match(/\.command\(/g) || []).length;
  add('子命令注册存在', cmdCount >= 10, '.command( 调用 ' + cmdCount + ' 处');
  const hasLiteral = (name) => bundle.includes('"' + name + '"');
  for (const cmd of ['doctor', 'open', 'stop', 'invoke', 'functions']) {
    add('子命令常量 ' + cmd, hasLiteral(cmd), '"' + cmd + '"');
  }
  for (const id of ['session.list', 'session.close', 'session.abort', 'doc.api', 'doc.external', 'doc.format']) {
    add('命令 ID ' + id, hasLiteral(id), '"' + id + '"');
  }

  /* invoke 选项：本机实现用 camelCase 属性名 codeFile / extUuid */
  /* Detect the stable invoke schema, not minifier-generated variable names. */
  const invokeSchema = invokeSchemaSurface(bundle);
  const propertyNames = ['session','code','codeFile','args','extUuid','timeout'];
  for (const name of propertyNames) {
    const present = invokeSchema[name];
    add('invoke --' + name, present, 'invoke input property ' + name);
  }
  add('--code 与 --code-file 互斥', bundle.includes('mutually exclusive'), '实现内显式校验');
  add('--code-file 支持 stdin（-）', bundle.includes('readStdin()'), 'G4="-" → readStdin');

  /* 超时上限：官方文档 1800000ms */
  /* 压缩后超时上限是算式：Is=24*60*60*1e3 = 24h；官方文档写 1800000(30min)。
     以本机实现为准并如实记录这个差异 —— 实现比文档更宽，工作流预算按文档上限自查。 */
  const implMaxMs = /Invocation budget in ms/.test(bundle) && bundle.includes('24*60*60*1e3') ? 24 * 60 * 60 * 1000 : null;
  add('超时上限可实现', implMaxMs !== null, '实现上限=' + (implMaxMs ?? '未识别') + 'ms；官方文档=' + DOCUMENTED.invokeTimeoutRangeMs[1] + 'ms');
  add('MCP 模式', bundle.includes('--mcp'), 'stdio|http');

  /* 工作流侧超时预算是否越界 */
  const budgets = readInvokeBudgets();
  const over = budgets.filter((b) => b.ms > DOCUMENTED.invokeTimeoutRangeMs[1]);
  add('工作流超时预算不越界', over.length === 0,
    budgets.map((b) => b.where + '=' + b.ms).join(', ') + (over.length ? ' 越界: ' + JSON.stringify(over) : ''));

  const failed = checks.filter((c) => !c.ok);
  return {
    version, bundleReadable: true, checks,
    budgets,
    verdict: failed.length ? 'FAIL' : 'PASS',
    note: failed.length
      ? '有 CLI 契约项未满足；真跑前必须处理。'
      : '工作流用到的 CLI 调用面在本机实现里全部存在。端点响应与否仍需真跑 doctor 确认。',
    endpoint: 'NOT_VERIFIED（离线核对不建立会话）',
  };
}

/** 扫描工作流源码里的 invokeFile/invoke 超时预算，确保不超官方上限。 */
export function readInvokeBudgets() {
  const root = path.resolve(import.meta.dirname, '..', 'assets', 'runtime', 'workflow', 'stages');
  const out = [];
  if (!fs.existsSync(root)) return out;
  for (const e of fs.readdirSync(root, { withFileTypes: true })) {
    if (!e.isFile() || !e.name.endsWith('.mjs')) continue;
    const text = fs.readFileSync(path.join(root, e.name), 'utf8');
    for (const m of text.matchAll(/timeoutMs:\s*([0-9_]+)/g)) {
      out.push({ where: e.name, ms: Number(m[1].replace(/_/g, '')) });
    }
    for (const m of text.matchAll(/Math\.min\(\s*([0-9_]+)/g)) {
      out.push({ where: e.name + '(Math.min)', ms: Number(m[1].replace(/_/g, '')) });
    }
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const r = auditCliSurface();
  if (process.argv.includes('--json')) console.log(JSON.stringify(r, null, 2));
  else {
    console.log('嘉立创 EDA CLI 契约离线核对 · 版本 ' + (r.version || '?'));
    console.log('─'.repeat(64));
    for (const c of r.checks) console.log((c.ok ? 'OK  ' : 'FAIL') + '  ' + c.name + (c.detail ? '  (' + c.detail + ')' : ''));
    console.log('─'.repeat(64));
    console.log(r.verdict + ' · ' + r.note);
    console.log('端点响应: ' + r.endpoint);
  }
  process.exitCode = r.verdict === 'PASS' ? 0 : 1;
}
