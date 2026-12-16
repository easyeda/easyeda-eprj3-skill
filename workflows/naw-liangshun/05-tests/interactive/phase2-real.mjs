/** Real EDA maintenance regression. Writes only its explicitly named isolated task. */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { taskDirs, writeJson, readState, readOperations } from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import { nodeEnv } from '../../02-pcb-generator/assets/runtime/workflow/lib/lceda.mjs';
import { closeWriterSession } from '../../02-pcb-generator/assets/runtime/interactive/session.mjs';
import { nativePcbGeometry } from '../../02-pcb-generator/assets/runtime/scripts/pcb-native-geometry.mjs';

const taskId = process.argv[2] || 'interactive-phase2-filter-20261028a';
if (!/^interactive-phase2-[a-z0-9_-]+$/.test(taskId)) throw new Error('Explicit phase2 task required');
const task = 'tasks/agent/' + taskId + '.json', dirs = taskDirs(taskId);
const logs = path.join(dirs.base, 'phase2-tests');
fs.mkdirSync(logs, { recursive: true });
let step = fs.readdirSync(logs).filter((f) => f.endsWith('.log')).length;
const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function launch(command, args = [], env = {}) {
  const log = path.join(logs, String(++step).padStart(3, '0') + '-' + command + '.log');
  const child = spawn(process.execPath, ['pcb-agent.mjs', command, '--task', task, ...args], {
    env: { ...nodeEnv(), ...env }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (b) => { output += b; }); child.stderr.on('data', (b) => { output += b; });
  const done = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => {
      fs.writeFileSync(log, output);
      const start = output.indexOf('{\n');
      let value; try { value = JSON.parse(output.slice(start)); } catch { value = null; }
      console.log(command, code ?? signal, value?.status || value?.finalStatus || value?.message || '', log);
      resolve({ code, signal, value, log });
    });
  });
  return { child, done };
}
async function cli(command, args = [], ok = true) {
  const r = await launch(command, args).done;
  if (ok) assert.equal(r.value?.ok, true, fs.readFileSync(r.log, 'utf8'));
  return r.value;
}
function request(op, parameters) {
  const st = readState(taskId);
  return { schema: 'pcb-interactive-action/v1', taskId, attemptId: st.attemptId,
    operationId: op, observedRevision: st.revision, action: 'move_component',
    target: { ref: 'R3' }, parameters: { x: 466.2, y: -229.8, rotationDeg: 90, unit: 'mil', ...parameters },
    intent: { reason: 'M3 independent fixture fault recovery regression' } };
}
async function waitUntil(test, limit = 40000) {
  const deadline = Date.now() + limit;
  while (!test()) { if (Date.now() > deadline) throw new Error('Test deadline exceeded'); await sleep(100); }
}
async function inject(stage, op) {
  const req = request(op), file = path.join(logs, op + '.json'); writeJson(file, req);
  const faultFile = path.join(dirs.base, 'fault-injection.json');
  const marker = path.join(dirs.base, 'fault-reached.json');
  if (fs.existsSync(marker)) fs.unlinkSync(marker);
  writeJson(faultFile, { schema: 'pcb-maintainer-fault/v1', taskId, enabled: true, stage, delayMs: 15000 });
  const runner = launch('act', ['--request', file], { PCB_INTERACTIVE_FAULT_CONFIG: faultFile });
  if (['after-prepare', 'after-invoke', 'after-commit'].includes(stage)) {
    await waitUntil(() => fs.existsSync(marker));
    assert.equal(JSON.parse(fs.readFileSync(marker)).pid, runner.child.pid);
    runner.child.kill('SIGTERM');
  }
  const outcome = await runner.done;
  if (stage.endsWith('-delay')) {
    assert.equal(outcome.value?.status, 'UNCERTAIN');
    assert.equal(outcome.value?.error?.code, 'WRITE_UNCERTAIN');
    const immediate = await cli('reconcile', ['--resolve'], false);
    assert.equal(immediate.ok, false, 'must not settle an invocation still running in the renderer');
    results.push({ case: stage + '-in-flight-blocked', ok: true });
    const p = [...readOperations(taskId)].reverse().find((r) => r.kind === 'prepare' && r.operationId === op);
    await waitUntil(() => fs.existsSync(path.join(dirs.evidenceDir, p.executionFinished)));
  }
  const settled = await cli('reconcile', ['--resolve']);
  const resolution = settled.resolutions.find((r) => r.operationId === op);
  assert.equal(resolution?.verdict, stage === 'after-prepare' ? 'NOT_EXECUTED'
    : stage === 'after-commit' ? 'STATE_REPAIRED_FROM_COMMIT' : 'FULLY_EXECUTED');
  results.push({ case: stage, ok: true, resolution, revision: settled.revision, processResult: outcome.code ?? outcome.signal });
  if (stage !== 'after-prepare') {
    const replay = await cli('act', ['--request', file]); assert.equal(replay.status, 'DEDUPLICATED');
    const undone = await cli('undo', ['--operation', op]); assert.equal(undone.verify.rotationDeg, 0);
  }
}

try {
  if (process.argv.includes('--m3')) {
    await inject('after-prepare', 'op-m3-before-dispatch');
    await inject('after-invoke', 'op-m3-after-write');
    await inject('before-write-delay', 'op-m3-timeout-before');
    await inject('after-write-delay', 'op-m3-timeout-after');
    await cli('finalize');
    const branchId = taskId + '-branch';
    await cli('branch', ['--name', branchId]);
    results.push({ case: 'branch-created', ok: true, taskId: branchId });
  }
  if (process.argv.includes('--branch-close')) {
    await cli('resume');
    const req = request('op-m3-branch-continue');
    const file = path.join(logs, req.operationId + '.json'); writeJson(file, req);
    const action = await cli('act', ['--request', file]); assert.equal(action.status, 'ACCEPTED');
    const final = await cli('finalize');
    assert.equal(final.coldOpenConsistent, true); assert.equal(final.countsConsistent, true);
    results.push({ case: 'branch-continue-and-cold-finalize', ok: true, revision: final.revision });
  }
  if (process.argv.includes('--signals')) {
    for (const source of ['op-000001-move-R2.json', 'op-000004-connect-1n1.json',
      'op-000005-connect-r2.json', 'op-000030-crosslayer.json', 'op-000031-connect-r4.json']) {
      const previous = JSON.parse(fs.readFileSync(path.join('tasks/agent', source), 'utf8'));
      const st = readState(taskId);
      const req = { ...previous, taskId, attemptId: st.attemptId,
        operationId: 'op-p2-' + previous.operationId.slice(3), observedRevision: st.revision };
      const file = path.join(logs, req.operationId + '.json'); writeJson(file, req);
      const action = await cli('act', ['--request', file]); assert.equal(action.status, 'ACCEPTED');
    }
    const final = await cli('finalize');
    assert.equal(final.unfinished.totals.unconnected, 1);
    results.push({ case: 'source-to-signal-routing', ok: true, revision: final.revision });
  }
  if (process.argv.includes('--ground')) {
    let st = readState(taskId);
    const req = { schema: 'pcb-interactive-action/v1', taskId, attemptId: st.attemptId,
      operationId: 'op-p2-plan-ground', observedRevision: st.revision, action: 'plan_ground',
      parameters: { net: 'GND', unit: 'mil' } };
    const planFile = path.join(logs, req.operationId + '.json'); writeJson(planFile, req);
    const planned = await cli('act', ['--request', planFile]); assert.equal(planned.status, 'PLANNED');
    st = readState(taskId);
    const apply = { ...req, operationId: 'op-p2-apply-ground', observedRevision: st.revision, action: 'apply_pours',
      parameters: { planHash: planned.planHash, unit: 'mil' } };
    const applyFile = path.join(logs, apply.operationId + '.json'); writeJson(applyFile, apply);
    const applied = await cli('act', ['--request', applyFile]); assert.equal(applied.status, 'ACCEPTED');
    const replay = await cli('act', ['--request', applyFile]); assert.equal(replay.status, 'DEDUPLICATED');
    const final = await cli('finalize');
    assert.equal(final.checks.GROUND_POUR_CONNECTIVITY.status, 'PASS');
    assert.equal(final.unfinished.totals.unconnected, 0); assert.equal(final.drc.total, 0);
    results.push({ case: 'ground-pour-cold-connectivity', ok: true, revision: final.revision,
      drc: final.drc, ground: final.checks.GROUND_POUR_CONNECTIVITY, counts: final.counts });
  }
  if (process.argv.includes('--session-loss')) {
    const closed = await closeWriterSession(taskId); assert.equal(closed.ok, true);
    const lost = await cli('reconcile'); assert.equal(lost.verdict, 'SESSION_LOST_OR_CLOSED');
    await cli('resume');
    const req = request('op-m3-session-recovered', { rotationDeg: 0 });
    const file = path.join(logs, req.operationId + '.json'); writeJson(file, req);
    await cli('act', ['--request', file]);
    const final = await cli('finalize'); assert.equal(final.coldOpenConsistent, true);
    results.push({ case: 'owned-session-loss-resume-continue-cold', ok: true, revision: final.revision });
  }
  if (process.argv.includes('--commit-window')) {
    await cli('resume');
    await inject('after-commit', 'op-m3-journal-state-window');
    const final = await cli('finalize'); assert.equal(final.coldOpenConsistent, true);
    results.push({ case: 'journal-committed-state-not-yet-written', ok: true, revision: final.revision });
  }
  if (process.argv.includes('--partial')) {
    await cli('resume');
    const previous = JSON.parse(fs.readFileSync('tasks/agent/op-000004-connect-1n1.json', 'utf8'));
    const st = readState(taskId), req = { ...previous, taskId, attemptId: st.attemptId,
      operationId: 'op-m3-partial-path', observedRevision: st.revision };
    const file = path.join(logs, req.operationId + '.json'); writeJson(file, req);
    const faultFile = path.join(dirs.base, 'fault-injection.json');
    writeJson(faultFile, { schema: 'pcb-maintainer-fault/v1', taskId, enabled: true, stage: 'partial-path-failure', delayMs: 1000 });
    const r = await launch('act', ['--request', file], { PCB_INTERACTIVE_FAULT_CONFIG: faultFile }).done;
    assert.equal(r.value.status, 'UNCERTAIN');
    const settled = await cli('reconcile', ['--resolve'], false);
    assert.equal(settled.resolutions[0].verdict, 'PARTIAL_OR_UNKNOWN');
    assert.equal(settled.ok, false); assert.equal(readState(taskId).revision, st.revision);
    const replay = await cli('act', ['--request', file], false); assert.equal(replay.ok, false);
    const resumed = await cli('resume'); assert.equal(resumed.requiresReconcile, true);
    const final = await cli('finalize', [], false); assert.equal(final.ok, false);
    const branch = await cli('branch', ['--name', taskId + '-unsafe'], false); assert.equal(branch.ok, false);
    const saved = await cli('save', ['--recovery-evidence']); assert.equal(saved.savedForEvidence, true);
    assert.equal(readState(taskId).status, 'RECOVERY_REQUIRED');
    const closed = await closeWriterSession(taskId); assert.equal(closed.ok, true);
    const native = nativePcbGeometry(path.join(readState(taskId).bindings.targetDir, 'pcb/PCB1.epcb2'));
    assert.equal(native.lines.length, 1);
    results.push({ case: 'partial-native-evidence-saved', ok: true, lines: native.lines.length, state: readState(taskId).status });
    results.push({ case: 'partial-write-remains-blocked-through-resume-finalize-branch', ok: true,
      verdict: settled.resolutions[0].verdict, nativeProjectClosedAndPreserved: true, nativePartialLinesSaved: 1 });
  }
  writeJson(path.join(logs, 'results-' + Date.now() + '.json'), { ok: true, taskId, results });
} catch (e) {
  writeJson(path.join(logs, 'failure-' + Date.now() + '.json'), { ok: false, taskId, results, error: e.message, stack: e.stack });
  throw e;
}
