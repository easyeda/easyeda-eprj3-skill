/* _p8-compare-runs.mjs — 两次独立跑一致性对账（验收项⑥证据）
   用法：node scripts/_p8-compare-runs.mjs <replicateDirA> <verifyDirA> <replicateDirB> <verifyDirB>
   输出：reports/p8-compare-<ts>.json + 控制台对照表 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { pcbDrcIsClean } from '../workflow/lib/quality.mjs';

const WS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [repA, verA, repB, verB] = process.argv.slice(2);
if (!repA || !verA || !repB || !verB) { console.error('用法: node scripts/_p8-compare-runs.mjs <repA> <verA> <repB> <verB>'); process.exit(2); }
const resolvePath = (p) => path.isAbsolute(p) ? p : path.join(WS, p);
const rd = (p, f) => JSON.parse(fs.readFileSync(path.join(resolvePath(p), f), 'utf8'));
const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(resolvePath(p))).digest('hex');

const a = { rep: rd(repA, 'summary.json'), ver: rd(verA, 'verdict.json'), hashes: rd(repA, 'preopen-hashes.json'), netlist: sha(path.join(verA, 'netlist-protel2.net')) };
const b = { rep: rd(repB, 'summary.json'), ver: rd(verB, 'verdict.json'), hashes: rd(repB, 'preopen-hashes.json'), netlist: sha(path.join(verB, 'netlist-protel2.net')) };

const rows = [];
const row = (id, desc, va, vb, eq) => rows.push({ id, desc, a: va, b: vb, equal: eq });

row('R1', '生成段 pre-open 哈希逐字节一致（7 文件）', JSON.stringify(a.hashes) === JSON.stringify(b.hashes) ? 'ALL_SAME' : Object.keys(a.hashes).filter(k => a.hashes[k] !== b.hashes[k]), JSON.stringify(b.hashes) === JSON.stringify(a.hashes) ? 'ALL_SAME' : Object.keys(b.hashes).filter(k => b.hashes[k] !== a.hashes[k]), JSON.stringify(a.hashes) === JSON.stringify(b.hashes));
row('R2', '验收 verdict 全 PASS', a.ver.ok, b.ver.ok, a.ver.ok === true && b.ver.ok === true);
row('R3', 'checks 逐项集合一致', a.ver.checks.map(c => `${c.id}:${c.passed}`).join(','), b.ver.checks.map(c => `${c.id}:${c.passed}`).join(','), JSON.stringify(a.ver.checks.map(c => [c.id, c.passed])) === JSON.stringify(b.ver.checks.map(c => [c.id, c.passed])));
row('R4', 'sch 导出网表 sha256 一致', a.netlist.slice(0, 16), b.netlist.slice(0, 16), a.netlist === b.netlist);
row('R5', '逐页位号分布一致', JSON.stringify(a.ver.metrics?.perPage), JSON.stringify(b.ver.metrics?.perPage), JSON.stringify(a.ver.metrics?.perPage) === JSON.stringify(b.ver.metrics?.perPage));
row('R6', 'sch DRC error=0 一致', a.ver.metrics?.sch?.count + '/' + a.ver.metrics?.sch?.ruleHist, b.ver.metrics?.sch?.count + '/' + b.ver.metrics?.sch?.ruleHist, JSON.stringify(a.ver.metrics?.sch?.ruleHist) === JSON.stringify(b.ver.metrics?.sch?.ruleHist));
row('R7', 'PCB 度量（引擎段，随机性如实记录）', JSON.stringify({ c: a.rep.route?.layers, t: a.rep.route?.trackCount, v: a.rep.route?.viaCount }), JSON.stringify({ c: b.rep.route?.layers, t: b.rep.route?.trackCount, v: b.rep.route?.viaCount }), null);
const drcA = a.ver.metrics?.pcb?.drcCount, drcB = b.ver.metrics?.pcb?.drcCount;
const clean = (ver) => pcbDrcIsClean({ passed: ver.metrics?.pcb?.drcPassed, count: ver.metrics?.pcb?.drcCount, error: ver.metrics?.pcb?.drcErr });
row('R8', 'PCB DRC 两跑均零错误', drcA, drcB, clean(a.ver) && clean(b.ver));

const out = { at: new Date().toISOString(), runA: { rep: repA, ver: verA }, runB: { rep: repB, ver: verB }, rows, verdictConsistent: rows.filter(r => r.equal !== null && r.equal !== undefined).every(r => r.equal === true) };
const reportsDir = process.env.PCB_WORKFLOW_REPORTS || path.join(WS, 'reports');
fs.mkdirSync(reportsDir, { recursive: true });
const outFile = path.join(reportsDir, `p8-compare-${new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19)}.json`);
fs.writeFileSync(outFile, JSON.stringify(out, null, 2));
console.log('═'.repeat(70));
for (const r of rows) console.log(`${r.equal === true ? '✔' : r.equal === false ? '✖' : '·'} [${r.id}] ${r.desc}\n    A=${String(r.a).slice(0, 200)}\n    B=${String(r.b).slice(0, 200)}`);
console.log('═'.repeat(70));
console.log(`一致性判定（排除随机性记录行 R7）: ${out.verdictConsistent ? 'CONSISTENT' : 'INCONSISTENT'}`);
console.log('证据:', outFile);
process.exit(out.verdictConsistent ? 0 : 5);
