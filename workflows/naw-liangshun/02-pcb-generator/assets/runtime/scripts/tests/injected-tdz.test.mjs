import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findTdzSuspicions } from '../../../../scripts/check-injected-tdz.mjs';

/* 回归背景（2026-10-20 真实跑）：pcb-gnd-fanout.js 顶层 expandRefs 先用了 fineRefs，
   fineRefs 在后才声明 → ReferenceError（TDZ），整段 GND 扇出中断，代价是一整轮跑。 */

const mk = (files) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tdz-'));
  for (const [n, lines] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), lines.join('\n'));
  return dir;
};

test('抓到顶层先用后声明（真实踩过的形状）', () => {
  const dir = mk({ 'bad.js': [
    'const out = {};',
    'const expandRefs = new Set([...x].filter((r) => fineRefs.has(r)));',
    'const fineRefs = new Set();',
  ] });
  try {
    const hits = findTdzSuspicions(dir);
    assert.ok(hits.some((h) => h.file === 'bad.js' && h.name === 'fineRefs'),
      '应报出 fineRefs：' + JSON.stringify(hits));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('声明在前不报（正确写法）', () => {
  const dir = mk({ 'good.js': [
    'const fineRefs = new Set();',
    'const expandRefs = new Set([...x].filter((r) => fineRefs.has(r)));',
  ] });
  try {
    assert.deepEqual(findTdzSuspicions(dir), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('嵌套作用域的同名 const 不误报（只查顶层声明）', () => {
  const dir = mk({ 'nested.js': [
    'const run = () => {',
    '  const q = 1;',
    '  return q.x;',
    '};',
    'const q = { x: 2 };',
  ] });
  try {
    assert.deepEqual(findTdzSuspicions(dir), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('注释里提到不算使用', () => {
  const dir = mk({ 'comment.js': [
    '/* fineRefs.has 的说明 */',
    '// fineRefs.has(r)',
    'const fineRefs = new Set();',
  ] });
  try {
    assert.deepEqual(findTdzSuspicions(dir), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('真实注入脚本目录当前无 TDZ 疑似', () => {
  const real = path.resolve(path.dirname(new URL(import.meta.url).pathname.slice(1)),
    '..', '..', 'workflow', 'code');
  assert.deepEqual(findTdzSuspicions(real).map((h) => h.file + ':' + h.name), []);
});
