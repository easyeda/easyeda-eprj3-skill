/* One guarded physical-thickness source update. Never edits .epcb2 on disk.
 * The caller still owns whole-board primitive readback, closure and cold-open.
 */
let A = __CLI__.args || {};
const out = { ok: false, writeDispatched: false, saved: false, sourceVerified: false, stackupVerified: false };
let receiptAllowed = false;
const assert = (condition, message) => { if (!condition) throw Error(message); };
const stable = value => JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
const equal = (a,b) => stable(a) === stable(b);
const roundedSource = value => Math.round(value*1000)/1000;
const textPaths = text => {
  if(typeof text!=='string') return [];
  const quoted=[...text.matchAll(/(['"])(.*?)\1/g)].map(match=>match[2]).filter(item=>/[\\/]/.test(item));
  const unquotedText=text.replace(/(['"])(.*?)\1/g,' ');
  const unquoted=[...unquotedText.matchAll(/(?:[A-Za-z]:[\\/]|\/)[^\s'"`,;)}\]]+/g)].map(match=>match[0]);
  return [...quoted,...unquoted];
};
const containsExactPath = (text,filePath) => {
  const index=text.indexOf(filePath);
  if(index<0) return false;
  const pathChar=char=>!!char&&/[A-Za-z0-9_.\\/:-]/.test(char);
  return !pathChar(text[index-1])&&!pathChar(text[index+filePath.length]);
};
const missingFileEvidence = (value,filePath) => {
  if(!value||typeof value!=='object'||value.code!==-4058) return false;
  const messages=[value.name,value.message,value.error].filter(item=>typeof item==='string');
  const explicitPaths=[value.path,value.filePath].filter(item=>typeof item==='string');
  const pathEvidence=[...explicitPaths,...messages.flatMap(textPaths)];
  return pathEvidence.length>0&&pathEvidence.every(item=>item===filePath)&&messages.some(item=>item.includes('ENOENT'));
};
const missingFileSentinel = (value,filePath) => value?.success===false&&missingFileEvidence(value,filePath);
const missingFileTextSentinel = (text,filePath) => {
  if(typeof text!=='string') return false;
  try {
    const value=JSON.parse(text), message=value?.message;
    return missingFileSentinel(value,filePath)&&typeof message==='string'
      &&message.includes('ENOENT')&&containsExactPath(message,filePath);
  }
  catch { return false; }
};
const parse = source => {
  assert(typeof source === 'string' && source.length, 'Source is unavailable');
  const lines = source.match(/[^\n]*\n|[^\n]+$/g) || [], records = [], indexed = new Map();
  const lastRecordLine = lines.reduce((last, raw, index) => raw.replace(/\r?\n$/, '').trim() ? index : last, -1);
  for (const [lineIndex,raw] of lines.entries()) {
    const line=raw.replace(/\r?\n$/,'');
    if (!line.trim()) continue;
    const at = line.indexOf('||');
    const terminated = line.endsWith('|');
    assert(at > 0 && (terminated || lineIndex === lastRecordLine), 'Malformed source record');
    const head = JSON.parse(line.slice(0,at)), bodyText = line.slice(at+2,terminated ? -1 : undefined);
    assert(bodyText.trim(), 'Source tombstone requires reconciliation');
    const body = JSON.parse(bodyText), key = head.type === 'DOCHEAD' ? 'DOCHEAD' : head.type+':'+JSON.stringify(head.id);
    assert(body && typeof body === 'object' && !Array.isArray(body) && head.type
      && (head.type === 'DOCHEAD' || head.id !== undefined) && !indexed.has(key), 'Ambiguous source record');
    const record = {head,body,key,lineIndex,terminated,prefix:line.slice(0,at+2),newline:raw.endsWith('\r\n')?'\r\n':raw.endsWith('\n')?'\n':''}; records.push(record); indexed.set(key,record);
  }
  const header = indexed.get('DOCHEAD');
  assert(header?.body.docType === 'PCB' && header.body.uuid === A.pcbUuid, 'Wrong PCB source identity');
  return {records,indexed,header,lines};
};
const physicalRecords = parsed => {
  const ids=new Set();
  return parsed.records.filter(record => record.head.type === 'LAYER_PHYS').map(record => {
  const id = JSON.parse(record.head.id);
  assert(Array.isArray(id) && id.length === 2 && id[0] === 'LAYER_PHYS' && Number.isInteger(id[1])&&!ids.has(id[1]), 'Invalid or duplicate physical layer identity');
  ids.add(id[1]);
  const definition = parsed.indexed.get('LAYER:'+JSON.stringify(JSON.stringify(['LAYER',id[1]])));
  assert(definition?.body.layerId === id[1], 'Physical layer definition is missing');
  return {...record,layerId:id[1],definition:definition.body};
  });
};
const validateNative = (parsed,native) => {
  const physical = physicalRecords(parsed);
  assert(native?.unit === 'mil' && Array.isArray(native.layers) && native.layers.length === physical.length, 'Invalid native stackup scope or unit');
  const ids = new Set();
  for (const layer of native.layers) {
    assert(Number.isInteger(layer.layerId) && !ids.has(layer.layerId) && Number.isFinite(layer.thickness) && layer.thickness >= 0
      && ['copper','dielectric','other'].includes(layer.kind), 'Invalid native physical layer');
    if (layer.kind !== 'other') assert(layer.thickness > 0, 'Copper or dielectric thickness is not positive');
    ids.add(layer.layerId);
  }
  assert(native.layers.filter(layer=>layer.kind==='copper').length === A.expected.copperLayers, 'Copper layer count changed');
  assert(Math.abs(native.layers.reduce((sum,layer)=>sum+layer.thickness,0)-native.totalThickness) <= 1e-7, 'Native total is inconsistent');
  for (const record of physical) {
    const actual = native.layers.find(layer=>layer.layerId===record.layerId);
    assert(actual && actual.layerType===record.definition.layerType && actual.layerName===record.definition.layerName
      && Math.abs(roundedSource(actual.thickness)-record.body.thickness)<=1e-9, 'Native/source physical layer mismatch');
    for (const key of ['material','permittivity','lossTangent','isKeepIsland','zIndex']) assert(equal(actual[key],record.body[key]), 'Native/source physical metadata mismatch');
  }
};
const checkSourceDelta = (before,after,allowSerialization) => {
  assert(before.indexed.size===after.indexed.size, 'Source record set changed');
  for (const old of before.records) {
    const actual=after.indexed.get(old.key);
    assert(actual,'Protected source record disappeared');
    if(old.head.type==='DOCHEAD'){
      const omit=body=>Object.fromEntries(Object.entries(body).filter(([key])=>!['client','version','updateTime','user'].includes(key)));
      assert(equal(omit(old.body),omit(actual.body)),'Document metadata changed'); continue;
    }
    const change=old.head.type==='LAYER_PHYS'?A.changes.find(item=>item.recordId===old.head.id):null;
    if(change){
      assert(old.body.thickness===change.beforeMil,'Physical before thickness is stale');
      assert(equal({...actual.body,thickness:old.body.thickness},old.body),'Non-thickness physical fields changed');
      assert(allowSerialization?Math.abs(actual.body.thickness-change.afterMil)<=.000500001:actual.body.thickness===change.afterMil,'Target physical thickness differs');
    }else assert(equal(old.body,actual.body),'Protected source record changed: '+old.key);
  }
};
const checkCurrentSource = (planned,current) => {
  assert(planned.lines.length===current.lines.length&&planned.records.length===current.records.length,'Source layout changed after planning');
  const runtimeKeys=['client','version','updateTime','user'];
  const oldByLine=new Map(planned.records.map(record=>[record.lineIndex,record]));
  const actualByLine=new Map(current.records.map(record=>[record.lineIndex,record]));
  for(let i=0;i<planned.lines.length;i++){
    const old=oldByLine.get(i),actual=actualByLine.get(i);
    if(!old){assert(planned.lines[i]===current.lines[i],'Source changed after planning');continue;}
    assert(actual&&old.key===actual.key&&equal(old.head,actual.head)&&old.terminated===actual.terminated&&old.newline===actual.newline,
      'Source record identity changed after planning');
    if(old.head.type==='DOCHEAD'){
      assert(old.prefix===actual.prefix,'Document source header changed');
      const oldKeys=Object.keys(old.body).sort(),actualKeys=Object.keys(actual.body).sort();
      assert(equal(oldKeys,actualKeys),'Document metadata fields changed');
      const omit=body=>Object.fromEntries(Object.entries(body).filter(([key])=>!runtimeKeys.includes(key)));
      assert(equal(omit(old.body),omit(actual.body)),'Document metadata changed');
    }else assert(planned.lines[i]===current.lines[i],'Source changed after planning: '+old.key);
  }
};
try {
  if (A.__argsFile) {
    const file=await eda.sys_FileSystem.readFileFromFileSystem(A.__argsFile);
    assert(file,'Stackup args file unreadable'); A=JSON.parse(await file.text());
  }
  for(const key of ['taskId','operationId','dispatchId','requestHash','finishedPath']) assert(typeof A.execution?.[key]==='string'&&A.execution[key], 'Missing execution identity: '+key);
  assert(/^(?:[A-Za-z]:[\\/]|\/)/.test(A.execution.finishedPath),'Completion path must be absolute');
  let previous;
  try { previous=await eda.sys_FileSystem.readFileFromFileSystem(A.execution.finishedPath); }
  catch(error) {
    assert(missingFileEvidence(error,A.execution.finishedPath),'Completion receipt lookup failed; reconcile required');
  }
  if(previous!==null&&previous!==undefined) {
    let missing=missingFileSentinel(previous,A.execution.finishedPath);
    if(!missing&&typeof previous.text==='function') {
      try { missing=missingFileTextSentinel(await previous.text(),A.execution.finishedPath); }
      catch(error) { missing=missingFileEvidence(error,A.execution.finishedPath); if(!missing) throw error; }
    }
    assert(missing,'Execution receipt already exists; reconcile instead of repeating');
  }
  receiptAllowed=true;
  assert(A.schema==='pcb-source-stackup/v1'&&A.action==='set_stackup_thickness','Unknown stackup action');
  assert(A.projectUuid && A.pcbUuid && Number.isInteger(A.expected?.copperLayers)&&A.expected.copperLayers>=2,'Explicit document and layer identities required');
  assert(A.target?.basis==='all-physical-layers'&&['mil','mm'].includes(A.target.unit)
    &&A.target.copperLayers===A.expected.copperLayers&&typeof A.target.reason==='string'&&A.target.reason.trim(),'Invalid target stackup declaration');
  assert(Object.keys(A.target).every(key=>['basis','unit','copperLayers','reason','totalThickness','layers'].includes(key)),'Unsupported target fields');
  const before=parse(A.expected.source), planned=parse(A.afterSource), physical=physicalRecords(before);
  assert(Array.isArray(A.changes)&&A.changes.length>0&&Array.isArray(A.targetLayersMil)&&A.targetLayersMil.length===physical.length,'Incomplete thickness plan');
  const wanted=new Map(),factor=A.target.unit==='mm'?1/.0254:1;
  assert(Array.isArray(A.target.layers)&&A.target.layers.length===physical.length,'Every physical layer must be declared');
  for(const layer of A.target.layers){
    assert(Object.keys(layer).every(key=>['layerId','thickness'].includes(key))&&Number.isInteger(layer.layerId)
      &&!wanted.has(layer.layerId)&&physical.some(record=>record.layerId===layer.layerId)&&Number.isFinite(layer.thickness)&&layer.thickness>=0,'Invalid target layer');
    wanted.set(layer.layerId,layer.thickness*factor);
  }
  assert(Number.isFinite(A.target.totalThickness)&&A.target.totalThickness>0&&A.targetTotalMil===A.target.totalThickness*factor,'Invalid target total');
  assert(Math.abs([...wanted.values()].reduce((sum,value)=>sum+value,0)-A.targetTotalMil)<=1e-7,'Target total differs from declared layers');
  const changeIds=new Set();
  for(const change of A.changes){
    const record=physical.find(item=>item.layerId===change.layerId);
    assert(record&&!changeIds.has(change.layerId)&&record.head.id===change.recordId&&record.body.thickness===change.beforeMil
      &&wanted.get(change.layerId)===change.afterMil&&change.afterMil!==change.beforeMil,'Invalid or duplicate changed layer');
    changeIds.add(change.layerId);
  }
  for(const record of physical){
    assert(A.targetLayersMil.filter(layer=>layer.layerId===record.layerId&&layer.thickness===wanted.get(record.layerId)).length===1,'Bound target layers differ');
    assert(changeIds.has(record.layerId)||roundedSource(wanted.get(record.layerId))===record.body.thickness,'Undeclared physical layer change');
    const kind=A.expected.nativeStackup?.layers.find(layer=>layer.layerId===record.layerId)?.kind;
    if(kind==='copper'||kind==='dielectric')assert(wanted.get(record.layerId)>0,'Nonpositive copper or dielectric target');
  }
  checkSourceDelta(before,planned,false);
  // Reconstruct the exact patch so headers, whitespace and unrelated bytes cannot be smuggled into the dispatch.
  const patchedLines=[...before.lines];
  for(const change of A.changes){
    const record=physical.find(item=>item.layerId===change.layerId);
    patchedLines[record.lineIndex]=record.prefix+JSON.stringify({...record.body,thickness:change.afterMil})+(record.terminated?'|':'')+record.newline;
  }
  assert(patchedLines.join('')===A.afterSource,'Planned source is not the exact declared thickness patch');
  const project=await eda.dmt_Project.getCurrentProjectInfo();
  assert(project?.uuid===A.projectUuid&&project.data?.filter(entry=>entry.pcb?.uuid===A.pcbUuid).length===1,'Wrong current project or PCB binding');
  await eda.dmt_EditorControl.openDocument(A.pcbUuid);
  const focused=await eda.dmt_Project.getCurrentProjectInfo();
  assert(focused?.uuid===A.projectUuid&&focused.data?.filter(entry=>entry.pcb?.uuid===A.pcbUuid).length===1,'Project identity changed after focusing');
  const source=await eda.sys_FileManager.getDocumentSource(),current=parse(source);
  checkCurrentSource(before,current);
  const native=await eda.pcb_Layer.getStackup();
  assert(equal(native,A.expected.nativeStackup),'Native stackup changed after planning'); validateNative(current,native);
  assert(await eda.pcb_Layer.getTheNumberOfCopperLayers()===A.expected.copperLayers,'Actual copper layer count differs');
  const freshLines=[...current.lines];
  for(const change of A.changes){
    const record=current.indexed.get('LAYER_PHYS:'+JSON.stringify(change.recordId));
    assert(record&&record.body.thickness===change.beforeMil,'Physical before thickness changed after planning');
    freshLines[record.lineIndex]=record.prefix+JSON.stringify({...record.body,thickness:change.afterMil})+(record.terminated?'|':'')+record.newline;
  }
  const afterSource=freshLines.join(''),plannedEquivalent=[...freshLines];
  plannedEquivalent[before.header.lineIndex]=planned.lines[planned.header.lineIndex];
  assert(plannedEquivalent.join('')===A.afterSource,'Fresh source patch differs from the declared thickness plan');
  out.writeDispatched=true;
  assert(await eda.sys_FileManager.setDocumentSource(afterSource)===true,'setDocumentSource did not report success');
  out.saved=await eda.pcb_Document.save()===true;
  assert(out.saved,'PCB save did not report success');
  const readbackSource=await eda.sys_FileManager.getDocumentSource(),after=parse(readbackSource);
  checkSourceDelta(current,after,true); out.sourceVerified=true;
  const actual=await eda.pcb_Layer.getStackup(); validateNative(after,actual);
  assert(actual.layers.length===native.layers.length&&actual.unit===native.unit,'Native stackup scope changed');
  for(let i=0;i<native.layers.length;i++){
    const old=native.layers[i],now=actual.layers[i],change=A.changes.find(item=>item.layerId===old.layerId);
    assert(equal({...now,thickness:old.thickness},old),'Native layer order or metadata changed');
    assert(change?Math.abs(now.thickness-change.afterMil)<=.000500001:now.thickness===old.thickness,'Unexpected native thickness');
  }
  assert(Math.abs(actual.totalThickness-A.targetTotalMil)<=A.changes.length*.000500001+1e-7,'Actual stackup total differs');
  assert(await eda.pcb_Layer.getTheNumberOfCopperLayers()===A.expected.copperLayers,'Copper layer count changed');
  out.stackupVerified=true; out.nativeStackup=actual; out.source=readbackSource;
  out.requiresPrimitiveReadbackAndColdOpen=true; out.ok=true; return out;
} catch(error) {
  out.error=String(error?.message||error); return out;
} finally {
  if(receiptAllowed){
    const receipt={...A.execution,finished:true,ok:out.ok,writeDispatched:out.writeDispatched,saved:out.saved,
      sourceVerified:out.sourceVerified,stackupVerified:out.stackupVerified,at:new Date().toISOString(),
      status:out.ok?'SOURCE_AND_STACKUP_VERIFIED':out.writeDispatched?'WRITE_RECONCILIATION_REQUIRED':'NOT_DISPATCHED'};
    const saved=await eda.sys_FileSystem.saveFileToFileSystem(A.execution.finishedPath,
      new Blob([JSON.stringify(receipt)],{type:'application/json'}),undefined,true);
    if(saved!==true)throw Error('Stackup completion receipt failed; reconcile required');
  }
}
