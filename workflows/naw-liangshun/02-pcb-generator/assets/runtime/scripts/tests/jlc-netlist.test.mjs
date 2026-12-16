import test from 'node:test';
import assert from 'node:assert/strict';
import { parseJlcNetlist } from '../../workflow/lib/jlc-netlist.mjs';

const parse = props => parseJlcNetlist({ version: '2.0.0', components: {
  sourceId: { props: { Designator: 'D1', Footprint: 'source-footprint', Device: 'source-device',
    'Supplier Part': 'source-supplier', ...props }, pinInfoMap: { '1': { number: '1', net: 'SIGNAL' } } },
} }).components[0];

test('enet uses fitted manufacturer identity ahead of a shared library template name', () => {
  const component = parse({ DeviceName: 'LED-RED-TEMPLATE', 'Manufacturer Part': 'LED-GREEN-ACTUAL',
    Name: '={Manufacturer Part}', Value: '  ={Manufacturer Part}' });
  assert.equal(component.part, 'LED-GREEN-ACTUAL');
  assert.equal(component.value, 'LED-GREEN-ACTUAL');
  assert.equal(component.lcsc, 'source-supplier');
  assert.equal(component.footprintUuid, 'source-footprint');
  assert.equal(component.deviceUuid, 'source-device');
});

test('enet retains explicit electrical values while selecting manufacturer identity', () => {
  const component = parse({ DeviceName: 'R0603', Name: 'Resistor', 'Manufacturer Part': 'RC0603-A', Value: '10k' });
  assert.equal(component.part, 'RC0603-A');
  assert.equal(component.value, '10k');
});

test('enet skips unresolved and empty metadata without inventing a part', () => {
  assert.equal(parse({ 'Manufacturer Part': '  ? ', DeviceName: 'generic-device', Name: '={Manufacturer Part}' }).value, 'generic-device');
  assert.equal(parse({ 'Manufacturer Part': ' ', DeviceName: '={Name}', Name: '?', FootprintName: 'original-package' }).part, 'original-package');
  assert.throws(() => parse({ 'Manufacturer Part': '={Name}', DeviceName: ' ', Name: '?' }));
});
