const A = __CLI__.args || {};
const out = {ok: false, finished: false, path: A.path, nonce: A.nonce, execution: A.execution};
const stable = value => JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v);
try {
  const file = await eda.sys_FileSystem.readFileFromFileSystem(A.path);
  if (!file || file.size > 16 * 1024 * 1024) throw Error('Dispatch argument file is unreadable or oversized');
  const text = await file.text(), args = JSON.parse(text);
  if (typeof nativeDispatchSha256 !== 'function')
    throw Error('Dispatch argument hash verification unavailable');
  const actualHash = nativeDispatchSha256(text);
  if (actualHash !== A.argsSha256) throw Error('Dispatch argument bytes differ');
  if (stable(args.execution) !== stable(A.execution) || args.pcbUuid !== A.pcbUuid) throw Error('Dispatch argument identity differs');
  const info = await eda.dmt_Project.getCurrentProjectInfo();
  if (info?.data?.length !== 1 || info.data[0].pcb?.uuid !== A.pcbUuid) throw Error('Dispatch project PCB differs');
  const source = await eda.sys_FileManager.getDocumentSource();
  if (typeof source !== 'string') throw Error('Dispatch PCB source is not loaded');
  const first = source.split(/\r?\n/).find(line => line.trim()), split = first?.indexOf('||') ?? -1;
  if (split < 0) throw Error('Dispatch PCB source header is absent');
  const header = JSON.parse(first.slice(0, split)), body = first.slice(split + 2).replace(/\|\s*$/, '');
  const doc = JSON.parse(body);
  if (header.type !== 'DOCHEAD' || doc.docType !== 'PCB' || doc.uuid !== A.pcbUuid) throw Error('Dispatch active document differs');
  const components = await eda.pcb_PrimitiveComponent.getAll();
  if (!Array.isArray(components) || !Number.isInteger(A.componentCount) || components.length !== A.componentCount)
    throw Error('Dispatch component inventory is not ready');
  const marker = {...A.execution, schema: 'pcb-native-dispatch-probe/v1', nonce: A.nonce};
  if (await eda.sys_FileSystem.saveFileToFileSystem(A.probePath,
    new Blob([JSON.stringify(marker)], {type: 'application/json'})) !== true) throw Error('Dispatch receipt destination is not writable');
  out.argsText = text;
  out.componentCount = components.length;
  out.ok = true;
} catch (error) {
  out.error = String(error.message || error);
} finally {
  out.finished = true;
}
return out;
