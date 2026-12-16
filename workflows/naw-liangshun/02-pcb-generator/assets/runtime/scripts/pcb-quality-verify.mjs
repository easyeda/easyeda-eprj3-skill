/** R1–R11补充门禁；未取得证据的检查保持NOT_VERIFIED，不能折算成零违规。 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nativePcbGeometry } from './pcb-native-geometry.mjs';
import { detailedCopperQuality, junctionTeardropCoverage } from './pcb-detail-quality.mjs';
import { pcbRouteQuality } from './pcb-route-quality.mjs';
import { powerWidths } from './pcb-power-widths.mjs';
import { sdioLengths } from './pcb-path-length.mjs';
import { qualityRulesSha256, rulesSha256 } from './pcb-rules.mjs';
import { sha256 } from './workflow-baseline.mjs';
import { cleanCopper } from './pcb-copper-style.mjs';
import { pcbLocalCheck } from './p2-pcbmaze.mjs';
import { channelQuality } from './pcb-channel-quality.mjs';
import {groundReferenceQuality} from './pcb-reference-quality.mjs';

export function fullPcbQuality(data, { native, engine, routingEvidence, equalLengthGroups,project } = {}) {
  if (!data || !['pads', 'lines', 'vias'].every(k => Array.isArray(data[k]))) {
    return { ok: false, gates: Array.from({ length: 11 }, (_, i) => ({ id: `R${i + 1}`, status: 'NOT_VERIFIED',
      evidence: { reason: '实际铜箔读回缺失或失败' } })) };
  }
  const geometry = pcbRouteQuality(data), rawDetail = detailedCopperQuality(data),
    detail = detailedCopperQuality({ ...data, lines: cleanCopper(data) }), power = powerWidths(data);
  // API省略微段且可拆分ID；R5用冷开后盘上完整活跃铜实体，不能用缺线的API集合判引用失效。
  const teardrops = native?.ok ? junctionTeardropCoverage(native, native.tears) : null;
  const sdio = sdioLengths(data, equalLengthGroups);
  const gates = [];
  const gate = (id, ok, evidence) => gates.push({ id, status: evidence?.status === 'NOT_APPLICABLE' ? 'NOT_APPLICABLE' : ok === null ? 'NOT_VERIFIED' : ok ? 'PASS' : 'FAIL', evidence });
  gate('R1', geometry.diffNets.length ? geometry.diffCorners.length === 0 : null,
    geometry.diffNets.length ? { corners: geometry.diffCorners, nets: geometry.diffNets } : { status: 'NOT_APPLICABLE', reason: '未提供 differentialNets' });
  gate('R2', !geometry.non45Lines.length && !geometry.acuteCorners.length,
    { non45Lines: geometry.non45Lines, acuteCorners: geometry.acuteCorners });
  gate('R3', power.ok, power);
  gate('R4', detail.r4.ok && rawDetail.r4.ok && !geometry.missingCenters.length,
    { ...detail.r4, rawRecordShape: rawDetail.r4, missingCenters: geometry.missingCenters });
  gate('R5', teardrops?.ok ?? null, teardrops);
  const reference=groundReferenceQuality(data,{native,engine,project});
  gate('R6',reference.status==='FAIL'?false:reference.status==='PASS'?true:null,reference);
  gate('R7', sdio.ok, sdio);
  const orphanCopper = pcbLocalCheck({ ...data, outlineSegs: [] }).orphanCopper;
  gate('R8', native ? detail.r8.ok && rawDetail.r8.ok && native.ok && !orphanCopper.length : null, { ...detail.r8, orphanCopper, rawRecordHygiene: rawDetail.r8,
    activeEmptyBodies: native?.ok ? 0 : null, deletedRecordHistory: native?.deletions, invalidRecords: native?.invalid });
  /* t37 F6 + 2026-10-13 收紧：R9/R10/R11 接入可测验证口径（pcb-channel-quality）；
     已实现子项违例 → FAIL；已实现子项全过但存在无检查器子项（sameViaCount/sameLayerSequence/
     同网回环/channelOrderSwaps）→ gate 上限 NOT_VERIFIED，不得折算 PASS。 */
  const channel = channelQuality(data);
  if (!geometry.diffNets.length) channel.r9 = { status: 'NOT_APPLICABLE', reason: '未提供 differentialNets' };
  const equalGroups = data.equalLengthGroups || [];
  if (!equalGroups.length && !geometry.diffNets.length) channel.r11 = { status: 'NOT_APPLICABLE', reason: '未提供 equalLengthGroups 或 differentialNets' };
  const verdict = (s) => s === 'PASS' ? true : s === 'FAIL' ? false : null;
  gate('R9', verdict(channel.r9.status), channel.r9);
  gate('R10', verdict(channel.r10.status), channel.r10);
  gate('R11', verdict(channel.r11.status), channel.r11);
  return { ok: gates.every(g => g.status === 'PASS' || g.status === 'NOT_APPLICABLE'), gates, geometry, detail, teardrops, power, sdio, channel };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [file, output, engineFile, equalLengthFile,projectFile] = process.argv.slice(2);
  if (!file || !output) throw new Error('用法：node scripts/pcb-quality-verify.mjs <主PCB文档> <报告.json> [冷开读回.json] [equal-length-groups.json]');
  const equalLengthGroups = equalLengthFile ? JSON.parse(fs.readFileSync(equalLengthFile, 'utf8')) : undefined;
  const native = nativePcbGeometry(file);
  const engineResult = engineFile ? JSON.parse(fs.readFileSync(engineFile, 'utf8')) : null;
  const engine = engineResult?.pcb ?? engineResult?.value?.pcb ?? null;
  const report = { createdAt: new Date().toISOString(), verifierVersion: 'pcb-quality-physical-exits-20261005',
    rulesSha256, qualityRulesSha256, input: { file: path.resolve(file), sha256: sha256(fs.readFileSync(file)) },
    ...fullPcbQuality(native, { native, engine, equalLengthGroups,project:projectFile?JSON.parse(fs.readFileSync(projectFile,'utf8')):undefined }) };
  fs.mkdirSync(path.dirname(path.resolve(output)), { recursive: true });
  fs.writeFileSync(output, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ report: path.resolve(output), ok: report.ok,
    gates: report.gates.map(g => ({ id: g.id, status: g.status })) }));
  process.exitCode = report.ok ? 0 : 1;
}
