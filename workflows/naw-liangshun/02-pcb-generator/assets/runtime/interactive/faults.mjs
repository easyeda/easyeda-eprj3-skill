/** Maintainer-only fault controls: absent by default, never accepted from an action request. */
import fs from 'node:fs';
import path from 'node:path';
import { taskDirs, writeJson } from './task.mjs';

export function readFault(taskId) {
  const f = process.env.PCB_INTERACTIVE_FAULT_CONFIG;
  if (!f) return null;
  const expected = path.join(taskDirs(taskId).base, 'fault-injection.json');
  if (path.resolve(f) !== expected) throw new Error('Fault config must be the current task fault-injection.json');
  const cfg = JSON.parse(fs.readFileSync(f, 'utf8'));
  if (cfg.schema !== 'pcb-maintainer-fault/v1' || cfg.taskId !== taskId || cfg.enabled !== true) {
    throw new Error('Invalid maintainer fault config');
  }
  if (!['after-prepare', 'after-invoke', 'after-commit', 'before-write-delay', 'after-write-delay', 'partial-path-failure', 'local-after-delete', 'local-after-first-create','restore-after-delete','restore-after-first-create'].includes(cfg.stage)) {
    throw new Error('Unknown fault stage');
  }
  if (!Number.isInteger(cfg.delayMs) || cfg.delayMs < 1000 || cfg.delayMs > 30000) throw new Error('Invalid fault delay');
  return cfg;
}

export async function faultPause(taskId, cfg, stage) {
  if (cfg?.stage !== stage) return;
  writeJson(path.join(taskDirs(taskId).base, 'fault-reached.json'), { stage, pid: process.pid, at: new Date().toISOString() });
  await new Promise((r) => setTimeout(r, cfg.delayMs));
}
