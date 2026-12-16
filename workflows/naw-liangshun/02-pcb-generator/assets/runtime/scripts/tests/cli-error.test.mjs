import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cli, withCliTransport } from '../../workflow/lib/lceda.mjs';

test('离线模式在启动子进程之前阻断EDA命令',async()=>{
  const previous=process.env.PCB_WORKFLOW_OFFLINE;process.env.PCB_WORKFLOW_OFFLINE='1';
  try{const r=await cli(['open'],{exe:'must-not-run-eda.exe'});assert.equal(r.error.code,'OFFLINE_MODE');assert.equal(r.durationMsReal,0);}
  finally{if(previous===undefined)delete process.env.PCB_WORKFLOW_OFFLINE;else process.env.PCB_WORKFLOW_OFFLINE=previous;}
});

test('非零退出的 CLI 仍保留 JSON 中的真实 API 错误', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lceda-json-error-'));
  const file = path.join(dir, 'fixture.mjs');
  fs.writeFileSync(file, 'process.stdout.write(JSON.stringify({ok:false,error:{code:"API_FAILED",message:"missing document"}}));process.exitCode=1;');
  try {
    const result = await cli([file], { exe: process.execPath });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'API_FAILED');
    assert.equal(result.error.message, 'missing document');
    assert.equal(result.error.name, 'Object');
  } finally { fs.unlinkSync(file); fs.rmdirSync(dir); }
});


test('常驻通道抛异常时不改用第二条命令路径，写调用保留对账标记', async () => {
  let calls = 0;
  const transport = { execute: async () => { calls++; throw Object.assign(Error('transport lost after dispatch'), { code: 'MCP_TRANSPORT_ERROR', needsReconcile: true }); } };
  const result = await withCliTransport(transport, () => cli(['invoke', '--session', 's'], { exe: process.execPath }));
  assert.equal(calls, 1);
  assert.equal(result.ok, false);
  assert.equal(result.transport, 'official-mcp');
  assert.equal(result.error.code, 'MCP_TRANSPORT_ERROR');
  assert.match(result.error.message, /after dispatch/);
  assert.equal(result.needsReconcile, true);
});

test('常驻通道返回非协议对象时失败关闭', async () => {
  const transport = { execute: async () => ({ value: { ok: true } }) };
  const result = await withCliTransport(transport, () => cli(['invoke', '--session', 's'], { exe: process.execPath }));
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'MCP_PROTOCOL_INVALID');
  assert.equal(result.needsReconcile, true);
});
