/** Cold netlists prove logical pin membership; copper connectivity remains a separate check. */
import fs from 'node:fs';
import path from 'node:path';
import { compareNetlists, readExternalNetlist } from '../../../scripts/from-project.mjs';
import { parseJlcNetlist } from '../workflow/lib/jlc-netlist.mjs';
import { readBoundNative } from './finishing.mjs';
import { requireState, taskDirs } from './task.mjs';

const need = (condition, message) => { if (!condition) throw Error(message); };
const message = error => String(error?.message || error);
const checked = fn => {
  try { return { status: 'PASS', ...fn() }; }
  catch (error) { return { status: 'NOT_VERIFIED', reason: message(error) }; }
};
const netsFromPins = pins => {
  const groups = new Map();
  for (const [pin, net] of pins) {
    if (!net) continue;
    if (!groups.has(net)) groups.set(net, []);
    groups.get(net).push(pin);
  }
  return [...groups].map(([name, members]) => ({ name, pins: members.sort() }));
};
const compare = (actual, expected, label) => {
  const result = compareNetlists(actual, expected);
  need(result.ok, label + ': ' + JSON.stringify(result.differences.slice(0, 12)));
  return { pins: result.pins, nets: expected.length };
};
function indexComponents(components, label, withIds = false) {
  need(Array.isArray(components) && components.length, label + ': missing components');
  const out = new Map(), ids = new Set();
  for (const c of components) {
    need(typeof c.ref === 'string' && c.ref && !out.has(c.ref), label + ': invalid/duplicate designator ' + c.ref);
    if (withIds) {
      need(typeof c.componentId === 'string' && c.componentId && !ids.has(c.componentId), label + ': missing/duplicate primitive ID ' + c.ref);
      ids.add(c.componentId);
    }
    out.set(c.ref, c);
  }
  return out;
}
function sameRefs(actual, expected, label) {
  need(actual.size === expected.size && [...expected.keys()].every(ref => actual.has(ref)), label + ': designator set differs');
}
function actualPins(board) {
  need(board?.readIntegrity?.complete !== false, 'Cold PCB object readback is incomplete');
  const components = indexComponents(board?.components, 'Cold PCB', true), pins = new Map();
  let physicalPads = 0;
  for (const c of components.values()) {
    need(Array.isArray(c.pads), 'Cold PCB: missing pads ' + c.ref);
    for (const pad of c.pads) {
      const number = String(pad.padNumber ?? ''), net = pad.net ?? '';
      need(number && typeof net === 'string', 'Cold PCB: unreadable pin/net ' + c.ref);
      const key = c.ref + '.' + number;
      need(!pins.has(key) || pins.get(key) === net, 'Physical pads disagree on logical pin ' + key);
      pins.set(key, net);
      physicalPads++;
    }
  }
  return { components, pins, physicalPads, nets: netsFromPins(pins) };
}
function schematicPins(data) {
  const pins = new Map();
  for (const record of Object.values(data.components)) {
    if (record.props?.['Convert to PCB'] === 'no') continue;
    for (const pin of Object.values(record.pinInfoMap)) {
      const number = String(pin.number ?? pin.props?.['Pin Number'] ?? '');
      pins.set(record.props.Designator + '.' + number, pin.net ?? '');
    }
  }
  return pins;
}

function pcbExportModel(text, actual) {
  need(typeof text === 'string' && text.trim(), 'Missing cold PCB Protel2 export');
  const tokens = new Map([...actual.pins.keys()].map(pin => {
    const dot = pin.indexOf('.');
    return [pin.slice(0, dot) + '-' + pin.slice(dot + 1), pin];
  }));
  const pins = new Map(), refs = new Map(), lines = text.split(/\r?\n/).map(s => s.trim());
  let inNet = false, net = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!inNet && line === 'DESIGNATOR' && lines[i + 2] === 'FOOTPRINT') {
      const ref = lines[i + 1];
      need(ref && !refs.has(ref), 'Cold PCB export: duplicate designator ' + ref);
      refs.set(ref, true);
    }
    if (line === '(') { need(!inNet, 'Malformed PCB netlist group'); inNet = true; net = null; continue; }
    if (line === ')') { need(inNet && net, 'Malformed PCB netlist terminator'); inNet = false; continue; }
    if (!inNet || !line) continue;
    if (net === null) { net = line; continue; }
    const token = line.split(/\s+/)[0], pin = tokens.get(token);
    need(pin, 'Cold PCB export contains unknown pin ' + token);
    need(!pins.has(pin) || pins.get(pin) === net, 'Cold PCB export assigns a pin to multiple nets: ' + pin);
    pins.set(pin, net);
  }
  need(!inNet, 'Truncated PCB netlist group');
  sameRefs(refs, actual.components, 'Cold PCB export');
  return { pins, refs };
}

function componentIdentity(source, fresh, actual, native, nativeError, board) {
  const expected = indexComponents(source?.components, 'Source contract');
  const sch = indexComponents(fresh.components, 'Cold SCH');
  sameRefs(sch, expected, 'Cold SCH');
  sameRefs(actual.components, expected, 'Cold PCB');
  need(native && !nativeError, nativeError || 'Native PCB identity was not read');
  const pcbDocs = native.docs?.filter(d => d.docType === 'PCB');
  need(pcbDocs?.length === 1 && pcbDocs[0].meta?.uuid === board.project?.pcbUuid, 'Native PCB document differs from cold readback');
  const devices = new Map();
  for (const d of native.docs.filter(d => d.docType === 'DEVICE')) {
    need(d.meta?.uuid && !devices.has(d.meta.uuid), 'Duplicate/missing native Device UUID');
    devices.set(d.meta.uuid, d.recs.find(r => r.type === 'META')?.body?.attributes || {});
  }
  const pcb = indexComponents(pcbDocs[0].recs.filter(r => r.type === 'COMPONENT').map(r => ({
    ref: r.body.attrs?.Designator, componentId: r.id,
    footprintUuid: r.body.attrs?.Footprint ?? devices.get(r.body.attrs?.Device)?.Footprint,
    deviceUuid: r.body.attrs?.Device, uniqueId: r.body.attrs?.['Unique ID'],
  })), 'Native PCB', true);
  sameRefs(pcb, expected, 'Native PCB');
  for (const [ref, before] of expected) {
    need(pcb.get(ref).componentId === actual.components.get(ref).componentId, 'Native component ID differs from readback: ' + ref);
    for (const field of ['footprintUuid', 'deviceUuid', 'uniqueId']) {
      need(typeof before[field] === 'string' && before[field], 'Source identity unavailable: ' + ref + '.' + field);
      need(sch.get(ref)[field] === before[field] && pcb.get(ref)[field] === before[field], 'Source/SCH/PCB identity differs: ' + ref + '.' + field);
    }
  }
  return { components: expected.size, fields: ['designator', 'primitiveId', 'footprintUuid', 'deviceUuid', 'uniqueId'],
    scope: 'Preserved source identities and native footprint mapping; does not verify symbol artwork or library content equivalence' };
}

export function loadIndependentNetlist(task, expectedSha256) {
  if (!task?.netlist) return { status: expectedSha256 ? 'NOT_VERIFIED' : 'NOT_RUN', reason: 'No independent netlist input', expectedSha256: expectedSha256 || null };
  try {
    need(path.isAbsolute(task.netlist) || typeof task._sourceTaskFile === 'string' && path.isAbsolute(task._sourceTaskFile), 'Relative netlist input lacks its original task path');
    const file = path.resolve(task._sourceTaskFile ? path.dirname(task._sourceTaskFile) : '.', task.netlist);
    const external = readExternalNetlist(file);
    need(typeof expectedSha256 === 'string' && expectedSha256 && external.sha256 === expectedSha256, 'Independent netlist hash differs from the task binding');
    return { status: 'BOUND', path: file, ...external };
  } catch (error) { return { status: 'NOT_VERIFIED', reason: message(error), expectedSha256: expectedSha256 || null }; }
}

export function checkFinalNetlists({ board, exports: exported, source, external, native, nativeError }) {
  let fresh, actual, schPins, pcb, supplemented;
  const topology = checked(() => {
    need(exported?.ok === true, 'Cold netlist export failed: ' + (exported?.error || exported?.restoreError || 'unavailable'));
    need(typeof board?.project?.pcbUuid === 'string' && board.project.pcbUuid
      && typeof board.project.schematicUuid === 'string' && board.project.schematicUuid, 'Cold readback lacks explicit document identities');
    need(exported.project?.pcbUuid === board?.project?.pcbUuid && exported.project?.schematicUuid === board?.project?.schematicUuid,
      'Cold netlist export document binding differs');
    const data = typeof exported.jlcNetlist === 'string' ? JSON.parse(exported.jlcNetlist.replace(/^\uFEFF/, '')) : exported.jlcNetlist;
    fresh = parseJlcNetlist(data);
    schPins = schematicPins(data);
    actual = actualPins(board);
    sameRefs(actual.components, indexComponents(fresh.components, 'Cold SCH'), 'Cold SCH/PCB');
    for (const [pin, net] of schPins) {
      need(actual.pins.has(pin), 'Cold PCB lacks logical schematic pin ' + pin);
      need(net || actual.pins.get(pin) === '', 'Unconnected schematic pin gained a PCB network: ' + pin);
    }
    compare(actual.nets, fresh.nets, 'Actual PCB pads versus cold SCH');
    compare(fresh.nets, source?.nets, 'Cold SCH versus source contract');
    pcb = pcbExportModel(exported.pcbNetlist, actual);
    supplemented = [];
    for (const n of fresh.nets.filter(n => n.pins.length === 1)) {
      const pin = n.pins[0];
      if (!pcb.pins.has(pin)) {
        need(actual.pins.get(pin), 'Missing actual singleton PCB pad ' + pin);
        pcb.pins.set(pin, actual.pins.get(pin));
        supplemented.push({ pin, net: actual.pins.get(pin), evidence: 'COLD_SCH_AND_ACTUAL_PCB_PAD' });
      }
    }
    const pcbNets = netsFromPins(pcb.pins);
    compare(pcbNets, actual.nets, 'Cold PCB export versus actual pads');
    compare(pcbNets, fresh.nets, 'Cold PCB export versus SCH');
    return { logicalPins: schPins.size, connectedPins: pcb.pins.size, unconnectedPins: [...schPins.values()].filter(n => !n).length,
      physicalPads: actual.physicalPads, nets: fresh.nets.length, singletonReadback: supplemented,
      scope: 'Full logical pin and net-group comparison, including single-pin nets and unconnected schematic pins; not copper connectivity' };
  });
  const identity = checked(() => {
    need(fresh && actual, 'Cold schematic/PCB identity input unavailable');
    return componentIdentity(source, fresh, actual, native, nativeError, board);
  });
  const independent = external?.status === 'BOUND' ? checked(() => {
    need(topology.status === 'PASS', 'Cold topology comparison did not pass');
    compare(fresh.nets, external.nets, 'Independent netlist versus cold SCH');
    compare(actual.nets, external.nets, 'Independent netlist versus actual PCB pads');
    const counts = compare(netsFromPins(pcb.pins), external.nets, 'Independent netlist versus cold PCB export');
    return { ...counts, path: external.path, sha256: external.sha256, format: external.format };
  }) : { status: external?.status === 'NOT_RUN' ? 'NOT_RUN' : 'NOT_VERIFIED', reason: external?.reason || 'Independent input not checked' };
  return { COMPONENT_IDENTITY: identity, NET_TOPOLOGY_READBACK: topology, INDEPENDENT_NETLIST: independent };
}

export function verifyFinalNetlists(taskId, board, exported) {
  const d = taskDirs(taskId), state = requireState(taskId);
  let task, source, native, nativeError, external;
  try { task = JSON.parse(fs.readFileSync(d.taskFile, 'utf8')); external = loadIndependentNetlist(task, state.bindings?.netlistSha256); }
  catch (error) { external = { status: 'NOT_VERIFIED', reason: message(error) }; }
  try {
    const file = ['source-contract.json', 'circuit.json'].map(name => path.join(d.evidenceDir, name)).find(f => fs.existsSync(f));
    if (file) source = JSON.parse(fs.readFileSync(file, 'utf8'));
    native = readBoundNative(taskId, board).raw;
  } catch (error) { nativeError = message(error); }
  return checkFinalNetlists({ board, exports: exported, source, external, native, nativeError });
}
