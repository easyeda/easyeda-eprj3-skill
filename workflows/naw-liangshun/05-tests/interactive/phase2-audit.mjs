/** Read-only native-file, netlist and delivery-hash audit; does not use the EDA API. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { nativePcbGeometry } from '../../02-pcb-generator/assets/runtime/scripts/pcb-native-geometry.mjs';
import { readExternalNetlist } from '../../02-pcb-generator/scripts/from-project.mjs';
import { taskDirs, readOperations, unresolvedWrites } from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';

const id = process.argv[2] || 'interactive-phase2-filter-20261028a';
const dirs = taskDirs(id), read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const state = read(dirs.stateFile), fin = read(path.join(dirs.evidenceDir, 'finalize.json'));
const taskFile = path.resolve('tasks/agent', id + '.json'), task = read(taskFile);
const nativeFile = path.join(state.bindings.targetDir, 'pcb/PCB1.epcb2');
const native = nativePcbGeometry(nativeFile);
const rows = [], check = (name, ok, detail) => { rows.push({ name, ok, detail }); assert.equal(ok, true, name + ': ' + JSON.stringify(detail)); };
check('native parsed all records', native.ok, native.invalid);
check('actual two copper layers', JSON.stringify(native.copperLayers) === '[1,2]', native.copperLayers);
const main = native.docs.find((d) => d.docType === 'PCB');
const comps = main.recs.filter((r) => r.type === 'COMPONENT');
check('native components/lines/vias/pours match cold readback', comps.length === fin.counts.components
  && native.lines.length === fin.counts.lines && native.vias.length === fin.counts.vias && native.pours.length === fin.counts.pours,
{ components: comps.length, lines: native.lines.length, vias: native.vias.length, pours: native.pours.length });
const applied = [...readOperations(id)].reverse().find((r) => r.kind === 'commit' && r.action === 'apply_pours');
const plan = read(path.join(dirs.candidatesDir, 'ground-' + applied.diff.planHash + '.json'));
for (const layer of plan.layers) {
  const pours = native.pours.filter((p) => p.netName === plan.net && p.layerId === layer);
  check('one solid ground pour on layer ' + layer, pours.length === 1 && pours[0].keepIsland === false
    && pours[0].pourType?.pourType === 'SOLID', pours.map((p) => ({ id: p.id, net: p.netName, layer: p.layerId })));
  check('native POUR geometry matches bound plan on layer ' + layer,
    JSON.stringify(pours[0].path) === JSON.stringify([plan.polygon]), pours[0].path);
  const fills = native.fills.filter((f) => f.pourId === pours[0].id);
  check('positive POURED copper linked to POUR on layer ' + layer,
    fills.length === 1 && fills[0].pourFill.some((f) => f.fill === true && Array.isArray(f.path) && f.path.length),
    { pourId: pours[0].id, regions: fills[0]?.pourFill.length });
}
check('no ordinary ground LINE', native.lines.every((l) => l.net !== plan.net), native.lines.length);
const externalFile = path.resolve(path.dirname(taskFile), task.netlist);
const external = readExternalNetlist(externalFile);
const normalize = (x) => x.replace(/[:.](?=[^:.]+$)/, ':');
for (const n of external.nets) {
  const actual = [...new Set(native.pads.filter((p) => p.net === n.name).map((p) => p.k))].sort();
  const expected = [...new Set(n.pins.map(normalize))].sort();
  check('independent netlist ' + n.name, JSON.stringify(actual) === JSON.stringify(expected), { actual, expected });
}
for (const v of plan.vias) check('native ground via ' + v.access.ref + '.' + v.access.padNumber,
  native.vias.some((a) => a.net === v.net && Math.hypot(a.x - v.x, a.y - v.y) < 0.6
    && Math.abs(a.diameter - v.diameterMil) < 0.6 && Math.abs(a.holeDiameter - v.holeMil) < 0.6),
  { x: v.x, y: v.y, diameterMil: v.diameterMil, holeMil: v.holeMil });
check('no unresolved writes', unresolvedWrites(readOperations(id)).length === 0, id);
check('ground PASS requires actual clean cold DRC', fin.checks.GROUND_POUR_CONNECTIVITY.status === 'PASS'
  && fin.drc.checked === true && fin.drc.total === 0 && fin.coldOpenConsistent === true && fin.countsConsistent === true,
  fin.checks.GROUND_POUR_CONNECTIVITY);
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
check('independent netlist hash unchanged', sha(externalFile) === state.bindings.netlistSha256, externalFile);
check('constraints hash unchanged', sha(path.resolve(path.dirname(taskFile), task.constraints)) === state.bindings.constraintsSha256, task.constraints);
check('delivery SHA256 manifest exists', Array.isArray(fin.deliveryFiles) && fin.deliveryFiles.length >= 3, fin.deliveryFiles?.length);
for (const f of fin.deliveryFiles) check('delivery SHA256 ' + f.path,
  sha(path.join(path.dirname(fin.projectPath), f.path)) === f.sha256, f.sha256);
const report = { ok: true, taskId: id, at: new Date().toISOString(), rows,
  scope: 'Native active objects, pad/net topology, POUR and linked POURED, via geometry and delivery hashes; connectivity uses the bound cold native DRC.' };
const output = process.argv.indexOf('--output');
if (output >= 0) fs.writeFileSync(process.argv[output + 1], JSON.stringify(report, null, 2), { flag: 'wx' });
console.log(JSON.stringify({ ok: true, checks: rows.length, counts: fin.counts, source: 'native-file-independent-parser' }, null, 2));
