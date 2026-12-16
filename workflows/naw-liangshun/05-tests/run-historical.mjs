#!/usr/bin/env node
/**
 * run-historical.mjs —— 历史工程与报告验收的独立入口。
 *
 * 只在相应历史材料可用时显式运行；缺材料时报告「历史验收未运行」，
 * 绝不把它算成功能通过，也绝不伪造旧工程结论。
 * 检查实现本身保持原样，本脚本只负责判断材料是否齐备并调用。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const classification = JSON.parse(fs.readFileSync(path.join(root, '05-tests', 'test-classification.json'), 'utf8'));
const escapePattern=RegExp.escape;

const entries = [
  ...classification.historical.filter(h => !h.excludeNames).map((h) => ({ kind: 'test', id: h.file, command: ['--test', h.file], requires: h.requires, reason: h.reason })),
  ...classification.historical.filter(h => h.excludeNames).map((h) => ({ kind: 'test', id: h.file, command: ['--test', '--test-name-pattern',h.excludeNames.map(escapePattern).join('|'), h.file],
    requires: h.requires, reason: h.reason })),
  ...classification.historicalSteps.map((s) => ({ kind: 'step', id: s.command, command: s.command.split(' ').slice(1), requires: s.requires, reason: s.reason })),
  {id:'phase2-evidence',command:['05-tests/interactive/phase2-evidence-check.mjs'],requires:['06-docs/reports','runtime/interactive/interactive-phase2-filter-20261028a'],reason:'Archived native fault-injection evidence'},
  {id:'phase3-evidence',command:['05-tests/interactive/phase3-evidence-check.mjs'],requires:['runtime/evidence/interactive-phase3-20261028a','runtime/interactive/interactive-phase3-filter-20261028a','output/interactive-phase2-filter-20261028a'],reason:'Archived native copper replacement evidence'},
];

const results = [];
for (const entry of entries) {
  const missing = entry.requires.filter((rel) => !fs.existsSync(path.join(root, rel)));
  if (missing.length) {
    results.push({ id: entry.id, status: 'NOT_RUN', reason: entry.reason, missing });
    continue;
  }
  const r = spawnSync(process.execPath, entry.command, {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, PCB_WORKFLOW_OFFLINE: '1' },
  });
  results.push({ id: entry.id, status: r.status === 0 ? 'PASS' : 'FAIL', exit: r.status });
}

const summary = {
  kind: 'historical',
  total: results.length,
  notRun: results.filter((r) => r.status === 'NOT_RUN').length,
  passed: results.filter((r) => r.status === 'PASS').length,
  failed: results.filter((r) => r.status === 'FAIL').length,
  results,
};
console.log(JSON.stringify(summary, null, 2));
process.exit(summary.failed ? 1 : 0);
