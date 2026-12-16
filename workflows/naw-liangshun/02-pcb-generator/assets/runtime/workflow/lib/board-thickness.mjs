/** Native nominal thickness is distinct from finished-board manufacturing acceptance. */
const factor = unit => unit === 'mm' ? 1 / .0254 : 1;
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const need = (condition, message, status = 'FAIL') => {
  if (!condition) throw Object.assign(Error(message), { status });
};
const sorted = ids => [...ids].sort((a, b) => a - b);
const sameIds = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
const serializationHalfStepMil = .000500001;

export function boardThicknessDeclaration(pcb = {}) {
  if (!Object.hasOwn(pcb, 'boardThickness')) return null;
  const value = pcb.boardThickness;
  need(object(value), 'boardThickness must be an explicit object');
  need(Object.keys(value).sort().join(',') === 'basis,source,totalThickness,unit',
    'boardThickness requires only unit, totalThickness, basis and source; manufacturing tolerances are unsupported');
  need(['mm', 'mil'].includes(value.unit), 'boardThickness unit must explicitly be mm or mil');
  need(value.basis === 'all-physical-layers', 'boardThickness basis must be all-physical-layers');
  need(Number.isFinite(value.totalThickness) && value.totalThickness > 0,
    'boardThickness totalThickness must be positive and finite');
  need(typeof value.source === 'string' && value.source.trim(), 'boardThickness requires a project-specific source');
  const totalThicknessMil = value.totalThickness * factor(value.unit);
  need(Number.isFinite(totalThicknessMil) && totalThicknessMil > 0, 'boardThickness conversion must remain positive and finite');
  return { ...structuredClone(value), totalThicknessMil };
}

function expectedCopperIds(value) {
  const ids = Array.isArray(value) ? value : value === 2 ? [1, 2] : value === 4 ? [1, 2, 15, 16] : [];
  need([2, 4].includes(ids.length) && ids.every(Number.isInteger) && new Set(ids).size === ids.length
    && sameIds(ids, ids.length === 2 ? [1, 2] : [1, 2, 15, 16]),
  'Actual supported copper-layer identities are missing or inconsistent', 'NOT_VERIFIED');
  return ids;
}

function bindPhysicalSource(data, layers, unitFactor, proof) {
  if (!Object.hasOwn(data, 'docs')) return;
  need(Array.isArray(data.docs), 'Saved native document records are missing', 'NOT_VERIFIED');
  const pcbs = data.docs.filter(doc => doc.docType === 'PCB');
  need(pcbs.length === 1 && Array.isArray(pcbs[0].recs), 'Saved PCB document is not unique', 'NOT_VERIFIED');
  const physical = pcbs[0].recs.filter(record => record.type === 'LAYER_PHYS');
  const definitions = pcbs[0].recs.filter(record => record.type === 'LAYER');
  const ids = physical.map(record => {
    let id = record.idParsed;
    if (id === undefined) {
      try { id = JSON.parse(record.id); } catch { /* The identity check below rejects malformed records. */ }
    }
    need(Array.isArray(id) && id.length === 2 && id[0] === 'LAYER_PHYS' && Number.isInteger(id[1]),
      'Saved physical-layer identity is invalid');
    return id[1];
  });
  proof.savedPhysicalLayerIds = sorted(ids);
  proof.getterOnlyPhysicalLayerIds = sorted(layers.map(layer => layer.layerId).filter(id => !ids.includes(id)));
  proof.savedOnlyPhysicalLayerIds = sorted(ids.filter(id => !layers.some(layer => layer.layerId === id)));
  need(new Set(ids).size === ids.length, 'Saved physical-layer identities are duplicated');
  need(ids.length > 0 && sameIds(ids, layers.map(layer => layer.layerId)),
    'Saved and getter physical-layer sets differ; representation equivalence is not verified', 'NOT_VERIFIED');
  for (const [index, record] of physical.entries()) {
    const layer = layers.find(row => row.layerId === ids[index]);
    const matches = definitions.filter(row => row.body?.layerId === layer.layerId);
    need(matches.length === 1 && matches[0].body.layerType === layer.layerType,
      'Saved and getter physical-layer definitions differ: ' + layer.layerId);
    need(Number.isFinite(record.body?.thickness) && record.body.thickness >= 0
      && Math.abs(Math.round(layer.thickness * unitFactor * 1000) / 1000 - record.body.thickness) <= 1e-7,
    'Saved and getter layer thickness differ beyond source serialization: ' + layer.layerId);
  }
}

/** A declared target must pass on measured layers even during layout-only checks. */
export function verifyBoardThickness(pcb = {}, data = {}) {
  if (!Object.hasOwn(pcb, 'boardThickness')) return { ok: true, configured: false, checks: [] };
  const proof = { rule: 'BOARD_THICKNESS', basis: 'all-physical-layers', manufacturing: 'NOT_VERIFIED',
    scope: 'Native nominal physical total including solder mask; finished thickness, manufacturing tolerance and stackup fabrication are not verified' };
  try {
    proof.declaration = boardThicknessDeclaration(pcb);
    const stackup = data?.nativeStackup;
    need(object(stackup) && stackup.source === 'PCB_Layer.getStackup',
      'A measured PCB_Layer.getStackup result is required; plans and source-only totals cannot replace it', 'NOT_VERIFIED');
    need(['mm', 'mil'].includes(stackup.unit), 'Native stackup unit is unsupported', 'NOT_VERIFIED');
    need(Array.isArray(stackup.layers) && stackup.layers.length > 0,
      'Native physical layers are missing', 'NOT_VERIFIED');
    const unitFactor = factor(stackup.unit), ids = new Set(), layers = stackup.layers;
    proof.nativeUnit = stackup.unit;
    for (const layer of layers) {
      need(object(layer) && Number.isInteger(layer.layerId) && layer.layerId > 0 && !ids.has(layer.layerId),
        'Native physical-layer identity is invalid or duplicated');
      ids.add(layer.layerId);
      need(['copper', 'dielectric', 'other'].includes(layer.kind) && typeof layer.layerType === 'string' && layer.layerType,
        'Native physical-layer kind or type is missing');
      const kind = layer.layerType === 'SUBSTRATE' ? 'dielectric'
        : ['TOP', 'BOTTOM', 'SIGNAL'].includes(layer.layerType) ? 'copper' : 'other';
      need(layer.kind === kind, 'Native physical-layer type and kind differ: ' + layer.layerId);
      need(Number.isFinite(layer.thickness) && layer.thickness >= 0
        && (layer.kind === 'other' || layer.thickness > 0), 'Native copper/dielectric thickness must be positive; other thickness must be nonnegative');
      need(Number.isFinite(layer.thickness * unitFactor), 'Native layer thickness conversion is nonfinite');
    }
    proof.physicalLayerIds = sorted([...ids]);
    const copperIds = layers.filter(layer => layer.kind === 'copper').map(layer => layer.layerId);
    proof.copperLayerIds = sorted(copperIds);
    proof.actualMil = Number.isFinite(stackup.totalThickness) && Number.isFinite(stackup.totalThickness * unitFactor)
      ? stackup.totalThickness * unitFactor : null;
    proof.layerSumMil = layers.reduce((total, layer) => total + layer.thickness * unitFactor, 0);
    proof.errorMil = proof.actualMil === null ? null : Math.abs(proof.actualMil - proof.declaration.totalThicknessMil);
    proof.serializationToleranceMil = layers.length * serializationHalfStepMil;
    bindPhysicalSource(data, layers, unitFactor, proof);
    need(sameIds(copperIds, expectedCopperIds(data.copperLayers)), 'Getter and actual copper-layer identities differ');
    const core = layers.filter(layer => layer.kind !== 'other');
    need(core.length === 2 * copperIds.length - 1 && core.every((layer, index) => layer.kind === (index % 2 ? 'dielectric' : 'copper')),
      'Native copper and dielectric layer sequence is incomplete or inconsistent');
    need(Number.isFinite(stackup.totalThickness) && stackup.totalThickness > 0
      && Number.isFinite(stackup.totalThickness * unitFactor), 'Native total thickness must be positive and finite');
    need(Number.isFinite(proof.layerSumMil) && Math.abs(proof.layerSumMil - proof.actualMil) <= 1e-7,
      'Native total thickness does not equal the complete physical-layer sum');
    need(proof.errorMil <= proof.serializationToleranceMil
      && Math.abs(proof.layerSumMil - proof.declaration.totalThicknessMil) <= proof.serializationToleranceMil,
    'Native nominal board thickness differs from the declared target beyond 0.001 mil source quantization');
    proof.status = 'PASS';
  } catch (error) {
    proof.status = error.status || 'NOT_VERIFIED';
    proof.reason = String(error.message || error);
  }
  return { ok: proof.status === 'PASS', configured: true, checks: [proof] };
}

/** Historical generic project PASS cannot supply a newly required thickness proof. */
export function verifyBoardThicknessReceipt(pcb = {}, checks) {
  if (!Object.hasOwn(pcb, 'boardThickness')) return { ok: true, configured: false };
  try {
    const expected = boardThicknessDeclaration(pcb);
    const proofs = Array.isArray(checks) ? checks.filter(check => check.rule === 'BOARD_THICKNESS') : [];
    need(proofs.length === 1 && proofs[0].status === 'PASS', 'A unique current BOARD_THICKNESS PASS proof is required', 'NOT_VERIFIED');
    const proof = proofs[0], actual = proof.declaration;
    need(object(actual) && Object.keys(actual).length === Object.keys(expected).length
      && Object.entries(expected).every(([key, value]) => actual[key] === value),
    'BOARD_THICKNESS proof does not bind the exact current declaration', 'NOT_VERIFIED');
    need(Array.isArray(proof.physicalLayerIds) && proof.physicalLayerIds.length > 0
      && new Set(proof.physicalLayerIds).size === proof.physicalLayerIds.length
      && Array.isArray(proof.savedPhysicalLayerIds) && sameIds(proof.physicalLayerIds, proof.savedPhysicalLayerIds),
    'BOARD_THICKNESS proof has no matching saved/getter physical-layer binding', 'NOT_VERIFIED');
    const allowance = proof.physicalLayerIds.length * serializationHalfStepMil;
    need(Number.isFinite(proof.actualMil) && proof.actualMil > 0 && Number.isFinite(proof.layerSumMil)
      && Math.abs(proof.actualMil - proof.layerSumMil) <= 1e-7
      && Math.abs(proof.actualMil - expected.totalThicknessMil) <= allowance
      && proof.serializationToleranceMil === allowance,
    'BOARD_THICKNESS receipt totals do not satisfy the current nominal target', 'NOT_VERIFIED');
    return { ok: true, configured: true, declaration: expected };
  } catch (error) {
    return { ok: false, configured: true, reason: String(error.message || error) };
  }
}
