import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { options, main, copyAndIsolate, resolveProjectSource, compareNetlists } from '../../../../scripts/from-project.mjs';
import { auditCliSurface } from '../../../../scripts/cli-contract.mjs';

function fixture(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pcb-entry-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const source = path.join(temp, 'source'); fs.mkdirSync(source);
  const manifest = { name: 'source', profile: { boards: { a: { uuid: 'a', title: 'Board1' } },
    schematics: { b: { uuid: 'b', board: 'a' } }, sheets: { c: { uuid: 'c', schematic_uuid: 'b', title: 'Page1' } } } };
  fs.writeFileSync(path.join(source, 'source.eprj3'), JSON.stringify(manifest));
  return { temp, source, manifest };
}
test('已有工程dry-run解析字段一致', () => assert.equal(options(['--dry-run']).dryRun, true));
test('真正dry-run不调用EDA、不复制工程、不创建output/evidence', async t => {
  const { temp, source } = fixture(t), before = fs.readdirSync(temp);
  const r = await main(['--source', source, '--name', 'entry-dry-unique', '--output', path.join(temp, 'out'), '--dry-run']);
  assert.equal(r, 0); assert.deepEqual(fs.readdirSync(temp), before);
  assert.equal(fs.existsSync(path.join(temp, 'out')), false);
});
test('只有原理图、profile没有pcbs字段也能隔离；源清单不变', t => {
  const { temp, source } = fixture(t), index = path.join(source, 'source.eprj3'), before = fs.readFileSync(index, 'utf8');
  assert.equal(resolveProjectSource(index).dir, source);
  const copied = copyAndIsolate(source, path.join(temp, 'copy'), 'copy');
  assert.equal(copied.manifest.name, 'copy'); assert.equal(fs.readFileSync(index, 'utf8'), before);
});
test('copyAndIsolate preserves source identities while isolating mixed native document IDs', t => {
  const { temp, source } = fixture(t);
  const board = '33d6f82f11b26cb1', schematic = 'cbddcdb175ab4b56a0ab49ca4dbf6ac0';
  const page = '86bacb9be3ff4bd7826bf263bfdf0ea0';
  const library = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', footprint = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const component = { id: 'component-1', uniqueId: 'source-component', libraryUuid: library,
    Footprint: footprint, pins: [{ pinId: 'pin-1', number: 'S1', net: 'USB_D+' }] };
  const manifest = { name: 'source', default_sheet: page, config: `{"type":"DOCHEAD"}||{"docType":"BOARD","uuid":"${board}"}|`,
    profile: { boards: { [board]: { uuid: board, title: 'Board1' } },
      schematics: { [schematic]: { uuid: schematic, board, name: 'Main' } },
      sheets: { [page]: { uuid: page, schematic_uuid: schematic, title: 'P1' } }, pcbs: {} } };
  const sheet = `{"type":"DOCHEAD"}||${JSON.stringify({ docType: 'SCH_PAGE', uuid: page, schematic_uuid: schematic })}|\n`
    + `{"type":"COMPONENT","id":"component-1"}||${JSON.stringify(component)}|\n`
    + `{"type":"DOCHEAD"}||${JSON.stringify({ docType: 'FOOTPRINT', uuid: footprint })}|\n`;
  const config = `{"type":"DOCHEAD"}||${JSON.stringify({ docType: 'SCH', uuid: schematic })}|\n`;
  const sourceFiles = { 'source.eprj3': JSON.stringify(manifest),
    'sch/Main/P1.esch2': sheet, 'sch/Main/Main.ecfg': config };
  for (const [relative, content] of Object.entries(sourceFiles)) {
    const file = path.join(source, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  const target = path.join(temp, 'copy-mixed'), first = copyAndIsolate(source, target, 'copy-mixed');
  const copiedPage = Object.keys(first.manifest.profile.sheets)[0];
  const copiedSchematic = Object.keys(first.manifest.profile.schematics)[0];
  const copiedBoard = Object.keys(first.manifest.profile.boards)[0];
  assert.notEqual(copiedPage, page);
  assert.notEqual(copiedSchematic, schematic);
  assert.notEqual(copiedBoard, board);
  assert.equal(first.manifest.profile.sheets[copiedPage].schematic_uuid, copiedSchematic);
  assert.equal(first.manifest.profile.schematics[copiedSchematic].board, copiedBoard);
  const copiedSheet = fs.readFileSync(path.join(target, 'sch/Main/P1.esch2'), 'utf8');
  assert.equal(copiedSheet, sheet.replaceAll(page, copiedPage).replaceAll(schematic, copiedSchematic));
  assert.equal(fs.readFileSync(path.join(target, 'sch/Main/Main.ecfg'), 'utf8'), config.replaceAll(schematic, copiedSchematic));
  const nextTarget = path.join(temp, 'copy-mixed-next'), second = copyAndIsolate(target, nextTarget, 'copy-mixed-next');
  const secondPage = Object.keys(second.manifest.profile.sheets)[0];
  assert.notEqual(secondPage, copiedPage);
  assert.ok(fs.readFileSync(path.join(nextTarget, 'sch/Main/P1.esch2'), 'utf8').includes(JSON.stringify(component)));
  for (const [relative, content] of Object.entries(sourceFiles)) {
    assert.equal(fs.readFileSync(path.join(source, relative), 'utf8'), content);
  }
});
test('拒绝把副本复制进源工程，避免递归复制/污染', t => {
  const { source } = fixture(t);
  assert.throws(() => copyAndIsolate(source, path.join(source, 'copy'), 'copy'), /源工程内/);
});
test('旧工程导出的Gerber等不能混入本轮交付，源文件仍保留', t => {
  const { temp, source } = fixture(t);
  fs.mkdirSync(path.join(source,'exports')); fs.writeFileSync(path.join(source,'exports','gerber.zip'),'stale');
  const target = path.join(temp,'fresh'); copyAndIsolate(source,target,'fresh');
  assert.equal(fs.existsSync(path.join(target,'exports','gerber.zip')),false);
  assert.equal(fs.readFileSync(path.join(source,'exports','gerber.zip'),'utf8'),'stale');
});

test('old native checkpoints in reports cannot override the isolated working document', t => {
  const { temp, source, manifest } = fixture(t);
  manifest.profile.pcbs = { d: { uuid: 'd', title: 'PCB1', board: 'a' } };
  fs.writeFileSync(path.join(source, 'source.eprj3'), JSON.stringify(manifest));
  for (const dir of ['pcb', 'reports', 'attachments']) fs.mkdirSync(path.join(source, dir));
  const main = '{"type":"DOCHEAD"}||{"docType":"PCB","uuid":"d"}|\n';
  fs.writeFileSync(path.join(source, 'pcb', 'PCB1.epcb2'), main);
  fs.writeFileSync(path.join(source, 'reports', 'checkpoint.epcb2'), main + 'old-routing-checkpoint');
  fs.writeFileSync(path.join(source, 'reports', 'receipt.json'), '{"status":"OLD_RESULT"}');
  fs.writeFileSync(path.join(source, 'attachments', 'requirements.txt'), 'original mechanical requirements');
  const before = fs.readFileSync(path.join(source, 'reports', 'checkpoint.epcb2'), 'utf8');
  const target = path.join(temp, 'isolated'), copied = copyAndIsolate(source, target, 'isolated');
  assert.equal(fs.existsSync(path.join(target, 'reports')), false);
  assert.ok(fs.existsSync(path.join(target, 'pcb', 'PCB1.epcb2')));
  assert.equal(fs.readFileSync(path.join(target, 'attachments', 'requirements.txt'), 'utf8'), 'original mechanical requirements');
  assert.equal(fs.readFileSync(path.join(source, 'reports', 'checkpoint.epcb2'), 'utf8'), before);
  assert.deepEqual(copied.excludedArtifacts.map(item => item.path).sort(), ['reports/checkpoint.epcb2', 'reports/receipt.json']);
  assert.ok(copied.excludedArtifacts.every(item => /^[a-f0-9]{64}$/.test(item.sha256)));
});
test('独立网表比对同时拒绝多脚/少脚、短接和命名电源冲突', () => {
  const a = [{ name: 'GND', pins: ['R1.1', 'R2.1'] }, { name: 'VCC', pins: ['R1.2', 'R2.2'] }];
  assert.equal(compareNetlists(a, a).ok, true);
  assert.equal(compareNetlists(a, [{ name: 'GND', pins: ['R1.1'] }, a[1]]).ok, false);
  assert.equal(compareNetlists(a, [{ name: 'GND', pins: a.flatMap(n => n.pins) }]).ok, false);
  assert.equal(compareNetlists(a, [{ ...a[0], name: 'VSS' }, a[1]]).ok, false);
  assert.equal(compareNetlists(a, [{ ...a[0], name: '$1N9' }, a[1]]).ok, false, '显式地网不能被自动网名代替');
  assert.throws(() => compareNetlists(a, [a[0], a[0]]), /重复归属/);
});
test('自动网名可变化，但连接分组必须一致', () => {
  const a = [{ name: '$1N3', pins: ['R1.1', 'R2.1'] }], b = [{ name: '$1N9', pins: ['R2.1', 'R1.1'] }];
  assert.equal(compareNetlists(a, b).ok, true);
});
test('缺CLI实现明确未验证且CLI退出非零，不能被run-all当通过', () => {
  assert.equal(auditCliSurface({ exePath: path.join(os.tmpdir(), 'missing-eda', 'eda.exe') }).verdict, 'NOT_VERIFIED');
  const script = new URL('../../../../scripts/cli-contract.mjs', import.meta.url);
  const r = spawnSync(process.execPath, [script.pathname.replace(/^\/(\w:)/, '$1'), '--json'], {
    encoding: 'utf8', env: { ...process.env, LCEDA_EXE: path.join(os.tmpdir(), 'missing-eda', 'eda.exe') }, windowsHide: true });
  assert.equal(r.status, 1); assert.equal(JSON.parse(r.stdout).verdict, 'NOT_VERIFIED');
});
test('数据迁移后设置文件可独立读取，显式工程目录仍优先', t => {
  const { temp } = fixture(t), settings = path.join(temp, 'settings.json');
  const expectedRoot = path.join(temp, 'moved-projects');
  fs.writeFileSync(settings, JSON.stringify({ APP_PROJECT_DIR: [expectedRoot] }));
  const module = new URL('../../workflow/config.mjs', import.meta.url).href;
  const code = `import {projectRoots,edaConfigJson} from ${JSON.stringify(module)}; console.log(JSON.stringify({roots:projectRoots(),settings:edaConfigJson}));`;
  const env = { ...process.env, LCEDA_CONFIG_JSON: settings, LCEDA_DATA_DIR: path.join(temp,'data') }; delete env.LCEDA_PROJECT_DIR;
  const first = spawnSync(process.execPath, ['--input-type=module','-e',code], { env, encoding: 'utf8', windowsHide: true });
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(JSON.parse(first.stdout), { roots: [expectedRoot], settings });
  env.LCEDA_PROJECT_DIR = path.join(temp,'explicit');
  const second = spawnSync(process.execPath, ['--input-type=module','-e',code], { env, encoding: 'utf8', windowsHide: true });
  assert.equal(second.status, 0, second.stderr); assert.deepEqual(JSON.parse(second.stdout).roots, [env.LCEDA_PROJECT_DIR]);
});
