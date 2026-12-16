#!/usr/bin/env node
/**
 * 嘉立创 EDA 原生自动布线优化 API 的受控工作流入口。
 *
 * 设计边界：
 * - 只调用公开 pcb_Document.startAutoRouting / getAutoJobStatus / getAutoJobLog / cancelAutoJob / save。
 * - 仅参数预检可脱离任务。实写由交互任务的隔离试布入口管理。
 * - 不接收 clearRouting；remove 和 ULTRA_FAST 仅检查参数。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { cli, doctor } from '../assets/runtime/workflow/lib/lceda.mjs';
import { reconcileNativeRoutingTrial, runNativeRoutingTrial } from '../assets/runtime/interactive/native-routing-trial.mjs';

const WORKSPACE = path.resolve(import.meta.dirname, '..', '..');
const SANDBOX_SCRIPT = path.join(
  WORKSPACE,
  '02-pcb-generator/assets/runtime/workflow/code/pcb-auto-routing-optimization.js',
);
const REQUEST_SCHEMA = 'lceda-auto-routing-optimization-request/v1';
const ALLOWED_PROPS = new Set([
  'RoutingNets',
  'ignoreNets',
  'layers',
  'cornerStyle',
  'optimization',
  'existingPrimitiveMode',
  'engineConfig',
]);
const CLASSIC_ONLY = ['RoutingNets', 'ignoreNets', 'layers', 'cornerStyle'];
const COPPER_LAYERS = new Set([1, 2, ...Array.from({ length: 30 }, (_, index) => 15 + index)]);
const MAX_JOB_TIMEOUT_MS = 1_650_000;

function usage() {
  return [
    '用法:',
    '  node 02-pcb-generator/scripts/auto-routing-optimization.mjs --check',
    '  node 02-pcb-generator/scripts/auto-routing-optimization.mjs --project <工程目录或.eprj3> --request <请求.json> --dry-run',
    '  node 02-pcb-generator/scripts/auto-routing-optimization.mjs --project <工作副本> --task <任务.json> --operation <操作号> --request <请求.json> --confirm-write',
    '  node 02-pcb-generator/scripts/auto-routing-optimization.mjs --reconcile --task <任务.json> --operation <操作号>',
    '',
    '请求 schema: ' + REQUEST_SCHEMA,
    '请先阅读 D:\\Naw-PCB-work\\AutoRoutingOptimization-API\\AGENTS.md 和 docs/09-ai-integration.md。',
  ].join('\n');
}

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (['--check', '--dry-run', '--confirm-write', '--reconcile', '--help'].includes(arg)) {
      out[arg.slice(2)] = true;
      continue;
    }
    if (['--project', '--request', '--task', '--operation'].includes(arg)) {
      const value = argv[++i];
      if (!value || value.startsWith('--')) fail('ARGS_INVALID', arg + ' 缺参数');
      out[arg.slice(2)] = value;
      continue;
    }
    fail('ARGS_INVALID', '未知参数: ' + arg);
  }
  return out;
}

function ensureProjectPath(input) {
  const resolved = path.resolve(input);
  if (!fs.existsSync(resolved)) fail('PROJECT_NOT_FOUND', '工程路径不存在: ' + resolved);
  const stat = fs.statSync(resolved);
  if (!stat.isDirectory() && !stat.isFile()) fail('PROJECT_NOT_FOUND', '工程路径不是普通文件/目录: ' + resolved);
  if (stat.isDirectory()) {
    const indexes = fs.readdirSync(resolved, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.eprj3'));
    if (indexes.length !== 1) {
      fail('PROJECT_INDEX_INVALID', '工程目录必须恰有一个 .eprj3 索引，实际=' + indexes.length + ': ' + resolved);
    }
  } else if (!resolved.toLowerCase().endsWith('.eprj3')) {
    fail('PROJECT_NOT_FOUND', '文件参数必须是 .eprj3: ' + resolved);
  }
  const blocked = [resolved, fs.realpathSync(resolved)].some(file =>
    file.toLowerCase().split(/[\\/]/).some(part => ['source', '参考复刻工程'].includes(part)));
  if (blocked) {
    fail('SOURCE_PROJECT_READ_ONLY', '拒绝在工作流 Source/参考复刻工程中执行写操作: ' + resolved);
  }
  return resolved;
}

function asNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function uniqueStrings(value, field) {
  if (!Array.isArray(value)) fail('REQUEST_INVALID', field + ' 必须是字符串数组');
  for (const item of value) {
    if (!asNonEmptyString(item)) fail('REQUEST_INVALID', field + ' 只能包含非空字符串');
  }
  return [...new Set(value)];
}

function validateLayerArray(value, field) {
  if (!Array.isArray(value)) fail('REQUEST_INVALID', field + ' 必须是数字铜层数组');
  for (const layer of value) {
    if (!Number.isInteger(layer) || !COPPER_LAYERS.has(layer)) {
      fail('REQUEST_INVALID', field + ' 非法铜层 ' + layer + '；只允许 1、2、15-44');
    }
  }
}

function validateEngineConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    fail('REQUEST_INVALID', 'engineConfig 必须是对象');
  }
  if (config.layers !== undefined) {
    if (!Array.isArray(config.layers)) fail('REQUEST_INVALID', 'engineConfig.layers 必须是数组');
    for (const [index, layer] of config.layers.entries()) {
      if (!layer || typeof layer !== 'object' || Array.isArray(layer)) {
        fail('REQUEST_INVALID', `engineConfig.layers[${index}] 必须是对象`);
      }
      validateLayerArray([layer.id], `engineConfig.layers[${index}].id`);
    }
  }
  for (const key of ['classes', 'pairClasses']) {
    if (config[key] === undefined) continue;
    if (!Array.isArray(config[key])) fail('REQUEST_INVALID', `engineConfig.${key} 必须是数组`);
    for (const [index, item] of config[key].entries()) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        fail('REQUEST_INVALID', `engineConfig.${key}[${index}] 必须是对象`);
      }
      if (item.layers !== undefined) validateLayerArray(item.layers, `engineConfig.${key}[${index}].layers`);
    }
  }
}

function normalizeRequest(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) fail('REQUEST_INVALID', '请求必须是对象');
  if (request.schema !== REQUEST_SCHEMA) fail('REQUEST_INVALID', 'schema 必须为 ' + REQUEST_SCHEMA);
  if (!request.props || typeof request.props !== 'object' || Array.isArray(request.props)) {
    fail('REQUEST_INVALID', 'props 必须是对象');
  }
  const unknown = Object.keys(request.props).filter((key) => !ALLOWED_PROPS.has(key));
  if (unknown.length) fail('REQUEST_INVALID', '不支持的字段: ' + unknown.join(', '));

  const props = {};
  const optimization = request.props.optimization;
  if (optimization !== undefined && ![0, 1, 2].includes(optimization)) {
    fail('REQUEST_INVALID', 'optimization 必须是 0、1 或 2');
  }
  const ultra = optimization === 2;
  if (ultra) {
    for (const key of CLASSIC_ONLY) {
      if (request.props[key] !== undefined) fail('REQUEST_INVALID', `ULTRA_FAST 不使用 ${key}`);
    }
  } else if (request.props.engineConfig !== undefined) {
    fail('REQUEST_INVALID', 'engineConfig 只在 ULTRA_FAST(2) 时生效');
  }

  if (request.props.RoutingNets !== undefined) {
    if (typeof request.props.RoutingNets === 'string') {
      if (!['selected', 'selectedComponents'].includes(request.props.RoutingNets)) {
        fail('REQUEST_INVALID', "RoutingNets 字符串只能是 'selected' 或 'selectedComponents'");
      }
      props.RoutingNets = request.props.RoutingNets;
    } else {
      props.RoutingNets = uniqueStrings(request.props.RoutingNets, 'RoutingNets');
      if (props.RoutingNets.length === 0) fail('REQUEST_INVALID', 'RoutingNets 空数组含义为全部未布线网络；安全入口要求省略该字段或提供明确网络');
    }
  }
  if (request.props.ignoreNets !== undefined) {
    props.ignoreNets = uniqueStrings(request.props.ignoreNets, 'ignoreNets');
  }
  if (Array.isArray(props.RoutingNets) && Array.isArray(props.ignoreNets)) {
    const routing = new Set(props.RoutingNets);
    const overlap = props.ignoreNets.filter((net) => routing.has(net));
    if (overlap.length) fail('REQUEST_INVALID', '网络同时出现在 RoutingNets 与 ignoreNets: ' + overlap.join(', '));
  }
  if (request.props.layers !== undefined) {
    validateLayerArray(request.props.layers, 'layers');
    props.layers = [...new Set(request.props.layers)];
    if (props.layers.length === 0) fail('REQUEST_INVALID', 'layers 不能为空数组；省略表示使用当前所有可用信号层');
  }
  if (request.props.cornerStyle !== undefined) {
    if (![0, 1].includes(request.props.cornerStyle)) fail('REQUEST_INVALID', 'cornerStyle 必须是 0 或 1');
    props.cornerStyle = request.props.cornerStyle;
  }
  if (request.props.optimization !== undefined) props.optimization = optimization;
  if (request.props.existingPrimitiveMode !== undefined) {
    if (!['keep', 'remove'].includes(request.props.existingPrimitiveMode)) {
      fail('REQUEST_INVALID', "existingPrimitiveMode 必须是 'keep' 或 'remove'");
    }
    props.existingPrimitiveMode = request.props.existingPrimitiveMode;
  } else {
    props.existingPrimitiveMode = 'keep';
  }
  if (request.props.engineConfig !== undefined) {
    validateEngineConfig(request.props.engineConfig);
    props.engineConfig = request.props.engineConfig;
  }

  if (props.engineConfig?.keepExisting !== undefined) {
    const keepByMode = props.existingPrimitiveMode !== 'remove';
    if (props.engineConfig.keepExisting !== keepByMode) {
      fail('REQUEST_INVALID', 'engineConfig.keepExisting 与 existingPrimitiveMode 冲突');
    }
  }

  const jobInput = request.job && typeof request.job === 'object' ? request.job : {};
  const pollIntervalMs = jobInput.pollIntervalMs ?? 1000;
  const timeoutMs = jobInput.timeoutMs ?? 900_000;
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 250 || pollIntervalMs > 30_000) {
    fail('REQUEST_INVALID', 'job.pollIntervalMs 必须是 250-30000');
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 60_000 || timeoutMs > MAX_JOB_TIMEOUT_MS) {
    fail('REQUEST_INVALID', `job.timeoutMs 必须是 60000-${MAX_JOB_TIMEOUT_MS}`);
  }
  if (jobInput.cancelOnTimeout !== undefined && typeof jobInput.cancelOnTimeout !== 'boolean') {
    fail('REQUEST_INVALID', 'job.cancelOnTimeout 必须是布尔值');
  }

  return {
    schema: REQUEST_SCHEMA,
    pcbUuid: request.pcbUuid,
    props,
    job: {
      pollIntervalMs,
      timeoutMs,
      cancelOnTimeout: jobInput.cancelOnTimeout !== false,
    },
    authorization: request.authorization ?? null,
  };
}

function validateAuthorization(request, args) {
  if (!args['confirm-write']) fail('WRITE_AUTH_REQUIRED', '实际调用必须显式传 --confirm-write');
  const auth = request.authorization;
  if (!auth || auth.confirmed !== true || auth.authorizedBy !== 'user' || !asNonEmptyString(auth.instruction)) {
    fail(
      'WRITE_AUTH_REQUIRED',
      '请求 authorization 必须包含 {confirmed:true, authorizedBy:"user", instruction:"用户授权原文"}',
    );
  }
}

const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    return;
  }
  if (Number(process.versions.node.split('.')[0]) < 22) fail('NODE_VERSION', '需要 Node.js 22+');
  if (!fs.existsSync(SANDBOX_SCRIPT)) fail('SANDBOX_SCRIPT_MISSING', '缺少沙箱脚本: ' + SANDBOX_SCRIPT);

  if (args.reconcile) {
    if (!args.operation || Object.keys(args).some(key => !['task', 'operation', 'reconcile'].includes(key)))
      fail('ARGS_INVALID', '--reconcile requires only --task and --operation');
    const result = await reconcileNativeRoutingTrial(args.task, args.operation);
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 2;
    return;
  }

  if (args.check) {
    const result = await doctor();
    const methodDoc = await cli(
      ['doc', 'api', '--class-name', 'PCB_Document', '--method-name', 'startAutoRouting'],
      { timeout: 60_000, label: 'doc-api:startAutoRouting' },
    );
    const propsDoc = await cli(
      ['doc', 'api', '--class-name', 'IPCB_AutoRoutingProps'],
      { timeout: 60_000, label: 'doc-api:IPCB_AutoRoutingProps' },
    );
    const startMethod = methodDoc.ok && methodDoc.value?.params?.[0]?.type === 'IPCB_AutoRoutingProps';
    const engineConfig = propsDoc.ok && Array.isArray(propsDoc.value?.fields)
      && propsDoc.value.fields.some((field) => field.name === 'engineConfig');
    const enumValues = propsDoc.value?.fields?.find((field) => field.name === 'optimization')?.enumValues;
    const ultraFast = Object.hasOwn(enumValues ?? {}, 'ULTRA_FAST');
    const doctorOk = result.ok && result.value?.connected === true && result.value?.versionMatch === true;
    const ok = doctorOk && startMethod && engineConfig && ultraFast;
    console.log(JSON.stringify({
      ok,
      doctor: result,
      api: {
        startAutoRouting: startMethod,
        engineConfig,
        ultraFast,
        methodDocError: methodDoc.ok ? null : methodDoc.error,
        propsDocError: propsDoc.ok ? null : propsDoc.error,
      },
      sandboxScript: SANDBOX_SCRIPT,
    }, null, 2));
    if (!ok) process.exitCode = 1;
    return;
  }

  if (!args.project) fail('ARGS_INVALID', '必须提供 --project');
  if (!args.request) fail('ARGS_INVALID', '必须提供 --request');
  const projectPath = ensureProjectPath(args.project);
  const requestFile = path.resolve(args.request);
  if (!fs.existsSync(requestFile)) fail('REQUEST_NOT_FOUND', '请求文件不存在: ' + requestFile);
  const requestBytes = fs.readFileSync(requestFile);
  let raw;
  try { raw = JSON.parse(requestBytes.toString('utf8').replace(/^\uFEFF/, '')); }
  catch (error) { fail('REQUEST_INVALID', error.message); }
  const request = normalizeRequest(raw);
  if (request.pcbUuid !== undefined && !asNonEmptyString(request.pcbUuid)) fail('REQUEST_INVALID', 'pcbUuid 必须是非空字符串');
  if (!args['dry-run']) validateAuthorization(request, args);

  const plan = {
    schema: 'lceda-auto-routing-optimization-plan/v1',
    projectPath,
    requestFile,
    requestSha256: sha256(requestBytes),
    sandboxScript: SANDBOX_SCRIPT,
    sandboxSha256: sha256(fs.readFileSync(SANDBOX_SCRIPT)),
    mode: 'job',
    props: request.props,
    job: request.job,
    pcbUuid: request.pcbUuid ?? null,
    writeAuthorized: false,
    destructiveAuthorized: false,
    notRun: ['NATIVE_DRC', 'CONNECTIVITY', 'COLD_READBACK', 'MANUFACTURING'],
  };

  if (args['dry-run']) {
    console.log(JSON.stringify({ ok: true, dryRun: true, scope: 'PARAMETER_VALIDATION_ONLY', plan }, null, 2));
    return;
  }

  const result = await runNativeRoutingTrial({ taskFile: args.task, operationId: args.operation, request, plan });
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 2;
}

main().catch((error) => {
  console.log(JSON.stringify({ ok: false, code: error.code ?? 'UNEXPECTED_ERROR', message: error.message, detail: error.detail }, null, 2));
  process.exitCode = 1;
});
