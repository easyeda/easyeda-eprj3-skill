/* Retired unsafe editor-side cleanup. Host planning must precede any replacement. */
return { ok: false, mutated: false, error: '此入口已停用：使用 pcb-safe-cleanup.mjs 和完整布线验收规划，再通过 pcb-replace-lines.js 写入并读回；禁止按近似焊盘包围盒直接删线。' };
