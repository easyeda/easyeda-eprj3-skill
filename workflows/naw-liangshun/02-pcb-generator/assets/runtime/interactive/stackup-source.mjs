import crypto from 'node:crypto';
import path from 'node:path';

export const STACKUP_SOURCE_CODE = path.join(import.meta.dirname, 'code', 'agent-source-stackup.js');
const sha256 = text => crypto.createHash('sha256').update(text).digest('hex');
const stable = value => JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
const assert = (condition, message) => { if (!condition) throw Error(message); };
const equal = (a, b) => stable(a) === stable(b);
const roundedSource = value => Math.round(value * 1000) / 1000;
const exactKeys = (object, keys, label) => {
  assert(object && typeof object === 'object' && !Array.isArray(object), label + ' must be an object');
  assert(Object.keys(object).every(key => keys.includes(key)), label + ' contains unsupported fields');
};

function parseSource(source) {
  assert(typeof source === 'string' && source.length > 0, 'PCB source is required');
  const lines = source.match(/[^\n]*\n|[^\n]+$/g) || [], records = [], indexed = new Map();
  const lastRecordLine = lines.reduce((last, raw, index) => raw.replace(/\r?\n$/, '').trim() ? index : last, -1);
  for (const [lineIndex, raw] of lines.entries()) {
    const line = raw.replace(/\r?\n$/, '');
    if (!line.trim()) continue;
    const split = line.indexOf('||');
    const terminated = line.endsWith('|');
    assert(split > 0 && (terminated || lineIndex === lastRecordLine), 'Invalid source record');
    const head = JSON.parse(line.slice(0, split)), payload = line.slice(split + 2, terminated ? -1 : undefined);
    assert(payload.trim().length > 0, 'Source tombstones require explicit reconciliation');
    const body = JSON.parse(payload);
    assert(body && typeof body === 'object' && !Array.isArray(body), 'Invalid source payload');
    const key = head.type === 'DOCHEAD' ? 'DOCHEAD' : head.type + ':' + JSON.stringify(head.id);
    assert(head.type && (head.type === 'DOCHEAD' || head.id !== undefined) && !indexed.has(key), 'Missing or duplicate source record: ' + key);
    const record = { key, head, body, lineIndex, raw, terminated, prefix: line.slice(0, split + 2), newline: raw.endsWith('\r\n') ? '\r\n' : raw.endsWith('\n') ? '\n' : '' };
    records.push(record); indexed.set(key, record);
  }
  const header = indexed.get('DOCHEAD');
  assert(header?.body.docType === 'PCB' && header.body.uuid, 'Expected one PCB document');
  const physicalIds = new Set();
  const physical = records.filter(record => record.head.type === 'LAYER_PHYS').map(record => {
    const id = JSON.parse(record.head.id);
    assert(Array.isArray(id) && id.length === 2 && id[0] === 'LAYER_PHYS' && Number.isInteger(id[1]), 'Invalid physical layer identity');
    assert(!physicalIds.has(id[1]), 'Duplicate physical layer identity');
    physicalIds.add(id[1]);
    const layer = indexed.get('LAYER:' + JSON.stringify(JSON.stringify(['LAYER', id[1]])));
    assert(layer && layer.body.layerId === id[1] && typeof layer.body.layerType === 'string', 'Missing physical layer definition');
    assert(Number.isFinite(record.body.thickness) && record.body.thickness >= 0, 'Invalid physical thickness');
    return { ...record, layerId: id[1], layer: layer.body };
  });
  assert(physical.length > 0, 'Physical stackup is missing');
  return { source, lines, records, indexed, header, physical };
}

function inspectNative(parsed, native) {
  assert(native?.unit === 'mil' && Array.isArray(native.layers) && Number.isFinite(native.totalThickness), 'Explicit native mil stackup is required');
  assert(native.layers.length === parsed.physical.length, 'Native/source physical layer count differs');
  const indexed = new Map();
  for (const layer of native.layers) {
    assert(Number.isInteger(layer.layerId) && !indexed.has(layer.layerId), 'Native layer identity is missing or duplicated');
    assert(Number.isFinite(layer.thickness) && layer.thickness >= 0 && ['copper', 'dielectric', 'other'].includes(layer.kind), 'Invalid native physical layer');
    if (layer.kind !== 'other') assert(layer.thickness > 0, 'Copper and dielectric must have positive thickness');
    indexed.set(layer.layerId, layer);
  }
  for (const source of parsed.physical) {
    const actual = indexed.get(source.layerId);
    assert(actual && actual.layerType === source.layer.layerType && actual.layerName === source.layer.layerName, 'Native/source layer identity differs');
    assert(Math.abs(roundedSource(actual.thickness) - source.body.thickness) <= 1e-9, 'Native/source thickness differs beyond source serialization');
    for (const key of ['material', 'permittivity', 'lossTangent', 'isKeepIsland', 'zIndex']) {
      assert(equal(actual[key], source.body[key]), 'Native/source physical property differs: ' + key);
    }
  }
  const sum = native.layers.reduce((total, layer) => total + layer.thickness, 0);
  assert(Math.abs(sum-native.totalThickness) <= 1e-7, 'Native total thickness is inconsistent');
  const copperLayers = native.layers.filter(layer => layer.kind === 'copper').length;
  assert(copperLayers >= 2, 'Native copper layer count is invalid');
  return { copperLayers, indexed };
}

/** Plan one project-bound physical-thickness update; this does not execute EDA. */
export function planStackupThickness({ source, projectUuid, pcbUuid, nativeStackup, target }) {
  assert(typeof projectUuid === 'string' && projectUuid && typeof pcbUuid === 'string' && pcbUuid, 'Explicit project and PCB identities are required');
  const parsed = parseSource(source);
  assert(parsed.header.body.uuid === pcbUuid, 'PCB source identity differs from the requested document');
  const native = inspectNative(parsed, nativeStackup);
  exactKeys(target, ['unit', 'totalThickness', 'basis', 'copperLayers', 'layers', 'reason'], 'Target stackup');
  assert(target.basis === 'all-physical-layers', 'Thickness basis must explicitly include all native physical layers');
  assert(['mil', 'mm'].includes(target.unit), 'Target thickness unit must be mil or mm');
  assert(Number.isFinite(target.totalThickness) && target.totalThickness > 0, 'Target total thickness must be positive');
  assert(target.copperLayers === native.copperLayers, 'This helper cannot add or remove copper layers');
  assert(typeof target.reason === 'string' && target.reason.trim().length > 0, 'A project-specific reason is required');
  assert(Array.isArray(target.layers) && target.layers.length === parsed.physical.length, 'Every physical layer must be explicitly declared');
  const factor = target.unit === 'mm' ? 1 / .0254 : 1, wanted = new Map();
  for (const layer of target.layers) {
    exactKeys(layer, ['layerId', 'thickness'], 'Target physical layer');
    assert(Number.isInteger(layer.layerId) && native.indexed.has(layer.layerId) && !wanted.has(layer.layerId), 'Target layer identity is unknown or duplicated');
    assert(Number.isFinite(layer.thickness) && layer.thickness >= 0, 'Target layer thickness must be finite and nonnegative');
    const thicknessMil = layer.thickness * factor;
    if (native.indexed.get(layer.layerId).kind !== 'other') assert(thicknessMil > 0, 'Copper and dielectric thickness must remain positive');
    wanted.set(layer.layerId, thicknessMil);
  }
  const targetTotalMil = target.totalThickness * factor;
  assert(Math.abs([...wanted.values()].reduce((total, value) => total + value, 0)-targetTotalMil) <= 1e-7, 'Declared target total does not equal its physical layers');
  const changes = [], afterLines = [...parsed.lines];
  for (const physical of parsed.physical) {
    const afterMil = wanted.get(physical.layerId);
    assert(Number.isFinite(afterMil), 'Missing declared physical layer');
    if (roundedSource(afterMil) === physical.body.thickness) continue;
    changes.push({ layerId: physical.layerId, recordId: physical.head.id, beforeMil: physical.body.thickness, afterMil });
    afterLines[physical.lineIndex] = physical.prefix + JSON.stringify({ ...physical.body, thickness: afterMil })
      + (physical.terminated ? '|' : '') + physical.newline;
  }
  assert(changes.length > 0, 'No source thickness change was requested');
  const afterSource = afterLines.join('');
  return { schema: 'pcb-source-stackup/v1', action: 'set_stackup_thickness', projectUuid, pcbUuid,
    expected: { source, sourceSha256: sha256(source), nativeStackup: structuredClone(nativeStackup), copperLayers: native.copperLayers },
    target: structuredClone(target), targetTotalMil, targetLayersMil: [...wanted].map(([layerId, thickness]) => ({ layerId, thickness })),
    changes, afterSource, afterSourceSha256: sha256(afterSource),
    limitations: ['PLANNED_NOT_NATIVE_VERIFIED', 'Physical layer metadata and geometry must remain unchanged',
      'Source thickness serialization is 0.001 mil; native getter precision remains a separate check'] };
}

/** Add a unique dispatch identity; caller writes this large payload to an args file. */
export function bindStackupExecution(plan, execution) {
  assert(plan?.schema === 'pcb-source-stackup/v1', 'Unknown stackup plan');
  exactKeys(execution, ['taskId', 'operationId', 'dispatchId', 'finishedPath'], 'Execution');
  for (const key of ['taskId', 'operationId', 'dispatchId', 'finishedPath']) assert(typeof execution[key] === 'string' && execution[key], 'Missing execution ' + key);
  assert(path.isAbsolute(execution.finishedPath), 'Completion receipt path must be absolute');
  return { ...plan, execution: { ...execution, requestHash: sha256(stable(plan)) } };
}

/** Resolve dispatch state from the writer response and durable receipt; missing evidence stays unknown. */
export function resolveStackupWriteDispatch(result, receipt) {
  const writerReturn = typeof result?.value?.writeDispatched === 'boolean' ? result.value.writeDispatched : null;
  const completionReceipt = typeof receipt?.writeDispatched === 'boolean' ? receipt.writeDispatched : null;
  const hasConflict = writerReturn !== null && completionReceipt !== null && writerReturn !== completionReceipt;
  return { writeDispatched: hasConflict ? null : writerReturn ?? completionReceipt, writerReturn, completionReceipt, hasConflict };
}

/** Require positive, matching dispatch evidence before a probe can pass its writer gate. */
export function verifyStackupWriterEvidence(result, receipt, dispatchEvidence, expectedExecution) {
  return result?.ok === true && result.value?.ok === true && receipt?.ok === true && receipt.writeDispatched === true
    && dispatchEvidence?.writeDispatched === true && dispatchEvidence.hasConflict === false
    && ['taskId', 'operationId', 'dispatchId', 'requestHash'].every(key =>
      typeof expectedExecution?.[key] === 'string' && expectedExecution[key] && receipt[key] === expectedExecution[key]);
}

/** Verify persisted source and stackup independently; caller also checks primitive readback. */
export function verifyStackupThicknessReadback(plan, { source, nativeStackup }) {
  try {
    const before = parseSource(plan.expected.source), after = parseSource(source);
    assert(after.header.body.uuid === plan.pcbUuid, 'Readback PCB identity changed');
    assert(before.indexed.size === after.indexed.size, 'Source record set changed');
    const changes = new Map(plan.changes.map(change => [change.recordId, change]));
    for (const record of before.records) {
      const actual = after.indexed.get(record.key);
      assert(actual, 'Source record disappeared');
      if (record.head.type === 'DOCHEAD') {
        const omitRuntime = body => Object.fromEntries(Object.entries(body).filter(([key]) => !['client','updateTime','version','user'].includes(key)));
        assert(equal(omitRuntime(record.body), omitRuntime(actual.body)), 'Document identity or format metadata changed');
        continue;
      }
      const change = record.head.type === 'LAYER_PHYS' ? changes.get(record.head.id) : null;
      if (change) {
        assert(equal({ ...actual.body, thickness: record.body.thickness }, record.body), 'Non-thickness physical metadata changed');
        assert(Math.abs(actual.body.thickness-change.afterMil) <= .000500001, 'Target source thickness mismatch');
      } else assert(equal(record.body, actual.body), 'Protected source record changed: ' + record.key);
    }
    inspectNative(after, nativeStackup);
    const oldNative = plan.expected.nativeStackup;
    assert(nativeStackup.unit === oldNative.unit && nativeStackup.layers.length === oldNative.layers.length, 'Native physical layer scope changed');
    const changedLayers = new Map(plan.changes.map(change => [change.layerId, change]));
    for (let i = 0; i < oldNative.layers.length; i++) {
      const old = oldNative.layers[i], actual = nativeStackup.layers[i], change = changedLayers.get(old.layerId);
      assert(equal({ ...actual, thickness: old.thickness }, old), 'Native physical layer metadata/order changed');
      if (change) assert(Math.abs(actual.thickness-change.afterMil) <= .000500001, 'Native target thickness mismatch');
      else assert(actual.thickness === old.thickness, 'Unrequested native thickness changed');
    }
    const allowedError = plan.changes.length * .000500001;
    assert(Math.abs(nativeStackup.totalThickness-plan.targetTotalMil) <= allowedError + 1e-7, 'Native total thickness mismatch');
    return { ok: true, status: 'SOURCE_AND_STACKUP_VERIFIED', protectedSourceRecordsUnchanged: true,
      physicalMetadataUnchanged: true, copperLayers: plan.expected.copperLayers, totalThicknessMil: nativeStackup.totalThickness,
      targetTotalMil: plan.targetTotalMil, sourceSha256: sha256(source), requiresPrimitiveReadbackAndColdOpen: true };
  } catch (error) { return { ok: false, status: 'NOT_VERIFIED', message: String(error.message || error) }; }
}
