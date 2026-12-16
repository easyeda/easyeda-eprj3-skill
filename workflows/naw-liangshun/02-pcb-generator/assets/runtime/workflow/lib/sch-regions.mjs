/**
 * sch-regions.mjs —— 原理图「分级 + 中心扩散 + 功能分区」布局内核。
 *
 * 设计依据（实测自工程师板 wei-pcb-ai-20261013-140032，本机 lceda-pro 工程目录）：
 *   · 主控放页中心（竖直正中、水平给外围让位），外围功能模块环绕；
 *   · 每个功能模块画一个矩形框 + 框上沿下方 30u 处一条区域标题；
 *   · 模块内器件走 60u 等距栅格，模块之间上下净空 55~65u。
 * 本文件全部为纯函数（无随机、无 IO），便于单测。
 *
 * 坐标系：嘉立创专业版原理图页 yAxisDirection="up"，即 +Y 向上；
 *         页内可用矩形 x∈[margin, pageW-margin]，y∈[margin, pageH-margin]。
 * 单位：u（1u = 10 mil = 0.254 mm）。
 */

export const CELL = 60;              // 模块内器件栅格步进（实测 60u）
export const DEFAULTS = {
  margin: 60,          // 页边内缩（rules.generated.mjs pageMarginRecommended_u）
  ringGap: 55,         // 环/上下相邻模块净空（实测 55~65u）
  sideGap: 40,         // 左右相邻模块净空（实测 10~175u，取 40）
  boxPadding: 60,      // 框相对内容外扩（实测 45~85u）
  outerBandW: 400,     // 外围带宽预留（主控水平让位用）
  titleOffsetX: 60,    // 标题相对框左边偏移（实测 45~85u）
  titleOffsetY: 30,    // 标题在框上沿下方（实测 39/39 = 30u）
  minMargin: 64,       // 主控本体四周最小留白（实测最小值）
};

const POWER_HINT = /(LDO|DCDC|DC-?DC|BUCK|BOOST|REGULATOR|AMS1117|TPS|MP2\d|RT\d|SGM|XC62|SY8|LM25|SPX)/i;
const FUNC_PREFIX = /^(U|X|Y|J|P|CN|CON|USB|SW|K|LED|BT|BAT|RF|H)\d*/i;
const PASSIVE_PREFIX = /^(R|C|L|D|FB)\d*$/i;
const LED_PREFIX = /^LED\d*$/i;

const refOf = (pin) => String(pin).split('.')[0];

/** 电源/地判定：这些是"全局网"，既是布局连接的分界，也是命名/吸附时要忽略的网。 */
export const isSupplyNet = (n) => /^(GND|AGND|DGND|PGND|VSS|VEE|VCC|VDD|VBUS|VIN|VOUT|AVCC|VBAT|VS_[PN]|[+-]?\d+V\d*|P\d+V\d*)$/i.test(String(n || '').trim());

/** 每个器件的连网统计：netCount = 参与的网络数，pinCount = 出现的引脚条目数。 */
export function netStats(nets) {
  const m = new Map();
  for (const n of nets || []) {
    const seen = new Set();
    for (const p of n.pins || []) {
      const r = refOf(p);
      if (!m.has(r)) m.set(r, { netCount: 0, pinCount: 0 });
      const s = m.get(r);
      s.pinCount++;
      if (!seen.has(r)) { s.netCount++; seen.add(r); }
    }
  }
  return m;
}

/** 主控 = 连网最多、其次引脚最多的器件；并列时优先 U 前缀，再按位号字典序（保证确定性）。 */
export function pickMainRef(components, nets) {
  const stats = netStats(nets);
  let best = null;
  for (const c of components || []) {
    const s = stats.get(c.ref) || { netCount: 0, pinCount: 0 };
    const score = [s.netCount, s.pinCount, /^U/i.test(c.ref) ? 1 : 0];
    if (!best || cmp3(score, best.score) > 0 || (cmp3(score, best.score) === 0 && c.ref < best.ref)) {
      best = { ref: c.ref, score };
    }
  }
  return best ? best.ref : null;
}

function cmp3(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

/**
 * 器件等级判定。
 *   tier1 主控 / tier2 功能电路 / tier3 滤波阻容 / tier4 供电模块
 * 一个器件只归一档，优先级 1 > 4 > 2 > 3（电源 IC 归 4 而不是 2）。
 * @returns {{tier:number, why:string}}
 */
export function tierOf(ref, comp = {}, nets = [], ctx = {}) {
  const stats = ctx.stats || netStats(nets);
  const s = stats.get(ref) || { netCount: 0, pinCount: 0 };
  const part = String(comp.part || comp.partId || '');
  if (ctx.mainRef && ref === ctx.mainRef) return { tier: 1, why: '连网/引脚最多，判为主控' };
  const isPower = POWER_HINT.test(part) || /^(U|IC)\d+$/.test(ref) && POWER_HINT.test(part);
  if (isPower) return { tier: 4, why: '电源变换器（型号命中电源关键字）' };
  if (LED_PREFIX.test(ref)) return { tier: 2, why: '指示灯，属功能器件' };
  if (PASSIVE_PREFIX.test(ref)) return { tier: 3, why: '阻容感/二极管，属滤波去耦' };
  if (FUNC_PREFIX.test(ref) || s.pinCount >= 3) return { tier: 2, why: '承载功能（IC/连接器/晶振等）' };
  return { tier: 3, why: '其他小器件，按滤波去耦处理' };
}

/* ── 分块：把器件按「主控 / 各功能 IC / 其去耦」组织成模块 ───────────── */

const sharedNets = (a, b, nets) => {
  let n = 0;
  for (const net of nets || []) {
    const pins = (net.pins || []).map(refOf);
    if (pins.includes(a) && pins.includes(b)) n++;
  }
  return n;
};

/** 规则模板的区域名（业务名应由调用方/模型提供，这里只兜底）。 */
export function templateName(block, nets) {
  const refs = block.refs;
  /* 晶振命名只给【专门的晶振块】：信号链合成一块后，主控块里也会含 X1，
     不加这个限制就会把整个主控块叫成"晶振"（2026-10-16 单测抓到）。 */
  const xtalish = refs.some((r) => /^(X|Y)\d*$/i.test(r) || /X?TAL|OSC/i.test(r));
  if (xtalish && refs.every((r) => /^(X|Y|R|C|L|D|FB)\d*$/i.test(r))) return '晶振';
  if (refs.every((r) => /^(R|C|L|D|FB)\d*$/i.test(r))) {
    /* 纯阻容块优先用【信号网】命名（如 VIN_A RC 滤波）；只有拿不到信号网才用电源网
       （"3V3 去耦"）。2026-10-16：两路并联滤波曾被两块都叫成 "GND 去耦"，读不出区别。 */
    const owns = (n) => (n.pins || []).some((q) => refs.includes(refOf(q)));
    const SUP = /^(GND|AGND|DGND|PGND|VSS|VEE|VCC|VDD|VBUS|VIN|VOUT|AVCC|VBAT|VS_[PN]|[+-]?\d+V\d*|P\d+V\d*)$/i;
    const sig = (nets || []).find((n) => owns(n) && !SUP.test(String(n.name || '')));
    const pwr = (nets || []).find((n) => owns(n) && /^(GND|VCC|[+0-9.]+V)/i.test(String(n.name || '')));
    if (sig) return String(sig.name) + ' RC 滤波';
    return pwr ? String(pwr.name) + ' 去耦' : 'RC 滤波';
  }
  /* 电源入口 / 指示电路的通用命名（2026-10-16）：这类块通常是
     「端子 + 体电容 + 限流电阻 + 指示灯」，按锚点硬叫 "P1 功能电路" 读不懂。
     只在非主功能块上生效，避免把主控块（里面也常有 LED/3V3）叫成电源块。 */
  if (block.tier !== 1) {
    const netNames = new Set((nets || []).filter((n) => (n.pins || []).some((q) => refs.includes(refOf(q))))
      .map((n) => String(n.name || '').toUpperCase()));
    const hasLed = refs.some((r) => LED_PREFIX.test(r));
    const hasSupply = [...netNames].some((n) => /^(VDD|VCC|VEE|VSS|VBUS|VBAT|[+-]?\d+V\d*|P\d+V\d*)$/.test(n));
    if (hasLed && hasSupply) return '电源入口与指示';
    if (hasLed) return '指示电路';
    if (hasSupply) return block.anchor + ' 电源入口';
  }
  if (block.tier === 4) return block.anchor + ' 供电';
  if (block.tier === 1) {
    /* 只有锚点确实是「主控 IC」时才叫主控——用 U/IC 前缀判断。
       全无源电路（例如三路 RC 滤波 + 排针）里 tier1 可能是个排针，
       硬叫「主控」会误导（2026-10-16 通用性验证发现）。 */
    if (/^(U|IC)\d+/i.test(block.anchor)) return '主控';
    return block.anchor + ' 功能电路';
  }
  return block.anchor + ' 功能电路';
}

/**
 * 把器件组织成功能模块：先立主控，再立各功能 IC，然后把滤波/去耦件
 * 归到「与之共享网络最多的那个模块」（PCB 侧 pcb-auto-place.mjs 同类思路）。
 * 保证：每个 ref 恰好属于一个模块，Σ模块器件数 == 器件总数。
 */
export function buildBlocks({ components, nets, titles = null, mainRef = null, groups = null }) {
  const comps = components || [];
  const stats = netStats(nets);
  const main = mainRef || pickMainRef(comps, nets);
  const ctx = { stats, mainRef: main };
  const tierMap = new Map();
  for (const c of comps) tierMap.set(c.ref, tierOf(c.ref, c, nets, ctx));

  /* ── 调用方声明的功能分区（可选）────────────────────────────────
     分工：算法负责几何（中心 / 等级 / 扩散 / 框尺寸 / 标签落点），
     语义（哪些器件属于同一条功能电路）由电路描述本身给出。
     groups = [{ name, refs: [...] }]：组间互斥；未列出的器件按共享网络数就近归块，
     因此「每个 ref 恰好属于一个模块」的不变量仍然成立。
     不提供 groups → 完全走下面的自动分块，行为与之前一致。
     注意：工作流里没有为任何具体工程写死的分区，分区来自输入。 */
  if (Array.isArray(groups) && groups.length) {
    const known = new Set(comps.map((c) => c.ref));
    const prio = { 1: 0, 4: 1, 2: 2, 3: 3 };
    const anchorScore = (r) => {
      const st = stats.get(r) || { netCount: 0, pinCount: 0 };
      return [prio[tierMap.get(r).tier] ?? 9, -st.netCount, -st.pinCount, r];
    };
    const used = new Set();
    const blocks = [];
    for (const g of groups) {
      const refs = (g.refs || []).filter((r) => known.has(r) && !used.has(r));
      if (!refs.length) continue;
      for (const r of refs) used.add(r);
      const anchor = refs.includes(main) ? main : refs.slice().sort((a, b) => {
        const A = anchorScore(a), B = anchorScore(b);
        for (let i = 0; i < A.length; i++) if (A[i] !== B[i]) return A[i] < B[i] ? -1 : 1;
        return 0;
      })[0];
      blocks.push({ anchor, refs: refs.slice(), tier: 0, name: (typeof g.name === 'string' && g.name) || null });
    }
    if (blocks.length) {
      for (const c of comps) {
        if (used.has(c.ref)) continue;
        let best = null;
        for (const b of blocks) {
          const sN = sharedNets(c.ref, b.anchor, nets);
          if (sN > 0 && (!best || sN > best.s || (sN === best.s && b.anchor < best.a))) best = { a: b.anchor, s: sN };
        }
        (best ? blocks.find((b) => b.anchor === best.a) : blocks[0]).refs.push(c.ref);
      }
      for (const b of blocks) {
        b.tier = b.refs.includes(main) ? 1 : tierMap.get(b.anchor).tier;
        const t = titles && typeof titles === 'object' ? titles[b.anchor] : null;
        b.name = b.name || t || templateName(b, nets);
        b.refs.sort();
      }
      blocks.sort((a, b) => (a.tier - b.tier) || (a.anchor < b.anchor ? -1 : 1));
      return { blocks, mainRef: main, tiers: tierMap, stats };
    }
  }

  /* ── 自动分块 v2：按【信号链连通分量】分块（2026-10-16 用户反馈驱动）──────
     问题：v1 给每个 tier2/tier4 锚点各开一块 → 简单电路被切碎
     （AD834 实测 10 个框：J1/J2/J4/J5/B1/LED1/LED2 各占一块），
     "输入→核心→输出"明明是一条链，读者却要跨 5 个框追信号。
     原则：**模块数由功能决定，不由器件数/锚点数决定**
       ① 电源/地是全局网，不构成功能连接；
       ② 其余网络把器件连成连通分量 = 一条功能链；含主控的那条即主功能块
          （输入/核心/输出/端接/去耦全在里面）；
       ③ 链路外分量只有"够格"才单独成块：含电源变换器(tier4)、含 IC/接口锚点、
          或器件数 ≥ MIN_MODULE_DEVICES；
       ④ 其余小分量（去耦 RC、指示 LED…）按共享网络数就近并入 —— 小电阻电容不单列。
     AD834 结果：信号链块 + 电源入口与指示块 = 2 块（v1 是 10 块）。 */

  const ANCHOR_REF = /^(U|IC|J|P|CN|CON|USB|SW|K|BT|BAT|RF|H)\d+$/i;
  /* 门槛取 3：3 件以上且与主链只靠电源/地相连的独立小链（如并联的第二路滤波）
     自己成块；1~2 件的小支路（LED+限流、单只去耦）不单列，就近并入。 */
  const MIN_MODULE_DEVICES = 3;
  /* 并查集：只用信号网连边 */
  const refs = comps.map((c) => c.ref);
  const par = new Map(refs.map((r) => [r, r]));
  const find = (x) => (par.get(x) === x ? x : (par.set(x, find(par.get(x))), par.get(x)));
  const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) par.set(ra < rb ? rb : ra, ra < rb ? ra : rb); };
  for (const n of nets || []) {
    if (isSupplyNet(n.name)) continue;
    const rs = [...new Set((n.pins || []).map(refOf))].filter((r) => par.has(r));
    for (let i = 1; i < rs.length; i++) union(rs[0], rs[i]);
  }
  const comp = new Map();
  for (const r of refs) { const k = find(r); if (!comp.has(k)) comp.set(k, []); comp.get(k).push(r); }
  /* 锚点排序：主控 → IC/接口 → tier4 → tier2 → 其它；再按连网数、位号（确定性）。 */
  const anchorRank = (r) => {
    const t = tierMap.get(r).tier, s = stats.get(r) || { netCount: 0, pinCount: 0 };
    return [r === main ? 0 : 1, ANCHOR_REF.test(r) ? 0 : 1, t === 4 ? 0 : t === 2 ? 1 : 2, -s.netCount, -s.pinCount, r];
  };
  const byRank = (a, b) => {
    const A = anchorRank(a), B = anchorRank(b);
    for (let i = 0; i < A.length; i++) if (A[i] !== B[i]) return A[i] < B[i] ? -1 : 1;
    return 0;
  };
  const mkBlock = (list) => {
    const anchor = list.includes(main) ? main : list.slice().sort(byRank)[0];
    return { anchor, refs: list.slice().sort(), tier: anchor === main ? 1 : tierMap.get(anchor).tier, name: null };
  };
  const blocks = [];
  const coreKey = find(main);
  blocks.push(mkBlock(comp.get(coreKey) || [main]));
  const pending = [];
  for (const [k, list] of comp) {
    if (k === coreKey) continue;
    const strong = list.some((r) => tierMap.get(r).tier === 4)
      || list.some((r) => ANCHOR_REF.test(r)) || list.length >= MIN_MODULE_DEVICES;
    if (strong) blocks.push(mkBlock(list)); else pending.push(list);
  }
  /* 小分量就近并入：按共享网络数；并列时优先主功能块（去耦贴回主控）。 */
  /* 归属权重用【网络特异度】1/网内器件数：局部网（3 个器件）权重大，
     全局电源/地（33 个器件）权重小 —— 否则共享 GND 多的小件会被拉回主控块。
     只跟各模块的锚点比（"贴回它真正服务的那个器件"）。 */
  const anchorWeight = (r, a) => {
    let w = 0;
    for (const n of nets || []) {
      const rs = [...new Set((n.pins || []).map(refOf))];
      if (!rs.includes(r) || !rs.includes(a)) continue;
      w += 1 / Math.max(1, rs.length);
    }
    return w;
  };
  for (const list of pending) {
    let best = null;
    for (const b of blocks) {
      let s = 0;
      for (const r of list) s += anchorWeight(r, b.anchor);
      const isCore = b.anchor === main ? 1 : 0;
      if (!best || s > best.s || (s === best.s && isCore > best.core)) best = { b, s, core: isCore };
    }
    for (const r of list) best.b.refs.push(r);
    best.b.refs.sort();
  }
  for (const b of blocks) {
    const t = titles && typeof titles === 'object' ? titles[b.anchor] : null;
    b.name = t || templateName(b, nets);
  }
  blocks.sort((a, b) => (a.tier - b.tier) || (a.anchor < b.anchor ? -1 : 1));
  return { blocks, mainRef: main, tiers: tierMap, stats };
}

/* ── 中心判定 ───────────────────────────────────────────────── */

export function computeCenter({ pageW, pageH, mainSize = { w: 400, h: 300 }, options = {} }) {
  const o = { ...DEFAULTS, ...options };
  const usableRect = { x1: o.margin, y1: o.margin, x2: pageW - o.margin, y2: pageH - o.margin };
  const cy = (usableRect.y1 + usableRect.y2) / 2;                 // 竖直正中
  let cx = (usableRect.x1 + usableRect.x2) / 2 - o.outerBandW / 2; // 水平给外围让位
  const halfW = mainSize.w / 2;
  cx = Math.max(cx, usableRect.x1 + o.minMargin + halfW);          // 左侧留白
  cx = Math.min(cx, usableRect.x2 - o.outerBandW - halfW);         // 右侧给外围带宽
  return { cx, cy, usableRect };
}

/* ── 中心扩散摆放 ─────────────────────────────────────────────── */

/* 块内栅格步进随器件数自适应（2026-10-16）：器件越多 → 标签越多 →
   60u 栅格会把相邻器件的引脚压到 20~40u，短导线必然互相穿越/压标签。
   ≤8 件保持参考板实测的 60u；9~16 件 90u；>16 件 120u。 */
export const blockCell = (n) => (n <= 8 ? CELL : n <= 16 ? 90 : 120);

/** 3 脚串联链识别：网里恰好一个 2 脚无源件（R/C/L/D/FB）→ 端口—串联件—枢纽。
    这类链必须在布局阶段就排成一条直线（参考模板 J1.1→R3→U1.X1），
    否则运行期画不出实线，只能用标签把电路拆开（见 references/schematic-drawing-rules.md）。 */
export function clusterPlan(refs, nets) {
  const set = new Set(refs);
  const passive = (r) => /^(R|C|L|D|FB)\d+$/i.test(r);
  const deg = (r) => { let c = 0;
    for (const m of nets || []) if ((m.pins || []).some((q) => refOf(q) === r)) c++;
    return c; };
  const out = [];
  for (const n of nets || []) {
    const rs = [...new Set((n.pins || []).map(refOf))].filter((r) => set.has(r));
    if (rs.length !== 3) continue;
    const pas = rs.filter(passive);
    if (pas.length !== 1) continue;
    const others = rs.filter((r) => r !== pas[0]);
    const hub = others.slice().sort((a, b) => (deg(b) - deg(a)) || (a < b ? -1 : 1))[0];
    const port = others.filter((r) => r !== hub)[0];
    if (!hub || !port) continue;
    out.push({ hub, passive: pas[0], port, net: String(n.name || '') });
  }
  return out;
}

/** 块内格网：有串联链时必须留出"枢纽 ±2 格"的空间（至少 5×5）。 */
export const gridOf = (n, perRow, hasCluster) => {
  const base = Math.max(1, Math.ceil(Math.sqrt(n)));
  const cols = hasCluster ? Math.max(base, 5) : Math.min(n, perRow || n);
  const rows = Math.max(Math.ceil(n / cols), hasCluster ? 5 : 1);
  return { cols, rows };
};

const sizeOf = (n, perRow, step = CELL) => {
  const cols = Math.min(n, perRow);
  const rows = Math.ceil(n / perRow);
  return { w: cols * step, h: rows * step, cols, rows };
};

/** 块内器件顺序：从锚点出发沿信号网 BFS（链上相邻的器件，块内也相邻）。
    原来按位号字典序 → C1/C2/C3 会插在信号链中间，读图要来回跳。 */
export function chainOrder(refs, anchor, nets) {
  const set = new Set(refs);
  const link = new Map(refs.map((r) => [r, new Set()]));
  for (const n of nets || []) {
    const rs = [...new Set((n.pins || []).map(refOf))].filter((r) => set.has(r));
    for (let i = 0; i < rs.length; i++) for (let j = i + 1; j < rs.length; j++) {
      link.get(rs[i]).add(rs[j]); link.get(rs[j]).add(rs[i]);
    }
  }
  const out = [], seen = new Set();
  const queue = [set.has(anchor) ? anchor : refs.slice().sort()[0]];
  while (queue.length) {
    const r = queue.shift();
    if (seen.has(r)) continue;
    seen.add(r); out.push(r);
    [...link.get(r)].filter((x) => !seen.has(x))
      .sort((a, b) => (link.get(b).size - link.get(a).size) || (a < b ? -1 : 1))
      .forEach((x) => queue.push(x));
  }
  for (const r of refs.slice().sort()) if (!seen.has(r)) out.push(r);
  return out;
}

function layoutModule(block, box, nets) {
  const gap = DEFAULTS.boxPadding * 0.5;
  const step = block.cell || CELL;
  const n = block.refs.length;
  const clusters = clusterPlan(block.refs, nets);
  const grid = gridOf(n, block.perRow || n, clusters.length > 0);
  const cols = grid.cols, rows = grid.rows;
  const order = chainOrder(block.refs, block.anchor, nets);
  const used = new Set();
  const cellOf = new Map();
  const key = (c, r) => c + ',' + r;
  const free = (c, r) => c >= 0 && r >= 0 && c < cols && r < rows && !used.has(key(c, r));
  const take = (ref, c, r) => { if (!free(c, r)) return false; used.add(key(c, r)); cellOf.set(ref, { c, r }); return true; };
  const c0 = Math.floor((cols - 1) / 2), r0 = Math.floor((rows - 1) / 2);
  take(block.anchor, c0, r0);
  /* ① 串联链先排：枢纽 ±(1,2) 格，串联件在中间、端口在外侧 —— 三者同一轴线，
        这样运行期能把"端口→串联件→枢纽"画成一条实线（规则 R2/R4）。 */
  const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const dirUse = [0, 0, 0, 0];
  clusters.forEach((cl, ci) => {
    const h = cellOf.get(cl.hub);
    if (!h) return;
    for (let k = 0; k < 4; k++) {
      const di = (ci + k) % 4;
      const dc = DIRS[di][0], dr = DIRS[di][1];
      const base = 1 + dirUse[di] * 2;
      const c1 = h.c + dc * base, r1 = h.r + dr * base;
      const c2 = h.c + dc * (base + 1), r2 = h.r + dr * (base + 1);
      if (free(c1, r1) && free(c2, r2)) {
        take(cl.passive, c1, r1); take(cl.port, c2, r2);
        dirUse[di] += 1;
        return;
      }
    }
  });
  /* ② 其余器件：贴着已放置邻居的重心（吸附式簇团）。 */
  const w = new Map(block.refs.map((r) => [r, new Map()]));
  for (const nt of nets || []) {
    if (isSupplyNet(nt.name)) continue;
    const rs = [...new Set((nt.pins || []).map(refOf))].filter((r) => block.refs.includes(r));
    for (let i = 0; i < rs.length; i++) for (let j = i + 1; j < rs.length; j++) {
      w.get(rs[i]).set(rs[j], (w.get(rs[i]).get(rs[j]) || 0) + 1);
      w.get(rs[j]).set(rs[i], (w.get(rs[j]).get(rs[i]) || 0) + 1);
    }
  }
  for (const ref of order) {
    if (cellOf.has(ref)) continue;
    let tx = 0, ty = 0, sw = 0;
    for (const entry of (w.get(ref) || new Map()).entries()) {
      const cl2 = cellOf.get(entry[0]);
      if (!cl2) continue;
      sw += entry[1]; tx += cl2.c * entry[1]; ty += cl2.r * entry[1];
    }
    const dx = sw ? tx / sw - c0 : 0, dy = sw ? ty / sw - r0 : 0;
    const cells = [];
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) if (free(c, r)) cells.push({ c, r, d: Math.abs(c - c0 - dx) + Math.abs(r - r0 - dy) });
    cells.sort((a, b) => (a.d - b.d) || (a.r - b.r) || (a.c - b.c));
    if (cells.length) take(ref, cells[0].c, cells[0].r);
  }
  const pos = new Map();
  for (const entry of cellOf.entries()) {
    const cl2 = entry[1];
    pos.set(entry[0], [Math.round(box.x1 + gap + cl2.c * step + step / 2),
      Math.round(box.y2 - gap - cl2.r * step - step / 2)]);
  }
  return pos;
}


/**
 * 以主控为中心，按 tier 由内向外分环摆放各模块。
 * 环内方位枚举：右 → 下 → 左 → 上（与 pcb-auto-place.mjs 一致）。
 * @returns {{pos:Map<string,[number,number]>, boxes:Map<string,object>, center:object, order:string[]}}
 */
export function placeBlocksByTier({ blocks, nets, mainRef, pageW, pageH, options = {} }) {
  const o = { ...DEFAULTS, ...options };
  const usable = { x1: o.margin, y1: o.margin, x2: pageW - o.margin, y2: pageH - o.margin };
  const perRowMax = Math.max(1, Math.floor((usable.x2 - usable.x1) / (CELL * 3)));
  const list = blocks.map((b) => {
    const perRow = Math.min(Math.max(1, Math.ceil(Math.sqrt(b.refs.length))), perRowMax, b.refs.length);
    const cell = blockCell(b.refs.length);
    const hasCl = clusterPlan(b.refs, nets).length > 0;
    const g2 = gridOf(b.refs.length, perRow, hasCl);
    const sz = { w: g2.cols * cell, h: g2.rows * cell, cols: g2.cols, rows: g2.rows };
    const w = sz.w + o.boxPadding, h = sz.h + o.boxPadding;
    return { ...b, perRow, cell, w, h, size: sz, area: w * h };
  });
  const main = list.find((b) => b.anchor === mainRef) || list[0];
  const center = computeCenter({ pageW, pageH, mainSize: { w: main.w, h: main.h }, options: o });

  /* 一轮打包：主控居中 → 按给定顺序把外围模块放进环位（右→下→左→上）；
     四个环位都越界或与已放模块相压时，在可用区里扫一个「离首选位最近」的空位。
     返回 crowded = 仍相压的模块数（0 = 干净）。 */
  const pack = (rest) => {
    const boxes = new Map();
    const pos = new Map();
    boxes.set(main.anchor, { x1: center.cx - main.w / 2, x2: center.cx + main.w / 2,
      y1: center.cy - main.h / 2, y2: center.cy + main.h / 2 });
    for (const [ref, p] of layoutModule(main, boxes.get(main.anchor), nets)) pos.set(ref, p);
    let B = { ...boxes.get(main.anchor) };
    const order = [main.anchor];
    let crowded = 0;

    for (const item of rest) {
      const b = item.b;
      const cands = [
        { side: 'right', x1: B.x2 + o.sideGap, y1: center.cy - b.h / 2 },
        { side: 'bottom', x1: B.x1, y1: B.y1 - o.ringGap - b.h },
        { side: 'left', x1: B.x1 - o.sideGap - b.w, y1: center.cy - b.h / 2 },
        { side: 'top', x1: center.cx - b.w / 2, y1: B.y2 + o.ringGap },
      ].map((c) => ({ ...c, x2: c.x1 + b.w, y2: c.y1 + b.h }));
      const fits = (c) => c.x1 >= usable.x1 && c.x2 <= usable.x2 && c.y1 >= usable.y1 && c.y2 <= usable.y2;
      const hitBox = (c, gap) => [...boxes.values()].some((bb) =>
        !(c.x2 + gap <= bb.x1 || bb.x2 + gap <= c.x1 || c.y2 + gap <= bb.y1 || bb.y2 + gap <= c.y1));
      let pick = cands.find((c) => fits(c) && !hitBox(c, o.sideGap)) || null;
      if (!pick) {
        /* 兜底扫点：可用区 20u 栅格，按「离首选环位最近」取第一个不越界、不相压的位置。 */
        const STEP = 20;
        const pref = cands[0];
        const spots = [];
        for (let dy = 0; dy + b.h <= usable.y2 - usable.y1 + 1e-9; dy += STEP) {
          for (let dx = 0; dx + b.w <= usable.x2 - usable.x1 + 1e-9; dx += STEP) {
            const c = { x1: usable.x1 + dx, x2: usable.x1 + dx + b.w, y1: usable.y1 + dy, y2: usable.y1 + dy + b.h };
            if (hitBox(c, o.sideGap)) continue;
            spots.push({ c, d: Math.abs(c.x1 - pref.x1) + Math.abs(c.y1 - pref.y1), dx, dy });
          }
        }
        spots.sort((a, z) => (a.d - z.d) || (a.dy - z.dy) || (a.dx - z.dx));
        if (spots.length) pick = spots[0].c;
      }
      if (!pick) pick = cands.find(fits) || cands[0];
      /* 兜底：全部放不下时就地夹进可用区，宁可贴近也不出页。 */
      const shift = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
      const dx = pick.x1 < usable.x1 ? usable.x1 - pick.x1 : pick.x2 > usable.x2 ? usable.x2 - pick.x2 : 0;
      const dy = pick.y1 < usable.y1 ? usable.y1 - pick.y1 : pick.y2 > usable.y2 ? usable.y2 - pick.y2 : 0;
      const box = { x1: pick.x1 + dx, x2: pick.x2 + dx, y1: pick.y1 + dy, y2: pick.y2 + dy, side: pick.side };
      box.x1 = shift(box.x1, usable.x1, usable.x2 - b.w); box.x2 = box.x1 + b.w;
      box.y1 = shift(box.y1, usable.y1, usable.y2 - b.h); box.y2 = box.y1 + b.h;
      box.crowded = hitBox(box, 0);
      if (box.crowded) crowded++;
      boxes.set(b.anchor, box);
      for (const [ref, p] of layoutModule(b, box, nets)) pos.set(ref, p);
      B = { x1: Math.min(B.x1, box.x1), x2: Math.max(B.x2, box.x2),
            y1: Math.min(B.y1, box.y1), y2: Math.max(B.y2, box.y2) };
      order.push(b.anchor);
    }

    /* 全体内容水平居中（主控因此自然左移给右侧让位）。 */
    const shiftX = Math.round(((usable.x1 + usable.x2) / 2) - ((B.x1 + B.x2) / 2));
    for (const [ref, p] of pos) pos.set(ref, [p[0] + shiftX, p[1]]);
    for (const [k, v] of boxes) boxes.set(k, { ...v, x1: v.x1 + shiftX, x2: v.x2 + shiftX });
    return { pos, boxes, order, crowded, center: { ...center, cx: center.cx + shiftX } };
  };

  /* 第一轮：保持既定观感（同层内与主控共享网络多的先摆）。
     第二轮（仅当第一轮出现相压时）：大块优先（FFD）——大模块先占位，小块再填空隙。
     两轮都相压才如实上报，不再静默重叠。 */
  const byShared = list.filter((b) => b !== main)
    .map((b) => ({ b, shared: sharedNets(b.anchor, main.anchor, nets) }))
    .sort((a, c) => (a.b.tier - c.b.tier) || (c.shared - a.shared) || (a.b.anchor < c.b.anchor ? -1 : 1));
  let r = pack(byShared);
  if (r.crowded) {
    const byArea = list.filter((b) => b !== main)
      .sort((a, c) => (a.tier - c.tier) || (c.area - a.area) || (a.anchor < c.anchor ? -1 : 1))
      .map((b) => ({ b }));
    const alt = pack(byArea);
    if (alt.crowded < r.crowded) r = alt;
  }
  return { pos: r.pos, boxes: r.boxes, center: r.center, order: r.order, sized: list };
}

/* ── 区域框 + 区域标题 ────────────────────────────────────────── */

export function buildRegions({ blocks, boxes, options = {} }) {
  const o = { ...DEFAULTS, ...options };
  const regions = [];
  for (const b of blocks) {
    const box = boxes.get(b.anchor);
    if (!box) continue;
    regions.push({
      name: b.name,
      anchor: b.anchor,
      tier: b.tier,
      refs: b.refs,
      box: { x1: Math.round(box.x1), y1: Math.round(box.y1), x2: Math.round(box.x2), y2: Math.round(box.y2) },
      titleX: Math.round(box.x1 + o.titleOffsetX),
      titleY: Math.round(box.y2 - o.titleOffsetY),   // 实测：标题在框上沿下方 30u
    });
  }
  return regions;
}

/** 一步到位：归一化入口用。 */
export function layoutRegions({ components, nets, pageW, pageH, titles = null, groups = null, options = {} }) {
  const built = buildBlocks({ components, nets, titles, groups });
  const placed = placeBlocksByTier({ blocks: built.blocks, nets, mainRef: built.mainRef, pageW, pageH, options });
  const regions = buildRegions({ blocks: built.blocks, boxes: placed.boxes, options });
  return { pos: placed.pos, blocks: built.blocks, regions, mainRef: built.mainRef, tiers: built.tiers };
}

/** 标签落点方向：引脚在器件体外侧，返回单位向量（10u 短线用）。 */
export function labelSide(pinPos, pinBox, eps = 1) {
  if (pinPos.x <= pinBox.x1 + eps) return [-1, 0];
  if (pinPos.x >= pinBox.x2 - eps) return [1, 0];
  if (pinPos.y <= pinBox.y1 + eps) return [0, -1];
  return [0, 1];
}