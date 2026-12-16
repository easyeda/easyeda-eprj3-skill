// stress.mjs —— 全流程十连跑压测：node scripts/stress.mjs [次数]
// 逐次串行跑 workflow/run.mjs（EDA 单会话纪律），收集成功率与阶段耗时，落 reports/stress-<ts>.json
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const N = Number(process.argv[2] || 10);
const RUN = path.join(ROOT, 'workflow', 'run.mjs');

const runs = [];
for (let i = 1; i <= N; i++) {
  process.stdout.write(`\n=== 压测 ${i}/${N} ===\n`);
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [RUN], { cwd: ROOT, encoding: 'utf8', timeout: 10 * 60 * 1000 });
  const out = (r.stdout || '') + (r.stderr || '');
  const m = /产物目录:\s*(.+)/.exec(out);
  const runDir = m ? m[1].trim() : null;
  let summary = null;
  if (runDir && fs.existsSync(path.join(runDir, 'summary.json'))) {
    try { summary = JSON.parse(fs.readFileSync(path.join(runDir, 'summary.json'), 'utf8')); } catch (e) { /* ignore */ }
  }
  const stages = (summary?.results || []).map(x => ({ stage: x.stage, ok: x.ok, ms: x.durationMs, error: x.error }));
  const rec = {
    i, ok: r.status === 0, exit: r.status, wallMs: Date.now() - t0,
    runDir, allOk: summary?.allOk ?? null, totalMs: summary?.totalMs ?? null,
    stages, tail: out.split(/\r?\n/).filter(Boolean).slice(-6),
  };
  runs.push(rec);
  process.stdout.write(`  ${rec.ok ? 'PASS' : 'FAIL'} wall=${(rec.wallMs / 1000).toFixed(1)}s exit=${rec.exit}\n`);
}

const pass = runs.filter(r => r.ok).length;
const totals = runs.filter(r => r.totalMs != null).map(r => r.totalMs).sort((a, b) => a - b);
const stageStats = {};
for (const r of runs) for (const s of r.stages) {
  stageStats[s.stage] ||= { pass: 0, fail: 0, ms: [] };
  stageStats[s.stage][s.ok ? 'pass' : 'fail']++;
  if (s.ms != null) stageStats[s.stage].ms.push(s.ms);
}
const report = {
  generatedAt: new Date().toISOString(),
  n: N, pass, fail: N - pass, passRate: `${pass}/${N}`,
  totalMs: { min: totals[0], median: totals[Math.floor(totals.length / 2)], max: totals[totals.length - 1] },
  stageStats: Object.fromEntries(Object.entries(stageStats).map(([k, v]) => [k, {
    pass: v.pass, fail: v.fail,
    msMin: Math.min(...v.ms), msMax: Math.max(...v.ms),
  }])),
  runs,
};
const outDir = path.join(ROOT, 'reports');
fs.mkdirSync(outDir, { recursive: true });
const file = path.join(outDir, `stress-${new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19)}.json`);
fs.writeFileSync(file, JSON.stringify(report, null, 2), 'utf8');
console.log(`\n===== 压测结果: ${pass}/${N} 通过 =====`);
console.log(`总耗时 min/median/max = ${(report.totalMs.min / 1000).toFixed(1)}s / ${(report.totalMs.median / 1000).toFixed(1)}s / ${(report.totalMs.max / 1000).toFixed(1)}s`);
for (const [k, v] of Object.entries(report.stageStats)) console.log(`  ${k}: ${v.pass}✅${v.fail ? ` ${v.fail}❌` : ''} (${(v.msMin / 1000).toFixed(1)}~${(v.msMax / 1000).toFixed(1)}s)`);
console.log(`报告: ${file}`);
process.exit(pass === N ? 0 : 1);
