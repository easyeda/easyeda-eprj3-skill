/** A cold audit owns its session until close is confirmed, even on read failure. */
export function confirmedSessionClose(closed, sessionId) {
  return closed?.ok === true && closed.closed === true && closed.sessionId === sessionId
    && closed.raw?.status === 'closed' && closed.raw.sessionId === sessionId;
}

export async function completeColdAudit({ open, audit, close, hashFiles, previousSessionId, recoverOpenedSession }) {
  let opened, result, closed;
  try {
    opened = await open();
    if (!opened?.ok || !opened.sessionId) {
      result = { ok: false, code: 'SESSION_LOST', message: 'Cold-open failed', detail: opened };
    } else if (opened.reused || opened.sessionId === previousSessionId) {
      result = { ok: false, code: 'READBACK_MISMATCH', message: 'Cold audit requires a new session' };
    } else {
      result = await audit(opened);
    }
  } catch (error) {
    result = { ok: false, code: 'READBACK_MISMATCH', message: 'Cold audit failed: ' + String(error?.message || error) };
  } finally {
    // The opener can persist a session before its readiness probe throws.
    if (!opened?.sessionId && recoverOpenedSession) {
      try {
        const current = await recoverOpenedSession();
        if (current?.sessionId && current.sessionId !== previousSessionId && !current.closedAt) opened = current;
      } catch { /* No known owned session; the failed audit still cannot deliver. */ }
    }
    if (opened?.sessionId) {
      try { closed = await close(opened); }
      catch (error) { closed = { ok: false, message: String(error?.message || error) }; }
    }
  }
  if (!opened?.sessionId) return result;
  if (!confirmedSessionClose(closed, opened.sessionId)) {
    return { ok: false, code: 'RECOVERY_REQUIRED', message: 'Cold-audit session close was not confirmed; delivery hashes withheld',
      coldSessionClose: closed || null, auditFailure: result?.ok === false ? result : null };
  }
  if (result?.ok !== true) return { ...result, coldSessionClose: closed };
  try {
    const deliveryFiles = await hashFiles();
    if (!Array.isArray(deliveryFiles) || !deliveryFiles.length) throw Error('No delivery files were hashed');
    return { ...result, coldSessionClose: closed, deliveryFiles };
  } catch (error) {
    return { ok: false, code: 'READBACK_MISMATCH', message: 'Delivery hash failed: ' + String(error?.message || error), coldSessionClose: closed };
  }
}
