import crypto from 'node:crypto';
import { planStackupThickness } from './stackup-source.mjs';

const assert = (condition, message) => { if (!condition) throw Error(message); };
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const stable = value => JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);

// Public epro2 exports concatenate document sources; only one bound PCB may change.
export function planStackupProjectSource({ projectSource, plan }) {
  assert(plan?.schema === 'pcb-source-stackup/v1', 'A guarded stackup plan is required');
  const regenerated = planStackupThickness({ source: plan.expected.source, projectUuid: plan.projectUuid,
    pcbUuid: plan.pcbUuid, nativeStackup: plan.expected.nativeStackup, target: plan.target });
  assert(stable(regenerated) === stable(plan), 'Stackup plan integrity failed');
  assert(typeof projectSource === 'string' && projectSource.length > 0, 'Exported project source is required');
  const lines = projectSource.match(/[^\n]*\n|[^\n]+$/g) || [];
  const last = lines.reduce((found, raw, index) => raw.trim() ? index : found, -1);
  const documents = [], identities = new Set();
  let current;
  for (const [lineIndex, raw] of lines.entries()) {
    const text = raw.replace(/\r?\n$/, '');
    if (!text.trim()) continue;
    const split = text.indexOf('||'), terminated = text.endsWith('|');
    assert(split > 0 && (terminated || lineIndex === last), 'Malformed exported source record');
    const head = JSON.parse(text.slice(0, split));
    const payload = text.slice(split + 2, terminated ? -1 : undefined);
    assert(payload.trim(), 'Exported source tombstones are unsupported');
    const body = JSON.parse(payload);
    assert(body && typeof body === 'object' && !Array.isArray(body), 'Invalid exported source payload');
    if (head.type === 'DOCHEAD') {
      assert(typeof body.docType === 'string' && typeof body.uuid === 'string' && body.uuid, 'Exported document identity is required');
      const key = JSON.stringify([body.docType, body.uuid]);
      assert(!identities.has(key), 'Duplicate exported document identity');
      identities.add(key);
      current = { type: body.docType, uuid: body.uuid, records: [], recordKeys: new Set() };
      documents.push(current);
    }
    assert(current && typeof head.type === 'string' && head.type, 'Source record has no document');
    const key = head.type === 'DOCHEAD' ? 'DOCHEAD' : JSON.stringify([head.type, head.id]);
    assert((head.type === 'DOCHEAD' || head.id !== undefined) && !current.recordKeys.has(key), 'Ambiguous exported source record');
    current.recordKeys.add(key);
    current.records.push({ head, body, lineIndex, raw, terminated, prefix: text.slice(0, split + 2),
      newline: raw.endsWith('\r\n') ? '\r\n' : raw.endsWith('\n') ? '\n' : '' });
  }
  const pcbs = documents.filter(document => document.type === 'PCB' && document.uuid === plan.pcbUuid);
  assert(pcbs.length === 1, 'Expected one bound PCB in the exported project');
  const pcb = pcbs[0], plannedLines = [...lines], changedLines = new Set(), changes = [];
  const physical = pcb.records.filter(record => record.head.type === 'LAYER_PHYS');
  assert(physical.length === plan.expected.nativeStackup.layers.length, 'Exported physical layer set differs');
  const seenLayers = new Set(), metadataReadbackRequired = [];
  for (const record of physical) {
    const identity = JSON.parse(record.head.id);
    assert(Array.isArray(identity) && identity.length === 2 && identity[0] === 'LAYER_PHYS'
      && Number.isInteger(identity[1]) && !seenLayers.has(identity[1]), 'Ambiguous exported physical layer identity');
    seenLayers.add(identity[1]);
    const original = plan.expected.nativeStackup.layers.find(layer => layer.layerId === identity[1]);
    assert(original, 'Unexpected exported physical layer');
    assert(typeof record.body.thickness === 'number' && Number.isFinite(record.body.thickness)
      && Math.abs(record.body.thickness - Math.round(original.thickness * 1000) / 1000) <= 1e-9,
    'Exported physical thickness is stale');
    const change = plan.changes.find(item => item.layerId === identity[1]);
    for (const field of ['material', 'permittivity', 'lossTangent', 'isKeepIsland', 'zIndex']) {
      if (stable(record.body[field]) === stable(original[field])) continue;
      assert(!change, 'Exported changed-layer physical metadata differs: ' + field);
      // Preserve export bytes. Native import must prove the original physical values; no default conversion is inferred.
      metadataReadbackRequired.push({ layerId: identity[1], field, exportedValue: record.body[field], nativeValue: original[field] });
    }
    if (!change) continue;
    assert(change.recordId === record.head.id && change.beforeMil === record.body.thickness, 'Changed physical layer binding differs');
    const after = { ...record.body, thickness: change.afterMil };
    plannedLines[record.lineIndex] = record.prefix + JSON.stringify(after) + (record.terminated ? '|' : '') + record.newline;
    changedLines.add(record.lineIndex);
    changes.push({ line: record.lineIndex + 1, layerId: identity[1], beforeMil: record.body.thickness, afterMil: change.afterMil });
  }
  assert(changes.length === plan.changes.length, 'Exported project omits a requested physical layer change');
  const afterProjectSource = plannedLines.join('');
  const protection = documents.map(document => {
    const protectedRecords = document.records.filter(record => !changedLines.has(record.lineIndex));
    const before = protectedRecords.map(record => record.raw).join('');
    const after = protectedRecords.map(record => plannedLines[record.lineIndex]).join('');
    assert(before === after, 'Protected exported source records changed');
    return { docType: document.type, uuid: document.uuid, protectedRecords: protectedRecords.length,
      protectedSha256: sha256(before), whollyUnchanged: !document.records.some(record => changedLines.has(record.lineIndex)) };
  });
  assert(lines.every((raw, index) => changedLines.has(index) || raw === plannedLines[index]), 'Unrelated project bytes changed');
  return { schema: 'pcb-stackup-project-source/v1', projectUuid: plan.projectUuid, pcbUuid: plan.pcbUuid,
    beforeSha256: sha256(projectSource), afterSha256: sha256(afterProjectSource), afterProjectSource, changes, protection,
    metadataReadbackRequired,
    status: 'PLANNED_FOR_PUBLIC_IMPORT',
    pendingChecks: ['PUBLIC_NATIVE_IMPORT', 'ALL_NATIVE_PHYSICAL_METADATA', 'PRIMITIVE_AND_NETLIST_EQUIVALENCE', 'WRITER_CLOSE', 'COLD_OPEN_STACKUP'] };
}
