/** Exact, project-bound routing diagnostics never turn a failed native DRC into PASS. */
import fs from 'node:fs';
import path from 'node:path';
import {sha256, stableStringify} from './protocol.mjs';
import {layoutFingerprint} from './stages.mjs';
import {layoutDrcEvidence} from '../workflow/lib/quality.mjs';
import {nativeFootprintFor} from '../workflow/lib/native-mechanical-geometry.mjs';
import {nativeRecords} from '../scripts/pcb-native-geometry.mjs';

const SCHEMA = 'pcb-diagnostic-routing-exception/v1';
const STATUS = 'EXCEPTION_ACCEPTED_NOT_VERIFIED';
const TYPES = ['Clearance Error', 'Clearance Error in the same footprint'];
const need = (condition, message) => { if (!condition) throw Error(message); };
const hash = value => sha256(stableStringify(value));
const sorted = values => [...values].sort((a, b) => stableStringify(a).localeCompare(stableStringify(b)));
const same = (a, b) => stableStringify(a) === stableStringify(b);
const isText = value => typeof value === 'string' && value.trim().length > 0;
const uniqueStrings = values => Array.isArray(values) && values.length > 0
  && values.every(isText) && new Set(values).size === values.length;

function nativeContext(raw) {
  need(raw?.ok === true && Array.isArray(raw.docs) && !raw.invalid?.length
    && !raw.unsupportedCopper?.length, 'Complete supported native records are required');
  const docs = raw.docs.filter(doc => ['PCB', 'FOOTPRINT'].includes(doc.docType)
    && Array.isArray(doc.recs) && doc.recs.some(record => !['DOCHEAD', 'META'].includes(record.type)));
  const pcbs = docs.filter(doc => doc.docType === 'PCB');
  need(pcbs.length === 1, 'A unique active native PCB is required');
  const keys = docs.map(doc => doc.docType + ':' + doc.meta?.uuid);
  need(new Set(keys).size === keys.length, 'Duplicate native document identity');
  need(docs.every(doc => isText(doc.meta?.uuid)
    && !doc.recs.some(record => record.type === 'DELETE_DOC' && record.body?.isDelete)), 'Invalid/deleted native document');
  return {docs, pcb: pcbs[0]};
}

function nativeNormalizer(raw, documentUuidMap) {
  const {docs, pcb} = nativeContext(raw);
  need(Array.isArray(documentUuidMap), 'Document UUID mapping must be an explicit array');
  const source = new Set(), current = new Set(), remap = new Map();
  const documentIds = new Set(raw.docs.map(doc => doc.meta?.uuid).filter(isText));
  const objectIds = new Set(docs.flatMap(doc => doc.recs.map(record => record.id)));
  const components = pcb.recs.filter(record => record.type === 'COMPONENT');
  for (const component of components) {
    const bound = nativeFootprintFor(raw, component);
    if (bound.footprint) for (const record of bound.footprint.recs) objectIds.add(component.id + record.id);
  }
  for (const pair of documentUuidMap) {
    need(pair && isText(pair.sourceUuid) && isText(pair.currentUuid)
      && !source.has(pair.sourceUuid) && !current.has(pair.currentUuid), 'Document UUID mapping is not bijective');
    need(documentIds.has(pair.currentUuid), 'UUID mapping may only reference actual native documents');
    need(!objectIds.has(pair.sourceUuid) && !objectIds.has(pair.currentUuid), 'Document mapping cannot rename primitive identities');
    source.add(pair.sourceUuid); current.add(pair.currentUuid);
    need(!remap.has(pair.currentUuid) || remap.get(pair.currentUuid) === pair.sourceUuid, 'Conflicting UUID mapping');
    remap.set(pair.currentUuid, pair.sourceUuid);
  }
  // The single PCB document identity is deliberately independent of copyAndIsolate.
  remap.set(pcb.meta.uuid, '$PCB');
  const normalize = value => Array.isArray(value) ? value.map(normalize)
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalize(item)]))
    : typeof value === 'string' && remap.has(value) ? remap.get(value) : value;
  return {docs, pcb, normalize};
}

/** Only supported PCB copper additions are excluded; footprint/rule/outline changes remain bound. */
export function nativeDiagnosticDesignHash(raw, {documentUuidMap = []} = {}) {
  const {docs, pcb, normalize} = nativeNormalizer(raw, documentUuidMap);
  const copper = new Set(Array.isArray(raw.copperLayers) ? raw.copperLayers : [1, 2]);
  for (const record of pcb.recs) if (record.type === 'LAYER'
    && ['TOP', 'BOTTOM', 'SIGNAL'].includes(record.body?.layerType) && record.body.use !== false) {
    const id = record.idParsed ?? (typeof record.id === 'string' && record.id.startsWith('[') ? JSON.parse(record.id) : record.id);
    if (Array.isArray(id)) copper.add(id[1]);
  }
  const pours = new Set(pcb.recs.filter(record => record.type === 'POUR' && copper.has(record.body?.layerId)).map(record => record.id));
  const isRoutingCopper = record => record.type === 'VIA'
    || ['LINE', 'POUR', 'FILL', 'SOLIDFILL', 'SOLID_FILL'].includes(record.type) && copper.has(record.body?.layerId)
    || record.type === 'POURED' && (copper.has(record.body?.layerId)
      || Array.isArray(record.idParsed) && pours.has(record.idParsed[1]));
  // Native ELE_PLACEHOLDER records allocate primitive IDs. The two-field counter
  // has no geometry; actual records and all their primitive IDs remain bound.
  const isAllocationCounter = record => record.type === 'ELE_PLACEHOLDER'
    && same(Object.keys(record.body || {}).sort(), ['dataType', 'max'])
    && /^[A-Z_]+$/.test(record.body.dataType) && Number.isSafeInteger(record.body.max) && record.body.max >= 0;
  const projection = docs.map(doc => ({docType: doc.docType,
    identity: doc.docType === 'PCB' ? '$PCB' : normalize(doc.meta.uuid),
    records: sorted(doc.recs.filter(record => !['DOCHEAD', 'META'].includes(record.type)
      && !(doc.docType === 'PCB' && (isRoutingCopper(record) || isAllocationCounter(record))))
      .map(record => ({type: record.type, id: record.id, body: normalize(record.body)})))}));
  return hash(sorted(projection));
}

function assertScope(scope) {
  need(scope && isText(scope.ref) && isText(scope.componentId) && isText(scope.ruleName)
    && uniqueStrings(scope.outlineIds) && uniqueStrings(scope.padIds)
    && Number.isSafeInteger(scope.expectedLeafCount) && scope.expectedLeafCount > 0,
  'Explicit reference, identities, rule and positive expected leaf count are required');
  const expectedCounts = scope.expectedCounts;
  if (expectedCounts === undefined) {
    // Keep the original artifact shape valid while making the legacy scope explicit.
    need(scope.expectedLeafCount === 24,
      'Legacy diagnostic scope without expectedCounts must contain exactly 24 leaves');
  } else {
    need(expectedCounts && typeof expectedCounts === 'object' && !Array.isArray(expectedCounts),
      'expectedCounts must be an object keyed by supported DRC group');
    need(same(Object.keys(expectedCounts).sort(), TYPES.slice().sort()),
      'expectedCounts must name exactly the supported DRC groups');
    need(TYPES.every(type => Number.isSafeInteger(expectedCounts[type]) && expectedCounts[type] >= 0),
      'expectedCounts values must be non-negative safe integers');
    need(TYPES.reduce((sum, type) => sum + expectedCounts[type], 0) === scope.expectedLeafCount,
      'expectedLeafCount must equal the sum of expectedCounts');
  }
  need(scope.outlineIds.every(id => !scope.padIds.includes(id)), 'Diagnostic outline/pad identities overlap');
  return expectedCounts === undefined
    ? { [TYPES[0]]: 12, [TYPES[1]]: 12 }
    : {...expectedCounts};
}

function scopeBinding(board, raw, scope, documentUuidMap) {
  assertScope(scope);
  need(board?.readIntegrity?.complete === true && Array.isArray(board.components), 'Complete API board readback is required');
  const targets = board.components.filter(component => component.ref === scope.ref || component.componentId === scope.componentId);
  need(targets.length === 1 && targets[0].ref === scope.ref && targets[0].componentId === scope.componentId,
    'Diagnostic component identity changed');
  const {pcb, normalize} = nativeNormalizer(raw, documentUuidMap);
  const components = pcb.recs.filter(record => record.type === 'COMPONENT'
    && (record.id === scope.componentId || record.body?.attrs?.Designator === scope.ref));
  need(components.length === 1 && components[0].id === scope.componentId
    && components[0].body.attrs.Designator === scope.ref, 'Native diagnostic component is not unique');
  const bound = nativeFootprintFor(raw, components[0]);
  need(bound.footprint, 'Native diagnostic footprint is missing');
  const component = components[0], api = targets[0];
  need(Number.isFinite(component.body.x) && Number.isFinite(component.body.y)
    && Math.abs(component.body.x - api.x) <= .000051 && Math.abs(component.body.y - api.y) <= .000051
    && Math.abs((((component.body.angle ?? 0) - api.rotationDeg) % 360 + 540) % 360 - 180) <= .000001
    && component.body.layerId === api.layerId, 'Native/API diagnostic component pose differs');
  const protectedObjects = [{id: component.id, type: component.type, body: normalize(component.body)}];
  for (const id of scope.padIds) {
    const pads = (api.pads || []).filter(pad => pad.nativeMechanical?.fields?.primitiveId === id);
    need(pads.length === 1 && pads[0].through === false, 'Diagnostic pad is not a unique actual SMT pad');
    const matches = bound.footprint.recs.filter(record => record.type === 'PAD' && component.id + record.id === id);
    need(matches.length === 1 && matches[0].body.layerId === 1, 'Diagnostic source SMT pad identity differs');
    protectedObjects.push({id, type: 'PAD', body: normalize(matches[0].body)});
  }
  for (const id of scope.outlineIds) {
    const globals = pcb.recs.filter(record => record.id === id && record.type === 'POLY' && record.body?.layerId === 11);
    const locals = bound.footprint.recs.filter(record => component.id + record.id === id && record.type === 'POLY' && record.body?.layerId === 11);
    need(globals.length + locals.length === 1, 'Diagnostic board-outline identity differs');
    const record = globals[0] ?? locals[0];
    need(Array.isArray(record.body.path), 'Diagnostic board-outline path is missing');
    protectedObjects.push({id, type: 'POLY', body: normalize(record.body)});
  }
  return {layoutFingerprint: layoutFingerprint(board), nativeDesignHash: nativeDiagnosticDesignHash(raw, {documentUuidMap}),
    scopeObjectHashes: sorted(protectedObjects.map(object => ({id: object.id, type: object.type, sha256: hash(object)})))};
}

function nativeLayerIdFromId(record) {
  let id = record.idParsed;
  if (id === undefined && typeof record.id === 'string' && record.id.startsWith('[')) {
    try { id = JSON.parse(record.id); } catch { return null; }
  }
  return Array.isArray(id) && Number.isSafeInteger(id[1]) ? id[1] : null;
}

function assertSilkscreenLayer(raw, layerId) {
  need([3, 4].includes(layerId), 'Changed PCB attributes must use known silkscreen layer 3 or 4');
  need(!raw.copperLayers?.includes(layerId), 'Silkscreen attribute layer is declared copper');
  const {pcb} = nativeContext(raw);
  const definitions = pcb.recs.filter(record => record.type === 'LAYER'
    && (record.body?.layerId === layerId || nativeLayerIdFromId(record) === layerId));
  need(definitions.length === 1, 'Silkscreen attribute layer definition is missing or ambiguous');
  const definition = definitions[0], expectedType = layerId === 3 ? 'TOP_SILK' : 'BOT_SILK';
  need(definition.body?.layerId === layerId && nativeLayerIdFromId(definition) === layerId
    && definition.body.layerType === expectedType, 'Attribute layer is not a known non-copper silkscreen layer');
}

function referenceRawFromBytes(bytes) {
  const parsed = nativeRecords(bytes.toString('utf8'));
  const pcbs = parsed.docs.filter(doc => doc.docType === 'PCB');
  need(parsed.ok && !parsed.invalid?.length && pcbs.length === 1,
    'Hash-bound native reference is not a complete PCB record set');
  const copperLayers = pcbs[0].recs.filter(record => record.type === 'LAYER'
    && ['TOP', 'BOTTOM', 'SIGNAL'].includes(record.body?.layerType) && record.body.use === true)
    .map(record => record.body.layerId);
  return {...parsed, copperLayers};
}

function normalizedDocumentIdentities(raw, documentUuidMap) {
  const {docs, normalize} = nativeNormalizer(raw, documentUuidMap);
  return sorted(docs.map(doc => ({docType: doc.docType,
    identity: doc.docType === 'PCB' ? '$PCB' : normalize(doc.meta.uuid)})));
}

function proveRenderOrderOnlyChange({raw, expectedHash, actualHash, documentUuidMap, nativeReferenceFiles}) {
  const mismatch = {reason: 'Diagnostic protected design binding changed: nativeDesignHash',
    expectedHash, actualHash};
  const candidates = (Array.isArray(nativeReferenceFiles) ? nativeReferenceFiles : [])
    .filter(file => typeof file?.path === 'string' && path.isAbsolute(file.path)
      && file.path.toLowerCase().endsWith('.epcb2') && /^[a-f0-9]{64}$/.test(file.sha256));
  if (!candidates.length) throw Error(mismatch.reason);
  const failures = [];
  for (const file of candidates) {
    try {
      const before = fs.readFileSync(file.path);
      const referenceFileHash = sha256(before);
      need(referenceFileHash === file.sha256, 'Hash-bound native reference file changed');
      const referenceRaw = referenceRawFromBytes(before);
      need(sha256(fs.readFileSync(file.path)) === referenceFileHash,
        'Hash-bound native reference changed while it was being parsed');
      const current = nativeContext(raw), reference = nativeContext(referenceRaw);
      need(current.pcb.meta.uuid === reference.pcb.meta.uuid,
        'Reference PCB UUID differs from the current native document');
      need(same(normalizedDocumentIdentities(raw, documentUuidMap),
        normalizedDocumentIdentities(referenceRaw, documentUuidMap)),
      'Reference protected document identities do not match the current UUID map');
      const referenceHash = nativeDiagnosticDesignHash(referenceRaw, {documentUuidMap});
      need(referenceHash === expectedHash, 'Reference does not reproduce the original protected design hash');

      const oldAttrs = reference.pcb.recs.filter(record => record.type === 'ATTR');
      const newAttrs = current.pcb.recs.filter(record => record.type === 'ATTR');
      const byId = records => {
        const map = new Map();
        for (const record of records) {
          need(!map.has(record.id), 'Duplicate direct PCB attribute identity prevents equivalence proof');
          map.set(record.id, record);
        }
        return map;
      };
      const oldById = byId(oldAttrs), newById = byId(newAttrs);
      need(oldById.size === newById.size && [...oldById.keys()].every(id => newById.has(id)),
        'Direct PCB attribute identities were added or removed');
      const changes = [];
      for (const [id, before] of oldById) {
        const after = newById.get(id);
        if (same(before.body, after.body)) continue;
        const beforeBody = before.body, afterBody = after.body;
        need(beforeBody && afterBody && Object.hasOwn(beforeBody, 'zIndex') && Object.hasOwn(afterBody, 'zIndex')
          && Number.isSafeInteger(beforeBody.zIndex) && Number.isSafeInteger(afterBody.zIndex),
        'Changed attribute zIndex values must both exist as safe integers');
        const withoutZ = body => Object.fromEntries(Object.entries(body).filter(([key]) => key !== 'zIndex'));
        need(same(withoutZ(beforeBody), withoutZ(afterBody)),
          'A direct PCB attribute changed outside zIndex');
        need(beforeBody.layerId === afterBody.layerId && [3, 4].includes(beforeBody.layerId),
          'Changed PCB attribute layer is not the same known silkscreen layer');
        assertSilkscreenLayer(referenceRaw, beforeBody.layerId);
        assertSilkscreenLayer(raw, afterBody.layerId);
        changes.push({id, key: beforeBody.key, parentId: beforeBody.parentId,
          layerId: beforeBody.layerId, referenceZIndex: beforeBody.zIndex, currentZIndex: afterBody.zIndex});
      }
      const restorations = changes.map(change => ({type: 'ATTR', id: change.id, field: 'zIndex',
        reference: change.referenceZIndex, current: change.currentZIndex}));
      const currentPrimitives = new Map(current.pcb.recs.filter(record => record.type === 'PRIMITIVE')
        .map(record => [record.id, record]));
      for (const [id, before] of reference.pcb.recs.filter(record => record.type === 'PRIMITIVE').map(record => [record.id, record])) {
        const after = currentPrimitives.get(id);
        if (same(before.body, after?.body)) continue;
        need(before.body && after?.body, 'Display primitive identity was added or removed');
        const beforeBody = before.body, afterBody = after.body;
        const allowed = id === '["PRIMITIVE","DRC",0]' ? ['display']
          : id === '["PRIMITIVE",null]' ? ['display','color','pick','transparency','viewMode'] : null;
        need(allowed, 'Changed native display primitive is outside the diagnostic UI-only scope');
        const without = (body, keys) => Object.fromEntries(Object.entries(body).filter(([key])=>!keys.includes(key)));
        need(same(without(beforeBody, allowed), without(afterBody, allowed)),
          'Display primitive changed outside its known UI-only fields');
        for (const field of allowed) if (!same(beforeBody[field], afterBody[field]))
          restorations.push({type:'PRIMITIVE',id,field,reference:structuredClone(beforeBody[field]),current:structuredClone(afterBody[field])});
      }
      need(restorations.length > 0, 'Native hash mismatch contains no proven render-state change');
      const restored = structuredClone(raw), restoredPcb = nativeContext(restored).pcb;
      for (const item of restorations) {
        const record = restoredPcb.recs.find(candidate => candidate.type === item.type && candidate.id === item.id);
        need(record, 'Restoration target disappeared');
        if(item.reference === undefined) delete record.body[item.field]; else record.body[item.field] = structuredClone(item.reference);
      }
      const restoredHash = nativeDiagnosticDesignHash(restored, {documentUuidMap});
      need(restoredHash === referenceHash && restoredHash === expectedHash,
        'Restoring only proven render-state fields does not reproduce the original protected design hash');
      return {kind: 'PCB_RENDER_STATE_ONLY', strictFailure: mismatch,
        reference: {path: file.path, fileSha256: referenceFileHash, nativeDesignHash: referenceHash},
        currentNativeDesignHash: actualHash, restoredNativeDesignHash: restoredHash,
        pcbUuid: current.pcb.meta.uuid, documentIdentities: normalizedDocumentIdentities(raw, documentUuidMap), changes, restorations,
        status: 'DIAGNOSTIC_ONLY_NOT_VERIFIED', manufacturingAllowed: false};
    } catch (error) {
      failures.push({path: file.path, reason: error.message});
    }
  }
  throw Error(`${mismatch.reason} (reference equivalence rejected: ${failures.map(x => `${x.path}: ${x.reason}`).join('; ')})`);
}

function hiddenErrors(value, expected, location = []) {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) { value.forEach((item, index) => hiddenErrors(item, expected, [...location, String(index)])); return; }
  if (Object.hasOwn(value, 'errorType') && location.length) {
    need(same(location, ['explanation', 'errData']) && expected.includes(value.errorType), 'Hidden or unsupported nested DRC error');
  }
  for (const [key, item] of Object.entries(value)) hiddenErrors(item, expected, [...location, key]);
}

function signatureBody(value) {
  if (Array.isArray(value)) return value.map(signatureBody);
  if (!value || typeof value !== 'object') return value;
  // Enumeration indices and UI visibility are not geometry. All engineering fields remain exact.
  return Object.fromEntries(Object.entries(value).filter(([key, item]) =>
    !(['globalIndex', 'parentId'].includes(key) && typeof item === 'string'
      || key === 'visible' && typeof item === 'boolean'
      || key === 'errData' && item && typeof item === 'object' && !Array.isArray(item)
        && Object.keys(item).every(name => name === 'globalIndex')))
    .map(([key, item]) => [key, signatureBody(item)]));
}
function drcSignatures(board, scope, reviewedBoard = null) {
  const expectedCounts = assertScope(scope);
  need(!board?.drcError && !board?.drcUnavailable && Array.isArray(board?.drc), 'Fresh complete native DRC is required');
  const signatures = [], pairs = new Set(), outlineIds = new Set(), padIds = new Set(), counts = Object.fromEntries(TYPES.map(type => [type, 0]));
  const reviewedLeaves = new Map();
  if (reviewedBoard) {
    need(Array.isArray(reviewedBoard.drc), 'Reviewed DRC evidence is required for display canonicalization');
    const collect = (node, group) => {
      if (Array.isArray(node?.list)) { node.list.forEach(child => collect(child, group)); return; }
      if (group === TYPES[1] && Array.isArray(node?.objs) && node.objs.length === 2)
        reviewedLeaves.set(node.objs[0] + '|' + node.objs[1], {group, leaf: node});
    };
    for (const row of reviewedBoard.drc) if ([...TYPES, 'Connection Error'].includes(row?.name)) collect(row, row.name);
  }
  let connectionErrors = 0;
  const visit = (node, group) => {
    need(node && typeof node === 'object' && !Array.isArray(node), 'Malformed DRC node');
    if (Array.isArray(node.list)) {
      need(!Object.hasOwn(node, 'errorType'), 'DRC group contains a hidden error record');
      for (const [key, item] of Object.entries(node)) if (key !== 'list') hiddenErrors(item, [], [key]);
      const count = node.list.reduce((sum, child) => sum + visit(child, group), 0);
      need(node.count === undefined || Number.isInteger(node.count) && node.count === count, 'DRC group count is incomplete');
      return count;
    }
    need(!Object.hasOwn(node, 'list'), 'Malformed DRC list');
    if (group === 'Connection Error') {
      need(['Connection Error', 'No Connection'].includes(node.errorType), 'Nonconnection error hidden in connection group');
      hiddenErrors(node, ['Connection Error', 'No Connection']);
      connectionErrors++;
      return 1;
    }
    need(TYPES.includes(group) && node.errorType === group && node.errorObjType === 'Board Outline to SMD Pad'
      && node.ruleName === scope.ruleName && node.ruleTypeName === 'Safe Spacing', 'Diagnostic DRC type or rule is outside the authorized scope');
    hiddenErrors(node, ['Safe Spacing']);
    need(Array.isArray(node.objs) && node.objs.length === 2 && scope.outlineIds.includes(node.objs[0])
      && scope.padIds.includes(node.objs[1]), 'Diagnostic DRC object identity is outside the authorized scope');
    const data = node.explanation?.errData;
    const param = node.explanation?.param || {};
    need(typeof param.minDistance === 'string' && /^\d+(?:\.\d+)?mil$/.test(param.minDistance)
      && typeof param.shouldBe === 'string' && /^>= \d+(?:\.\d+)?mil$/.test(param.shouldBe),
    'Native diagnostic display text is missing or unsupported');
    need(node.obj1?.typeName === 'Board Outline' && node.obj2?.typeName === 'SMD Pad'
      && isText(node.obj2.suffix) && node.obj2.suffix.includes(': ' + scope.ref + '_')
      && data?.obj1 === node.objs[0] && data?.obj2 === node.objs[1]
      && data.obj1Type === 'Board Outline' && data.obj2Type === 'SMD Pad'
      && data.name === scope.ruleName && data.errorType === 'Safe Spacing'
      && data.isInSameComponent === (group === TYPES[1])
      && Array.isArray(data.layerIds) && same(data.layerIds, [1])
      && Number.isFinite(data.minDistance) && Number.isFinite(data.clearance)
      && data.minDistance >= 0 && data.minDistance < data.clearance,
    'Incomplete or inconsistent native diagnostic error data');
    if (group === TYPES[1]) need(node.objs[0].startsWith(scope.componentId), 'Same-footprint outline belongs to another component');
    else need(!node.objs[0].startsWith(scope.componentId), 'Global outline error was reclassified as footprint geometry');
    const pair = hash({group, outlineId: node.objs[0], padId: node.objs[1]});
    need(!pairs.has(pair), 'Duplicate native diagnostic object pair is not allowed');
    pairs.add(pair);
    counts[group]++; outlineIds.add(node.objs[0]); padIds.add(node.objs[1]);
    // Display labels can be shortened after reopen. Bind the approved leaf by object pair,
    // after validating every non-display engineering field below.
    const reviewedLeaf = reviewedLeaves.get(node.objs[0] + '|' + node.objs[1]);
    need(!reviewedLeaf || reviewedLeaf.group === group && reviewedLeaf.leaf,
      'Current diagnostic leaf has no matching reviewed display record');
    const engineering = leaf => {
      const copy = structuredClone(leaf);
      const body = copy.explanation;
      if (group === TYPES[1] && body?.param) {
        body.param.minDistance = body.errData?.minDistance + 'mil';
        body.param.shouldBe = '>= ' + body.errData?.clearance + 'mil';
      }
      return signatureBody(copy);
    };
    if (reviewedLeaf) {
      const shrink = leaf => {
        const copy = engineering(leaf);
        if (copy.obj1) copy.obj1.suffix = null;
        if (copy.obj2) copy.obj2.suffix = null;
        if (copy.explanation?.errData) { copy.explanation.errData.obj1Suffix = null; copy.explanation.errData.obj2Suffix = null; }
        return copy;
      };
      need(same(shrink(node), shrink(reviewedLeaf.leaf)), 'Current diagnostic engineering fields differ from the approved leaf');
    }
    signatures.push(hash({group, leaf: engineering(reviewedLeaf?.leaf || node)}));
    return 1;
  };
  for (const row of board.drc) {
    const node = typeof row === 'string' ? JSON.parse(row) : row;
    need(node && [...TYPES, 'Connection Error'].includes(node.name), 'Unsupported native DRC group');
    need(Array.isArray(node.list), 'Native DRC root is incomplete');
    visit(node, node.name);
  }
  need(signatures.length === scope.expectedLeafCount
    && TYPES.every(type => counts[type] === expectedCounts[type]),
  'Native DRC leaves do not match the explicitly authorized counts');
  need(new Set(signatures).size === signatures.length,
    'Duplicate native diagnostic leaves are not allowed');
  need(same([...outlineIds].sort(), [...scope.outlineIds].sort()) && same([...padIds].sort(), [...scope.padIds].sort()),
    'Diagnostic scope must exactly match the referenced native objects');
  return {signatures: signatures.sort(), counts, connectionErrors};
}

function authorizationValid(authorization) {
  need(authorization?.approved === true && authorization.approvedBy === 'user'
    && isText(authorization.source) && isText(authorization.at) && Number.isFinite(Date.parse(authorization.at)),
  'Explicit user diagnostic authorization with source and timestamp is required');
}

/** Build once from the exact failed cold layout, then hash-bind the artifact in project constraints. */
export function buildDiagnosticRoutingException({board, raw, scope, authorization, documentUuidMap = []}) {
  authorizationValid(authorization);
  const binding = scopeBinding(board, raw, scope, documentUuidMap);
  const drc = drcSignatures(board, scope), nativeDrcGate = layoutDrcEvidence(board);
  need(nativeDrcGate.ok === false && nativeDrcGate.status === 'FAIL', 'The original native DRC failure must remain visible');
  const body = {schema: SCHEMA, status: STATUS, scope: structuredClone(scope), authorization: structuredClone(authorization),
    ...binding, signatures: drc.signatures, counts: drc.counts, nativeDrcGate,
    manufacturingAllowed: false, productionReady: false};
  return {...body, exceptionHash: hash(body)};
}

/** Binding-only check for later copper actions; no fresh DRC acceptance is asserted here. */
export function verifyDiagnosticRoutingBinding({board, raw, exception, documentUuidMap = [], nativeReferenceFiles = []}) {
  try {
    need(exception?.schema === SCHEMA && exception.status === STATUS && exception.manufacturingAllowed === false
      && exception.productionReady === false, 'Invalid diagnostic exception artifact');
    const {exceptionHash, ...body} = exception;
    need(isText(exceptionHash) && hash(body) === exceptionHash, 'Diagnostic exception content hash changed');
    authorizationValid(exception.authorization);
    const expectedCounts = assertScope(exception.scope);
    need(exception.nativeDrcGate?.ok === false && exception.nativeDrcGate.status === 'FAIL'
      && exception.signatures?.length === exception.scope.expectedLeafCount
      && exception.signatures.every(value => /^[0-9a-f]{64}$/.test(value))
      && same([...exception.signatures].sort(), exception.signatures)
      && new Set(exception.signatures).size === exception.signatures.length
      && exception.counts && same(Object.keys(exception.counts).sort(), TYPES.slice().sort())
      && TYPES.every(type => exception.counts[type] === expectedCounts[type]),
    'Diagnostic artifact hides its original failure or exact leaf set');
    const binding = scopeBinding(board, raw, exception.scope, documentUuidMap);
    for (const key of ['layoutFingerprint', 'scopeObjectHashes'])
      need(same(binding[key], exception[key]), 'Diagnostic protected design binding changed: ' + key);
    const nativeDesignEquivalence = same(binding.nativeDesignHash, exception.nativeDesignHash) ? null
      : proveRenderOrderOnlyChange({raw, expectedHash: exception.nativeDesignHash,
        actualHash: binding.nativeDesignHash, documentUuidMap, nativeReferenceFiles});
    return {ok: true, status: 'DIAGNOSTIC_BINDING_CURRENT', routingAllowed: true,
      manufacturingAllowed: false, exceptionHash, nativeDrcGate: exception.nativeDrcGate,
      ...(nativeDesignEquivalence ? {nativeDesignEquivalence} : {}),
      scope: 'Layout/native design binding only; no fresh native DRC acceptance'};
  } catch (error) {
    return {ok: false, status: 'NOT_VERIFIED', routingAllowed: false, manufacturingAllowed: false, reason: error.message};
  }
}

/** Full review check: an extra, missing, duplicated or changed engineering leaf rejects the exception. */
export function evaluateDiagnosticRoutingException({board, raw, exception, documentUuidMap = [], nativeReferenceFiles = [], reviewedBoard = null}) {
  const nativeDrcGate = layoutDrcEvidence(board);
  try {
    const binding = verifyDiagnosticRoutingBinding({board, raw, exception, documentUuidMap, nativeReferenceFiles});
    need(binding.ok, binding.reason);
    const drc = drcSignatures(board, exception.scope, reviewedBoard);
    need(same(drc.signatures, exception.signatures) && same(drc.counts, exception.counts),
      'Native DRC leaves differ from the exact authorized multiset');
    need(nativeDrcGate.ok === false && nativeDrcGate.status === 'FAIL', 'Native DRC failure must not be reported as PASS');
    return {...binding, status: STATUS, nativeDrcGate, acceptedDiagnosticLeaves: drc.signatures.length,
      connectionErrors: drc.connectionErrors, scope: 'Explicit project diagnostic continuation only; native DRC and manufacturing remain failed/unverified'};
  } catch (error) {
    return {ok: false, status: 'NOT_VERIFIED', routingAllowed: false, manufacturingAllowed: false, nativeDrcGate, reason: error.message};
  }
}












