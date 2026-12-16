/**
 * 阶段 01 · Discover —— 环境与能力快照（已实现，2026-09-29 冒烟验证）
 * 职责：确认 CLI / 桥接 / 编辑器版本就绪，把"这台机器能干什么"落盘为 JSON。
 * 不需要工程会话（doctor 与 doc api 均为会话外命令）。
 */
import { doctor, docApi, cli } from '../lib/lceda.mjs';

export default {
  id: '01',
  name: 'discover',
  desc: '探测桥接与版本，抓取 API 能力清单',
  needsSession: false,

  async run(ctx) {
    // ① 桥接探测（run.mjs 已做过一次门禁，这里留完整记录进阶段产物）
    const doc = await doctor({ exe: ctx.exe, label: '01/doctor' });
    if (!doc.ok || !doc.value?.connected) {
      return { ok: false, error: 'bridge not connected', needsReconcile: false };
    }

    // ② 静态 API 能力清单（只取摘要，全量太大）
    const api = await docApi([], { exe: ctx.exe, label: '01/doc-api' });
    const typeCount = api.ok ? (api.value?.types?.length ?? 0) : 0;
    const callConventions = api.ok ? api.value?.callConventions : null;

    // ③ 编辑器内环境（如果已有会话，就顺便在渲染端读一次版本；没有会话则跳过）
    let renderEnv = null;
    if (ctx.sessionId) {
      const r = await cli(
        ['invoke', '--session', ctx.sessionId, '--ext-uuid', 'eda', '--code',
         'return { version: eda.sys_Environment.getEditorCurrentVersion(), isClient: eda.sys_Environment.isClient() }'],
        { exe: ctx.exe, label: '01/env' });
      if (r.ok) renderEnv = r.value;
    }

    const snapshot = {
      ok: true,
      bridge: doc.value,
      apiTypes: typeCount,
      callConventions,
      renderEnv,
      note: '阶段01为只读探测，不改任何工程数据',
    };
    ctx.log(`  桥接 endpoint=${doc.value.endpoint} · API 类型 ${typeCount} 个`);
    if (renderEnv) ctx.log(`  渲染端 version=${renderEnv.version} isClient=${renderEnv.isClient}`);
    return snapshot;
  },
};
