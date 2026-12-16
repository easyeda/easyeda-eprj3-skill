/* verify-native-file.mjs —— 独立核对原生 .epcb2 文件里的对象。
 *
 * 为什么要独立做：本工作流的「读回」也走 EDA API。如果读回代码本身有偏差，
 * 「写入 3 段、读回 3 段」会自洽地错误。直接从磁盘上的原生文档数对象，
 * 是一条完全独立的旁证链。
 *
 * 格式（实测）：每行形如
 *   {"type":"LINE","ticket":12,"id":"..."}||{...payload...}|
 * 即 JSON 头 + "||" + JSON 负载 + "|"。所以按 "type" 字段计数，不按行首关键词。
 *
 * 只读。用法：node verify-native-file.mjs <PCB.epcb2> [lines] [vias] [components]
 */
import fs from 'node:fs';

const file = process.argv[2];
const want = {
  lines: process.argv[3] !== undefined ? Number(process.argv[3]) : null,
  vias: process.argv[4] !== undefined ? Number(process.argv[4]) : null,
  components: process.argv[5] !== undefined ? Number(process.argv[5]) : null,
};

if (!file || !fs.existsSync(file)) {
  console.error('用法: node verify-native-file.mjs <PCB.epcb2> [lines] [vias] [components]');
  process.exit(2);
}

const text = fs.readFileSync(file, 'utf8');
const lines = text.split(/\r?\n/).filter((l) => l.trim());

/* 解析每行的 JSON 头，取 type；解析失败的行单独计数（不静默丢掉）。
 *
 * 重要实测：已删除对象的记录会保留在文件里，负载退化成空 "|"。
 * 这些是**删除标记（tombstone）**，不是有效图元。若把它们算进铜箔数，
 * 独立核对会与 EDA 读回不一致，而且会误判「多出了对象」。
 * 所以这里把「有有效负载」与「空负载（已删除）」分开统计。
 */
const byType = {};
const byTypeLive = {};
const tombstones = [];
let unparsed = 0;
const records = [];
for (const line of lines) {
  const headEnd = line.indexOf('||');
  const head = headEnd >= 0 ? line.slice(0, headEnd) : line;
  let obj = null;
  try { obj = JSON.parse(head); } catch { unparsed++; continue; }
  const t = String(obj.type || '(none)');
  byType[t] = (byType[t] || 0) + 1;
  const rawPayload = headEnd >= 0 ? line.slice(headEnd + 2).replace(/\|\s*$/, '') : '';
  let payload = null;
  if (rawPayload.trim()) {
    try { payload = JSON.parse(rawPayload); } catch { payload = null; }
  }
  if (payload) {
    byTypeLive[t] = (byTypeLive[t] || 0) + 1;
  } else {
    tombstones.push({ type: t, id: obj.id || null, ticket: obj.ticket ?? null });
  }
  records.push({ type: t, obj, payload });
}

/* 位号：从 COMPONENT 记录里找 Designator/designator 字段 */
const designators = [];
for (const r of records) {
  if (!/COMPONENT/i.test(r.type) || !r.payload) continue;
  let p = null;
  try { p = JSON.parse(r.payload); } catch { continue; }
  const find = (o, depth = 0) => {
    if (!o || typeof o !== 'object' || depth > 6) return null;
    for (const [k, v] of Object.entries(o)) {
      if (/^(designator|Designator|ref|REF)$/.test(k) && typeof v === 'string') return v;
      if (typeof v === 'object') { const got = find(v, depth + 1); if (got) return got; }
    }
    return null;
  };
  const d = find(p);
  if (d) designators.push(d);
}

const rows = [];
const cmp = (label, actual, expected) => {
  const ok = expected === null ? true : actual === expected;
  rows.push({ label, actual, expected, ok });
};

/* 用「有效对象」口径比对：删除残留不算铜箔 */
const liveSum = (...names) => names.reduce((s, n) => s + (byTypeLive[n] || 0), 0);
const rawSum = (...names) => names.reduce((s, n) => s + (byType[n] || 0), 0);
cmp('导线（有效，排除删除残留）', liveSum('LINE', 'TRACK'), want.lines);
cmp('过孔（有效）', liveSum('VIA'), want.vias);
cmp('器件（有效）', liveSum('COMPONENT', 'DEVICE'), want.components);

console.log('文件: ' + file + '  (' + text.length + ' 字符, ' + lines.length + ' 条记录)');
console.log('对象类型统计（有效 / 含删除残留）:');
const allTypes = new Set([...Object.keys(byType), ...Object.keys(byTypeLive)]);
for (const t of [...allTypes].sort((a, b) => (byType[b] || 0) - (byType[a] || 0))) {
  const live = byTypeLive[t] || 0;
  const raw = byType[t] || 0;
  const mark = raw !== live ? '  ← 含 ' + (raw - live) + ' 条删除残留' : '';
  console.log('  ' + t.padEnd(18) + String(live).padStart(4) + ' / ' + String(raw).padStart(4) + mark);
}
if (unparsed) console.log('  ⚠ 无法解析的头部行: ' + unparsed);
if (tombstones.length) {
  console.log('删除残留（负载为空的 tombstone）: ' + tombstones.length + ' 条');
  for (const t of tombstones.slice(0, 10)) console.log('  ' + t.type + ' id=' + t.id);
}
console.log('位号: ' + (designators.length ? [...new Set(designators)].sort().join(', ') : '(未从 COMPONENT 负载中取到)'));
console.log('');
let bad = 0;
for (const r of rows) {
  if (r.expected === null) { console.log('  · ' + r.label + ' = ' + r.actual + '（未指定期望）'); continue; }
  console.log((r.ok ? '  ✓ ' : '  ✗ ') + r.label + '  实际=' + r.actual + ' 期望=' + r.expected);
  if (!r.ok) bad++;
}
console.log('');
console.log(bad ? '原生文件核对: ' + bad + ' 项不符' : '原生文件核对: 通过（独立于 EDA 读回路径）');
process.exitCode = bad ? 1 : 0;
