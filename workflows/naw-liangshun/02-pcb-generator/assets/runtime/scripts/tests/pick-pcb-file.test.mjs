import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pickPcbFile } from '../../workflow/stages/05-pcb.mjs';

/* 回归背景（2026-10-20 真实工程实测）：文件夹工程的 pcb 目录里，除主 PCB 外
   还带一个 doc_<hash>.epcb2 库文档包（DEVICE/SYMBOL/FOOTPRINT）。
   readdirSync 的顺序让 find('.epcb2') 先命中库文档包 → 布线读到空焊盘列表。 */

const mk = (files, idx) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pickpcb-'));
  const pcbDir = path.join(root, 'pcb');
  fs.mkdirSync(pcbDir, { recursive: true });
  for (const f of files) fs.writeFileSync(path.join(pcbDir, f), '');
  const idxFile = path.join(root, 'proj.eprj3');
  fs.writeFileSync(idxFile, JSON.stringify(idx));
  return { root, pcbDir, idxFile };
};

test('按工程索引选主 PCB，不被 doc_*.epcb2 库文档包抢走', () => {
  const { root, pcbDir, idxFile } = mk(['doc_d9e4c3d6.epcb2', 'PCB1.epcb2'],
    { profile: { pcbs: { abc: { uuid: 'abc', title: 'PCB1' } } } });
  try {
    assert.equal(pickPcbFile(pcbDir, idxFile), 'PCB1.epcb2');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('索引读不到时，兜底排除 doc_* 命名', () => {
  const { root, pcbDir } = mk(['doc_d9e4c3d6.epcb2', 'MyBoard.epcb2'], {});
  try {
    assert.equal(pickPcbFile(pcbDir, path.join(root, 'missing.eprj3')), 'MyBoard.epcb2');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('只有库文档包时仍返回它（不返回 null 造成误判）', () => {
  const { root, pcbDir, idxFile } = mk(['doc_d9e4c3d6.epcb2'], { profile: { pcbs: {} } });
  try {
    assert.equal(pickPcbFile(pcbDir, idxFile), 'doc_d9e4c3d6.epcb2');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('目录里没有 PCB 时返回 null', () => {
  const { root, pcbDir, idxFile } = mk([], {});
  try {
    assert.equal(pickPcbFile(pcbDir, idxFile), null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
