import assert from 'node:assert/strict';

const canonical = value => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
  return value;
};
const signatures = (warnings, titles) => warnings.map(w => {
  assert.equal(w.type, 'warn', '原理图存在非warn条目');
  assert.ok(Array.isArray(w.primitives), '原理图警告缺少primitive数据');
  const primitives = w.primitives.map(p => {
    assert.ok(titles[p.sheet], '警告对应页面缺失');
    const normalized = Object.fromEntries(Object.entries(p).filter(([k]) => !['primitiveId', 'sheet'].includes(k)));
    if (typeof normalized.name === 'string') normalized.name = normalized.name
      .replace(/^\$\d+N(\d+)$/, '$N$1').replace(/\(\$\d+I(\d+)\)$/, '($I$1)');
    return canonical({ ...normalized, sheetTitle: titles[p.sheet] });
  }).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return JSON.stringify(canonical({ type: w.type, rule: w.rule, primitives }));
}).sort();

export function checkRetainedWarnings(drc, baseline, pages) {
  assert.ok(drc && !drc.err && typeof drc.passed === 'boolean' && Array.isArray(drc.violations), '原理图DRC证据缺失');
  assert.equal(drc.count, drc.violations.length, '原理图警告条目被截断');
  assert.equal(baseline.warningCount, baseline.warnings.length, '警告基线不完整');
  const warnings = drc.violations.map(s => typeof s === 'string' ? JSON.parse(s) : s);
  assert.ok(Array.isArray(pages), '原理图页面身份数据缺失');
  const titles = Object.fromEntries(pages.map(p => [p.uuid, p.title]));
  assert.deepEqual(signatures(warnings, titles), signatures(baseline.warnings, baseline.sheetTitles), '原理图警告与已记录基线不同，须审查');
  const counts = {};
  for (const w of warnings) counts[w.rule] = (counts[w.rule] || 0) + 1;
  return { matched: true, warningCount: warnings.length, rules: counts, sourceRun: baseline.sourceRun };
}
