/** 本轮 PCB 规则唯一输入：用户从专业版导出的 mm 配置。 */
import fs from 'node:fs';
import crypto from 'node:crypto';

export const rulesPath = new URL('../design-rules-json/clearance-rules.json', import.meta.url);
const bytes = fs.readFileSync(rulesPath);
export const rulesConfig = JSON.parse(bytes);
export const rulesSha256 = crypto.createHash('sha256').update(bytes).digest('hex');
export const qualityRulesPath = new URL('../design-rules-json/pcb-routing-quality-rules.json', import.meta.url);
const qualityBytes = fs.readFileSync(qualityRulesPath);
export const qualityRulesConfig = JSON.parse(qualityBytes);
export const qualityRulesSha256 = crypto.createHash('sha256').update(qualityBytes).digest('hex');
const defaults = (category) => {
  const values = Object.values(category).filter(r => r.isSetDefault);
  if (values.length !== 1 || values[0].unit !== 'mm') throw new Error('PCB 规则必须有唯一 mm 默认项');
  return values[0];
};
const spacing = defaults(rulesConfig.Spacing['Safe Spacing']);
export function clearanceMm(a, b) {
  let row = spacing.row.indexOf(a), col = spacing.column.indexOf(b);
  if (row < 0 || col < 0) throw new Error(`未知间距对象 ${a}/${b}`);
  if (col > row) [row, col] = [col, row];
  const value = spacing.tables['1'].content[row]?.[col];
  if (!Number.isFinite(value)) throw new Error(`缺少间距 ${a}/${b}`);
  return value;
}
export const mmToMil = value => value / 0.0254;
const track = defaults(rulesConfig.Physics.Track).form.data['1'];
const via = defaults(rulesConfig.Physics['Via Size']).form;
const dp = defaults(rulesConfig.Physics['Differential Pair']).form;
export const pcbRules = Object.freeze({
  trackMin: mmToMil(track.minValue), trackMax: mmToMil(track.maxValue),
  trackTrack: mmToMil(clearanceMm('Track', 'Track')),
  padTrack: mmToMil(clearanceMm('SMD Pad', 'Track')),
  viaTrack: mmToMil(clearanceMm('Via', 'Track')),
  holeTrack: mmToMil(clearanceMm('Hole', 'Track')),
  holeHole: mmToMil(defaults(rulesConfig.Spacing['Other Spacing']).form.hole2Hole),
  trackEdge: mmToMil(clearanceMm('Board Outline', 'Track')),
  slotTrack: mmToMil(clearanceMm('Slot Region', 'Track')),
  planeTrack: mmToMil(clearanceMm('Copper/Plane Zone', 'Track')),
  planePad: mmToMil(clearanceMm('Copper/Plane Zone', 'SMD Pad')),
  planeVia: mmToMil(clearanceMm('Copper/Plane Zone', 'Via')),
  planeHole: mmToMil(clearanceMm('Hole', 'Copper/Plane Zone')),
  planeEdge: mmToMil(clearanceMm('Board Outline', 'Copper/Plane Zone')),
  viaDiameter: mmToMil(via.viaOuterdiameterDefault),
  viaHole: mmToMil(via.viaInnerdiameterDefault),
  viaDiameterMin: mmToMil(via.viaOuterdiameterMin),
  viaDiameterMax: mmToMil(via.viaOuterdiameterMax),
  viaHoleMin: mmToMil(via.viaInnerdiameterMin),
  viaHoleMax: mmToMil(via.viaInnerdiameterMax),
  dpGap: mmToMil(dp.diffPairSpacingTables.data['1'].minValue),
  dpSkewMm: dp.differentailPairLenTolerMax,
});

/** 比对导出规则的全部有效字段；界面标记不属于实际规则值。 */
export function comparePcbRules(readback) {
  const differences = [];
  const metadata = new Set(['isRule', 'categorayKey', 'redStar']);
  const walk = (expected, actual, path) => {
    if (expected && typeof expected === 'object') {
      if (!actual || typeof actual !== 'object') { differences.push({ path, expected, actual }); return; }
      if (Array.isArray(expected) && expected.length !== actual.length) differences.push({ path, expectedLength: expected.length, actualLength: actual.length });
      for (const [key, value] of Object.entries(expected)) if (!metadata.has(key)) walk(value, actual[key], `${path}/${key}`);
    } else if (typeof expected === 'number' && typeof actual === 'number'
      ? Math.abs(expected - actual) > 1e-8 : expected !== actual) differences.push({ path, expected, actual });
  };
  walk(rulesConfig, readback?.current?.config, 'config');
  const inspect = items => {
    for (const item of items || []) {
      for (const key of ['Safe Spacing', 'Track', 'Via Size', 'Plane Zone', 'Copper Zone']) {
        const value = item[key];
        if (value != null && value !== 'default') differences.push({ path: `net/${item.name}/${key}`, actual: value,
          reason: '存在覆盖规则，需按网络解析后再接受本地统一阈值' });
      }
      inspect(item.sub);
    }
  };
  if (!Array.isArray(readback?.net) || !Array.isArray(readback?.region) || !readback?.netByNet) {
    differences.push({ path: 'overrides', reason: '规则覆盖读回缺失' });
  } else {
    inspect(readback.net);
    if (readback.region.length || Object.values(readback.netByNet).some(v => Array.isArray(v) && v.length)) {
      differences.push({ path: 'overrides', reason: '存在区域或网络-网络覆盖，需单独解析' });
    }
  }
  return { ok: differences.length === 0, rulesSha256, differences };
}
