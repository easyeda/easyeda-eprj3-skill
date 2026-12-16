/**
 * lceda.mjs —— 嘉立创 EDA CLI 的唯一封装层（设计原则：所有 CLI 调用必须经此文件）
 *
 * 关键设计：
 * 1. 用 execFile 的【参数数组】传参，完全绕开 shell 引号地狱
 *    （贺总报告里"值不能有空格"的坑，本质是 shell 层截断；数组传参天然免疫）
 * 2. 统一 ok 判定、超时、日志、对账入口——阶段代码不许散落裸 exec
 * 3. 纪律固化：超时≠失败可重试，close 走 finally
 *
 * 实测基线：2026-09-29，EDA 4.1.60（doctor/invoke/close 全绿，见 06-docs/03）
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { exe as CONFIG_EXE } from '../config.mjs';
import {AsyncLocalStorage} from 'node:async_hooks';

const pExecFile = promisify(execFile);
const transportContext=new AsyncLocalStorage();
export function withCliTransport(transport,fn){return transportContext.run(transport,fn);}
/** 当前异步上下文是否已有常驻官方通道（避免长任务重复打开 MCP 进程） */
export function activeCliTransport(){return transportContext.getStore()||null;}

/** Convert thrown values into bounded JSON-safe diagnostic data. */
export function describeError(value, depth = 0) {
  if (value == null) return { name: 'Error', message: String(value) };
  if (typeof value === 'string') return { name: 'Error', message: value.slice(0, 4000) };
  if (typeof value !== 'object') return { name: 'Error', message: String(value).slice(0, 4000) };
  if (depth > 4) return { name: 'Error', message: '[error detail truncated]' };
  const out = {};
  for (const key of ['name', 'message', 'code', 'stack', 'status', 'statusCode']) {
    if (!(key in value)) continue;
    const entry = value[key];
    out[key] = typeof entry === 'string' && key === 'stack' ? entry.slice(0, 4000)
      : typeof entry === 'string' ? entry.slice(0, 4000) : typeof entry === 'number' ? entry : Boolean(entry);
  }
  if (!out.message) {
    if (typeof value.error === 'string') out.message = value.error.slice(0, 4000);
    else if (value.error && typeof value.error === 'object') return describeError(value.error, depth + 1);
    else {
      try {
        const json = JSON.stringify(value, (key, entry) => key === 'stack' && typeof entry === 'string' ? entry.slice(0, 4000) : entry);
        out.message = json && json !== '{}' ? json.slice(0, 4000) : String(value).slice(0, 4000);
      } catch { out.message = String(value).slice(0, 4000); }
    }
  }
  if (!out.name) out.name = value.constructor?.name || 'Error';
  for (const key of ['detail', 'data', 'cause']) {
    if (!(key in value) || value[key] == null) continue;
    if (key === 'cause' && value.cause instanceof Error) out.cause = { name: value.cause.name, message: value.cause.message };
    else if (typeof value[key] === 'string' || typeof value[key] === 'number' || typeof value[key] === 'boolean') out[key] = value[key];
    else { try { out[key] = JSON.parse(JSON.stringify(value[key])); } catch { out[key] = String(value[key]); } }
  }
  return out;
}
export function normalizeCliFailure(result, extra = {}) {
  const normalized = { ...result, ...extra, ok: false };
  normalized.error = describeError(result?.error || result?.value?.error || result?.message || result || 'CLI failure');
  if (/TIMEOUT|ABORTED|SESSION_NOT_FOUND|SERVER_SHUTTING_DOWN|MCP_TRANSPORT_ERROR|RECOVERY_REQUIRED|PROC_ERROR/.test(String(normalized.error.code || ''))
    || extra.needsReconcile === true || result?.needsReconcile === true) normalized.needsReconcile = true;
  return normalized;
}

/** 默认可执行文件：配置收拢到 workflow/config.mjs（环境变量 LCEDA_EXE 可覆盖） */
export const DEFAULT_EXE = CONFIG_EXE;

/** 清理会污染 Electron 应用的环境变量（见 06-docs/03 坑5）：
 *  ELECTRON_RUN_AS_NODE=1 会让 lceda-pro.exe（Electron）退化成裸 Node，
 *  把 'doctor' 当脚本文件 require → "Cannot find module <cwd>\doctor"。
 *  2026-09-30 实验坐实：带上必挂，删掉必过。 */
export function cleanEnv() {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

/** 跑 **Node 子脚本** 用的环境：保留/强制 ELECTRON_RUN_AS_NODE=1。
 *  当宿主是 Electron 二进制（通过 nodeEnv() 启动 run-eda.mjs）时，
 *  process.execPath 就是 Electron；删掉这个变量，子进程会当成「再开一个 GUI 实例」
 *  立刻 exit 0 什么都不干（2026-10-13 实测：无该变量 → 脚本未执行、静默退出）。
 *  与 cleanEnv 的用途正好相反，两者不能混。 */
export function nodeEnv() {
  return { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
}

/** 单条 CLI 调用：返回解析后的 {ok,value,error,...}；进程层异常也包装成结构化失败 */
export async function cli(args, { exe = DEFAULT_EXE, timeout = 60_000, label = '' } = {}) {
  const t0 = Date.now();
  const transport=transportContext.getStore();
  if(transport){
    try {
      const result=await transport.execute(args,{timeout,label});
      if(result!==null){
        if(typeof result?.ok!=='boolean') {
          const out=normalizeCliFailure({ok:false,error:{code:'MCP_PROTOCOL_INVALID',message:'官方传输返回缺少布尔 ok 的非协议对象'},durationMsReal:Date.now()-t0,label,transport:'official-mcp'},{needsReconcile:true});
          logLine('NG ',label||args[0],JSON.stringify(out.error));
          return out;
        }
        const out={...result,durationMsReal:Date.now()-t0,label,transport:'official-mcp'};
        if(/TIMEOUT|ABORTED|SESSION_NOT_FOUND|SERVER_SHUTTING_DOWN|MCP_TRANSPORT_ERROR|RECOVERY_REQUIRED|PROC_ERROR/.test(String(out.error?.code||'')))out.needsReconcile=true;
        logLine(out.ok?'OK ':'NG ',label||args[0],out.durationMsReal+'ms [official-mcp]');return out.ok?out:normalizeCliFailure(out);
      }
    } catch(e) {
      const out=normalizeCliFailure({ok:false,error:{code:e?.code||'MCP_TRANSPORT_ERROR',...describeError(e)},durationMsReal:Date.now()-t0,label,transport:'official-mcp'},{needsReconcile:true});
      logLine('NG ',label||args[0],JSON.stringify(out.error));
      return out;
    }
  }
  if(process.env.PCB_WORKFLOW_OFFLINE==='1'&&!(path.resolve(exe)===path.resolve(process.execPath)&&/^node(?:\.exe)?$/i.test(path.basename(process.execPath)))){
    return normalizeCliFailure({ok:false,error:{code:'OFFLINE_MODE',message:'离线回归禁止启动或连接EDA客户端'},durationMsReal:0,label});
  }

  try {
    const { stdout, stderr } = await pExecFile(exe, args, {
      timeout,
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
      env: cleanEnv(),
      // execFile 参数数组模式：不经 shell，空格/中文/JSON 均原样传递
    });
    const text = (stdout || '').trim();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { ok: false, error: { code: 'BAD_JSON', message: text.slice(0, 500) }, raw: text };
    }
    const out = { ...parsed, durationMsReal: Date.now() - t0, label };
    if (/TIMEOUT|ABORTED|SESSION_NOT_FOUND|SERVER_SHUTTING_DOWN|MCP_TRANSPORT_ERROR|RECOVERY_REQUIRED|PROC_ERROR/.test(String(out.error?.code || ''))) out.needsReconcile = true;
    logLine(out.ok ? 'OK ' : 'NG ', label || args[0], `${out.durationMsReal}ms`);
    if (!out.ok) logLine('   ', 'error', JSON.stringify(describeError(out.error)));
    if (stderr && stderr.trim()) logLine('   ', 'stderr', stderr.trim().slice(0, 300));
    return out.ok ? out : normalizeCliFailure(out);
  } catch (e) {
    // CLI 业务失败可能同时返回非零退出码和完整 JSON；保留真正的 API 错误。
    if (!e.killed && e.stdout?.trim()) {
      try {
        const parsed = JSON.parse(e.stdout.trim());
        if (typeof parsed.ok === 'boolean') {
          const out = { ...parsed, durationMsReal: Date.now() - t0, label };
          if (/TIMEOUT|ABORTED|SESSION_NOT_FOUND|SERVER_SHUTTING_DOWN|MCP_TRANSPORT_ERROR|RECOVERY_REQUIRED|PROC_ERROR/.test(String(out.error?.code || ''))) out.needsReconcile = true;
          logLine(out.ok ? 'OK ' : 'NG ', label || args[0], JSON.stringify(describeError(out.error)));
          return out.ok ? out : normalizeCliFailure(out);
        }
      } catch { /* 非 JSON 的进程失败按下面的通用路径返回。 */ }
    }
    // 超时/进程异常：注意——CLI 超时不取消渲染端操作，调用方必须先对账再决定重试！
    const out = {
      ok: false,
      error: { code: e.killed ? 'TIMEOUT' : 'PROC_ERROR', message: describeError(e).message.slice(0, 4000) },
      durationMsReal: Date.now() - t0,
      label,
      needsReconcile: e.killed === true,
    };
    logLine('NG ', label || args[0], JSON.stringify(describeError(out.error)));
    return out;
  }
}

function logLine(tag, a, b) {
  const ts = new Date().toISOString().slice(11, 19);
  console.log(`[${ts}] ${tag} ${a}${b ? ' :: ' + b : ''}`);
}

/* ── 常用命令封装（全部实测于 4.1.60） ─────────────────────────── */

/** 阶段 0 步：探测桥接。connected:false = 没有编辑器窗口在跑 */
export const doctor = (o) => cli(['doctor'], o);

/** 静态 API 参考（无需会话）：list / --class-name / --method-name */
export const docApi = (extra = [], o) => cli(['doc', 'api', ...extra], o);

/** 打开工程建会话。projectPath=null → 裸编辑器（4.1.69 起支持；建工程流程用它）
 *  可见窗口在 4.1.69 已修复 BRIDGE_NOT_READY（4.1.60 坑，见 06-docs/03 坑2） */
export async function openSession(projectPath, { headless = true, ...o } = {}) {
  const a = ['open'];
  if (projectPath) a.push('--path', projectPath);
  a.push('--headless', String(headless));
  const r = await cli(a, o);
  if (r.ok && r.value?.sessionId) return r.value.sessionId;
  return null;
}

/** 在会话内执行 JS（异步函数体）。始终带 --ext-uuid eda；耗时操作调大 timeoutMs */
export function invoke(sessionId, code, { args, timeoutMs = 60_000, ...o } = {}) {
  const a = ['invoke', '--session', sessionId, '--ext-uuid', 'eda', '--timeout', String(timeoutMs)];
  if (args !== undefined) a.push('--args', JSON.stringify(args));
  a.push('--code', code); // 数组传参：代码里的空格/引号原样送达
  return cli(a, { timeout: timeoutMs + 15_000, ...o });
}

/** 纪律：代码一律写 .js 文件再传。
 *  用 CLI 的 `--code-file` 传【路径】而不是把源码塞进 `--code`——
 *  Windows 命令行上限 32767 字符，03-place.js 涨到 22 KB 时曾报
 *  `spawn ENAMETOOLONG` 直接把建板流程打断（2026-10-16 实测）。
 *  走文件后源码体积不再受限。 */
export function invokeFile(sessionId, codeFilePath, { args, timeoutMs = 60_000, ...o } = {}) {
  const a = ['invoke', '--session', sessionId, '--ext-uuid', 'eda',
    '--timeout', String(timeoutMs), '--code-file', codeFilePath];
  if (args !== undefined) a.push('--args', JSON.stringify(args));
  return cli(a, { timeout: timeoutMs + 15_000, label: o.label || `invoke:${path.basename(codeFilePath)}`, ...o });
}

/**
 * 大参数版本：把 args 落盘，让编辑器侧用 sys_FileSystem.readFileFromFileSystem 读。
 *
 * 背景（2026-10-20 实测）：阶段 05 原先把整个电路 JSON 内联进 `--args`。
 * 35 器件 / 134 引脚的电路 JSON 就撞上 Windows 命令行 32767 字符上限，
 * 报 `spawn ENAMETOOLONG`，而且是在**阶段开始时**就挂，没有任何可诊断的中间态。
 * 电路规模只会变大，所以参数必须走文件。
 *
 * 调用约定：args 里放 `__argsFile`（绝对路径），代码内自行读盘解析。
 * 代码文件仍走 --code-file，二者合起来让整条链路不再受命令行长度限制。
 */
export function invokeFileArgs(sessionId, codeFilePath, { argsFile, timeoutMs = 60_000, ...o } = {}) {
  const a = ['invoke', '--session', sessionId, '--ext-uuid', 'eda',
    '--timeout', String(timeoutMs), '--code-file', codeFilePath,
    '--args', JSON.stringify({ __argsFile: argsFile.replace(/\\/g, '/') })];
  return cli(a, { timeout: timeoutMs + 15_000, label: o.label || `invoke:${path.basename(codeFilePath)}`, ...o });
}

/** 编辑器侧读取参数文件的标准片段（拼进 .js 代码顶部即可）。 */
export const ARGS_FROM_FILE_SNIPPET = `
const __rawArgs = __CLI__.args || {};
let A = __rawArgs;
if (__rawArgs.__argsFile) {
  const __f = await eda.sys_FileSystem.readFileFromFileSystem(__rawArgs.__argsFile);
  if (!__f) throw new Error('参数文件读不到: ' + __rawArgs.__argsFile);
  A = JSON.parse(await __f.text());
}
`;

/** 会话清单（对账用：超时/断线后先查它，不许盲重试） */
export const sessionList = (o) => cli(['session', 'list'], o);

/** 收尾（close 会落盘！close 之后不要再动盘上工程文件） */
export function closeSession(sessionId, { destroy = true, ...o } = {}) {
  const a = ['session', 'close', '--session', sessionId];
  if (destroy) a.push('--destroy');
  return cli(a, o);
}

/* ── 运行摘要（每个阶段一份 JSON，演示证据） ───────────────────── */

export function makeReporter(runDir) {
  fs.mkdirSync(runDir, { recursive: true });
  return {
    runDir,
    /** 阶段完成：写 <nn>-<name>.json 摘要 */
    stage(name, payload) {
      const file = path.join(runDir, `${name}.json`);
      fs.writeFileSync(file, JSON.stringify(payload, null, 2), 'utf8');
      console.log(`[report] ${file}`);
      return file;
    },
  };
}

export function newRunDir(base = process.env.PCB_WORKFLOW_REPORTS || path.resolve(import.meta.dirname, '..', '..', 'reports')) {
  const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
  return path.join(base, stamp + '-' + crypto.randomUUID().slice(0, 8));
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 轮询等待条件成立（sessionId ≠ 工程已加载，必须轮询确认）
 * check() 返回 truthy 即成功；超时返回 null
 */
export async function waitFor(fn, { tries = 30, interval = 1000, what = 'condition' } = {}) {
  for (let i = 0; i < tries; i++) {
    const v = await fn();
    if (v) return v;
    await sleep(interval);
  }
  console.log(`[wait] timeout: ${what}`);
  return null;
}
