/* 03-place —— 打开页 → 放件（create→快照→modify→引脚整数自检微调 …见 references/sch-layout-notes.md */
/* 参数可走文件：__argsFile 存在时从盘上读完整参数，避免电路 JSON 内联进命令行
   撞 Windows 32767 字符上限（35 器件即触发 spawn ENAMETOOLONG，2026-10-20 实测）。 */
const __rawArgs = __CLI__.args || {};
let A = __rawArgs;
if (__rawArgs.__argsFile) {
  const __f = await eda.sys_FileSystem.readFileFromFileSystem(__rawArgs.__argsFile);
  if (!__f) throw new Error("参数文件读不到: " + __rawArgs.__argsFile);
  A = JSON.parse(await __f.text());
}
const C = A.circuit;
const out = { checkpoints: [] };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const snap = (v) => Math.round(v * 100) / 100;
const cp = (n) => out.checkpoints.push(n);

try {
  const info = await eda.dmt_Project.getCurrentProjectInfo();
  const pageUuid = info.data[0].schematic.page[0].uuid;
  await eda.dmt_EditorControl.openDocument(pageUuid);
  await sleep(2500);
  cp('open-page');

  // 防呆：画布必须为空（否则是重复运行，拒绝叠加）
  const existing = await eda.sch_PrimitiveComponent.getAll();
  const real = existing.filter(c => c.getState_ComponentType() === 'part');
  if (real.length > 0) { out.error = `page not empty: ${real.length} parts already placed`; return out; }

  /* ── 功能分区：区域框 + 标题在「放件之后」按真实引脚包围盒绘制（见文件后段）。 …见 references/sch-layout-notes.md */
  out.regions = [];

  // 搜料（同02的瞬态韧性：最多3次、间隔2s；确认搜不到才报错）
  const devMap = {};
  const t0 = Date.now();
  for (const comp of C.components) {
    if (devMap[comp.part]) continue;
    let hit = null, lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const items = await eda.lib_Device.search(comp.part, undefined, undefined, undefined, 5, 1);
        hit = (items || []).find(i => i.name === comp.part) || (items || [])[0] || null;
        if (hit) break;
        lastErr = 'empty result';
      } catch (e) { lastErr = String(e.message || e); }
      if (attempt < 3) await sleep(2000);
    }
    if (!hit) throw new Error(`device not found after3 attempts: ${comp.part} (${lastErr})`);
    devMap[comp.part] = hit;
  }
  out.searchMs = Date.now() - t0;
  out.lcscMismatch = C.components
    .filter(c => devMap[c.part] && devMap[c.part].supplierId !== c.lcsc)
    .map(c => ({ ref: c.ref, expect: c.lcsc, actual: devMap[c.part].supplierId }));
  if (out.lcscMismatch.length) { out.error = 'lcsc mismatch'; return out; }
  cp('search');

  // 放件（2026-10-14 修订）：原"候选位置重试"是静态坐标布线时代的产物——脏引脚（库符号固有
  // 浮点残差 ~1e-13）与吸附后的线端有 1e-12 缝 → SHOWDANDLING。现布线已全部改用 ref.pin
  // 锚点（线端解析到与引脚【完全相同】的残差坐标，缝隙不存在），重试失去意义且有害：
  // ①平移最多 ±80 使静态折点错位（实测 breath3 C4 平移 -50 后悬空）；②各器件独立重试会
  // 互相碰撞叠放（实测 breath4 C2/C3 同落 (520,240) → create failed）。故直接原位创建并接受残差。
  out.dirtyAccepted = [];
  const placeAll = async (pose) => {
    const made = {};
    for (const comp of C.components) {
      const dev = devMap[comp.part];
      const p = pose && pose[comp.ref];
      /* 锚点吸附 5u 网格：参考工程 579 个 COMPONENT 的 x 100% / y 99% 都是 5 的倍数 */
      const gx = Math.round((p ? p.x : comp.x) / 5) * 5, gy = Math.round((p ? p.y : comp.y) / 5) * 5;
      const rot2 = p && Number.isFinite(p.rot) ? p.rot : (comp.rot ?? 0);
      const c = await eda.sch_PrimitiveComponent.create(dev, gx, gy, undefined, rot2, false, true, true);
      const id = c.getState_PrimitiveId();
      let pins = await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(id);
      const dirty = pins.filter((q) => !Number.isInteger(q.x) || !Number.isInteger(q.y)).length;
      const pre = (await eda.sch_PrimitiveComponent.get(id)).getState_OtherProperty();
      await eda.sch_PrimitiveComponent.modify(id, { designator: comp.ref, otherProperty: pre });
      pins = await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(id);
      if (dirty) out.dirtyAccepted.push({ ref: comp.ref, dirty, sample: pins.slice(0, 2).map((q) => q.pinNumber + ':(' + q.x + ',' + q.y + ')') });
      made[comp.ref] = { id, ax: gx, ay: gy, y: comp.y, rot: rot2, clean: dirty === 0,
        pins: Object.fromEntries(pins.map((q) => [String(q.pinNumber), { x: q.x, y: q.y, obj: q }])) };
    }
    return made;
  };
  /* ── R4.1 对齐坐标计算（纯计算，不碰 EDA）──────────────────────────────
     规则见 references/schematic-drawing-rules.md：串联无源件应落在枢纽引脚正前方的轴线上，
     这样"端口 → 串联件 → 枢纽"可以一条实线连起来（参考模板 J1.1→R3→U1.X1）。
     只做平移：需要旋转的情况留给标签兜底（实测改 rotation 需回读引脚，代价极高）。 */
  const alignBBox = (m2, ref) => {
    const ps = Object.values((m2[ref] || {}).pins || {});
    if (!ps.length) return null;
    return { x1: Math.min(...ps.map((q) => q.x)), x2: Math.max(...ps.map((q) => q.x)),
      y1: Math.min(...ps.map((q) => q.y)), y2: Math.max(...ps.map((q) => q.y)) };
  };
  const alignPinXY = (m2, key) => {
    const mm = /^([A-Za-z]+\d+)\.(\w+)$/.exec(String(key));
    if (!mm || !m2[mm[1]] || !m2[mm[1]].pins[mm[2]]) return null;
    return { ref: mm[1], key: String(key), x: m2[mm[1]].pins[mm[2]].x, y: m2[mm[1]].pins[mm[2]].y };
  };
  const computeAlignPose = (m2) => {
    const SUP = /^(GND|AGND|DGND|PGND|VSS|VCC|VDD|VEE|VBUS|VIN|VOUT|AVCC|VBAT|[+-]?\d+V\d*|P\d+V\d*)$/i;
    const PASS2 = /^(R|C|L|D|FB)\d+$/i;
    const pose = {};
    const regionByKey = new Map();
    for (const rec of (C.regions || [])) for (const r of (rec.refs || [])) regionByKey.set(r, rec.name);
    const netsOf = (ref) => { let c2 = 0;
      for (const nn of (C.nets || [])) if ((nn.pins || []).some((q) => String(q).split('.')[0] === ref)) c2++;
      return c2; };
    const collide = (box2, skip) => {
      for (const rf of Object.keys(m2)) {
        if (rf === skip) continue;
        const ob = alignBBox(m2, rf);
        if (ob && !(box2.x2 + 20 <= ob.x1 || ob.x2 + 20 <= box2.x1 || box2.y2 + 20 <= ob.y1 || ob.y2 + 20 <= box2.y1)) return true;
      }
      return false;
    };
    for (const n of (C.nets || [])) {
      const nm = String(n.name || '');
      if (!nm || SUP.test(nm)) continue;
      /* 跨区网不在布局期对齐（ad834clean5 用户截图实锤）：把端口器件拽向枢纽会跨过分区
         边界，造成「器件堆叠进别的分区框」。跨区网的同区子链由第三遍 computeRoutePlanPose 处理。 */
      const regs = new Set((n.pins || []).map((q) => regionByKey.get(String(q).split('.')[0]) || ''));
      if (regs.size > 1) continue;
      const pts = [];
      let bad = false;
      for (const key of (n.pins || [])) { const q = alignPinXY(m2, key); if (!q) { bad = true; break; } pts.push(q); }
      if (bad || pts.length < 2 || pts.length > 6) continue;
      const passives = pts.filter((q) => PASS2.test(q.ref) && Object.keys(m2[q.ref].pins).length === 2);
      if (passives.length !== 1) continue;
      const pv = passives[0];
      const others = pts.filter((q) => q !== pv);
      const hub = others.slice().sort((a, b) => (netsOf(b.ref) - netsOf(a.ref)) || (a.key < b.key ? -1 : 1))[0];
      const o = m2[pv.ref];
      if (!hub || !o) continue;
      /* ── 并联件（shunt）：端口—枢纽是主干线，无源件垂直跨接在干线上（参考模板 R3/R2/R6/R7 的竖放） ── */
      if (pts.length === 3 && others.length === 2) {
        const port = others.filter((q) => q !== hub)[0];
        if (!port) continue;
        const horizontal = Math.abs(port.x - hub.x) >= Math.abs(port.y - hub.y);
        /* 主干线必须走在枢纽器件的【外侧】：贴着引脚列/行会穿过同侧其它引脚
           （实测 Y1_IN 的竖干线 x=340 正好穿过 U1.2/U1.3/U1.4，被正确拒绝）。 */
        const hb2 = alignBBox(m2, hub.ref);
        let trunkX = hub.x, trunkY = hub.y;
        if (hb2 && !horizontal) {
          if (hub.x <= hb2.x1) trunkX = hub.x - 60;
          else if (hub.x >= hb2.x2) trunkX = hub.x + 60;
        } else if (hb2 && horizontal) {
          if (hub.y <= hb2.y1) trunkY = hub.y - 60;
          else if (hub.y >= hb2.y2) trunkY = hub.y + 60;
        }
        const tap = horizontal ? Math.round((hub.x + port.x) / 2) : Math.round((hub.y + port.y) / 2);
        /* 水平干线只对齐端口 y；竖直干线只对齐端口 x（别把端口整体搬走）。 */
        const pdx = horizontal ? 0 : (trunkX - port.x);
        const pdy = horizontal ? (trunkY - port.y) : 0;
        const pb = alignBBox(m2, port.ref);
        const pbox = { x1: pb.x1 + pdx, x2: pb.x2 + pdx, y1: pb.y1 + pdy, y2: pb.y2 + pdy };
        if (!collide(pbox, port.ref)) {
          pose[port.ref] = { x: m2[port.ref].ax + pdx, y: m2[port.ref].ay + pdy, rot: m2[port.ref].rot || 0, forNet: nm };
        }
        /* 无源件：水平主干线 → 竖放(rot 90)，上脚落在主干线；竖直主干线 → 横放(rot 0)，右脚落在主干线。
           两遍落位里 create 直接带 rot，不再有"改朝向要回读引脚"的性能问题。 */
        /* 让【本网那只脚】正好落在主干线上：rot90 把 x 偏移映射成 y 偏移，
           所以锚点 = 干线坐标 - 该脚在 rot0 下的轴向偏移（否则会把接地脚接到主干线上 —— 实测并网）。 */
        const pvKey = String(pv.key).split('.')[1];
        const pvPin = (m2[pv.ref].pins || {})[pvKey];
        const offAxis = pvPin ? (horizontal ? (pvPin.x - m2[pv.ref].ax) : (pvPin.y - m2[pv.ref].ay)) : 20;
        const anchorNew = horizontal ? { x: tap, y: trunkY - offAxis } : { x: trunkX - offAxis, y: tap };
        const nrot = horizontal ? 90 : 0;
        const ddx2 = anchorNew.x - o.ax, ddy2 = anchorNew.y - o.ay;
        const nbb = alignBBox(m2, pv.ref);
        const nbox = { x1: nbb.x1 + ddx2, x2: nbb.x2 + ddx2, y1: nbb.y1 + ddy2, y2: nbb.y2 + ddy2 };
        if (!collide(nbox, pv.ref)) {
          pose[pv.ref] = { x: anchorNew.x, y: anchorNew.y, rot: nrot, forNet: nm,
            fixPin: String(pv.key), fixAxis: horizontal ? 'y' : 'x', fixTo: horizontal ? trunkY : trunkX };
        }
        continue;
      }
      /* ── 串联件（2 脚网/端口—串联件—枢纽）：摆到枢纽脚正前方，轴对齐才动 ── */
      const hb = alignBBox(m2, hub.ref);
      if (!hb) continue;
      let ux = 0, uy = 0;
      if (hub.x <= hb.x1) ux = -1; else if (hub.x >= hb.x2) ux = 1;
      else if (hub.y <= hb.y1) uy = -1; else uy = 1;
      const offs = Object.entries(o.pins).map(([kk, pp]) => ({ dx: pp.x - o.ax, dy: pp.y - o.ay }));
      const horiz = offs.every((q) => q.dy === 0);
      if ((ux !== 0 && !horiz) || (uy !== 0 && horiz)) continue;
      let near = offs[0], best = -1;
      for (const q of offs) { const proj = ux ? -ux * q.dx : -uy * q.dy; if (proj > best) { best = proj; near = q; } }
      const nx = hub.x + ux * 90 - near.dx, ny = hub.y + uy * 90 - near.dy;
      const ddx = nx - o.ax, ddy = ny - o.ay;
      if (Math.abs(ddx) + Math.abs(ddy) > 240) continue;
      const bb = alignBBox(m2, pv.ref);
      const nbox3 = { x1: bb.x1 + ddx, x2: bb.x2 + ddx, y1: bb.y1 + ddy, y2: bb.y2 + ddy };
      if (collide(nbox3, pv.ref)) continue;
      pose[pv.ref] = { x: nx, y: ny, rot: o.rot || 0, forNet: nm };
    }
    return pose;
  };

  /* ── W1 布局对齐（routePlan 组，2026-10-16 ad834clean2 教训）：端口+端接共列/共行、
     中间隔着端口自己的壳脚/其它引脚时，把无源件【平移】到端口引脚的侧面（参考模板画法：
     51R 挂在信号脚旁，而不是隔着壳脚硬连）。只平移不改旋转，fixPin/fixAxis 交给校正轮。 ── */
  const computeRoutePlanPose = (m2) => {
    const pose2 = {};
    if (!C.routePlan || !Array.isArray(C.routePlan.wireGroups)) return pose2;
    const collide2 = (box2, skip) => {
      for (const rf of Object.keys(m2)) {
        if (rf === skip) continue;
        const ob = alignBBox(m2, rf);
        if (ob && !(box2.x2 + 20 <= ob.x1 || ob.x2 + 20 <= box2.x1 || box2.y2 + 20 <= ob.y1 || ob.y2 + 20 <= box2.y1)) return true;
      }
      return false;
    };
    for (const g of C.routePlan.wireGroups) {
      if (/^(GND|AGND|DGND|PGND|VSS|VCC|VDD|VEE|VBUS|VIN|VOUT|AVCC|VBAT|[+-]?\d+V\d*|P\d+V\d*)$/i.test(g.net)) continue;
      const pts2 = g.pins.map((k) => alignPinXY(m2, k)).filter(Boolean);
      if (pts2.length !== 2) continue;
      const q1 = pts2[0], q2 = pts2[1];
      const o1 = m2[q1.ref], o2 = m2[q2.ref];
      if (!o1 || !o2) continue;
      const portIs1 = Object.keys(o1.pins || {}).length >= Object.keys(o2.pins || {}).length;
      const port = portIs1 ? q1 : q2, pv = portIs1 ? q2 : q1;
      const po = m2[port.ref], vo = m2[pv.ref];
      if (!po || !vo || Object.keys(po.pins || {}).length < 3) continue;
      const pvKey = String(pv.key).split('.')[1];
      const pvPin = (vo.pins || {})[pvKey];
      if (!pvPin) continue;
      const ddx = pvPin.x - vo.ax, ddy = pvPin.y - vo.ay;
      const portPins = Object.values(po.pins || {});
      const hb2 = alignBBox(m2, port.ref);
      if (!hb2) continue;
      const bb = alignBBox(m2, pv.ref);
      if (!bb) continue;
      if (port.x === pv.x) {
        const between = portPins.filter((p) => p.x === port.x && p.y > Math.min(port.y, pv.y) && p.y < Math.max(port.y, pv.y));
        if (!between.length) continue;
        for (const tx of [hb2.x2 + 60, hb2.x1 - 60]) {
          const nx = tx - ddx, ny = port.y - ddy;
          const nb = { x1: bb.x1 + (nx - vo.ax), x2: bb.x2 + (nx - vo.ax), y1: bb.y1 + (ny - vo.ay), y2: bb.y2 + (ny - vo.ay) };
          if (collide2(nb, pv.ref)) continue;
          pose2[pv.ref] = { x: nx, y: ny, rot: vo.rot || 0, forNet: g.net + '@' + g.region, fixPin: pv.key, fixAxis: 'x', fixTo: tx };
          break;
        }
      } else if (port.y === pv.y) {
        const between = portPins.filter((p) => p.y === port.y && p.x > Math.min(port.x, pv.x) && p.x < Math.max(port.x, pv.x));
        if (!between.length) continue;
        for (const ty of [hb2.y2 + 60, hb2.y1 - 60]) {
          const nx = port.x - ddx, ny = ty - ddy;
          const nb = { x1: bb.x1 + (nx - vo.ax), x2: bb.x2 + (nx - vo.ax), y1: bb.y1 + (ny - vo.ay), y2: bb.y2 + (ny - vo.ay) };
          if (collide2(nb, pv.ref)) continue;
          pose2[pv.ref] = { x: nx, y: ny, rot: vo.rot || 0, forNet: g.net + '@' + g.region, fixPin: pv.key, fixAxis: 'y', fixTo: ty };
          break;
        }
      }
    }
    return pose2;
  };
  let placed = await placeAll(null);
  const pose = computeAlignPose(placed);
  const poseKeys = Object.keys(pose);
  if (poseKeys.length) {
    /* 有对齐 → 删干净重放一次：保证"任何标注之前"器件就在最终位置，
       不会重演 mul15/17/19 那种"挪件打破框/标签约束"的问题。 */
    out.alignPose = poseKeys.map((r) => ({ ref: r, x: pose[r].x, y: pose[r].y, forNet: pose[r].forNet }));
    await eda.sch_PrimitiveComponent.delete(C.components.map((c2) => placed[c2.ref].id));
    placed = await placeAll(pose);
    out.alignReplied = true;
    /* 校正轮：旋转后的真实引脚位置才是真值。若"网内那只脚"没落在主干线上，
       就按实测差值再微调一次（最多一轮），避免把接地脚接到主干线上（实测并网事故）。 */
    const fixPose = {};
    for (const rf of Object.keys(pose)) {
      const p2 = pose[rf];
      if (!p2.fixPin) continue;
      const cur = (placed[rf] && placed[rf].pins[String(p2.fixPin).split('.')[1]]) || null;
      if (!cur) continue;
      const got = p2.fixAxis === 'y' ? cur.y : cur.x;
      if (got === p2.fixTo) continue;
      fixPose[rf] = { x: p2.x + (p2.fixAxis === 'x' ? (p2.fixTo - got) : 0),
        y: p2.y + (p2.fixAxis === 'y' ? (p2.fixTo - got) : 0), rot: p2.rot, forNet: p2.forNet };
    }
    if (Object.keys(fixPose).length) {
      out.alignFixPose = Object.keys(fixPose).map((r) => ({ ref: r, x: fixPose[r].x, y: fixPose[r].y }));
      await eda.sch_PrimitiveComponent.delete(C.components.map((c2) => placed[c2.ref].id));
      placed = await placeAll(Object.assign({}, pose, fixPose));
      out.alignReplied = 'twice';
    }
  } else {
    out.alignPose = [];
  }
  /* routePlan 组对齐（第三遍，基于对齐后真实引脚）：X/Y 输入链的端接电阻挪到端口侧面 */
  const rpPose = computeRoutePlanPose(placed);
  if (Object.keys(rpPose).length) {
    out.routePlanPose = Object.keys(rpPose).map((r) => ({ ref: r, x: rpPose[r].x, y: rpPose[r].y, forNet: rpPose[r].forNet }));
    await eda.sch_PrimitiveComponent.delete(C.components.map((c2) => placed[c2.ref].id));
    const merged = Object.assign({}, placed && null, {});
    const poseAll = {};
    for (const comp of C.components) { const cur = placed[comp.ref]; if (cur) poseAll[comp.ref] = { x: cur.ax, y: cur.ay, rot: cur.rot }; }
    placed = await placeAll(Object.assign(poseAll, rpPose));
    /* 校正轮：实测组内那只脚是否落到目标坐标 */
    const fix2 = {};
    for (const rf of Object.keys(rpPose)) {
      const p2 = rpPose[rf];
      if (!p2.fixPin) continue;
      const cur = (placed[rf] && placed[rf].pins[String(p2.fixPin).split('.')[1]]) || null;
      if (!cur) continue;
      const got = p2.fixAxis === 'y' ? cur.y : cur.x;
      if (got === p2.fixTo) continue;
      fix2[rf] = { x: p2.x + (p2.fixAxis === 'x' ? (p2.fixTo - got) : 0),
        y: p2.y + (p2.fixAxis === 'y' ? (p2.fixTo - got) : 0), rot: p2.rot };
    }
    if (Object.keys(fix2).length) {
      await eda.sch_PrimitiveComponent.delete(C.components.map((c2) => placed[c2.ref].id));
      placed = await placeAll(Object.assign(poseAll, rpPose, fix2));
      out.routePlanPoseFixed = true;
    }
  }
  out.placed = placed;   // 证据：最终器件/引脚坐标（两遍落位后）

  /* 符号自带第二行文字（如 LED 的长料号）本想隐藏：sch_PrimitiveAttribute 逐件 get/modify
     实测把 03 阶段拖到 1200s 超时（2026-10-16 mul12），已放弃该优化，不做 API 长耗时操作。 */


  /* ── 去重叠：器件符号之间不许互相压（分模块两级）───────────────────── …见 references/sch-layout-notes.md */
  const bodyBox = (ref) => {
    const pts = Object.values((placed[ref] || {}).pins || {});
    if (!pts.length) return null;
    let b = { x1: Math.min(...pts.map((p) => p.x)), x2: Math.max(...pts.map((p) => p.x)),
      y1: Math.min(...pts.map((p) => p.y)), y2: Math.max(...pts.map((p) => p.y)) };
    if (b.x2 - b.x1 < 20) { const c = (b.x1 + b.x2) / 2; b.x1 = c - 10; b.x2 = c + 10; }
    if (b.y2 - b.y1 < 20) { const c = (b.y1 + b.y2) / 2; b.y1 = c - 10; b.y2 = c + 10; }
    return b;
  };
  const boxHit = (a, b, gap) =>
    !(a.x2 + gap <= b.x1 || b.x2 + gap <= a.x1 || a.y2 + gap <= b.y1 || b.y2 + gap <= a.y1);
  const shiftRef = async (ref, dx, dy) => {
    const o = placed[ref];
    await eda.sch_PrimitiveComponent.modify(o.id, { x: o.ax + dx, y: o.ay + dy });
    const np = await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(o.id);
    o.pins = Object.fromEntries(np.map((p) => [String(p.pinNumber), { x: p.x, y: p.y, obj: p }]));
    o.ax += dx; o.ay += dy;
  };
  /* blockers = [{ rect, gap }]：每个障碍可以要求不同的安全间距 …见 references/sch-layout-notes.md */
  /* 页面尺寸从电路参数读（normalize.mjs 依规则写入 pageWidthU/pageHeightU），
     不再写死 A4 的 1125/770 —— 换 A3 纸时边界自动跟着变。 */
  const PAGE_W = (C.page && C.page.w) || 1145;
  const PAGE_H = (C.page && C.page.h) || 790;
  const EDGE = 20;    // 贴边余量
  /* 空位搜索（2026-10-16 修）：原来只枚举 (±20k,0)/(0,±20k) 四个轴向偏移，
     需要【斜向】让位的模块永远找不到位置 → findSpot 返回 null → 框压标题栏/压邻块
     （AD834 工程实测："射频输入 X"被判定 no free spot 并压在图纸标题栏上）。
     这里改成二维栅格偏移，按"曼哈顿距离近 → 轴向优先"排序，仍是纯确定性搜索。 */
  const SPOT_STEP = 20;
  const SPOT_OFFSETS = (() => {
    const R = 40, list = [];
    for (let iy = -R; iy <= R; iy++) for (let ix = -R; ix <= R; ix++) {
      if (!ix && !iy) continue;
      list.push({ dx: ix * SPOT_STEP, dy: iy * SPOT_STEP,
        d: Math.abs(ix) + Math.abs(iy), k: Math.max(Math.abs(ix), Math.abs(iy)), ix, iy });
    }
    return list.sort((a, b) => (a.d - b.d) || (a.k - b.k) || (a.iy - b.iy) || (a.ix - b.ix));
  })();
  const findSpot = (box, blockers) => {
    for (const o of SPOT_OFFSETS) {
      const cand = { x1: box.x1 + o.dx, x2: box.x2 + o.dx, y1: box.y1 + o.dy, y2: box.y2 + o.dy };
      if (cand.x1 < EDGE || cand.x2 > PAGE_W - EDGE || cand.y1 < EDGE || cand.y2 > PAGE_H - EDGE) continue;
      if (blockers.some((b) => boxHit(cand, b.rect, b.gap))) continue;
      return { dx: o.dx, dy: o.dy, cand };
    }
    return null;
  };
  /* 框尺寸参数：去重叠（算框矩形）和框绘制都要用，故放块外。 */
  /* 50u：垂直放一个标签需要「线长 30 + 文字高 20」= 50u，刚好够；
     40u 时垂直档位会被框约束拒掉、被迫走兜底 clamp（出现 5/15/25 零头长度），
     60u 又让框过大、外围模块找不到空位（SW1/U2 报 "no free spot"）。 */
  const REGION_PAD = 50;
  const TITLE_BAND = 25;   // 框上沿额外留的标题带（否则小框的标题会压在器件上）
  /* 框的左右按标签宽度留（与后面框绘制用的 padOf 必须一致，否则去重叠算出的间距不够、
     框会互相压：实测 主控∩SW1 220×55、主控∩U2 115×165）。 */
  const padByRef = new Map();
  for (const w of (C.wires || [])) {
    if (!w || !w.netLabel) continue;
    const r = String(w.path[0]).split('.')[0];
    padByRef.set(r, Math.max(padByRef.get(r) || 0, String(w.netLabel).length * 6 + 8 + 15));
  }
  const padOf = (refs) => {
    let m = REGION_PAD;
    for (const r of (refs || [])) m = Math.max(m, padByRef.get(r) || 0);
    return m;
  };
  out.deoverlap = [];
  {
    const GAP = 20;
    const modules = (C.regions || []).map(r => ({ name: r.name, refs: r.refs.slice() }));
    const assigned = new Set();
    for (const m of modules) for (const r of m.refs) assigned.add(r);
    const orphan = Object.keys(placed).filter(r => !assigned.has(r));
    if (orphan.length) modules.push({ name: '未分组', refs: orphan });

    /* 第一级：模块内去重叠 */
    for (const m of modules) {
      const refs = m.refs.filter(r => bodyBox(r)).sort((a, b) => {
        const A = bodyBox(a), B = bodyBox(b);
        return ((B.x2 - B.x1) * (B.y2 - B.y1)) - ((A.x2 - A.x1) * (A.y2 - A.y1)) || (a < b ? -1 : 1);
      });
      const fixed = [];
      for (const ref of refs) {
        let box = bodyBox(ref);
        if (fixed.some((f) => boxHit(box, f, GAP))) {
          const spot = findSpot(box, fixed.map((f) => ({ rect: f, gap: GAP })));
          if (spot) {
            await shiftRef(ref, spot.dx, spot.dy);
            box = bodyBox(ref);
            out.deoverlap.push({ ref, dx: spot.dx, dy: spot.dy, moved: true });
          } else out.deoverlap.push({ ref, moved: false });
        }
        fixed.push(box);
      }
    }

    /* 关于"两遍法压实"：2026-10-16 试过按真实包围盒压行高/列宽（mul9/mul10 两次真跑），
       主控框 660x540 → 672x465，但标签文字明显变挤（压到器件文字上），净收益为负 → 已回退。
       结论：块内档位栅格（≤8件60u / 9~16件90u / >16件120u）已经和真实符号尺寸匹配得够好，
       紧凑度不该再从这里抠。详见 references/sch-layout-notes.md §14.3。 */
    /* 第二级：模块间分离。 …见 references/sch-layout-notes.md */
    /* 模块间分离直接比较【框矩形】：框 = 本体 + 40（下/左/右）+ 65（上，含标题带）。
       用框矩形 + gap 0，比「本体 + 统一间距」精确，避免垂直方向因标题带而重叠。 */
    const MOD_GAP = 0;
    const modBox = (m) => {
      let x1 = 1e9, x2 = -1e9, y1 = 1e9, y2 = -1e9;
      for (const r of m.refs) { const b = bodyBox(r); if (!b) continue;
        x1 = Math.min(x1, b.x1); x2 = Math.max(x2, b.x2); y1 = Math.min(y1, b.y1); y2 = Math.max(y2, b.y2); }
      if (x1 === 1e9) return null;
      const p = padOf(m.refs);
      return { x1: x1 - p, x2: x2 + p,
        y1: y1 - REGION_PAD, y2: y2 + REGION_PAD + TITLE_BAND };
    };
    /* 降序：大件（主控）先落位，再让外围模块绕开它。 */
    const sorted = modules.map(m => ({ m, box: modBox(m) })).filter(x => x.box)
      .sort((a, b) => ((b.box.x2 - b.box.x1) * (b.box.y2 - b.box.y1)) - ((a.box.x2 - a.box.x1) * (a.box.y2 - a.box.y1)));
    const fixedMods = [];
    /* 图纸标题栏（右下角表格）是页面模板自带的，功能框绝不能压上去。 …见 references/sch-layout-notes.md */
    /* 标题栏 = 固定物理尺寸（实测 685×180u ≈ 174×46mm），锚在【右下角】。
       写成 x1 = 页宽 - 685 而不是写死 460：A4(1145) 得 460（与实测一致），
       A3(1655) 自动变成 970 —— 换纸不用改代码。 */
    const TB_W = 685, TB_H = 180;
    const TITLEBAR = { x1: PAGE_W - TB_W, x2: PAGE_W, y1: 10, y2: 10 + TB_H };
    for (const { m } of sorted) {
      let box = modBox(m);
      const blockers = () => [{ rect: TITLEBAR, gap: 0 },
        ...fixedMods.map((f) => ({ rect: f.box, gap: MOD_GAP }))];
      if (box && blockers().some((b) => boxHit(box, b.rect, b.gap))) {
        const spot = findSpot(box, blockers());
        if (spot) {
          for (const ref of m.refs) await shiftRef(ref, spot.dx, spot.dy);
          out.deoverlap.push({ module: m.name, dx: spot.dx, dy: spot.dy, moved: true });
          box = modBox(m);
        } else {
          /* 找不到空位：如实上报，不再静默留下重叠。 */
          out.deoverlap.push({ module: m.name, moved: false, reason: 'no free spot' });
        }
      }
      if (box) fixedMods.push({ name: m.name, box });
    }
  }

  /* ── 关于"把网络标签换成实线连线"（R4.1/R4.2）：2026-10-16 试过两版，均已回退 ──
     版本A（只连不挪）：76 个标签只换掉 1 条（B1.4–C2.2），因为密集模块里正交线必然压到别的器件；
     版本B（先把串联电阻挪到枢纽脚正前方再连）：只成功 1 条（LED2_A），而且把 R11 挪了 190u，
     它的 GND 引脚丢了网表（验收 137/139、DRC 1）。根因是运行期 modify 挪件会破坏框/标签的既有约束。
     结论：实线连线必须在【离线布局阶段】就按拓扑摆好（端口与串联件落在枢纽引脚轴线上），
     不能靠运行期挪件补救。详见 references/schematic-drawing-rules.md 与 sch-layout-notes.md §15。 */

  /* ── R4.1（安全版，2026-10-16）：能干净画出的实线就画，画成功后再撤该网络的标签 ──
     规则见 references/schematic-drawing-rules.md。三次真跑（mul15/17/19）证明：
     运行期挪件会打破框/标签约束，导致引脚丢网（GND 丢 R11.1、OUT_BAL 丢 C2.2）。
     所以这里只做一件事：**不改任何器件位置**，按现有几何试画正交实线；
     画得干净且 API 建线成功 → 该网络不再逐脚贴标签；否则整网保留标签（绝不丢网）。
     （2026-10-16 纪律改造：实线主路径升级为下方「routePlan 主干+T 支线」，本段
     segHitsPin/segHitsBody/orthoLocal/tryRoute 由兜底分支与新路径共用。） */
  const GLOBAL_PWR = /^(GND|AGND|DGND|PGND|VSS|VCC|VDD|VEE|VBUS|VIN|VOUT|AVCC|VBAT|[+-]?\d+V\d*|P\d+V\d*)$/i;
  const bboxOf = (ref) => {
    const ps = Object.values((placed[ref] || {}).pins || {});
    if (!ps.length) return null;
    return { x1: Math.min(...ps.map((p) => p.x)), x2: Math.max(...ps.map((p) => p.x)),
      y1: Math.min(...ps.map((p) => p.y)), y2: Math.max(...ps.map((p) => p.y)) };
  };
  const regionOfRef = new Map();
  for (const rec of (C.regions || [])) for (const r of (rec.refs || [])) regionOfRef.set(r, rec.name);
  const segHitsPin = (x0, y0, x1, y1, skipKeys) => {
    for (const rf of Object.keys(placed)) for (const p of Object.values(placed[rf].pins || {})) {
      if (skipKeys.has(rf + '|' + p.x + ',' + p.y)) continue;
      if (x0 === x1) { if (p.x === x0 && p.y >= Math.min(y0, y1) && p.y <= Math.max(y0, y1)) return true; }
      else if (p.y === y0 && p.x >= Math.min(x0, x1) && p.x <= Math.max(x0, x1)) return true;
    }
    return false;
  };
  const segHitsBody = (x0, y0, x1, y1, allowRefs) => {
    for (const rf of Object.keys(placed)) {
      if (allowRefs.has(rf)) continue;
      const b = bodyBox(rf);
      if (!b) continue;
      if (x0 === x1) {
        if (x0 >= b.x1 - 5 && x0 <= b.x2 + 5 && Math.max(Math.min(y0, y1), b.y1) <= Math.min(Math.max(y0, y1), b.y2)) return true;
      } else if (y0 >= b.y1 - 5 && y0 <= b.y2 + 5 && Math.max(Math.min(x0, x1), b.x1) <= Math.min(Math.max(x0, x1), b.x2)) return true;
    }
    return false;
  };
  const orthoLocal = (pts) => {
    const o2 = [];
    for (const q of pts) {
      if (o2.length && o2[o2.length - 1].x === q.x && o2[o2.length - 1].y === q.y) continue;
      if (o2.length) { const pv2 = o2[o2.length - 1]; if (pv2.x !== q.x && pv2.y !== q.y) o2.push({ x: q.x, y: pv2.y }); }
      o2.push({ x: q.x, y: q.y });
    }
    return o2;
  };
  const tryRoute = (chainPts) => {
    const path = orthoLocal(chainPts.map((q) => ({ x: q.x, y: q.y })));
    const skip = new Set(chainPts.map((q) => q.ref + '|' + q.x + ',' + q.y));
    for (let i = 1; i < path.length; i++) {
      const a = path[i - 1], b = path[i];
      const owned = (q) => (a.x === b.x)
        ? (q.x === a.x && q.y >= Math.min(a.y, b.y) && q.y <= Math.max(a.y, b.y))
        : (q.y === a.y && q.x >= Math.min(a.x, b.x) && q.x <= Math.max(a.x, b.x));
      const allow = new Set(chainPts.filter(owned).map((q) => q.ref));
      /* 段端点所属器件也要放行：否则"线段终点正好落在自己器件的引脚"会被误判成穿体
         （2026-10-16 诊断：X1_IN 的 540→595 段被 J1 本体误拦）。 */
      for (const q of chainPts) {
        if ((q.x === a.x && q.y === a.y) || (q.x === b.x && q.y === b.y)) allow.add(q.ref);
      }
      if (segHitsPin(a.x, a.y, b.x, b.y, skip)) return null;
      if (segHitsBody(a.x, a.y, b.x, b.y, allow)) return null;
    }
    return path;
  };
  const pinXY = (key) => {
    const m = /^([A-Za-z]+\d+)\.(\w+)$/.exec(String(key));
    if (!m || !placed[m[1]] || !placed[m[1]].pins[m[2]]) return null;
    return { ref: m[1], key: String(key), x: placed[m[1]].pins[m[2]].x, y: placed[m[1]].pins[m[2]].y };
  };
  /* ── W1/W2/L1（2026-10-16 连线与标签纪律改造）：按离线 routePlan 实线成链 ──
     规则见 references/schematic-drawing-rules.md 与 06-docs/design/原理图连线与标签纪律.md：
     同分区 ≥2 脚的网（GND 除外）画「主干+T 支线」正交实线；标签白名单由离线计划给定；
     画不干净（穿脚/穿体/穿他区计划框/与他网线段相交）的组降级标签并留档 routeFalls，绝不丢网。
     老契约（无 routePlan）维持原逐网试连路径不变。 */
  const wiredPinSet = new Set();
  const madeLocal = [];
  out.localWireErrors = [];
  out.routeFalls = [];
  /* 已建线段登记（实线段 + 标签短线共用）：不同网的线段绝不允许相交（相交/搭接 = 并网短路，
     2026-10-16 AD834 实测线×线十字并网）。实线在此登记，标签短线登记点在下方循环。 */
  const placedStubs = [];
  const segsTouch = (x0, y0, x1, y1, s) => {
    const aH = y0 === y1, bH = s.y0 === s.y1;
    if (aH && bH) return y0 === s.y0 && Math.max(Math.min(x0, x1), Math.min(s.x0, s.x1)) <= Math.min(Math.max(x0, x1), Math.max(s.x0, s.x1));
    if (!aH && !bH) return x0 === s.x0 && Math.max(Math.min(y0, y1), Math.min(s.y0, s.y1)) <= Math.min(Math.max(y0, y1), Math.max(s.y0, s.y1));
    const v = aH ? { x: s.x0, lo: Math.min(s.y0, s.y1), hi: Math.max(s.y0, s.y1) } : { x: x0, lo: Math.min(y0, y1), hi: Math.max(y0, y1) };
    const h = aH ? { y: y0, lo: Math.min(x0, x1), hi: Math.max(x0, x1) } : { y: s.y0, lo: Math.min(s.x0, s.x1), hi: Math.max(s.x0, s.x1) };
    return v.x >= h.lo && v.x <= h.hi && h.y >= v.lo && h.y <= v.hi;
  };
  if (C.routePlan && Array.isArray(C.routePlan.wireGroups) && C.routePlan.wireGroups.length) {
    /* GEOM-PLAN-BEGIN（须与 workflow/lib/route-plan.mjs 的 planGroupPaths 保持一致，单测强制逐案比对） */
    const planGroupPaths = (pts, ctx = {}) => {
  const segOK = (x0, y0, x1, y1) => {
    if (ctx.segHitsPin && ctx.segHitsPin(x0, y0, x1, y1, ctx.skip)) return false;
    if (ctx.segHitsBody && ctx.segHitsBody(x0, y0, x1, y1, ctx.allow)) return false;
    if (ctx.segInOtherRegion && ctx.segInOtherRegion(Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1), ctx.ownRegion)) return false;
    if (ctx.segHitsPlaced && ctx.segHitsPlaced(x0, y0, x1, y1, ctx.net)) return false;
    return true;
  };
  const pathOK = (path) => {
    for (let i = 1; i < path.length; i++) {
      if (!segOK(path[i - 1].x, path[i - 1].y, path[i].x, path[i].y)) return false;
    }
    return true;
  };
  const tryAxis = (horizontal) => {
    const sorted = pts.slice().sort((a, b) => (a.x - b.x) || (a.y - b.y) || (a.key < b.key ? -1 : 1));
    const cnt = {};
    for (const q of sorted) cnt[q.ref] = (cnt[q.ref] || 0) + 1;
    let hub = null, best = null;
    for (const q of sorted) {
      const k = [ctx.pinCountOf ? (ctx.pinCountOf(q.ref) || 0) : 0, cnt[q.ref]];
      if (!hub || k[0] > best[0] || (k[0] === best[0] && k[1] > best[1])) { hub = q; best = k; }
    }
    const coord = (q) => (horizontal ? q.x : q.y);
    const T0 = horizontal ? hub.y : hub.x;
    /* 主干轴候选：枢纽坐标 + 外移档位（ad834clean5 实锤：连接器壳脚同排、IC 引脚 5u 间距、
       LED/端接共列都会挡死原轴——外移 60/120 落到器件体外侧，引脚全部垂落/绕行接入） */
    for (const off of [0, 60, -60, 120, -120]) {
      const T = T0 + off;
      let lo = Math.min(...sorted.map(coord)), hi = Math.max(...sorted.map(coord));
      const branches = [];
      let ok = true;
      for (const q of sorted) {
        if (off === 0 && (horizontal ? q.y : q.x) === T) continue;   /* 原轴上的引脚由主干直连 */
        const cands = [horizontal
          ? [{ x: q.x, y: q.y }, { x: q.x, y: T }]
          : [{ x: q.x, y: q.y }, { x: T, y: q.y }]];
        for (const d of [60, -60, 120, -120]) {
          cands.push(horizontal
            ? [{ x: q.x, y: q.y }, { x: q.x + d, y: q.y }, { x: q.x + d, y: T }]
            : [{ x: q.x, y: q.y }, { x: q.x, y: q.y + d }, { x: T, y: q.y + d }]);
        }
        let done = null;
        for (const path of cands) { if (pathOK(path)) { done = path; break; } }
        if (!done) { ok = false; break; }
        const entry = done[done.length - 1];
        const e = horizontal ? entry.x : entry.y;
        lo = Math.min(lo, e); hi = Math.max(hi, e);
        branches.push(done);
      }
      if (!ok) continue;
      const trunk = horizontal ? [{ x: lo, y: T }, { x: hi, y: T }] : [{ x: T, y: lo }, { x: T, y: hi }];
      const paths = [trunk, ...branches];
      let allOk = true;
      for (const p of paths) if (!pathOK(p)) { allOk = false; break; }
      if (allOk) return paths;
    }
    return null;
  };
  const xs = pts.map((q) => q.x), ys = pts.map((q) => q.y);
  const spanX = Math.max(...xs) - Math.min(...xs), spanY = Math.max(...ys) - Math.min(...ys);
  return tryAxis(spanX >= spanY) || tryAxis(spanX < spanY);
    };

    /* GEOM-PLAN-END */
    /* 分区框（实时版）：去重叠挪件后离线计划框已过期（ad834clean1 实测误杀合法线），
       这里按【当前实际位置】现算每个分区的包围盒（成员 bodyBox 并集 + 15u 外扩）。 */
    const liveRegionBoxes = (C.regions || []).map((rec) => {
      let b = null;
      for (const r of (rec.refs || [])) {
        const rb = bodyBox(r);
        if (!rb) continue;
        b = b ? { x1: Math.min(b.x1, rb.x1), y1: Math.min(b.y1, rb.y1), x2: Math.max(b.x2, rb.x2), y2: Math.max(b.y2, rb.y2) }
              : { x1: rb.x1, y1: rb.y1, x2: rb.x2, y2: rb.y2 };
      }
      return b ? { name: rec.name, box: { x1: b.x1 - 15, y1: b.y1 - 15, x2: b.x2 + 15, y2: b.y2 + 15 } } : null;
    }).filter(Boolean);
    /* 分区框检查：线段与【其它分区】实时框相交即拒绝（不穿他区，W2）。 */
    const segInOtherRegion = (x0, y0, x1, y1, own) => {
      for (const rb of liveRegionBoxes) {
        if (rb.name === own) continue;
        const b = rb.box;
        if (x1 >= b.x1 && x0 <= b.x2 && y1 >= b.y1 && y0 <= b.y2) return true;
      }
      return false;
    };
    const segHitsPlaced = (x0, y0, x1, y1, net) => placedStubs.some((s) => s.net !== net && segsTouch(x0, y0, x1, y1, s));
    const pinCountOf = (ref) => Object.keys((placed[ref] || {}).pins || {}).length;
    /* L2 兜底（ad834clean1 教训）：组降级时组内未连线、又没有白名单标签的引脚必须补签，
       否则引脚悬空直接从网表消失。补签走与正常标签相同的避让落位流程。 */
    const plannedLabelPins = new Set((C.wires || []).filter((w) => w && w.netLabel).map((w) => String(w.path[0])));
    const runtimeLabelWires = (C.wires || []).filter((w) => w && w.netLabel);
    for (const g of C.routePlan.wireGroups) {
      const pts = [];
      let bad = false;
      for (const key of g.pins) { const q = pinXY(key); if (!q) { bad = true; break; } pts.push(q); }
      if (bad || pts.length < 2) { out.routeFalls.push({ net: g.net, region: g.region, reason: 'pins unresolved' }); continue; }
      /* 引脚坐标有浮点残差（实测 y=399.99999999999994）：取整后再做几何判断与建线。 */
      for (const q of pts) { q.x = Math.round(q.x); q.y = Math.round(q.y); }
      const skip = new Set(pts.map((q) => q.ref + '|' + q.x + ',' + q.y));
      const allow = new Set(pts.map((q) => q.ref));
      const paths = planGroupPaths(pts, { skip, allow, ownRegion: g.region, net: g.net, pinCountOf,
        segHitsPin, segHitsBody, segInOtherRegion, segHitsPlaced });
      if (!paths) {
        out.routeFalls.push({ net: g.net, region: g.region, pins: g.pins, reason: 'no clean orthogonal trunk' });
        for (const key of g.pins) {
          if (!wiredPinSet.has(key) && !plannedLabelPins.has(key)) {
            runtimeLabelWires.push({ netLabel: g.net, path: [key], fallback: true });
            plannedLabelPins.add(key);
          }
        }
        continue;
      }
      try {
        for (const p of paths) {
          await eda.sch_PrimitiveWire.create(p.flatMap((q) => [q.x, q.y]));
          for (let i = 1; i < p.length; i++) placedStubs.push({ x0: p[i - 1].x, y0: p[i - 1].y, x1: p[i].x, y1: p[i].y, net: g.net });
        }
        for (const q of pts) wiredPinSet.add(q.key);
        madeLocal.push({ id: g.net + '@' + g.region, pins: pts.map((q) => q.key), paths: paths.length });
      } catch (e) { out.localWireErrors.push({ net: g.net, error: String((e && e.message) || e) }); }
    }
    out.fallbackLabels = runtimeLabelWires.filter((w) => w.fallback).map((w) => w.netLabel + '@' + w.path[0]);
    C.wires = runtimeLabelWires;   /* 标签分支（下方 labelWires）据此放签（含兜底补签） */
  } else {
    /* 兜底（无 routePlan 的手工电路）：原 R4.1 安全版逐网试连，行为不变。 */
    for (const n of (C.nets || [])) {
      const name = String(n.name || '');
      if (!name || GLOBAL_PWR.test(name)) continue;
      const pts = [];
      let bad = false;
      for (const p of (n.pins || [])) { const q = pinXY(p); if (!q) { bad = true; break; } pts.push(q); }
      if (bad || pts.length < 2 || pts.length > 6) continue;
      if (new Set(pts.map((q) => regionOfRef.get(q.ref) || q.ref)).size !== 1) continue;   // 跨模块 → 标签
      for (const q of pts) { q.x = Math.round(q.x); q.y = Math.round(q.y); }
      const chain = pts.slice().sort((a, b) => (a.x - b.x) || (a.y - b.y));
      const path = tryRoute(chain);
      if (!path) continue;
      try {
        await eda.sch_PrimitiveWire.create(path.flatMap((q) => [q.x, q.y]));
        for (const q of chain) wiredPinSet.add(q.key);
        madeLocal.push({ id: name, pins: chain.map((q) => q.key), points: path.length });
        for (let i = 1; i < path.length; i++) placedStubs.push({ x0: path[i - 1].x, y0: path[i - 1].y, x1: path[i].x, y1: path[i].y, net: name });
      } catch (e) { out.localWireErrors.push({ net: name, error: String((e && e.message) || e) }); }
    }
  }
  out.localWires = madeLocal;



  /* ── 非连接标识（noConnected）：网表里没出现的引脚必须打 NC ──────── …见 references/sch-layout-notes.md */
  const netPinSet = new Set();
  for (const n of (C.nets || C.expectGroups || [])) {
    for (const p of (n.pins || [])) netPinSet.add(String(p));
  }
  out.ncPins = [];
  out.ncErrors = [];
  for (const [ref, v] of Object.entries(placed)) {
    for (const [pn, p] of Object.entries(v.pins || {})) {
      const key = ref + '.' + pn;
      if (netPinSet.has(key)) continue;
      try {
        await eda.sch_PrimitivePin.modify(p.obj, { noConnected: true });
        out.ncPins.push(key);
      } catch (e) { out.ncErrors.push(key + ': ' + String(e.message || e)); }
    }
  }
  out.ncCount = out.ncPins.length;

  /* ── 功能分区框 + 区域标题（放件之后画：尺寸来自真实引脚包围盒，保证装得下）── …见 references/sch-layout-notes.md */
  const TITLE_OFF_Y = 30;     // 标题在框上沿下方 30u（参考工程 39/39）
  const TITLE_OFF_X = 60;     // 标题相对框左边（参考工程 45~85u）
  const boxOfRefs = (refs) => {
    const pts = [];
    for (const r of refs) for (const p of Object.values((placed[r] || {}).pins || {})) pts.push(p);
    if (!pts.length) return null;
    return { x1: Math.min(...pts.map(p => p.x)), x2: Math.max(...pts.map(p => p.x)),
      y1: Math.min(...pts.map(p => p.y)), y2: Math.max(...pts.map(p => p.y)) };
  };
  if (Array.isArray(C.regions) && C.regions.length) {
    const hasRect = !!(eda.sch_PrimitiveRectangle && eda.sch_PrimitiveRectangle.create);
    const hasText = !!(eda.sch_PrimitiveText && eda.sch_PrimitiveText.create);
    for (const reg of C.regions) {
      const rec = { name: reg.name, refs: reg.refs || [], planned: reg.box };
      const pb = boxOfRefs(rec.refs);
      if (!pb) { rec.error = 'no pins'; out.regions.push(rec); continue; }
      /* 框 = 真实引脚包围盒 + 固定内边距（只认实测，不并入离线计划框）。 …见 references/sch-layout-notes.md */
      const c01 = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
      const pad = padOf(rec.refs);
      /* 页内夹取用页面尺寸（PAGE_W/PAGE_H 来自电路参数，换 A3 自动适配）。 */
      const bx1 = c01(Math.round(pb.x1 - pad), 10, PAGE_W - 10);
      const bx2 = c01(Math.round(pb.x2 + pad), 10, PAGE_W - 10);
      const by1 = c01(Math.round(pb.y1 - REGION_PAD), 10, PAGE_H - 10);
      /* 上沿额外加 TITLE_BAND：标题落在内容上方，不会压器件（小框尤其明显）。 */
      const by2 = c01(Math.round(pb.y2 + REGION_PAD + TITLE_BAND), 10, PAGE_H - 10);
      rec.box = { x1: bx1, y1: by1, x2: bx2, y2: by2 };
      rec.titleX = bx1 + TITLE_OFF_X;
      rec.titleY = by2 - TITLE_OFF_Y;
      if (hasRect) {
        try {
          const r = await eda.sch_PrimitiveRectangle.create(bx1, by2, bx2 - bx1, by2 - by1,
            0, 0, '#BBBBBB', 'none', 1, 0, 'None');
          rec.rectPid = r && r.getState_PrimitiveId ? r.getState_PrimitiveId() : null;
          rec.rectOk = true;
        } catch (e) { rec.rectError = String(e.message || e); }
      } else rec.rectError = 'api unavailable';
      if (hasText) {
        try {
          const tx = await eda.sch_PrimitiveText.create(rec.titleX, rec.titleY, reg.name, 0,
            '#660000', null, 20, true, false, false, 3);
          rec.textPid = tx && tx.getState_PrimitiveId ? tx.getState_PrimitiveId() : null;
          rec.textOk = true;
        } catch (e) { rec.textError = String(e.message || e); }
      } else rec.textError = 'api unavailable';
      out.regions.push(rec);
    }
    cp('regions');
  }
  cp('place');

  /* 网络标志（放件之后建，保证 Channel ID 顺序与 components 一致）。 …见 references/sch-layout-notes.md */
  const flagPos = {};
  const flagList = [];
  for (const f of C.flags) {
    const fl = await eda.sch_PrimitiveComponent.createNetFlag(f.type, f.name, f.x, f.y, 0, false);
    const key = f.pin || (f.name + '#' + flagList.length);
    const rec = { x: f.x, y: f.y, net: fl.getState_Net(), pin: f.pin || null };
    flagPos[key] = rec;
    flagList.push({ name: f.name, pin: f.pin || null, x: f.x, y: f.y, net: rec.net });
  }
  out.flags = flagPos;
  out.flagCount = flagList.length;
  cp('flags');
  await sleep(2000); // 沉降：让标志的网络注册进拓扑再连线（廉价加固，11组悬空实验的遗留保险）

  // 锚点解析 → 自动 L 形布线（非共线时插入 [Bx,Ay] 折点；全部整数坐标保证精确落点）
  const resolve = (a) => {
    if (Array.isArray(a)) return { x: Math.round(a[0]), y: Math.round(a[1]) };
    if (flagPos[a]) return { x: flagPos[a].x, y: flagPos[a].y };
    const m = /^([A-Za-z]+\d+)\.(\w+)$/.exec(String(a));
    if (m && placed[m[1]] && placed[m[1]].pins[m[2]]) return placed[m[1]].pins[m[2]];
    throw new Error('unknown anchor: ' + a);
  };
  const orthoPath = (pts, wid) => {
    const out2 = [];
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (out2.length && out2[out2.length - 1].x === p.x && out2[out2.length - 1].y === p.y) continue; // 去重
      if (out2.length) {
        const q = out2[out2.length - 1];
        if (q.x !== p.x && q.y !== p.y) out2.push({ x: p.x, y: q.y }); // L 折点（水平优先）
      }
      out2.push(p);
    }
    // 终检：每段必须水平或垂直
    for (let i = 1; i < out2.length; i++) {
      if (out2[i].x !== out2[i - 1].x && out2[i].y !== out2[i - 1].y) {
        throw new Error(`non-orthogonal in ${wid}: ${JSON.stringify([out2[i - 1], out2[i]])}`);
      }
    }
    return out2;
  };
  /* 画线（失败重试轮 + 周期落盘，2026-10-14 实测）：编辑器长时间运行后 sch_P …见 references/sch-layout-notes.md */
  /* ── 网络标签（规则 M0.5：跨模块优先用标签，不画长线）── …见 references/sch-layout-notes.md */
  const madeLabels = [];
  const placedLabelPins = new Set();
  out.labelFalls = [];
  out.labelFails = [];



  /* 跨区链头集合：这些标签即使所在组已连线也必须放（跨区网名就靠它锚定） */
  const headPins = new Set(((C.routePlan && C.routePlan.wireGroups) || []).map((g) => g.head));
  const labelWires = C.wires.filter((w) => {
    if (!w || !w.netLabel) return false;
    const pin = String(w.path[0]);
    if (!wiredPinSet.has(pin)) return true;
    /* 链头标签不豁免剔除（ad834clean2 教训）：组已连线时引脚在 wiredPinSet 里，
       但跨区网的名字就靠这个链头标签锚定 —— 剔掉它整网退化成 $1N 自动名。 */
    return headPins.has(pin);
  });
  const lineWires = C.wires.filter((w) => !(w && w.netLabel));
  /* 标签落点（2026-10-15 改）：引脚 → 10u 短线 → 标签，标签必须在器件体外侧 …见 references/sch-layout-notes.md */
  const pinBoxOf = (ref) => {
    const pins = Object.values((placed[ref] || {}).pins || {});
    if (!pins.length) return null;
    return { x1: Math.min(...pins.map((p) => p.x)), x2: Math.max(...pins.map((p) => p.x)),
      y1: Math.min(...pins.map((p) => p.y)), y2: Math.max(...pins.map((p) => p.y)) };
  };
  const LABEL_STUB = 10;
  out.labelStubs = [];
  /* 标签占用表：key = "x,y"。 …见 references/sch-layout-notes.md */
  const labelTaken = new Map();   // "x,y" -> netName
  for (const [ref, v] of Object.entries(placed)) {
    for (const p of Object.values(v.pins || {})) labelTaken.set(p.x + ',' + p.y, '\u0000pin:' + ref);
  }
  /* 不同网络的标签之间必须留出 MIN_GAP，否则文字会叠在一起看不清 …见 references/sch-layout-notes.md */
  const MIN_GAP = 20;
  /* 已放短导线的几何（2026-10-16 修）：标签只查"不穿引脚"还不够 ——
     实测 VEE 的 90u 短导线横穿 GND 标签锚点 → EDA 把两根线并成一个网
     （DRC ONENETNAME "VEE、GND"）。这里记录每条已放短导线，
     新落点必须：① 自己的线段不穿任何已放标签锚点；② 自己不被任何已放线段穿过。
     （placedStubs 表已在上方连线段声明：实线段与标签短线共用，标签落点因此也
     自动避开已建实线——防止标签短线与实线交叉并网。） */
  const segHasPoint = (x0, y0, x1, y1, px, py) => {
    if (x0 === x1) return px === x0 && py >= Math.min(y0, y1) && py <= Math.max(y0, y1);
    if (y0 === y1) return py === y0 && px >= Math.min(x0, x1) && px <= Math.max(x0, x1);
    return false;
  };
  /* 同网标签锚点不算障碍（2026-10-19，通用）：netLabel 是「同名即同网」，
     本网短线经过本网另一个标签锚点不会短接任何东西。此前一律拒绝，
     导致同网多引脚在密集布局下互相把对方的标签候选否掉，引脚进不了网表。
     pointOnStub / stubsCross / farEnough 早已按同网豁免，这里补齐同一口径。 */
  const stubHitsLabel = (x0, y0, x1, y1, net) => {
    for (const [k, held] of labelTaken) {
      /* 引脚占位（值以 \u0000pin: 开头）交给 crossesPin 判 —— 那里有同网豁免；
         这里只判「别的标签锚点」，否则同网引脚会把标签候选全部否掉。 */
      if (String(held).startsWith('\u0000')) continue;
      if (net !== undefined && held === net) continue;   // 同网标签不算障碍
      const c = k.indexOf(',');
      const px = Number(k.slice(0, c)), py = Number(k.slice(c + 1));
      if (px === x0 && py === y0) continue;            // 自己的起点
      if (segHasPoint(x0, y0, x1, y1, px, py)) return true;
    }
    return false;
  };
  const pointOnStub = (px, py, net) => placedStubs.some((g) => g.net !== net && segHasPoint(g.x0, g.y0, g.x1, g.y1, px, py));
  /* 线×线十字交叉也会并网（2026-10-16 AD834 实测：GND/Y1_IN/Y2_IN/W_CT 被连成一网）。
     两条短导线都是轴对齐的，一横一竖才算交叉；平行/共线由锚点检查覆盖。 */
  /* 共线重叠也算「相碰」（2026-10-19，通用）：两条同向且共线的短线若有重叠区间，
     EDA 会把它们并成一个网对象并报 ONENETNAME（实测 net "OSC_OUT、OSC_OUT"），
     原理图 DRC 不再为 0。十字交叉由下面的逻辑管，这里补共线区间重叠。 */
  const stubsOverlap = (x0, y0, x1, y1, net) => placedStubs.some((g) => {
    if (g.net !== net) return false;
    const aH = y0 === y1, bH = g.y0 === g.y1;
    if (aH !== bH) return false;
    if (aH) {
      if (y0 !== g.y0) return false;
      return Math.min(Math.max(x0, x1), Math.max(g.x0, g.x1))
        > Math.max(Math.min(x0, x1), Math.min(g.x0, g.x1));
    }
    if (x0 !== g.x0) return false;
    return Math.min(Math.max(y0, y1), Math.max(g.y0, g.y1))
      > Math.max(Math.min(y0, y1), Math.min(g.y0, g.y1));
  });
  const stubsCross = (x0, y0, x1, y1, net) => stubsOverlap(x0, y0, x1, y1, net) || placedStubs.some((g) => {
    /* 同网短线【也不许十字交叉】（2026-10-19）：虽然电气无害，但 EDA 会把两条各自带
       同名标签的线并成一个网对象并报 ONENETNAME 警告（实测 net "OSC_OUT、OSC_OUT"），
       原理图 DRC 不再为 0。同网引脚仍可被「经过」（crossesPin 有豁免），只是短线之间不交叉。 */
    const aH = y0 === y1, bH = g.y0 === g.y1;
    if (aH === bH) return false;
    const h = aH ? { y: y0, xa: Math.min(x0, x1), xb: Math.max(x0, x1) }
                 : { y: g.y0, xa: Math.min(g.x0, g.x1), xb: Math.max(g.x0, g.x1) };
    const v = aH ? { x: g.x0, ya: Math.min(g.y0, g.y1), yb: Math.max(g.y0, g.y1) }
                 : { x: x0, ya: Math.min(y0, y1), yb: Math.max(y0, y1) };
    return v.x >= h.xa && v.x <= h.xb && h.y >= v.ya && h.y <= v.yb;
  });
  /* 标签避让按【文字矩形】算（2026-10-16 修）：netLabel 的文字从锚点向右延伸，
     宽度 = 字符数*6+8（上取整到 5u），高约 22u。原来只按"锚点间距 ≥20u"，
     于是两个 7~8 字符的网名并排时会直接压字（用户截图里的 "X1_INGND"）。
     现在要求文字矩形之间留 4u 空隙；同名标签仍可靠近（本来就是同一个网）。 */
  const labelW = new Map();
  /* 文字框是否与任何【已有标签】重叠（含同网）。
     2026-10-19 AD834 实测：同网 GND 标签压在一起会被 EDA 并成一个网对象并报
     ONENETNAME「GND、GND」—— 电气无害但原理图 DRC 不再为 0。 */
  const textHitsAnyLabel = (x, y, w) => {
    const bx1 = x, bx2 = x + (w || 0), by1 = y - 6, by2 = y + 16;
    for (const [k, held] of labelTaken) {
      if (String(held).startsWith('\u0000')) continue;
      const c = k.indexOf(',');
      const hx = Number(k.slice(0, c)), hy = Number(k.slice(c + 1));
      const hx1 = hx, hx2 = hx + (labelW.get(k) || 0), hy1 = hy - 6, hy2 = hy + 16;
      if (!(bx2 + 4 <= hx1 || hx2 + 4 <= bx1 || by2 + 4 <= hy1 || hy2 + 4 <= by1)) return true;
    }
    return false;
  };
  const farEnough = (x, y, net, w) => {
    const bx1 = x, bx2 = x + (w || 0), by1 = y - 6, by2 = y + 16;
    for (const [k, held] of labelTaken) {
      /* 引脚占位不算「已占标签」：它的值以 \u0000 开头、没有文字宽度，
         当成 0 宽标签会把密集布局里的候选全部否掉（2026-10-19 实测 U1.10 因此失败）。
         引脚碰撞由 crossesPin / pinAtPoint 负责，这里只管标签与标签的文字间距。 */
      if (String(held).startsWith('\u0000')) continue;
      if (held === net) continue;
      const c = k.indexOf(',');
      const hx = Number(k.slice(0, c)), hy = Number(k.slice(c + 1));
      const hx1 = hx, hx2 = hx + (labelW.get(k) || 0), hy1 = hy - 6, hy2 = hy + 16;
      if (!(bx2 + 4 <= hx1 || hx2 + 4 <= bx1 || by2 + 4 <= hy1 || hy2 + 4 <= by1)) return false;
    }
    return true;
  };
  /* 候选方向：本器件外侧优先，再退化为四向；每个方向按 LABEL_STUB 的整数倍外推。 …见 references/sch-layout-notes.md */
  /* 所有引脚坐标（含自身）：短线是 WIRE，穿过【异网】引脚会把两个网短接，必须排除。
     同网引脚不算障碍（2026-10-19 修，通用）：标签短线接到/穿过同一网络的另一个引脚，
     电气上就是本网的一部分，不会短接任何东西。此前一律按障碍拒绝，导致密集布局下
     邻近的同网引脚（如 U1 左列旁的晶振负载电容）把标签候选全部否掉，该引脚最终进不了网表。
     该判定只依赖输入的 nets，与具体工程无关。 */
  const allPins = [];
  const pinNetOf = new Map();
  for (const n of (C.nets || C.expectGroups || [])) {
    for (const p of (n.pins || [])) pinNetOf.set(String(p), String(n.name));
  }
  for (const [ref, v] of Object.entries(placed)) {
    for (const [pn, p] of Object.entries(v.pins || {})) {
      p.net = pinNetOf.get(ref + '.' + pn);
      allPins.push(p);
    }
  }
  /* 线段（轴对齐）是否穿过除自身以外的【异网】引脚；同网引脚放行。 */
  const crossesPin = (x0, y0, x1, y1, net) => {
    for (const p of allPins) {
      if (p.x === x0 && p.y === y0) continue;               // 起点自身
      if (net !== undefined && p.net !== undefined && p.net === net) continue;  // 同网不算障碍
      if (x0 === x1 && p.x === x0 && Math.min(y0, y1) <= p.y && p.y <= Math.max(y0, y1)) return true;
      if (y0 === y1 && p.y === y0 && Math.min(x0, x1) <= p.x && p.x <= Math.max(x0, x1)) return true;
    }
    return false;
  };
  /* 标签落点不许压在引脚上（2026-10-19，通用）：允许短线「经过」同网引脚（电气无害），
     但标签锚点若正好落在某个引脚上，文字会盖住那个引脚。只看几何，与具体工程无关。 */
  const pinAtPoint = (x, y) => allPins.some((p) => p.x === x && p.y === y);
  /* 引脚 → 所属模块框：标签必须留在本框内（否则短线会穿框、甚至跨到别的模块）。 */
  const boxByRef = new Map();
  for (const rec of (out.regions || [])) if (rec.box) for (const r of (rec.refs || [])) boxByRef.set(r, rec.box);
  const regionBoxes = (out.regions || []).filter((r) => r.box).map((r) => r.box);
  for (const w of labelWires) {
    const anchor = w.path[0];
    try {
      const a = resolve(anchor);
      const ref = String(anchor).split('.')[0];
      const pb = pinBoxOf(ref);
      /* 严格只沿【本器件的外侧方向】放置标签，绝不允许换向。
         换向会让标签落到器件内部：netLabel 的文字是从锚点【向右延伸】的
         （createNetLabel 只有 x/y/net 三个参数，没有对齐选项，Attribute 也只有 getter），
         所以左侧引脚一旦改用「向右」方向，文字就会压进芯片符号里
         （2026-10-16 用户截图实测：OSC_IN/OSC_OUT/NRST 三条标签压进 U1）。
         另外，向左放时锚点还要多退一个【文字宽度】，否则文字右端仍会盖住引脚。 */
      let ux = 0, uy = 0;
      if (pb) {
        if (a.x <= pb.x1) ux = -1;
        else if (a.x >= pb.x2) ux = 1;
        else if (a.y <= pb.y1) uy = -1;
        else uy = 1;
      } else { uy = 1; }
      /* 文字宽度上取整到 5u：左侧引脚要把锚点左移一个文字宽度，
         非 5 倍数会让实际线长出现 55/85 这类零头（用户 2026-10-16 反馈"线不等长"）。
         取整后线长恒为「档位 + 5 的倍数」，观感整齐且全部落在网格上。 */
      const textW = Math.ceil((String(w.netLabel).length * 6 + 8) / 5) * 5;
      /* 候选位置：① 先沿本器件外侧方向逐级外推；
                     ② 外侧走不通（密集并排的小件，向右必穿过邻居）就改【垂直方向】——
                        水平排列的 0603 上下是空的，垂直放短线不会穿过左右邻居。
         绝不允许回退到「标签贴在引脚上」：那等于零长短线，会让标签与引脚同点，
         实测把 7 个电容脚（C1/C2/C3/C6/C7/C10/D1 的 .2 脚）从网表里弄丢。 */
      /* 锚点基准 X：引脚在器件【左侧】时，文字向右延伸，锚点必须再左移一个文字宽度，
         否则文字右端会盖住引脚/器件（netLabel 没有对齐选项，文字永远向右长）。 */
      const baseX = (ux === -1) ? a.x - textW : a.x;
      /* 短线长度只取【固定档位】30/60/90：视觉整齐，也便于人工核对。
         （原来用 20u 连续步进，产生 30/35/50/55/70/95… 参差不齐的长度。） */
      const LENS = [30, 60, 90];
      const cands = [];
      /* 左侧引脚（ux=-1）单独处理：文字必须放在引脚左边且不能盖住引脚，
         若用「档位 + 文字宽」会得到 90/120/140… 长短不齐（用户 2026-10-16 反馈）。
         改为【锚点固定在引脚左侧 90u】，线长恒为 90，文字右边缘自然落在引脚左边。
         90u ≥ 最长网络名（7 字符 → 文字宽 50）+ 15，故不会盖住引脚。 */
      const LEFT_FIX = 90;
      if (ux === -1) {
        cands.push([a.x - LEFT_FIX, a.y]);
        for (const L of [120, 150]) cands.push([a.x - L, a.y]);
      } else {
        for (const L of LENS) cands.push([baseX + ux * L, a.y + uy * L]);
      }
      /* 外侧方向被挡住时（水平并排的 0603 电容就是这种），改【引脚正上/正下方】放：
         垂直候选用引脚自己的 X（不是左移后的 baseX），否则会被左邻居的标签挡住。
         垂直短线是正交的，不会穿过左右邻居。 */
      for (const L of LENS) {
        if (ux !== 0) { cands.push([a.x, a.y + L]); cands.push([a.x, a.y - L]); }
        else { cands.push([a.x + L, a.y]); cands.push([a.x - L, a.y]); }
      }
      /* 密集块里前 9 个候选可能全被否掉 → 再按 30u 档位向外多试一档，
         仍是有规律的档位（120/150/180），不引入 55/85 这类零头长度。 */
      for (const L of [120, 150, 180]) {
        for (const [ex, ey] of (ux === -1 ? [[-1, 0], [0, 1], [0, -1]] : [[ux, uy], [0, 1], [0, -1], [-1, 0], [1, 0]])) {
          const xo = ex === -1 ? -(L + textW) : ex * L;
          cands.push([a.x + xo, a.y + ey * L]);
        }
      }
      let lx = null, ly = null;
      for (const [rawX, rawY] of cands) {
        /* 落点吸附 5u 网格：参考工程 579 个图元的 x 100% / y 99% 都是 5 的倍数；
           左侧标签要减一个文字宽度，不吸附会得到 629 这类坐标 → DRC NETOBJECTONGRID。 */
        const cx2 = Math.round(rawX / 5) * 5;
        const cy2 = Math.round(rawY / 5) * 5;
        if (cx2 < EDGE || cx2 > PAGE_W - EDGE || cy2 < EDGE || cy2 > PAGE_H - EDGE) continue;
        const held = labelTaken.get(cx2 + ',' + cy2);
        /* 标签文字矩形（锚点向右延伸）必须完整落在本框内，且不落进别的模块框。 */
        const own = boxByRef.get(ref) || null;
        const tBox = { x1: cx2, x2: cx2 + textW, y1: cy2 - 6, y2: cy2 + 16 };
        if (own && (tBox.x1 < own.x1 + 15 || tBox.x2 > own.x2 - 15
          || tBox.y1 < own.y1 + 15 || tBox.y2 > own.y2 - 15)) continue;
        if (regionBoxes.some((b) => b !== own && !(tBox.x2 <= b.x1 || b.x2 <= tBox.x1
          || tBox.y2 <= b.y1 || b.y2 <= tBox.y1))) continue;
        if (held !== undefined) continue;
        if (pinAtPoint(cx2, cy2) && !(cx2 === a.x && cy2 === a.y)) continue;
        if (textHitsAnyLabel(cx2, cy2, textW)) continue;
        if (!farEnough(cx2, cy2, w.netLabel, textW) || crossesPin(a.x, a.y, cx2, cy2, w.netLabel)
          || stubHitsLabel(a.x, a.y, cx2, cy2, w.netLabel) || pointOnStub(cx2, cy2, w.netLabel)
          || stubsCross(a.x, a.y, cx2, cy2, w.netLabel)) continue;
        if (cx2 === a.x && cy2 === a.y) { lx = cx2; ly = cy2; break; }
        /* 编辑器拒绝≠几何拒绝（ad834clean3 实测 R11.2 'create failed!'）：建线失败换下一个候选 */
        try { await eda.sch_PrimitiveWire.create([a.x, a.y, cx2, cy2]); }
        catch (e) { out.labelStubs.push({ pin: anchor, error: String((e && e.message) || e) + '@' + cx2 + ',' + cy2 }); continue; }
        placedStubs.push({ x0: a.x, y0: a.y, x1: cx2, y1: cy2, net: w.netLabel });
        lx = cx2; ly = cy2; break;
      }
      if (lx === null) {
        /* 兜底（2026-10-16 修）：原来直接 clamp 到本框内，【绕过了 crossesPin】——
           画出的短导线会穿过别的引脚，把两个网短接（AD834 工程实测 7 条 DRC ONENETNAME：
           P1.1/P1.2 的 90u 短导线横穿 LED2/R11 的引脚，把 VEE/GND/LED2_A 并成一个网）。
           新兜底：在本框内枚举 4 方向 × 30/60/90/120/150/180，
           硬约束（出框 / 落在引脚上 / 穿过别的引脚）一律不放松，
           软约束（与其他标签 ≥20u）尽量满足；确实挤不下就取最优解并留档，不静默乱放。 */
        const own = boxByRef.get(ref) || null;
        const dirs = [[-1, 0], [1, 0], [0, 1], [0, -1]];
        const picked = [];
        for (let di = 0; di < dirs.length; di++) {
          const [dx2, dy2] = dirs[di];
          for (const L of [30, 60, 90, 120, 150, 180]) {
            let rx = a.x + dx2 * (L + (dx2 === -1 ? textW : 0));
            let ry = a.y + dy2 * L;
            if (own) {
              rx = Math.min(Math.max(rx, own.x1 + 15), Math.max(own.x1 + 15, own.x2 - 15 - textW));
              ry = Math.min(Math.max(ry, own.y1 + 20), Math.max(own.y1 + 20, own.y2 - 20));
            }
            const qx = Math.round(rx / 5) * 5, qy = Math.round(ry / 5) * 5;
            if (qx < EDGE || qx > PAGE_W - EDGE || qy < EDGE || qy > PAGE_H - EDGE) continue;
            if (qx === a.x && qy === a.y) continue;
            if (pinAtPoint(qx, qy) && !(qx === a.x && qy === a.y)) continue;
            if (textHitsAnyLabel(qx, qy, textW)) continue;
            if (crossesPin(a.x, a.y, qx, qy, w.netLabel)) continue;
            if (stubHitsLabel(a.x, a.y, qx, qy, w.netLabel)) continue;
            if (pointOnStub(qx, qy, w.netLabel)) continue;
            if (stubsCross(a.x, a.y, qx, qy, w.netLabel)) continue;
            const soft = (labelTaken.get(qx + ',' + qy) === undefined) && farEnough(qx, qy, w.netLabel, textW) ? 0 : 1;
            picked.push({ soft, L, di, qx, qy });
          }
        }
        picked.sort((m, n) => (m.soft - n.soft) || (m.L - n.L) || (m.di - n.di) || (m.qy - n.qy) || (m.qx - n.qx));
        for (const pk of picked) {
          if (pk.qx === a.x && pk.qy === a.y) { lx = pk.qx; ly = pk.qy; break; }
          try { await eda.sch_PrimitiveWire.create([a.x, a.y, pk.qx, pk.qy]); }
          catch (e) { continue; }
          placedStubs.push({ x0: a.x, y0: a.y, x1: pk.qx, y1: pk.qy, net: w.netLabel });
          lx = pk.qx; ly = pk.qy;
          if (pk.soft) out.labelFalls.push({ pin: anchor, net: w.netLabel, at: [lx, ly], relaxed: 'label-gap' });
          break;
        }
/* L 形兜底（2026-10-19，通用）：单段候选全被否掉时，允许「先横后竖 / 先竖后横」的两段折线，
   从密集引脚列里绕出去（例如 48 脚 MCU 左列每 10u 一个引脚，单段永远出不去）。
   两段都要过与单段相同的硬约束；标签落点仍不许压在引脚上。
   纯几何搜索，不读任何具体工程的位号或坐标。 */
if (lx === null) {
  const ownL = boxByRef.get(ref) || null;
  const midSeen = new Set();
  const dirs4 = [[-1, 0], [1, 0], [0, 1], [0, -1]];
  const lPicked = [];
  for (const [mx0, my0] of dirs4) {
    for (const L1 of [30, 60, 90, 120, 150, 180, 210, 240]) {
      let mx = a.x + mx0 * (L1 + (mx0 === -1 ? textW : 0));
      let my = a.y + my0 * L1;
      if (ownL) {
        mx = Math.min(Math.max(mx, ownL.x1 + 15), Math.max(ownL.x1 + 15, ownL.x2 - 15 - textW));
        my = Math.min(Math.max(my, ownL.y1 + 20), Math.max(ownL.y1 + 20, ownL.y2 - 20));
      }
      mx = Math.round(mx / 5) * 5; my = Math.round(my / 5) * 5;
      const mk = mx + ',' + my;
      if (midSeen.has(mk)) continue;
      midSeen.add(mk);
      if (mx < EDGE || mx > PAGE_W - EDGE || my < EDGE || my > PAGE_H - EDGE) continue;
      if (mx === a.x && my === a.y) continue;
      if (crossesPin(a.x, a.y, mx, my, w.netLabel)) continue;
      if (stubHitsLabel(a.x, a.y, mx, my, w.netLabel)) continue;
      if (pointOnStub(mx, my, w.netLabel)) continue;
      if (stubsCross(a.x, a.y, mx, my, w.netLabel)) continue;
      for (const [nx0, ny0] of dirs4) {
        if (nx0 === mx0 && ny0 === my0) continue;
        for (const L2 of [30, 60, 90, 120, 150]) {
          let qx = mx + nx0 * (L2 + (nx0 === -1 ? textW : 0));
          let qy = my + ny0 * L2;
          if (ownL) {
            qx = Math.min(Math.max(qx, ownL.x1 + 15), Math.max(ownL.x1 + 15, ownL.x2 - 15 - textW));
            qy = Math.min(Math.max(qy, ownL.y1 + 20), Math.max(ownL.y1 + 20, ownL.y2 - 20));
          }
          qx = Math.round(qx / 5) * 5; qy = Math.round(qy / 5) * 5;
          if (qx < EDGE || qx > PAGE_W - EDGE || qy < EDGE || qy > PAGE_H - EDGE) continue;
          if (qx === mx && qy === my) continue;
          if (pinAtPoint(qx, qy) && !(qx === a.x && qy === a.y)) continue;
          const tBoxL = { x1: qx, x2: qx + textW, y1: qy - 6, y2: qy + 16 };
          if (ownL && (tBoxL.x1 < ownL.x1 + 15 || tBoxL.x2 > ownL.x2 - 15
            || tBoxL.y1 < ownL.y1 + 15 || tBoxL.y2 > ownL.y2 - 15)) continue;
          if (regionBoxes.some((b) => b !== ownL && !(tBoxL.x2 <= b.x1 || b.x2 <= tBoxL.x1
            || tBoxL.y2 <= b.y1 || b.y2 <= tBoxL.y1))) continue;
          if (labelTaken.get(qx + ',' + qy) !== undefined) continue;
          if (crossesPin(mx, my, qx, qy, w.netLabel)) continue;
          if (stubHitsLabel(mx, my, qx, qy, w.netLabel)) continue;
          if (pointOnStub(qx, qy, w.netLabel)) continue;
          if (stubsCross(mx, my, qx, qy, w.netLabel)) continue;
          const softL = farEnough(qx, qy, w.netLabel, textW) ? 0 : 1;
          lPicked.push({ softL, span: L1 + L2, mx, my, qx, qy });
        }
      }
    }
  }
  lPicked.sort((m, n) => (m.softL - n.softL) || (m.span - n.span) || (m.qy - n.qy) || (m.qx - n.qx));
  for (const pk of lPicked) {
    try {
      await eda.sch_PrimitiveWire.create([a.x, a.y, pk.mx, pk.my]);
      await eda.sch_PrimitiveWire.create([pk.mx, pk.my, pk.qx, pk.qy]);
    } catch (e) { continue; }
    placedStubs.push({ x0: a.x, y0: a.y, x1: pk.mx, y1: pk.my, net: w.netLabel });
    placedStubs.push({ x0: pk.mx, y0: pk.my, x1: pk.qx, y1: pk.qy, net: w.netLabel });
    lx = pk.qx; ly = pk.qy;
    out.labelFalls.push({ pin: anchor, net: w.netLabel, at: [lx, ly], relaxed: 'L-route', mid: [pk.mx, pk.my] });
    break;
  }
}
        if (lx === null) {
          /* 连一个不穿引脚的位置都没有：如实上报（后续 DRC/网表验收��拦住），仍放在引脚外侧。 */
          /* 穷举兜底（2026-10-19，通用）：在【本器件所属功能框内】按距离从小到大穷举落点，
             硬约束只保留「不穿异网引脚、不落在任何引脚上」——这两条是电气正确性的底线；
             标签文字间距 / 与已放短线的交叉降级为软约束（按软->硬排序取最优并留档）。
             目的：绝不允许出现「标签浮空、引脚进不了网表」这种丢网。 */
          const L = LENS[LENS.length - 1];
          const fx0 = Math.round((baseX + (ux || 0) * L) / 5) * 5;
          const fy0 = Math.round((a.y + (uy || 0) * L) / 5) * 5;
          /* 2026-10-19 修（通用）：此前只设标签坐标、【没有画线】，等于放了个浮空标签 ——
             引脚与标签之间没有导线，该引脚永远进不了网表（真跑实测 U1.10 因此从 PWM_PA0 消失）。
             现在必须真的建一段短线把引脚接出去；连「不穿异网引脚」的直线都找不到时才如实记失败。 */
          const ownE = boxByRef.get(ref) || null;
          const eCands = [];
          for (const L2 of [30, 60, 90, 120, 150, 180, 210, 240, 270, 300]) {
            for (const [ex, ey] of [[-1, 0], [1, 0], [0, 1], [0, -1]]) {
              let rx = a.x + ex * (L2 + (ex === -1 ? textW : 0));
              let ry = a.y + ey * L2;
              if (ownE) {
                rx = Math.min(Math.max(rx, ownE.x1 + 15), Math.max(ownE.x1 + 15, ownE.x2 - 15 - textW));
                ry = Math.min(Math.max(ry, ownE.y1 + 20), Math.max(ownE.y1 + 20, ownE.y2 - 20));
              }
              const qx = Math.round(rx / 5) * 5, qy = Math.round(ry / 5) * 5;
              if (qx < EDGE || qx > PAGE_W - EDGE || qy < EDGE || qy > PAGE_H - EDGE) continue;
              if (qx === a.x && qy === a.y) continue;
              if (crossesPin(a.x, a.y, qx, qy, w.netLabel)) continue;   // 硬：不穿异网引脚
              if (pinAtPoint(qx, qy)) continue;                          // 硬：不落在引脚上
              const tBoxE = { x1: qx, x2: qx + textW, y1: qy - 6, y2: qy + 16 };
              let softE = 0;
              if (ownE && (tBoxE.x1 < ownE.x1 + 15 || tBoxE.x2 > ownE.x2 - 15
                || tBoxE.y1 < ownE.y1 + 15 || tBoxE.y2 > ownE.y2 - 15)) softE += 1;
              if (labelTaken.get(qx + ',' + qy) !== undefined) softE += 1;
              if (!farEnough(qx, qy, w.netLabel, textW)) softE += 1;
              /* 同网标签也不许文字框重叠（2026-10-19 AD834 实测）：两条 GND 标签压在一起时，
                 EDA 会把它们并成一个网对象并报 ONENETNAME「GND、GND」，原理图 DRC 不为 0。
                 同网电气无害，但排版上不该压字，所以按软代价排到后面去。 */
              for (const [k2, held2] of labelTaken) {
                if (String(held2).startsWith('\u0000')) continue;
                const c2 = k2.indexOf(',');
                const hx2 = Number(k2.slice(0, c2)), hy2 = Number(k2.slice(c2 + 1));
                const hw2 = labelW.get(k2) || 0;
                if (!(tBoxE.x2 + 4 <= hx2 || hx2 + hw2 + 4 <= tBoxE.x1
                  || tBoxE.y2 + 4 <= hy2 - 6 || hy2 + 16 + 4 <= tBoxE.y1)) { softE += 1; break; }
              }
              if (stubHitsLabel(a.x, a.y, qx, qy, w.netLabel)) softE += 1;
              if (pointOnStub(qx, qy, w.netLabel)) softE += 1;
              if (stubsCross(a.x, a.y, qx, qy, w.netLabel)) softE += 1;
              eCands.push({ softE, L2, qx, qy });
            }
          }
          eCands.sort((m, n) => (m.softE - n.softE) || (m.L2 - n.L2) || (m.qy - n.qy) || (m.qx - n.qx));
          for (const pk of eCands) {
            try { await eda.sch_PrimitiveWire.create([a.x, a.y, pk.qx, pk.qy]); }
            catch (e) { continue; }
            placedStubs.push({ x0: a.x, y0: a.y, x1: pk.qx, y1: pk.qy, net: w.netLabel });
            lx = pk.qx; ly = pk.qy;
            out.labelFalls.push({ pin: anchor, net: w.netLabel, at: [lx, ly],
              relaxed: pk.softE ? 'exhaustive-soft' : 'exhaustive', soft: pk.softE });
            break;
          }
          if (lx === null) out.labelFails.push({ pin: anchor, net: w.netLabel, at: [fx0, fy0], reason: 'no spot without crossing an alien pin' });
        }
      }

      if (lx === null) {
        out.labelFails.push({ pin: anchor, net: w.netLabel, reason: 'no spot / stub create failed' });
        continue;
      }
      labelTaken.set(lx + ',' + ly, w.netLabel);
      labelW.set(lx + ',' + ly, textW);
      out.labelStubs.push({ pin: anchor, to: [lx, ly] });
      await eda.sch_PrimitiveAttribute.createNetLabel(lx, ly, w.netLabel);
      placedLabelPins.add(anchor);
      madeLabels.push({ net: w.netLabel, pin: anchor });
    } catch (e) {
      out.labelFails.push({ pin: anchor, net: w.netLabel, reason: String((e && e.message) || e) });
    }
  }
  out.netLabels = madeLabels;
  /* L2 终检（如实上报，不静默）：既没实线也没成功放签的引脚 */
  {
    const labelledPins = placedLabelPins;
    out.uncoveredPins = [];
    for (const [ref, v] of Object.entries(placed)) {
      for (const pn of Object.keys(v.pins || {})) {
        const key = ref + '.' + pn;
        if (!wiredPinSet.has(key) && !labelledPins.has(key)) out.uncoveredPins.push(key);
      }
    }
  }
  cp('netlabels');



  const made = [];
  let failed = lineWires.map((w) => ({ w, pts: orthoPath(w.path.map(resolve), w.id) }));
  out.wireRounds = 0;
  for (let round = 1; round <= 3 && failed.length; round++) {
    if (round > 1) await sleep(5000);
    out.wireRounds = round;
    const remaining = [];
    for (let i = 0; i < failed.length; i++) {
      const pts = failed[i].pts;
      if (pts.length < 2) { remaining.push({ w: failed[i].w, pts, error: 'degenerated' }); continue; }
      let wr = null, lastErr = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          wr = await eda.sch_PrimitiveWire.create(pts.flatMap(p => [p.x, p.y]));
          if (wr && wr.getState_PrimitiveId()) { lastErr = null; break; }
          lastErr = 'falsy result';
        } catch (e) { lastErr = String(e.message || e); wr = null; }
        if (attempt < 3) await sleep(1200);
      }
      if (wr && wr.getState_PrimitiveId()) {
        made.push({ id: failed[i].w.id, net: wr.getState_Net(), pid: wr.getState_PrimitiveId(), pts: pts.map(p => `${p.x},${p.y}`) });
        if (made.length % 10 === 0) { try { await eda.sch_Document.save(); } catch (e) { /* 落盘失败不拦截 */ } }
      } else {
        remaining.push({ w: failed[i].w, pts, error: lastErr });
      }
    }
    failed = remaining;
    if (failed.length) { try { await eda.sch_Document.save(); await sleep(3000); } catch (e) { /* 忽略 */ } }
  }
  out.wires = made;
  out.wireFailed = failed.map((f) => ({ id: f.w.id, error: f.error }));
  cp('wire');
  out.saved = await eda.sch_Document.save();
  if (failed.length) {
    /* 已成功的线已落盘保留；失败清单如实上报（修复后可对失败线单独补画）。 */
    out.error = `wires failed(3轮): ${failed.map(f => f.w.id + '(' + f.error + ')').join(', ')}`;
    return out;
  }
  const comps = await eda.sch_PrimitiveComponent.getAll();
  out.readback = {
    designators: comps.map(c => c.getState_Designator() || c.getState_ComponentType()),
    wireGroups: (await eda.sch_PrimitiveWire.getAllPrimitiveId()).length,
  };
  cp('save');
  out.ok = true;
  return out;
} catch (e) { out.error = String(e.message || e); out.stack = String(e.stack || '').slice(0, 600); return out; }
