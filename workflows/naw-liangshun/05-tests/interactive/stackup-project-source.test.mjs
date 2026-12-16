import test from 'node:test';
import assert from 'node:assert/strict';
import { planStackupThickness } from '../../02-pcb-generator/assets/runtime/interactive/stackup-source.mjs';
import { planStackupProjectSource } from '../../02-pcb-generator/assets/runtime/interactive/stackup-project-source.mjs';

const record = (type, id, body) => JSON.stringify({ type, id, ticket: 1 }) + '||' + JSON.stringify(body) + '|\r\n';
function fixture() {
  const definitions = [[1, 'TOP', 'copper', 1.4], [361, 'SUBSTRATE', 'dielectric', 59.4], [2, 'BOTTOM', 'copper', 1.4]];
  const layers = definitions.map(([layerId, layerType, kind, thickness], zIndex) => ({ layerId, layerName: layerType,
    layerType, kind, thickness, material: kind === 'dielectric' ? 'FR4' : null, permittivity: null,
    lossTangent: null, isKeepIsland: true, zIndex }));
  let pcb = record('DOCHEAD', 'doc', { docType: 'PCB', uuid: 'pcb-a' });
  for (const { layerId, layerName, layerType, kind: _kind, ...body } of layers) {
    pcb += record('LAYER', JSON.stringify(['LAYER', layerId]), { layerId, layerType, layerName });
    pcb += record('LAYER_PHYS', JSON.stringify(['LAYER_PHYS', layerId]), body);
  }
  pcb += record('COMPONENT', 'component-a', { x: 100, y: 200, layerId: 1, angle: 90 });
  pcb += record('PAD', 'pad-a', { parentId: 'component-a', net: 'GND' });
  const nativeStackup = { unit: 'mil', layers, totalThickness: 62.2 };
  const target = { unit: 'mil', basis: 'all-physical-layers', totalThickness: 31.5, copperLayers: 2,
    reason: 'Independent project thickness', layers: layers.map(layer => ({ layerId: layer.layerId,
      thickness: layer.kind === 'dielectric' ? 28.7 : layer.thickness })) };
  const plan = planStackupThickness({ source: pcb, projectUuid: 'project-a', pcbUuid: 'pcb-a', nativeStackup, target });
  const footprint = record('DOCHEAD', 'doc', { docType: 'FOOTPRINT', uuid: 'footprint-a' })
    + record('LAYER_PHYS', JSON.stringify(['LAYER_PHYS', 361]), { thickness: 59.4 });
  const config = record('DOCHEAD', 'doc', { docType: 'CONFIG', uuid: 'CONFIG' })
    + record('META', 'META', { boards: { b: { pcb: 'pcb-a' } } });
  return { pcb, footprint, config, plan, projectSource: footprint + '\r\n' + pcb + config };
}

test('public-import source plan changes only the bound PCB dielectric and preserves every other byte', () => {
  const input = fixture(), result = planStackupProjectSource(input);
  assert.equal(result.status, 'PLANNED_FOR_PUBLIC_IMPORT');
  assert.equal(result.changes.length, 1);
  assert.equal(result.changes[0].layerId, 361);
  assert.equal(result.changes[0].afterMil, 28.7);
  assert.ok(result.afterProjectSource.startsWith(input.footprint + '\r\n'));
  assert.ok(result.afterProjectSource.endsWith(input.config));
  const before = input.projectSource.split('\n'), after = result.afterProjectSource.split('\n');
  assert.deepEqual(before.map((line, index) => line !== after[index] ? index + 1 : null).filter(Boolean),
    result.changes.map(change => change.line));
  assert.equal(result.protection.filter(document => document.whollyUnchanged).length, 2);
  assert.equal(input.plan.expected.source, input.pcb);
});

test('project-source adapter preserves LF records and an unterminated final record', () => {
  const input = fixture();
  input.projectSource = input.projectSource.replace(/\r\n/g, '\n').trimEnd().slice(0, -1);
  const result = planStackupProjectSource(input);
  assert.ok(!result.afterProjectSource.includes('\r'));
  assert.equal(result.afterProjectSource.slice(-1), '}');
});

test('unchanged exported physical metadata is retained for strict native verification without invented conversion', () => {
  const input = fixture();
  input.projectSource = input.projectSource.replace('"permittivity":null', '"permittivity":0');
  const result = planStackupProjectSource(input);
  assert.deepEqual(result.metadataReadbackRequired, [{ layerId: 1, field: 'permittivity', exportedValue: 0, nativeValue: null }]);
  assert.ok(result.pendingChecks.includes('ALL_NATIVE_PHYSICAL_METADATA'));
  assert.ok(result.afterProjectSource.includes('"permittivity":0'));
});

for (const [name, change, expected] of [
  ['wrong PCB binding', input => input.projectSource = input.footprint + input.config, /one bound PCB/],
  ['duplicate bound PCB', input => input.projectSource += input.pcb, /Duplicate exported document/],
  ['duplicate physical layer', input => input.projectSource = input.projectSource.replace(input.config,
    record('LAYER_PHYS', JSON.stringify(['LAYER_PHYS', 361]), { thickness: 59.4 }) + input.config), /Ambiguous exported source/],
  ['stale thickness', input => input.projectSource = input.projectSource.replace(/"thickness":59.4/g, '"thickness":59.5'), /thickness is stale/],
  ['changed material', input => input.projectSource = input.projectSource.replace('"material":"FR4"', '"material":"OTHER"'), /metadata differs/],
  ['changed plan', input => input.plan.changes[0].afterMil = 1, /plan integrity/],
  ['missing layer', input => input.projectSource = input.projectSource.split(/(?<=\n)/).filter(line =>
    !(line.includes('"type":"LAYER_PHYS"') && line.includes('"zIndex":1'))).join(''), /layer set differs/],
  ['orphan record', input => input.projectSource = record('META', 'META', {}) + input.projectSource, /has no document/],
  ['tombstone', input => input.projectSource += '{"type":"PAD","id":"bad"}|||\n', /tombstones/],
  ['malformed intermediate record', input => input.projectSource = input.projectSource.replace('|\r\n', '\r\n'), /Malformed exported/],
]) test('project-source adapter rejects ' + name, () => {
  const input = fixture(); change(input);
  assert.throws(() => planStackupProjectSource(input), expected);
});
