/**
 * session.mjs —— 写会话持久化、单写者租约、超时对账
 *
 * 为什么需要单独一层：EDA 的写会话活在一个独立的 GUI 进程里，而每次 CLI 调用都是
 * 新的 Node 进程。所以 sessionId 必须落盘，否则第二步就找不到第一步打开的工程。
 *
 * 两条纪律（AGENTS.md 与设计文档 5.3）：
 *   1. CLI 超时 ≠ 操作被取消。超时后只做对账（session list + 实际对象），不许盲重发。
 *   2. 锁过期 ≠ 旧进程已停。回收前必须确认持有者进程已死，模型不得直接删锁文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { taskDirs, writeJson } from './task.mjs';
import { openSession, closeSession, sessionList, invokeFile, withCliTransport } from '../workflow/lib/lceda.mjs';

export const WAIT_CODE = path.join(import.meta.dirname, 'code', 'agent-wait.js');

/* ── 会话记录 ─────────────────────────────────────────────────── */

export function sessionFile(taskId) {
  return path.join(taskDirs(taskId).base, 'session.json');
}

export function readSession(taskId) {
  try {
    return JSON.parse(fs.readFileSync(sessionFile(taskId), 'utf8'));
  } catch {
    return null;
  }
}

export function writeSession(taskId, record) {
  return writeJson(sessionFile(taskId), { ...record, updatedAt: new Date().toISOString() });
}

/* ── 单写者租约 ───────────────────────────────────────────────── */

const DEFAULT_LEASE_MS = 40 * 60 * 1000;

/**
 * 取写租约。已有租约时的处理：
 *   - 租约未过期 → 拒绝（别的进程/会话正在写）
 *   - 租约过期但持有者进程仍存活 → 拒绝，并要求人工对账（不删锁）
 *   - 租约过期且持有者进程已死 → 报告可回收，但仍需调用方显式 takeover
 */
export function acquireLease(taskId, { takeover = false, leaseMs = DEFAULT_LEASE_MS } = {}) {
  const d = taskDirs(taskId);
  fs.mkdirSync(d.base, { recursive: true });
  const now = Date.now();
  const existing = readLease(taskId);
  if (existing) {
    const expiresAt = Number(existing.expiresAt) || 0;
    const alive = processAlive(existing.pid);
    if (alive && existing.pid !== process.pid && takeover) {
      return { ok: false, reason: 'LEASE_OWNER_ALIVE', holder: existing,
        message: '原持有者仍存活，显式 takeover 也不能抢占写租约' };
    }
    if (now < expiresAt && !takeover) {
      return {
        ok: false,
        reason: 'LEASE_HELD',
        holder: existing,
        message: '任务已有写租约，持有者 pid=' + existing.pid + '，到期 ' + new Date(expiresAt).toISOString(),
      };
    }
    if (now >= expiresAt && alive && !takeover) {
      return {
        ok: false,
        reason: 'LEASE_STALE_BUT_OWNER_ALIVE',
        holder: existing,
        message: '租约已过期但持有者进程 ' + existing.pid + ' 仍存活；不会自动删锁，请确认后再 takeover',
      };
    }
    /* 过期且已死（或显式 takeover）：保留旧记录到审计字段，不静默丢弃 */
  }
  const record = {
    pid: process.pid,
    sessionId: existing?.sessionId || readSession(taskId)?.sessionId || null,
    acquiredAt: new Date(now).toISOString(),
    expiresAt: now + leaseMs,
    previous: existing || null,
    takeover: takeover === true,
  };
  let reclaim;
  try {
    if (existing) {
      reclaim = fs.openSync(d.lockFile + '.reclaim', 'wx');
      const current = readLease(taskId);
      if (JSON.stringify(current) !== JSON.stringify(existing)) throw new Error('租约已变化');
      fs.unlinkSync(d.lockFile);
    }
    fs.writeFileSync(d.lockFile, JSON.stringify(record, null, 2), { flag: 'wx' });
  } catch (e) {
    return { ok: false, reason: 'LEASE_HELD', holder: readLease(taskId), message: '原子获取写租约失败: ' + e.message };
  } finally {
    if (reclaim !== undefined) { fs.closeSync(reclaim); fs.unlinkSync(d.lockFile + '.reclaim'); }
  }
  return { ok: true, lease: record };
}

export function readLease(taskId) {
  try {
    return JSON.parse(fs.readFileSync(taskDirs(taskId).lockFile, 'utf8'));
  } catch {
    return null;
  }
}

export function releaseLease(taskId) {
  const f = taskDirs(taskId).lockFile;
  if (!fs.existsSync(f)) return { ok: true, released: false };
  const cur = readLease(taskId);
  if (cur && cur.pid !== process.pid) {
    return { ok: false, released: false, message: '锁由 pid=' + cur.pid + ' 持有，本进程不释放他人的租约' };
  }
  fs.rmSync(f, { force: true });
  return { ok: true, released: true };
}

/** Serialize all native mutations, including save/close/resume. Nested calls share this process lease. */
export async function withWriterLease(taskId, fn, { takeover = false } = {}) {
  const existing = readLease(taskId);
  if (existing?.pid === process.pid) return fn();
  const acquired = acquireLease(taskId, { takeover });
  if (!acquired.ok) return { ok: false, code: 'RECOVERY_REQUIRED', message: acquired.message, lease: acquired };
  try { return await fn(); } finally { releaseLease(taskId); }
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    /* EPERM = 进程存在但无权限发信号，同样算存活 */
    return e && e.code === 'EPERM';
  }
}

/* ── 会话生命周期 ─────────────────────────────────────────────── */

/**
 * 打开（或复用）任务绑定的写会话。projectPath 是新副本的 .eprj3 绝对路径
 * expectPcb: prepare 阶段 PCB 可能尚未创建，此时只要求工程本身载入。
 */
export function writerHeadless(previous,requested){
  if(requested!==undefined&&typeof requested!=='boolean')throw Error('headless必须为布尔值');
  return requested??previous?.headless??true;
}
export function writerNeedsReadyCheck(previous,expectPcb){return !previous?.readyAt||previous.lastFailure==='PROJECT_NOT_READY'
  ||expectPcb&&(previous.readyExpectPcb===false||previous.readyProbeVersion!==2);}
export async function openWriterSession(taskId, projectPath, { headless, timeout = 90_000, expectPcb = true } = {}) {
  const prev = readSession(taskId);
  headless=writerHeadless(prev,headless);
  /* 关键：会话被 close 过就绝不复用。session list 仍会列出已关闭的会话，
     只看「它在列表里」会把死会话当活的——冷开必然失败。
     这条判断是 finalize 能做到真正「关闭后重开」的前提。 */
  if (prev?.sessionId && prev.projectPath === projectPath && !prev.closedAt) {
    const alive = await sessionAlive(prev.sessionId);
    if (alive.ok) {
      // A prior board-read failure means the renderer is alive but unusable;
      // close it and force a fresh renderer instead of repeating the null read.
      if (prev.lastFailure !== 'SESSION_ALIVE_BOARD_UNREADABLE') {
        if(writerNeedsReadyCheck(prev,expectPcb)){
          const ready=await waitForProjectReady(prev.sessionId,{timeoutMs:120_000,expectPcb});
          if(!ready.ok){writeSession(taskId,{...prev,lastFailure:'PROJECT_NOT_READY',lastFailureAt:new Date().toISOString(),wait:ready});
            return {ok:false,reason:'PROJECT_NOT_READY',sessionId:prev.sessionId,reused:true,message:ready.error||'工程仍未就绪',wait:ready};}
          writeSession(taskId,{...prev,lastFailure:null,readyAt:new Date().toISOString(),readyExpectPcb:expectPcb,readyWaitedMs:ready.waitedMs,readyProbeVersion:ready.readyProbeVersion});
        }
        return { ok: true, sessionId: prev.sessionId, reused: true };
      }
      prev.lastFailure = 'SESSION_ALIVE_BOARD_UNREADABLE';
      await closeSession(prev.sessionId).catch(() => {});
    }
    /* 记录失效原因，不静默重建：调用方要知道会话曾经断过 */
    writeSession(taskId, { ...prev, lastFailure: alive.reason, lastFailureAt: new Date().toISOString() });
  }
  const sessionId = await openSession(projectPath, { headless, timeout });
  if (!sessionId) return { ok: false, reason: 'OPEN_FAILED', message: '打开工程失败，未取得 sessionId' };
  const record = {
    sessionId,
    projectPath,
    headless,
    openedAt: new Date().toISOString(),
    pid: process.pid,
    /* 显式清掉上一次的关闭标记，避免复用过期的 closed 状态 */
    closedAt: null,
    closedOk: null,
    reopenedFrom: prev?.sessionId && prev.sessionId !== sessionId ? prev.sessionId : undefined,
  };
  writeSession(taskId, record);
  /* sessionId ≠ 工程已加载：这里必须真的等到工程可操作，
     否则紧接着的 observe/save 会以「工程未载入」失败，而那种失败看起来像真错误。 */
  const ready = await waitForProjectReady(sessionId, { timeoutMs: 120_000, expectPcb });
  if (!ready.ok) {
    writeSession(taskId, { ...record, lastFailure: 'PROJECT_NOT_READY', lastFailureAt: new Date().toISOString(), wait: ready });
    return { ok: false, reason: 'PROJECT_NOT_READY', sessionId, message: ready.error || '工程未能载入到可操作状态', wait: ready };
  }
  writeSession(taskId, { ...record, readyAt: new Date().toISOString(), readyExpectPcb:expectPcb, readyWaitedMs: ready.waitedMs, readyProbeVersion:ready.readyProbeVersion });
  return { ok: true, sessionId, reused: false, waitedMs: ready.waitedMs };
}

/** 在会话内轮询，直到工程进入可操作状态（有 PCB 文档） */
export async function waitForProjectReady(sessionId, { timeoutMs = 120_000, expectPcb = true, invoke = invokeFile } = {}) {
  // Native acceptance reproduced a fresh renderer timing out through the warm
  // MCP path while the ordinary official CLI became ready in ~6.6s. Use that
  // CLI for this lifecycle barrier; the surrounding command retains its warm
  // transport afterwards. Never retry a geometry write through another path.
  const r = await withCliTransport(null,()=>invoke(sessionId, WAIT_CODE, {
    args: { expectPcb, timeoutMs }, timeoutMs: timeoutMs + 30_000, label: 'interactive/wait-ready',
  }));
  const v = r.value || {};
  if (!r.ok) return { ok: false, error: JSON.stringify(r.error || {}), attempts: [] };
  const ready=v.ok===true&&(!expectPcb||v.readyProbeVersion===2&&Number.isInteger(v.componentCount)&&v.componentCount>=0
    &&typeof v.pcbUuid==='string'&&v.pcbUuid.length>0);
  return { ok: ready, waitedMs: v.waitedMs ?? null, attempts: v.attempts || [], error: v.error || (ready?null:'PCB object readiness was not proven'), pcbUuid: v.pcbUuid || null,
    componentCount:v.componentCount,readyProbeVersion:v.readyProbeVersion };
}

/** 用 session list 对账：会话是否还在 EDA 侧且未被标记关闭 */
export async function sessionAlive(sessionId) {
  if (!sessionId) return { ok: false, reason: 'NO_SESSION_ID' };
  const r = await sessionList({ timeout: 30_000 });
  if (!r.ok) return { ok: false, reason: 'SESSION_LIST_FAILED', error: r.error };
  const raw = JSON.stringify(r.value ?? r);
  const entries = extractSessions(r.value);
  if (!entries.length) {
    /* 列表解析不出条目时，只能报告「无法确认」，不能当成已关闭 */
    return { ok: false, reason: 'UNPARSEABLE_SESSION_LIST', raw: raw.slice(0, 800) };
  }
  const mine = entries.find((e) => e.id === sessionId);
  if (!mine) return { ok: false, reason: 'NOT_LISTED', sessions: entries.map((e) => e.id) };
  const s = String(mine.state || mine.status || mine.meta || '').toLowerCase();
  if (/clos|destroy|dead|exit|stop/.test(s)) {
    return { ok: false, reason: 'CLOSED_FLAG', state: s, sessions: entries.map((e) => e.id) };
  }
  return { ok: true, reason: 'ALIVE', state: s || null, sessions: entries.map((e) => e.id) };
}

/**
 * 从 session list 的返回里抽取 {id, state}。
 * 返回结构在不同版本间有差异（数组 / {sessions:[]} / 嵌套对象），
 * 所以同时收集 id 与它最近的「状态类」字段，交给上面判定。
 */
function extractSessions(value) {
  const out = [];
  const seen = new Set();
  const walk = (v, ctx) => {
    if (!v) return;
    if (Array.isArray(v)) { v.forEach((x) => walk(x, ctx)); return; }
    if (typeof v !== 'object') return;
    const id = v.sessionId || v.session_id || v.id || (typeof v.session === 'string' ? v.session : null);
    if (typeof id === 'string' && /^[A-Za-z0-9_-]{8,}$/.test(id)) {
      const state = v.state || v.status || v.sessionState || v.meta || null;
      if (!seen.has(id)) {
        seen.add(id);
        out.push({ id, state: state == null ? null : String(state) });
      }
    }
    for (const [k, val] of Object.entries(v)) {
      if (typeof val === 'object') walk(val, k);
    }
  };
  walk(value, null);
  return out;
}

/** 关闭写会话（close 会落盘：之后不要再读工程文件做几何判断） */
export async function closeWriterSession(taskId, { destroy = true, timeout = 120_000 } = {}) {
  const rec = readSession(taskId);
  if (!rec?.sessionId) return { ok: true, closed: false, reason: 'NO_SESSION' };
  const r = await closeSession(rec.sessionId, { destroy, timeout });
  const result = { ok: r.ok === true, closed: r.ok === true, sessionId: rec.sessionId, raw: r.value ?? r.error };
  if (r.ok) {
    writeSession(taskId, { ...rec, closedAt: new Date().toISOString(), closedOk: true });
  } else {
    writeSession(taskId, { ...rec, lastFailure: 'CLOSE_FAILED', lastFailureAt: new Date().toISOString(), raw: result.raw });
  }
  return result;
}

/** 取可用的写会话；会话已被关闭时明确报 SESSION_LOST，而不是让调用方拿到一个死 id */
export async function requireWriterSession(taskId) {
  const rec = readSession(taskId);
  if (!rec?.sessionId) {
    return { ok: false, code: 'SESSION_LOST', message: '任务没有写会话；先 prepare 或 reconcile' };
  }
  if (rec.closedAt) {
    return {
      ok: false, code: 'SESSION_LOST',
      message: '任务绑定的写会话已于 ' + rec.closedAt + ' 关闭；先 resume 重开',
      closedAt: rec.closedAt, projectPath: rec.projectPath,
    };
  }
  if(rec.lastFailure==='PROJECT_NOT_READY')return {ok:false,code:'RECOVERY_REQUIRED',message:'会话存在但工程就绪验证失败；先 resume 重新验证，不能直接派发读取或修改',sessionId:rec.sessionId};
  if(rec.lastFailure==='SESSION_ALIVE_BOARD_UNREADABLE')return {ok:false,code:'RECOVERY_REQUIRED',message:'会话存活但板读取失败；先 resume 强制新建会话，不能直接派发读取或修改',sessionId:rec.sessionId};
  return { ok: true, sessionId: rec.sessionId, record: rec };
}

/* ── 对账 ─────────────────────────────────────────────────────── */

/**
 * 对账：在「结果未知」时确定 未执行/已执行/部分执行/未知。
 * 只读操作，不做任何修改。返回给模型的是可解释的事实，不是一个布尔值。
 */
export async function reconcile(taskId, observeFn) {
  const rec = readSession(taskId);
  const lease = readLease(taskId);
  const out = {
    at: new Date().toISOString(),
    session: rec ? { sessionId: rec.sessionId, projectPath: rec.projectPath, closedAt: rec.closedAt || null } : null,
    lease: lease ? { pid: lease.pid, expiresAt: lease.expiresAt, ownerAlive: processAlive(lease.pid) } : null,
  };
  if (rec?.sessionId) {
    const alive = await sessionAlive(rec.sessionId);
    out.session.alive = alive.ok;
    out.session.reason = alive.reason;
    if (alive.sessions) out.session.listed = alive.sessions;
  }
  if (typeof observeFn === 'function' && out.session?.alive) {
    try {
      out.board = await observeFn();
      out.boardReadable = true;
    } catch (e) {
      out.boardReadable = false;
      out.boardError = String(e.message || e);
    }
  }
  out.verdict = out.session?.alive
    ? (out.boardReadable ? 'SESSION_ALIVE_BOARD_READABLE' : 'SESSION_ALIVE_BOARD_UNREADABLE')
    : 'SESSION_LOST_OR_CLOSED';
  return out;
}

export { processAlive, DEFAULT_LEASE_MS };




