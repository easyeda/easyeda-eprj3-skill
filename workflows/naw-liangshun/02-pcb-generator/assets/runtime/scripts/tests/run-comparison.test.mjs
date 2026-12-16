import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const ws = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('两跑对账要求双方通过，不能把两次相同的失败当合格', () => {
  // 明确的合成测试数据，仅验证判定逻辑，不作为真实 EDA 验收证据。
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pcb-comparison-'));
  const dirs = ['rep-a', 'ver-a', 'rep-b', 'ver-b'].map(n => path.join(root, n));
  for (const dir of dirs) fs.mkdirSync(dir);
  const write = (dir, name, value) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
  for (const dir of [dirs[0], dirs[2]]) {
    write(dir, 'summary.json', { route: {} });
    write(dir, 'preopen-hashes.json', {});
  }
  const run = (ok, passed, count) => {
    for (const dir of [dirs[1], dirs[3]]) {
      write(dir, 'verdict.json', { ok, checks: [], metrics: { perPage: {},
        sch: { count: 0, ruleHist: {} }, pcb: { drcPassed: passed, drcCount: count } } });
      fs.writeFileSync(path.join(dir, 'netlist-protel2.net'), 'synthetic-test-netlist');
    }
    const res = spawnSync(process.execPath, ['scripts/_p8-compare-runs.mjs',
      ...dirs], { cwd: ws, encoding: 'utf8', windowsHide: true,
      /* 报告目录用本次测试自己的临时目录：固定目录名会让两个测试进程
         （例如并发跑测试、或多代理同时验证）互相覆盖对方的输出文件。 */
      env: { ...process.env, PCB_WORKFLOW_REPORTS: path.join(root, 'reports') } });
    const output = res.stdout.match(/证据: (.+)/)?.[1]?.trim();
    assert.ok(output, res.stderr);
    const verdict = JSON.parse(fs.readFileSync(output, 'utf8'));
    assert.ok(path.resolve(output).startsWith(path.resolve(root) + path.sep));
    fs.unlinkSync(output);
    return { status: res.status, verdict };
  };
  try {
    const bothFailed = run(false, true, 0);
    assert.notEqual(bothFailed.status, 0);
    assert.equal(bothFailed.verdict.rows.find(r => r.id === 'R2').equal, false);
    const twoErrors = run(true, false, 2);
    assert.notEqual(twoErrors.status, 0);
    assert.equal(twoErrors.verdict.rows.find(r => r.id === 'R8').equal, false);
    assert.equal(run(true, true, 0).status, 0);
  } finally {
    assert.ok(root.startsWith(os.tmpdir() + path.sep));
    fs.rmSync(root, { recursive: true });
  }
});
