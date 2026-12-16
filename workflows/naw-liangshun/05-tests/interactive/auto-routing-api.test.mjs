import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { assertTrialApproval, assertTrialScope, trialCopperDelta } from '../../02-pcb-generator/assets/runtime/interactive/native-routing-trial.mjs';
import { routingPermission } from '../../02-pcb-generator/assets/runtime/interactive/stages.mjs';

const WORKSPACE = path.resolve(import.meta.dirname, '..', '..');
const ENTRY = path.join(WORKSPACE, '02-pcb-generator/scripts/auto-routing-optimization.mjs');
const SANDBOX = path.join(WORKSPACE, '02-pcb-generator/assets/runtime/workflow/code/pcb-auto-routing-optimization.js');
const SKILL_REF = path.join(WORKSPACE, 'skills/pcb-workflow/references/auto-routing-optimization.md');
const API_ROOT = 'D:/Naw-PCB-work/AutoRoutingOptimization-API';

function run(args) {
  return spawnSync(process.execPath, [ENTRY, ...args], {
    cwd: WORKSPACE,
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, PCB_WORKFLOW_OFFLINE: '1' },
  });
}

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-routing-test-'));
  const project = path.join(dir, 'project');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'project.eprj3'), '{}', 'utf8');
  const request = {
    schema: 'lceda-auto-routing-optimization-request/v1',
    job: { pollIntervalMs: 1000, timeoutMs: 900000, cancelOnTimeout: true },
    props: {
      RoutingNets: ['SDA', 'SCL'],
      layers: [1, 2],
      existingPrimitiveMode: 'keep',
      cornerStyle: 0,
      optimization: 1,
    },
  };
  const requestFile = path.join(dir, 'request.json');
  fs.writeFileSync(requestFile, JSON.stringify(request, null, 2), 'utf8');
  return { dir, project, requestFile, request };
}

test('auto-routing wrapper dry-run validates request without opening EDA write path', () => {
  const f = fixture();
  try {
    const r = run(['--project', f.project, '--request', f.requestFile, '--dry-run']);
    assert.equal(r.status, 0, r.stderr || r.stdout);
    const output = JSON.parse(r.stdout);
    assert.equal(output.ok, true);
    assert.equal(output.dryRun, true);
    assert.equal(output.plan.mode, 'job');
    assert.deepEqual(output.plan.props.RoutingNets, ['SDA', 'SCL']);
    assert.deepEqual(output.plan.notRun, ['NATIVE_DRC', 'CONNECTIVITY', 'COLD_READBACK', 'MANUFACTURING']);
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('auto-routing wrapper rejects lowercase routingNets and missing write authorization', () => {
  const f = fixture();
  try {
    const invalid = { ...f.request, props: { ...f.request.props, routingNets: ['SDA'] } };
    fs.writeFileSync(f.requestFile, JSON.stringify(invalid, null, 2), 'utf8');
    let r = run(['--project', f.project, '--request', f.requestFile, '--dry-run']);
    assert.equal(r.status, 1);
    assert.equal(JSON.parse(r.stdout).code, 'REQUEST_INVALID');

    const emptyNets = { ...f.request, props: { ...f.request.props, RoutingNets: [] } };
    fs.writeFileSync(f.requestFile, JSON.stringify(emptyNets, null, 2), 'utf8');
    r = run(['--project', f.project, '--request', f.requestFile, '--dry-run']);
    assert.equal(r.status, 1);
    assert.equal(JSON.parse(r.stdout).code, 'REQUEST_INVALID');
    assert.match(JSON.parse(r.stdout).message, /空数组含义为全部未布线网络/);

    fs.writeFileSync(f.requestFile, JSON.stringify(f.request, null, 2), 'utf8');
    r = run(['--project', f.project, '--request', f.requestFile]);
    assert.equal(r.status, 1);
    assert.equal(JSON.parse(r.stdout).code, 'WRITE_AUTH_REQUIRED');
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('auto-routing wrapper rejects Source tree before any EDA session', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-routing-source-test-'));
  try {
    const project = path.join(dir, 'Source', 'project');
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, 'project.eprj3'), '{}', 'utf8');
    const requestFile = path.join(dir, 'request.json');
    fs.writeFileSync(requestFile, JSON.stringify({
      schema: 'lceda-auto-routing-optimization-request/v1',
      props: { RoutingNets: ['SDA'], layers: [1, 2], existingPrimitiveMode: 'keep', optimization: 1 },
    }, null, 2), 'utf8');
    const r = run(['--project', project, '--request', requestFile, '--dry-run']);
    assert.equal(r.status, 1);
    assert.equal(JSON.parse(r.stdout).code, 'SOURCE_PROJECT_READ_ONLY');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sandbox code parses as an async function body and skill reference is discoverable', () => {
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const code = fs.readFileSync(SANDBOX, 'utf8');
  assert.doesNotThrow(() => new AsyncFunction('eda', '__CLI__', code));
  const reference = fs.readFileSync(SKILL_REF, 'utf8');
  assert.match(reference, /auto-routing-optimization\.mjs/);
  assert.match(reference, /ULTRA_FAST/);
  assert.match(reference, /--confirm-write/);
  assert.equal(fs.existsSync(path.join(API_ROOT, 'api/auto-routing-optimization-request.schema.json')), true);
});

test('arbitrary projects cannot reach EDA even with purported authorization', t => {
  const f = fixture();
  t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }));
  f.request.authorization = { confirmed: true, authorizedBy: 'user', instruction: 'placeholder' };
  fs.writeFileSync(f.requestFile, JSON.stringify(f.request));
  const r = run(['--project', f.project, '--request', f.requestFile, '--confirm-write']);
  assert.equal(r.status, 1);
  assert.equal(JSON.parse(r.stdout).code, 'TRIAL_TASK_REQUIRED');
});

const props = { RoutingNets: ['SDA'], layers: [1, 2], optimization: 1, cornerStyle: 0, existingPrimitiveMode: 'keep' };
const job = { timeoutMs: 60000, pollIntervalMs: 1000, cancelOnTimeout: true };

test('trial scope rejects unbounded, destructive and ultra-fast writes', () => {
  assert.doesNotThrow(() => assertTrialScope({ props, job }));
  for (const patch of [{ optimization: 2 }, { existingPrimitiveMode: 'remove' }, { RoutingNets: 'selected' }, { RoutingNets: undefined }, { layers: [] }])
    assert.throws(() => assertTrialScope({ props: { ...props, ...patch }, job }), { code: 'TRIAL_SCOPE_UNSUPPORTED' });
  assert.throws(() => assertTrialScope({ props, job: { ...job, cancelOnTimeout: false } }), { code: 'TRIAL_SCOPE_UNSUPPORTED' });
});

test('trial approval is only valid for the reviewed PCB, exact request, and current budget', () => {
  const currentReview = { schema: 'pcb-layout-review/v1', revision: 7, reviewId: 'review-7', coldOpenConsistent: true,
    workingProjectPath: 'task.eprj3', coldProof: { postCloseNativeBound: true }, layout: { status: 'PASS' },
    project: { status: 'PASS' }, nativeDrcGate: { ok: true } };
  const routingApproval = { approved: true, approvedBy: 'user', trialOnly: true, reviewId: 'review-7', decisionFile: 'decision.json', decisionSha256: 'dec', source: 'approved trial only' };
  const state = { revision: 7, geometryHash: 'board', bindings: { projectPath: 'task.eprj3' }, workflow: { stage: 'ROUTING', currentReview, routingApproval } };
  const planned = { operationId: 'trial-1', requestSha256: 'req', observedRevision: 7, geometryHash: 'board', pcbUuid: 'pcb' };
  const budget = { enforced: true, canDispatch: true, deadline: new Date(Date.now() + 120000).toISOString() };
  const decision = { ...routingApproval, scope: ['native-routing-trial'], budget: { maxGeometryActions: 1, deadline: budget.deadline }, plannedActions: [planned] };
  const input = { state, taskId: 'test', request: { pcbUuid: 'pcb', authorization: { instruction: decision.source }, job },
    approval: decision, decision, budget, operationId: planned.operationId, requestSha256: planned.requestSha256 };
  assert.equal(assertTrialApproval(input), currentReview);
  assert.equal(routingPermission(state, {}).allowed, false);
  assert.throws(() => assertTrialApproval({ ...input, requestSha256: 'other' }), { code: 'TRIAL_APPROVAL_MISMATCH' });
  assert.throws(() => assertTrialApproval({ ...input, state: { ...state, revision: 8 } }), { code: 'TRIAL_REVIEW_REQUIRED' });
  assert.throws(() => assertTrialApproval({ ...input, budget: { ...budget, canDispatch: false } }), { code: 'BUDGET_EXHAUSTED' });
});

test('native delta preserves all records and detects off-scope additions and narrow traces', () => {
  const existing = { type: 'COMPONENT', id: 'old', body: { x: 10 } };
  const line = { type: 'LINE', id: 'new', body: { netName: 'SDA', layerId: 1 } };
  const raw = (recs, lines = []) => ({ docs: [{ docType: 'PCB', meta: { uuid: 'pcb' }, recs }], lines, vias: [] });
  const afterLines = [{ id: 'new', net: 'SDA', w: 6 }];
  const check = (recs, lines) => trialCopperDelta(raw([existing]), raw(recs, lines), props, { SDA: 8 });
  assert.deepEqual(check([existing, line], afterLines).widthViolations, [{ id: 'new', net: 'SDA', widthMil: 6, expectedMil: 8 }]);
  assert.throws(() => check([line], afterLines), { code: 'READBACK_MISMATCH' });
  assert.throws(() => check([existing, { ...line, body: { netName: 'GND', layerId: 1 } }], afterLines), { code: 'READBACK_MISMATCH' });
  assert.throws(() => check([existing, line], []), { code: 'READBACK_MISMATCH' });
});

function sandboxFixture() {
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const execute = new AsyncFunction('eda', '__CLI__', fs.readFileSync(SANDBOX, 'utf8'));
  const calls = [];
  const eda = {
    dmt_Project: { getCurrentProjectInfo: async () => ({ uuid: 'project', data: [{ pcb: { uuid: 'pcb' } }] }) },
    dmt_EditorControl: { openDocument: async () => 'tab', activateDocument: async () => true },
    dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ uuid: 'pcb', tabId: 'tab', documentType: 3, parentProjectUuid: 'project' }) },
    pcb_Net: { getAllNetsName: async () => ['SDA'] },
    pcb_Layer: { getAllLayers: async () => [1, 2].map(id => ({ id, type: 'SIGNAL', layerStatus: 1, locked: false })) },
    pcb_Drc: { getAllDifferentialPairs: async () => [] },
    pcb_Document: {
      startAutoRouting: async () => { calls.push('start'); return { jobId: 'job' }; },
      getAutoJobStatus: async () => ({ jobId: 'job', state: 'completed' }),
      getAutoJobLog: async () => ({ logs: [], progress: null, result: null }),
      save: async () => { calls.push('save'); return true; },
    },
  };
  const args = { schema: 'lceda-auto-routing-optimization-request/v1', pcbUuid: 'pcb', props, job, deadline: Date.now() + 120000 };
  return { eda, calls, args, run: () => execute(eda, { args }) };
}

test('sandbox writes only to the bound active PCB and does not save failed jobs', async () => {
  const wrong = sandboxFixture();
  wrong.eda.dmt_SelectControl.getCurrentDocumentInfo = async () => ({ uuid: 'different' });
  assert.equal((await wrong.run()).errorCode, 'DOCUMENT_NOT_ACTIVE');
  assert.deepEqual(wrong.calls, []);
  const layers = sandboxFixture();
  layers.eda.pcb_Layer.getAllLayers = async () => [];
  assert.equal((await layers.run()).errorCode, 'TRIAL_LAYER_UNAVAILABLE');
  assert.deepEqual(layers.calls, []);
  const failed = sandboxFixture();
  failed.eda.pcb_Document.getAutoJobStatus = async () => ({ jobId: 'job', state: 'failed' });
  assert.equal((await failed.run()).errorCode, 'JOB_FAILED');
  assert.deepEqual(failed.calls, ['start']);
  const done = sandboxFixture();
  assert.equal((await done.run()).saveApiResult, true);
  assert.deepEqual(done.calls, ['start', 'save']);
});
