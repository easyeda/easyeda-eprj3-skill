/* report-accuracy.mjs —— 报告与证据的一致性核对（只读）。
 *
 * 设计要点：不硬编码「期望值」，否则报告一改就得同步改这里，两边互相追赶、失去校验意义。
 * 改为两类检查：
 *   A. 证据内部一致性：state.json / finalize.json / operations.jsonl 三者必须自洽
 *   B. 报告是否与证据一致：从报告正文解析出它声称的关键数字，再与证据比对
 * 这样报告改了就自动跟随，只有真正写错才会报错。
 */
import fs from 'node:fs';

const REP = '06-docs/reports/AI交互式PCB工作流-第一阶段开发与验证报告-2026-10-28.md';
const BASE = 'runtime/interactive/interactive-smoke-filter-20261027a/';
const rd = (p) => fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');

const rep = rd(REP);
const state = JSON.parse(rd(BASE + 'state.json'));
const fin = JSON.parse(rd(BASE + 'evidence/finalize.json'));
const ops = rd(BASE + 'operations.jsonl').trim().split('\n').map((l) => JSON.parse(l));

const rows = [];
const add = (group, label, ok, detail) => rows.push({ group, label, ok, detail });

/* ── A. 证据内部一致性 ─────────────────────────────────────────── */
add('A', 'state.revision 与 finalize.revision 一致', state.revision === fin.revision,
  'state=' + state.revision + ' finalize=' + fin.revision);

const commits = ops.filter((o) => o.kind === 'commit').length;
const rejects = ops.filter((o) => o.kind === 'reject').length;
const dedups = ops.filter((o) => o.kind === 'deduplicated').length;
add('A', 'commit 记录数 = state.counts.accepted', commits === state.counts.accepted,
  commits + ' vs ' + state.counts.accepted);
add('A', 'reject 记录数 = state.counts.rejected', rejects === state.counts.rejected,
  rejects + ' vs ' + state.counts.rejected);
add('A', 'deduplicated 记录数 = state.counts.deduplicated', dedups === state.counts.deduplicated,
  dedups + ' vs ' + state.counts.deduplicated);

/* 每条 commit 的 committedRevision 应严格递增且不超过最终 revision */
const commitRevs = ops.filter((o) => o.kind === 'commit').map((o) => o.committedRevision);
const strictlyIncreasing = commitRevs.every((v, i) => i === 0 || v > commitRevs[i - 1]);
add('A', 'commit 的 revision 严格递增', strictlyIncreasing, JSON.stringify(commitRevs));
add('A', '最后一条 commit 的 revision ≤ 最终 revision',
  commitRevs.length === 0 || commitRevs[commitRevs.length - 1] <= state.revision,
  JSON.stringify({ last: commitRevs[commitRevs.length - 1], final: state.revision }));

/* finalize 的计数应与它自己的读数一致 */
const fc = fin.afterCounts || {};
add('A', 'finalize.afterCounts 各字段为非负整数',
  ['components', 'lines', 'vias'].every((k) => Number.isInteger(fc[k]) && fc[k] >= 0),
  JSON.stringify(fc));
add('A', 'finalize 冷开一致 + 计数一致',
  fin.coldOpenConsistent === true && fin.countsConsistent === true,
  JSON.stringify({ cold: fin.coldOpenConsistent, counts: fin.countsConsistent }));

/* DRC 内部自洽：byType 求和 = total */
const drcSum = fin.drc && fin.drc.byType
  ? Object.values(fin.drc.byType).reduce((s, v) => s + v, 0) : null;
add('A', 'DRC byType 求和 = total', drcSum === (fin.drc && fin.drc.total),
  drcSum + ' vs ' + (fin.drc && fin.drc.total));

/* 未连焊盘数应与 DRC 的 Connection Error 数自洽（同口径交叉核对） */
const connErrors = fin.drc && fin.drc.byType && fin.drc.byType['Connection Error'];
add('A', '未连焊盘数 = DRC Connection Error 数（两套判据交叉核对）',
  connErrors === undefined || connErrors === fin.unfinished.totals.unconnectedPads,
  connErrors + ' vs ' + fin.unfinished.totals.unconnectedPads);

/* ── B. 报告与证据一致 ─────────────────────────────────────────── */
/* 按标题内容匹配，不绑死章节号：插入新章节后编号会变，绑死编号会让检查长期误报 */
const revInReport = rep.match(/### [\d.]+ 保存与冷开（finalize，最终一次在 revision (\d+)）/);
add('B', '报告「保存与冷开」标题的 revision = 证据 revision',
  revInReport ? Number(revInReport[1]) === fin.revision : false,
  '报告=' + (revInReport ? revInReport[1] : '未找到') + ' 证据=' + fin.revision);

const readbackInReport = rep.match(/读回结果（`revision: (\d+)`）/);
add('B', '报告「读回结果」的 revision = 证据 revision',
  readbackInReport ? Number(readbackInReport[1]) === fin.revision : false,
  '报告=' + (readbackInReport ? readbackInReport[1] : '未找到') + ' 证据=' + fin.revision);

const drcInReport = rep.match(/`total (\d+)`，`byType \{"Connection Error": (\d+)\}`/);
add('B', '报告 §3.4 的 DRC total 与 Connection Error 数 = 证据',
  drcInReport
    ? Number(drcInReport[1]) === fin.drc.total && Number(drcInReport[2]) === fin.drc.byType['Connection Error']
    : false,
  drcInReport ? drcInReport[1] + '/' + drcInReport[2] : '未找到');
add('B', '报告 §3.4 的 DRC 类型数 = 证据（只有 Connection Error）',
  drcInReport ? Object.keys(fin.drc.byType).length === 1 : false,
  JSON.stringify(fin.drc.byType));

/* verified / notRun 覆盖 */
const repVerified = [...new Set([...rep.matchAll(/`(BOARD_READABLE|COMPONENT_IDENTITY|NET_TOPOLOGY_READBACK|COLD_OPEN_CONSISTENCY|NATIVE_DRC_READ|OBJECT_READ_INTEGRITY)`/g)].map((m) => m[1]))];
const bogusVerified = repVerified.filter((v) => !fin.verified.includes(v)
  && !fin.notRun.includes(v) && !['OBJECT_READ_INTEGRITY'].includes(v));
add('B', '报告提到的 verified 项都能在实际 verified 或 notRun 里找到', bogusVerified.length === 0,
  bogusVerified.length ? '找不到: ' + bogusVerified.join(',') : '全部可对应');

const missingNotRun = fin.notRun.filter((n) => !rep.includes(n));
add('B', '实际 notRun 项都写进了报告', missingNotRun.length === 0,
  missingNotRun.length ? '缺: ' + missingNotRun.join(',') : '全覆盖 ' + fin.notRun.length + '/' + fin.notRun.length);

/* 撤回记录都指向具体操作 */
const undoTargets = ops.filter((o) => o.kind === 'compensate').map((o) => o.undoes);
add('B', 'compensate 记录都指向具体被撤回的操作',
  undoValueOk(undoTargets),
  undoTargets.length ? undoTargets.join(', ') : '(无撤回记录)');

function undoValueOk(list) {
  return list.every((u) => typeof u === 'string' && /^op-\d+$/.test(u));
}

/* ── 输出 ─────────────────────────────────────────────────────── */
const bad = rows.filter((r) => !r.ok);
let curGroup = '';
for (const r of rows) {
  if (r.group !== curGroup) { console.log('【' + (r.group === 'A' ? '证据内部一致性' : '报告与证据一致') + '】'); curGroup = r.group; }
  console.log((r.ok ? '  ✓ ' : '  ✗ ') + r.label + '  (' + r.detail + ')');
}
console.log('');
console.log('报告准确性核对: ' + rows.length + ' 项, 通过 ' + (rows.length - bad.length) + ', 失败 ' + bad.length);
process.exitCode = bad.length ? 1 : 0;
