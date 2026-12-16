import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { checkFinalNetlists, loadIndependentNetlist } from '../../02-pcb-generator/assets/runtime/interactive/final-netlist.mjs';
import { completeColdAudit, confirmedSessionClose } from '../../02-pcb-generator/assets/runtime/interactive/cold-audit.mjs';
import { parseJlcNetlist } from '../../02-pcb-generator/assets/runtime/workflow/lib/jlc-netlist.mjs';

const pcbText = (refs, nets) => refs.map(ref => ['[', 'DESIGNATOR', ref, 'FOOTPRINT', 'package', ']'].join('\n')).join('\n')
  + '\n' + nets.map(n => ['(', n.name, ...n.pins.map(pin => pin.replace('.', '-')), ')'].join('\n')).join('\n');
function fixture() {
  const record = (ref, pins) => ({ props: { Designator: ref, DeviceName: 'part-' + ref, Name: 'value-' + ref,
    Footprint: 'fp-' + ref, Device: 'device-' + ref, 'Unique ID': 'unique-' + ref },
    pinInfoMap: Object.fromEntries(pins.map(([number, net]) => [number, { number, net }])) });
  const data = { version: '2.0.0', components: {
    u: record('U1', [['1', 'SIG'], ['2', 'SOLO'], ['3', '']]), j: record('J-A', [['1', 'SIG']]),
  } };
  const fresh = parseJlcNetlist(data);
  const source = { components: structuredClone(fresh.components), nets: structuredClone(fresh.nets) };
  const board = { project: { pcbUuid: 'pcb', schematicUuid: 'sch' }, readIntegrity: { complete: true },
    components: [
      { ref: 'U1', componentId: 'u', pads: [{ padNumber: '1', net: 'SIG' }, { padNumber: '2', net: 'SOLO' }, { padNumber: '3', net: '' }] },
      { ref: 'J-A', componentId: 'j', pads: [{ padNumber: '1', net: 'SIG' }, { padNumber: 'M', net: '' }] },
    ] };
  const native = { docs: [{ docType: 'PCB', meta: { uuid: 'pcb' }, recs: board.components.map(c => ({
    type: 'COMPONENT', id: c.componentId, body: { attrs: { Designator: c.ref, Footprint: 'fp-' + c.ref,
      Device: 'device-' + c.ref, 'Unique ID': 'unique-' + c.ref } },
  })) }] };
  const exported = { ok: true, project: { ...board.project }, jlcNetlist: data,
    pcbNetlist: pcbText(['U1', 'J-A'], fresh.nets.filter(n => n.pins.length > 1)) };
  const external = { status: 'BOUND', nets: structuredClone(fresh.nets), path: 'synthetic.json', sha256: 'bound', format: 'nets-json' };
  return { board, source, native, exports: exported, external };
}

test('cold comparison covers singleton and NC pins and preserves source identities', () => {
  const checks = checkFinalNetlists(fixture());
  assert.equal(checks.COMPONENT_IDENTITY.status, 'PASS');
  assert.equal(checks.NET_TOPOLOGY_READBACK.status, 'PASS');
  assert.equal(checks.INDEPENDENT_NETLIST.status, 'PASS');
  assert.equal(checks.NET_TOPOLOGY_READBACK.logicalPins, 4);
  assert.equal(checks.NET_TOPOLOGY_READBACK.unconnectedPins, 1);
  assert.deepEqual(checks.NET_TOPOLOGY_READBACK.singletonReadback.map(x => x.pin), ['U1.2']);
});

for (const [name, mutate] of [
  ['missing singleton pad', f => { f.board.components[0].pads.splice(1, 1); }],
  ['missing unconnected logical pad', f => { f.board.components[0].pads.pop(); }],
  ['unconnected pin gains a network', f => { f.board.components[0].pads[2].net = 'SIG'; }],
  ['physical duplicates disagree', f => { f.board.components[0].pads.push({ padNumber: '2', net: 'SIG' }); }],
  ['extra connected mechanical pad', f => { f.board.components[1].pads[1].net = 'SIG'; }],
  ['multi-pin export truncated', f => { f.exports.pcbNetlist = pcbText(['U1', 'J-A'], [{ name: 'SIG', pins: ['U1.1'] }]); }],
  ['source topology changed', f => { f.source.nets[0].name = 'OTHER'; }],
  ['duplicate PCB reference', f => { f.board.components.push(structuredClone(f.board.components[0])); }],
  ['duplicate primitive ID', f => { f.board.components[1].componentId = 'u'; }],
  ['duplicate schematic reference', f => { f.exports.jlcNetlist.components.extra = structuredClone(f.exports.jlcNetlist.components.u); }],
  ['malformed export group', f => { f.exports.pcbNetlist += '\n(\nTRUNCATED\nU1-1'; }],
  ['one pin assigned to two exported nets', f => { f.exports.pcbNetlist += '\n(\nOTHER\nU1-1\n)'; }],
  ['export contains unknown pin', f => { f.exports.pcbNetlist += '\n(\nOTHER\nU8-1\n)'; }],
  ['export lacks component', f => { f.exports.pcbNetlist = f.exports.pcbNetlist.replace('DESIGNATOR\nJ-A\nFOOTPRINT', 'DESIGNATOR\nJ-B\nFOOTPRINT'); }],
  ['export has duplicate component', f => { f.exports.pcbNetlist += '\nDESIGNATOR\nU1\nFOOTPRINT\npackage'; }],
  ['export targets another document', f => { f.exports.project.pcbUuid = 'other'; }],
  ['document identities missing on both inputs', f => { f.exports.project = {}; f.board.project = {}; }],
  ['incomplete actual readback', f => { f.board.readIntegrity.complete = false; }],
  ['failed export', f => { f.exports = { ok: false, error: 'timeout' }; }],
]) {
  test('cold topology refuses ' + name, () => {
    const f = fixture(); mutate(f);
    const checks = checkFinalNetlists(f);
    assert.equal(checks.NET_TOPOLOGY_READBACK.status, 'NOT_VERIFIED');
    assert.equal(checks.INDEPENDENT_NETLIST.status, 'NOT_VERIFIED');
  });
}

test('repeated physical pads are deduplicated only after all actual networks agree', () => {
  const f = fixture(); f.board.components[0].pads.push({ padNumber: '2', net: 'SOLO' });
  const checks = checkFinalNetlists(f);
  assert.equal(checks.NET_TOPOLOGY_READBACK.status, 'PASS');
  assert.equal(checks.NET_TOPOLOGY_READBACK.connectedPins, 3);
  assert.equal(checks.NET_TOPOLOGY_READBACK.physicalPads, 6);
});

for (const [name, mutate] of [
  ['PCB footprint replacement', f => { f.native.docs[0].recs[0].body.attrs.Footprint = 'replacement'; }],
  ['SCH device replacement', f => { f.exports.jlcNetlist.components.u.props.Device = 'replacement'; }],
  ['PCB unique ID replacement', f => { f.native.docs[0].recs[0].body.attrs['Unique ID'] = 'replacement'; }],
  ['primitive identity mismatch', f => { f.native.docs[0].recs[0].id = 'replacement'; }],
  ['native document mismatch', f => { f.native.docs[0].meta.uuid = 'other'; }],
  ['native read unavailable', f => { f.native = null; f.nativeError = 'not bound'; }],
  ['legacy source missing identity', f => { delete f.source.components[0].footprintUuid; }],
]) {
  test('component identity refuses ' + name, () => {
    const f = fixture(); mutate(f);
    assert.equal(checkFinalNetlists(f).COMPONENT_IDENTITY.status, 'NOT_VERIFIED');
  });
}

test('native Device metadata may supply the original footprint UUID', () => {
  const f = fixture(); delete f.native.docs[0].recs[0].body.attrs.Footprint;
  f.native.docs.push({ docType: 'DEVICE', meta: { uuid: 'device-U1' }, recs: [{ type: 'META', body: { attributes: { Footprint: 'fp-U1' } } }] });
  assert.equal(checkFinalNetlists(f).COMPONENT_IDENTITY.status, 'PASS');
});

test('external mismatch is separate from internal cold topology', () => {
  const f = fixture(); f.external.nets[0].name = 'WRONG';
  const checks = checkFinalNetlists(f);
  assert.equal(checks.NET_TOPOLOGY_READBACK.status, 'PASS');
  assert.equal(checks.INDEPENDENT_NETLIST.status, 'NOT_VERIFIED');
});

test('an absent independent input remains NOT_RUN', () => {
  const f = fixture(); f.external = loadIndependentNetlist({}, null);
  const checks = checkFinalNetlists(f);
  assert.equal(checks.INDEPENDENT_NETLIST.status, 'NOT_RUN');
  assert.equal(checks.NET_TOPOLOGY_READBACK.status, 'PASS');
  assert.equal(loadIndependentNetlist({}, 'missing-bound-input').status, 'NOT_VERIFIED');
});

test('independent input resolves relative to the original task and must retain its bound hash', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcb-final-netlists-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'nets.json'), task = { netlist: 'nets.json', _sourceTaskFile: path.join(dir, 'task.json') };
  fs.writeFileSync(file, JSON.stringify({ nets: fixture().source.nets }));
  const hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  assert.equal(loadIndependentNetlist(task, hash).status, 'BOUND');
  assert.equal(loadIndependentNetlist(task).status, 'NOT_VERIFIED');
  assert.equal(loadIndependentNetlist({ netlist: 'nets.json' }, hash).status, 'NOT_VERIFIED');
  fs.appendFileSync(file, '\n');
  assert.equal(loadIndependentNetlist(task, hash).status, 'NOT_VERIFIED');
});

function lifecycle(overrides = {}) {
  const calls = [], run = () => completeColdAudit({ previousSessionId: 'writer',
    open: async () => { calls.push('open'); return { ok: true, sessionId: 'cold', reused: false }; },
    audit: async () => { calls.push('read'); return { ok: true, finalStatus: 'NOT_VERIFIED' }; },
    close: async opened => { calls.push('close'); return closedSession(opened.sessionId); },
    hashFiles: async () => { calls.push('hash'); return [{ path: 'synthetic.eprj3', sha256: 'hash' }]; },
    ...overrides,
  });
  return { calls, run };
}
const closedSession = sessionId => ({ ok: true, closed: true, sessionId, raw: { sessionId, status: 'closed', headless: true } });

test('session-close proof requires the native closed status and matching ID', () => {
  assert.equal(confirmedSessionClose(closedSession('cold'), 'cold'), true);
  for (const raw of [undefined, { sessionId: 'cold', status: 'running' }, { sessionId: 'other', status: 'closed' }]) {
    assert.equal(confirmedSessionClose({ ...closedSession('cold'), raw }, 'cold'), false);
  }
});

test('delivery hashes are generated after cold read and confirmed close', async () => {
  const f = lifecycle(), result = await f.run();
  assert.equal(result.ok, true);
  assert.deepEqual(f.calls, ['open', 'read', 'close', 'hash']);
  assert.equal(result.coldSessionClose.closed, true);
});

test('an unsettled close cannot generate early hashes', async () => {
  let finishClose, closeStarted;
  const started = new Promise(resolve => { closeStarted = resolve; });
  const f = lifecycle({ close: () => new Promise(resolve => { finishClose = resolve; closeStarted(); }) });
  const running = f.run(); await started;
  assert.equal(f.calls.includes('hash'), false);
  finishClose(closedSession('cold'));
  assert.equal((await running).ok, true);
  assert.equal(f.calls.at(-1), 'hash');
});

for (const [name, close] of [
  ['close failure', async () => ({ ok: false, closed: false, sessionId: 'cold' })],
  ['missing close confirmation', async () => ({ ok: true, closed: false, reason: 'NO_SESSION' })],
  ['different session closed', async () => ({ ok: true, closed: true, sessionId: 'other' })],
  ['close exception', async () => { throw Error('close failed'); }],
]) {
  test(name + ' withholds delivery and requires recovery', async () => {
    const f = lifecycle({ close }), result = await f.run();
    assert.equal(result.ok, false); assert.equal(result.code, 'RECOVERY_REQUIRED');
    assert.equal(result.deliveryFiles, undefined); assert.equal(f.calls.includes('hash'), false);
  });
}

for (const [name, audit] of [
  ['read returns failure', async () => ({ ok: false, code: 'READBACK_MISMATCH' })],
  ['read throws', async () => { throw Error('read failure'); }],
  ['export throws', async () => { throw Error('export failure'); }],
]) {
  test(name + ' still closes the cold session', async () => {
    const f = lifecycle({ audit }), result = await f.run();
    assert.equal(result.ok, false); assert.equal(result.deliveryFiles, undefined);
    assert.deepEqual(f.calls, ['open', 'close']);
  });
}

test('failed readiness closes the session created by the opener', async () => {
  const f = lifecycle({ open: async () => ({ ok: false, sessionId: 'cold', reason: 'PROJECT_NOT_READY' }) });
  const result = await f.run();
  assert.equal(result.ok, false); assert.deepEqual(f.calls, ['close']);
});

test('opener exception after recording a session still closes it', async () => {
  const f = lifecycle({ open: async () => { throw Error('readiness exception'); },
    recoverOpenedSession: () => ({ sessionId: 'cold', closedAt: null }) });
  const result = await f.run();
  assert.equal(result.ok, false); assert.deepEqual(f.calls, ['close']);
});

test('a reused writer is closed and cannot masquerade as a cold audit', async () => {
  const f = lifecycle({ open: async () => ({ ok: true, sessionId: 'writer', reused: true }) });
  assert.equal((await f.run()).ok, false); assert.deepEqual(f.calls, ['close']);
});

test('file hash failures after close withhold successful delivery', async () => {
  const f = lifecycle({ hashFiles: async () => { throw Error('file unreadable'); } });
  const result = await f.run();
  assert.equal(result.ok, false); assert.equal(result.coldSessionClose.closed, true);
  assert.equal(result.deliveryFiles, undefined); assert.deepEqual(f.calls, ['open', 'read', 'close']);
});

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const runExport = new AsyncFunction('__CLI__', 'eda', fs.readFileSync('02-pcb-generator/assets/runtime/interactive/code/agent-final-netlists.js', 'utf8'));
function exporter(overrides = {}) {
  const opened = [], info = { data: [{ pcb: { uuid: 'pcb' }, schematic: { uuid: 'sch', page: [{ uuid: 'page' }] } }] };
  const eda = { dmt_Project: { getCurrentProjectInfo: async () => info },
    dmt_EditorControl: { openDocument: async uuid => { opened.push(uuid); return true; } },
    sch_ManufactureData: { getNetlistFile: async () => new Blob(['{}']) },
    pcb_ManufactureData: { getNetlistFile: async () => new Blob(['PCB netlist']) }, ...overrides };
  return { opened, info, run: () => runExport({ args: { pcbUuid: 'pcb', schematicUuid: 'sch' } }, eda) };
}

test('read-only exporter opens the explicit SCH/PCB and restores PCB focus', async () => {
  const f = exporter(), result = await f.run();
  assert.equal(result.ok, true); assert.deepEqual(f.opened, ['page', 'pcb', 'pcb']);
  assert.equal(result.jlcNetlist, '{}'); assert.equal(result.pcbNetlist, 'PCB netlist');
});

test('exporter refuses ambiguous projects before reading a document', async () => {
  const f = exporter(); f.info.data.push(f.info.data[0]);
  assert.equal((await f.run()).ok, false); assert.deepEqual(f.opened, []);
});

test('exporter refuses different bound PCB documents', async () => {
  const f = exporter(); f.info.data[0].pcb.uuid = 'other';
  assert.equal((await f.run()).ok, false); assert.deepEqual(f.opened, []);
});

test('export failure is explicit and still restores PCB focus', async () => {
  const f = exporter({ sch_ManufactureData: { getNetlistFile: async () => { throw Error('export failed'); } } });
  const result = await f.run(); assert.equal(result.ok, false); assert.match(result.error, /export failed/);
  assert.deepEqual(f.opened, ['page', 'pcb']);
});

test('failed focus restore cannot report a successful export', async () => {
  let opens = 0;
  const f = exporter({ dmt_EditorControl: { openDocument: async () => ++opens < 3 } });
  const result = await f.run(); assert.equal(result.ok, false); assert.match(result.restoreError, /restore/);
});
