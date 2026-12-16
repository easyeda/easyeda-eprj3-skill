#!/usr/bin/env node
/**
 * run-portable.mjs —— 只跑「可移植功能测试」。
 *
 * 可移植 = 在 C 中具备完整输入、必须通过：协议、几何、候选、规则、执行保护与本次新增能力。
 * 历史工程/报告类测试不在此列（见 test-classification.json 与 run-historical.mjs）。
 * 本脚本不修改任何测试，不跳过、不吞掉失败；任何一个可移植测试失败即退出 1。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const classification = JSON.parse(fs.readFileSync(path.join(root, '05-tests', 'test-classification.json'), 'utf8'));
const historical = new Set(classification.historical.filter(h => !h.excludeNames).map((h) => h.file));
const mixed = new Map(classification.historical.filter(h => h.excludeNames).map(h => [h.file,h.excludeNames]));
const escapePattern=RegExp.escape;
fs.mkdirSync(path.join(root,'work'),{recursive:true});

const files = [];
for (const dir of classification.portable.dirs) {
  const abs = path.join(root, dir);
  if (!fs.existsSync(abs)) throw Error('Missing portable test directory: ' + dir);
  for (const name of fs.readdirSync(abs).sort()) {
    if (!name.endsWith(classification.portable.pattern)) continue;
    const rel = `${dir}/${name}`;
    if (historical.has(rel)) continue;
    files.push(rel);
  }
}

const filters = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const selected = filters.length ? files.filter((f) => filters.some((o) => f.includes(o))) : files;
if (!selected.length) {
  console.error('run-portable: 没有选中任何测试文件——拒绝把空集合当成通过');
  process.exit(1);
}

const failures = [];
let testCount=0, passedTests=0, skippedTests=0;
for (const file of selected) {
  const excluded = mixed.get(file), args = ['--test'];
  if (excluded) args.push('--test-skip-pattern', excluded.map(escapePattern).join('|'));
  args.push(file);
  const r = spawnSync(process.execPath, args, {
    cwd: root,
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, PCB_WORKFLOW_OFFLINE: '1' },
  });
  const output=(r.stdout || '')+(r.stderr || '');
  for (const [label,update] of [['tests',v=>testCount+=v],['pass',v=>passedTests+=v],['skipped',v=>skippedTests+=v]]) {
    const match=output.match(new RegExp('(?:#|ℹ) '+label+' ([0-9]+)')); if(match)update(Number(match[1]));
  }
  if (r.status !== 0) {
    failures.push({ file, status: r.status ?? r.error?.code, tail: `${r.stdout || ''}${r.stderr || ''}${r.error?.message || ''}`.split('\n').slice(-14).join('\n') });
  }
}

const summary = {
  kind: 'portable',
  total: selected.length,
  passed: selected.length - failures.length,
  failed: failures.length,
  failures: failures.map((f) => f.file),
  testCount,passedTests,skippedTests,
  historicalCasesNotRun: Object.fromEntries(mixed),
};
console.log(JSON.stringify(summary, null, 2));
for (const f of failures) {
  console.error(`\n--- ${f.file} (exit ${f.status}) ---\n${f.tail}`);
}
process.exit(failures.length ? 1 : 0);
