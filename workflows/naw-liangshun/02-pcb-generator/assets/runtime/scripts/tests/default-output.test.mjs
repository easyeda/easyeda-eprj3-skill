import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { defaultOutputDir } from '../../workflow/config.mjs';
import { options, main as fromProject } from '../../../../scripts/from-project.mjs';
import { independentWorkDir, relocateGeneratedProject, closedProjectSessionProof } from '../../workflow/lib/delivery-paths.mjs';
import { copyProject } from '../../../../scripts/run-eda.mjs';
import { loadTask } from '../../../../../pcb-task.mjs';

const workspace = path.resolve(import.meta.dirname, '../../../../..');

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcb-output-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('output defaults use the explicit environment, then machine config, then workspace', () => {
  const machine = path.join(os.tmpdir(), 'configured-projects');
  const explicit = path.join(os.tmpdir(), 'environment-projects');
  assert.equal(defaultOutputDir(workspace, { env: {}, config: {} }), path.join(workspace, 'output'));
  assert.equal(defaultOutputDir(workspace, { env: {}, config: { outputDir: machine } }), machine);
  assert.equal(defaultOutputDir(workspace, { env: { LCEDA_PROJECT_DIR: explicit }, config: { outputDir: machine } }), explicit);
});

test('from-project CLI preserves explicit output and uses the configured default when omitted', () => {
  assert.equal(options([]).output, defaultOutputDir(workspace));
  assert.equal(options(['--output', 'chosen-delivery']).output, 'chosen-delivery');
});

test('task output remains relative to the task file and overrides the machine destination', t => {
  const dir = temporary(t), file = path.join(dir, 'task.json');
  const task = { schema: 'pcb-workflow-task/v1', name: 'output-contract', source: 'source',
    netlist: 'external.net', constraints: 'constraints.json', mode: 'layout' };
  fs.writeFileSync(file, JSON.stringify(task));
  assert.equal(loadTask(file).output, defaultOutputDir(workspace));
  fs.writeFileSync(file, JSON.stringify({ ...task, output: 'delivery' }));
  const plan = loadTask(file);
  assert.equal(plan.output, path.join(dir, 'delivery'));
  assert.equal(plan.args[plan.args.indexOf('--output') + 1], path.join(dir, 'delivery'));
  assert.deepEqual(fs.readdirSync(dir), ['task.json']);
});

test('run-eda dry-run uses configured output and honors CLI output without creating projects', t => {
  const dir = temporary(t), envRoot = path.join(dir, 'environment'), explicitRoot = path.join(dir, 'explicit');
  const entry = path.join(workspace, '02-pcb-generator/scripts/run-eda.mjs');
  const input = path.join(workspace, '02-pcb-generator/references/examples/two-channel-filter.json');
  const env = { ...process.env, LCEDA_PROJECT_DIR: envRoot, PCB_WORKFLOW_OFFLINE: '1' };
  const run = extra => {
    const result = spawnSync(process.execPath, [entry, '--input', input, '--name', 'output-contract-dry-' + process.pid,
      '--dry-run', ...extra], { encoding: 'utf8', env, windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.equal(run([]).output, envRoot);
  assert.equal(run(['--output', explicitRoot]).output, explicitRoot);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('working and delivery directories stay independent under the same project root', () => {
  const root = path.join(os.tmpdir(), 'project-root'), preferred = path.join(root, 'demo');
  assert.equal(independentWorkDir(preferred, preferred), path.join(root, '.pcb-work', 'demo'));
  assert.equal(independentWorkDir(preferred, path.join(root, 'delivery', 'demo')), preferred);
  assert.throws(() => independentWorkDir(preferred, path.join(preferred, 'nested')), /independent/);
  assert.throws(() => independentWorkDir(preferred, root), /independent/);
});

test('from-project default dry-run plans separate work and delivery without creating either', async t => {
  const dir = temporary(t), source = path.join(dir, 'source'), projectRoot = path.join(dir, 'projects');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'source.eprj3'), JSON.stringify({ profile: { schematics: { a: { uuid: 'a' } } } }));
  const previous = process.env.LCEDA_PROJECT_DIR;
  process.env.LCEDA_PROJECT_DIR = projectRoot;
  t.after(() => { if (previous === undefined) delete process.env.LCEDA_PROJECT_DIR; else process.env.LCEDA_PROJECT_DIR = previous; });
  const logged = [], log = t.mock.method(console, 'log', value => logged.push(value));
  assert.equal(await fromProject(['--source', source, '--name', 'default-delivery-contract-' + process.pid, '--dry-run']), 0);
  log.mock.restore();
  const plan = JSON.parse(logged[0]), name = 'default-delivery-contract-' + process.pid;
  assert.equal(plan.workProject, path.join(projectRoot, '.pcb-work', name));
  assert.equal(plan.output, path.join(projectRoot, name));
  assert.equal(fs.existsSync(projectRoot), false);
});

test('generated project relocation preserves bytes, never overwrites work, and leaves copy gates intact', t => {
  const dir = temporary(t), source = path.join(dir, 'demo');
  fs.mkdirSync(path.join(source, 'exports'), { recursive: true });
  fs.writeFileSync(path.join(source, 'demo.eprj3'), '{"name":"demo"}');
  fs.writeFileSync(path.join(source, 'exports', 'manufacturing.zip'), Buffer.from([0, 255, 42]));
  const state = { projectDir: source, projectPath: path.join(source, 'demo.eprj3'), exportDir: path.join(source, 'exports') };
  assert.throws(() => copyProject(source, source, 'demo'), /交付目标已存在/);
  const work = path.join(dir, '.pcb-work', 'demo');
  fs.mkdirSync(work, { recursive: true });
  assert.throws(() => relocateGeneratedProject(state, source, 'demo'), /already exists/);
  fs.rmdirSync(work);
  const result = relocateGeneratedProject(state, source, 'demo');
  assert.equal(result.state.projectDir, work);
  assert.equal(result.state.projectPath, path.join(work, 'demo.eprj3'));
  assert.equal(result.relocation.bytesUnchanged, true);
  assert.equal(result.relocation.files.length, 2);
  assert.equal(fs.existsSync(source), false);
  assert.deepEqual(fs.readFileSync(path.join(work, 'exports', 'manufacturing.zip')), Buffer.from([0, 255, 42]));
  assert.throws(() => copyProject(work, source, 'demo'), /独立验收/);
  assert.equal(relocateGeneratedProject(result.state, source, 'demo').relocation, null);
});

test('generated relocation refuses a work junction that escapes the project root', t => {
  const dir = temporary(t), root = path.join(dir, 'projects'), source = path.join(root, 'demo'), outside = path.join(dir, 'outside');
  fs.mkdirSync(source, { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(source, 'demo.eprj3'), '{"name":"demo"}');
  try { fs.symlinkSync(outside, path.join(root, '.pcb-work'), process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { t.skip('Directory links unavailable: ' + error.code); return; }
  assert.throws(() => relocateGeneratedProject({ projectDir: source, projectPath: path.join(source, 'demo.eprj3') }, source, 'demo'), /outside/);
  assert.equal(fs.existsSync(path.join(source, 'demo.eprj3')), true);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('relocation requires its writer close and rejects active or unknown sessions on the exact Windows project', () => {
  const projectPath = 'D:\\projects\\demo\\demo.eprj3', sessionId = 'writer-123';
  const closeEvidence = { ok: true, value: { sessionId, status: 'closed' } };
  const prove = entries => closedProjectSessionProof({ ok: true, value: entries }, { projectPath, sessionId, closeEvidence });
  assert.equal(prove([{ sessionId, status: 'destroyed', path: projectPath }]).closeConfirmed, true);
  assert.equal(prove([]).writerListed, false);
  assert.throws(() => prove([{ sessionId, status: 'alive' }]), /nonterminal/);
  assert.throws(() => prove([{ sessionId, status: 'closing' }]), /nonterminal/);
  assert.throws(() => prove([{ sessionId, status: 'unknown' }]), /nonterminal/);
  assert.throws(() => prove([{ sessionId: 'other', status: 'running', path: 'd:/PROJECTS/demo/DEMO.eprj3' }]), /nonterminal/);
  assert.throws(() => prove([{ sessionId: 'other', path: 'd:/PROJECTS/demo/DEMO.eprj3' }]), /nonterminal/);
  assert.throws(() => prove([{ sessionId: 'other', status: 'alive', path: 'd:/projects/demo' }]), /nonterminal/);
  assert.equal(prove([{ sessionId: 'user-session', status: 'alive', path: 'D:/other-projects/demo/demo.eprj3', title: 'demo' }]).listedMatchingSessions, 0);
  assert.throws(() => closedProjectSessionProof({ ok: true, value: [] }, { projectPath, sessionId,
    closeEvidence: { ok: true, value: { sessionId: 'another-writer', status: 'closed' } } }), /matching/);
  assert.throws(() => closedProjectSessionProof({ ok: true, value: [] }, { projectPath, sessionId,
    closeEvidence: { ok: true, value: { sessionId, status: 'closing' } } }), /matching/);
  assert.throws(() => closedProjectSessionProof({ ok: true, value: [] }, { projectPath, sessionId }), /matching/);
});
