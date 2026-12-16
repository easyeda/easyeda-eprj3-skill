import test from 'node:test';
import assert from 'node:assert/strict';
import { readNativeDocuments } from '../../workflow/lib/design-plan.mjs';
import { normalizeCircuit } from '../../workflow/lib/normalize.mjs';

test('最小输入可以自动补全 PCB 坐标', () => {
  const source = {
    name: 'minimal',
    project: { friendlyName: 'minimal', slug: 'minimal', description: 'minimal' },
    components: [
      { ref: 'R1', part: '0603WAF1002T5E', lcsc: 'C25804', value: '10kΩ' },
      { ref: 'R2', part: '0603WAF1002T5E', lcsc: 'C25804', value: '10kΩ' },
    ],
    nets: [
      { name: 'VIN', pins: ['R1.1'] },
      { name: 'MID', pins: ['R1.2', 'R2.1'] },
      { name: 'GND', pins: ['R2.2'] },
    ],
  };
  const result = normalizeCircuit(source).circuit;
  assert.equal(result.components.length, 2);
  assert.equal(Object.keys(result.pcb.positions).length, 2);
  assert(result.components.every((item) => Number.isFinite(item.x) && Number.isFinite(item.y)));
  assert(result.pcb.outline.length >= 8);
});

test('坏协议载荷失败；删除墓碑不会复活旧数据', () => {
  assert.throws(() => readNativeDocuments('{"type":"DOCHEAD"}||BAD|'), SyntaxError);
  const docs = readNativeDocuments('{"type":"DOCHEAD"}||{"docType":"PCB","uuid":"board"}|\n'
    + '{"type":"LINE","id":"line"}||{"width":5}|\n{"type":"LINE","id":"line"}|||\n');
  assert.equal(docs[0].records.length, 0);
});