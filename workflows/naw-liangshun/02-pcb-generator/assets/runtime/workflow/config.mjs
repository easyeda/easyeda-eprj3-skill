/**
 * config.mjs —— 全工作流唯一的机器配置入口（配置收拢）
 *
 * 优先级：环境变量 > workflow/config.json > 派生默认值
 * 换机器/换用户时只改 config.json（或设环境变量），代码零改动：
 *   LCEDA_EXE          EDA 可执行文件
 *   LCEDA_DATA_DIR     EDA 数据目录（项目/库文件目录）
 *   LCEDA_CONFIG_JSON  EDA 设置文件；迁移数据目录时设置文件可能仍位于用户 Documents
 *   LCEDA_PROJECT_DIR  工程落盘根目录（显式覆盖）
 *
 * 2026-09-30 收拢前的散落硬编码（已全部改走本模块）：
 *   lib/lceda.mjs DEFAULT_EXE、stages/03-generate.mjs 的 config.json 路径与
 *   旧机器工程目录 兜底、scripts/fault-test.mjs 的 EXE。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const FILE = path.join(import.meta.dirname, 'config.json');

function readConfigFile() {
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch {
    return {};
  }
}
const file = readConfigFile();

/** EDA 可执行文件（4.1.69 实测路径；换机器改 config.json 的 exe 或设 LCEDA_EXE） */
export const exe = process.env.LCEDA_EXE || file.exe || '';

/** 工程/库等实际数据目录；设置文件可通过 edaConfigJson 独立指定。 */
export const dataDir =
  process.env.LCEDA_DATA_DIR || file.dataDir || path.join(os.homedir(), 'Documents', 'LCEDA-Pro');

/** 设置文件与实际项目数据可分开存放；环境变量优先于机器配置。 */
export const edaConfigJson = process.env.LCEDA_CONFIG_JSON ||
  (process.env.LCEDA_DATA_DIR ? path.join(dataDir, 'config.json') : file.edaConfigJson || path.join(dataDir, 'config.json'));

/** New deliveries use an explicit machine destination; task/CLI output still takes precedence. */
export function defaultOutputDir(workspace, { env = process.env, config = file } = {}) {
  return path.resolve(env.LCEDA_PROJECT_DIR || config.outputDir || path.join(workspace, 'output'));
}

/**
 * 工程落盘根目录候选列表，按可信度排序：
 *   1. 环境变量 LCEDA_PROJECT_DIR（显式覆盖）
 *   2. EDA 自己的 config.json → APP_PROJECT_DIR（运行时真值）
 *   3. workflow/config.json 的 projectRoots（兜底）
 */
export function projectRoots() {
  if (process.env.LCEDA_PROJECT_DIR) return [process.env.LCEDA_PROJECT_DIR];
  try {
    const cfg = JSON.parse(fs.readFileSync(edaConfigJson, 'utf8'));
    const roots = (cfg.APP_PROJECT_DIR || []).filter(Boolean);
    if (roots.length) return roots;
  } catch {
    /* EDA config 读不到时继续走兜底 */
  }
  return file.projectRoots || [];
}
