/** Read-only source facts. These reports never settle writes or grant approval. */
import fs from 'node:fs';
import path from 'node:path';
import {sha256, stableStringify} from './protocol.mjs';
import {projectFiles} from './versions.mjs';
import {projectFileManifest} from './project-manifest.mjs';
import {nativeRecords} from '../scripts/pcb-native-geometry.mjs';

const need = (condition, message) => { if (!condition) throw Error(message); };
const same = (a, b) => stableStringify(a) === stableStringify(b);
const digest = value => sha256(stableStringify(value));
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const normalized = file => path.resolve(file);
const hashPattern = /^[a-f0-9]{64}$/;
const nativeExtension = /\.(eprj3|epcb2|esch2|ecfg|epan2|evar)$/i;

function contained(root, file) {
  const relative = path.relative(root, normalized(file));
  need(relative && relative !== '..' && !relative.startsWith('..' + path.sep)
    && !path.isAbsolute(relative), 'Archive entry escapes its root');
  return relative.replaceAll('\\', '/');
}

export function auditFrozenVersion({projectPath, expectedManifestSha256}) {
  need(hashPattern.test(expectedManifestSha256 || ''), 'An independently bound manifest hash is required');
  const root = path.dirname(normalized(projectPath));
  need(!fs.lstatSync(root).isSymbolicLink(), 'Archive root is a link');
  const file = path.join(root, 'version-manifest.json');
  const actualManifestSha256 = sha256(fs.readFileSync(file));
  need(actualManifestSha256 === expectedManifestSha256, 'Frozen manifest hash differs from its evidence binding');
  const manifest = readJson(file);
  need(normalized(manifest.dir) === root && normalized(manifest.projectPath) === normalized(projectPath),
    'Archive identity differs from its bound project');
  need(Array.isArray(manifest.files) && manifest.files.length > 0, 'Archive inventory is missing');
  const expected = new Map();
  for (const entry of manifest.files) {
    need(entry && path.isAbsolute(entry.path) && hashPattern.test(entry.sha256 || ''), 'Malformed archive entry');
    const relative = contained(root, entry.path);
    need(relative !== 'version-manifest.json' && !expected.has(relative), 'Archive inventory repeats or includes itself');
    expected.set(relative, entry.sha256);
  }
  need(expected.has(path.basename(projectPath)), 'Archive inventory lacks its project index');
  const actual = projectFiles(root).filter(entry => normalized(entry.path) !== file);
  const mismatches = [];
  for (const entry of actual) {
    const relative = contained(root, entry.path), bound = expected.get(relative);
    if (bound !== entry.sha256) mismatches.push({path: relative, expected: bound ?? null, actual: entry.sha256,
      kind: bound ? 'changed' : 'extra', native: nativeExtension.test(relative)});
    expected.delete(relative);
  }
  for (const [relative, hash] of expected) mismatches.push({path: relative, expected: hash, actual: null,
    kind: 'missing', native: nativeExtension.test(relative)});
  return {schema: 'pcb-frozen-source-audit/v1', ok: mismatches.length === 0, projectPath: normalized(projectPath),
    manifestSha256: actualManifestSha256, filesChecked: actual.length, mismatches,
    nativeFilesIntact: !mismatches.some(item => item.native), grantsRecovery: false};
}

function uuidMapping(before, after) {
  const map = new Map(), targets = new Set();
  for (const group of ['boards', 'schematics', 'sheets', 'pcbs']) {
    const a = Object.entries(before.profile?.[group] || {}), b = Object.entries(after.profile?.[group] || {});
    need(a.length === b.length && a.length > 0, 'Project document inventory differs: ' + group);
    for (const [id, body] of a) {
      const label = body.title ?? body.name;
      need(typeof label === 'string' && label.length > 0 && id === body.uuid, 'Malformed source document identity');
      need(a.filter(([, value]) => (value.title ?? value.name) === label).length === 1, 'Ambiguous source document label');
      const matches = b.filter(([, value]) => (value.title ?? value.name) === label);
      need(matches.length === 1, 'Ambiguous destination document label');
      const [target, targetBody] = matches[0];
      need(targetBody.uuid === target && !map.has(id) && !targets.has(target)
        && /^(?:[a-f0-9]{16}|[a-f0-9]{32})$/.test(id)
        && /^(?:[a-f0-9]{16}|[a-f0-9]{32})$/.test(target), 'Document UUID mapping is not one-to-one');
      map.set(id, target); targets.add(target);
    }
  }
  return map;
}

function remap(value, map) {
  if (typeof value === 'string') return value.replace(/(?<![a-fA-F0-9])(?:[a-fA-F0-9]{32}|[a-fA-F0-9]{16})(?![a-fA-F0-9])/g,
    token => map.get(token) ?? token);
  if (Array.isArray(value)) return value.map(item => remap(item, map));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .map(([key, item]) => [map.get(key) ?? key, remap(item, map)]));
  return value;
}

function parseNative(file) {
  const text = fs.readFileSync(file, 'utf8'), parsed = nativeRecords(text);
  need(parsed.ok, 'Native document could not be completely parsed: ' + path.basename(file));
  const rawDocs = [], docHeaders = [];
  let rawDoc;
  for (const line of text.split(/\r?\n/).filter(line => line.trim())) {
    const separator = line.indexOf('||'), header = JSON.parse(line.slice(0, separator));
    need(Object.keys(header).every(key => ['type', 'id', 'ticket'].includes(key))
      && ((header.type === 'DOCHEAD' && !Object.hasOwn(header, 'ticket'))
        || (Number.isSafeInteger(header.ticket) && header.ticket >= 0)), 'Unknown native record header');
    const payload = line.slice(separator + 2).replace(/\|$/, '');
    const body = payload ? JSON.parse(payload) : null;
    if (header.type === 'DOCHEAD') {
      rawDoc = new Map(); rawDocs.push(rawDoc);
      const {ticket, ...semantics} = header;
      docHeaders.push(semantics);
    }
    else rawDoc.set(header.type + ':' + JSON.stringify(header.id), body);
  }
  const docs = new Map();
  for (const [index, doc] of parsed.docs.entries()) {
    need(typeof doc.meta.uuid === 'string' && !docs.has(doc.meta.uuid), 'Native document UUID repeats');
    need(!doc.recs.some(record => record.type === 'DELETE_DOC' && record.body?.isDelete), 'Native document is deleted');
    doc.headerSemantics = docHeaders[index];
    // The geometry parser derives attrs from ATTR. Compare saved bodies without that overlay.
    doc.recs = doc.recs.map(record => ({...record, body: rawDocs[index].get(record.type + ':' + JSON.stringify(record.id))}));
    docs.set(doc.meta.uuid, doc);
  }
  return docs;
}

const recordKey = record => record.type + ':' + JSON.stringify(record.id);

/** Exact field transitions must be supplied by the caller and remain in the report. */
export function auditNativeEvolution({beforeProjectPath, afterProjectPath, transitions = []}) {
  const beforeRoot = path.dirname(normalized(beforeProjectPath)), afterRoot = path.dirname(normalized(afterProjectPath));
  need(beforeRoot !== afterRoot, 'Source audit requires distinct projects');
  const before = readJson(beforeProjectPath), after = readJson(afterProjectPath), map = uuidMapping(before, after);
  const rules = transitions.map(rule => {
    need(rule && ['index', 'document-meta'].includes(rule.scope) && typeof rule.file === 'string'
      && typeof rule.field === 'string' && Object.hasOwn(rule, 'before') && Object.hasOwn(rule, 'after')
      && Number.isSafeInteger(rule.count) && rule.count > 0 && !same(rule.before, rule.after), 'Malformed exact transition');
    if (rule.scope === 'document-meta') need(['client', 'version', 'updateTime'].includes(rule.field), 'Unapproved document metadata field');
    return {...rule, used: 0};
  });
  const convert = (a, b, scope, file) => {
    const result = structuredClone(a);
    for (const rule of rules.filter(rule => rule.scope === scope && rule.file === file)) {
      const parts = rule.field.split('/'), last = parts.pop();
      let x = result, y = b;
      for (const part of parts) { x = x?.[part]; y = y?.[part]; }
      if (x && y && Object.hasOwn(x, last) && Object.hasOwn(y, last)
        && same(x[last], rule.before) && same(y[last], rule.after)) {
        x[last] = structuredClone(rule.after); rule.used++;
      }
    }
    return result;
  };
  // Only naming/UUID isolation and explicitly enumerated save metadata may vary.
  need(before.name === path.basename(beforeProjectPath, '.eprj3')
    && after.name === path.basename(afterProjectPath, '.eprj3'), 'Project name is not bound to its index filename');
  const mappedIndex = remap(before, map); mappedIndex.name = after.name;
  for (const rule of rules.filter(rule => rule.scope === 'index')) {
    const pcbIds = Object.keys(after.profile.pcbs);
    need(rule.file === '@index' && pcbIds.some(id => ['version', 'updateTime']
      .some(field => rule.field === 'profile/pcbs/' + id + '/' + field)), 'Unapproved index metadata field');
  }
  need(same(convert(mappedIndex, after, 'index', '@index'), after), 'Protected project index changed');
  const manifest = (project, root) => projectFileManifest(project).map(entry => ({...entry,
    key: entry.path === path.basename(project) ? '@index' : entry.path, full: path.join(root, entry.path)}));
  const aFiles = manifest(beforeProjectPath, beforeRoot), bFiles = manifest(afterProjectPath, afterRoot);
  need(same(aFiles.map(entry => entry.key).sort(), bFiles.map(entry => entry.key).sort()), 'Native file inventory changed');
  const reports = [], totals = {}, nativeDocuments = [], protectedRecords = [];
  for (const source of aFiles.filter(entry => entry.key !== '@index')) {
    need(/\.(epcb2|esch2|ecfg)$/i.test(source.key), 'Unsupported native source format: ' + source.key);
    const target = bFiles.find(entry => entry.key === source.key), aDocs = parseNative(source.full), bDocs = parseNative(target.full);
    need(aDocs.size === bDocs.size, 'Native document count changed: ' + source.key);
    const fileReport = {file: source.key, documents: aDocs.size, preservedRecords: 0, additions: {}};
    for (const [uuid, aDoc] of aDocs) {
      const mappedUuid = map.get(uuid) ?? uuid, bDoc = bDocs.get(mappedUuid);
      need(bDoc && aDoc.docType === bDoc.docType, 'Native document identity changed: ' + source.key);
      need(same(aDoc.headerSemantics, bDoc.headerSemantics), 'Protected document header changed: ' + source.key);
      const mappedMeta = remap(aDoc.meta, map);
      need(same(convert(mappedMeta, bDoc.meta, 'document-meta', source.key), bDoc.meta), 'Protected document metadata changed: ' + source.key);
      nativeDocuments.push({file: source.key, uuid: mappedUuid, docType: bDoc.docType, meta: bDoc.meta});
      const sourceRecords = new Map(aDoc.recs.map(record => [recordKey(record), record]));
      const targetRecords = new Map(bDoc.recs.map(record => [recordKey(record), record]));
      if (aDoc.docType === 'PCB') need(!aDoc.recs.some(record => ['LINE', 'VIA', 'POUR', 'POURED', 'FILL', 'TEARDROP', 'REGION'].includes(record.type)),
        'Before project is not a pure layout');
      for (const [key, record] of sourceRecords) {
        const actual = targetRecords.get(key);
        need(actual && same(remap(record.body, map), actual.body), 'Protected native record changed: ' + source.key + ':' + record.type + ':' + record.id);
        fileReport.preservedRecords++;
        protectedRecords.push({file: source.key, uuid: mappedUuid, key, body: actual.body});
      }
      const copperLayers = new Set(bDoc.recs.filter(record => record.type === 'LAYER'
        && record.body.use === true && ['TOP', 'BOTTOM', 'SIGNAL'].includes(record.body.layerType)).map(record => record.body.layerId));
      const nets = new Set(bDoc.recs.filter(record => record.type === 'PAD_NET').map(record => record.body.padNet).filter(Boolean));
      for (const [key, record] of targetRecords) {
        if (sourceRecords.has(key)) continue;
        need(aDoc.docType === 'PCB' && ['LINE', 'VIA', 'POUR', 'POURED'].includes(record.type), 'Unsupported native addition: ' + record.type);
        if (record.type === 'POURED') {
          need(Array.isArray(record.idParsed) && record.idParsed.length === 2 && record.idParsed[0] === 'POURED'
            && bDoc.recs.some(candidate => candidate.type === 'POUR' && candidate.id === record.idParsed[1]), 'Orphan pour cache');
        } else {
          need(nets.has(record.body.netName), 'Added copper has an unknown net');
          if (record.type !== 'VIA') need(copperLayers.has(record.body.layerId), 'Added copper has an inactive or non-copper layer');
        }
        fileReport.additions[record.type] = (fileReport.additions[record.type] || 0) + 1;
        totals[record.type] = (totals[record.type] || 0) + 1;
      }
    }
    reports.push(fileReport);
  }
  for (const rule of rules) need(rule.used === rule.count, 'Exact metadata transition count differs: ' + rule.file + ':' + rule.field);
  need(same(projectFileManifest(beforeProjectPath), aFiles.map(({full, key, ...entry}) => entry))
    && same(projectFileManifest(afterProjectPath), bFiles.map(({full, key, ...entry}) => entry)),
  'Native files changed during source audit');
  return {schema: 'pcb-native-source-evolution/v1', ok: true, sourceFactsOnly: true, grantsRecovery: false,
    beforeProjectPath: normalized(beforeProjectPath), afterProjectPath: normalized(afterProjectPath),
    uuidMap: Object.fromEntries(map), files: reports, additions: totals,
    protectedRecordsSha256: digest(protectedRecords), documentMetadataSha256: digest(nativeDocuments),
    transitions: rules, nativeFilesBefore: aFiles.map(({full, key, ...entry}) => entry),
    nativeFilesAfter: bFiles.map(({full, key, ...entry}) => entry),
    notVerified: ['pending-write-resolution', 'copper-ownership', 'native-cold-open', 'drc', 'connectivity', 'routing-approval']};
}
