/** Read-only release checks for real bounded replacement, rollback and finishing evidence. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { taskDirs, readOperations, unresolvedWrites, physicalHash } from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import { verifyLocal } from '../../02-pcb-generator/assets/runtime/interactive/local.mjs';
const id='interactive-phase3-filter-20261028a', dirs=taskDirs(id), read=f=>JSON.parse(fs.readFileSync(f,'utf8'));
const ops=readOperations(id), rollbacks=ops.filter(r=>r.kind==='rollback');
assert.equal(rollbacks.length,2);
for(const r of rollbacks) {
  const evidence=read(path.join(dirs.evidenceDir,r.evidence));
  const prep=ops.find(p=>p.kind==='prepare'&&p.operationId===r.operationId);
  const before=read(path.join(dirs.evidenceDir,prep.beforeEvidence));
  assert.equal(physicalHash(before.board),prep.beforePhysicalHash);
  assert.equal(verifyLocal(before.board,evidence.board,evidence.localPlan,{rollback:true}).ok,true);
  assert.equal(r.afterPhysicalHash,physicalHash(evidence.board));
  assert.ok(ops.some(p=>p.kind==='reject'&&p.operationId===r.operationId));
}
const replacement=ops.find(r=>r.kind==='commit'&&r.action==='replace_copper');
assert.ok(replacement);assert.equal(replacement.committedRevision,6);
assert.ok(ops.some(r=>r.kind==='deduplicated'&&r.operationId===replacement.operationId));
const finish=ops.find(r=>r.kind==='commit'&&r.action==='finish_copper');
assert.equal(finish.recovered,true);assert.equal(finish.diff.nativeProof.status,'PASS');
assert.ok(ops.some(r=>r.kind==='deduplicated'&&r.operationId===finish.operationId));
assert.ok(ops.some(r=>r.kind==='reject'&&r.operationId==='op-p3-local-stale-plan'&&r.code==='STALE_STATE'));
for(const taskId of [id,id+'-replay']) {
  const d=taskDirs(taskId),f=read(path.join(d.evidenceDir,'finalize.json'));
  assert.equal(unresolvedWrites(readOperations(taskId)).length,0);
  assert.equal(f.finalStatus,'PARTIAL_VERIFIED');assert.equal(f.coldOpenConsistent,true);
  assert.equal(f.drc.total,0);assert.equal(f.checks.TEARDROP.covered,11);assert.equal(f.checks.TEARDROP.status,'PASS');
  assert.equal(f.checks.GROUND_POUR_CONNECTIVITY.status,'PASS');assert.equal(f.notRun.length,7);assert.deepEqual(f.notVerified,[]);
}
const normal=readOperations(id+'-replay').find(r=>r.kind==='commit'&&r.action==='finish_copper');
assert.notEqual(normal.recovered,true);
const sha=f=>crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const root='runtime/evidence/interactive-phase3-20261028a';
for(const protectedFile of read(path.join(root,'protected-phase2.json')))assert.equal(sha(protectedFile.path),protectedFile.sha256,protectedFile.path);
const baseline=read(path.join(root,'baseline-manifest.json'));
// These historical claims bind the entrypoint and document at the phase3 release.
// Verify exact captured bytes and report current maintenance drift separately.
const historicalEntrypointSha256=baseline.find(f=>f.path==='pcb-task.mjs').sha256;
assert.equal(sha('05-tests/fixtures/historical/phase3-pcb-task.mjs'),historicalEntrypointSha256,'phase3 entrypoint snapshot');
const historicalWorkflowSha256=baseline.find(f=>f.path==='02-pcb-generator/WORKFLOW.md').sha256;
assert.equal(sha('05-tests/fixtures/historical/phase3-WORKFLOW.md'),historicalWorkflowSha256,'phase3 workflow snapshot');
console.log(JSON.stringify({ok:true,realRollbackCases:rollbacks.length,normalAndRecoveredFinish:true,
  phase2DeliveryUnchanged:true,historicalLegacyEntrypointMatches:true,historicalWorkflowMatches:true,
  currentLegacyEntrypointMatchesHistorical:sha('pcb-task.mjs')===historicalEntrypointSha256,
  currentWorkflowMatchesHistorical:sha('02-pcb-generator/WORKFLOW.md')===historicalWorkflowSha256},null,2));
