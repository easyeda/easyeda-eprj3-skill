import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

/* 2026-11-02 实测：cmdApprove 的 --carry-layout 分支使用了未从 loadTask 解构的 constraints，
   真实调用才报 "constraints is not defined"。这里静态核对每个 cmd 入口：用到 loadTask 的
   返回字段就必须在本函数内声明，不能依赖运行到该分支才暴露。 */
const src=fs.readFileSync('pcb-agent.mjs','utf8');
const starts=[...src.matchAll(/^(?:async\s+)?function\s+(cmd\w+)\s*\(/gm)];
const NAMES=['constraints','paths','taskFile','dirs'];
test('adopted reconcile dispatch selects pending operations rather than historical prepares',()=>{
 const body=src.slice(src.indexOf('async function cmdReconcile'),src.indexOf('async function cmdResume'));
 assert.ok(body.includes("unresolvedWrites(readOperations(task.taskId)).some(r=>r.action==='adopted-net-replacement')"));
 assert.ok(!body.includes("readOperations(task.taskId).some(r=>r.kind==='prepare'"));
});

test('pcb-agent 入口函数使用的 loadTask 字段都在函数内声明',()=>{
  assert.ok(starts.length>10);
  const missing=[];
  for(const [i,m] of starts.entries()){
    const end=i+1<starts.length?starts[i+1].index:src.length,body=src.slice(m.index,end);
    for(const n of NAMES){
      const used=new RegExp('(?<![.\\w])'+n+'(?![\\w])(?!\\s*:)').test(body.replace(/'[^'\n]*'/g,"''"));
      const declared=new RegExp('(?:const|let)\\s*\\{[^}]*\\b'+n+'\\b[^}]*\\}\\s*=|(?:const|let)\\s+'+n+'\\b|function\\s+\\w+\\s*\\([^)]*\\b'+n+'\\b').test(body);
      if(used&&!declared)missing.push(m[1]+':'+n);
    }
  }
  assert.deepEqual(missing,[]);
});
