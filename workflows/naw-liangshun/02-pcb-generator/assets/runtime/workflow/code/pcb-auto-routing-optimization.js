/*
 * 嘉立创 EDA 专业版原生自动布线优化桥接（受控入口）。
 *
 * 由 02-pcb-generator/scripts/auto-routing-optimization.mjs 通过 invokeFileArgs 调用。
 * 只调用公开 pcb_Document API；不实现或复制嘉立创内部布线算法。
 *
 * args 文件:
 * {
 *   schema: "lceda-auto-routing-optimization-request/v1",
 *   pcbUuid: string,
 *   props: IPCB_AutoRoutingProps,
 *   job: { pollIntervalMs, timeoutMs, cancelOnTimeout }
 * }
 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const out = {
  ok: false,
  attempted: false,
  mode: 'job',
  notRun: ['NATIVE_DRC', 'CONNECTIVITY', 'COLD_READBACK', 'MANUFACTURING'],
};

function summarizeSnapshot(snapshot) {
  const result = snapshot?.result;
  return {
    logCount: Array.isArray(snapshot?.logs) ? snapshot.logs.length : 0,
    logs: Array.isArray(snapshot?.logs) ? snapshot.logs.slice(-50) : [],
    progress: snapshot?.progress ?? null,
    result: result
      ? {
          finish: result.finish ?? null,
          iterationId: result.iterationId ?? null,
          progress: result.progress ?? null,
          routabitity: result.routabitity ?? null,
          stage: result.stage ?? null,
          time: result.time ?? null,
          traceCount: Array.isArray(result.traces) ? result.traces.length : 0,
          viaCount: Array.isArray(result.vias) ? result.vias.length : 0,
        }
      : null,
  };
}

try {
  const raw = __CLI__.args || {};
  let A = raw;
  if (raw.__argsFile) {
    const file = await eda.sys_FileSystem.readFileFromFileSystem(raw.__argsFile);
    if (!file) throw Object.assign(new Error('参数文件读不到: ' + raw.__argsFile), { code: 'ARGS_FILE_NOT_FOUND' });
    A = JSON.parse(await file.text());
  }

  const props = A?.props;
  if (A?.schema !== 'lceda-auto-routing-optimization-request/v1' || !A.pcbUuid || !props
    || props.existingPrimitiveMode !== 'keep' || ![0, 1].includes(props.optimization) || props.cornerStyle !== 0
    || props.engineConfig !== undefined || props.ignoreNets !== undefined || !Array.isArray(props.RoutingNets)
    || props.RoutingNets.length < 1 || props.RoutingNets.length > 8 || !Array.isArray(props.layers) || !props.layers.length
    || A.job?.cancelOnTimeout !== true || !Number.isFinite(A.deadline))
    throw Object.assign(new Error('Trial scope or binding is missing'), { code: 'INVALID_PARAM' });

  if (typeof eda.pcb_Document?.startAutoRouting !== 'function') {
    throw Object.assign(
      new Error('当前 EDA 不支持 pcb_Document.startAutoRouting；需要 v4.1.79+'),
      { code: 'API_UNAVAILABLE' },
    );
  }

  const project = await eda.dmt_Project.getCurrentProjectInfo();
  const boards = Array.isArray(project?.data) ? project.data.filter(item => item?.pcb?.uuid) : [];
  if (boards.length !== 1 || boards[0].pcb.uuid !== A.pcbUuid)
    throw Object.assign(new Error('Bound trial PCB is not uniquely loaded'), { code: 'PCB_NOT_FOUND' });
  const tab = await eda.dmt_EditorControl.openDocument(A.pcbUuid);
  if (!tab || await eda.dmt_EditorControl.activateDocument(tab) !== true)
    throw Object.assign(new Error('Bound PCB activation failed'), { code: 'DOCUMENT_NOT_ACTIVE' });
  const assertActive = async () => {
    const doc = await eda.dmt_SelectControl.getCurrentDocumentInfo();
    if (doc?.uuid !== A.pcbUuid || doc.tabId !== tab || doc.documentType !== 3
      || (doc.parentProjectUuid && doc.parentProjectUuid !== project.uuid))
      throw Object.assign(new Error('Active PCB identity differs from trial target'), { code: 'DOCUMENT_NOT_ACTIVE' });
  };
  await assertActive();
  const layers = await eda.pcb_Layer.getAllLayers();
  if (!Array.isArray(layers) || props.layers.some(id => !layers.some(l => l.id === id && l.type === 'SIGNAL' && [1, 2].includes(l.layerStatus) && l.locked === false)))
    throw Object.assign(new Error('Requested layer is disabled, locked or not a signal layer'), { code: 'TRIAL_LAYER_UNAVAILABLE' });
  const nets = await eda.pcb_Net.getAllNetsName();
  if (!Array.isArray(nets) || props.RoutingNets.some(net => !nets.includes(net)))
    throw Object.assign(new Error('Requested net is missing from the active PCB'), { code: 'TRIAL_NETWORK_UNBOUND' });
  const rawPairs = await eda.pcb_Drc.getAllDifferentialPairs();
  const pairs = Array.isArray(rawPairs) ? rawPairs : rawPairs && typeof rawPairs === 'object' ? Object.values(rawPairs) : null;
  if (!pairs || pairs.some(pair => typeof pair?.positiveNet !== 'string' || typeof pair?.negativeNet !== 'string'
    || props.RoutingNets.includes(pair.positiveNet) || props.RoutingNets.includes(pair.negativeNet)))
    throw Object.assign(new Error('Cannot exclude all active native differential pairs'), { code: 'TRIAL_NETWORK_UNSUPPORTED' });
  out.project = {
    friendlyName: project.friendlyName ?? null,
    projectUuid: project.uuid ?? null,
    pcbUuid: A.pcbUuid,
  };
  out.props = A.props;

  const jobOptions = A.job && typeof A.job === 'object' ? A.job : {};
  const pollIntervalMs = Number.isFinite(jobOptions.pollIntervalMs)
    ? Math.max(250, Math.floor(jobOptions.pollIntervalMs))
    : 1000;
  const timeoutMs = Number.isFinite(jobOptions.timeoutMs)
    ? Math.max(60_000, Math.min(1_650_000, Math.floor(jobOptions.timeoutMs)))
    : 900_000;
  await assertActive();
  if (Date.now() + timeoutMs >= A.deadline)
    throw Object.assign(new Error('Routing budget expired before native start'), { code: 'BUDGET_EXHAUSTED' });
  out.attempted = true;
  const handle = await eda.pcb_Document.startAutoRouting(A.props);
  out.jobId = handle?.jobId ?? null;
  if (!out.jobId) throw Object.assign(new Error('startAutoRouting 未返回 jobId'), { code: 'JOB_HANDLE_INVALID' });

  const startedAt = Date.now();
  let status = null;
  let snapshot = { logs: [], progress: null, result: null };

  while (true) {
    status = await eda.pcb_Document.getAutoJobStatus(out.jobId);
    if (!status || status.jobId !== out.jobId || !['queued', 'running', 'completed', 'failed', 'canceled'].includes(status.state)) {
      throw Object.assign(new Error('作业不存在或页面刷新后旧 jobId 已失效'), { code: 'JOB_NOT_FOUND' });
    }
    snapshot = await eda.pcb_Document.getAutoJobLog(out.jobId);
    out.finalStatus = status;
    out.snapshot = summarizeSnapshot(snapshot);

    if (status.state === 'completed') break;
    if (status.state === 'failed') {
      out.errorCode = status.error?.code || 'JOB_FAILED';
      out.error = status.error?.message || '自动布线作业失败';
      out.partial = status.partial ?? null;
      return out;
    }
    if (status.state === 'canceled') {
      out.errorCode = 'JOB_CANCELED';
      out.error = '自动布线作业已取消';
      out.partial = status.partial ?? null;
      return out;
    }
    if (Date.now() - startedAt >= timeoutMs || Date.now() >= A.deadline) {
      out.errorCode = 'JOB_TIMEOUT';
      out.error = '等待自动布线作业超过 ' + timeoutMs + 'ms';
      out.partial = status.partial ?? null;
      out.cancelRequested = await eda.pcb_Document.cancelAutoJob(out.jobId);
      const cancelDeadline = Date.now() + 15_000;
      while (Date.now() < cancelDeadline) {
        const terminal = await eda.pcb_Document.getAutoJobStatus(out.jobId);
        if (!terminal || terminal.jobId !== out.jobId) break;
        out.finalStatus = terminal;
        out.partial = terminal.partial ?? null;
        if (['completed', 'failed', 'canceled'].includes(terminal.state)) break;
        await sleep(1000);
      }
      return out;
    }
    await sleep(pollIntervalMs);
  }

  out.finalStatus = status;
  out.snapshot = summarizeSnapshot(snapshot);
  if (Date.now() >= A.deadline) throw Object.assign(new Error('Job ended outside the approved budget'), { code: 'BUDGET_EXHAUSTED' });
  await assertActive();
  out.saveApiResult = (await eda.pcb_Document.save()) === true;
  out.ok = out.saveApiResult;
  if (!out.ok) {
    out.errorCode = 'SAVE_FAILED';
    out.error = '自动布线作业完成，但 pcb_Document.save() 未返回 true';
  }
  out.wallMs = Date.now() - startedAt;
  return out;
} catch (error) {
  out.errorCode = error?.code || 'AUTO_ROUTING_API_ERROR';
  out.error = String(error?.message || error);
  out.stack = String(error?.stack || '').slice(0, 2000);
  return out;
}
