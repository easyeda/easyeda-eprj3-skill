import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const sourceUrl = file => new URL(file === 'agent-import.js' ? '../../interactive/code/' + file : '../../workflow/code/' + file, import.meta.url);
const plain = value => JSON.parse(JSON.stringify(value));
async function execute(file, eda, args = {}) {
  const source = fs.readFileSync(sourceUrl(file), 'utf8');
  return vm.runInNewContext('(async function(){\n' + source + '\n})()', {
    eda, __CLI__: { args }, setTimeout: callback => { callback(); return 0; }, Blob,
  });
}
const schematic = () => ({ itemType: 'Schematic', uuid: 'sch', name: 'Logic', page: [
  { uuid: 'page-a', name: 'A' }, { uuid: 'page-b', name: 'B' },
] });
const board = pcb => ({ itemType: 'Board', name: 'Board1', schematic: schematic(), pcb: pcb ? { uuid: pcb } : null });
const project = data => ({ uuid: 'project', friendlyName: 'Input', data });
function netlistModel(data) {
  const writes = [];
  return { writes, eda: {
    dmt_Project: { getCurrentProjectInfo: async () => project(data) },
    dmt_EditorControl: { openDocument: async uuid => { writes.push(['focus', uuid]); } },
    sch_Document: { save: async () => { writes.push(['save']); return true; } },
    sch_ManufactureData: { getNetlistFile: async (_, type) => ({ text: async () => type }) },
    sys_FileSystem: { saveFileToFileSystem: async () => true },
    sch_PrimitiveComponent: { getAll: async () => [] },
  } };
}

for (const layout of ['board', 'unbound']) test('netlist accepts one ' + layout + ' schematic after identity-only loading', async () => {
  const model = netlistModel([layout === 'board' ? board() : schematic()]);
  const loaded = model.eda.dmt_Project.getCurrentProjectInfo;
  let reads = 0;
  model.eda.dmt_Project.getCurrentProjectInfo = async () => ++reads < 3 ? project([]) : loaded();
  const result = await execute('from-project-netlist.js', model.eda, { exportDir: '/exports' });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.pageCount, 2);
  assert.equal(result.schematicUuid, 'sch');
  assert.equal(result.projectUuid, 'project');
  assert.deepEqual(plain(result.pageTitles), ['A', 'B']);
  assert.deepEqual(model.writes, [['focus', 'page-a'], ['save']]);
});

for (const duplicate of [false, true]) test('netlist rejects ' + (duplicate ? 'duplicate' : 'multiple') + ' schematic identities before opening', async () => {
  const another = { ...schematic(), uuid: duplicate ? 'sch' : 'other' };
  const model = netlistModel([board(), another]);
  const result = await execute('from-project-netlist.js', model.eda, { exportDir: '/exports' });
  assert.notEqual(result.ok, true);
  assert.match(result.error, /多个原理图/);
  assert.deepEqual(model.writes, []);
});

test('netlist identity without schematic pages remains unverified', async () => {
  const model = netlistModel([{ ...schematic(), page: [] }]);
  const result = await execute('from-project-netlist.js', model.eda, { exportDir: '/exports' });
  assert.match(result.error, /结构未就绪/);
  assert.deepEqual(model.writes, []);
});

function lifecycleModel(data) {
  const mutations = [];
  return { mutations, eda: {
    dmt_Project: { getCurrentProjectInfo: async () => project(data) },
    dmt_EditorControl: { openDocument: async uuid => { mutations.push(['focus', uuid]); } },
    dmt_Pcb: { createPcb: async name => { mutations.push(['create', name]); return 'pcb'; } },
    dmt_Board: { createBoard: async () => { mutations.push(['board']); return 'Extra'; } },
    pcb_Document: { importChanges: async () => { mutations.push(['import']); return true; } },
  } };
}

for (const file of ['from-project-prepare.js', 'agent-import.js']) {
  test(file + ' identifies an unbound schematic and stops before mutations', async () => {
    const model = lifecycleModel([schematic()]);
    const result = await execute(file, model.eda, { schematicUuid: 'sch', boardName: 'Board1' });
    assert.equal(result.ok, false);
    assert.match(result.error, /尚未关联Board/);
    assert.deepEqual(model.mutations, []);
  });
  test(file + ' rejects multiple and duplicate schematic entries', async () => {
    for (const uuid of ['other', 'sch']) {
      const model = lifecycleModel([board('pcb'), { ...schematic(), uuid }]);
      const result = await execute(file, model.eda, { schematicUuid: 'sch' });
      assert.equal(result.ok, false);
      assert.match(result.error, /多个原理图/);
      assert.deepEqual(model.mutations, []);
    }
  });
  test(file + ' checks project identity again after focusing', async () => {
    const data = [board(file === 'agent-import.js' ? 'pcb' : undefined)];
    const model = lifecycleModel(data);
    let reads = 0;
    model.eda.dmt_Project.getCurrentProjectInfo = async () => ({ ...project(data), uuid: ++reads === 1 ? 'project' : 'wrong' });
    const result = await execute(file, model.eda, { schematicUuid: 'sch' });
    assert.equal(result.ok, false);
    assert.deepEqual(model.mutations, [['focus', file === 'agent-import.js' ? 'pcb' : 'page-a']]);
  });
}

test('prepare does not create a PCB when the Board name is unknown', async () => {
  const entry = board(); delete entry.name;
  const model = lifecycleModel([entry]);
  const result = await execute('from-project-prepare.js', model.eda, { schematicUuid: 'sch' });
  assert.equal(result.ok, false);
  assert.match(result.error, /Board名称不可读/);
  assert.deepEqual(model.mutations, [['focus', 'page-a']]);
});

test('prepare creates once and accepts only readback under the same schematic and project', async () => {
  const model = lifecycleModel([board()]);
  let created = false, after = 0;
  model.eda.dmt_Pcb.createPcb = async name => { model.mutations.push(['create', name]); created = true; return 'pcb'; };
  model.eda.dmt_Project.getCurrentProjectInfo = async () => project([board(created && ++after > 2 ? 'pcb' : undefined)]);
  const result = await execute('from-project-prepare.js', model.eda, { schematicUuid: 'sch' });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.pcbUuid, 'pcb');
  assert.deepEqual(model.mutations, [['focus', 'page-a'], ['create', 'Board1']]);
});
