/* Source-first single-component layout patch for PCB documents.
 * EDA 4.1.93 has no PCB Source API. The supported beta document-source
 * interface is the closest source-level path. This script only rewrites one
 * uniquely identified COMPONENT record and ATTR coordinates belonging to that
 * same component, then reports exact before/after hashes for independent
 * primitive readback. It never edits .epcb2 on disk directly.
 */
const __raw = __CLI__.args || {};
let A = __raw;
if (__raw.__argsFile) {
  const f = await eda.sys_FileSystem.readFileFromFileSystem(__raw.__argsFile);
  if (!f) throw new Error('args file unreadable');
  A = JSON.parse(await f.text());
}
const out = { ok: false, beforeSha256: null, afterSha256: null, updated: [], attrs: [] };
// The EDA injected runtime may not expose WebCrypto. This is a deterministic
// source-text fingerprint for evidence only; primitive readback remains the
// authority for acceptance.
const sha = text => {
  let a = 0x811c9dc5, b = 0x9e3779b9 >>> 0, c = 0x85ebca6b >>> 0;
  for (let i = 0; i < text.length; i++) {
    const x = text.charCodeAt(i);
    a ^= x; a = Math.imul(a, 0x01000193) >>> 0;
    b = Math.imul(b ^ x, 0x5bd1e995) >>> 0;
    c = Math.imul(c + x + i, 0x27d4eb2d) >>> 0;
  }
  return [a,b,c,text.length>>>0].map(x=>x.toString(16).padStart(8,'0')).join('');
};
const one = (line, label) => {
  if (typeof line !== 'string') throw new Error('source line missing: ' + label);
  const split = line.indexOf('||');
  if (split < 0) throw new Error('source record missing delimiter: ' + label);
  const raw = line.slice(split + 2);
  const terminated = /\|\s*$/.test(raw);
  const payload = terminated ? raw.replace(/\|\s*$/, '') : raw;
  return { head: JSON.parse(line.slice(0, split)), body: JSON.parse(payload), terminated };
};
const join = rec => JSON.stringify(rec.head) + '||' + JSON.stringify(rec.body) + (rec.terminated === false ? '' : '|');
const errorMessage = value => {
  if (typeof value === 'string') return value;
  if (value && typeof value.message === 'string') return value.message;
  if (value && typeof value.message === 'object') value = value.message;
  try { return JSON.stringify(value); } catch { return String(value); }
};
const safeJson = value => { try { return JSON.stringify(value); } catch { return '{}'; } };
const stable = value => value && typeof value === 'object' ? Array.isArray(value) ? '[' + value.map(stable).join(',') + ']'
  : '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + stable(value[k])).join(',') + '}' : JSON.stringify(value);
try {
  if (A.action !== 'move_component' || !A.target?.ref || !Number.isFinite(A.parameters?.x) || !Number.isFinite(A.parameters?.y)) throw new Error('source layout requires move_component with target.ref and x/y');
  const src = await eda.sys_FileManager.getDocumentSource();
  if (typeof src !== 'string') throw new Error('getDocumentSource did not return string');
  out.beforeSha256 = sha(src);
  const lines = src.split(/\r?\n/);
  const components = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].includes('"type":"COMPONENT"')) continue;
    const rec = one(lines[i], 'COMPONENT@' + (i + 1));
    components.push({ index: i, id: rec.head.id, ...rec });
  }
  const matches = [];
  for (const c of components) {
    let ref = null;
    for (let j = c.index + 1; j < lines.length; j++) {
      if (j > c.index && lines[j].includes('"type":"COMPONENT"')) break;
      if (!lines[j].includes('"type":"ATTR"')) continue;
      const a = one(lines[j], 'ATTR@' + (j + 1));
      if (a.body.parentId === c.id && a.body.key === 'Designator') { ref = String(a.body.value || ''); break; }
    }
    if (ref === A.target.ref) matches.push({ ...c, ref });
  }
  if (!matches.length) throw new Error('component not found in source: ' + A.target.ref);
  if (matches.length !== 1) throw new Error('component designator is not unique in source: ' + A.target.ref + ' (' + matches.length + ' matches)');
  const target = matches[0], designator = target.ref;
  if (!A.before?.componentId || String(A.before.componentId) !== String(target.id)
    || A.before.ref !== designator || (A.target.componentId && String(A.target.componentId) !== String(target.id))) throw new Error('source component id differs from guarded target: ' + A.target.componentId);
  /* pcb_Primitive* and getDocumentSource serialize the same mil coordinates at
   * different decimal precision (e.g. 1457.1994 vs 1457.1993599999996).  The
   * guard therefore binds to the native precision, not an impossible float
   * identity, while still failing on a real coordinate change. */
  const near = (a,b) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a-b) <= 0.00011;
  if (!near(target.body.x, A.before?.x) || !near(target.body.y, A.before?.y)) throw new Error('source coordinates differ from guarded before state');
  const angleDelta = (a,b) => Math.abs(((((a-b)%360)+540)%360)-180);
  if (!Number.isFinite(A.before.rotationDeg) || !Number.isFinite(target.body.angle)
    || angleDelta(target.body.angle,A.before.rotationDeg) > 0.00011
    || !Number.isFinite(A.before.layerId) || target.body.layerId !== A.before.layerId) throw new Error('source angle or layer differs from guarded before state');
  const requestedDesignator = A.parameters.designator;
  if (requestedDesignator) {
    const bound = A.designatorBinding, candidates = [];
    for (const line of lines) {
      if (!line.includes('"type":"ATTR"')) continue;
      const rec = one(line, 'designator binding');
      if (rec.body?.parentId === target.id && rec.body.key === 'Designator') candidates.push(rec);
    }
    const rec = candidates[0];
    if (candidates.length !== 1 || !bound || rec.head.id !== requestedDesignator.attributeId
      || bound.id !== rec.head.id || stable(bound.body) !== stable(rec.body)
      || bound.sha256 !== requestedDesignator.expectedAttributeSha256 || rec.body.locked !== false
      || rec.body.value !== designator || ![3,4].includes(rec.body.layerId)
      || !(rec.body.keyVisible || rec.body.valueVisible) || !Number.isFinite(requestedDesignator.x)
      || !Number.isFinite(requestedDesignator.y) || requestedDesignator.unit !== 'mil') throw new Error('source Designator differs from complete guarded attribute');
  }
  const dx = A.parameters.x - target.body.x, dy = A.parameters.y - target.body.y;
  const next = {...target.body, x: A.parameters.x, y: A.parameters.y};
  if (Number.isFinite(A.parameters.rotationDeg)) next.angle = A.parameters.rotationDeg;
  if (Number.isFinite(A.parameters.layerId)) next.layerId = A.parameters.layerId;
  const fromLegend = target.body.layerId === 1 ? 3 : 4, toLegend = next.layerId === 1 ? 3 : 4;
  if (fromLegend !== toLegend && requestedDesignator) throw new Error('Explicit Designator placement requires the same component face');
  lines[target.index] = join({ head: target.head, body: next, terminated: target.terminated });
  out.updated.push({ ref: designator, id: target.id, index: target.index + 1, before: target.body, after: next });
  for (let j = target.index + 1; j < lines.length; j++) {
    if (j > target.index && lines[j].includes('"type":"COMPONENT"')) break;
    if (!lines[j].includes('"type":"ATTR"')) continue;
    const a = one(lines[j], 'ATTR@' + (j + 1));
    if (a.body.parentId !== target.id) continue;
    const changeSide = fromLegend !== toLegend && a.body.layerId === fromLegend;
    const positioned = a.body.x != null && a.body.y != null;
    if (!changeSide && !positioned) continue;
    const before = { x: a.body.x, y: a.body.y };
    const explicit = requestedDesignator && a.head.id === requestedDesignator.attributeId;
    if (changeSide) {
      if (a.body.locked === true) throw new Error('Cannot change the face of a locked component attribute');
      const defaultAngle = fromLegend === 3 ? 0 : 180;
      a.body = {...a.body, layerId: toLegend,
        ...(angleDelta(a.body.angle,defaultAngle)<.000001?{angle:toLegend===3?0:180}:{})};
    }
    if (positioned) a.body = {...a.body, x: explicit ? requestedDesignator.x : a.body.x + dx, y: explicit ? requestedDesignator.y : a.body.y + dy};
    lines[j] = join(a);
    out.attrs.push({ index: j + 1, id:a.head.id, key: a.body.key, before, after: { x: a.body.x, y: a.body.y }, explicit:!!explicit });
  }
  const text = lines.join('\n');
  out.afterSha256 = sha(text);
  const set = await eda.sys_FileManager.setDocumentSource(text);
  out.setDocumentSource = set === true || set?.ok === true ? true : set;
  if (out.setDocumentSource !== true) throw new Error('setDocumentSource did not report success');
  if (A.fault?.stage === 'after-write-delay') await new Promise(resolve => setTimeout(resolve,A.fault.delayMs));
  out.saved = (await eda.pcb_Document.save()) === true;
  if (!out.saved) throw new Error('pcb_Document.save did not report success');
  out.ok = true;
  return out;
} catch (e) {
  out.error = errorMessage(e?.message ?? e);
  out.errorDetail = { name: e?.name ?? null, code: e?.code ?? null,
    message: errorMessage(e?.message ?? e), serialized: safeJson(e) };
  out.stack = String(e?.stack || '').slice(0, 1000);
  return out;
} finally {
  if (A.execution?.finishedPath) {
    const receipt = {...A.execution,finished:true,ok:out.ok,at:new Date().toISOString()};
    const saved = await eda.sys_FileSystem.saveFileToFileSystem(A.execution.finishedPath,
      new Blob([JSON.stringify(receipt)],{type:'application/json'}));
    if (saved !== true) throw new Error('source layout completion receipt failed; reconcile required');
  }
}

