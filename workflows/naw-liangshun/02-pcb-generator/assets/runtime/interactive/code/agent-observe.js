/* agent-observe —— 读取当前 PCB 的原始结构化事实（不做摘要，不做连通分析）。
 *
 * 分工：本文件只负责「把 EDA 里的真实对象读出来」，字段原样保留；
 *       摘要、分页、连通性、未完成项全部在 Node 侧的 observe.mjs 计算。
 * 为什么这么分：几何与连通判定必须能在离线夹具上回归，不能只有真跑 EDA 才能测。
 *
 * 输入 args（可走 __argsFile）：{ slice: 'all' | 'summary', includeDrc: bool }
 * 输出 value: { ok, project, pcb, layers, outline, components, pads?, lines, vias, pours, nets, drc? }
 */
const __rawArgs = __CLI__.args || {};
let A = __rawArgs;
if (__rawArgs.__argsFile) {
  const __f = await eda.sys_FileSystem.readFileFromFileSystem(__rawArgs.__argsFile);
  if (!__f) throw new Error('参数文件读不到: ' + __rawArgs.__argsFile);
  A = JSON.parse(await __f.text());
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const msg = (e) => String((e && e.message) || e);
const out = { ok: false };

/* 板框路径读取：api-types 公开 getState_Polygon()，既有脚本用 getState_Path()，两者只差字段名。
   按顺序试探取首个给出坐标序列的；一个都读不到就报错，绝不伪造矩形。 */
const readBoardPath = (poly) => {
  for (const fn of ['getState_Polygon', 'getState_Path', 'getState_Points']) {
    try {
      if (typeof poly[fn] !== 'function') continue;
      const value = poly[fn]();
      const v = value && typeof value.getSource === 'function' ? value.getSource() : value;
      if (Array.isArray(v) && v.length >= 6) return { path: v, from: fn };
    } catch (e) { /* 试下一个取值器 */ }
  }
  return null;
};

/* 焊盘半宽/半高：p.pad = [shape?, width, height, hole?]，按焊盘自身旋转做轴对齐外接。
   这与既有 05-pcb.js / autoPlace 的读法一致，不是新发明。 */
const padBox = (p) => {
  if (p.pad?.[0] === 'POLYGON') {
    const path = p.pad[1], ns = Array.isArray(path) ? path.filter(v=>typeof v==='number') : [];
    if (!Array.isArray(path) || path.some(v=>typeof v!=='number'&&v!=='L') || ns.length<8 || ns.length%2
      || !ns.every(Number.isFinite)) return { w:null,h:null,hw:null,hh:null,error:'UNSUPPORTED_PAD_POLYGON' };
    const points=[];for(let i=0;i<ns.length;i+=2)points.push([ns[i],ns[i+1]]);
    if(Math.hypot(points[0][0]-points.at(-1)[0],points[0][1]-points.at(-1)[1])>.001)
      return {w:null,h:null,hw:null,hh:null,error:'OPEN_PAD_POLYGON'};
    points.pop();
    const hw=Math.max(...points.map(q=>Math.abs(q[0]-p.x))),hh=Math.max(...points.map(q=>Math.abs(q[1]-p.y)));
    if(!(hw>0&&hh>0))return {w:null,h:null,hw:null,hh:null,error:'EMPTY_PAD_POLYGON'};
    return {w:hw*2,h:hh*2,hw,hh,rotationDeg:Number(p.rotation)||0,polygonPoints:points};
  }
  let w = null, h = null;
  try {
    if (Array.isArray(p.pad) && p.pad.length >= 3) {
      const pw = Number(p.pad[1]), ph = Number(p.pad[2]);
      if (Number.isFinite(pw) && Number.isFinite(ph) && pw>0 && ph>0) { w = pw; h = ph; }
    }
  } catch (e) { /* 保持缺省 */ }
  if(w===null || h===null)return {w:null,h:null,hw:null,hh:null,error:'UNREADABLE_PAD_SIZE'};
  const t = (Number(p.rotation) || 0) * Math.PI / 180;
  const cs = Math.abs(Math.cos(t)), sn = Math.abs(Math.sin(t));
  return { w, h, hw: (cs * w + sn * h) / 2, hh: (sn * w + cs * h) / 2, rotationDeg: Number(p.rotation) || 0 };
};

try {
  const expectedComponentCount = A.expectedComponentCount;
  if (expectedComponentCount !== undefined && (!Number.isInteger(expectedComponentCount) || expectedComponentCount < 0))
    throw Error('INVALID_EXPECTED_COMPONENT_COUNT');
  const info = await eda.dmt_Project.getCurrentProjectInfo();
  if (!info?.data?.[0]?.pcb?.uuid) throw new Error('工程未载入（无 PCB 文档）');
  const pcbUuid = info.data[0].pcb.uuid;
  await eda.dmt_EditorControl.openDocument(pcbUuid);
  if (typeof eda.dmt_EditorControl.waitForDocumentReady === 'function'
    && await eda.dmt_EditorControl.waitForDocumentReady(pcbUuid, 30000) !== true)
    throw Error('PCB_DOCUMENT_NOT_READY');
  // A fresh renderer can expose an empty array after openDocument resolves.
  // Known tasks must reach their bound count before layers, pads or DRC are read.
  let comps;
  const componentDeadline = Date.now() + (expectedComponentCount === undefined ? 1200 : 30000);
  while (true) {
    try { comps = await eda.pcb_PrimitiveComponent.getAll(); } catch (e) { comps = null; }
    if (Array.isArray(comps) && (expectedComponentCount === undefined ? comps.length > 0 : comps.length === expectedComponentCount)) break;
    if (Date.now() >= componentDeadline) {
      if (expectedComponentCount !== undefined) throw Error('PCB_COMPONENTS_NOT_READY: expected ' + expectedComponentCount
        + ', read ' + (Array.isArray(comps) ? comps.length : 'unavailable'));
      comps = Array.isArray(comps) ? comps : [];
      break;
    }
    await sleep(100);
  }

  out.project = {
    name: info.data[0].name ?? null,
    pcbUuid,
    schematicUuid: info.data[0].schematic?.uuid ?? null,
    boardUuid: info.data[0].board?.uuid ?? null,
  };

  /* 铜层数：只接受实测值，未验证的层数明确报告 */
  let copperLayers = null;
  try { copperLayers = await eda.pcb_Layer.getTheNumberOfCopperLayers(); } catch (e) { out.copperLayersError = msg(e); }
  out.copperLayers = copperLayers;
  try {
    const stackup = await eda.pcb_Layer.getStackup();
    out.nativeStackup = { ...stackup, source: 'PCB_Layer.getStackup' };
  } catch (e) { out.nativeStackupError = msg(e); }

  const wantDetail = A.slice !== 'summary';

  /* 器件与焊盘 */
  const components = [];
  const padHeatWelding = { schema:'pcb-pad-heatwelding/v1',complete:wantDetail&&A.includePadHeatWelding===true,pads:[] };
  let padFailures = 0;
  for (const c of comps) {
    let id = null, ref = null, x = null, y = null, rotationDeg = 0, layerId = null, locked = null;
    try { id = c.getState_PrimitiveId(); } catch (e) { }
    try { ref = c.getState_Designator(); } catch (e) { }
    try { x = c.getState_X(); } catch (e) { }
    try { y = c.getState_Y(); } catch (e) { }
    try { rotationDeg = Number(c.getState_Rotation()) || 0; } catch (e) { }
    try { layerId = c.getState_Layer(); } catch (e) { }
    try { if (typeof c.getState_PrimitiveLock === 'function') locked = c.getState_PrimitiveLock(); } catch (e) { }
    const item = { componentId: id, ref, x, y, rotationDeg, layerId, locked };
    if (wantDetail) {
      const pins = (await eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(id)) || [];
      const heatPins=new Map();
      if(A.includePadHeatWelding===true)for(const pin of pins){
        try{const padId=pin.getState_PrimitiveId();heatPins.set(padId,await eda.pcb_PrimitivePad.get(padId));}
        catch(e){padHeatWelding.complete=false;}
      }
      item.pads = pins.map((p) => {
        if(A.includePadHeatWelding===true){
        const thermal={ref,parentId:id,failures:{}};
        let heatPad=null;
        try{heatPad=heatPins.get(p.getState_PrimitiveId());}catch(e){padHeatWelding.complete=false;}
        for(const [field,getter] of Object.entries({id:'getState_PrimitiveId',
          padNumber:'getState_PadNumber',net:'getState_Net',x:'getState_X',y:'getState_Y',layerId:'getState_Layer',rotationDeg:'getState_Rotation',
          pad:'getState_Pad',hole:'getState_Hole',holeOffsetX:'getState_HoleOffsetX',holeOffsetY:'getState_HoleOffsetY',holeRotation:'getState_HoleRotation',
          metallization:'getState_Metallization',specialPad:'getState_SpecialPad',padType:'getState_PadType',
          mask:'getState_SolderMaskAndPasteMaskExpansion',locked:'getState_PrimitiveLock',heatWelding:'getState_HeatWelding'})){
          try{
            if(typeof heatPad?.[getter]!=='function')throw Error('GETTER_UNAVAILABLE');
            const value=heatPad[getter]();
            if(value===undefined)throw Error('GETTER_UNDEFINED');
            thermal[field]=JSON.parse(JSON.stringify(value));
          }catch(e){thermal.failures[field]=msg(e);padHeatWelding.complete=false;}
        }
        padHeatWelding.pads.push(thermal);
        }
        const box = padBox(p);
        if (box.error) padFailures++;
        let num = null, net = '', px = null, py = null, player = null, through = false, hole = null;
        try { num = String(p.padNumber); } catch (e) { }
        try { net = String(p.net || ''); } catch (e) { }
        try { px = p.x; } catch (e) { }
        try { py = p.y; } catch (e) { }
        try { player = p.layer; } catch (e) { }
        // Surface pads can expose a default drill in getState_Hole(). Only the
        // native multilayer pad layer establishes a through-pad connection.
        through = player === 12;
        try {
          const h = p.hole ?? (typeof p.getState_Hole === 'function' ? p.getState_Hole() : Array.isArray(p.pad) ? p.pad[3] : null);
          if (through && h != null) hole = JSON.parse(JSON.stringify(h));
        } catch (e) { }
        const nativeMechanical = { reader: 'IPCB_PrimitivePad getters', fields: {}, failures: {} }, nativeMechanicalRaw = {};
        for (const [field, getter] of Object.entries({
          primitiveId:'getState_PrimitiveId', parentId:'getState_ParentComponentPrimitiveId',
          hole:'getState_Hole', holeOffsetX:'getState_HoleOffsetX', holeOffsetY:'getState_HoleOffsetY',
          holeRotation:'getState_HoleRotation', metallization:'getState_Metallization', specialPad:'getState_SpecialPad',
        })) {
          try {
            if (typeof p[getter] !== 'function') throw Error('GETTER_UNAVAILABLE');
            nativeMechanical.fields[field] = p[getter]();
          } catch (e) { nativeMechanical.failures[field] = msg(e); }
        }
        for (const field of ['hole','holeOffsetX','holeOffsetY','holeRotation','metallization','padOffsetX','padOffsetY','relativeAngle','plated']) {
          if (p[field] !== undefined) nativeMechanicalRaw[field] = p[field];
        }
        return {
          padNumber: num, net, x: px, y: py, layerId: player, through, hole,
          nativeMechanical, nativeMechanicalRaw,
          w: box.w, h: box.h, hw: box.hw, hh: box.hh, rotationDeg: box.rotationDeg,shape:p.pad?.[0]??null,
          ...(Array.isArray(p.pad)?{nativePadShape:p.pad}:{}),
          ...(box.polygonPoints ? { polygonPoints:box.polygonPoints, geometrySource:'native-API-world-polygon' } : {}),
          ...(box.error ? { geometryError:box.error } : {}),
        };
      });
      item.padCount = item.pads.length;
    } else {
      try { item.padCount = ((await eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(id)) || []).length; } catch (e) { item.padCount = null; }
    }
    components.push(item);
  }
  out.components = components;
  if(A.includePadHeatWelding===true)out.padHeatWelding = padHeatWelding;
  let standaloneViaIds = null, viaInventoryError = null;
  let unsupportedCopper = [];
  try {
    // Keep native source bytes out of CLI text chunk decoding; never alter source content.
    const encodeSource = (source) => {
      if (typeof source !== 'string') throw new Error('Document source getter returned a non-string');
      const bytes = new TextEncoder().encode(source);
      if (!bytes.length || bytes.length > 16*1024*1024) throw new Error('Document source missing or oversized');
      if (new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes) !== source)
        throw new Error('Document source cannot round-trip UTF-8');
      let binary='';
      for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));
      return btoa(binary);
    };
    const documentSource = await eda.sys_FileManager.getDocumentSource();
    const sourceViaIds = new Set(), sourceOtherCopper = new Map();
    const copperLayers = new Set([1, 2, 15, 16]);
    let sourcePcbUuid = null;
    if (typeof documentSource !== 'string') throw new Error('Document source getter returned a non-string');
    for (const line of documentSource.split(String.fromCharCode(10))) {
      if (!line.trim()) continue;
      const separator = line.indexOf('||');
      if (separator <= 0) throw new Error('Malformed live source record');
      const header = JSON.parse(line.slice(0, separator));
      let payload = line.slice(separator + 2).trim();
      if (payload.endsWith('|')) payload = payload.slice(0, -1);
      const body = payload ? JSON.parse(payload) : null;
      if (header.type === 'DOCHEAD') {
        if (sourcePcbUuid !== null || body?.docType !== 'PCB' || typeof body.uuid !== 'string' || !body.uuid)
          throw new Error('Ambiguous live PCB source identity');
        sourcePcbUuid = body.uuid;
      }
      if (header.type === 'LAYER' && ['TOP', 'BOTTOM', 'SIGNAL'].includes(body?.layerType)) copperLayers.add(body.layerId);
      if (['ARC', 'POLY', 'REGION', 'PAD'].includes(header.type)) {
        if (!sourcePcbUuid || typeof header.id !== 'string' || !header.id) throw Error('Ambiguous live copper identity');
        const key = header.type + ':' + header.id;
        if (body === null) sourceOtherCopper.delete(key);
        else sourceOtherCopper.set(key, { ...body, id: header.id, type: header.type });
      }
      if (header.type !== 'VIA') continue;
      if (!sourcePcbUuid || !body || typeof body !== 'object' || Array.isArray(body)
        || typeof header.id !== 'string' || !header.id || sourceViaIds.has(header.id))
        throw new Error('Ambiguous live standalone via identity');
      sourceViaIds.add(header.id);
    }
    if (sourcePcbUuid !== out.project?.pcbUuid) throw new Error('Live source is not the current PCB');
    unsupportedCopper = [...sourceOtherCopper.values()].filter(item => copperLayers.has(item.layerId));
    let footprints;
    try { footprints = await eda.sys_FileManager.getDocumentFootprintSources(); } catch (e) { footprints = []; }
    if (!Array.isArray(footprints)) throw new Error('Footprint source getter returned a non-array');
    out.footprintBoundarySources = { documentSourceBase64:encodeSource(documentSource),
      footprints:footprints.map(item=>({footprintUuid:item?.footprintUuid,documentSourceBase64:encodeSource(item?.documentSource)})) };
    if (!footprints.length) {
      const file = await eda.sys_FileManager.getDocumentFile('footprint-boundary-read',undefined,'epro2');
      if (!file || !(file.size>0) || file.size>16*1024*1024) throw new Error('Live footprint export missing or oversized');
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (bytes.length!==file.size) throw new Error('Live footprint export size differs');
      let text='';
      for(let i=0;i<bytes.length;i+=8192)text+=String.fromCharCode(...bytes.subarray(i,i+8192));
      out.footprintBoundarySources.documentFile={format:'epro2',encoding:'base64',data:btoa(text)};
    }
    standaloneViaIds = sourceViaIds;
  } catch (e) {
    standaloneViaIds = null;
    viaInventoryError = msg(e);
    delete out.footprintBoundarySources;
    out.footprintBoundaries = { ok:false,unit:'mil',reason:msg(e),items:[] };
  }

  /* 板框 */
  const polys = (await eda.pcb_PrimitivePolyline.getAll()) || [];
  let outline = null;
  let outlineCount=0;
  for (const p of polys) {
    let layer = null;
    try { layer = p.getState_Layer(); } catch (e) { continue; }
    if (layer !== 11) continue;
    outlineCount++;
    if(outlineCount>1)continue;
    const got = readBoardPath(p);
    if (!got) { outline = { error: 'UNREADABLE_OUTLINE', layer }; continue; }
    const nums = got.path.filter((v) => typeof v === 'number');
    const xs = nums.filter((_, i) => i % 2 === 0), ys = nums.filter((_, i) => i % 2 === 1);
    outline = {
      id: (() => { try { return p.getState_PrimitiveId(); } catch (e) { return null; } })(),
      reader: got.from,
      path: got.path,
      bbox: xs.length && ys.length
        ? { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) }
        : null,
      closed: nums.length>=6&&nums.length%2===0&&nums[0]===nums.at(-2)&&nums[1]===nums.at(-1),
    };
  }
  if(outline)outline.count=outlineCount;
  if(outlineCount>1)outline={...outline,error:'MULTIPLE_OUTLINES_OR_CUTOUTS',count:outlineCount};
  out.outline = outline;

  /* 铜箔。
     逐条读失败不能静默跳过：少读一条导线会让连通性分析把已连的网判成未连，
     少读一条孔会让跨层连接凭空断开——那样「未连网络」的报告就是错的。
     所以这里把每类的读取失败数显式记下来，让上层能判断观察本身是否完整。 */
  const lines = [];
  let lineTotal = 0;
  let lineFailures = 0;
  for (const l of (await eda.pcb_PrimitiveLine.getAll()) || []) {
    lineTotal++;
    try {
      lines.push({
        id: l.getState_PrimitiveId(), net: String(l.getState_Net() || ''), layerId: l.getState_Layer(),
        x1: l.getState_StartX(), y1: l.getState_StartY(), x2: l.getState_EndX(), y2: l.getState_EndY(),
        widthMil: Number(l.getState_LineWidth()),
        ...(l.getState_PrimitiveLock() === true ? { locked: true } : {}),
      });
    } catch (e) { lineFailures++; }
  }
  out.lines = lines;

  const vias = [];
  let viaTotal = 0;
  let viaFailures = 0;
  const apiViaIds = new Set(), viaReadErrors = [];
  for (const v of (await eda.pcb_PrimitiveVia.getAll()) || []) {
    viaTotal++;
    try {
      if (!standaloneViaIds) throw new Error('Missing live standalone via inventory');
      const id = v.getState_PrimitiveId();
      if (typeof id !== 'string' || !id || apiViaIds.has(id)) throw new Error('Ambiguous API via identity');
      apiViaIds.add(id);
      if (standaloneViaIds.has(id)) {
        // getAll rounds the radius before doubling; async reset reads its exact value.
        if (v.isAsync?.() !== true || typeof v.reset !== 'function')
          throw new Error('Exact async via refresh unavailable');
        await v.reset();
        if (v.isAsync() !== true || v.getState_PrimitiveId() !== id)
          throw new Error('Exact via refresh changed identity or mode');
      }
      vias.push({
        id: v.getState_PrimitiveId(), net: String(v.getState_Net() || ''),
        x: v.getState_X(), y: v.getState_Y(),
        diameterMil: Number(v.getState_Diameter()),
        holeMil: Number(v.getState_HoleDiameter?.() ?? v.getState_HoleSize?.() ?? NaN),
        viaType:v.getState_ViaType(),locked:v.getState_PrimitiveLock(),
      });
    } catch (e) { viaFailures++; if (viaReadErrors.length < 10) viaReadErrors.push(msg(e)); }
  }
  out.vias = vias;
  const missingStandaloneViaIds = standaloneViaIds ? [...standaloneViaIds].filter(id => !apiViaIds.has(id)) : [];
  const viaInventoryComplete = standaloneViaIds !== null && missingStandaloneViaIds.length === 0;

  if (unsupportedCopper.length) out.unsupportedCopper = unsupportedCopper;
  out.readIntegrity = {
    lines: { total: lineTotal, read: lines.length, failed: lineFailures },
    vias: { total: viaTotal, read: vias.length, failed: viaFailures,
      inventoryComplete: viaInventoryComplete,
      ...(viaInventoryError ? { inventoryError: viaInventoryError } : {}),
      ...(missingStandaloneViaIds.length ? { missingStandaloneViaIds } : {}),
      ...(viaReadErrors.length ? { errors: viaReadErrors } : {}) },
    complete: lineFailures === 0 && viaFailures === 0 && padFailures === 0 && viaInventoryComplete && unsupportedCopper.length === 0,
    ...(unsupportedCopper.length ? { unsupportedCopper: { count: unsupportedCopper.length } } : {}),
    ...(padFailures ? {pads:{failed:padFailures}} : {}),
    note: lineFailures || viaFailures || padFailures || !viaInventoryComplete || unsupportedCopper.length
      ? '有对象读不完整：连通性/未连网络结论不可靠，不得据此报告完成'
      : '对象读取完整',
  };

  const pours = [];
  try {
    for (const p of (await eda.pcb_PrimitivePour.getAll()) || []) {
      pours.push({
        id: (() => { try { return p.getState_PrimitiveId(); } catch (e) { return null; } })(),
        net: (() => { try { return String(p.getState_Net() || ''); } catch (e) { return ''; } })(),
        layerId: (() => { try { return p.getState_Layer(); } catch (e) { return null; } })(),
        preserveSilos: p.getState_PreserveSilos(),
        fillMethod: p.getState_PourFillMethod(),
        polygon: p.getState_ComplexPolygon().getSource(),
        fillCount: (await p.getCopperRegion())?.getState_PourFills()?.length ?? 0,
      });
    }
  } catch (e) { out.pourError = msg(e); }
  out.pours = pours;
  if (out.pourError) out.readIntegrity.complete = false;

  out.solidFills = [];
  try {
    for (const f of (await eda.pcb_PrimitiveFill.getAll()) || []) {
      const layerId = f.getState_Layer();
      if (![1, 2, 15, 16].includes(layerId)) continue;
      out.solidFills.push({ id: f.getState_PrimitiveId(), net: String(f.getState_Net() || ''), layerId,
        polygon: f.getState_ComplexPolygon().getSource(), fillMode: f.getState_FillMode(),
        widthMil: f.getState_LineWidth(), locked: f.getState_PrimitiveLock() });
    }
  } catch (e) { out.fillError = msg(e); out.readIntegrity.complete = false; }

  /* Read effective native copper spacing. Unsupported overrides fail closed in ground planning. */
  try {
    const config = await eda.pcb_Drc.getCurrentRuleConfiguration();
    const nets = await eda.pcb_Drc.getNetRules();
    const pairs = await eda.pcb_Drc.getNetByNetRules();
    const regions = await eda.pcb_Drc.getRegionRules();
    const tag='GPIO_TOP_FINE';
    const gpioTrack=config.config.Physics?.Track?.[tag];
    const gpioSpacing=config.config.Spacing?.['Safe Spacing']?.[tag];
    if(gpioTrack||gpioSpacing){
      const assigned=nets.filter(n=>n.Track===tag||n['Safe Spacing']===tag);
      const cells=gpioSpacing?.tables?.['1']?.content;
      out.nativeGpioRules={
        supported:gpioTrack?.isSetDefault===false&&gpioSpacing?.isSetDefault===false
          &&gpioTrack.unit==='mm'&&gpioSpacing.unit==='mm'&&gpioTrack.form.status===1
          &&gpioSpacing.tables['1'].status===1&&gpioSpacing.row[1]==='SMD Pad'&&gpioSpacing.column[0]==='Track'
          &&gpioSpacing.row[0]==='Track'&&Array.isArray(regions)&&!regions.length&&!!pairs
          &&Object.values(pairs).every(xs=>Array.isArray(xs)&&!xs.length)
          &&nets.every(n=>n.type==='net'&&!n.sub?.length&&((n.Track===tag&&n['Safe Spacing']===tag)
            ||(n.Track==='default'&&n['Safe Spacing']==='default'))),
        configuration:config.name,nets:assigned.map(n=>n.name).sort(),
        widthMinMil:gpioTrack?.form?.data?.['1']?.minValue/.0254,
        padGapMil:cells?.[1]?.[0]/.0254,trackGapMil:cells?.[0]?.[0]/.0254,
      };
    }
    const holeDefaults = Object.values(config.config.Spacing['Other Spacing'] || {}).filter((x) => x.isSetDefault === true);
    const holeRule = holeDefaults.length === 1 ? holeDefaults[0] : null;
    const holeDefaultsOnly = holeRule?.unit === 'mm' && Number.isFinite(holeRule.form?.hole2Hole) && holeRule.form.hole2Hole >= 0
      && Array.isArray(nets) && nets.every((n) => n['Other Spacing'] == null || n['Other Spacing'] === 'default')
      && pairs && Object.values(pairs).every((xs) => Array.isArray(xs) && xs.length === 0)
      && Array.isArray(regions) && regions.length === 0;
    out.nativeHoleRules = { supported: !!holeDefaultsOnly,
      ...(holeDefaultsOnly ? { holeClearanceMil: holeRule.form.hole2Hole / 0.0254 } : { error: 'Missing explicit native mm hole spacing or unsupported net/region overrides' }),
      configuration: config.name, unitSource: 'native-mm-explicit-conversion-to-mil' };
    const viaDefaults = Object.values(config.config.Physics?.['Via Size'] || {}).filter((x) => x.isSetDefault === true);
    const viaRule = viaDefaults.length === 1 ? viaDefaults[0] : null;
    const viaForm = viaRule?.form;
    const viaKeys = ['viaOuterdiameterMin','viaOuterdiameterMax','viaInnerdiameterMin','viaInnerdiameterMax'];
    const viaSupported = viaRule?.unit === 'mm' && viaKeys.every((k) => Number.isFinite(viaForm?.[k]) && viaForm[k] > 0)
      && viaForm.viaOuterdiameterMin <= viaForm.viaOuterdiameterMax && viaForm.viaInnerdiameterMin <= viaForm.viaInnerdiameterMax
      && Array.isArray(nets) && nets.every((n) => n['Via Size'] == null || n['Via Size'] === 'default')
      && pairs && Object.values(pairs).every((xs) => Array.isArray(xs) && xs.length === 0)
      && Array.isArray(regions) && regions.length === 0;
    out.nativeViaRules = { supported: !!viaSupported,
      ...(viaSupported ? { diameterMinMil: viaForm.viaOuterdiameterMin / 0.0254, diameterMaxMil: viaForm.viaOuterdiameterMax / 0.0254,
        holeMinMil: viaForm.viaInnerdiameterMin / 0.0254, holeMaxMil: viaForm.viaInnerdiameterMax / 0.0254 }
        : { error: 'Missing explicit native mm via sizes or unsupported net/region overrides' }),
      configuration: config.name, unitSource: 'native-mm-explicit-conversion-to-mil' };
    const table = Object.values(config.config.Spacing['Safe Spacing']).find((x) => x.isSetDefault === true);
    const copper = table.row.indexOf('Copper/Plane Zone');
    const cells = table.tables['1'].content[copper].slice(0, copper + 1);
    const defaultsOnly = table.unit === 'mm' && cells.length === copper + 1 && cells.every(Number.isFinite)
      && nets.every((n) => ['Safe Spacing', 'Copper Safe Spacing', 'Plane Safe Spacing'].every((k) => n[k] == null || n[k] === 'default'))
      && Object.values(pairs).every((xs) => Array.isArray(xs) && xs.length === 0) && regions.length === 0;
    out.nativeGroundRules = { defaultsOnly, copperClearanceMil: Math.min(...cells) / 0.0254,
      configuration: config.name, unitSource: 'native-mm-explicit-conversion-to-mil' };
  } catch (e) {
    out.nativeGroundRules = { defaultsOnly: false, error: msg(e) };
    out.nativeHoleRules = { supported: false, error: msg(e) };
    out.nativeViaRules = { supported: false, error: msg(e) };
  }

  /* 网络清单：先用原生名单，再按焊盘实际网络对齐 */
  let netNames = [];
  try { netNames = (await eda.pcb_Net.getAllNetsName()) || []; } catch (e) { out.netListError = msg(e); }
  out.netNames = netNames.map(String);

  /* 原生 DRC（可选：慢，只在 check/finalize 用）。
     实测口径（沿用 05-pcb.js）：必须带参数 check(true,false,true) 才返回明细数组；
     无参调用返回 false，那既不是「零错误」也不是「有错误」，只是没取到明细。 */
  if (A.includeDrc === true) {
    try {
      const drc = await eda.pcb_Drc.check(true, false, true);
      if (Array.isArray(drc)) {
        out.drc = drc.map((x) => {
          if (typeof x === 'string') {
            try { return JSON.parse(x); } catch (e) { return { raw: x }; }
          }
          return x;
        });
      } else {
        out.drc = null;
        out.drcUnavailable = 'check(true,false,true) 返回非数组: ' + String(drc);
      }
    } catch (e) {
      out.drcError = msg(e);
    }
  }

  out.ok = true;
  return out;
} catch (e) {
  out.error = msg(e);
  out.stack = String(e.stack || '').slice(0, 800);
  return out;
}
