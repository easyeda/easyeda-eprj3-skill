import test from 'node:test';
import assert from 'node:assert/strict';
import { dropDeletedRecordHistory, rec } from '../p2-lib.mjs';
test('清理空墓碑必须同时删旧历史，不得复活原来的网络覆盖规则', () => {
  const old = rec('RULE_SELECTOR', 1, 'r', { width: 8 });
  const dead = '{"type":"RULE_SELECTOR","ticket":3,"id":"r"}|||';
  const live = rec('RULE_SELECTOR', 2, 's', { width: 10 });
  const input = [old, live, dead];
  assert.deepEqual(dropDeletedRecordHistory(input), [live]);
  assert.equal(input.length, 3);
  assert.deepEqual(dropDeletedRecordHistory([dead, old]), [dead, old]);
});
