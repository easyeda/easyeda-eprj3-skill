import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {auditFrozenVersion, auditNativeEvolution} from '../../02-pcb-generator/assets/runtime/interactive/source-evolution.mjs';
import {projectFiles} from '../../02-pcb-generator/assets/runtime/interactive/versions.mjs';
import {sha256} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';

const ids = {boards: ['a'.repeat(16), 'b'.repeat(16)], schematics: ['c'.repeat(16), 'd'.repeat(16)],
  sheets: ['e'.repeat(16), 'f'.repeat(16)], pcbs: ['1'.repeat(16), '2'.repeat(16)]};
const head = (type, id, body) => JSON.stringify({type, id, ticket: 1}) + '||' + JSON.stringify(body) + '|';
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pcb-source-audit-'));
  t.after(() => {
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(root, {recursive: true, force: true});
  });
  const projects = [0, 1].map(index => {
    const dir = path.join(root, 'board-' + index); fs.mkdirSync(dir);
    const manifest = {name: 'board-' + index, profile: {}};
    for (const [group, pair] of Object.entries(ids)) manifest.profile[group] = {[pair[index]]: {uuid: pair[index], title: group}};
    const project = path.join(dir, manifest.name + '.eprj3');
    fs.writeFileSync(project, JSON.stringify(manifest));
    const pcb = path.join(dir, 'PCB.epcb2');
    const rows = [head('DOCHEAD', '', {uuid: ids.pcbs[index], docType: 'PCB', client: 'save-client', updateTime: 100}),
      head('META', 'meta', {board: ids.boards[index], thickness: 1.6}),
      head('LAYER', 'layer', {layerId: 1, layerType: 'TOP', use: true}),
      head('COMPONENT', 'component', {x: 100, y: 200, angle: 0, layerId: 1}),
      head('ATTR', 'attr', {parentId: 'component', key: 'Designator', value: 'IC1'}),
      head('PAD_NET', '["PAD_NET","component","PAD","pad"]', {padNet: 'GND'})];
    if (index) rows.push(head('LINE', 'wire', {netName: 'GND', layerId: 1, width: 8, startX: 100, startY: 200, endX: 100, endY: 250}),
      head('VIA', 'via', {netName: 'GND', centerX: 100, centerY: 250, holeDiameter: 12, viaDiameter: 24}),
      head('POUR', 'pour', {netName: 'GND', layerId: 1, path: [[0, 0, 'L', 200, 0, 200, 300, 0, 0]]}),
      head('POURED', '["POURED","pour"]', {pourFill: []}));
    rows.push(head('DOCHEAD', '', {uuid: '3'.repeat(16), docType: 'FOOTPRINT', client: 'save-client', updateTime: 100}),
      head('PAD', 'pad', {num: '1', centerX: 0, centerY: 0, defaultPad: {width: 20, height: 20}, connectMode: null}),
      head('POLY', 'mechanical-slot', {layerId: 11, path: [0, 0, 'L', 20, 0]}));
    fs.writeFileSync(pcb, rows.join('\n'));
    fs.writeFileSync(path.join(dir, 'sheet.esch2'), head('DOCHEAD', '', {uuid: ids.sheets[index], docType: 'SCH'})
      + '\n' + head('WIRE', 'schematic-wire', {net: 'GND', points: [0, 0, 10, 0]}));
    return {dir, project, pcb};
  });
  const args = {beforeProjectPath: projects[0].project, afterProjectPath: projects[1].project};
  const rewrite = (file, change) => fs.writeFileSync(file, fs.readFileSync(file, 'utf8').split('\n').map(line => {
    const split = line.indexOf('||'), h = JSON.parse(line.slice(0, split)), b = JSON.parse(line.slice(split + 2, -1));
    change(h, b); return JSON.stringify(h) + '||' + JSON.stringify(b) + '|';
  }).join('\n'));
  const freeze = () => {
    const p = projects[1], file = path.join(p.dir, 'version-manifest.json');
    fs.writeFileSync(file, JSON.stringify({dir: p.dir, projectPath: p.project, files: projectFiles(p.dir)}));
    return {projectPath: p.project, expectedManifestSha256: sha256(fs.readFileSync(file))};
  };
  return {projects, args, rewrite, freeze};
}

test('compares every protected source record and reports only supported routing additions', t => {
  const f = fixture(t), before = f.projects.map(p => projectFiles(p.dir));
  const report = auditNativeEvolution(f.args);
  assert.equal(report.ok, true); assert.equal(report.grantsRecovery, false);
  assert.deepEqual(report.additions, {LINE: 1, VIA: 1, POUR: 1, POURED: 1});
  assert.equal(report.files.reduce((sum, file) => sum + file.preservedRecords, 0), 8);
  assert.deepEqual(f.projects.map(p => projectFiles(p.dir)), before);
});

for (const [label, change] of [
  ['component position', (h, b) => { if (h.type === 'COMPONENT') b.x++; }],
  ['component identity', (h, b) => { if (h.type === 'ATTR') b.value = 'OTHER'; }],
  ['pad geometry', (h, b) => { if (h.type === 'PAD') b.defaultPad.width++; }],
  ['pad thermal fields', (h, b) => { if (h.type === 'PAD') b.connectMode = 'DIRECT'; }],
  ['pad net', (h, b) => { if (h.type === 'PAD_NET') b.padNet = 'OTHER'; }],
  ['mechanical slot', (h, b) => { if (h.type === 'POLY') b.path[0]++; }],
  ['stackup', (h, b) => { if (h.type === 'META') b.thickness = 0.8; }],
  ['active layers', (h, b) => { if (h.type === 'LAYER') b.use = false; }],
  ['document UUID', (h, b) => { if (h.type === 'DOCHEAD' && b.docType === 'FOOTPRINT') b.uuid = '4'.repeat(16); }],
  ['unknown copper net', (h, b) => { if (h.type === 'LINE') b.netName = 'OTHER'; }],
  ['inactive copper layer', (h, b) => { if (h.type === 'POUR') b.layerId = 15; }],
  ['orphan pour cache', (h) => { if (h.type === 'POURED') h.id = '["POURED","missing"]'; }],
  ['unknown header semantics', (h) => { if (h.type === 'LINE') h.deleted = true; }],
]) test('rejects changed ' + label, t => {
  const f = fixture(t); f.rewrite(f.projects[1].pcb, change);
  assert.throws(() => auditNativeEvolution(f.args));
});

test('rejects protected schematic changes and unexpected native files', t => {
  const f = fixture(t), file = path.join(f.projects[1].dir, 'sheet.esch2');
  f.rewrite(file, (h, b) => { if (h.type === 'WIRE') b.points[0]++; });
  assert.throws(() => auditNativeEvolution(f.args), /Protected native record/);
  fs.writeFileSync(path.join(f.projects[1].dir, 'extra.esch2'), 'extra');
  assert.throws(() => auditNativeEvolution(f.args), /inventory/);
});

test('rejects removed records, unsupported additions and a routed layout source', t => {
  const f = fixture(t), file = f.projects[1].pcb, text = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, text.split('\n').filter(line => JSON.parse(line.slice(0, line.indexOf('||'))).type !== 'COMPONENT').join('\n'));
  assert.throws(() => auditNativeEvolution(f.args), /Protected native record/);
  fs.writeFileSync(file, text + '\n' + head('FILL', 'unknown-fill', {netName: 'GND', layerId: 1}));
  assert.throws(() => auditNativeEvolution(f.args), /Unsupported native addition/);
  fs.writeFileSync(file, text);
  fs.appendFileSync(f.projects[0].pcb, '\n' + head('DOCHEAD', '', {uuid: '5'.repeat(16), docType: 'PCB'}) + '\n' + head('LINE', 'old', {}));
  assert.throws(() => auditNativeEvolution(f.args));
});

test('permits only enumerated metadata transitions with exact occurrence counts', t => {
  const f = fixture(t);
  f.rewrite(f.projects[1].pcb, (h, b) => { if (h.type === 'DOCHEAD') b.client = 'new-client'; });
  assert.throws(() => auditNativeEvolution(f.args), /Protected document metadata/);
  const rule = {scope: 'document-meta', file: 'PCB.epcb2', field: 'client', before: 'save-client', after: 'new-client', count: 2};
  assert.equal(auditNativeEvolution({...f.args, transitions: [rule]}).ok, true);
  assert.throws(() => auditNativeEvolution({...f.args, transitions: [{...rule, count: 1}]}), /count differs/);
  assert.throws(() => auditNativeEvolution({...f.args, transitions: [{...rule, field: 'uuid'}]}), /Unapproved/);
});

test('rejects arbitrary index changes and metadata exemptions', t => {
  const f = fixture(t), file = f.projects[1].project, manifest = JSON.parse(fs.readFileSync(file));
  manifest.profile.pcbs[ids.pcbs[1]].title = 'renamed'; fs.writeFileSync(file, JSON.stringify(manifest));
  assert.throws(() => auditNativeEvolution(f.args), /document label/);
  assert.throws(() => auditNativeEvolution({...f.args, transitions: [{scope: 'index', file: '@index', field: 'name', before: 'a', after: 'b', count: 1}]}));
});

test('accepts absent DOCHEAD tickets but protects header identity and saved bodies', t => {
  const f = fixture(t);
  for (const project of f.projects) f.rewrite(project.pcb, h => { if (h.type === 'DOCHEAD') delete h.ticket; });
  assert.equal(auditNativeEvolution(f.args).ok, true);
  f.rewrite(f.projects[1].pcb, (h, b) => { if (h.type === 'COMPONENT') b.attrs = {Designator: 'hidden-original'}; });
  assert.throws(() => auditNativeEvolution(f.args), /Protected native record/);
});

test('rejects changed DOCHEAD identity or absent primitive tickets', t => {
  const f = fixture(t), original = fs.readFileSync(f.projects[1].pcb);
  f.rewrite(f.projects[1].pcb, h => { if (h.type === 'DOCHEAD') h.id = 'other'; });
  assert.throws(() => auditNativeEvolution(f.args), /Protected document header/);
  fs.writeFileSync(f.projects[1].pcb, original);
  f.rewrite(f.projects[1].pcb, h => { if (h.type === 'LINE') delete h.ticket; });
  assert.throws(() => auditNativeEvolution(f.args), /Unknown native record header/);
});

test('authenticates exact frozen inventories without modifying the archive', t => {
  const f = fixture(t), args = f.freeze(), before = projectFiles(f.projects[1].dir);
  const result = auditFrozenVersion(args);
  assert.equal(result.ok, true); assert.equal(result.grantsRecovery, false);
  assert.deepEqual(projectFiles(f.projects[1].dir), before);
  assert.throws(() => auditFrozenVersion({...args, expectedManifestSha256: '0'.repeat(64)}), /hash differs/);
});

test('reports stale review evidence without exempting it or promoting recovery', t => {
  const f = fixture(t), file = path.join(f.projects[1].dir, 'layout-review.json');
  fs.writeFileSync(file, '{}'); const args = f.freeze(); fs.writeFileSync(file, '{"changed":true}');
  const result = auditFrozenVersion(args);
  assert.equal(result.ok, false); assert.equal(result.nativeFilesIntact, true);
  assert.deepEqual(result.mismatches.map(item => item.path), ['layout-review.json']);
  assert.equal(result.grantsRecovery, false);
});

test('detects native tampering, missing files and extra native files', t => {
  const f = fixture(t), args = f.freeze();
  fs.appendFileSync(f.projects[1].pcb, '\n');
  fs.unlinkSync(path.join(f.projects[1].dir, 'sheet.esch2'));
  fs.writeFileSync(path.join(f.projects[1].dir, 'extra.epcb2'), 'extra');
  const result = auditFrozenVersion(args);
  assert.equal(result.ok, false); assert.equal(result.nativeFilesIntact, false);
  assert.deepEqual(new Set(result.mismatches.map(item => item.kind)), new Set(['changed', 'extra', 'missing']));
});
