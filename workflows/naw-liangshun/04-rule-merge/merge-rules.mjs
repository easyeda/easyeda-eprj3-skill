#!/usr/bin/env node
/**
 * merge-rules.mjs —— 把固定来源登记与工作流现有规则合并成一份统一规则集。
 *
 * 输入：
 *   04-rule-merge/sources.json（固定来源登记：仓库地址 / commit / 许可证 / 许可证依据）
 *   02-pcb-generator/references/design-rules/06-machine-readable-rules.json
 *   02-pcb-generator/assets/runtime/design-rules-json/clearance-rules.json
 *   02-pcb-generator/assets/runtime/design-rules-json/pcb-routing-quality-rules.json
 *
 * 输出：
 *   02-pcb-generator/assets/runtime/design-rules-json/merged-rules.json
 *
 * 与 A 的差别（融合仓库 C 的适配）：A 通过扫描 03-github-sources/** 的嵌套 .git 收集来源，
 * 目录缺失时会静默产出 sources: []。C 不导入第三方仓库，因此改为读取固定来源登记；
 * 登记缺失、为空或字段不完整时直接失败，不允许静默跳过来源检查。
 */
import fs from 'node:fs';
import path from 'node:path';

const WORKSPACE = path.resolve(import.meta.dirname, '..');
const GENERATOR = path.join(WORKSPACE, '02-pcb-generator');
const RULE_DIR = path.join(GENERATOR, 'references', 'design-rules');
const JSON_DIR = path.join(GENERATOR, 'assets', 'runtime', 'design-rules-json');
const REGISTRY = path.join(WORKSPACE, '04-rule-merge', 'sources.json');

function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function fail(message) { console.error(`merge-rules: ${message}`); process.exit(1); }

function readRegistry() {
  if (!fs.existsSync(REGISTRY)) fail(`缺少来源登记 ${REGISTRY}；来源检查是必需输入，拒绝合并规则`);
  const registry = readJson(REGISTRY);
  if (registry.schema !== 'pcb-workflow-source-registry/v1') fail('sources.json 的 schema 不是 pcb-workflow-source-registry/v1');
  if (!Array.isArray(registry.sources) || !registry.sources.length) fail('sources.json 没有登记任何来源；拒绝静默产出空来源');
  const sources = registry.sources.map((s, i) => {
    const where = `sources[${i}]`;
    if (!s || typeof s.repo !== 'string' || !s.repo) fail(`${where}.repo 缺失`);
    if (typeof s.repository !== 'string' || !/^https:\/\//.test(s.repository)) fail(`${where}.repository 必须是 https 地址`);
    if (typeof s.commit !== 'string' || !/^[0-9a-f]{40}$/.test(s.commit)) fail(`${where}.commit 必须是 40 位十六进制 SHA`);
    if (typeof s.license !== 'string' || !s.license) fail(`${where}.license 缺失（未核实时写「未知」，不允许留空）`);
    if (typeof s.licenseEvidence !== 'string' || !s.licenseEvidence) fail(`${where}.licenseEvidence 缺失`);
    return {
      category: s.category ?? 'root',
      repo: s.repo,
      path: null,
      remote: s.repository,
      commit: s.commit,
      commitShort: s.commit.slice(0, 7),
      branch: s.branch ?? null,
      license: s.license,
      licenseEvidence: s.licenseEvidence,
      usedBy: s.usedBy ?? null,
    };
  });
  return { sources, registry };
}

const base = readJson(path.join(RULE_DIR, "06-machine-readable-rules.json"));
const clearance = readJson(path.join(JSON_DIR, "clearance-rules.json"));
const quality = readJson(path.join(JSON_DIR, "pcb-routing-quality-rules.json"));
const { sources, registry } = readRegistry();
const merged = {
  schema: "pcb-workflow-merged-rules-v1",
  generatedAt: new Date().toISOString(),
  description: "固定来源登记 + 嘉立创原生规则 + 工作流布线质量规则的统一合并结果",
  sources,
  sourceCount: sources.length,
  sourceRegistry: {
    file: "04-rule-merge/sources.json",
    capturedOn: registry.capturedOn ?? null,
    buildConsumesThirdPartyContent: registry.buildConsumesThirdPartyContent === true,
  },
  units: base.units,
  fab: base.fab,
  schematic: base.schematic,
  pcb: base.pcb,
  manufacturing: base.manufacturing,
  stackups: base.stackups,
  clearance,
  quality,
  projectPolicy: readJson(path.join(RULE_DIR, 'project-policy.json')),
  adoptedSources: readJson(path.join(RULE_DIR, 'adopted-sources.json')),
  ruleOrigin: {
    machineReadable: "02-pcb-generator/references/design-rules/06-machine-readable-rules.json",
    clearance: "02-pcb-generator/assets/runtime/design-rules-json/clearance-rules.json",
    quality: "02-pcb-generator/assets/runtime/design-rules-json/pcb-routing-quality-rules.json",
    sourceRegistry: "04-rule-merge/sources.json",
    projectPolicy: '02-pcb-generator/references/design-rules/project-policy.json',
    adoptedSources: '02-pcb-generator/references/design-rules/adopted-sources.json',
  },
};
const out = path.join(JSON_DIR, "merged-rules.json");
fs.writeFileSync(out, JSON.stringify(merged, null, 2) + "\n", "utf8");
console.log(JSON.stringify({ output: out, sources: sources.length, schema: merged.schema }, null, 2));
