import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';
import {sessionFile,requireWriterSession} from '../../02-pcb-generator/assets/runtime/interactive/session.mjs';
import {ensureTaskDirs} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
test('board-unreadable live session is blocked until a forced fresh resume',async()=>{const id='test-session-board-unreadable-'+process.pid,d=ensureTaskDirs(id);try{fs.writeFileSync(sessionFile(id),JSON.stringify({sessionId:'active-session-12345678',projectPath:'x',closedAt:null,lastFailure:'SESSION_ALIVE_BOARD_UNREADABLE'}));const r=await requireWriterSession(id);assert.equal(r.code,'RECOVERY_REQUIRED');assert.match(r.message,/强制新建会话/);}finally{fs.rmSync(d.base,{recursive:true,force:true});}});
