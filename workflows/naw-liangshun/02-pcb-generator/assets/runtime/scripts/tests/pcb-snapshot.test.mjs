import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { readCopperSnapshot } from '../pcb-snapshot.mjs';

test('续跑快照拒绝改网、移动焊盘、改板框和原板导入铜箔', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pcb-snapshot-'));
  const file = path.join(temp, 'snapshot.json');
  const pads = [{ k: 'U1:1', net: 'A', x: 100, y: 100, ang: 0,
    hw: 5, hh: 10, shape: 'RECT', through: false, layer: 1, multi: true }];
  const bounds = { minX: 0, minY: 0, maxX: 300, maxY: 300 };
  const original = { pads, bounds, lines: [{ net: 'A', layer: 1,
    x1: 100, y1: 100, x2: 150, y2: 100, w: 5 }], vias: [], route: { imported: [] } };
  try {
    fs.writeFileSync(file, JSON.stringify(original));
    assert.equal(readCopperSnapshot(file, pads, bounds).sha256.length, 64);
    for (const changed of [{ ...pads[0], x: 101 }, { ...pads[0], net: 'B' }]) {
      assert.throws(() => readCopperSnapshot(file, [changed], bounds), /不一致/);
    }
    assert.throws(() => readCopperSnapshot(file, pads, { ...bounds, maxX: 301 }), /不一致/);
    fs.writeFileSync(file, JSON.stringify({ ...original, route: { imported: ['A'] } }));
    assert.throws(() => readCopperSnapshot(file, pads, bounds), /原板导入/);
  } finally {
    assert.ok(temp.startsWith(os.tmpdir() + path.sep));
    fs.rmSync(temp, { recursive: true });
  }
});
