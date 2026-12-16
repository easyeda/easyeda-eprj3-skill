/* final-state.mjs —— 打印交付任务的最终状态摘要（只读，供报告核对）。 */
import fs from 'node:fs';

const b = 'runtime/interactive/interactive-smoke-filter-20261027a/';
const st = JSON.parse(fs.readFileSync(b + 'state.json', 'utf8'));
const fin = JSON.parse(fs.readFileSync(b + 'evidence/finalize.json', 'utf8'));
const ops = fs.readFileSync(b + 'operations.jsonl', 'utf8').trim().split('\n').map((l) => JSON.parse(l));

console.log('state      :', st.status, '/ revision', st.revision, '/ attempt', st.attemptId);
console.log('finalize   : revision', fin.revision, '/ coldOpenConsistent', fin.coldOpenConsistent,
  '/ countsConsistent', fin.countsConsistent);
console.log('counts     :', JSON.stringify(fin.afterCounts), '/ copperLayers', fin.copperLayers);
console.log('DRC        :', JSON.stringify(fin.drc.byType), '/ total', fin.drc.total, '/ status', fin.drc.status);
console.log('connectivity:', JSON.stringify(fin.unfinished.totals));
console.log('readIntegrity:', JSON.stringify(fin.readIntegrity));
console.log('verified   :', fin.verified.join(', '));
console.log('notRun     :', fin.notRun.length, '项');
const kinds = {};
for (const o of ops) kinds[o.kind] = (kinds[o.kind] || 0) + 1;
console.log('operations :', ops.length, '条', JSON.stringify(kinds));
