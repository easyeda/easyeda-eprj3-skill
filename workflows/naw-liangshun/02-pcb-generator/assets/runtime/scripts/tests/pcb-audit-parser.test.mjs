import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseEpcb2 } from '../pcb-audit-parse.mjs';
import { rec } from '../p2-lib.mjs';

test('原生保存将封装和位号移至ATTR后，审计仍能识别组件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcb-attrs-'));
  try {
    const file = path.join(dir, 'pcb.epcb2');
    fs.writeFileSync(file, [rec('DOCHEAD', 1, 'PCB', { docType: 'PCB', uuid: 'PCB' }),
      rec('COMPONENT', 2, 'c1', { attrs: { 'Unique ID': 'gge1' } }),
      rec('ATTR', 3, 'f1', { parentId: 'c1', key: 'Footprint', value: 'fp1' }),
      rec('ATTR', 4, 'r1', { parentId: 'c1', key: 'Designator', value: 'U1' })].join('\n'));
    const c = parseEpcb2(file).docs[0].recs.find(r => r.type === 'COMPONENT');
    assert.equal(c.body.attrs.Footprint, 'fp1');
    assert.equal(c.body.attrs.Designator, 'U1');
    assert.equal(c.body.attrs['Unique ID'], 'gge1');
  } finally {
    assert.ok(path.resolve(dir).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(dir, { recursive: true });
  }
});
