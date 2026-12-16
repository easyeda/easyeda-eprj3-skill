/* p2-verify —— 编辑器端：冷开读回全量验收数据（只读，不 save）
   返回：6 页标题/逐页位号与线组数 / sch DRC(verbose) / Protel2 网表全文 /
        PCB 4层读数/件数/网络数/track/via / PCB DRC(verbose) */
const out = { checkpoints: [], pages: [] };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const cp = (n) => out.checkpoints.push(n);
const SUB_ERR = /订阅|画布/;
const settle = async (fn) => {
  for (let i = 0; i < 3; i++) {
    try { return await fn(); }
    catch (e) {
      const msg = String((e && e.message) || e);
      if (!SUB_ERR.test(msg)) throw e;
      if (i === 2) throw e;
      await sleep(1500);
    }
  }
};

try {
  const info = await eda.dmt_Project.getCurrentProjectInfo();
  if (!info || !info.data || !info.data[0] || !info.data[0].schematic || !Array.isArray(info.data[0].schematic.page)) {
    out.error = 'project not loaded'; return out;
  }
  const pages = info.data[0].schematic.page;
  out.project = { friendly: info.friendlyName, uuid: info.uuid, pageCount: pages.length, pcbUuid: info.data[0].pcb?.uuid || null };
  cp('info');

  /* 逐页位号 + 线组 */
  for (let i = 0; i < pages.length; i++) {
    const p = pages[i];
    await settle(() => eda.dmt_EditorControl.openDocument(p.uuid));
    await sleep(2000);
    const comps = await settle(() => eda.sch_PrimitiveComponent.getAll());
    const designators = comps.map(c => { try { return c.getState_Designator() || c.getState_ComponentType(); } catch (e) { return null; } }).filter(Boolean);
    let wireCount = null;
    try { const w = await eda.sch_PrimitiveWire.getAllPrimitiveId(); wireCount = Array.isArray(w) ? w.length : null; } catch (e) { wireCount = 'err:' + String(e.message || e); }
    out.pages.push({ title: p.title || p.name || '', uuid: p.uuid, designators, wireCount });
  }
  cp('pages');

  /* sch DRC（工程级）+ 网表 */
  await settle(() => eda.dmt_EditorControl.openDocument(pages[0].uuid));
  await sleep(2000);
  let verbose = null, passed = null, drcErr = null;
  try { verbose = await eda.sch_Drc.check(true, false, true); } catch (e) { drcErr = String(e.message || e); }
  try { passed = await eda.sch_Drc.check(true, false, false); } catch (e) { drcErr = drcErr || String(e.message || e); }
  out.schDrc = {
    passed,
    count: Array.isArray(verbose) ? verbose.length : null,
    violations: Array.isArray(verbose) ? verbose.map(x => (typeof x === 'string' ? x : JSON.stringify(x))) : null,
    err: drcErr,
  };
  cp('sch-drc');
  try {
    const f = await settle(() => eda.sch_ManufactureData.getNetlistFile('p2verify', 'Protel2'));
    if (f) out.netlist = await f.text();
  } catch (e) { out.netlistErr = String(e.message || e); }
  try {
    const f = await settle(() => eda.sch_ManufactureData.getNetlistFile('p2verify-full', 'JLCEDA'));
    if (f) out.jlcNetlist = await f.text();
  } catch (e) { out.jlcNetlistErr = String(e.message || e); }
  cp('netlist');

  /* PCB 读数 */
  const pcbUuid = out.project.pcbUuid;
  if (pcbUuid) {
    await settle(() => eda.dmt_EditorControl.openDocument(pcbUuid));
    await sleep(3500);
    const comps = await settle(() => eda.pcb_PrimitiveComponent.getAll());
    const nets = await settle(() => eda.pcb_Net.getAllNetsName());
    const layers = await settle(() => eda.pcb_Layer.getTheNumberOfCopperLayers());
    let tracks = null, vias = null;
    try { tracks = (await settle(() => eda.pcb_PrimitiveLine.getAll())).length; } catch (e) { tracks = 'err'; }
    try { vias = (await settle(() => eda.pcb_PrimitiveVia.getAll())).length; } catch (e) { vias = 'err'; }
    let pv = null, pp = null, perr = null;
    try { pv = await settle(() => eda.pcb_Drc.check(true, false, true)); } catch (e) { perr = String(e.message || e); }
    try { pp = await settle(() => eda.pcb_Drc.check(true, false, false)); } catch (e) { perr = perr || String(e.message || e); }
    /* PCB 侧网表导出（Netlist Error 取证：与 sch 导出逐 pin 对照） */
    try {
      const pf = await settle(() => eda.pcb_ManufactureData.getNetlistFile('p2verify-pcb', 'Protel2'));
      if (pf) out.pcbNetlist = await pf.text();
    } catch (e) { out.pcbNetlistErr = String(e.message || e); }
    out.pcb = {
      comps: comps.length,
      designators: comps.map(c => { try { return c.getState_Designator(); } catch (e) { return null; } }).filter(Boolean),
      placements: comps.map(c => ({ ref: c.getState_Designator(), x: c.getState_X(), y: c.getState_Y(),
        angle: c.getState_Rotation(), layerId: c.getState_Layer() })),
      nets: (nets || []).length, copperLayers: layers, trackCount: tracks, viaCount: vias,
      drcPassed: pp,
      drcEntries: Array.isArray(pv) ? pv.length : null,
      drcCount: Array.isArray(pv) ? pv.reduce((s, x) => { try { const j = typeof x === 'string' ? JSON.parse(x) : x; return s + (typeof j.count === 'number' ? j.count : 1); } catch { return s + 1; } }, 0) : null,
      drcViolations: Array.isArray(pv) ? pv.map(x => (typeof x === 'string' ? x : JSON.stringify(x))) : null,
      drcErr: perr,
    };
    out.pcb.rules = { current: await eda.pcb_Drc.getCurrentRuleConfiguration(),
      differentialPairs: await eda.pcb_Drc.getAllDifferentialPairs(),
      equalLengthGroups: await eda.pcb_Drc.getAllEqualLengthNetGroups(),
      net: await eda.pcb_Drc.getNetRules(), netByNet: await eda.pcb_Drc.getNetByNetRules(),
      region: await eda.pcb_Drc.getRegionRules() };
    const actualLines = await eda.pcb_PrimitiveLine.getAll();
    const actualVias = await eda.pcb_PrimitiveVia.getAll();
    const pads = [];
    for (const c of comps) for (const p of await c.getAllPins()) pads.push({
      id: p.getState_PrimitiveId(), k: `${c.getState_Designator()}:${p.getState_PadNumber()}`, ref: c.getState_Designator(), net: p.getState_Net() || '',
      x: p.getState_X(), y: p.getState_Y(), layer: p.getState_Layer(), through: p.getState_Layer() === 12,
      shape: p.getState_Pad()?.[0], hw: p.getState_Pad()?.[1] / 2, hh: p.getState_Pad()?.[2] / 2,
      ang: p.getState_Rotation(), hole: p.getState_Hole(),
    });
    const counts = new Map();
    for (const p of pads) if (p.net) counts.set(p.net, (counts.get(p.net) || 0) + 1);
    for (const p of pads) p.multi = (counts.get(p.net) || 0) >= 2;
    out.pcb.geometry = { pads, lines: actualLines.map(l => ({ id: l.getState_PrimitiveId(), net: l.getState_Net(),
      layer: l.getState_Layer(), x1: l.getState_StartX(), y1: l.getState_StartY(),
      x2: l.getState_EndX(), y2: l.getState_EndY(), w: l.getState_LineWidth() })),
      vias: actualVias.map(v => ({ id: v.getState_PrimitiveId(), net: v.getState_Net(), x: v.getState_X(), y: v.getState_Y(),
        diameter: v.getState_Diameter(), holeDiameter: v.getState_HoleDiameter() })) };
    out.pcb.ground = [];
    for (const p of await eda.pcb_PrimitivePour.getAll()) {
      const fill = await p.getCopperRegion();
      out.pcb.ground.push({ id: p.getState_PrimitiveId(), net: p.getState_Net(), layer: p.getState_Layer(),
        fillCount: fill?.getState_PourFills()?.length ?? 0 });
    }
  }
  cp('pcb');

  out.ok = true;
  return out;
} catch (e) {
  out.error = String(e.message || e);
  out.stack = String(e.stack || '').slice(0, 700);
  return out;
}
