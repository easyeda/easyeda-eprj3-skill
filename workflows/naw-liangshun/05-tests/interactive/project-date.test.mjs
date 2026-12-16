import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {localProjectDate,datedProjectName} from '../../02-pcb-generator/assets/runtime/interactive/project-date.mjs';

test('visible run dates use the processing day and retain variant suffixes',()=>{
  const now=new Date(2026,10,16,10,0,0);
  assert.equal(localProjectDate(now),'20261116');
  for(const [before,after] of [
    ['interactive-mainboard-route-20261113a','interactive-mainboard-route-20261116a'],
    ['mainboard-2026-11-13-repair','mainboard-20261116-repair'],
    ['mainboard_20261113_ab','mainboard_20261116_ab'],
    ['mainboard','mainboard-20261116'],
    ['mainboard-20260230','mainboard-20260230-20261116'],
    ['part20261113-mainboard','part20261113-mainboard-20261116'],
    ['base-20261001-from-20261113b','base-20261001-from-20261116b'],
    ['mainboard-20261116','mainboard-20261116']
  ])assert.equal(datedProjectName(before,now),after);
});

test('processing date follows local midnight across month and year boundaries',()=>{
  const url=new URL('../../02-pcb-generator/assets/runtime/interactive/project-date.mjs',import.meta.url).href;
  const code=`import {localProjectDate,datedProjectName} from ${JSON.stringify(url)};
    console.log(JSON.stringify([
      localProjectDate(new Date('2026-11-15T16:01:00Z')),
      datedProjectName('board-20261231a',new Date('2026-12-31T16:01:00Z')),
      localProjectDate(new Date('2028-02-29T16:01:00Z'))]));`;
  const actual=JSON.parse(execFileSync(process.execPath,['--input-type=module','-e',code],{encoding:'utf8',env:{...process.env,TZ:'Asia/Shanghai'}}));
  assert.deepEqual(actual,['20261116','board-20270101a','20280301']);
});

test('invalid names and invalid dates cannot reach project copy naming',()=>{
  for(const name of ['','.','..','../board','board\\file','board:copy',null])assert.throws(()=>datedProjectName(name));
  assert.throws(()=>localProjectDate(new Date(NaN)));
  assert.throws(()=>localProjectDate('2026-11-16'));
});
