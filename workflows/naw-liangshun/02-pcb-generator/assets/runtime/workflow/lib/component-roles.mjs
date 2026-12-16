/**
 * roles.mjs —— 器件角色与模块归属识别（UR-17）
 *
 * 关键约束（需求原文）：
 *   - 「去耦电容不能仅凭 C 位号识别；连接器不能仅凭引脚多就被当作主控」
 *   - 「晶振、VCAP、电源去耦与普通上拉电阻采用不同邻接目标」
 *   - 「模块识别优先使用真实引脚和网络关系，再参考器件资料、用户声明和原理图位置」
 *   - 「归属不明确时返回不确定性和需补充的依据」
 *
 * 所以本模块只做一件事：用**真实网络关系**判定角色，位号只当辅助证据。
 * 每条结论都带 basis（依据）与 confidence（置信度），让模型能看到判定理由，
 * 而不是接收一个无法反驳的黑箱标签。判不出来就明确说 UNKNOWN，不猜。
 */

const norm = (s) => String(s || '').trim();
const upper = (s) => norm(s).toUpperCase();

/* 地网络：与 pcb-auto-place / escapeBandPolicy 同一口径，避免两套判断打架 */
const GROUND_RE = /^(GND|AGND|DGND|PGND|VSS|GROUND|VSSA|0V)$/i;
/* 电源轨：明确的电源名或 +5V / 3V3 / VDD33 这类供电命名 */
const RAIL_RE = /^(?:VDD\w*|VCC\w*|VCAP\w*|VBAT|\+?\d+(?:V\d*|V|\.\d+V)|[+-]?\d+V\d*|\d+V\d+)$/i;
/* 时钟网络：晶振两端通常直接挂到芯片的 OSC 引脚 */
const CLOCK_RE = /(OSC|XTAL|CLK|CRYSTAL)/i;
/* 复位/启动等单端控制网：提示所在模块，但不单独决定角色 */
const isGroundNetName = (n) => GROUND_RE.test(upper(n));
const isRailNetName = (n) => RAIL_RE.test(upper(n)) && !isGroundNetName(n);
export function isConnectorComponent(c){
  if(c.role)return c.role==='connector';
  return refHint(c.ref).hint==='connector'||/TYPE.?C|MICRO.?USB|HEADER|CONN(?:ECTOR)?|JST|排针|连接器|SOCKET|TERMINAL.BLOCK|(?:^|[\s_])HDR(?:[-_](?:TH|SMD)|\d)|^USB[-_ ]?[ABC](?:\b|_)/i.test([c.part,c.footprint].filter(Boolean).join(' '));
}

/** Explicit project roles override name inference, including renamed supplies. */
export function netRole(name,pcb={}){
  const explicit=pcb.netRoles?.[name];if(explicit)return explicit;
  if((pcb.groundNets||[]).includes(name))return 'ground';
  if((pcb.powerNets||[]).some(p=>(typeof p==='string'?p:p.name)===name))return 'power';
  return isGroundNetName(name)?'ground':isRailNetName(name)?'power':CLOCK_RE.test(name)?'clock':'signal';
}

/** 位号前缀线索。只作为辅助证据，权重低于网络关系（UR-17）。 */
export function refHint(ref) {
  const r = upper(ref);
  const m = /^([A-Z_]+)/.exec(r);
  const prefix = m ? m[1] : '';
  const hint = (() => {
    if (prefix === 'R') return 'resistor';
    if (prefix === 'C') return 'capacitor';
    if (prefix === 'L') return 'inductor';
    if (prefix === 'D') return 'diode';
    if (prefix === 'LED') return 'led';
    if (prefix === 'Q') return 'transistor';
    if (prefix === 'U') return 'ic';
    if (prefix === 'IC') return 'ic';
    if (prefix === 'J' || prefix === 'CN' || prefix === 'CON' || prefix === 'HDR') return 'connector';
    if (prefix === 'P') return 'connector';
    if (prefix === 'USB') return 'connector';
    if (prefix === 'SW' || prefix === 'KEY' || prefix === 'BTN') return 'switch';
    if (prefix === 'X' || prefix === 'Y' || prefix === 'XTAL' || prefix === 'OSC') return 'crystal';
    if (prefix === 'F' || prefix === 'FB') return 'fuse';
    if (prefix === 'TP') return 'testpoint';
    if (prefix === 'H' || prefix === 'MH') return 'mounting';
    return null;
  })();
  return { prefix, hint, matched: Boolean(prefix) };
}

/**
 * 一个器件的网络画像：它挂了哪些网络、其中哪些是地/电源/时钟。
 * 网络关系是角色判定的第一依据，所以先把它单独算清楚。
 */
export function netProfile(ref, pads, pcb={}) {
  const r = norm(ref);
  const distinctPads=[...new Map((pads||[]).filter(Boolean).map((p,i)=>[String(p.padNumber??p.num??p.k??i),p])).values()];
  const mine = distinctPads.filter((p) => p.net && String(p.net).length);
  const nets = [...new Set(mine.map((p) => norm(p.net)))];
  const grounds = nets.filter(n=>netRole(n,pcb)==='ground');
  const rails = nets.filter(n=>netRole(n,pcb)==='power');
  const clocks = nets.filter(n=>netRole(n,pcb)==='clock');
  const signals = nets.filter(n=>!grounds.includes(n)&&!rails.includes(n)&&!clocks.includes(n));
  /* 挂时钟网络的焊盘数：区分晶体本体（两脚都在时钟网上）与负载电容（一脚时钟一脚地） */
  const clockPadCount = mine.filter((p) => clocks.includes(norm(p.net))).length;
  return {
    ref: r,
    netCount: nets.length,
    padCount: distinctPads.length,
    connectedPadCount: mine.length,
    nets, grounds, rails, clocks, signals,
    clockPadCount,
    hasGround: grounds.length > 0,
    hasRail: rails.length > 0,
    hasClock: clocks.length > 0,
  };
}

/**
 * 判断某个「两脚器件」是否在给某个多脚器件做旁路/去耦。
 *
 * 判据不是位号，而是同时满足：
 *   ① 一端接地、另一端接电源轨；
 *   ② 那条电源轨**同时**连到另一个引脚更多的非无源器件；
 *   ③ 本器件不参与任何信号网络的串联（即它的电源脚不通往别处）。
 *
 * 这样 0603 的 10kΩ 上拉电阻（接信号+电源，不接地）不会被误判成去耦，
 * 而真正并联在 VDD/GND 之间的电容会被认出来。
 */
function bypassTarget(profile, netIndex, connectorRefs, preferredService) {
  if (profile.padCount > 2 || !profile.hasGround || !profile.hasRail) return null;
  const served = [];
  for (const rail of profile.rails) {
    for (const pin of netIndex.get(rail) || []) {
      if (pin.ref === profile.ref) continue;
      // A large header is an electrical connection, not a decoupling service IC.
      if (connectorRefs.has(pin.ref) || refHint(pin.ref).hint === 'connector' || pin.pads < 3) continue;
      served.push({ ref: pin.ref, rail, pads: pin.pads, railPins: pin.pins || 0 });
    }
  }
  if (!served.length) return null;
  /* 服务对象选择：连接到该电源轨的引脚最多者；并列时取焊盘总数最多者（主控通常如此）。 */
  served.sort((a, b) => (b.railPins - a.railPins) || (b.pads - a.pads) || a.ref.localeCompare(b.ref));
  if(preferredService){const ref=typeof preferredService==='string'?preferredService:preferredService.ref,rail=preferredService.rail;
    const found=served.find(x=>x.ref===ref&&(!rail||x.rail===rail));return found?{...found,declared:true}:{invalid:true,candidates:served};}
  const ties=served.filter(x=>x.railPins===served[0].railPins&&x.pads===served[0].pads);
  if(ties.length>1)return {ambiguous:true,candidates:ties};
  return served[0];
}

/**
 * 时钟负载电容服务谁。
 *
 * 优先选引脚最少的同网器件——晶体本体通常只有两脚，而 IC 引脚多；
 * 这样电容会被拉到振荡电路旁边（UR-17「负载电容贴晶振两侧」）。
 * 多个候选并列时按位号排序，保证结果可复现。
 */
function clockServedBy(profile, netIndex, crystalRefs) {
  if (!netIndex) return null;
  const found = [];
  for (const clk of profile.clocks) {
    for (const pin of netIndex.get(clk) || []) {
      if (pin.ref === profile.ref) continue;
      if(crystalRefs?!crystalRefs.includes(pin.ref):refHint(pin.ref).hint!=='crystal')continue;
      found.push({ ref: pin.ref, rail: clk, pads: pin.pads });
    }
  }
  if (!found.length) return null;
  found.sort((a, b) => (a.pads - b.pads) || (a.ref < b.ref ? -1 : 1));
  const pick = found[0];
  return { ref: pick.ref, rail: pick.rail, reason: '时钟网络上的同网器件（优先引脚较少者，通常是晶体本体）' };
}

/**
 * 识别单个器件角色。
 *
 * @returns {{
 *   ref: string, role: string, confidence: 'HIGH'|'MEDIUM'|'LOW'|'UNKNOWN',
 *   basis: string[], servedBy: (null|{ref:string,rail:string,reason:string}),
 *   unknownReason: (string|null), profile: object
 * }}
 */
export function classifyComponent(ref, pads, { netIndex, connectorRefs = [], declaredRole, pcb={},crystalRefs,preferredService } = {}) {
  const profile = netProfile(ref, pads,pcb);
  const hint = refHint(ref);
  const basis = [];
  const unknown = (why) => ({ ref: profile.ref, role: 'UNKNOWN', confidence: 'UNKNOWN', basis, servedBy: null, unknownReason: why, profile });
  const done = (role, confidence, extraBasis = []) => ({ ref: profile.ref, role, confidence, basis: [...basis, ...extraBasis], servedBy: null, unknownReason: null, profile });

  const connectors=new Set(connectorRefs);
  if (connectors.has(profile.ref)||declaredRole==='connector') return done('connector','HIGH',['当前工程显式声明该器件为连接器']);
  if(declaredRole&&['ic','resistor','diode','fuse','switch','mounting','led','crystal','inductor','testpoint'].includes(declaredRole))return done(declaredRole,'HIGH',['当前工程显式声明器件角色']);
  if (!profile.netCount) {
    basis.push('无有效焊盘/网络信息');
    return unknown('没有可解析的焊盘与网络，无法判定角色');
  }

  /* ① 去耦/旁路：必须先看网络关系，不能看位号（UR-17） */
  const bypass = netIndex ? bypassTarget(profile, netIndex, connectors,preferredService) : null;
  if (bypass) {
    if(bypass.invalid)return {...unknown('声明的服务对象不在实际同电源轨上'),serviceCandidates:bypass.candidates};
    if(bypass.ambiguous)return {...done('decoupling','LOW',['地与电源轨关系成立，但存在同等依据的多个服务对象']),servedBy:null,unknownReason:'服务归属不唯一；需要工程声明或AI根据电路意图选择',serviceCandidates:bypass.candidates};
    basis.push(`两脚器件一端接 ${profile.grounds.join('/')}、另一端接电源轨 ${profile.rails.join('/')}`);
    basis.push(`该电源轨同时连到 ${bypass.ref}（该网在此件上的引脚数 ${bypass.railPins}，器件总焊盘数 ${bypass.pads}；服务归属为网络启发式）`);
    const role = 'decoupling';
    const confidence = 'HIGH';
    return { ...done(role, confidence), servedBy: { ref: bypass.ref, rail: bypass.rail, reason: '共享电源轨且本器件另一端接地' } };
  }
  if (profile.hasGround && profile.hasRail && profile.padCount > 2) {
    basis.push(`同时接 ${profile.grounds.join('/')} 与 ${profile.rails.join('/')}，但引脚数 ${profile.padCount} > 2，不按两脚旁路处理`);
  }

  /* ② 时钟相关：必须区分「晶体本体」与「负载电容」。
   *
   * UR-17 原文要求「晶振、VCAP、电源去耦与普通上拉电阻采用不同邻接目标」，
   * 并提示「负载电容贴晶振两侧」。真实 F407 网表里 C8/C10 恰好一脚挂 RCC_OSC、
   * 一脚接地——若只判「挂时钟网」，它们会被误当成晶体，这是真实数据暴露的误判。
   *
   *   晶体本体：所有有网络的引脚都挂在时钟网上。
   *   负载电容：一脚挂时钟网、另一脚接地。
   */
  if (profile.hasClock && profile.padCount <= 4) {
    const allClock = profile.connectedPadCount >= 2 && profile.clockPadCount === profile.connectedPadCount;
    if (allClock) {
      basis.push(`全部 ${profile.connectedPadCount} 个已联网引脚都连接时钟网络 ${profile.clocks.join('/')}；未联网的机械盘不作为时钟引脚`);
      if (hint.hint === 'crystal') basis.push('位号前缀与晶振一致（辅助证据）');
      return done('crystal', hint.hint === 'crystal' ? 'HIGH' : 'MEDIUM');
    }
    if (profile.hasGround && profile.clockPadCount >= 1) {
      basis.push(`只有 ${profile.clockPadCount} 个引脚接时钟网络 ${profile.clocks.join('/')}，另一脚接 ${profile.grounds.join('/')}`);
      basis.push('属时钟负载电容，不是晶体本体');
      const served = clockServedBy(profile, netIndex,crystalRefs);
      return { ...done('capacitor', 'MEDIUM'), servedBy: served };
    }
  }

  if(declaredRole==='capacitor')return done('capacitor','HIGH',['当前工程显式声明电容，未见明确去耦或晶振负载关系']);

  /* ③ 连接器：位号前缀为主，引脚数不足以证明它是主控（UR-17 明确警示） */
  if (hint.hint === 'connector') {
    basis.push(`位号前缀 ${hint.prefix} 属接口类`);
    basis.push(`引脚数 ${profile.padCount} 不作为主控证据`);
    return done('connector', 'MEDIUM');
  }

  /* ④ 主控/集成块：真实引脚数是最稳的关键证据 */
  const distinct = new Set((pads || []).map((p) => String(p.padNumber ?? p.k ?? ''))).size || profile.padCount;
  if (distinct >= 16) {
    basis.push(`独立焊盘数 ${distinct} ≥ 16`);
    if (hint.hint === 'ic') basis.push('位号前缀为 U/IC（辅助证据）');
    return done('ic', 'HIGH');
  }
  if (distinct >= 6 && hint.hint === 'ic') {
    basis.push(`独立焊盘数 ${distinct}，位号前缀为 U/IC`);
    return done('ic', 'MEDIUM');
  }

  /* ⑤ 其余按位号归类，但置信度只到 LOW：位号是弱证据 */
  if (hint.hint) {
    basis.push(`位号前缀 ${hint.prefix} 指向 ${hint.hint}；未见更强的网络证据`);
    const conf = distinct <= 2 ? 'MEDIUM' : 'LOW';
    return done(hint.hint, conf);
  }

  basis.push('既无可用位号前缀，也无决定性网络关系');
  return unknown('位号无法归类且网络关系不足以判定角色');
}

/** 由 circuit.nets 建「网络 → [器件, 引脚数]」索引，供旁路归属判定使用。 */
export function buildNetIndex(nets, padCountOf = () => 0) {
  const idx = new Map();
  for (const n of nets || []) {
    const name = norm(n?.name);
    if (!name) continue;
    const perRef = new Map();
    for (const pin of n.pins || []) {
      const s = String(pin);
      const dot = s.lastIndexOf('.');
      if (dot <= 0) continue;
      const ref = s.slice(0, dot);
      perRef.set(ref, (perRef.get(ref) || 0) + 1);
    }
    idx.set(name, [...perRef].map(([ref, pins]) => ({ ref, pins, pads: padCountOf(ref) })));
  }
  return idx;
}

/**
 * 直接由 board 的真实焊盘建同一口径的索引。
 *
 * 优先级说明：board 的焊盘是原生读回的第一手事实，比 circuit 契约更接近实际；
 * 因此当调用方只拿得到 board（例如 suggest 的候选生成）时用这个版本，
 * 两者产出的条目形状一致（{ref, pins, pads}），可互换。
 */
export function netIndexFromBoard(board) {
  const idx = new Map();
  const padCount = new Map();
  for (const c of board?.components || []) padCount.set(c.ref, (c.pads || []).length);
  for (const c of board?.components || []) {
    for (const p of c.pads || []) {
      const name = norm(p.net);
      if (!name) continue;
      if (!idx.has(name)) idx.set(name, new Map());
      const perRef = idx.get(name);
      perRef.set(c.ref, (perRef.get(c.ref) || 0) + 1);
    }
  }
  const out = new Map();
  for (const [name, perRef] of idx) {
    out.set(name, [...perRef].map(([ref, pins]) => ({ ref, pins, pads: padCount.get(ref) || 0 })));
  }
  return out;
}

/**
 * 对整个板子做角色识别。
 *
 * @param board  readBoard 的结构化结果（components[].pads 带真实网络）
 * @param circuit  工程契约（nets 用于交叉核对；board 无焊盘时回退）
 */
export function classifyBoard(board, circuit = {}) {
  const components = board?.components || [];
  const pcb=circuit.pcb||circuit,metadata=new Map((circuit.components||[]).map(c=>[c.ref,c]));
  const connectorRefs=[...(pcb.connectors||[]).map(x=>x.ref),...(circuit.components||[]).filter(isConnectorComponent).map(c=>c.ref)];
  const derived=new Map(components.map(c=>[c.ref,[]]));
  for(const n of circuit.nets||circuit.expectGroups||[])for(const key of n.pins||[]){const dot=key.lastIndexOf('.');if(dot>0)derived.get(key.slice(0,dot))?.push({net:n.name,padNumber:key.slice(dot+1),synthetic:true});}
  const padCount = new Map();
  for (const c of components) padCount.set(c.ref, c.pads?.length||new Set((derived.get(c.ref)||[]).map(p=>p.padNumber)).size);
  /* 索引来源：有 circuit.nets 就用契约；否则用 board 的原生焊盘（同样是真实事实）。 */
  const circuitNets=circuit.nets||circuit.expectGroups||[];
  const netIndex = circuitNets.length
    ? buildNetIndex(circuitNets, (ref) => padCount.get(ref) || 0)
    : netIndexFromBoard(board);
  const rolePads=c=>{
    const declared=derived.get(c.ref)||[];
    if(!c.pads?.length)return declared;
    return c.pads.map(p=>p.net?p:{...p,net:declared.find(d=>d.padNumber===String(p.padNumber??p.num??p.k))?.net||''});
  };
  const crystalRefs=components.filter(c=>{const p=netProfile(c.ref,rolePads(c),pcb);return metadata.get(c.ref)?.role==='crystal'||p.connectedPadCount>=2&&p.clockPadCount===p.connectedPadCount;}).map(c=>c.ref);
  const roles = components.map((c) => {
    /* board 焊盘是真实读回的第一手证据；没有就用 circuit.pins 反推的网络名 */
    const pads = rolePads(c);
    return classifyComponent(c.ref, pads, { netIndex, connectorRefs,pcb,crystalRefs,declaredRole:metadata.get(c.ref)?.role,preferredService:metadata.get(c.ref)?.servedBy });
  });
  const byRef = new Map(roles.map((r) => [r.ref, r]));
  return {
    ok: true,
    roles,
    byRef,
    counts: roles.reduce((acc, r) => { acc[r.role] = (acc[r.role] || 0) + 1; return acc; }, {}),
    unknown: roles.filter((r) => r.role === 'UNKNOWN').map((r) => ({ ref: r.ref, reason: r.unknownReason })),
    scope: '角色由真实网络关系优先判定，位号为辅助证据；不证明电气性能、去耦有效性或热设计',
  };
}

export function classifyCircuit(circuit){return classifyBoard({components:circuit.components.map(c=>({ref:c.ref,pads:c.pads||[]}))},circuit);}

/** 取某器件的服务对象（去耦件的被服务 IC）；非去耦件返回 null。 */
export function servedByOf(roles, ref) {
  const r = roles?.byRef?.get(norm(ref));
  return r?.servedBy || null;
}
