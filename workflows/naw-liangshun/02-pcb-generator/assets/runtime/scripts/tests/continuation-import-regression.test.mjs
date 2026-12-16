import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { adoptedLayoutProvenance } from '../../interactive/continuation.mjs';
import { layoutFingerprint } from '../../interactive/stages.mjs';
import { sha256, stableStringify } from '../../interactive/protocol.mjs';

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pcb-continuation-import-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const evidence = path.join(directory, 'review-native.json');
  fs.writeFileSync(evidence, '{"reviewed":true}\n');
  const board = {
    copperLayers: 2, outline: { path: [0, 0, 'L', 1000, 0, 1000, 1000, 0, 1000, 0, 0] },
    components: [{ componentId: 'mechanical', ref: 'J1', x: 100, y: 100, rotationDeg: 0, layerId: 1, pads: [] },
      { componentId: 'placed', ref: 'R1', x: 200, y: 200, rotationDeg: 0, layerId: 1, pads: [] }],
    lines: [], vias: [], pours: [], solidFills: [],
  };
  const constraints = { pcb: { lockedRefs: ['J1'] } };
  const review = {
    schema: 'pcb-layout-review/v1', reviewId: 'review-import-regression', revision: 2, board,
    layoutFingerprint: layoutFingerprint(board), adoptedLayout: { schema: 'pcb-adopted-layout/v1' },
    bindings: { constraintsSha256: sha256(stableStringify(constraints)) },
    files: [{ path: evidence, sha256: sha256(fs.readFileSync(evidence)) }],
  };
  return { directory, evidence, board, constraints, review };
}

test('adopting a valid reviewed layout executes fingerprint and file checks before returning provenance', t => {
  const f = fixture(t);
  assert.deepEqual(adoptedLayoutProvenance(f.review, null, f.board, f.constraints), {
    J1: 'mechanical_fixed', R1: 'adopted_reviewed_layout',
  });
});

test('changed reviewed artifact is rejected instead of inheriting provenance', t => {
  const f = fixture(t);
  fs.writeFileSync(f.evidence, '{"reviewed":false}\n');
  assert.throws(() => adoptedLayoutProvenance(f.review, null, f.board, f.constraints),
    error => error.code === 'CONSTRAINT_VIOLATION' && error.message.includes('哈希'));
});

test('changed component pose is rejected after verifying reviewed files', t => {
  const f = fixture(t), changed = structuredClone(f.board);
  changed.components[1].x += 1;
  assert.throws(() => adoptedLayoutProvenance(f.review, null, changed, f.constraints),
    error => error.code === 'CONSTRAINT_VIOLATION' && error.message.includes('不一致'));
});

test('single-object adoption validates original commit evidence using the bound evidence directory', t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.directory, 'evidence'));
  const operation = { kind: 'commit', action: 'move_component', operationId: 'op-adoption',
    committedRevision: 2, diff: { ref: 'R1' }, evidence: 'op-adoption.json' };
  const operationsFile = path.join(f.directory, 'operations.jsonl');
  fs.writeFileSync(operationsFile, JSON.stringify(operation) + '\n');
  fs.writeFileSync(path.join(f.directory, 'evidence', operation.evidence), JSON.stringify({ ok: true,
    request: { operationId: operation.operationId, action: operation.action, target: { ref: 'R1' } } }));
  f.review.authoringMode = 'ai-single-object';
  f.review.authoringProvenance = { enforced: true, seededRefs: [] };
  assert.deepEqual(adoptedLayoutProvenance(f.review, operationsFile, f.board, f.constraints), {
    J1: 'mechanical_fixed', R1: 'agent_choice',
  });
});
