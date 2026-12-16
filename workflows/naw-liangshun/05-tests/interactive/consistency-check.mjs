/* consistency-check.mjs —— 报告与实现的一致性自动核对。
 * 检查三件事：命令清单、错误码清单、测试文件清单是否与报告声明一致。
 * 这是维护者工具，不参与生成任务。
 */
import fs from 'node:fs';

const R = '06-docs/reports/PCB工作流通用性修复与离线验证报告-2026-10-29.md';
const rd = (p) => fs.readFileSync(p, 'utf8');
const src = rd('pcb-agent.mjs');
const proto = rd('02-pcb-generator/assets/runtime/interactive/protocol.mjs');
// Maintenance supplements describe additions without rewriting historical delivery conclusions.
const rep = [R,'06-docs/reports/PCB逐动作布线门禁修复与F407续跑-2026-10-30.md',
  '06-docs/reports/PCB布线规范审查与逐动作性能优化-2026-10-30.md',
  '06-docs/reports/PCB修复分支与常驻命令通道验证-2026-10-30.md',
  '06-docs/reports/PCB参考布局规律与通用布局改进-2026-10-30.md',
  '06-docs/reports/F407布局冷开角度修复与审阅验收-2026-11-02.md',
  '06-docs/reports/PCB同模块多网预演与换层候选-2026-11-02.md',
  '06-docs/reports/PCB-source布局与F407布线审查补充-2026-11-04.md',
  '06-docs/reports/AI交互式PCB工作流修复与F407接续-2026-11-04.md',
  '06-docs/reports/PCB-interactive-manufacturing-2026-11-04.md',
  '06-docs/reports/PCB-simple-outline-integration-2026-11-04.md',
  '06-docs/reports/PCB-source-stackup-2026-11-04.md',
  '06-docs/reports/PCB-source-initialization-2026-11-06.md',
  '06-docs/reports/PCB-project-parameters-2026-11-06.md',
  '06-docs/reports/PCB-project-parameter-refinement-2026-11-06.md',
  '06-docs/reports/PCB-placement-coordinate-half-ties-2026-11-06.md',
  '06-docs/reports/PCB-board-thickness-gate-2026-11-06.md',
  '06-docs/reports/PCB-required-routing-rules-2026-11-06.md',
  '06-docs/reports/PCB-interactive-completion-2026-11-06.md',
  '06-docs/reports/PCB-placement-only-2026-11-06.md',
  '06-docs/reports/PCB-diagnostic-routing-2026-11-09.md',
  '06-docs/reports/PCB-finishing-clearance-consistency-2026-11-09.md',
  '06-docs/reports/PCB-via-readback-consistency-2026-11-09.md',
  '06-docs/reports/PCB-routing-bend-optimization-2026-11-09.md',
  '06-docs/reports/PCB-hole-clearance-preserved-undo-2026-11-10.md',
  '06-docs/reports/PCB-local-via-footprint-boundary-2026-11-10.md',
  '06-docs/reports/PCB-local-completion-2026-11-13.md',
  '06-docs/reports/PCB-footprint-origin-greenhouse-2026-11-11.md',
  '06-docs/reports/PCB-explicit-footprint-revision-2026-11-11.md',
  '06-docs/reports/PCB-circular-footprint-cutout-2026-11-11.md',
  '06-docs/reports/PCB-source-evolution-audit-2026-11-12.md',
  '06-docs/reports/PCB-failure-preserving-reconstruction-2026-11-12.md',
  '06-docs/reports/PCB-ground-exposed-pad-2026-11-11.md',
  '06-docs/reports/PCB-pad-thermal-readback-2026-11-12.md',
  '06-docs/reports/PCB-footprint-vias-2026-11-13.md',
  '06-docs/reports/PCB-guarded-designator-position-2026-11-13.md',
  '06-docs/reports/PCB-layout-service-arrangement-2026-11-13.md',
  '06-docs/reports/PCB-layout-services-2026-11-13.md',
  '06-docs/reports/PCB-exact-via-observation-2026-11-16.md',
  '06-docs/reports/PCB-explicit-ground-via-fill-2026-11-16.md',
  '06-docs/reports/PCB-project-active-date-2026-11-16.md',
  '06-docs/reports/PCB-fanout-minimum-preferred-2026-11-16.md',
  '06-docs/reports/PCB-two-layer-routing-style-2026-11-16.md',
  '06-docs/reports/PCB-local-subset-repair-2026-11-17.md',
  '06-docs/reports/PCB-unrouted-component-placement-2026-11-18.md',
  '06-docs/reports/PCB-functional-rows-2026-11-18.md',
  '06-docs/reports/PCB-manual-layout-learning-2026-11-18.md',
  '06-docs/reports/PCB-routed-source-adoption-2026-11-18.md',
  '06-docs/reports/PCB-protected-source-copper-restoration-2026-11-20.md',
  '06-docs/reports/PCB-joint-connected-repair-2026-11-20.md',
  '06-docs/reports/PCB-auto-routing-api-workflow-2026-11-27.md',
  '06-docs/reports/PCB-native-routing-trial-2026-11-30.md',
  '06-docs/reports/PCB-circular-pad-via-clearance-2026-12-02.md',
  '06-docs/reports/PCB-saved-checkpoint-recovery-2026-12-04.md',
  '06-docs/reports/PCB-native-dispatch-reliability-2026-12-07.md',
  '06-docs/reports/PCB-bundle-meander-planner-2026-12-07.md',
  '06-docs/reports/PCB-bundle-meander-native-trial-2026-12-07.md',
  '06-docs/reports/PCB-post-via-power-neck-2026-12-09.md',
  '06-docs/reports/PCB-cold-observation-readiness-2026-12-10.md',
  '06-docs/reports/PCB-completed-service-transition-2026-12-10.md',
  '06-docs/reports/PCB-routing-support-input-2026-12-10.md',
  '06-docs/reports/PCB-saved-readback-refresh-2026-12-10.md',
  '06-docs/reports/PCB-completion-diagnostics-2026-12-10.md',
  '06-docs/reports/PCB-gpio-bundle-2026-12-15.md',
  '06-docs/reports/PCB-standalone-line-ownership-2026-12-10.md'].map(rd).join('\n');

let problems = 0;
const note = (s) => console.log(s);

/* 1) 命令表：只取「入口命令」那一节的表格，避免把其它表格的代号当命令 */
const impl = [...src.matchAll(/^ {2}(?:'([\w-]+)'|(\w+)): cmd/gm)].map((m) => m[1]||m[2]);
const cmdSection = rep.slice(rep.indexOf('### 1.1 新入口'), rep.indexOf('### 1.2'));
const supplements = [...rep.matchAll(/<!-- pcb-agent-command-inventory:start -->([\s\S]*?)<!-- pcb-agent-command-inventory:end -->/g)].map(m => m[1]);
const repCmds = [...[cmdSection, ...supplements].join('\n').matchAll(/^\| `([\w-]+)` \|/gm)].map((m) => m[1]);
note('实现命令 ' + impl.length + ' 个: ' + impl.join(', '));
note('报告命令表 ' + repCmds.length + ' 个');
const cmdMissing = repCmds.filter((c) => !impl.includes(c));
const cmdExtra = impl.filter((c) => !repCmds.includes(c));
if (cmdMissing.length) { note('  ✗ 报告提到但未实现: ' + cmdMissing.join(', ')); problems++; }
if (cmdExtra.length) { note('  ✗ 实现但报告表格未列: ' + cmdExtra.join(', ')); problems++; }
if (!cmdMissing.length && !cmdExtra.length) note('  ✓ 命令清单一致');

/* 2) 错误码：从 protocol.mjs 抽，报告里只核对「错误码家族」的出现情况 */
const errBlock = proto.match(/ERROR_CODES = Object\.freeze\(\{([\s\S]*?)\}\);/);
const implCodes = errBlock ? [...errBlock[1].matchAll(/^\s{2}([A-Z_]+):/gm)].map((m) => m[1]) : [];
note('实现错误码 ' + implCodes.length + ' 个');
const checkRulesBlock = rd('02-pcb-generator/assets/runtime/interactive/guard.mjs');
const checkRules = [...new Set([...checkRulesBlock.matchAll(/C\.(?:hard|soft|pending)\('([A-Z_]+)'/g)].map((m) => m[1]))];
note('实现检查项 ' + checkRules.length + ' 个: ' + checkRules.join(', '));
const guardCodes = [...new Set([...rd('02-pcb-generator/assets/runtime/interactive/observe.mjs').matchAll(/kind: '([A-Z_]+)'/g)].map((m) => m[1]))];
const verificationSource = ['journal.mjs', 'cold-audit.mjs', 'final-netlist.mjs', 'manufacturing.mjs', 'manufacturing-files.mjs']
  .map(file => rd('02-pcb-generator/assets/runtime/interactive/' + file)).join('\n');
const verifiedCodes = [...new Set([...verificationSource.matchAll(/'([A-Z][A-Z_]{4,})'/g)].map((m) => m[1]))];

/* 报告里出现的全大写代号，逐个归类 */
const repCodes = [...new Set([...rep.matchAll(/`([A-Z][A-Z0-9_]{2,})`/g)].map((m) => m[1]))];
const KNOWN_STATUS = new Set([
  'NOT_RUN', 'NOT_VERIFIED', 'PCB_VERIFIED', 'LAYOUT_VERIFIED', 'GENERATION_VERIFIED', 'PARTIAL_VERIFIED',
  'READBACK_INCOMPLETE', 'ANALYZED', 'AWAITING_APPROVAL', 'READY', 'ACTIVE', 'PARTIAL_SAVED',
  'RECOVERY_REQUIRED', 'FINALIZING', 'FAILED', 'SINGLE_PIN', 'CONNECTED', 'UNCONNECTED', 'PASS', 'FAIL',
  'PENDING', 'INFO', 'ACCEPTED', 'REJECTED', 'UNCERTAIN', 'DEDUPLICATED', 'UNDONE', 'HAS_ISSUES', 'CLEAN',
  'SOURCE_UNCHANGED', 'NOT_EXECUTED', 'FULLY_EXECUTED', 'PARTIAL_OR_MERGED', 'UNKNOWN', 'NO_PROGRESS',
  'ALIVE', 'SESSION_ALIVE_BOARD_READABLE', 'BOM', 'PDF', 'DFM', 'DRC', 'GND', 'UUID', 'CLI', 'EDA', 'NOT',
  'RUN', 'SPEC', 'OBJ1', 'AWAITING', 'APPROVAL', 'VIN_A', 'VIN_B', 'TARGET_NOT_FOUND', 'OVERLAP', 'L1', 'L2',
  'REQUIRES_NATIVE_REBUILD_SAVE_AND_COLD_DRC', 'INTENT_REVIEW_PENDING', 'LAYOUT', 'ROUTE',
]);
const unclassified = repCodes.filter((c) => !implCodes.includes(c) && !checkRules.includes(c)
  && !guardCodes.includes(c) && !verifiedCodes.includes(c) && !KNOWN_STATUS.has(c));
if (unclassified.length) {
  note('  △ 报告里出现、但未能在实现中找到来源的代号（需人工确认）: ' + unclassified.join(', '));
} else {
  note('  ✓ 报告中的代号均可在实现或已知状态中找到来源');
}

/* 3) 测试文件 */
const testFiles = fs.readdirSync('05-tests/interactive').filter((f) => f.endsWith('.test.mjs'));
note('交互层测试文件 ' + testFiles.length + ' 个: ' + testFiles.join(', '));
for (const f of testFiles) {
  if (!rep.includes(f)) { note('  ✗ 报告未列测试文件: ' + f); problems++; }
}
if (testFiles.every((f) => rep.includes(f))) note('  ✓ 全部测试文件都在报告中列出');

/* 4) 模块文件 */
const mods = fs.readdirSync('02-pcb-generator/assets/runtime/interactive').filter((f) => f.endsWith('.mjs'));
note('交互层模块 ' + mods.length + ' 个: ' + mods.join(', '));
for (const m of mods) {
  if (!rep.includes(m)) { note('  ✗ 报告未列模块: ' + m); problems++; }
}
const edaScripts = fs.readdirSync('02-pcb-generator/assets/runtime/interactive/code');
note('EDA 侧脚本 ' + edaScripts.length + ' 个: ' + edaScripts.join(', '));
for (const s of edaScripts) {
  if (!rep.includes(s)) { note('  ✗ 报告未列 EDA 脚本: ' + s); problems++; }
}

note('');
note(problems ? '发现 ' + problems + ' 处不一致' : '一致性核对通过（无实质不一致）');
process.exitCode = problems ? 1 : 0;
