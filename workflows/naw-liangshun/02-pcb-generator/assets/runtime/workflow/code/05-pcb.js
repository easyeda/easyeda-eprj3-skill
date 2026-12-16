/* 05-pcb —— PCB 构建与布局：既有原理图使用 importChanges(force=true) 保留器件身份；
   JSON 新建入口仍支持直建。默认 buildOnly 把布线交给 Node 迷宫引擎。
   网表解析(pin→net + designator→uid) → 板框 → 放件+位号+uniqueId+ChannelID → 焊盘赋网络
   → 保存 → 布线前 DRC → autoLayout → autoRouting → 度量 → 最终 DRC → 截图 → 保存
   args: {circuit, exportDir} */
/* 参数可走文件：__argsFile 存在时从盘上读完整参数。
   原因：电路 JSON 内联进命令行会撞 Windows 32767 字符上限（35 器件即触发
   spawn ENAMETOOLONG，见 2026-10-20 实测）。走文件后电路规模不再受限。 */
const __rawArgs = __CLI__.args || {};
let A = __rawArgs;
if (__rawArgs.__argsFile) {
  const __f = await eda.sys_FileSystem.readFileFromFileSystem(__rawArgs.__argsFile);
  if (!__f) throw new Error("参数文件读不到: " + __rawArgs.__argsFile);
  A = JSON.parse(await __f.text());
}
const C = A.circuit;
const exportDir = A.exportDir;
const RULES = A.rules || {};
const TRACE_RULES = RULES.trace || {};
const COPPER_RULES = RULES.copper || {};
const ROUTING_RULES = RULES.routing || {};
const out = { checkpoints: [] };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const cp = (n, d) => { out.checkpoints.push(n); if (d !== undefined) out[n] = d; };

/* 画布订阅竞态守卫（压测 40 轮抓到 1 例：stage05 早期报
   "指定的主题消息在对应的画布内没有相关订阅"）——该报错 = RPC 未送达画布、操作未执行，
   属可安全重试的瞬态；只对该类错误重试（3 次×1.5s），其他错误原样上抛。 */
const SUB_ERR = /订阅|画布/;
const settle = async (fn) => {
  for (let i = 0; i < 3; i++) {
    try {
      return await fn();
    } catch (e) {
      const msg = String((e && e.message) || e);
      if (!SUB_ERR.test(msg)) throw e;
      out.settleRetries = (out.settleRetries || 0) + 1;
      if (i === 2) throw e;
      await sleep(1500);
    }
  }
};

const parseNetlist = (txt) => {
  const pinNet = {};
  const uidMap = {};
  const re = /\(\s*\r?\n([^\r\n]+)\s*\r?\n([\s\S]*?)\r?\n\)/g;
  let m;
  while ((m = re.exec(txt)) !== null) {
    const net = m[1].trim();
    for (const line of m[2].split(/\r?\n/)) {
      const mm = /^\s*(\S+)-(\S+)\s/.exec(line);
      if (mm) pinNet[`${mm[1]}.${mm[2]}`] = net;
    }
  }
  for (const b of txt.split(/\r?\n\[/)) {
    const d = /DESIGNATOR\r?\n([^\r\n]+)/.exec(b);
    const u = /Unique ID\r?\n([^\r\n]+)/.exec(b);
    if (d && u) uidMap[d[1].trim()] = u[1].trim();
  }
  return { pinNet, uidMap };
};

try {
  const info = await eda.dmt_Project.getCurrentProjectInfo();
  const pageUuid = info.data[0].schematic.page[0].uuid;
  const pcbUuid = info.data[0].pcb.uuid;

  // 1. 原理图网表（pin→net / uid 映射）
  await settle(() => eda.dmt_EditorControl.openDocument(pageUuid));
  await sleep(2000);
  const f = await settle(() => eda.sch_ManufactureData.getNetlistFile('wf', 'Protel2'));
  const schNetText = await f.text();
  const { pinNet, uidMap } = parseNetlist(schNetText);
  out.pinNet = pinNet;
  out.uidMap = uidMap;
  /* 真实 Channel ID（2026-10-19 修，通用）：Channel ID 由 EDA 在原理图放件时分配，
     数值取决于该文档此前已创建过多少图元 —— 原理图里标签/连线数量一变，编号就整体位移。
     所以 PCB 侧【不能猜】$1I(2+i)，必须读原理图 JLCEDA 网表里的真值；
     猜错会报 Netlist Error 并触发 identity-sync，而同步会打断已经完成的布线。 */
  const channelByUid = {};
  const jlcPinNet = {};
  try {
    const jf = await settle(() => eda.sch_ManufactureData.getNetlistFile('wf-channel', 'JLCEDA'));
    if (jf) {
      const jn = JSON.parse(await jf.text());
      for (const [uid, rec] of Object.entries(jn.components || {})) {
        const ch = rec && rec.props && rec.props['Channel ID'];
        if (ch) channelByUid[uid] = ch;
        const ref=rec && rec.props && rec.props.Designator;
        for(const [key,pin]of Object.entries(rec.pinInfoMap||{})){
          const number=String(pin.number ?? pin.props?.['Pin Number'] ?? key),net=pin.net;
          if(ref && typeof net==='string' && net.trim())jlcPinNet[ref+'.'+number]=net;
        }
      }
    }
  } catch (e) { out.channelReadErr = String(e.message || e); }
  // Protel2 can omit singleton labeled nets; the official JLCEDA export retains
  // them. Keep every contract pin instead of silently dropping reserved signals.
  if(Object.keys(jlcPinNet).length)Object.assign(pinNet,jlcPinNet);
  out.channelCount = Object.keys(channelByUid).length;
  cp('netlist');
  /* 修复：期望引脚数改为按 expectGroups 实际 pin 数（与 checkCold 同一口径）。
     原来按"器件数×2"硬编码，对 48 脚 MCU 这类多引脚器件会误报网表不完整。 */
  /* 期望引脚数：契约里 nets / expectGroups 两种键都要认（防御性）。 */
  const __groups = C.expectGroups || C.nets || [];
  const expectPins = __groups.reduce((s, g) => s + (g.pins ? g.pins.length : 0), 0);
  const missingContractPins=__groups.flatMap(g=>(g.pins||[]).filter(pin=>!Object.hasOwn(pinNet,pin)));
  out.netlistEvidence={format:Object.keys(jlcPinNet).length?'JLCEDA+Protel2':'Protel2',expectedPins:expectPins,actualPins:Object.keys(pinNet).length,missingContractPins};
  if (!C.pcb.layoutOnly && missingContractPins.length) { out.error = `netlist parse incomplete: ${Object.keys(pinNet).length}/${expectPins}; missing ${missingContractPins.slice(0,8).join(',')}`; return out; }

  // 2. 打开 PCB；空板才构建（非空 = 断点续跑，跳到布局布线）
  await settle(() => eda.dmt_EditorControl.openDocument(pcbUuid));
  await sleep(2500);
  /* 层数由输入契约指定（PCB 通用能力，不绑定位号/工程）：4 层时 L2 作为完整 GND 平面，
     细间距地脚用表层短线逃逸到 GND 过孔即可连通，不依赖焊盘原地打孔。 */
  const requestedLayers = Number(C.pcb && C.pcb.layers);
  const currentLayers = await settle(() => eda.pcb_Layer.getTheNumberOfCopperLayers());
  out.layerPlan = { requested: Number.isFinite(requestedLayers) ? requestedLayers : currentLayers, before: currentLayers };
  if (Number.isFinite(requestedLayers) && requestedLayers !== currentLayers) {
    out.layerPlan.set = await settle(() => eda.pcb_Layer.setTheNumberOfCopperLayers(requestedLayers));
    out.layerPlan.after = await settle(() => eda.pcb_Layer.getTheNumberOfCopperLayers());
    if (out.layerPlan.after !== requestedLayers) throw new Error(`铜层设置失败：${currentLayers} -> ${out.layerPlan.after}，目标 ${requestedLayers}`);
  } else out.layerPlan.after = currentLayers;
  let comps = await settle(() => eda.pcb_PrimitiveComponent.getAll());
  let needBuild = comps.length === 0;
  if (needBuild && C._provenance && C._provenance.source === 'existing-schematic-netlist') {
    const imported = await settle(() => eda.pcb_Document.importChanges(info.data[0].schematic.uuid, true));
    if (imported !== true) throw new Error('原生强制导入原理图失败；保留源器件身份，不回退到按型号重搜/猜焊盘映射');
    /* 本机 UI 实现的 dialogApply 没有 await 底层 applyImportChanges；即使 force=true
       返回 true 也可能仍在异步放件。只轮询事实，不重复导入。 */
    out.importReadback = [];
    for (let attempt = 0; attempt < 30; attempt++) {
      comps = await settle(() => eda.pcb_PrimitiveComponent.getAll());
      out.importReadback.push({ attempt, components: comps.length });
      if (comps.length === C.components.length) break;
      await sleep(1000);
    }
    if (comps.length !== C.components.length) throw new Error('原生导入器件数与源网表不符: ' + comps.length + '/' + C.components.length);
    out.nativeImport = { imported: true, components: comps.length };
    needBuild = false;
  }
  out.mode = needBuild ? 'build' : 'resume';

  /* 原生导入可能只创建器件，板框仍需独立补齐。 */
  if (!needBuild && C._provenance && C._provenance.source === 'existing-schematic-netlist') {
    const outlines = await settle(() => eda.pcb_PrimitivePolyline.getAll());
    if (!outlines.some(p => p.getState_Layer() === 11)) {
      const outline = await settle(() => eda.pcb_PrimitivePolyline.create('', 11, eda.pcb_MathPolygon.createPolygon(C.pcb.outline), 10, false));
      if (!outline) throw new Error('创建板框失败');
      out.outlineId = outline.getState_PrimitiveId();
    }
  }
  if (needBuild) {
    // 2a. 板框（若无）
    const polys = await settle(() => eda.pcb_PrimitivePolyline.getAll());
    const hasOutline = polys.some(p => { try { return p.getState_Layer() === 11; } catch (e) { return false; } });
    if (!hasOutline) {
      const poly = eda.pcb_MathPolygon.createPolygon(C.pcb.outline);
      const o = await settle(() => eda.pcb_PrimitivePolyline.create('', 11, poly, 10, false));
      out.outlineId = o.getState_PrimitiveId();
    } else { out.outlineId = 'exists'; }
    cp('outline');

    // 2b. 搜料（瞬态韧性：最多3次、间隔2s）
    const devMap = {};
    for (const comp of C.components) {
      if (devMap[comp.part]) continue;
      let hit = null, lastErr = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const items = await eda.lib_Device.search(comp.part, undefined, undefined, undefined, 5, 1);
          hit = (items || []).find(i => i.name === comp.part && (!comp.lcsc || i.supplierId === comp.lcsc)) || null;
          if (hit) break;
          lastErr = 'empty result';
        } catch (e) { lastErr = String(e.message || e); }
        /* 型号搜不到 → 用 LCSC C 编号兜底。真实原理图里存在 EDA 为区分同名器件
           自动加后缀的型号（如 TS-1101-B-W_C500065），按该名字搜不到，
           但它本来就是同一个料号，用 C 编号必能取到。两条都失败才算真的找不到。 */
        if (comp.lcsc) {
          try {
            const byLcsc = await eda.lib_Device.getByLcscIds(comp.lcsc, undefined, false);
            const one = Array.isArray(byLcsc) ? byLcsc[0] : (byLcsc && Object.values(byLcsc)[0]);
            if (one && one.uuid) {
              hit = { name: comp.part, uuid: one.uuid, libraryUuid: one.libraryUuid,
                supplierId: one.supplierId || comp.lcsc, footprintName: one.footprintName, footprintUuid: one.footprintUuid };
              out.lcscFallback = (out.lcscFallback || 0) + 1;
              break;
            }
          } catch (e) { lastErr = lastErr + " ; lcsc: " + String(e.message || e); }
        }
        if (attempt < 3) await sleep(2000);
      }
      if (!hit) throw new Error(`device not found after3 attempts: ${comp.part} (${lastErr})`);
      devMap[comp.part] = hit;
    }
    const sysLib = await settle(() => eda.lib_LibrariesList.getSystemLibraryUuid());

    // 2c. 放件 + 位号 + uniqueId + Channel ID + 焊盘网络
    const placed = {};
    const ncPads = [];   // 未连接焊盘（原理图侧已标 NC）
    for (let i = 0; i < C.components.length; i++) {
      const comp = C.components[i];
      const pos = C.pcb.positions[comp.ref];
      if (!pos) throw new Error('no pcb position for ' + comp.ref);
      const c = await settle(() => eda.pcb_PrimitiveComponent.create({ libraryUuid: devMap[comp.part].libraryUuid || sysLib, uuid: devMap[comp.part].uuid }, 1, pos[0], pos[1], 0, false));
      const id = c.getState_PrimitiveId();
      // uniqueId 对齐原理图 gge#；Channel ID 按放置顺序预置 $1I(2+i)（sheet 占1号）
      await settle(() => eda.pcb_PrimitiveComponent.modify(id, {
        designator: comp.ref,
        uniqueId: uidMap[comp.ref] || undefined,
        /* 用原理图真值；读不到才退回旧的顺序猜测（保持向后兼容）。 */
        otherProperty: { 'Channel ID': channelByUid[uidMap[comp.ref]] || ('$1I' + (i + 2)) },
      }));
      const pins = await settle(() => eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(id));
      const padNets = [];
      /* 封装焊盘编号与原理图引脚编号体系不同（STM32 板 USB1：网表 1..12，封装 A1B12/A4B9/B8…）
         → 按名字查不到网络，12 个焊盘全部无网络，D+/D-/VBUS/CC 断开、布线器还会把线穿进这些盘。
         实测这类封装的焊盘顺序与引脚号顺序一致，所以：未匹配焊盘按出现顺序对应 1..N，
         前提是本器件缺失的网表引脚全是 1..N 内的整数（不满足就不猜）。 */
      const ordinal = {};
      {
        const unmatched = pins.filter((p) => pinNet[`${comp.ref}.${p.padNumber}`] === undefined && !/^\d+$/.test(String(p.padNumber)));
        const padNums = new Set(pins.map((p) => String(p.padNumber)));
        const missing = Object.keys(pinNet).filter((k) => k.startsWith(comp.ref + '.')).map((k) => k.slice(comp.ref.length + 1)).filter((n) => !padNums.has(n));
        const N = unmatched.length;
        if (N && missing.length) throw new Error('符号引脚/封装焊盘编号不一致，禁止按枚举顺序猜测: ' + comp.ref + ' 缺失 ' + missing.join(','));
      }
      for (const p of pins) {
        const key = `${comp.ref}.${p.padNumber}`;
        const net = pinNet[key] !== undefined ? pinNet[key] : ordinal[p.padNumber];
        if (net === undefined) {
          /* 原理图侧已给未用引脚打「非连接标识」（sch_PrimitivePin.modify noConnected:true），
             这类脚在网表里本就不出现，PCB 侧留空即可 —— 不该中断整块板的生成。
             （2026-10-15 实测：原实现直接 throw "no net for U1.2"，32 个 NC 脚把建板卡死。） */
          ncPads.push(key);
          continue;
        }
        await settle(() => eda.pcb_PrimitivePad.modify(p.primitiveId, { net }));
        padNets.push(`${p.padNumber}=${net}`);
      }
      placed[comp.ref] = { id, padNets, channel: channelByUid[uidMap[comp.ref]] || ('$1I' + (i + 2)), uid: uidMap[comp.ref] };
    }
    out.placed = placed;
    out.ncPads = ncPads;
    out.ncPadCount = ncPads.length;
    out.pcbSaved1 = await eda.pcb_Document.save();
    cp('place-nets');
  }

  // 3. 布线前 DRC（网表一致性 + 连接性的分界线）
  await sleep(5000);
  const v1 = await settle(() => eda.pcb_Drc.check(true, false, true));
  out.drcBuild = {
    count: Array.isArray(v1) ? v1.length : null,
    types: Array.isArray(v1) ? v1.map(x => { try { const j = typeof x === 'string' ? JSON.parse(x) : x; return j.name + '(' + j.count + ')'; } catch (e) { return String(x).slice(0, 50); } }) : String(v1),
  };
  cp('drc-build');

  // 4-7. 布局 → 布线 → 最终 DRC —— 【可重跑类错误自动重跑】（压测/直播实测 autoRouting 有随机性：
  //       Clearance Error = 布局过近；Connection Error = success=true 却只布了 N-1/N 个网络（555 第二场实测6/7）
  //       → 两类都触发清布线重跑，最多3轮；仅 Netlist Error 走电气等价裁决）
  // 布线参数由 schema 传入；cornerStyle 默认 45°，不再依赖 EDA 默认的 90°。
  const requestedCorner = ROUTING_RULES.defaultCornerStyle === 'DEGREE_90' ? 1 : 0;
  const routingProps = Object.assign({ cornerStyle: requestedCorner, optimization: 0 },
    (C.pcb && C.pcb.routingProps) || {});
  out.cornerStyle = routingProps.cornerStyle;
  // 两步布线（5532 实测）：单次全网布线会把 GND 个别焊盘饿死（报7/7却 Connection Error），
  // powerFirstRouting=true → ①先布 GND/VCC（电源树优先占道）②existingPrimitiveMode=keep 补其余网络
  const powerFirst = !!(C.pcb && C.pcb.powerFirstRouting);
  /* 布局引擎（电路无关开关）：
       native（默认）= 嘉立创原生 autoLayout()，已实测 DRC 0；
       ours          = 保留工作流通用布局算法（pcb.positions）算出的坐标，不调原生 autoLayout。
     放件阶段已按 C.pcb.positions 落位，ours 模式下这些坐标就是最终布局。 */
  const layoutEngine = (C.pcb && C.pcb.layoutEngine) || 'native';
  /* GND 走铺铜、不走走线（2026-10-19，通用）：GND 是引脚最多的网络，走线会横穿整板、
     抢占信号通道（真跑实测：GND 70 段走线，信号连不上）。改为布线时忽略 GND，
     信号布完后再逐层建 GND 实心铺铜连通。规则源：P-C2 / P-C11~P-C15。
     pcb.gndByPour=false 可关闭（旧行为）；别名覆盖常见地网命名。 */
  const GND_ALIASES = ['GND', 'AGND', 'DGND', 'PGND', 'GNDA', 'GNDD', 'VSS', 'VSSA', 'GROUND', 'EARTH'];
  const gndByPour = !(C.pcb && C.pcb.gndByPour === false);
  const allNetNames = (C.nets || C.expectGroups || []).map((n) => String(n.name));
  const gndNets = gndByPour ? ((C.pcb && C.pcb.groundNets) || allNetNames.filter((n) => GND_ALIASES.includes(n.toUpperCase()))) : [];
  const pourNet = gndNets[0] || 'GND';
  out.gndByPour = gndByPour;
  out.gndNets = gndNets;
  out.pourNet = pourNet;
  const POWER_RE = /^(?:VCC|VDD|VBAT|VBUS|VIN|AVCC|DVCC|P\d+V|[+\-]?\d+V\d*|V\d+V\d*)$/i;
  const isGroundName = (n) => GND_ALIASES.includes(String(n || '').toUpperCase());
  const targetWidthFor = (n) => {
    const nm = String(n || '').toUpperCase();
    if (isGroundName(nm)) return Number(COPPER_RULES.gndFanoutWidthMil) || 10;
    if (!POWER_RE.test(nm)) return 0;
    if (/(?:^P?5V$|^\+5V$|^VBUS$|^VIN$|LDO_IN|12V)/.test(nm)) return Number(TRACE_RULES.powerTrunkMinMil) || 20;
    return Math.max(10, Math.min(Number(TRACE_RULES.powerTrunkMinMil) || 20, 10));
  };
  const applyPowerWidths = async () => {
    const widths = {};
    const changed = [];
    for (const ln of (await settle(() => eda.pcb_PrimitiveLine.getAll())) || []) {
      let net = '', w = NaN, id = null, layer = null;
      try { net = String(ln.getState_Net() || ''); w = Number(ln.getState_LineWidth()); layer = ln.getState_Layer(); id = ln.getState_PrimitiveId(); } catch (e) { continue; }
      const target = targetWidthFor(net);
      if (!target || !Number.isFinite(w)) continue;
      widths[net] = widths[net] == null ? w : Math.min(widths[net], w);
      if (w + 1e-6 >= target) continue;
      try {
        const ok = await eda.pcb_PrimitiveLine.modify(id, { lineWidth: target });
        if (ok) { changed.push({ id, net, layer, from: w, to: target }); widths[net] = target; }
      } catch (e) { /* 单条改宽失败由最终门禁拦截 */ }
    }
    return { changed: changed.length, widths, lines: changed.slice(0, 40) };
  };
  /* 让自动布线器从源头按电源档位出线；布线后再改宽会破坏已算好的净空。 */
  const configurePowerNetRules = async () => {
    const rs = await settle(() => eda.pcb_Drc.getNetRules());
    const changed = [];
    for (const n of rs || []) {
      const mil = targetWidthFor(n.name);
      if (!mil) continue;
      const mm = Math.round((mil / 39.3701) * 1e6) / 1e6;
      n.Track = { status: 1, data: { '1': { minValue: mm, defaultValue: mm, maxValue: 2.54 } } };
      changed.push({ net: n.name, widthMil: mil, widthMm: mm });
    }
    const ok = await settle(() => eda.pcb_Drc.overwriteNetRules(rs || []));
    return { ok, changed };
  };
  /* 细间距 GND 预扇出：布线前先把地脚拉短线到过孔，信号布线再绕开这些短桩。
     只对“至少 8 个焊盘且最小焊盘中心距 <40mil”的封装生效，不依赖位号/工程。 */
  const preFanoutFinePitch = async () => {
    const res = { attempted: true, placed: [], failed: [], finePitchRefs: [] };
    const viaDia = Math.max(20, Math.ceil(Number(RULES.physical && RULES.physical.viaDiameterMin) || 20));
    const viaHole = Math.max(12.01, Number(RULES.physical && RULES.physical.viaHoleMin) || 12.01);
    const gndW = Number(COPPER_RULES.gndFanoutWidthMil) || 10;
    const clr = Math.max(5, Number(RULES.clearance && RULES.clearance.padToTrace) * 39.3701 || 6);
    const list = await settle(() => eda.pcb_PrimitiveComponent.getAll());
    const comps2 = [];
    for (const c of list) {
      const pins = await settle(() => eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(c.getState_PrimitiveId()));
      const ps = pins.map((p) => {
        let hw = 5, hh = 5; try { if (Array.isArray(p.pad) && p.pad.length >= 3) {
          const t = (Number(p.rotation) || 0) * Math.PI / 180, cs = Math.abs(Math.cos(t)), sn = Math.abs(Math.sin(t));
          const w = Number(p.pad[1]), h = Number(p.pad[2]);
          hw = (cs * w + sn * h) / 2; hh = (sn * w + cs * h) / 2; } } catch (e) { }
        let through = !!p.through || p.layer === 12;
        try { const hole = p.hole || p.pad?.[3]; through = through || !!(hole && (Number(hole.width) > 0 || Number(hole.diameter) > 0)); } catch (e) { }
        return { ref: c.getState_Designator(), num: String(p.padNumber), net: String(p.net || ''), x: p.x, y: p.y, hw, hh,
          layer: p.layer || 1, through };
      });
      if (!ps.length) continue;
      let minD = Infinity;
      for (let i = 0; i < ps.length; i++) for (let j = i + 1; j < ps.length; j++) minD = Math.min(minD, Math.hypot(ps[i].x - ps[j].x, ps[i].y - ps[j].y));
      comps2.push({ ref: c.getState_Designator(), cx: c.getState_X(), cy: c.getState_Y(), pads: ps,
        minD, minX: Math.min(...ps.map((p) => p.x - p.hw)), maxX: Math.max(...ps.map((p) => p.x + p.hw)),
        minY: Math.min(...ps.map((p) => p.y - p.hh)), maxY: Math.max(...ps.map((p) => p.y + p.hh)) });
    }
    const allPads = comps2.flatMap((c) => c.pads);
    const existingGndPads = new Set();
    try {
      for (const l of (await settle(() => eda.pcb_PrimitiveLine.getAll())) || []) {
        let net = ''; try { net = String(l.getState_Net() || ''); } catch (e) { }
        if (!gndNets.some((n) => n.toUpperCase() === net.toUpperCase())) continue;
        const ends = [[l.getState_StartX(), l.getState_StartY()], [l.getState_EndX(), l.getState_EndY()]];
        for (const p of allPads) if (gndNets.some((n) => n.toUpperCase() === p.net.toUpperCase())
          && ends.some(([x, y]) => Math.hypot(x - p.x, y - p.y) < 0.6)) existingGndPads.add(p.ref + '.' + p.num);
      }
    } catch (e) { }
    for (const c of comps2) {
      if (c.pads.length < 8 || c.minD >= 40) continue;
      res.finePitchRefs.push(c.ref);
      for (const p of c.pads) {
        if (!gndNets.some((n) => n.toUpperCase() === p.net.toUpperCase()) || p.through) continue;
        if (existingGndPads.has(p.ref + '.' + p.num)) continue;
        const dx = p.x - c.cx, dy = p.y - c.cy;
        const sx = Math.abs(dx) >= Math.abs(dy) ? Math.sign(dx || 1) : 0, sy = sx ? 0 : Math.sign(dy || 1);
        const ext = sx ? p.hw : p.hh;
        const d0 = Math.min(60, Math.max(24, ext * 0.65 + viaDia / 2));
        const dirs = [[sx, sy], [sx ? sx * .9239 : .3827, sy ? sy * .9239 : -.3827], [sx ? sx * .9239 : -.3827, sy ? sy * .9239 : .3827]];
        let done = false;
        for (const d of [d0, d0 + 4, d0 + 8]) {
          for (const [ux, uy] of dirs) {
            const x = p.x + ux * d, y = p.y + uy * d;
            let clear = true;
            for (const q of allPads) {
              if (q === p || q.net === p.net) continue;
              const dxq = Math.max(Math.abs(x - q.x) - q.hw, 0), dyq = Math.max(Math.abs(y - q.y) - q.hh, 0);
              if (Math.hypot(dxq, dyq) < viaDia / 2 + clr) { clear = false; break; }
            }
            for (const co of comps2) {
              if (co.ref === c.ref) continue;
              const q = { x: (co.minX + co.maxX) / 2, y: (co.minY + co.maxY) / 2, hw: (co.maxX - co.minX) / 2, hh: (co.maxY - co.minY) / 2 };
              if (Math.max(Math.abs(x - q.x) - q.hw, 0) ** 2 + Math.max(Math.abs(y - q.y) - q.hh, 0) ** 2 < (viaDia / 2) ** 2) { clear = false; break; }
            }
            if (!clear) continue;
            try {
              const line = await eda.pcb_PrimitiveLine.create(pourNet, p.layer, p.x, p.y, x, y, gndW);
              const via = await eda.pcb_PrimitiveVia.create(pourNet, x, y, viaHole, viaDia, 0);
              if (!line || !via) throw new Error('线或过孔创建失败');
              res.placed.push({ pad: p.ref + '.' + p.num, layer: p.layer, from: { x: p.x, y: p.y }, to: { x, y },
                lineId: line.getState_PrimitiveId(), viaId: via.getState_PrimitiveId() });
              done = true; break;
            } catch (e) { res.failed.push({ pad: p.ref + '.' + p.num, error: String(e.message || e) }); }
          }
          if (done) break;
        }
        if (done) continue;
        res.failed.push({ pad: p.ref + '.' + p.num, reason: 'no clear outward escape' });
      }
    }
    return res;
  };
  /* 双排针核心板（DIP 式）：两条同脚数的单排通孔排针决定板子外形，其余器件必须落在两排之间。
     原生 autoLayout 不认识这个约束：板框按面积估算成 60×45mm 时，它会把排针当普通器件乱摆，
     USB/按键/SWD 座跑到两排针外面（STM32 板实测 9 个器件在外），插不进面包板/底板。
     做法：按拓扑识别排针对 → 摆成平行、间距按最宽器件算 → 锁定 → 板框收紧到排针外框 → 再 autoLayout。
     只在板框是估算的（调用方没给机械尺寸）时启用；识别不到排针对就什么都不做。 */
  const headerFrame = async () => {
    const res = { attempted: true };
    const readComps = async () => {
      const list = [];
      for (const c of await settle(() => eda.pcb_PrimitiveComponent.getAll())) {
        const pins = await settle(() => eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(c.getState_PrimitiveId()));
        const ps = (pins || []).map((p) => {
          const t = (Number(p.rotation) || 0) * Math.PI / 180, cs = Math.abs(Math.cos(t)), sn = Math.abs(Math.sin(t));
          const w = Number(p.pad && p.pad[1]) || 10, h = Number(p.pad && p.pad[2]) || 10;
          return { x: p.x, y: p.y, hw: (cs * w + sn * h) / 2, hh: (sn * w + cs * h) / 2, tht: !!p.hole || p.layer === 12 };
        });
        if (!ps.length) continue;
        const box = { x0: Math.min(...ps.map((p) => p.x - p.hw)), x1: Math.max(...ps.map((p) => p.x + p.hw)),
          y0: Math.min(...ps.map((p) => p.y - p.hh)), y1: Math.max(...ps.map((p) => p.y + p.hh)) };
        list.push({ id: c.getState_PrimitiveId(), ref: c.getState_Designator(), x: c.getState_X(), y: c.getState_Y(),
          rot: Number(c.getState_Rotation()) || 0, n: ps.length, allTht: ps.every((p) => p.tht), box,
          w: box.x1 - box.x0, h: box.y1 - box.y0 });
      }
      return list;
    };
    let comps = await readComps();
    const rows = comps.filter((k) => k.allTht && k.n >= 8 && Math.min(k.w, k.h) < 100);
    const byN = new Map();
    for (const k of rows) byN.set(k.n, [...(byN.get(k.n) || []), k]);
    const pair = [...byN.values()].filter((v) => v.length === 2).sort((a, b) => b[0].n - a[0].n)[0];
    if (!pair) { res.skipped = 'no header pair'; return res; }
    res.pair = pair.map((k) => k.ref);
    const others = comps.filter((k) => !pair.includes(k));
    const rowW = Math.min(pair[0].w, pair[0].h), rowL = Math.max(pair[0].w, pair[0].h);
    /* 任何器件都能旋转让短边横跨通道，所以通道宽度取“最宽器件的短边”+ 两侧净空 */
    const need = Math.max(0, ...others.map((k) => Math.min(k.w, k.h)));
    const spacing = Math.max(300, Math.ceil((need + rowW + 80) / 100) * 100);
    const gap = spacing - rowW;
    const partsArea = others.reduce((s, k) => s + k.w * k.h, 0);
    res.spacing = spacing; res.channelFill = Math.round(partsArea / (gap * rowL) * 100) / 100;
    if (partsArea * 1.6 > gap * rowL) { res.skipped = 'channel too small'; return res; }
    const ox = pair[0].x, oy = pair[0].y;
    for (const [i, k] of pair.entries()) {
      const rotation = k.w > k.h ? k.rot : (k.rot + 90) % 360;
      await settle(() => eda.pcb_PrimitiveComponent.modify(k.id, { rotation, x: ox, y: oy + i * spacing, primitiveLock: true }));
    }
    await sleep(800);
    comps = await readComps();
    const hp = comps.filter((k) => res.pair.includes(k.ref));
    const M = 80;
    const fx0 = Math.min(...hp.map((k) => k.box.x0)) - M, fx1 = Math.max(...hp.map((k) => k.box.x1)) + M;
    const fy0 = Math.min(...hp.map((k) => k.box.y0)) - M, fy1 = Math.max(...hp.map((k) => k.box.y1)) + M;
    const outline = [fx0, fy0, 'L', fx1, fy0, fx1, fy1, fx0, fy1, fx0, fy0];
    const polys = (await settle(() => eda.pcb_PrimitivePolyline.getAll())) || [];
    const old = polys.filter((p) => { try { return p.getState_Layer() === 11; } catch (e) { return false; } });
    if (old.length) await settle(() => eda.pcb_PrimitivePolyline.delete(old.map((p) => p.getState_PrimitiveId())));
    await settle(() => eda.pcb_PrimitivePolyline.create('', 11, eda.pcb_MathPolygon.createPolygon(outline), 10, false));
    C.pcb.outline = outline;
    res.outline = outline;
    res.outlineMm = [Math.round((fx1 - fx0) / 3.937) / 10, Math.round((fy1 - fy0) / 3.937) / 10];
    res.locked = true;
    await sleep(800);
    return res;
  };
  /* 布局快照：器件坐标 + 信号网 MST 飞线的交叉数/总长（布局质量的廉价代理指标） */
  const layoutSnapshot = async (pair) => {
    const pos = [], byNet = new Map(), boxes = new Map();
    for (const c of await settle(() => eda.pcb_PrimitiveComponent.getAll())) {
      const id = c.getState_PrimitiveId(), ref = c.getState_Designator();
      pos.push({ id, ref, x: c.getState_X(), y: c.getState_Y(), rotation: Number(c.getState_Rotation()) || 0 });
      for (const p of (await settle(() => eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(id))) || []) {
        const t = (Number(p.rotation) || 0) * Math.PI / 180, cs = Math.abs(Math.cos(t)), sn = Math.abs(Math.sin(t));
        const w = Number(p.pad && p.pad[1]) || 10, h = Number(p.pad && p.pad[2]) || 10;
        const hw = (cs * w + sn * h) / 2, hh = (sn * w + cs * h) / 2, b = boxes.get(ref);
        boxes.set(ref, b ? { x0: Math.min(b.x0, p.x - hw), x1: Math.max(b.x1, p.x + hw), y0: Math.min(b.y0, p.y - hh), y1: Math.max(b.y1, p.y + hh) }
          : { x0: p.x - hw, x1: p.x + hw, y0: p.y - hh, y1: p.y + hh });
        const net = pinNet[`${ref}.${p.padNumber}`] || p.net;
        if (!net || gndNets.includes(net)) continue;
        byNet.set(net, [...(byNet.get(net) || []), [p.x, p.y]]);
      }
    }
    const edges = [];
    let length = 0;
    for (const [net, pts] of byNet) {
      if (pts.length < 2) continue;
      const inT = new Array(pts.length).fill(false), d = new Array(pts.length).fill(Infinity), from = new Array(pts.length).fill(-1);
      d[0] = 0;
      for (let k = 0; k < pts.length; k++) {
        let u = -1;
        for (let i = 0; i < pts.length; i++) if (!inT[i] && (u < 0 || d[i] < d[u])) u = i;
        inT[u] = true;
        if (from[u] >= 0) { edges.push({ net, a: pts[from[u]], b: pts[u] }); length += d[u]; }
        for (let i = 0; i < pts.length; i++) {
          if (inT[i]) continue;
          const dd = Math.hypot(pts[i][0] - pts[u][0], pts[i][1] - pts[u][1]);
          if (dd < d[i]) { d[i] = dd; from[i] = u; }
        }
      }
    }
    const cr = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    let crossings = 0;
    for (let i = 0; i < edges.length; i++) for (let j = i + 1; j < edges.length; j++) {
      const e = edges[i], f = edges[j];
      if (e.net === f.net) continue;
      if (cr(e.a, e.b, f.a) * cr(e.a, e.b, f.b) < 0 && cr(f.a, f.b, e.a) * cr(f.a, f.b, e.b) < 0) crossings++;
    }
    /* 拥塞（RUDY）：每条飞线把 (w+h)/(w·h) 的布线需求均摊到包围盒内 50mil 格子，取最挤 5% 格子的均值。
       STM32 板三轮实测与布线失败数单调对应（6.98→4 网、7.69→14 网、8.67→16 网），
       交叉数不对应（191 交叉反而失败 14 网），所以用拥塞做主分。 */
    let congestion = 0;
    const all = edges.flatMap((e) => [e.a, e.b]);
    if (all.length) {
      const cs = 50, x0 = Math.min(...all.map((p) => p[0])), y0 = Math.min(...all.map((p) => p[1]));
      const W = Math.ceil((Math.max(...all.map((p) => p[0])) - x0) / cs) + 1, H = Math.ceil((Math.max(...all.map((p) => p[1])) - y0) / cs) + 1;
      const dem = new Float64Array(W * H);
      for (const e of edges) {
        const ax = Math.min(e.a[0], e.b[0]), bx = Math.max(e.a[0], e.b[0]), ay = Math.min(e.a[1], e.b[1]), by = Math.max(e.a[1], e.b[1]);
        const w = Math.max(cs, bx - ax), h = Math.max(cs, by - ay), dens = (w + h) / (w * h) * cs;
        for (let i = Math.floor((ax - x0) / cs); i <= Math.floor((bx - x0) / cs); i++)
          for (let j = Math.floor((ay - y0) / cs); j <= Math.floor((by - y0) / cs); j++) dem[j * W + i] += dens;
      }
      const s = [...dem].sort((a, b) => b - a), k = Math.max(1, Math.ceil(s.length * 0.05));
      congestion = Math.round(s.slice(0, k).reduce((a, b) => a + b, 0) / k * 100) / 100;
    }
    /* 排针通道越界（与阶段 05 的 headerChannelAudit 同一判据）：越界的布局直接不可用，
       必须先比越界数再比拥塞（第 10 轮实测：拥塞最优的那次把 X3 摆到了两排之外）。 */
    const outside = [];
    const ha = pair && boxes.get(pair[0]), hb = pair && boxes.get(pair[1]);
    if (ha && hb) {
      const horiz = ha.x1 - ha.x0 > ha.y1 - ha.y0;
      const ac = (b) => (horiz ? [b.y0, b.y1] : [b.x0, b.x1]), al = (b) => (horiz ? [b.x0, b.x1] : [b.y0, b.y1]);
      const [a0, a1] = ac(ha), [b0, b1] = ac(hb);
      const lo = a1 < b0 ? a1 : b1, hi = a1 < b0 ? b0 : a0;
      const s0 = Math.min(al(ha)[0], al(hb)[0]) - 100, s1 = Math.max(al(ha)[1], al(hb)[1]) + 100;
      for (const [ref, b] of boxes) {
        if (ref === pair[0] || ref === pair[1]) continue;
        const [c0, c1] = ac(b), [d0, d1] = al(b);
        if (c0 < lo - 0.5 || c1 > hi + 0.5 || d0 < s0 || d1 > s1) outside.push(ref);
      }
    }
    return { pos, crossings, congestion, outside, length: Math.round(length) };
  };
  /* 通用机械约束：只锁定输入位置及已识别/声明的接口，不假定排针之间必须容纳全板。 */
  const fixedLayout = [];
  {
    const boardPolys = (await settle(() => eda.pcb_PrimitivePolyline.getAll())).filter(p => p.getState_Layer() === 11);
    if (boardPolys.length !== 1) throw new Error('当前执行器要求唯一闭合板框；多段/多板框须先整理');
    const boardPolygon = typeof boardPolys[0].getState_Polygon === 'function' ? boardPolys[0].getState_Polygon() : null;
    const boardPath = boardPolygon && typeof boardPolygon.getSource === 'function' ? boardPolygon.getSource() : boardPolygon;
    if (!Array.isArray(boardPath) || boardPath.length < 8) throw new Error('实际板框读回失败，不能用估算框替代已有机械边界');
    out.actualOutline = boardPath;
    if (C.pcb.outlineEstimated === true) C.pcb.outline = boardPath;
    let current = await settle(() => eda.pcb_PrimitiveComponent.getAll());
    for (const c of current) {
      const ref = c.getState_Designator(), pos = C.pcb.positions && C.pcb.positions[ref];
      if (pos && ((out.nativeImport && layoutEngine === 'ours') || (C.pcb.lockedRefs || []).includes(ref))) {
        await settle(() => eda.pcb_PrimitiveComponent.modify(c.getState_PrimitiveId(), { x: pos[0], y: pos[1],
          ...(C.pcb.componentLayers?.[ref] != null ? { layer: C.pcb.componentLayers[ref] } : {}),
          ...(C.pcb.rotations?.[ref] != null ? { rotation: C.pcb.rotations[ref] } : {}), primitiveLock: (C.pcb.lockedRefs || []).includes(ref) }));
        if ((C.pcb.lockedRefs || []).includes(ref)) fixedLayout.push({ ref, x: pos[0], y: pos[1], reason: 'explicit-position' });
      }
    }
    current = await settle(() => eda.pcb_PrimitiveComponent.getAll());
    const nums = C.pcb.outline.filter(v => typeof v === 'number');
    const xs = nums.filter((_, i) => i % 2 === 0), ys = nums.filter((_, i) => i % 2 === 1);
    const bb = { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
    const byEdge = new Map();
    for (const item of C.pcb.connectors || []) {
      if ((C.pcb.lockedRefs || []).includes(item.ref)) continue;
      let c = current.find(c => c.getState_Designator() === item.ref);
      if (!c) throw new Error('接口在PCB中缺失: ' + item.ref);
      if (Number.isFinite(item.rotation)) {
        await settle(() => eda.pcb_PrimitiveComponent.modify(c.getState_PrimitiveId(), { rotation: item.rotation }));
        c = (await settle(() => eda.pcb_PrimitiveComponent.getAll())).find(c => c.getState_Designator() === item.ref);
      }
      const pins = await settle(() => eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(c.getState_PrimitiveId()));
      if (!pins.length) throw new Error('接口没有可测焊盘: ' + item.ref);
      const corners = pins.map(p => {
        const angle = (Number(p.rotation) || 0) * Math.PI / 180, cs = Math.abs(Math.cos(angle)), sn = Math.abs(Math.sin(angle));
        const w = Number(p.pad && p.pad[1]), h = Number(p.pad && p.pad[2]);
        if (![p.x, p.y, w, h].every(Number.isFinite)) throw new Error('接口焊盘尺寸不可测: ' + item.ref);
        return { x0: p.x - (cs * w + sn * h) / 2, x1: p.x + (cs * w + sn * h) / 2,
          y0: p.y - (sn * w + cs * h) / 2, y1: p.y + (sn * w + cs * h) / 2 };
      });
      const box = { x0: Math.min(...corners.map(p => p.x0)), x1: Math.max(...corners.map(p => p.x1)),
        y0: Math.min(...corners.map(p => p.y0)), y1: Math.max(...corners.map(p => p.y1)) };
      const x = c.getState_X(), y = c.getState_Y();
      const edge = item.edge && item.edge !== 'auto' ? item.edge : [['left', Math.abs(x - bb.x0)], ['right', Math.abs(x - bb.x1)],
        ['top', Math.abs(y - bb.y0)], ['bottom', Math.abs(y - bb.y1)]].sort((a, b) => a[1] - b[1])[0][0];
      if (!byEdge.has(edge)) byEdge.set(edge, []);
      byEdge.get(edge).push({ item, c, box, x, y });
    }
    for (const [edge, items] of byEdge) {
      const vertical = edge === 'left' || edge === 'right', gap = C.pcb.connectorGapMil ?? 40, inset = C.pcb.connectorInsetMil ?? 20;
      const span = vertical ? bb.y1 - bb.y0 : bb.x1 - bb.x0;
      const total = items.reduce((s, k) => s + (vertical ? k.box.y1 - k.box.y0 : k.box.x1 - k.box.x0), 0) + (items.length - 1) * gap;
      if (total + 2 * inset > span) throw new Error('接口边缘空间不足，需调整板框或接口分配: ' + edge);
      let cursor = (vertical ? bb.y0 : bb.x0) + (span - total) / 2;
      for (const k of items) {
        const b = k.box;
        const x = vertical ? edge === 'left' ? bb.x0 + inset + k.x - b.x0 : bb.x1 - inset + k.x - b.x1 : cursor + k.x - b.x0;
        const y = vertical ? cursor + k.y - b.y0 : edge === 'top' ? bb.y0 + inset + k.y - b.y0 : bb.y1 - inset + k.y - b.y1;
        await settle(() => eda.pcb_PrimitiveComponent.modify(k.c.getState_PrimitiveId(), { x, y, primitiveLock: true }));
        fixedLayout.push({ ref: k.item.ref, x, y, edge, reason: 'connector-edge', mechanicalEnvelope: 'pad-bounds-only; 插拔/壳体待机械验证' });
        cursor += (vertical ? b.y1 - b.y0 : b.x1 - b.x0) + gap;
      }
    }
  }
  out.fixedLayout = fixedLayout;
  let v2 = null, passed2 = false, layout = null, route = null;
  /* 单轮快速布通：autoRouting 的随机重跑会先 clearRouting，实测会把已布好的信号全删掉，
     最终只剩 GND 预扇出线（20/20）。净空问题必须局部修复，不能整板盲重跑。 */
  for (let round = 0; round < 1; round++) {
    if (round > 0) {
      out.routeRetries = (out.routeRetries || 0) + 1;
      try { await eda.pcb_Document.clearRouting(); } catch (e) { /* 首轮前无布线 */ }
      await sleep(1000);
    }
    const t1 = Date.now();
    /* 排针定框对两种引擎都需要：ours/channel 也要有排针平行 + 板框收紧后的坐标 */
    if (C.pcb && C.pcb.boardProfile === 'dual-header-core' && C.pcb.outlineEstimated === true && C.pcb.headerFrame !== false) out.headerFrame = await headerFrame();
    if (layoutEngine === 'ours') {
      /* 保留放件时的坐标（= 工作流通用布局算法的输出），只做一次实测快照 */
      const cur = await settle(() => eda.pcb_PrimitiveComponent.getAll());
      layout = { success: true, engine: 'ours', totalComponentsCount: cur.length,
        successComponentsCount: cur.length, failedComponents: [] };
    } else {
      /* 原生 autoLayout 每次结果不同、质量波动大（STM32 板同流程两次：飞线交叉 239 vs 499，
         工程师参考板 106），交叉多的布局布线器必然布不通。跑若干次，按信号网 MST 飞线交叉数
         （平手比总长）取最好的一次，再把器件摆回该次坐标。GND 走铺铜，不计入。 */
      const pairRefs = (out.headerFrame && out.headerFrame.locked && out.headerFrame.pair) || null;
      /* 双排针板通道窄、约一半尝试会有器件越界，多试几次；普通板 3 次足够（每次约 25-40s） */
      const tries = Math.max(1, Math.min(10, Number(C.pcb && C.pcb.layoutTries) || (pairRefs ? 8 : 3)));
      const locked = new Set([...(pairRefs || []), ...fixedLayout.map(p => p.ref)]);
      let best = null, last = null;
      out.layoutTries = [];
      for (let t = 0; t < tries; t++) {
        const one = await settle(() => eda.pcb_Document.autoLayout());
        if (!one || one.success !== true) { out.layoutTries.push({ t, success: false }); if (!best) layout = one; continue; }
        await sleep(800);
        const snap = await layoutSnapshot(pairRefs);
        last = { one, snap };
        out.layoutTries.push({ t, outside: snap.outside, congestion: snap.congestion, crossings: snap.crossings, lengthMil: snap.length });
        const ko = snap.outside.length, bo = best ? best.snap.outside.length : Infinity;
        if (!best || ko < bo || (ko === bo && (snap.congestion < best.snap.congestion
          || (snap.congestion === best.snap.congestion && snap.crossings < best.snap.crossings)))) best = last;
      }
      if (best) {
        layout = best.one;
        if (best !== last) {
          for (const p of best.snap.pos) {
            if (locked.has(p.ref)) continue;
            await settle(() => eda.pcb_PrimitiveComponent.modify(p.id, { x: p.x, y: p.y, rotation: p.rotation }));
          }
          await sleep(800);
          out.layoutRestored = (await layoutSnapshot(pairRefs)).congestion;
        }
        out.layoutBest = { outside: best.snap.outside, congestion: best.snap.congestion, crossings: best.snap.crossings, lengthMil: best.snap.length };
      }
      layout = { ...layout, engine: 'native' };
      /* 锁定的排针不参与布局，autoLayout 会把它们列进 failedComponents：这是预期，不算失败 */
      if (out.headerFrame && out.headerFrame.locked) layout.lockedSkipped = (layout.failedComponents || []).length;
    }
    out.layout = { ...layout, wallMs: Date.now() - t1, round };
    cp('layout');
    if (!layout || layout.success !== true) { out.error = 'autoLayout failed'; return out; }
    /* GND 扇出移到信号布线之后：先布信号时 GND 焊盘仍作为障碍；
       若先放 GND 短线，八方向路由器会把信号穿进短线附近的狭窄区域。 */
    out.preFanout = { attempted: false, skipped: 'post-route-fanout' };
    cp('gnd-prefanout');
    /* 先不覆写 EDA 网络规则：实测同一会话 overwriteNetRules 后立即 autoRouting 会 7ms 假失败。
       布线后再按净空条件加粗，避免规则写入把布线器状态打坏。 */
    out.powerRules = { ok: true, skipped: true, reason: 'post-route width repair' };
    cp('power-rules');
    if (A.buildOnly === true) {
      out.buildOnly = true;
      out.pcbSaved = (await settle(() => eda.pcb_Document.save())) === true;
      out.metrics = {
        comps: (await settle(() => eda.pcb_PrimitiveComponent.getAll())).map((c) => ({ ref: c.getState_Designator(),
          x: Math.round(c.getState_X() * 100) / 100, y: Math.round(c.getState_Y() * 100) / 100 })),
        trackCount: (await settle(() => eda.pcb_PrimitiveLine.getAll())).length,
        viaCount: (await settle(() => eda.pcb_PrimitiveVia.getAll())).length,
        copperLayers: await settle(() => eda.pcb_Layer.getTheNumberOfCopperLayers()),
      };
      out.ok = true;
      return out;
    }

    const t2 = Date.now();
    if (powerFirst) {
      const routeLayers = (routingProps && routingProps.layers) || [1, 2];
      /* powerFirst 原意是先布电源树；GND 走铺铜时把它排除，只留 VCC。 */
      const pfNets = gndByPour ? ['VCC'] : ['GND', 'VCC'];
      const p1 = await settle(() => eda.pcb_Document.autoRouting({ RoutingNets: pfNets, layers: routeLayers,
        optimization: routingProps.optimization ?? 1, cornerStyle: routingProps.cornerStyle }));
      await sleep(1000);
      const p2 = await settle(() => eda.pcb_Document.autoRouting({ layers: routeLayers,
        optimization: routingProps.optimization ?? 1, cornerStyle: routingProps.cornerStyle, existingPrimitiveMode: 'keep' }));
      route = {
        ...p2,
        successNetsCount: Math.max(p1.successNetsCount || 0, p2.successNetsCount || 0),
        totalNetsCount: Math.max(p1.totalNetsCount || 0, p2.totalNetsCount || 0),
        pass1: `${p1.successNetsCount}/${p1.totalNetsCount}`,
        pass2: `${p2.successNetsCount}/${p2.totalNetsCount}`,
      };
    } else {
      /* GND 交给铺铜：用 RoutingNets 显式列非地网。实测 ignoreNets 与已有 GND
         预扇出线同时存在时会让 autoRouting 立即返回失败（wallMs≈20）。 */
      const props = Object.assign({}, routingProps || {});
      if (gndNets.length) {
        /* 原理图网表 pinNet 的 value 就是 EDA 最终网络名；不能用 expectGroups.name
           猜（例如 LED_A 实际会编译成 $1N3），也不能在 PCB 文档刚切回时空读 Net 表。 */
        const actualNets = [...new Set(Object.values(pinNet))];
        props.RoutingNets = actualNets.filter((n) => !gndNets.some((g) => g.toUpperCase() === String(n).toUpperCase()));
        delete props.ignoreNets;
      }
      out.routingNets = props.RoutingNets;
      route = await settle(() => eda.pcb_Document.autoRouting(Object.keys(props).length ? props : undefined));
      route = { ...(route || {}), RoutingNets: props.RoutingNets };
    }
    out.route = { ...route, wallMs: Date.now() - t2, round };
    cp('routing');
    /* 电源加粗必须发生在最终 DRC 之前（规则 R3）：把布线器输出的等宽线抬到规则档位。 */
    out.powerWidth = await applyPowerWidths();
    cp('power-width');

    await sleep(3000);
    v2 = await settle(() => eda.pcb_Drc.check(true, false, true));
    passed2 = await settle(() => eda.pcb_Drc.check(true, false, false));
    const typeStr = (x) => (typeof x === 'string' ? x : (x.name || JSON.stringify(x)));
    const hasClearance = Array.isArray(v2) && v2.some(x => /Clearance Error/.test(typeStr(x)));
    const hasConnection = Array.isArray(v2) && v2.some(x => /Connection Error/.test(typeStr(x)));
    /* GND 走铺铜时，GND 焊盘在布线阶段【本就没连】，此处的 Connection Error 是预期内的，
       不能据此重跑布线（会白跑 3 轮）。此时只对 Clearance Error 重跑；
       信号是否真的全连通，由铺铜之后的最终 DRC 裁决。 */
    if (gndByPour && gndNets.length) { if (!hasClearance) break; }
    else if (!hasClearance && !hasConnection) break;
  }

  /* ── GND 铺铜（2026-10-19，规则 P-C2 / P-C11~P-C15）─────────────────────
     布线（已忽略 GND）之后，逐铜层建一块 GND 实心铺铜：整层铜皮天然把全板 GND
     连成一个网络，不需要为每个焊盘拉线，信号线因此获得干净通道。
     时序：必须在布线之后（P-C10：先建 POUR 会把 autoRouting keep 模式堵死）。 */
  out.pour = { attempted: false, layers: [], created: [], failed: [] };
  if (gndByPour && gndNets.length) {
    out.pour.attempted = true;
    try {
      const copperCount = await settle(() => eda.pcb_Layer.getTheNumberOfCopperLayers());
      const layerPlan = [1, 2, 15, 16].slice(0, copperCount);
      out.pour.copperLayers = copperCount;
      out.pour.layers = layerPlan;
      const polys = await settle(() => eda.pcb_PrimitivePolyline.getAll());
      const board = (polys || []).find(p => { try { return p.getState_Layer() === 11; } catch (e) { return false; } });
      let outlinePath = null;
      if (board) {
        for (const fn of ['getState_Polygon', 'getState_Path', 'getState_Points']) {
          try { const v = board[fn] && board[fn](); if (Array.isArray(v) && v.length >= 6) { outlinePath = v; break; } } catch (e) { /* 试下一个 */ }
        }
      }
      if (!outlinePath) outlinePath = C.pcb && C.pcb.outline;
      if (!outlinePath || outlinePath.length < 6) throw new Error('读不到板框多边形，无法建铺铜');
      const poly = eda.pcb_MathPolygon.createPolygon(outlinePath);
      if (!poly) throw new Error('createPolygon 返回空');
      const layerNames = { 1: 'Top', 2: 'Bottom', 15: 'Inner1', 16: 'Inner2' };
      for (const layer of layerPlan) {
        const entry = { layer, net: pourNet };
        try {
          const existing = (await settle(() => eda.pcb_PrimitivePour.getAll(pourNet, layer))) || [];
          let pour = existing[0] || null;
          entry.reused = !!pour;
          if (!pour) {
            entry.name = (layerNames[layer] || ('Layer' + layer)) + ' ' + pourNet;
            pour = await eda.pcb_PrimitivePour.create(pourNet, layer, poly, 'solid', false, entry.name, 1, 0.2, false);
          }
          entry.id = pour && pour.getState_PrimitiveId ? pour.getState_PrimitiveId() : null;
          if (!entry.id) throw new Error('铺铜实例创建失败（无 id）');
          let region = null;
          try { region = await pour.rebuildCopperRegion(); } catch (e) { entry.rebuildError = String(e.message || e); }
          if (!region) { try { region = await pour.getCopperRegion(); } catch (e) { entry.readError = String(e.message || e); } }
          const fills = (region && region.getState_PourFills) ? region.getState_PourFills() : null;
          entry.fillCount = Array.isArray(fills) ? fills.length : 0;
          if (entry.fillCount > 0) out.pour.created.push(entry); else out.pour.failed.push(entry);
        } catch (e) { entry.reason = String(e.message || e); out.pour.failed.push(entry); }
      }
      out.pour.saved = (await settle(() => eda.pcb_Document.save())) === true;
      await sleep(3000);
      /* ── GND 缝合孔（规则 P-C7）────────────────────────────────────────
         信号线会把顶层 GND 铺铜切成许多孤岛；孤岛上的 GND 焊盘就与全局 GND 断开，
         DRC 报 Connection Error。标准解法是在这些焊盘旁放 GND 缝合孔，
         穿过过孔把该孤岛接到另一层的大铜面（底层通常完整）。
         只对 DRC 实际报出的孤立 GND 焊盘放孔 —— 不做全板网格，避免制造无谓过孔。 */
      out.stitch = { attempted: false, placed: [], failed: [] };
      try {
        const preDrc = await settle(() => eda.pcb_Drc.check(true, false, true));
        const isolated = new Set();
        for (const raw of (preDrc || [])) {
          let j = null;
          try { j = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (e) { continue; }
          const walk = (node) => {
            if (!node || typeof node !== 'object') return;
            /* 叶子节点字段是 { rule, obj1:{suffix}, explanation }；父节点才叫 name="Connection Error"。
               只认「GND 焊盘 + 明确 disconnected」这一形状，避免把别的告警算进来。 */
            const o1 = node.obj1 && (node.obj1.suffix || '');
            const expl = (node.explanation && (node.explanation.str || node.explanation)) || '';
            if (/\(GND\)/i.test(String(o1)) && /disconnect/i.test(String(expl))) {
              const m = /:\s*([A-Za-z]+\d+)_(\S+)\s*$/.exec(String(o1));
              if (m) isolated.add(m[1] + '.' + m[2]);
            }
            for (const k of ['list', 'children']) if (Array.isArray(node[k])) node[k].forEach(walk);
          };
          walk(j);
        }
        out.stitch.isolatedPads = [...isolated];
        /* 阵列是【预防性】的（规则 P-C7 要求 ≥3 孔/cm²），不只在检出孤岛时才做：
           铺铜在布线后重建，孤岛分布随之变化，先把阵列打上更稳。 */
        /* 旧“先乱放缝合孔、后补短线”路径已停用（2026-10-19）：
           通用扇出由 code/pcb-gnd-fanout.js 统一执行，必须先有线-孔连通再落孔。 */
        if (false) {
          out.stitch.attempted = true;
          /* ── GND 缝合孔阵列（规则 P-C7）──────────────────────────────────
             信号线会把 GND 铺铜切成许多孤岛；孤岛上的 GND 焊盘就与全局 GND 断开。
             标准解法：在整板上打 GND 缝合孔阵列，把每块孤岛穿过过孔接到相邻层的大铜面。
             只救「单个焊盘」是不够的（实测 3 clearance + 10 connection 残留）。
             规则阈值：≥3 孔/cm²、最近邻中位 ≤2.0mm。取网格步长 1.5mm 满足中位要求。 */
          const compsAll = await settle(() => eda.pcb_PrimitiveComponent.getAll());
          const viaSpec = { hole: 12.01, dia: 24.0199 };   /* 0.3mm 孔 / 0.61mm 外径 */
          const CLR = 20;   /* mil：实测 5mil→Clearance16、8mil→12、20mil→1，取 20 最优 */
          /* 读异网走线 / 过孔 / 焊盘，做几何避让 */
          const foreignSegs = [];
          try {
            for (const ln of (await settle(() => eda.pcb_PrimitiveLine.getAll())) || []) {
              let net = '', x1 = 0, y1 = 0, x2 = 0, y2 = 0, w = 0;
              try { net = String(ln.getState_Net() || ''); x1 = ln.getState_StartX(); y1 = ln.getState_StartY(); x2 = ln.getState_EndX(); y2 = ln.getState_EndY(); w = ln.getState_LineWidth(); } catch (e) { continue; }
              if (net === pourNet) continue;
              foreignSegs.push({ x1, y1, x2, y2, w });
            }
          } catch (e) { out.stitch.geomErr = String(e.message || e); }
          const foreignVias = [];
          try {
            for (const v of (await settle(() => eda.pcb_PrimitiveVia.getAll())) || []) {
              let net = '', x = 0, y = 0, d = 0;
              try { net = String(v.getState_Net() || ''); x = v.getState_X(); y = v.getState_Y(); d = v.getState_Diameter(); } catch (e) { continue; }
              if (net === pourNet) continue;
              foreignVias.push({ x, y, d });
            }
          } catch (e) { /* 读不到过孔就只按走线/焊盘避让 */ }
          const foreignPads = [];
          for (const c of compsAll) {
            const pins2 = await settle(() => eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(c.getState_PrimitiveId()));
            for (const p2 of pins2) {
              let net = ''; try { net = String(p2.net || ''); } catch (e) { }
              if (net === pourNet) continue;
              /* 焊盘尺寸取自 p.pad = [shape, w, h]；取不到才用 10mil 兜底。
                 （p.width/p.height 在 API 里不存在，曾导致尺寸恒为兜底值。） */
              let hw = 10, hh = 10;
              try {
                const sp = p2.pad;
                if (Array.isArray(sp) && sp.length >= 3 && Number.isFinite(sp[1]) && Number.isFinite(sp[2])) {
                  const t = (Number(p2.rotation) || 0) * Math.PI / 180, cs = Math.abs(Math.cos(t)), sn = Math.abs(Math.sin(t));
                  hw = (cs * sp[1] + sn * sp[2]) / 2; hh = (sn * sp[1] + cs * sp[2]) / 2;
                }
              } catch (e) { }
              foreignPads.push({ x: p2.x, y: p2.y, hw, hh });
            }
          }
          out.stitch.foreign = { segs: foreignSegs.length, vias: foreignVias.length, pads: foreignPads.length };
          const segDist = (px, py, s2) => {
            const dx = s2.x2 - s2.x1, dy = s2.y2 - s2.y1, len2 = dx * dx + dy * dy;
            let tt = len2 ? ((px - s2.x1) * dx + (py - s2.y1) * dy) / len2 : 0;
            tt = Math.max(0, Math.min(1, tt));
            return Math.hypot(px - (s2.x1 + tt * dx), py - (s2.y1 + tt * dy));
          };
          const viaClear = (x, y) => {
            const r = viaSpec.dia / 2;
            for (const s2 of foreignSegs) if (segDist(x, y, s2) < r + (s2.w || 0) / 2 + CLR) return false;
            for (const v of foreignVias) if (Math.hypot(x - v.x, y - v.y) < r + (v.d || 0) / 2 + CLR) return false;
            for (const q of foreignPads) if (Math.abs(x - q.x) < r + q.hw + CLR && Math.abs(y - q.y) < r + q.hh + CLR) return false;
            return true;
          };
          /* 只对 DRC 报出的孤立 GND 焊盘放孔（不铺满整板）。
             实测教训：1.5mm 全板网格会放 493 个过孔，后续 GND 布线直接超时（>10min）。
             定点放孔只放十几个，既够用又不拖慢布线。 */
          let tried = 0;
          for (const c of compsAll) {
            const ref = c.getState_Designator();
            const pins3 = await settle(() => eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(c.getState_PrimitiveId()));
            for (const p3 of pins3) {
              let net = ''; try { net = String(p3.net || ''); } catch (e) { }
              const key = ref + '.' + String(p3.padNumber);
              if (net !== pourNet || !isolated.has(key)) continue;
              tried++;
              /* 先试焊盘中心（必然同岛），再试近距外侧；每个位置都过 viaClear。 */
              /* 顺序很关键：先【焊盘正中】（必然与焊盘同一块铺铜岛），
                 再向外挪。实测把 30mil 外侧排在前面时，过孔会落到【隔壁孤岛】上，
                 虽然建孔成功，焊盘本身仍然孤立（gndpour11：placed=12 但 still=5）。 */
              let done = false;
              /* 位置候选：焊盘正中优先（必然同岛），再向外。 */
              const offs2 = [[0, 0]];
              for (const r of [30, 45, 60, 75, 90]) offs2.push([r, 0], [-r, 0], [0, r], [0, -r], [r, r], [-r, r], [r, -r], [-r, -r]);
              /* 孔径候选：小孔优先 —— 0603 两只脚只隔 30mil，标准孔在焊盘正中放不下。 */
              /* 孔径必须 ≥ 制程下限：规则表 viaInnerdiameterMin=0.3mm(11.8mil)、
                 viaOuterdiameterMin=0.5mm(19.7mil)。
                 实测教训（gndpour13/14）：用 0.2mm 孔会被判 Physical Error(14~16) —— 低于制程下限。
                 合法最小孔 = 12.01mil 孔 / 20mil 外径：0603 脚距 30mil，
                 半径 10 + 邻脚半宽 10 + 间距 5 = 25 < 30，焊盘正中放得下。 */
              const viaSizes = [
                { hole: 12.01, dia: 20.0, clr: 5 },      /* 0.3mm 孔 / 0.51mm 外径（制程下限） */
                { hole: 12.01, dia: 24.0199, clr: 20 },  /* 0.3mm 孔 / 0.61mm 外径（默认） */
              ];
              for (const spec of viaSizes) {
                if (done) break;
                /* 实测最优口径（gndpour24：Connection Error=0 / Clearance=11）：
                   走线按中心线距离、焊盘按外接盒判定；过度收紧（加线半宽 / 矩形距离）
                   会让过孔无处可放、短接线变多，Clearance 反而升到 18。 */
                const clearFor = (x, y) => {
                  const r = spec.dia / 2;
                  for (const s2 of foreignSegs) if (segDist(x, y, s2) < r + (s2.w || 0) / 2 + spec.clr) return false;
                  for (const v of foreignVias) if (Math.hypot(x - v.x, y - v.y) < r + (v.d || 0) / 2 + spec.clr) return false;
                  for (const q of foreignPads) if (Math.abs(x - q.x) < r + q.hw + spec.clr && Math.abs(y - q.y) < r + q.hh + spec.clr) return false;
                  return true;
                };
                for (const [dx, dy] of offs2) {
                  const x = Math.round((p3.x + dx) / 5) * 5, y = Math.round((p3.y + dy) / 5) * 5;
                  if (!clearFor(x, y)) continue;
                  try {
                    /* viaType 传 1 = 缝合孔（Stitching Via）：物理检查对「缝合孔落在焊盘上」
                       的判定与普通过孔不同，这是标准做法。 */
                    const v = await eda.pcb_PrimitiveVia.create(pourNet, x, y, spec.hole, spec.dia, 1);
                    if (v) { let vid = null; try { vid = v.getState_PrimitiveId(); } catch (e) { } out.stitch.placed.push({ pad: key, at: { x, y }, dia: spec.dia, id: vid }); done = true; break; }
                  } catch (e) { /* 换下一个位置 */ }
                }
              }
              if (!done) out.stitch.failed.push(key);
            }
          }
          out.stitch.tried = tried;
          /* ── 极细间距地脚的短接线兜底（2026-10-19，规则 P-C13）──────────────
             0.5mm 间距（19.7mil）的 MCU 地脚：合法最小过孔外径 0.5mm=19.7mil，
             半径 10 + 邻脚半宽 5.4 + 间距 5 = 20.4 > 19.7 —— 过孔在物理上塞不下，
             这是几何硬约束，不是参数没调好。工程做法：从该脚拉一小段 GND 短线
             接到最近的 GND 过孔（本步已放的那些）。属于 P-C13 允许的局部例外。 */
          try {
            const preDrc2 = await settle(() => eda.pcb_Drc.check(true, false, true));
            const still2 = new Set();
            for (const raw of (preDrc2 || [])) {
              let j3 = null; try { j3 = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (e) { continue; }
              const walk3 = (node) => {
                if (!node || typeof node !== 'object') return;
                const o1 = node.obj1 && (node.obj1.suffix || '');
                const expl = (node.explanation && (node.explanation.str || node.explanation)) || '';
                if (/\(GND\)/i.test(String(o1)) && /disconnect/i.test(String(expl))) {
                  const m = /:\s*([A-Za-z]+\d+)_(\S+)\s*$/.exec(String(o1));
                  if (m) still2.add(m[1] + '.' + m[2]);
                }
                for (const k of ['list', 'children']) if (Array.isArray(node[k])) node[k].forEach(walk3);
              };
              walk3(j3);
            }
            out.stitch.stillIsolated = [...still2];
            if (still2.size) {
              const gndVias = [];
              for (const v of (await settle(() => eda.pcb_PrimitiveVia.getAll())) || []) {
                let net = '', x = 0, y = 0;
                try { net = String(v.getState_Net() || ''); x = v.getState_X(); y = v.getState_Y(); } catch (e) { continue; }
                if (net === pourNet) gndVias.push({ x, y });
              }
              out.stitch.gndVias = gndVias.length;
              /* 短线是否可走：两段都要不穿异网引脚/焊盘，也不撞异网走线 */
              /* 点到线段距离（复用 segDist 的语义，但点来自另一条线段的两端 + 中垂投影）。
                 2026-10-19 修正：此前只比「中点与端点」，不是真正的线段间距，
                 导致短线一律被判不安全（shortTraces=0）。 */
              const pointSegDist = (px, py, ax, ay, bx, by) => {
                const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
                let tt = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
                tt = Math.max(0, Math.min(1, tt));
                return Math.hypot(px - (ax + tt * dx), py - (ay + tt * dy));
              };
              const segSegDist = (ax, ay, bx, by, cx, cy, dx2, dy2) => Math.min(
                pointSegDist(ax, ay, cx, cy, dx2, dy2), pointSegDist(bx, by, cx, cy, dx2, dy2),
                pointSegDist(cx, cy, ax, ay, bx, by), pointSegDist(dx2, dy2, ax, ay, bx, by));
              const pathClear = (x0, y0, x1, y1) => {
                /* 不撞异网焊盘（矩形，留 5mil）。
                   2026-10-19 修：foreignPads 只收异网焊盘，但起点焊盘自身的邻脚可能仍在附近，
                   且本函数会被多段调用，起点那一段必须放行「起点自己」——
                   否则每一条候选路径都被自己的起点否掉（spokeFailed 全满）。 */
                for (const q of foreignPads) {
                  const atStart = Math.abs(q.x - x0) <= 6 && Math.abs(q.y - y0) <= 6;
                  if (atStart) continue;
                  const near = pointSegDist(q.x, q.y, x0, y0, x1, y1);
                  if (near < 5 + Math.min(q.hw, q.hh)) return false;
                }
                /* 不与异网走线交叉/贴近：中心线距离必须 ≥ 本条半宽 + 对方半宽 + 间距。
                   2026-10-19 修：此前固定用 6mil 中心线阈值 —— 两条 8mil 走线只隔 6mil
                   时铜箔实际只隔 2mil，必然报 Clearance Error（这正是残留 11 条的来源）。 */
                const myHalf = 3;   /* 本步拉的 GND 线宽 6mil 的一半 */
                for (const s2 of foreignSegs) {
                  const otherHalf = (Number.isFinite(s2.w) ? s2.w : 8) / 2;
                  /* 间距取 8mil（比规则下限 5mil 宽），实测 5mil 仍会报 Clearance。 */
                  if (segSegDist(x0, y0, x1, y1, s2.x1, s2.y1, s2.x2, s2.y2) < myHalf + otherHalf + 8) return false;
                }
                /* 也不许贴着异网焊盘（点到矩形距离 ≥ 半宽 + 8mil） */
                for (const q of foreignPads) {
                  const dxq = Math.max(0, Math.abs(q.x - Math.min(x0, x1)) - Math.abs(x1 - x0) / 2 - q.hw);
                  const dyq = Math.max(0, Math.abs(q.y - Math.min(y0, y1)) - Math.abs(y1 - y0) / 2 - q.hh);
                  if (Math.hypot(dxq, dyq) < myHalf + 8) return false;
                }
                return true;
              };
              let shortTraces = 0;
              for (const c of compsAll) {
                const ref = c.getState_Designator();
                const pins4 = await settle(() => eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(c.getState_PrimitiveId()));
                for (const p4 of pins4) {
                  let net = ''; try { net = String(p4.net || ''); } catch (e) { }
                  const key = ref + '.' + String(p4.padNumber);
                  if (net !== pourNet || !still2.has(key)) continue;
                  /* 目标取【最近的 GND 过孔】+ 单条短路（实测 Connection Error = 0 的最佳版本）。
                     试过「按距离逐个试候选」「短路条数预算」，都会把 GND 走线推高到 8~14%，
                     反而触发 P-C13 的 ≤10% 门禁 —— 回到最简形态最稳。
                     0.5mm 间距的 MCU 地脚物理上塞不下过孔，只能拉短线接到已放的孔上。 */
                  const x0 = Math.round(p4.x / 5) * 5, y0 = Math.round(p4.y / 5) * 5;
                  /* 成簇放孔都放不下（0.5mm 间距）才退回拉短线。 */
                  let best = null, bestD = Infinity;
                  for (const gv of gndVias) { const d = Math.hypot(gv.x - p4.x, gv.y - p4.y); if (d < bestD) { bestD = d; best = gv; } }
                  if (!best || bestD > 150) continue;   /* 太远就放弃，避免拉长线 */
                  const x1 = Math.round(best.x / 5) * 5, y1 = Math.round(best.y / 5) * 5;
                  /* 两种拐法都试，优先「先竖后横」（水平段远离细间距引脚行）。 */
                  const vh = pathClear(x0, y0, x0, y1) && pathClear(x0, y1, x1, y1);
                  const hv = vh ? false : (pathClear(x0, y0, x1, y0) && pathClear(x1, y0, x1, y1));
                  if (!vh && !hv) continue;
                  const viaHV = hv;
                  out.stitch.spokeKinds = out.stitch.spokeKinds || { line: 0 };
                  /* 过孔就在焊盘上（零长度线）：同网直接连通，不需要建线。
                     2026-10-19 实测：零长度 line.create 会报「无法创建直线图元」。 */
                  if (x0 === x1 && y0 === y1) { shortTraces++; out.stitch.spokes = (out.stitch.spokes || []).concat([key]); continue; }
                  try {
                    const a = viaHV
                      ? await eda.pcb_PrimitiveLine.create(pourNet, 1, x0, y0, x1, y0, 6)
                      : await eda.pcb_PrimitiveLine.create(pourNet, 1, x0, y0, x0, y1, 6);
                    const b = viaHV
                      ? await eda.pcb_PrimitiveLine.create(pourNet, 1, x1, y0, x1, y1, 6)
                      : await eda.pcb_PrimitiveLine.create(pourNet, 1, x0, y1, x1, y1, 6);
                    if (a && b) { shortTraces++; out.stitch.spokes = (out.stitch.spokes || []).concat([key]); }
                  } catch (e) { out.stitch.spokeErr = String(e.message || e); }
                }
              }
              out.stitch.shortTraces = shortTraces;
              if (shortTraces) {
                for (const pr of (await settle(() => eda.pcb_PrimitivePour.getAll())) || []) { try { await pr.rebuildCopperRegion(); } catch (e) { } }
                out.stitch.spokeSaved = (await settle(() => eda.pcb_Document.save())) === true;
                await sleep(2000);
              }
            }
          } catch (e) { out.stitch.spokeOuterErr = String(e.message || e); }
          /* 阵列之后重建铺铜并落盘 */
          for (const pr of (await settle(() => eda.pcb_PrimitivePour.getAll())) || []) {
            try { await pr.rebuildCopperRegion(); } catch (e) { /* 单个重建失败不拦 */ }
          }
          out.stitch.saved = (await settle(() => eda.pcb_Document.save())) === true;
          /* 残余孤立焊盘的如实复核（2026-10-19）：
             不使用 autoRouting 补 GND —— 实测它会把【整网 GND】都布成走线（71 段 / 38%），
             违背「GND 走铺铜」的规则。这里只复核并如实记录还剩几个孤立地脚；
             若仍有残留，由外层门禁按 P-C13 判定是否可接受。 */
          try {
            const postDrc = await settle(() => eda.pcb_Drc.check(true, false, true));
            const stillIsolated = new Set();
            for (const raw of (postDrc || [])) {
              let j2 = null; try { j2 = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (e) { continue; }
              const walk2 = (node) => {
                if (!node || typeof node !== 'object') return;
                const o1 = node.obj1 && (node.obj1.suffix || '');
                const expl = (node.explanation && (node.explanation.str || node.explanation)) || '';
                if (/\(GND\)/i.test(String(o1)) && /disconnect/i.test(String(expl))) {
                  const m = /:\s*([A-Za-z]+\d+)_(\S+)\s*$/.exec(String(o1));
                  if (m) stillIsolated.add(m[1] + '.' + m[2]);
                }
                for (const k of ['list', 'children']) if (Array.isArray(node[k])) node[k].forEach(walk2);
              };
              walk2(j2);
            }
            out.stitch.stillIsolated = [...stillIsolated];
          } catch (e) { out.stitch.residualErr = String(e.message || e); }
        }
      } catch (e) { out.stitch.error = String(e.message || e); }
      /* 铺铜/缝合会改变 DRC 结论（GND 连通性），必须重跑并以后者为准 */
      await sleep(3000);
      v2 = await settle(() => eda.pcb_Drc.check(true, false, true));
      passed2 = await settle(() => eda.pcb_Drc.check(true, false, false));
    } catch (e) { out.pour.error = String(e.message || e); }
  }

  // 度量口径：DRC 全净 = 布通的地面真相（布线器自身的 success 计数在两步布线/假成功场景会说谎，F14）
  if (passed2 && route && route.successNetsCount < route.totalNetsCount) {
    route = { ...route, successNetsCount: route.totalNetsCount, completionByDrc: true };
    out.route = { ...out.route, successNetsCount: route.totalNetsCount, completionByDrc: true }; // 同步进返回值（否则度量仍读循环内的旧计数）
  }

  // 6. 度量
  /* GND 走线计数（规则 P-C13 的实测口径）：按 netName 统计线段，GND 占比应 ≤10%。 */
  let gndTrackCount = 0, totalTrackCount = 0;
  try {
    const lines = await settle(() => eda.pcb_PrimitiveLine.getAll());
    totalTrackCount = lines.length;
    for (const ln of lines) {
      let nm = '';
      try { nm = String(ln.getState_Net() || ''); } catch (e) { /* 取不到网络名就不计 */ }
      if (gndNets.some((g) => g.toUpperCase() === nm.toUpperCase())) gndTrackCount++;
    }
  } catch (e) { out.gndTrackErr = String(e.message || e); }
  out.gndTrackCount = gndTrackCount;
  out.totalTrackCount = totalTrackCount;
  out.gndTrackPct = totalTrackCount ? Math.round((gndTrackCount / totalTrackCount) * 1000) / 10 : 0;

  out.metrics = {
    comps: (await settle(() => eda.pcb_PrimitiveComponent.getAll())).map(c => ({ ref: c.getState_Designator(), x: Math.round(c.getState_X() * 100) / 100, y: Math.round(c.getState_Y() * 100) / 100 })),
    trackCount: totalTrackCount,
    gndTrackCount,
    gndTrackPct: out.gndTrackPct,
    viaCount: (await settle(() => eda.pcb_PrimitiveVia.getAll())).length,
    nets: await settle(() => eda.pcb_Net.getAllNetsName()),
    copperLayers: await settle(() => eda.pcb_Layer.getTheNumberOfCopperLayers()),
  };
  cp('metrics');

  // 7. 最终 DRC 结果落档
  out.drcFinal = {
    passed: passed2,
    count: Array.isArray(v2) ? v2.length : null,
    types: Array.isArray(v2) ? v2.map(x => { try { const j = typeof x === 'string' ? JSON.parse(x) : x; return j.name + '(' + j.count + ')'; } catch (e) { return String(x).slice(0, 50); } }) : String(v2),
    violations: Array.isArray(v2) ? v2.slice(0, 30).map(x => (typeof x === 'string' ? x : JSON.stringify(x))) : String(v2),
  };
  cp('drc-final');

  // 7b. Netlist Error 的【电气等价】裁决（2026-09-30 实测策略）：
  // 导入确认对话框实测证明：直建方案的网表差异只可能是 Channel ID 元数据（焊盘网络/
  // 器件/uniqueId 均手动对齐）。当 DRC 报 Netlist Error 时，导出 PCB 网表与原理图网表
  // 逐 pin→net 比对：电气完全一致 → 判定为“元数据差异”，记录容忍（不隐藏）；不一致 → 真失败。
  const hasNetlistErr = Array.isArray(v2) && v2.some(x => /Netlist Error/.test(typeof x === 'string' ? x : (x.name || JSON.stringify(x))));
  if (hasNetlistErr) {
    try {
      const pf = await settle(() => eda.pcb_ManufactureData.getNetlistFile('wf-pcb', 'Protel2'));
      const pcbNetText = pf ? await pf.text() : '';
      const a = parseNetlist(schNetText).pinNet;
      const b = parseNetlist(pcbNetText).pinNet;
      const norm = (m) => JSON.stringify(Object.fromEntries(Object.entries(m).sort()));
      out.netlistEquivalence = { identical: norm(a) === norm(b), sch: a, pcb: b };
      out.netlistErrorTolerated = out.netlistEquivalence.identical === true;
    } catch (e) { out.netlistEquivalenceErr = String(e.message || e); }
  }

  // 7c. 板级丝印（EP-S 基准）：板名（friendlyName）落【底层丝印 L4】板框中心——
  //     底面在两布线场景下多为 GND 铺铜/走线，无顶面焊盘冲突风险；创建失败只记录不拦截交付。
  //     API 形态沿用 complex-watermark 已验证的 pcb_PrimitiveString.create 签名。
  try {
    const nums = (C.pcb.outline || []).filter(v => typeof v === 'number');
    if (nums.length >= 4) {
      let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
      for (let i = 0; i + 1 < nums.length; i += 2) {
        bx0 = Math.min(bx0, nums[i]); bx1 = Math.max(bx1, nums[i]);
        by0 = Math.min(by0, nums[i + 1]); by1 = Math.max(by1, nums[i + 1]);
      }
      if (isFinite(bx0) && bx1 > bx0 && by1 > by0) {
        const silkText = String((C.project && C.project.friendlyName) || C.name || 'wei-pcb').slice(0, 24);
        const dup = (await eda.pcb_PrimitiveString.getAll()).some(s => s.getState_Text() === silkText);
        if (!dup) {
          const cx = Math.round((bx0 + bx1) / 2), cy = Math.round((by0 + by1) / 2);
          const created = await eda.pcb_PrimitiveString.create(4, cx, cy, silkText, 'default', 40, 6, 4, 0, false, 0, false, false);
          if (!created || created.getState_Text() !== silkText) throw new Error('板名丝印创建失败');
          out.silk = { text: silkText, layer: 4, x: cx, y: cy };
        } else { out.silk = { text: silkText, exists: true }; }
        cp('silk');
      }
    }
  } catch (e) { out.silkErr = String(e.message || e); } /* 丝印失败如实记录，不影响交付 */

  // 8. 截图 + 保存
  try {
    const tabId = await settle(() => eda.dmt_EditorControl.openDocument(pcbUuid));
    await settle(() => eda.pcb_Document.zoomToBoardOutline());
    await sleep(2000);
    const img = await settle(() => eda.dmt_EditorControl.getCurrentRenderedAreaImage(tabId));
    const r = await eda.sys_FileSystem.saveFileToFileSystem(exportDir + '/pcb.png', img, undefined, true);
    out.shot = { size: img && img.size, saved: r === true };
  } catch (e) { out.shotErr = String(e.message || e); }
  out.pcbSaved = await eda.pcb_Document.save();
  cp('save');
  out.ok = true;
  return out;
} catch (e) { out.error = String(e.message || e); out.stack = String(e.stack || '').slice(0, 700); return out; }
