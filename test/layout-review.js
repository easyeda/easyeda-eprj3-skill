#!/usr/bin/env node
'use strict';
/**
 * layout-review.js — focused tests for the declarative placement/routing review.
 *
 * Every case runs on the committed synthetic fixture (no client, no EDA) and
 * asserts the review's own contract: absent declarations change nothing,
 * undeclared tolerances are skipped (never passed), and findings carry a fix.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnCaptured } = require('./capture');
const D = require('../scripts/lib/design');
const { review } = require('../scripts/lib/layout-review');

const root = path.join(__dirname, '..');
const sample = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'ai-resistor-link.json'), 'utf8'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eprj3-layout-review-'));

function build(name, modify = () => {}) {
  const raw = structuredClone(sample);
  modify(raw);
  const file = path.join(tmp, `${name}.json`);
  fs.writeFileSync(file, JSON.stringify(raw));
  const r = spawnCaptured(process.execPath, [path.join(root, 'scripts/build.js'), '--design', file,
    '--dir', path.join(tmp, name), '--geometry', '--quiet'], { cwd: root });
  assert.equal(r.status, 0, `${name}\n${r.stdout}\n${r.stderr}`);
  const text = r.stdout.trim();
  return { design: D.readDesign(file), geometry: JSON.parse(text.slice(text.indexOf('{'))) };
}

const codes = (r) => r.findings.map((f) => f.code);

try {
  // 1. no declaration at all -> nothing changes
  const plain = review(build('plain').design, build('plain').geometry);
  assert.deepEqual(plain.findings, []);
  assert.equal(plain.errors, 0);
  assert.ok(plain.skipped.some((s) => /no pcb.review/.test(s.reason)));

  // 2. declared fixed placement matches / mismatches
  const fixedOk = build('fixed-ok', (d) => { d.pcb.review = { fixed: { R1: [150, 150, 0] } }; });
  assert.deepEqual(codes(review(fixedOk.design, fixedOk.geometry)), []);
  const fixedBad = build('fixed-bad', (d) => { d.pcb.review = { fixed: { R1: [151, 150, 0] } }; });
  const fixedResult = review(fixedBad.design, fixedBad.geometry);
  assert.deepEqual(codes(fixedResult), ['R002']);
  assert.equal(fixedResult.findings[0].ref, 'R1');
  assert.ok(fixedResult.findings[0].fix.length > 0);

  // 3. rows: baseline and pitch
  const rowOk = build('row-ok', (d) => {
    d.pcb.review = { rows: [{ name: 'r', refs: ['R1', 'R2'], axis: 'x', toleranceMil: 5, pitchMil: 200 }] };
  });
  assert.deepEqual(codes(review(rowOk.design, rowOk.geometry)), []);
  const rowBad = build('row-bad', (d) => {
    d.pcb.place.R2 = [350, 160, 0];
    d.pcb.review = { rows: [{ name: 'r', refs: ['R1', 'R2'], axis: 'x', toleranceMil: 5, pitchMil: 180 }] };
  });
  const rowResult = review(rowBad.design, rowBad.geometry);
  assert.deepEqual(codes(rowResult).sort(), ['R001', 'R006']);
  assert.equal(rowResult.findings.find((f) => f.code === 'R001').baselineErrorMil, 10);

  // 4. an undeclared tolerance is skipped, never passed
  const rowNoTol = build('row-no-tol', (d) => {
    d.pcb.review = { rows: [{ name: 'r', refs: ['R1', 'R2'], axis: 'x' }] };
  });
  const noTol = review(rowNoTol.design, rowNoTol.geometry);
  assert.deepEqual(noTol.findings, []);
  assert.ok(noTol.skipped.some((s) => /toleranceMil/.test(s.reason)));

  // 5. unknown reference
  const unknown = build('unknown-ref', (d) => {
    d.pcb.review = { rows: [{ name: 'r', refs: ['R1', 'NOPE'], axis: 'x', toleranceMil: 5 }] };
  });
  assert.deepEqual(codes(review(unknown.design, unknown.geometry)), ['R005']);

  // 6. service distance is pad-to-pad edge distance
  const far = build('service-far', (d) => {
    d.pcb.review = { services: [{ from: 'R1', to: 'R2.1', maxDistanceMil: 10 }] };
  });
  const farResult = review(far.design, far.geometry);
  assert.deepEqual(codes(farResult), ['R003']);
  assert.ok(farResult.findings[0].distanceMil > 10);
  const near = build('service-near', (d) => {
    d.pcb.review = { services: [{ from: 'R1', to: 'R2.1', maxDistanceMil: 1000 }] };
  });
  assert.deepEqual(codes(review(near.design, near.geometry)), []);

  // 7. edge inset
  const edge = build('edge', (d) => {
    d.pcb.review = { edges: [{ ref: 'R1', edge: 'left', maxInsetMil: 20 }] };
  });
  const edgeResult = review(edge.design, edge.geometry);
  assert.deepEqual(codes(edgeResult), ['R004']);
  assert.equal(edgeResult.findings[0].edge, 'left');

  // 8. pairs: skew, missing copper and placed-only
  const skew = build('pair-skew', (d) => {
    d.expect = { pairs: [['LINK', 'RETURN']] };
    d.pcb.review = { pairMaxSkewMil: 1 };
  });
  const skewResult = review(skew.design, skew.geometry);
  assert.deepEqual(codes(skewResult), ['R104']);
  assert.ok(skewResult.findings[0].skewMil > 1);
  const noCopper = build('pair-no-copper', (d) => {
    d.expect = { pairs: [['LINK', 'RETURN']] };
    d.pcb.tracks = [];
    d.pcb.vias = [];
  });
  assert.deepEqual(codes(review(noCopper.design, noCopper.geometry)), ['R101']);
  const draft = build('pair-draft', (d) => {
    d.expect = { pairs: [['LINK', 'RETURN']] };
    d.pcb.mode = 'placed-only';
    delete d.pcb.tracks;
    delete d.pcb.vias;
  });
  const draftResult = review(draft.design, draft.geometry);
  assert.deepEqual(draftResult.findings, []);
  assert.ok(draftResult.skipped.some((s) => /placed-only/.test(s.reason)));

  // 9. length groups
  const group = build('length-group', (d) => {
    d.pcb.review = { lengthGroups: [{ name: 'g', nets: ['LINK', 'RETURN'], toleranceMil: 1 }] };
  });
  const groupResult = review(group.design, group.geometry);
  assert.deepEqual(codes(groupResult), ['R102']);
  assert.equal(groupResult.findings[0].net, 'LINK');
  assert.ok(groupResult.findings[0].addMil > 1);
  const groupNoCopper = build('length-group-empty', (d) => {
    d.pcb.tracks = [];
    d.pcb.vias = [];
    d.pcb.review = { lengthGroups: [{ name: 'g', nets: ['LINK', 'RETURN'], toleranceMil: 1 }] };
  });
  assert.deepEqual(codes(review(groupNoCopper.design, groupNoCopper.geometry)), ['R103']);

  // 10. the scope strings never claim more than the check proves
  const turn=structuredClone(fixedOk);turn.design.pcbSpec.review.fixed.R1[2]=360;
  assert.deepEqual(codes(review(turn.design,turn.geometry)),[]);
  const noSkew=structuredClone(skew);delete noSkew.design.pcbSpec.review.pairMaxSkewMil;
  assert.ok(review(noSkew.design,noSkew.geometry).skipped.some(s=>s.rule==='R104'));
  const samePair=structuredClone(skew);samePair.design.expect.pairs=[['LINK','LINK']];
  assert.ok(codes(review(samePair.design,samePair.geometry)).includes('R005'));
  const sameGroup=structuredClone(group);sameGroup.design.pcbSpec.review.lengthGroups[0].nets=['LINK','LINK'];
  assert.ok(codes(review(sameGroup.design,sameGroup.geometry)).includes('R005'));
  const thin={footprints:['A','B'].map(ref=>({ref,bbox:{x1:-1,y1:-1,x2:1,y2:1},pads:[{num:'1',net:'N',at:[0,0],width:100,height:2}]}))};
  const rotated={board:{width:1000,height:1000},pcbSpec:{place:{A:[200,200,45],B:[200,210,45]},review:{services:[{from:'A.1',to:'B.1',maxDistanceMil:1}]}}};
  assert.deepEqual(codes(review(rotated,thin)),['R003']);
  const rulesCli=spawnCaptured(process.execPath,[path.join(root,'scripts/layout-review.js'),'--rules'],{cwd:root});
  assert.equal(rulesCli.status,0,rulesCli.stderr);
  const scope = review(rowOk.design, rowOk.geometry).scope;
  assert.match(scope.routing, /not a differential-pair, impedance/);
  assert.match(scope.placement, /not a placement engine/);

  console.log('PASS: layout-review declarations, tolerances, services, edges, pairs and length groups');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
