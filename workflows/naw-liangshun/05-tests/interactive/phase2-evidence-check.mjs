/** Current report and real-regression evidence checks. Read-only; no EDA launch. */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
const base = 'runtime/interactive/interactive-phase2-filter-20261028a';
const fin = JSON.parse(fs.readFileSync(base + '/evidence/finalize.json', 'utf8'));
const report = fs.readFileSync('06-docs/reports/AI交互式PCB工作流-第二阶段开发与验证报告-2026-10-28.md', 'utf8');
const revision = report.match(/最终 revision (\d+)/);
const counts = report.match(/(\d+) 段信号线、(\d+) 个过孔（(\d+) 个信号孔、(\d+) 个地孔）、(\d+) 个 GND POUR/);
assert.equal(Number(revision?.[1]), fin.revision);
assert.deepEqual([Number(counts?.[1]), Number(counts?.[2]), Number(counts?.[5])],
  [fin.counts.lines, fin.counts.vias, fin.counts.pours]);
assert.equal(Number(counts?.[3]) + Number(counts?.[4]), fin.counts.vias);
assert.equal(fin.notRun.length, 8); assert.equal(fin.checks.GROUND_POUR_CONNECTIVITY.status, 'PASS');
assert.equal(fin.finalStatus, 'PARTIAL_VERIFIED'); assert.equal(fin.drc.total, 0);
const results = [];
for (const task of [base, base + '-branch', base + '-partial', base + '-partial2']) {
  const dir = task + '/phase2-tests';
  for (const f of fs.readdirSync(dir).filter((f) => /^results-.*\.json$/.test(f))) {
    const r = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    assert.equal(r.ok, true); results.push(...r.results);
  }
}
const names = new Set(results.filter((r) => r.ok).map((r) => r.case));
for (const name of ['after-prepare', 'after-invoke', 'before-write-delay', 'after-write-delay',
  'before-write-delay-in-flight-blocked', 'after-write-delay-in-flight-blocked',
  'branch-continue-and-cold-finalize', 'owned-session-loss-resume-continue-cold',
  'journal-committed-state-not-yet-written', 'partial-write-remains-blocked-through-resume-finalize-branch',
  'source-to-signal-routing', 'ground-pour-cold-connectivity']) assert.ok(names.has(name), name);
assert.ok(results.some((r) => r.case === 'partial-write-remains-blocked-through-resume-finalize-branch'
  && r.nativePartialLinesSaved === 1), '部分写入必须在磁盘上保留，不能只关闭会话');
console.log('第二阶段报告数字与真实故障证据核对通过；已记录场景 ' + names.size + ' 项');
