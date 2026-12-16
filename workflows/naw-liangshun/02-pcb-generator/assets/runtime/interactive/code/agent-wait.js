/* agent-wait —— 轮询确认当前工程真的载入到可操作状态。
 *
 * 为什么需要：open 返回 sessionId 只表示会话建立，工程文档仍在异步加载。
 * 实测（本工作流多次）：刚 open 完立即 getCurrentProjectInfo() 拿不到 pcb.uuid，
 * 后续 observe/save 会以「工程未载入」失败——这类失败看起来像真错误，实际只是没等够。
 * 与其在每一步都写轮询，不如在 open 之后统一等一次。
 *
 * 输入 args：{ expectPcb: bool, timeoutMs: number }
 */
const __rawArgs = __CLI__.args || {};
let A = __rawArgs;
if (__rawArgs.__argsFile) {
  const __f = await eda.sys_FileSystem.readFileFromFileSystem(__rawArgs.__argsFile);
  if (!__f) throw new Error('参数文件读不到: ' + __rawArgs.__argsFile);
  A = JSON.parse(await __f.text());
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { ok: false, attempts: [] };
try {
  const budget = Math.min(Number(A.timeoutMs) || 120_000, 600_000);
  const deadline = Date.now() + budget;
  let info = null;
  let ready = false;
  let openedPcb = null;
  const probe = async fn => {
    let timer;
    try {return await Promise.race([Promise.resolve().then(fn), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('READINESS_PROBE_TIMEOUT')), Math.min(2000, Math.max(1, deadline - Date.now())));
    })]);} finally {if (timer) clearTimeout(timer);}
  };
  while (Date.now() < deadline) {
    const attempt = {at: out.attempts.length};
    out.attempts.push(attempt);
    try {
      info = await probe(() => eda.dmt_Project.getCurrentProjectInfo());
      const pcbUuid = info?.data?.[0]?.pcb?.uuid;
      attempt.project = info?.name ?? null;
      attempt.hasPcb = !!pcbUuid;
      if (A.expectPcb === false) {if (info?.uuid) {ready = true; break;}}
      else if (info?.uuid && pcbUuid) {
        if (openedPcb !== pcbUuid) {
          const tab = await probe(() => eda.dmt_EditorControl.openDocument(pcbUuid));
          if (!tab) throw Error('PCB_DOCUMENT_NOT_OPEN');
          openedPcb = pcbUuid;
        }
        const components = await probe(() => eda.pcb_PrimitiveComponent.getAll());
        if (!Array.isArray(components)) throw Error('PCB_COMPONENTS_NOT_READABLE');
        attempt.components = components.length;
        out.componentCount = components.length;
        ready = true;
        break;
      }
    } catch (e) {
      attempt.error = String(e.message || e);
    }
    await sleep(Math.min(1000, Math.max(0, deadline - Date.now())));
  }
  out.waitedMs = budget - Math.max(0, deadline - Date.now());
  out.project = info ? { uuid: info.uuid ?? null, name: info.name ?? null } : null;
  out.pcbUuid = info?.data?.[0]?.pcb?.uuid ?? null;
  out.readyProbeVersion = 2;
  out.ok = ready;
  if (!ready) out.error = '工程在 ' + Math.round(budget / 1000) + 's 内未进入可操作状态（缺少 PCB 文档或工程未载入）';
  return out;
} catch (e) {
  out.error = String(e.message || e);
  out.stack = String(e.stack || '').slice(0, 600);
  return out;
}
