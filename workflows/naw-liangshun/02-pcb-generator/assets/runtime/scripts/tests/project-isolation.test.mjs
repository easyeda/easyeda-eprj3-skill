import test from 'node:test';
import assert from 'node:assert/strict';
import { isolateProjectDocuments } from '../p2-lib.mjs';

const board = '1111111111111111', schematic = '2222222222222222', page = '3333333333333333', pcb = '4444444444444444';
const source = { name: 'source', profile: {
  boards: { [board]: { uuid: board } },
  schematics: { [schematic]: { uuid: schematic, board } },
  sheets: { [page]: { uuid: page, schematic_uuid: schematic } },
  pcbs: { [pcb]: { uuid: pcb, board } },
} };

test('副本文档和配置引用同步改写，源清单不变', () => {
  const before = JSON.stringify(source);
  const { manifest, remap, ids } = isolateProjectDocuments(source, 'candidate');
  assert.equal(JSON.stringify(source), before);
  assert.equal(manifest.profile.sheets[ids[page]].schematic_uuid, ids[schematic]);
  assert.equal(manifest.profile.pcbs[ids[pcb]].board, ids[board]);
  const config = JSON.stringify({ uuid: schematic, board });
  assert.deepEqual(JSON.parse(remap(config)), { uuid: ids[schematic], board: ids[board] });
});

test('独立副本不能改变库标识、器件身份和网络', () => {
  const { remap } = isolateProjectDocuments(source, 'candidate');
  const native = JSON.stringify({ Symbol: 'aaaaaaaaaaaaaaaa', Device: board + board,
    uniqueId: 'gge21', net: 'SOC_USB0+', pageUuid: page });
  const actual = JSON.parse(remap(native));
  assert.equal(actual.Symbol, 'aaaaaaaaaaaaaaaa');
  assert.equal(actual.Device, board + board);
  assert.equal(actual.uniqueId, 'gge21');
  assert.equal(actual.net, 'SOC_USB0+');
  assert.notEqual(actual.pageUuid, page);
});

test('同名两跑标识确定，不同工程文档标识互不共享', () => {
  const a = isolateProjectDocuments(source, 'candidate');
  const again = isolateProjectDocuments(source, 'candidate');
  const other = isolateProjectDocuments(source, 'other');
  assert.deepEqual(a.manifest, again.manifest);
  assert.ok(Object.keys(a.ids).every(id => a.ids[id] !== id && a.ids[id] !== other.ids[id]));
});

test('源清单的默认页不存在时，副本必须改指实际页面', () => {
  const { manifest } = isolateProjectDocuments({ ...source, default_sheet: 'deadbeefdeadbeef',
    config: { defaultSheet: 'deadbeefdeadbeef' } }, 'candidate');
  assert.ok(manifest.profile.sheets[manifest.default_sheet]);
  assert.equal(manifest.config.defaultSheet, manifest.default_sheet);
});

test('原生记录字符串配置保持格式且只隔离文档身份', () => {
  const config = `{"type":"DOCHEAD"}||{"docType":"BOARD","uuid":"${board}"}|\n{"type":"META"}||{"title":"source board"}|`;
  const input = { ...source, default_sheet: '', config };
  const { manifest, ids } = isolateProjectDocuments(input, 'native-config');
  assert.equal(typeof manifest.config, 'string');
  assert.equal(manifest.config, config.replace(board, ids[board]));
  assert.ok(manifest.profile.sheets[manifest.default_sheet]);
  assert.equal(input.config, config);
  assert.equal(input.default_sheet, '');
});

test('32-character document IDs are isolated together with their native references', () => {
  const board32 = '33d6f82f11b26cb133d6f82f11b26cb1';
  const schematic32 = 'cbddcdb175ab4b56a0ab49ca4dbf6ac0';
  const page32 = '86bacb9be3ff4bd7826bf263bfdf0ea0';
  const pcb32 = '928fc507f9e24e41bb72b5060729bd67';
  const input = { name: 'source', default_sheet: page32, profile: {
    boards: { [board32]: { uuid: board32 } },
    schematics: { [schematic32]: { uuid: schematic32, board: board32 } },
    sheets: { [page32]: { uuid: page32, schematic_uuid: schematic32 } },
    pcbs: { [pcb32]: { uuid: pcb32, board: board32 } },
  }, config: `{"type":"DOCHEAD"}||{"docType":"BOARD","uuid":"${board32}"}|` };
  const before = structuredClone(input);
  const { manifest, remap, ids } = isolateProjectDocuments(input, 'project-32');
  for (const [kind, id] of [['boards', board32], ['schematics', schematic32], ['sheets', page32], ['pcbs', pcb32]]) {
    assert.equal(manifest.profile[kind][id], undefined, `${kind} retains the source document ID`);
    assert.equal(manifest.profile[kind][ids[id]].uuid, ids[id]);
  }
  assert.equal(manifest.profile.schematics[ids[schematic32]].board, ids[board32]);
  assert.equal(manifest.profile.sheets[ids[page32]].schematic_uuid, ids[schematic32]);
  assert.equal(manifest.profile.pcbs[ids[pcb32]].board, ids[board32]);
  assert.equal(manifest.default_sheet, ids[page32]);
  assert.equal(manifest.config, input.config.replace(board32, ids[board32]));
  const native = `{"type":"DOCHEAD"}||{"docType":"SCH_PAGE","uuid":"${page32}","schematic_uuid":"${schematic32}"}|`;
  assert.equal(remap(native), native.replace(page32, ids[page32]).replace(schematic32, ids[schematic32]));
  assert.deepEqual(input, before);
  const next = isolateProjectDocuments(manifest, 'project-32-next');
  for (const id of Object.values(ids)) assert.notEqual(next.ids[id], id);
  assert.equal(next.manifest.profile.sheets[next.ids[ids[page32]]].schematic_uuid, next.ids[ids[schematic32]]);
});

test('mixed 16/32-character document IDs do not rewrite library, footprint, component or pin identity', () => {
  const board16 = '1111111111111111', schematic32 = board16 + '2222222222222222';
  const page32 = '33333333333333334444444444444444';
  const input = { name: 'mixed', default_sheet: page32, profile: {
    boards: { [board16]: { uuid: board16 } },
    schematics: { [schematic32]: { uuid: schematic32, board: board16 } },
    sheets: { [page32]: { uuid: page32, schematic_uuid: schematic32 } },
    pcbs: {},
  } };
  const { manifest, remap, ids } = isolateProjectDocuments(input, 'mixed-copy');
  assert.equal(manifest.profile.schematics[ids[schematic32]].board, ids[board16]);
  assert.equal(manifest.profile.sheets[ids[page32]].schematic_uuid, ids[schematic32]);
  const identity = { libraryUuid: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    Symbol: 'bbbbbbbbbbbbbbbb', Device: board16 + board16,
    Footprint: 'cccccccccccccccccccccccccccccccc', uniqueId: 'component-7',
    pins: [{ pinId: 'dddddddddddddddddddddddddddddddd', number: 'S1', net: 'USB_D+' }],
    pageUuid: page32, schematicUuid: schematic32, boardUuid: board16 };
  assert.deepEqual(JSON.parse(remap(JSON.stringify(identity))), {
    ...identity, pageUuid: ids[page32], schematicUuid: ids[schematic32], boardUuid: ids[board16],
  });
});
