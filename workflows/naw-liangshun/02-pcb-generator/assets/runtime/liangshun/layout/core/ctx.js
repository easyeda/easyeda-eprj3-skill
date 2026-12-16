/**
 * ctx.js — 运行上下文：一块板一个 run 目录，所有脚本通过它找文件，不写死路径。
 *
 * run 目录结构（由 `cli.js init` 创建）：
 *   <run>/project/            隔离副本（只含目标板 + 其原理图）
 *   <run>/board_spec.json     板规格（AI 填写）
 *   <run>/layout_decisions.js 决策文件（AI 编写）
 *   <run>/macro.config.js     宏布局穷举配置（可选，AI 编写）
 *   <run>/work/               全部中间产物、state.json、assumptions.json
 */
'use strict';
const fs = require('fs'); const path = require('path');
let RUN = process.env.PCB_RUN ? path.resolve(process.env.PCB_RUN) : null;
const cache = {};
let memory = null;
function setData(data) { memory = data; for (const k of Object.keys(cache)) delete cache[k]; }
function setRun(d) { RUN = path.resolve(d); process.env.PCB_RUN = RUN; for (const k of Object.keys(cache)) delete cache[k]; }
function run() { if (!RUN) throw new Error('run 目录未设置：用 `node cli.js <cmd> --run <dir>` 或设置环境变量 PCB_RUN'); return RUN; }
const p = (...a) => path.join(run(), ...a);
const work = (...a) => p('work', ...a);
const SKILL = path.resolve(__dirname, '..', '..');
/** 读 JSON；允许整行 // 注释（板规格里方便写说明） */
function readJSON(f, def) {
  try { const t = fs.readFileSync(f, 'utf8').split(/\r?\n/).filter(l => !/^\s*\/\//.test(l)).join('\n'); return JSON.parse(t); }
  catch (e) { if (def !== undefined) return def; throw new Error('无法读取 ' + f + ': ' + e.message); }
}
function writeJSON(f, o) { if (memory) throw new Error('In-memory planner cannot write files'); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o, null, 1)); }
function model() { return memory ? memory.model : cache.model || (cache.model = readJSON(work('model.json'))); }
function spec() { if (memory) return memory.spec; if (!cache.spec) cache.spec = fs.existsSync(p('board_spec.json')) ? readJSON(p('board_spec.json')) : {}; return cache.spec; }
function sch() { if (memory) return memory.sch || {comp:{},pages:{}}; if (!cache.sch) cache.sch = readJSON(work('sch.json'), { comp: {}, pages: {} }); return cache.sch; }
function rbPre() { if (memory) return memory.readback || null; if (cache.rbPre === undefined) cache.rbPre = readJSON(work('eda', 'readback_pre.json'), null); return cache.rbPre; }
function clear() { for (const k of Object.keys(cache)) delete cache[k]; }
module.exports = { setData, setRun, run, p, work, SKILL, readJSON, writeJSON, model, spec, sch, rbPre, clear };
