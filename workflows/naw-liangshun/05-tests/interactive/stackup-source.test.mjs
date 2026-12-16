import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import {
  STACKUP_SOURCE_CODE, planStackupThickness, bindStackupExecution, resolveStackupWriteDispatch,
  verifyStackupWriterEvidence, verifyStackupThicknessReadback,
} from '../../02-pcb-generator/assets/runtime/interactive/stackup-source.mjs';

const script = fs.readFileSync(STACKUP_SOURCE_CODE, 'utf8');
const copy = value => structuredClone(value);
const record = (type, id, body) => JSON.stringify({ type, id, ticket: 11 }) + '||' + JSON.stringify(body) + '|\r\n';
const editSource = (source, predicate, edit) => source.replace(/[^\n]+/g, raw => {
  const line = raw.replace(/\r$/, ''), at = line.indexOf('||');
  if (at < 0) return raw;
  const terminator = line.endsWith('|') ? '|' : '';
  const bodyText = line.slice(at + 2, terminator ? -1 : undefined);
  const head = JSON.parse(line.slice(0, at)), body = JSON.parse(bodyText);
  if (!predicate(head, body)) return raw;
  edit(head, body);
  return JSON.stringify(head) + '||' + JSON.stringify(body) + terminator + (raw.endsWith('\r') ? '\r' : '');
});
const serialize = source => editSource(source, head => head.type === 'LAYER_PHYS', (_, body) => {
  body.thickness = Math.round(body.thickness * 1000) / 1000;
});
const withoutRecordTerminator = (source, type, { final = false } = {}) => {
  const lines = source.match(/[^\n]*\n|[^\n]+$/g) || [];
  const index = lines.findIndex(raw => {
    const line = raw.replace(/\r?\n$/, ''), split = line.indexOf('||');
    return split > 0 && JSON.parse(line.slice(0, split)).type === type;
  });
  assert.notEqual(index, -1);
  const lastRecord = lines.reduce((last, raw, i) => raw.replace(/\r?\n$/, '').trim() ? i : last, -1);
  if (final) assert.equal(index, lastRecord);
  const raw = lines[index], line = raw.replace(/\r?\n$/, ''), newline = raw.slice(line.length);
  assert.ok(line.endsWith('|'));
  lines[index] = line.slice(0, -1) + (final ? '' : newline);
  return lines.join('');
};

function fixture(precise = true) {
  const definitions = [
    [3, 'Top Silkscreen', 'TOP_SILK', 'other', 0],
    [5, 'Top Mask', 'TOP_SOLDER_MASK', 'other', precise ? .3937007 : .4],
    [1, 'Top', 'TOP', 'copper', precise ? 1.37895245 : 1.4],
    [361, 'Dielectric1', 'SUBSTRATE', 'dielectric', precise ? 59.4488057 : 59.4],
    [2, 'Bottom', 'BOTTOM', 'copper', precise ? 1.37795245 : 1.4],
    [6, 'Bottom Mask', 'BOTTOM_SOLDER_MASK', 'other', precise ? .3937007 : .4],
    [4, 'Bottom Silkscreen', 'BOTTOM_SILK', 'other', 0],
  ];
  const layers = definitions.map(([layerId, layerName, layerType, kind, thickness], index) => ({
    layerId, layerName, layerType, kind, thickness,
    material: kind === 'dielectric' ? 'FR4' : null,
    permittivity: kind === 'dielectric' ? 4.5 : null,
    lossTangent: kind === 'dielectric' ? .02 : null,
    isKeepIsland: true, zIndex: index,
  }));
  let source = record('DOCHEAD', 'doc', { docType: 'PCB', uuid: 'pcb-one', client: 'client-one',
    version: '1', updateTime: 1, editVersion: '4.1.93', user: {} });
  source += '\r\n';
  for (const { layerId, layerName, layerType, kind: _kind, ...physical } of layers) {
    source += record('LAYER', JSON.stringify(['LAYER', layerId]), { layerId, layerName, layerType });
    source += record('LAYER_PHYS', JSON.stringify(['LAYER_PHYS', layerId]), {
      ...physical, thickness: Math.round(physical.thickness * 1000) / 1000,
    });
  }
  source += '{"type":"COMPONENT", "id":"c1", "ticket":11}||{ "x":10,"y":20,"angle":90,"layerId":1 }|\r\n';
  source += record('PAD', 'p1', { parentId: 'c1', net: 'GND', x: 10, y: 20 });
  source += record('LINE', 'l1', { net: 'SIG', x1: 1, y1: 2, x2: 4, y2: 5, width: 6 });
  source += record('RULE', 'r1', { clearance: 6 });
  return { source, projectUuid: 'project-one', pcbUuid: 'pcb-one',
    nativeStackup: { unit: 'mil', layers, totalThickness: layers.reduce((sum, layer) => sum + layer.thickness, 0) } };
}

function targetFor(input, unit = 'mil') {
  const totalMil = .8 / .0254;
  const otherTotal = input.nativeStackup.layers.filter(layer => layer.kind !== 'dielectric')
    .reduce((sum, layer) => sum + layer.thickness, 0);
  const factor = unit === 'mm' ? .0254 : 1;
  return { unit, basis: 'all-physical-layers', totalThickness: totalMil * factor, copperLayers: 2,
    layers: input.nativeStackup.layers.map(layer => ({ layerId: layer.layerId,
      thickness: (layer.kind === 'dielectric' ? totalMil - otherTotal : layer.thickness) * factor })),
    reason: 'Project-specific isolated native nominal-thickness experiment including solder mask' };
}

function planFor(input = fixture(), unit = 'mil') {
  return planStackupThickness({ ...input, target: targetFor(input, unit) });
}

function bound(plan = planFor()) {
  return bindStackupExecution(plan, { taskId: 'isolated-stackup', operationId: 'stackup-one',
    dispatchId: 'dispatch-one', finishedPath: path.resolve('runtime/test-stackup-finished.json') });
}

function mock(payload, options = {}) {
  let source = payload.expected.source, native = copy(payload.expected.nativeStackup);
  if (options.mutateBeforeWrite) source = options.mutateBeforeWrite(source);
  const files = new Map(options.existingReceipt ? [[payload.execution.finishedPath, options.receiptContent ?? 'existing-receipt']] : []);
  const state = { files, setCalls: 0, saveCalls: 0, sourceReads: 0, nativeReads: 0, receiptWrites: 0, projectReads: 0 };
  const project = { uuid: payload.projectUuid, data: [{ pcb: { uuid: payload.pcbUuid } }] };
  const eda = {
    sys_FileSystem: {
      async readFileFromFileSystem(file) {
        if (options.receiptReadThrows && file === payload.execution.finishedPath) throw Error('receipt unreadable');
        if (options.receiptReadMissingThrows && file === payload.execution.finishedPath) {
          const error = Error(`ENOENT: no such file or directory, open '${file}'`);
          error.code = -4058; error.path = file;
          throw error;
        }
        if (options.receiptTextMissingSentinel && file === payload.execution.finishedPath) {
          return new File([JSON.stringify({ success: false, code: -4058,
            message: `ENOENT: no such file or directory, open '${file}'` })], path.basename(file));
        }
        if (options.receiptTextWrongPath && file === payload.execution.finishedPath) {
          const wrongPath = file + '.stale';
          return new File([JSON.stringify({ success: false, code: -4058,
            message: `ENOENT: no such file or directory, open '${wrongPath}'` })], path.basename(file));
        }
        if (options.receiptTextPathFieldConflict && file === payload.execution.finishedPath) {
          const wrongPath = file + '.stale';
          return new File([JSON.stringify({ success: false, code: -4058, path: file,
            message: `ENOENT: no such file or directory, open '${wrongPath}'` })], path.basename(file));
        }
        if (options.receiptTextMalformed && file === payload.execution.finishedPath) {
          return new File(['{not-json'], path.basename(file));
        }
        if (options.receiptTextUnknownError && file === payload.execution.finishedPath) {
          return { text: async () => { throw Error(`EIO: cannot read '${file}'`); } };
        }
        if (file === 'args.json') return new Blob([JSON.stringify(payload)]);
        return files.has(file) ? new Blob([files.get(file)]) : undefined;
      },
      async saveFileToFileSystem(file, blob) {
        state.receiptWrites++;
        if (options.receiptSaveFalse) return false;
        files.set(file, await blob.text()); return true;
      },
    },
    dmt_Project: { async getCurrentProjectInfo() {
      state.projectReads++;
      if (options.wrongProject || (options.focusChanged && state.projectReads > 1)) return { ...project, uuid: 'other' };
      if (options.duplicateBinding) return { ...project, data: [...project.data, ...project.data] };
      return project;
    } },
    dmt_EditorControl: { async openDocument() { return true; } },
    sys_FileManager: {
      async getDocumentSource() {
        state.sourceReads++;
        if (state.setCalls === 0 && options.staleSource) return source + '\r\n';
        return source;
      },
      async setDocumentSource(next) {
        state.setCalls++;
        state.dispatchedSource = next;
        options.writeStarted?.();
        if (options.delayWrite) await options.delayWrite;
        if (options.setThrows) throw Error('native setter failed');
        if (options.setFalse) return false;
        native = copy(payload.expected.nativeStackup);
        for (const change of payload.changes) native.layers.find(layer => layer.layerId === change.layerId).thickness = change.afterMil;
        native.totalThickness = native.layers.reduce((sum, layer) => sum + layer.thickness, 0);
        options.mutateNative?.(native);
        source = serialize(next);
        if (options.mutateSource) source = options.mutateSource(source);
        return true;
      },
    },
    pcb_Document: { async save() {
      state.saveCalls++;
      if (options.saveThrows) throw Error('native save failed');
      return !options.saveFalse;
    } },
    pcb_Layer: {
      async getStackup() {
        state.nativeReads++;
        if (state.setCalls === 0 && options.staleNative) return { ...native, totalThickness: native.totalThickness + 1 };
        return copy(native);
      },
      async getTheNumberOfCopperLayers() { return options.copperCount ?? 2; },
    },
  };
  state.promise = vm.runInNewContext('(async()=>{' + script + '\n})()', {
    __CLI__: { args: copy(options.argsFile ? { __argsFile: 'args.json' } : payload) }, eda, Blob,
  });
  state.readback = () => ({ source, nativeStackup: copy(native) });
  state.receipt = () => JSON.parse(files.get(payload.execution.finishedPath));
  return state;
}

test('stackup host plans explicit mm and mil targets while preserving unrelated bytes', () => {
  for (const unit of ['mm', 'mil']) {
    const input = fixture(), plan = planFor(input, unit);
    assert.equal(plan.expected.copperLayers, 2);
    assert.ok(Math.abs(plan.targetTotalMil * .0254 - .8) < 1e-10);
    const protectedLines = text => text.split('\n').filter(line => !line.includes('"type":"LAYER_PHYS"'));
    assert.deepEqual(protectedLines(plan.afterSource), protectedLines(input.source));
    assert.equal(plan.changes.length, 1);
  }
});

test('planner ignores native precision below source serialization granularity', () => {
  const input = fixture();
  const bottomCopper = input.nativeStackup.layers.find(layer => layer.layerId === 2);
  bottomCopper.thickness = 1.3779999999999997;
  input.nativeStackup.totalThickness = input.nativeStackup.layers.reduce((sum, layer) => sum + layer.thickness, 0);
  const plan = planFor(input);
  assert.equal(plan.targetLayersMil.find(layer => layer.layerId === 2).thickness, 1.3779999999999997);
  assert.deepEqual(plan.changes.map(change => change.layerId), [361]);
  assert.equal(plan.afterSource.includes('"thickness":1.3779999999999997'), false);
});

test('host planner accepts an unterminated final EOF record and preserves it byte-for-byte', () => {
  const input = fixture();
  input.source = withoutRecordTerminator(input.source, 'RULE', { final: true });
  const finalLine = input.source.slice(input.source.lastIndexOf('\n') + 1);
  const plan = planFor(input);
  assert.equal(plan.expected.source, input.source);
  assert.equal(plan.afterSource.slice(plan.afterSource.lastIndexOf('\n') + 1), finalLine);
  assert.ok(finalLine.endsWith('}') && !finalLine.endsWith('|'));
});

test('host planner still rejects a missing terminator on an intermediate record', () => {
  const input = fixture();
  input.source = withoutRecordTerminator(input.source, 'DOCHEAD');
  assert.throws(() => planFor(input), /Invalid source record/);
});

test('host accepts every physical layer but no absent, duplicate or material-altering declaration', () => {
  const input = fixture();
  for (const mutate of [
    target => { delete target.reason; }, target => { target.material = 'OTHER'; },
    target => { target.basis = 'copper-plus-dielectric'; }, target => { target.unit = 'inch'; },
    target => { target.copperLayers = 4; }, target => { target.totalThickness += 1; },
    target => { target.layers.pop(); }, target => { target.layers[1] = copy(target.layers[0]); },
    target => { target.layers[0].layerId = 999; }, target => { target.layers[0].material = 'OTHER'; },
    target => { target.layers[0].thickness = NaN; }, target => { target.layers[0].thickness = -1; },
    target => { target.layers[2].thickness = 0; }, target => { target.layers[3].thickness = Infinity; },
  ]) {
    const target = targetFor(input); mutate(target);
    assert.throws(() => planStackupThickness({ ...input, target }));
  }
});

test('host rejects missing, ambiguous, stale or wrong-document source/native inputs', () => {
  const cases = [
    input => { input.source = ''; }, input => { input.pcbUuid = 'other'; }, input => { input.projectUuid = ''; },
    input => { input.source += record('PAD', 'p1', { x: 3 }); },
    input => { input.source += '{"type":"PAD","id":"gone"}|||\r\n'; },
    input => { input.source = input.source.split('\r\n').filter(line => !line.includes('"type":"LAYER_PHYS"')).join('\r\n'); },
    input => { input.nativeStackup.layers[1] = copy(input.nativeStackup.layers[0]); },
    input => { input.nativeStackup.layers[1].thickness += 1; },
    input => { input.nativeStackup.layers[1].material = 'changed'; },
    input => { input.nativeStackup.totalThickness++; },
    input => { input.nativeStackup.unit = 'mm'; },
  ];
  for (const mutate of cases) {
    const input = fixture(), target = targetFor(input); mutate(input);
    assert.throws(() => planStackupThickness({ ...input, target }));
  }
  const input = fixture();
  input.source += record('LAYER_PHYS', '["LAYER_PHYS", 3]', { ...input.nativeStackup.layers[0] });
  assert.throws(() => planFor(input), /Duplicate physical layer identity/);
});

test('execution binding requires a unique identity and an absolute receipt path', () => {
  const plan = planFor();
  assert.match(bound(plan).execution.requestHash, /^[a-f0-9]{64}$/);
  for (const execution of [
    { taskId: 'a', operationId: 'b', dispatchId: 'c', finishedPath: 'relative.json' },
    { taskId: 'a', operationId: 'b', finishedPath: path.resolve('receipt') },
    { taskId: 'a', operationId: 'b', dispatchId: 'c', finishedPath: path.resolve('receipt'), unknown: true },
  ]) assert.throws(() => bindStackupExecution(plan, execution));
});

test('probe dispatch report uses execution evidence and leaves missing or conflicting evidence unknown', () => {
  assert.deepEqual(resolveStackupWriteDispatch({ value: { writeDispatched: false } }, null), {
    writeDispatched: false, writerReturn: false, completionReceipt: null, hasConflict: false,
  });
  assert.deepEqual(resolveStackupWriteDispatch({ value: { writeDispatched: true } }, { writeDispatched: true }), {
    writeDispatched: true, writerReturn: true, completionReceipt: true, hasConflict: false,
  });
  assert.deepEqual(resolveStackupWriteDispatch({ value: { writeDispatched: false } }, { writeDispatched: true }), {
    writeDispatched: null, writerReturn: false, completionReceipt: true, hasConflict: true,
  });
  assert.deepEqual(resolveStackupWriteDispatch({ error: 'timeout' }, null), {
    writeDispatched: null, writerReturn: null, completionReceipt: null, hasConflict: false,
  });
});

test('writer verification requires positive and matching return, receipt and dispatch evidence', () => {
  const result = { ok: true, value: { ok: true } };
  const execution = { taskId: 'task-a', operationId: 'op-a', dispatchId: 'dispatch-a', requestHash: 'hash-a' };
  const receipt = { ...execution, ok: true, writeDispatched: true };
  const evidence = { writeDispatched: true, hasConflict: false };
  assert.equal(verifyStackupWriterEvidence(result, receipt, evidence, execution), true);
  assert.equal(verifyStackupWriterEvidence(result, receipt, { ...evidence, writeDispatched: null }, execution), false);
  assert.equal(verifyStackupWriterEvidence(result, receipt, { ...evidence, hasConflict: true }, execution), false);
  assert.equal(verifyStackupWriterEvidence(result, { ...receipt, writeDispatched: false }, evidence, execution), false);
  assert.equal(verifyStackupWriterEvidence(result, { ...receipt, operationId: 'wrong-op' }, evidence, execution), false);
  assert.equal(verifyStackupWriterEvidence(result, { ...receipt, requestHash: 'wrong-hash' }, evidence, execution), false);
  assert.equal(verifyStackupWriterEvidence(result, null, evidence, execution), false);
});

test('actual injected writer performs one guarded source call, save, readback and receipt', async () => {
  const payload = bound(), run = mock(payload, { argsFile: true }), result = await run.promise;
  assert.equal(result.ok, true, result.error);
  assert.equal(run.setCalls, 1); assert.equal(run.saveCalls, 1);
  assert.equal(result.requiresPrimitiveReadbackAndColdOpen, true);
  assert.equal(run.receipt().status, 'SOURCE_AND_STACKUP_VERIFIED');
  assert.equal(run.receipt().finished, true);
  assert.equal(run.receipt().requestHash, payload.execution.requestHash);
  assert.equal(verifyStackupThicknessReadback(payload, run.readback()).ok, true);
});

test('injected writer accepts an unterminated final EOF record without normalizing the planned source', async () => {
  const input = fixture();
  input.source = withoutRecordTerminator(input.source, 'RULE', { final: true });
  const payload = bound(planFor(input)), finalLine = payload.afterSource.slice(payload.afterSource.lastIndexOf('\n') + 1);
  assert.ok(finalLine.endsWith('}') && !finalLine.endsWith('|'));
  const run = mock(payload), result = await run.promise;
  assert.equal(result.ok, true, result.error);
  assert.equal(run.setCalls, 1);
  assert.equal(payload.expected.source, input.source);
  assert.ok(payload.afterSource.endsWith(finalLine));
});

test('injected writer rejects an intermediate missing terminator before any source write', async () => {
  const payload = bound();
  payload.expected.source = withoutRecordTerminator(payload.expected.source, 'DOCHEAD');
  const run = mock(payload), result = await run.promise;
  assert.equal(result.ok, false);
  assert.match(result.error, /Malformed source record/);
  assert.equal(run.setCalls, 0);
  assert.equal(run.receipt().status, 'NOT_DISPATCHED');
});

test('injected writer preserves fresh DOCHEAD runtime fields while applying the planned thickness patch', async () => {
  const payload = bound(), run = mock(payload, { mutateBeforeWrite: source => editSource(source,
    head => head.type === 'DOCHEAD', (_, body) => {
      body.client = 'fresh-client'; body.version = 'fresh-version'; body.updateTime = 123456789;
      body.user = { id: 'fresh-user' };
    }) });
  const result = await run.promise;
  assert.equal(result.ok, true, result.error);
  assert.equal(run.setCalls, 1);
  const header = text => JSON.parse(text.split('\r\n')[0].split('||')[1].slice(0, -1));
  for (const text of [run.dispatchedSource, run.readback().source]) {
    const body = header(text);
    assert.equal(body.client, 'fresh-client'); assert.equal(body.version, 'fresh-version');
    assert.equal(body.updateTime, 123456789); assert.deepEqual(body.user, { id: 'fresh-user' });
  }
  assert.equal(run.receipt().status, 'SOURCE_AND_STACKUP_VERIFIED');
});

for (const [label, mutate] of [
  ['DOCHEAD editVersion', source => editSource(source, head => head.type === 'DOCHEAD', (_, body) => { body.editVersion = 'changed'; })],
  ['DOCHEAD identity', source => editSource(source, head => head.type === 'DOCHEAD', (_, body) => { body.uuid = 'other-pcb'; })],
  ['DOCHEAD record header', source => editSource(source, head => head.type === 'DOCHEAD', head => { head.ticket++; })],
  ['component geometry', source => editSource(source, head => head.type === 'COMPONENT', (_, body) => { body.x++; })],
  ['physical layer metadata', source => editSource(source, head => head.type === 'LAYER_PHYS', (_, body) => { body.material = 'OTHER'; })],
  ['non-header record order', source => {
    const lines = source.match(/[^\n]*\n|[^\n]+$/g) || [];
    const component = lines.findIndex(line => line.includes('"type":"COMPONENT"'));
    const pad = lines.findIndex(line => line.includes('"type":"PAD"'));
    [lines[component], lines[pad]] = [lines[pad], lines[component]];
    return lines.join('');
  }],
  ['non-header formatting', source => source.replace('"clearance":6', '"clearance": 6')],
]) test('injected writer rejects fresh ' + label + ' before dispatch', async () => {
  const run = mock(bound(), { mutateBeforeWrite: mutate }), result = await run.promise;
  assert.equal(result.ok, false);
  assert.equal(run.setCalls, 0);
  assert.equal(run.receipt().status, 'NOT_DISPATCHED');
});

for (const [label, mutate] of [
  ['protected geometry', payload => { payload.afterSource = editSource(payload.afterSource, head => head.type === 'COMPONENT', (_, body) => { body.x++; }); }],
  ['record ticket', payload => { payload.afterSource = editSource(payload.afterSource, head => head.type === 'PAD', head => { head.ticket++; }); }],
  ['whitespace', payload => { payload.afterSource += '\r\n'; }],
  ['physical metadata', payload => { payload.afterSource = editSource(payload.afterSource, head => head.type === 'LAYER_PHYS', (_, body) => { body.material = 'OTHER'; }); }],
  ['duplicate change', payload => { payload.changes.push(copy(payload.changes[0])); }],
  ['target omission', payload => { payload.target.layers.pop(); }],
  ['target total', payload => { payload.targetTotalMil++; }],
]) test('injected guard rejects tampered ' + label + ' before dispatch', async () => {
  const payload = bound(); mutate(payload);
  const run = mock(payload), result = await run.promise;
  assert.equal(result.ok, false); assert.equal(run.setCalls, 0);
  assert.equal(run.receipt().status, 'NOT_DISPATCHED');
});

for (const option of ['staleSource', 'staleNative', 'wrongProject', 'focusChanged', 'duplicateBinding']) {
  test('injected guard rejects ' + option + ' before writing', async () => {
    const run = mock(bound(), { [option]: true }), result = await run.promise;
    assert.equal(result.ok, false); assert.equal(run.setCalls, 0);
    assert.equal(run.receipt().finished, true);
  });
}

for (const option of ['setFalse', 'setThrows', 'saveFalse', 'saveThrows']) {
  test('injected ' + option + ' ends with a reconciliation receipt and no repeat', async () => {
    const run = mock(bound(), { [option]: true }), result = await run.promise;
    assert.equal(result.ok, false); assert.equal(run.setCalls, 1);
    assert.equal(run.receipt().finished, true);
    assert.equal(run.receipt().status, 'WRITE_RECONCILIATION_REQUIRED');
  });
}

for (const [label, options] of [
  ['protected component moved', { mutateSource: source => editSource(source, head => head.type === 'COMPONENT', (_, body) => { body.y++; }) }],
  ['physical material changed', { mutateNative: native => { native.layers[3].material = 'OTHER'; } }],
  ['physical order changed', { mutateNative: native => { native.layers.reverse(); } }],
  ['native copper count changed', { copperCount: 4 }],
]) test('injected readback refuses ' + label, async () => {
  const run = mock(bound(), options), result = await run.promise;
  assert.equal(result.ok, false);
  if (run.setCalls) assert.equal(run.receipt().status, 'WRITE_RECONCILIATION_REQUIRED');
});

test('unrequested native thickness drift is rejected even within source rounding', async () => {
  const payload = bound(planFor(fixture(false)));
  assert.deepEqual(payload.changes.map(change => change.layerId), [361]);
  const run = mock(payload, { mutateNative: native => {
    native.layers.find(layer => layer.layerId === 1).thickness += .0001;
    native.totalThickness += .0001;
  } });
  const result = await run.promise;
  assert.equal(result.ok, false); assert.match(result.error, /Unexpected native thickness/);
  assert.equal(verifyStackupThicknessReadback(payload, run.readback()).ok, false);
});

test('host readback separately rejects geometry, missing records, materials and thickness errors', async () => {
  const payload = bound(), run = mock(payload);
  assert.equal((await run.promise).ok, true);
  for (const mutate of [
    data => { data.source = editSource(data.source, head => head.type === 'PAD', (_, body) => { body.net = 'OTHER'; }); },
    data => { data.source = data.source.split('\r\n').filter(line => !line.includes('"type":"LINE"')).join('\r\n'); },
    data => { data.nativeStackup.layers[3].material = 'OTHER'; },
    data => { data.nativeStackup.layers[3].thickness++; data.nativeStackup.totalThickness++; },
    data => { data.nativeStackup.layers.reverse(); },
  ]) {
    const readback = run.readback(); mutate(readback);
    assert.equal(verifyStackupThicknessReadback(payload, readback).ok, false);
  }
});

test('client timeout leaves execution unsettled until the same renderer write actually finishes', async () => {
  let release, notify;
  const delayWrite = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { notify = resolve; });
  const payload = bound(), run = mock(payload, { delayWrite, writeStarted: notify });
  await started;
  const clientResult = await Promise.race([run.promise, new Promise(resolve => setTimeout(() => resolve('CLIENT_TIMEOUT'), 5))]);
  assert.equal(clientResult, 'CLIENT_TIMEOUT');
  assert.equal(run.files.has(payload.execution.finishedPath), false);
  assert.equal(run.setCalls, 1);
  release();
  assert.equal((await run.promise).ok, true);
  assert.equal(run.receipt().finished, true);
  assert.equal(run.setCalls, 1);
});

test('existing completion receipt prevents re-dispatch and is never overwritten', async () => {
  const payload = bound(), run = mock(payload, { existingReceipt: true }), result = await run.promise;
  assert.equal(result.ok, false); assert.equal(run.setCalls, 0); assert.equal(run.receiptWrites, 0);
  assert.equal(run.files.get(payload.execution.finishedPath), 'existing-receipt');
});

test('unreadable or unsaved receipts cannot produce a settled successful operation', async () => {
  const unreadable = mock(bound(), { receiptReadThrows: true });
  assert.equal((await unreadable.promise).ok, false);
  assert.equal(unreadable.setCalls, 0); assert.equal(unreadable.receiptWrites, 0);
  const corrupt = mock(bound(), { existingReceipt: true, receiptContent: '{broken json' });
  assert.equal((await corrupt.promise).ok, false);
  assert.equal(corrupt.setCalls, 0); assert.equal(corrupt.receiptWrites, 0);
  const unknownTextError = mock(bound(), { receiptTextUnknownError: true });
  assert.equal((await unknownTextError.promise).ok, false);
  assert.equal(unknownTextError.setCalls, 0); assert.equal(unknownTextError.receiptWrites, 0);
  const wrongPath = mock(bound(), { receiptTextWrongPath: true });
  assert.equal((await wrongPath.promise).ok, false);
  assert.equal(wrongPath.setCalls, 0); assert.equal(wrongPath.receiptWrites, 0);
  const pathFieldConflict = mock(bound(), { receiptTextPathFieldConflict: true });
  assert.equal((await pathFieldConflict.promise).ok, false);
  assert.equal(pathFieldConflict.setCalls, 0); assert.equal(pathFieldConflict.receiptWrites, 0);
  const malformedSentinel = mock(bound(), { receiptTextMalformed: true });
  assert.equal((await malformedSentinel.promise).ok, false);
  assert.equal(malformedSentinel.setCalls, 0); assert.equal(malformedSentinel.receiptWrites, 0);
  const unsaved = mock(bound(), { receiptSaveFalse: true });
  await assert.rejects(unsaved.promise, /completion receipt failed; reconcile required/);
  assert.equal(unsaved.setCalls, 1); assert.equal(unsaved.files.size, 0);
});

test('missing receipt File.text ENOENT sentinel permits one guarded dispatch and completion receipt', async () => {
  const payload = bound(), run = mock(payload, { receiptTextMissingSentinel: true }), result = await run.promise;
  assert.equal(result.ok, true);
  assert.equal(run.setCalls, 1);
  assert.equal(run.receiptWrites, 1);
  assert.equal(run.receipt().finished, true);
  assert.equal(run.receipt().ok, true);
  assert.equal(run.receipt().status, 'SOURCE_AND_STACKUP_VERIFIED');
});

test('direct ENOENT with exact code and target path is the only thrown read error treated as absent', async () => {
  const payload = bound(), run = mock(payload, { receiptReadMissingThrows: true }), result = await run.promise;
  assert.equal(result.ok, true);
  assert.equal(run.setCalls, 1);
  assert.equal(run.receipt().finished, true);
});
