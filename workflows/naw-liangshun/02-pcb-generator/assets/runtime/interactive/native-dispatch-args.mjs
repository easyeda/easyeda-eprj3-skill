import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {sha256, stableStringify, ProtocolError} from './protocol.mjs';
import {invokeFile} from '../workflow/lib/lceda.mjs';
import {writeNativeDispatchScript} from './native-dispatch-hash.mjs';

const code = path.join(import.meta.dirname, 'code', 'agent-dispatch-preflight.js');
const same = (a, b) => stableStringify(a) === stableStringify(b);
const need = (condition, message) => {if (!condition) throw new ProtocolError('RECOVERY_REQUIRED', message);};
const executionKeys = ['taskId', 'operationId', 'requestHash', 'finishedPath'];
export function finishedDispatchReceipt(receipt, execution) {
  return !!receipt && !!execution && receipt.finished === true
    && executionKeys.every(key => typeof execution[key] === 'string' && execution[key].length > 0 && receipt[key] === execution[key]);
}
function boundArgsFile(proof) {
  need(proof?.schema === 'pcb-native-dispatch-args/v1' && typeof proof.projectDir === 'string'
    && typeof proof.path === 'string' && typeof proof.sha256 === 'string', 'Dispatch argument binding missing');
  const root = path.resolve(proof.projectDir), file = path.resolve(proof.path);
  need(path.dirname(file) === root && /^[a-zA-Z0-9_-]{1,100}$/.test(proof.execution?.operationId)
    && path.basename(file) === '.codex-adopted-' + proof.execution.operationId + '-args.json',
    'Dispatch arguments must stay inside the bound project');
  need(!fs.lstatSync(root).isSymbolicLink() && fs.realpathSync(root) === root, 'Dispatch project is a redirected path');
  if (fs.existsSync(file)) need(!fs.lstatSync(file).isSymbolicLink() && fs.lstatSync(file).isFile()
    && fs.realpathSync(file) === file && sha256(fs.readFileSync(file)) === proof.sha256,
    'Dispatch argument bytes or path changed; retain for reconciliation');
  return file;
}
export function stageNativeDispatchArgs({projectDir, operationId, args, evidenceFile}) {
  need(typeof operationId === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(operationId), 'Invalid dispatch operation identity');
  const root = path.resolve(projectDir);
  need(fs.statSync(root).isDirectory() && fs.realpathSync(root) === root, 'Dispatch project is not a real directory');
  need(!fs.readdirSync(root).some(name => /^\.codex-adopted-.*-args\.json$/.test(name)),
    'Prior native dispatch arguments remain; reconcile before another write');
  const bytes = JSON.stringify(args, null, 2);
  need(Buffer.byteLength(bytes) <= 16 * 1024 * 1024 && args?.execution?.operationId === operationId
    && executionKeys.every(key => typeof args.execution[key] === 'string' && args.execution[key].length > 0)
    && typeof args.pcbUuid === 'string' && args.pcbUuid.length > 0 && !fs.existsSync(args.execution.finishedPath),
    'Missing execution identity or oversized native dispatch arguments');
  const file = path.join(root, '.codex-adopted-' + operationId + '-args.json');
  fs.writeFileSync(evidenceFile, bytes, {encoding: 'utf8', flag: 'wx'});
  fs.writeFileSync(file, bytes, {encoding: 'utf8', flag: 'wx'});
  return {schema: 'pcb-native-dispatch-args/v1', projectDir: root, path: file, sha256: sha256(bytes),
    execution: structuredClone(args.execution), pcbUuid: args.pcbUuid};
}
export function releaseNativeDispatchArgs(proof) {
  const file = boundArgsFile(proof);
  if (!fs.existsSync(file)) return {removed: false};
  fs.unlinkSync(file);
  return {removed: true};
}
export function finishNativeDispatchArgs(proof, receipt, execution) {
  need(same(proof?.execution, execution), 'Dispatch cleanup execution differs');
  if (!finishedDispatchReceipt(receipt, execution)) return {removed: false, retained: true};
  return releaseNativeDispatchArgs(proof);
}
export async function preflightNativeDispatch(sessionId, proof, {componentCount, invoke = invokeFile} = {}) {
  boundArgsFile(proof);
  const nonce = crypto.randomUUID(), probePath = proof.execution.finishedPath + '.preflight-' + nonce + '.json';
  const marker = {...proof.execution, schema: 'pcb-native-dispatch-probe/v1', nonce};
  need(!fs.existsSync(probePath), 'Receipt probe already exists');
  const compiled=writeNativeDispatchScript(code,proof.execution.finishedPath+'.preflight-'+nonce+'.js');
  const nativePath = proof.path.split(path.sep).join('/');
  const result = await invoke(sessionId, compiled.path, {args: {path: nativePath, argsSha256: proof.sha256, pcbUuid: proof.pcbUuid,
    componentCount, execution: proof.execution, nonce, probePath}, timeoutMs: 30000, label: 'interactive/dispatch-preflight'});
  const value = result.value, finished = result.ok === true && value?.finished === true
    && value.nonce === nonce && value.path === nativePath && same(value.execution, proof.execution);
  let probeVerified = false, validationError;
  try {
    if (finished && value.ok === true) {
      need(typeof value.argsText === 'string' && sha256(value.argsText) === proof.sha256,
        'Renderer dispatch argument bytes differ');
      probeVerified = fs.existsSync(probePath) && !fs.lstatSync(probePath).isSymbolicLink()
        && same(JSON.parse(fs.readFileSync(probePath, 'utf8')), marker);
      need(probeVerified, 'Renderer receipt write was not read back by the workflow');
      boundArgsFile(proof);
    }
    if (finished && fs.existsSync(probePath)) {
      need(!fs.lstatSync(probePath).isSymbolicLink() && same(JSON.parse(fs.readFileSync(probePath, 'utf8')), marker),
        'Receipt probe changed; retain for reconciliation');
      fs.unlinkSync(probePath);
    }
  } catch (error) {validationError = String(error.message || error);}
  const {argsText, ...summary} = value || {};
  return {ok: !validationError && finished && summary.ok === true && probeVerified, finished,
    result: {...result, ...(value ? {value: summary} : {})}, argsSha256: proof.sha256, code:compiled, probeVerified,
    ...(validationError ? {validationError} : {})};
}
