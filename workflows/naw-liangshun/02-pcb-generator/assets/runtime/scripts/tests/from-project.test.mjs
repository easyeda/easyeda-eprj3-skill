import test from 'node:test';
import assert from 'node:assert/strict';
import { parseNetlistComponents, parseNetlistNets, buildCircuit } from '../../../../scripts/from-project.mjs';

/* 锁定「从已有原理图反推电路契约」的口径：只吃网表真值，不读旧工程坐标。 */

const NETLIST = [
  'PROTEL NETLIST 2.0',
  '[',
  'DESIGNATOR',
  'R1',
  'FOOTPRINT',
  'R0603',
  'PARTTYPE',
  '0603WAF1002T5E',
  'Value',
  '10k',
  'Supplier Part',
  'C25804',
  'Unique ID',
  'gge1',
  ']',
  '[',
  'DESIGNATOR',
  'U1',
  'FOOTPRINT',
  'LQFP-48',
  'PARTTYPE',
  'STM32F103C8T6',
  'Supplier Part',
  'C8734',
  'Unique ID',
  'gge2',
  ']',
  '(',
  '3V3',
  'U1-1 IC-1 Passive',
  'C1-2 CAP-2 Passive',
  ')',
  '(',
  'MID',
  'R1-1 R0603-1 Input',
  'R2-1 R0603-1 Input',
  ')',
  '(',
  'GND',
  'R1-2 R0603-2 Passive',
  ')',
].join('\n');

test('器件块解析出位号/型号/LCSC，且忽略引脚数不足的伪块', () => {
  const comps = parseNetlistComponents(NETLIST);
  assert.equal(comps.length, 2);
  assert.deepEqual(comps.map((c) => c.ref), ['R1', 'U1']);
  assert.equal(comps[0].part, '0603WAF1002T5E');
  assert.equal(comps[0].lcsc, 'C25804');
  assert.equal(comps[1].part, 'STM32F103C8T6');
  assert.equal(comps[1].lcsc, 'C8734');
});

test('网络块解析出 pin→net，pin 写成 REF.PIN', () => {
  const nets = parseNetlistNets(NETLIST);
  assert.equal(nets.length, 3);
  const byName = Object.fromEntries(nets.map((n) => [n.name, n.pins]));
  assert.deepEqual(byName['3V3'], ['C1.2', 'U1.1']);
  assert.deepEqual(byName.MID, ['R1.1', 'R2.1']);
  assert.deepEqual(byName.GND, ['R1.2']);
});

test('生成的契约带 project/name，缺型号时明确报错', () => {
  const comps = parseNetlistComponents(NETLIST);
  const nets = parseNetlistNets(NETLIST);
  const c = buildCircuit({ name: 'demo', components: comps, nets });
  assert.equal(c.name, 'demo');
  assert.equal(c.project.friendlyName, 'demo');
  assert.equal(c.components.length, 2);
  assert.equal(c.nets.length, 3);
  assert.equal(c._provenance.source, 'existing-schematic-netlist');

  assert.throws(() => buildCircuit({ name: 'x', components: [{ ref: 'R1' }], nets }), /缺型号/);
});

test('缺 LCSC 只记 provenance，不阻断（交由下游按型号搜）', () => {
  const c = buildCircuit({ name: 'x', components: [{ ref: 'R1', part: 'P', value: 'v' }], nets: [] });
  assert.deepEqual(c._provenance.noLcscRefs, ['R1']);
});

test('自动网名 $1N 与含符号网络名原样保留，不改写用户的电气命名', () => {
  const txt = ['(', '$1N3', 'R1-2 R0603-2 Passive', ')', '(', '+5V', 'J1-1 P-1 Passive', ')'].join('\n');
  const nets = parseNetlistNets(txt);
  assert.deepEqual(nets.map((n) => n.name).sort(), ['$1N3', '+5V']);
});
