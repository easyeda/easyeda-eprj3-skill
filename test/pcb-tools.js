'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnCaptured } = require('./capture');
const { createAuthoring, pcbTools } = require('../scripts/lib/authoring');
const D = require('../scripts/lib/design');
const DRC = require('../scripts/lib/drc');
const { modelOf } = require('../scripts/lib/pcb-model');
const { placementCandidates, comparePlacements } = require('../scripts/lib/pcb-placement');
const { routeCandidates, chamfer, routeMetrics } = require('../scripts/lib/pcb-routing');
const { reviewRelations, corridorCapacity, routingOrder } = require('../scripts/lib/pcb-relations');
const { review } = require('../scripts/lib/layout-review');
const { placedPads } = require('../scripts/lib/parts');
const root = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eprj3-pcb-tools-'));
let count = 0;
const check = (name, run) => { run(); count++; console.log('  ok  ' + name); };

function fixture() {
  const pad = (num, net, x, y) => ({ num, net, at: [x, y], width: 12, height: 12, layer: 1, hole: null, shape: 'RECT' });
  const geometry = { units: { pcb: 'mil' }, footprints: [
    { ref: 'A', bbox: { x1: -12, y1: -12, x2: 12, y2: 12 }, pads: [pad('1', 'SIG', 0, 0), pad('2', 'RAIL', 0, 25)] },
    { ref: 'B', bbox: { x1: -12, y1: -12, x2: 12, y2: 12 }, pads: [pad('1', 'SIG', 0, 0), pad('2', 'RAIL', 0, 25)] },
    { ref: 'C', bbox: { x1: -12, y1: -12, x2: 12, y2: 12 }, pads: [pad('1', 'AUX', 0, 0)] },
    { ref: 'D', bbox: { x1: -12, y1: -12, x2: 12, y2: 12 }, pads: [pad('1', 'ALT', 0, 0)] }
  ] };
  const design = { board: { width: 800, height: 600, layers: 2 }, powers: { RAIL: 'up' },
    pcb: { place: { A: [100, 200, 0], B: [650, 200, 0], C: [500, 450, 0], D: [650, 450, 0] }, tracks: [], vias: [], rules: { clearance: 6, trackWidth: 8, edgeClearance: 12 } } };
  return { design, geometry };
}
const request = { net: 'SIG', from: 'A.1', to: 'B.1', layer: 1, width: 8, gridMil: 20, maxNodes: 4000,
  bendPenaltyMil: 24, reason: 'Connect the explicit signal endpoints without disturbing protected copper' };
const candidate = (place, id = 'one') => ({ id, place, reason: 'Keep the synthetic service group aligned and leave signal access clear' });

try {
  check('raw and generator designs honor the same review, including rotation of a local pad', () => {
    const { design, geometry } = fixture();
    const first = geometry.footprints[0].pads[0];
    Object.assign(first, { width: 60, height: 10, angle: 90 });
    const link = { from: 'A.1', to: 'B.1', maxDistanceMil: 520 };
    design.pcb.review = { fixed: { B: [651, 200, 0] }, services: [link], serviceLinks: [link] };
    const a = createAuthoring().board(800, 600).pcbLayout(design.pcb);
    const tools = a.pcbTools(geometry), result = tools.review();
    assert.deepEqual(result, pcbTools(design, geometry).review());
    assert.deepEqual(result.findings.map(f => f.code).sort(), ['R002', 'R003', 'R007']);
    for (const issue of result.findings.filter(f => f.distanceMil)) assert.equal(issue.distanceMil, 539);
    a.place('B', [651, 200, 0]).place('A', [100, 200, -90]);
    assert.equal(tools.review().errors, 0);
  });
  check('envelope rows and chains align offset footprints and center their entire extent', () => {
    const { design, geometry } = fixture();
    geometry.footprints[2].bbox = { x1: -14, x2: 36, y1: -9, y2: 23 };
    geometry.footprints[3].pads[0].at = [0, -26];
    const row = { refs: ['C', 'D'], axis: 'x', direction: -1, baseline: 'max', centerOn: 'B', minGapMil: 20, toleranceMil: 0 };
    design.pcb.review = { rows: [row] };
    const req = { ...row, start: [0, 380], angles: { C: 0, D: 90 }, reason: 'Center both envelopes on the signal host' };
    const tools = pcbTools(design, geometry);
    for (const kind of ['row', 'chain']) {
      if (kind === 'row') row.pitchMil = 85; else delete row.pitchMil;
      const result = tools.placement({ ...req, kind, gapMil: 20, pitchMil: 85 });
      assert(result.ok, JSON.stringify(result));
      const plan = result.candidates[0], rects = modelOf(design, geometry, plan.place).footprints.slice(2).map(f => f.rect);
      assert.equal(plan.serialOrder.length, 2);
      assert.equal(rects[0].y2, 380); assert.equal(rects[1].y2, 380);
      assert.equal((rects[0].x2 + rects[1].x1) / 2, 650);
      if (kind === 'chain') assert.equal(rects[0].x1 - rects[1].x2, 20);
    }
    row.centerOn = 'board'; row.minGapMil = 200;
    const errors = tools.review().findings.map(f => f.code);
    assert(errors.includes('R012') && errors.includes('R013'));
    assert.throws(() => tools.placement({ ...req, kind: 'row', pitchMil: 85, centerOn: 'C' }), /centerOn/);
  });
  check('side-entry connectors must face the declared edge in board coordinates', () => {
    const { design, geometry } = fixture();
    const edge = { ref: 'C', edge: 'top', maxInsetMil: 140, matingDirection: [1, 0], orientationEvidence: 'Local opening points along +X' };
    design.pcb.review = { edges: [edge] };
    const tools = pcbTools(design, geometry);
    assert.equal(tools.review().findings[0].code, 'R014');
    const compared = tools.compare({ candidates: [candidate({ C: [500, 450, 90] }, 'out'), candidate({ C: [500, 450, 270] }, 'in')] });
    assert.deepEqual(compared.candidates.map(c => c.id), ['out']);
    delete edge.orientationEvidence;
    assert.equal(tools.review().findings[0].code, 'R005');
    delete edge.matingDirection;
    assert.equal(tools.review().errors, 0);
  });
  check('row and repeated module candidates preserve input and are never applied', () => {
    const { design, geometry } = fixture(), before = JSON.stringify({ design, geometry });
    const row = placementCandidates(design, geometry, { kind: 'row', refs: ['B', 'C'], start: [350, 350], axis: 'x', direction: 1,
      pitchMil: 100, angles: { B: 0, C: 0 }, reason: 'Align the two explicit synthetic components on a shared service baseline' });
    assert.equal(row.ok, true, JSON.stringify(row)); assert.deepEqual(row.candidates[0].serialOrder, ['B', 'C']);
    assert.equal(row.candidates[0].executionStatus, 'NOT_EXECUTED');
    const repeated = placementCandidates(design, geometry, { kind: 'module', template: { part: [0, 0, 0] },
      instances: [{ origin: [350, 350], angle: 0, refs: { part: 'B' } }, { origin: [500, 350], angle: 90, refs: { part: 'C' } }],
      reason: 'Reuse one explicit local template while preserving each actual footprint' });
    assert.equal(repeated.ok, true); assert.equal(JSON.stringify({ design, geometry }), before);
  });
  check('near candidates are anchored to actual same-net pads and obey their search budget', () => {
    const { design, geometry } = fixture();
    const req = { kind: 'near', ref: 'B', pad: '1', anchor: 'A.1', gridMil: 30, radiusMil: 60, angles: [0, 180],
      reason: 'Compare orientations close to the explicit signal service pad', links: [{ from: 'B.1', to: 'A.1' }] };
    assert.equal(placementCandidates(design, geometry, req).ok, true);
    assert.throws(() => placementCandidates(design, geometry, { ...req, gridMil: 1 }), /budget|128/);
    assert.throws(() => placementCandidates(design, geometry, { ...req, anchor: 'A.2' }), /same-net/);
  });
  check('chain, repeated module and explicit competing plans are checked and ranked without writes', () => {
    const { design, geometry } = fixture();
    const chain = placementCandidates(design, geometry, { kind: 'chain', refs: ['C', 'D'], start: [300, 430], axis: 'x',
      direction: 1, gapMil: 20, angles: { C: 0, D: 0 }, reason: 'Place explicit service components in one controlled power flow chain' });
    assert.equal(chain.ok, true, JSON.stringify(chain));
    const module = placementCandidates(design, geometry, { kind: 'module', template: { left: [0, 0, 0], right: [100, 0, 0] },
      instances: [{ origin: [300, 100], angle: 90, refs: { left: 'C', right: 'D' } }],
      reason: 'Repeat the reviewed two-part module with a declared rotation' });
    assert.equal(module.ok, true, JSON.stringify(module));
    const compared = comparePlacements(design, geometry, { links: [{ from: 'A.1', to: 'B.1' }], candidates: [
      candidate({ B: [550, 200, 0] }, 'shorter-link'), candidate({ B: [650, 200, 0] }, 'longer-link')
    ] });
    assert.equal(compared.ok, true); assert.equal(compared.candidates[0].id, 'shorter-link');
  });
  check('collision, board edge, fixed pose, unknown target and existing copper are rejected', () => {
    const { design, geometry } = fixture();
    for (const place of [{ B: [100, 200, 0] }, { B: [-10, 200, 0] }, { MISSING: [400, 300, 0] }])
      assert.equal(comparePlacements(design, geometry, { candidates: [candidate(place)] }).ok, false);
    design.pcb.review = { fixed: { B: [650, 200, 0] } };
    assert.equal(comparePlacements(design, geometry, { candidates: [candidate({ B: [400, 300, 0] })] }).ok, false);
    design.pcb.review = {}; design.pcb.tracks = [{ net: 'SIG', layer: 1, width: 8, points: [[100, 200], [200, 200]] }];
    assert.equal(comparePlacements(design, geometry, { candidates: [candidate({ B: [400, 300, 0] })] }).ok, false);
  });
  check('a legal final swap does not masquerade as a safe sequential move', () => {
    const { design, geometry } = fixture();
    const result = comparePlacements(design, geometry, { candidates: [candidate({ B: [500, 450, 0], C: [650, 200, 0] })] });
    assert.equal(result.ok, false); assert.equal(result.rejected[0].reason, 'NO_SAFE_SERIAL_ORDER');
  });
  check('same-net service links and corridor capacity are part of the existing review', () => {
    const { design, geometry } = fixture();
    design.pcb.review = { serviceLinks: [{ from: 'A.1', to: 'B.1', maxDistanceMil: 100 }], corridors: [{ name: 'signal access', axis: 'x', layer: 1,
      bounds: { x1: 200, y1: 180, x2: 550, y2: 220 }, wallClearanceMil: 6, betweenClearanceMil: 6,
      demand: [{ net: 'SIG', widthMil: 8 }, { net: 'AUX', widthMil: 8 }], endpointRefs: ['A', 'B'] }] };
    assert(review(design, geometry).findings.some(f => f.code === 'R007'));
    design.pcb.review.serviceLinks[0].to = 'B.2';
    assert(reviewRelations(design, geometry).findings.some(f => f.code === 'R005'));
    design.pcb.place.C = [350, 200, 0];
    assert(review(design, geometry).findings.some(f => f.code === 'R011'));
    assert.equal(corridorCapacity({ availableMil: 30, wallClearanceMil: 0, betweenClearanceMil: 0,
      demand: [{ net: 'A', widthMil: 10, clearanceMil: 100 }, { net: 'B', widthMil: 10, clearanceMil: 100 }] }).requiredMil, 320);
  });
  check('foreign copper wholly inside a declared corridor blocks it', () => {
    const { design, geometry } = fixture();
    design.pcb.review = { corridors: [{ name: 'interior copper', axis: 'x', layer: 1,
      bounds: { x1: 250, y1: 250, x2: 550, y2: 300 }, wallClearanceMil: 6, betweenClearanceMil: 6,
      demand: [{ net: 'SIG', widthMil: 8 }], endpointRefs: [] }] };
    design.pcb.tracks = [{ net: 'ALT', layer: 1, width: 8, points: [[350, 275], [400, 275]] }];
    const finding = reviewRelations(design, geometry).findings.find(f => f.code === 'R011');
    assert(finding, 'interior track must block the corridor'); assert.equal(finding.copper, true);
    delete design.pcb.review.corridors[0].endpointRefs;
    assert(reviewRelations(design, geometry).findings.some(f => f.code === 'R005'));
  });
  check('candidate routes report baseline errors instead of claiming they were cleared', () => {
    const { design, geometry } = fixture();
    design.pcb.tracks = [{ net: 'ALT', layer: 1, width: 2, points: [[400, 400], [450, 400]] }];
    const route = routeCandidates(design, geometry, request);
    assert.equal(route.ok, true); assert.equal(route.incrementalOnly, true); assert.equal(route.baselineClean, false);
    assert.equal(route.acceptance, 'NO_NEW_ERRORS_ON_LISTED_BASELINE');
    assert(route.baselineFindings.some(f => f.code === 'D002' && f.net === 'ALT'));
    assert(route.baselineFindings.some(f => f.code === 'D004' && f.net === 'RAIL'));
    assert.equal(route.candidates.length, 1);
    const meanderRequest = { net: 'SIG', from: 'A.1', to: 'B.1', layer: 1, width: 8, axis: 'x', side: 1,
      waves: 1, pitchMil: 200, bevelMil: 10, startMil: 250, targetLengthMil: 726.5685424949, toleranceMil: 0.01,
      bounds: { x1: 90, y1: 180, x2: 660, y2: 320 },
      reason: 'Check that an invalid baseline blocks every geometric compensation candidate' };
    const meander = require('../scripts/lib/pcb-routing').meanderCandidate(design, geometry, meanderRequest);
    assert.equal(meander.ok, true); assert.equal(meander.incrementalOnly, true); assert.equal(meander.baselineClean, false);
    assert(meander.baselineFindings.some(f => f.code === 'D002' && f.net === 'ALT'));
    assert.equal(meander.tracks.length, 1);
  });
  check('bus links reject crossing pad order and series terminals preserve source/target networks', () => {
    const { design, geometry } = fixture();
    design.pcb.place.B = [650, 200, 180];
    design.pcb.review = { padOrders: [{ axis: 'y', links: [{ from: 'A.1', to: 'B.1' }, { from: 'A.2', to: 'B.2' }] }] };
    assert(reviewRelations(design, geometry).findings.some(f => f.code === 'R009'));
    design.pcb.review = { series: [{ near: 'B.1', far: 'B.2', source: 'A.1', target: 'A.2', maxSourceDistanceMil: 1000 }] };
    assert(reviewRelations(design, geometry).findings.some(f => f.code === 'R008'));
  });
  check('routing priorities are explicit, not inferred from prefixes or shared rails', () => {
    const { design, geometry } = fixture();
    const r = routingOrder(design, geometry, [{ net: 'SIG', priority: 0, reason: 'User declared this synthetic signal as the first routing target' }]);
    assert.equal(r.routes[0].net, 'SIG'); assert(r.unassigned.includes('RAIL'));
    assert.throws(() => routingOrder(design, geometry, [{ net: 'CLK_GUESS', priority: 0, reason: 'Unknown names are not accepted as actual network declarations' }]), /actual/);
  });
  check('new single-layer routes use exact endpoints, preserve widths and pass the shared DRC', () => {
    const { design, geometry } = fixture(), before = JSON.stringify(design);
    const result = routeCandidates(design, geometry, request);
    assert.equal(result.ok, true, JSON.stringify(result));
    const route = result.candidates[0].tracks[0]; assert.deepEqual(route.points[0], [100, 200]);
    assert.deepEqual(route.points[route.points.length - 1], [650, 200]); assert.equal(route.width, 8);
    assert.deepEqual(result.candidates[0].vias, []); assert.equal(JSON.stringify(design), before);
    design.pcb.tracks = [route];
    assert(!DRC.checkGeometry(modelOf(design, geometry), { ...require('../scripts/lib/pcb-model').ruleOptions(design, false) }).findings.some(f => f.code === 'D004' && f.net === 'SIG'));
  });
  check('search detours around obstacles and reports exhaustion without relaxing rules', () => {
    const { design, geometry } = fixture(); design.pcb.place.C = [350, 200, 0];
    const route = routeCandidates(design, geometry, request);
    assert.equal(route.ok, true, JSON.stringify(route)); assert(route.candidates[0].tracks[0].points.length > 2);
    const stopped = routeCandidates(design, geometry, { ...request, maxNodes: 1 });
    assert.equal(stopped.ok, false); assert.equal(stopped.search.exhausted, true);
  });
  check('signal router rejects wrong layers, hidden rework, width reduction, ground and oversized grids', () => {
    const { design, geometry } = fixture();
    assert.throws(() => routeCandidates(design, geometry, { ...request, layer: 2 }), /layer/);
    assert.throws(() => routeCandidates(design, geometry, { ...request, width: 4 }), /width/);
    assert.throws(() => routeCandidates(design, geometry, { ...request, gridMil: 1 }), /budget/);
    design.powers.SIG = 'down'; assert.throws(() => routeCandidates(design, geometry, request), /ground/); delete design.powers.SIG;
    design.pcb.tracks = [{ net: 'SIG', layer: 1, width: 8, points: [[100, 200], [200, 200]] }];
    assert.throws(() => routeCandidates(design, geometry, request), /already has copper/);
    const { design: differential, geometry: differentialGeometry } = fixture(); differential.expect = { pairs: [['SIG', 'AUX']] };
    assert.throws(() => routeCandidates(differential, differentialGeometry, request), /differential pair/);
  });
  check('45-degree chamfer removes redundant corners without claiming a validated route', () => {
    const points = chamfer([[0, 0], [100, 0], [100, 100]], 20);
    assert.deepEqual(points, [[0, 0], [80, 0], [100, 20], [100, 100]]);
    assert.equal(routeMetrics(points).rightAngles, 0);
  });
  check('placed pads retain local angle and shape for the shared candidate model', () => {
    const placed = placedPads({ pads: [{ num: '1', x: 10, y: 0, w: 12, h: 8, hole: null, angle: 90, shape: 'OVAL' }] }, 100, 200, 90)[0];
    assert.deepEqual(placed, { num: '1', x: 100, y: 210, w: 12, h: 8, hole: null, angle: 90, shape: 'OVAL' });
  });
  check('single-ended meander fits a declared lane, exact length tolerance and shared DRC', () => {
    const { design, geometry } = fixture();
    const request = { net: 'SIG', from: 'A.1', to: 'B.1', layer: 1, width: 8, axis: 'x', side: 1,
      waves: 1, pitchMil: 200, bevelMil: 10, startMil: 250, targetLengthMil: 726.5685424949, toleranceMil: 0.01,
      bounds: { x1: 90, y1: 180, x2: 660, y2: 320 },
      reason: 'Add declared single-ended compensation in its reviewed synthetic lane' };
    const helper = require('../scripts/lib/pcb-routing').meanderCandidate;
    const result = helper(design, geometry, request);
    assert.equal(result.ok, true, JSON.stringify(result)); assert.equal(result.vias.length, 0);
    design.expect = { pairs: [['SIG', 'AUX']] };
    assert.throws(() => helper(design, geometry, request), /differential-pair/);
  });
  check('tools are available through the existing generator helper with no new CLI', () => {
    const { design, geometry } = fixture(), a = createAuthoring();
    a.board(800, 600, 2).pcbLayout(design.pcb); const tools = a.pcbTools(geometry);
    assert.equal(tools.route(request).ok, true);
    assert.equal(typeof tools.compare, 'function'); assert.equal(typeof tools.placement, 'function');
  });
  check('real upstream build geometry and disk DRC agree with the candidate adapter', () => {
    const file = path.join(root, 'test/fixtures/ai-resistor-link.json'), report = path.join(tmp, 'build.json');
    const geo = spawnCaptured(process.execPath, [path.join(root, 'scripts/build.js'), '--design', file, '--dir', path.join(tmp, 'geo'), '--geometry', '--quiet'], { cwd: root });
    assert.equal(geo.status, 0, geo.stderr); const geometry = JSON.parse(geo.stdout), design = D.readDesign(file);
    const built = spawnCaptured(process.execPath, [path.join(root, 'scripts/build.js'), '--design', file, '--dir', path.join(tmp, 'board'), '--report', report, '--quiet'], { cwd: root });
    assert.equal(built.status, 0, built.stderr);
    const disk = JSON.parse(fs.readFileSync(report)).drc, candidate = DRC.checkGeometry(modelOf(design, geometry), require('../scripts/lib/pcb-model').ruleOptions(design, false));
    assert.equal(candidate.errors, disk.errors); assert.equal(candidate.counts.tracks, disk.counts.tracks);
  });
  check('build gates declared service relations before creating or replacing a project', () => {
    const raw = JSON.parse(fs.readFileSync(path.join(root, 'test/fixtures/ai-resistor-link.json'), 'utf8'));
    raw.pcb.review = { serviceLinks: [{ from: 'R1.2', to: 'R2.1', maxDistanceMil: 1 }] };
    const file = path.join(tmp, 'relation-fail.json'), dir = path.join(tmp, 'must-not-create'); fs.writeFileSync(file, JSON.stringify(raw));
    const r = spawnCaptured(process.execPath, [path.join(root, 'scripts/build.js'), '--design', file, '--dir', dir, '--quiet'], { cwd: root });
    assert.equal(r.status, 1); assert.match(r.stderr, /R007/); assert.equal(fs.existsSync(dir), false);
  });
  console.log('PASS: ' + count + ' integrated PCB tool groups; no EDA session was opened');
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
