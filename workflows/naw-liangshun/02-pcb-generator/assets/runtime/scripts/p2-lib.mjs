/* p2-lib.mjs —— 原生文档与电气几何共享库（纯 Node、零依赖、不碰 EDA）
   覆盖：esch2/.tel/CPL/IPC 解析、位号映射、库文档索引、符号引脚几何、
        自动布局、网格迷宫布线（B3 算法泛化）、记录构造、静态校验 V1~V14、网表连通性签名对账
   依据：cli-for-ai §9.2~§9.6 + 06-docs/07 §6.1（B3 三坑）+ 06-docs/09 §8 校验表 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';

/* ═══════════════ 1. 解析 ═══════════════ */

/** .esch2/.epcb2 行协议解析 → [{docType, uuid, recs:[{type,ticket,id,body,raw}]}] */
export function parseDocs(file) {
  const txt = fs.readFileSync(file, 'utf8');
  const docs = []; let cur = null;
  for (const raw of txt.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (!line) continue;
    const sep = line.indexOf('||');
    if (sep < 0) continue;
    let shell, payload;
    try {
      shell = JSON.parse(line.slice(0, sep));
      let b = line.slice(sep + 2);
      if (b.endsWith('|')) b = b.slice(0, -1);
      payload = JSON.parse(b);
    } catch { continue; }
    if (shell.type === 'DOCHEAD') { cur = { docType: payload.docType, uuid: payload.uuid, recs: [] }; docs.push(cur); }
    if (cur) cur.recs.push({ type: shell.type, ticket: shell.ticket, id: shell.id, body: payload, raw: line });
  }
  return docs;
}

/** .tel（Protel 文本）→ {nets:[{name,pins:[{ref,pin}]}], packages:[{footprint,device,value,refs[]}]} */
export function parseTel(file) {
  const txt = fs.readFileSync(file, 'utf8');
  const lines = txt.split(/\r?\n/);
  const joined = [];
  for (let i = 0; i < lines.length; i++) {
    let l = lines[i];
    while (l.trimEnd().endsWith(',') && i + 1 < lines.length) { l = l.trimEnd().slice(0, -1) + ' ' + lines[++i]; }
    joined.push(l);
  }
  const nets = []; const packages = [];
  let section = null, cur = null;
  for (const l of joined) {
    if (l.startsWith('$')) { if (cur) { nets.push(cur); cur = null; } section = l.trim(); continue; }
    if (!l.trim()) continue;
    if (section === '$NETS') {
      const semi = l.indexOf(';'); if (semi < 0) continue;
      if (cur) nets.push(cur);
      const name = l.slice(0, semi).trim().replace(/^'|'$/g, '');
      const pins = l.slice(semi + 1).trim().split(/\s+/).filter(Boolean).map(p => {
        const k = p.lastIndexOf('.');
        return { ref: p.slice(0, k), pin: p.slice(k + 1) };
      });
      cur = { name, pins };
    } else if (section === '$PACKAGES') {
      // 'FP ! DEV ! value ; refs…'（refs 可能跨续行——已在 joined 折叠）
      const m = /^(\S+)\s*!\s*([^!]*)!\s*([^;]*);\s*(.*)$/.exec(l.trim());
      if (m) packages.push({ footprint: m[1].trim(), device: m[2].trim(), value: m[3].trim().replace(/^'|'$/g, ''), refs: m[4].trim().split(/\s+/).filter(Boolean) });
    }
  }
  if (cur) nets.push(cur);
  return { nets, packages };
}

/** 最小 zip 解压（xlsx/epro2 用）→ Map(name → Buffer) */
export function unzip(file) {
  const buf = fs.readFileSync(file);
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) throw new Error('zip EOCD not found: ' + file);
  const cdOff = buf.readUInt32LE(eocd + 16), cdCnt = buf.readUInt16LE(eocd + 10);
  const out = new Map(); let o = cdOff;
  for (let i = 0; i < cdCnt; i++) {
    if (buf.readUInt32LE(o) !== 0x02014b50) break;
    const method = buf.readUInt16LE(o + 10), csize = buf.readUInt32LE(o + 20);
    const nlen = buf.readUInt16LE(o + 28), elen = buf.readUInt16LE(o + 30), clen = buf.readUInt16LE(o + 32);
    const lho = buf.readUInt32LE(o + 42);
    const name = buf.slice(o + 46, o + 46 + nlen).toString('utf8');
    const lnlen = buf.readUInt16LE(lho + 26), lelen = buf.readUInt16LE(lho + 28);
    const data = buf.slice(lho + 30 + lnlen, lho + 30 + lnlen + csize);
    out.set(name, method === 0 ? data : zlib.inflateRawSync(data));
    o += 46 + nlen + elen + clen;
  }
  return out;
}

/** CPL xlsx → Map(ref → {x,y,rot,layer,device,footprint,comment})（单位 mm） */
export function parseCpl(file) {
  const z = unzip(file);
  const sheet = z.get('xl/worksheets/sheet1.xml').toString('utf8');
  const shared = (z.get('xl/sharedStrings.xml')?.toString('utf8') || '');
  const sst = [...shared.matchAll(/<si>([\s\S]*?)<\/si>/g)].map(m => [...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(x => x[1]).join(''));
  const rows = [...sheet.matchAll(/<row[^>]*r="\d+"[^>]*>([\s\S]*?)<\/row>/g)];
  const cellVal = (c) => {
    const t = c.match(/t="(\w+)"/)?.[1];
    const v = c.match(/<v>([\s\S]*?)<\/v>/)?.[1];
    if (t === 's' && v != null) return sst[+v];
    if (t === 'inlineStr') return c.match(/<t[^>]*>([\s\S]*?)<\/t>/)?.[1];
    return v;
  };
  const table = rows.map(([, inner]) => [...inner.matchAll(/<c r="([A-Z]+)\d+"[^>]*?\/>|<c r="([A-Z]+)\d+"[^>]*>([\s\S]*?)<\/c>/g)]
    .map(m => ({ col: m[1] || m[2], v: m[3] === undefined ? undefined : cellVal(m[0]) })));
  const cols = {}; (table[0] || []).forEach((c, i) => { cols[c.v] = i; });
  const get = (row, name) => row[cols[name]]?.v;
  const num = (s) => parseFloat(String(s ?? '').replace(/[^\d.\-]/g, ''));
  const map = new Map();
  for (const r of table.slice(1)) {
    const ref = get(r, 'Designator');
    if (!ref) continue;
    map.set(ref, {
      x: num(get(r, 'Mid X')), y: num(get(r, 'Mid Y')), rot: num(get(r, 'Rotation')),
      layer: get(r, 'Layer'), device: get(r, 'Device'), footprint: get(r, 'Footprint'),
      comment: get(r, 'Comment') ?? get(r, 'Name'),
    });
  }
  return map;
}

/** IPC-D-356A → Map(ref → Map(pin → netName))（仅 327/317；固定列：net=3..20, ref=20..26, '-'在26）
 *  N/C（未连接）焊盘跳过；其他前缀（078/378/089/389）跳过计数 */
export function parseIpc(file) {
  const txt = fs.readFileSync(file, 'utf8');
  const out = new Map(); const skipped = {};
  for (const line of txt.split(/\r?\n/)) {
    if (line.length < 30) continue;
    const type = line.slice(0, 3);
    if (type !== '327' && type !== '317') { if (/^\d{3}/.test(line)) skipped[type] = (skipped[type] || 0) + 1; continue; }
    const net = line.slice(3, 20).trim();
    const ref = line.slice(20, 26).trim();
    const after = line.slice(26);
    if (!after.startsWith('-')) continue;
    const pin = after.slice(1).trim().split(/\s+/)[0];
    if (!ref || !pin) continue;
    if (net === 'N/C' || net === '') continue;
    if (!out.has(ref)) out.set(ref, new Map());
    out.get(ref).set(pin, net);
  }
  return { padNet: out, skipped };
}

/* ═══════════════ 2. 记录构造 ═══════════════ */

/** 确定性 16 位 hex id（两跑逐字节一致的前提；冲突概率 n²/2^65 可忽略） */
export function detId(seed) { return crypto.createHash('sha1').update(String(seed)).digest('hex').slice(0, 16); }

/** 副本使用独立文档标识；库、器件 Unique ID 与电气网络保留原值。 */
export function isolateProjectDocuments(manifest, name) {
  const ids = new Map(['boards', 'schematics', 'sheets', 'pcbs']
    .flatMap(kind => Object.keys(manifest.profile[kind] || {}))
    .map(id => [id, detId(`${name}/document/${id}`)]));
  const remap = text => text.replace(/\b(?:[0-9a-f]{32}|[0-9a-f]{16})\b/g, id => ids.get(id) ?? id);
  const isolated = JSON.parse(remap(JSON.stringify(manifest)));
  isolated.name = name;
  if (!isolated.profile.sheets[isolated.default_sheet]) {
    isolated.default_sheet = Object.keys(isolated.profile.sheets)[0];
    // EPRJ3 also stores config as a native record stream. Preserve that format;
    // document IDs inside the stream have already been remapped above.
    if (isolated.config && typeof isolated.config === 'object' && !Array.isArray(isolated.config)) {
      isolated.config.defaultSheet = isolated.default_sheet;
    }
  }
  return { manifest: isolated, remap, ids: Object.fromEntries(ids) };
}

/** 组一行记录：{"type":..,"ticket":..,"id":..}||{payload}|（LF 行尾由 join 保证） */
export function rec(type, ticket, id, body) {
  return `{"type":"${type}","ticket":${ticket},"id":${JSON.stringify(id)}}||${JSON.stringify(body)}|`;
}

/** 单文档删除记录的空载荷是墓碑；须连同同ID旧历史一起清理，不能复活旧规则/图片。 */
export function dropDeletedRecordHistory(lines) {
  const parsed = lines.map(line => {
    const sep = line.indexOf('||');
    if (sep < 0) return null;
    const head = JSON.parse(line.slice(0, sep));
    if (head.id === undefined) return null;
    return { key: JSON.stringify([head.type, head.id]), empty: line.slice(sep + 2).replace(/\|$/, '').trim() === '' };
  });
  const last = new Map();
  parsed.forEach(p => { if (p) last.set(p.key, p.empty); });
  return lines.filter((_, i) => !parsed[i] || !last.get(parsed[i].key));
}

/** 原理图组件属性行（B3 同款字段集，06-docs/07 §6.1 已验证编辑器认账） */
export function schAttrRec(ticket, id, parentId, key, value, x, y, vis, zIndex) {
  return rec('ATTR', ticket, id, {
    x, y, rotation: 0, color: null, fontFamily: null, fontSize: null, fontWeight: false,
    italic: false, underline: false, strikeout: false, align: null,
    value: value === undefined ? null : value, keyVisible: false, valueVisible: vis,
    key, fillColor: null, parentId, zIndex, locked: false, yAxisDirection: 'up',
  });
}

/* ═══════════════ 3. 库文档索引 + 符号几何 ═══════════════ */

export function loadLibrary(libRoot) {
  const cache = new Map(); // kind:uuid -> lines[]
  const get = (kind, uuid) => {
    const k = kind + ':' + uuid;
    if (cache.has(k)) return cache.get(k);
    const f = path.join(libRoot, kind, `${uuid}.doc.txt`);
    if (!fs.existsSync(f)) return null;
    const lines = fs.readFileSync(f, 'utf8').split('\n').map(l => l.replace(/\r$/, '')).filter(Boolean);
    cache.set(k, lines);
    return lines;
  };
  /** 解析库文档行 → {partId, bbox, pins:[{id,number,x,y,rotation,length}]}（仅 SYMBOL） */
  const symbolInfo = (uuid) => {
    const lines = get('SYMBOL', uuid); if (!lines) return null;
    const recs = lines.map(l => { const s = l.indexOf('||'); try { const sh = JSON.parse(l.slice(0, s)); let b = l.slice(s + 2); if (b.endsWith('|')) b = b.slice(0, -1); return { type: sh.type, id: sh.id, body: JSON.parse(b) }; } catch { return null; } }).filter(Boolean);
    const part = recs.find(r => r.type === 'PART');
    const pinNum = new Map();
    for (const r of recs) if (r.type === 'ATTR' && r.body.key === 'Pin Number' && r.body.parentId) pinNum.set(r.body.parentId, r.body.value);
    const pins = recs.filter(r => r.type === 'PIN').map(r => ({ id: r.id, number: pinNum.get(r.id) ?? null, x: r.body.x, y: r.body.y, rotation: r.body.rotation, length: r.body.length }));
    return { partId: part?.id ?? null, bbox: part?.body?.BBOX ?? null, pins };
  };
  /** DEVICE 文档文本里抠 footprint uuid（B3 同款正则） */
  const deviceFootprints = (uuid) => {
    const lines = get('DEVICE', uuid); if (!lines) return [];
    const txt = lines.join('\n');
    const s = new Set();
    for (const m of txt.matchAll(/"Footprint(?:Name|s)?"\s*:\s*"([0-9a-f]{16})"/g)) s.add(m[1]);
    for (const m of txt.matchAll(/"footprint(?:Name|s)?"\s*:\s*\[?\s*"([0-9a-f]{16})"/g)) s.add(m[1]);
    return [...s];
  };
  /** FOOTPRINT 文档的 PAD 行 → [{id, num, netName}] */
  const footprintPads = (uuid) => {
    const lines = get('FOOTPRINT', uuid); if (!lines) return null;
    const pads = [];
    for (const l of lines) {
      if (!l.startsWith('{"type":"PAD"')) continue;
      const s = l.indexOf('||');
      try { const sh = JSON.parse(l.slice(0, s)); let b = l.slice(s + 2); if (b.endsWith('|')) b = b.slice(0, -1); const body = JSON.parse(b); pads.push({ id: sh.id, num: String(body.num ?? ''), netName: body.netName ?? '', x: body.centerX, y: body.centerY, ang: (body.padAngle || 0), hw: (body.defaultPad?.width ?? 0) / 2, hh: (body.defaultPad?.height ?? 0) / 2, shape: body.defaultPad?.padType || 'RECT', hole: body.hole, layerId: body.layerId }); } catch { /* skip */ }
    }
    return pads;
  };
  const footprintSlots = (uuid) => {
    const slots = [];
    const lines = get('FOOTPRINT', uuid);
    if (!lines) throw new Error(`缺少开槽模型所需的封装 ${uuid}`);
    for (const l of lines) {
      if (!l.startsWith('{"type":"FILL"')) continue;
      const sep = l.indexOf('||');
      const head = JSON.parse(l.slice(0, sep)), b = JSON.parse(l.slice(sep + 2).replace(/\|$/, ''));
      if (b.layerId !== 12) continue;
      const paths = Array.isArray(b.path[0]) ? b.path : [b.path];
      for (const p of paths) {
        if (p[0] !== 'CIRCLE') throw new Error(`未建模的封装开槽 ${uuid}:${head.id}`);
        slots.push({ id: head.id, x: p[1], y: p[2], radius: p[3] });
      }
    }
    return slots;
  };
  return { get, symbolInfo, deviceFootprints, footprintPads, footprintSlots };
}

/** 封装可能给贴片盘保留 width=0 的 hole 对象；只按铜层判断是否跨层。 */
export const padIsThrough = (layerId) => layerId === 12;

// 4.1.69 getAllPins 对变换后的焊盘中心直接按 0.1mil 取整；不能先取整至 0.01mil。
export const padCenterMil = value => Math.round(value * 10) / 10;

/* ═══════════════ 4. 位号自然序 ═══════════════ */
export const refCmp = (a, b) => a.localeCompare(b, 'en', { numeric: true });

/* ═══════════════ 5. 自动布局（行式网格、确定性） ═══════════════ */
/** 输入 comps:[{ref, bbox:[minx,miny,maxx,maxy]}] → {pos:Map ref→[x,y], bounds:{X0,Y0,X1,Y1}} */
export function layoutPage(comps, { gapX = 120, gapY = 140, rowWidth = 2400, x0 = 200, y0 = 200, margin = 300 } = {}) {
  const list = [...comps].sort((a, b) => refCmp(a.ref, b.ref));
  const pos = new Map();
  let cx = x0, cy = y0, rowH = 0;
  let maxX = 0, maxY = 0;
  for (const c of list) {
    const bb = c.bbox || [-40, -20, 40, 20];
    const w = Math.ceil((bb[2] - bb[0]) / 10) * 10, h = Math.ceil((bb[3] - bb[1]) / 10) * 10;
    if (cx + w > x0 + rowWidth && cx > x0) { cx = x0; cy += rowH + gapY; rowH = 0; }
    // 原点放置：让 bbox 左上落在 (cx, cy)
    let px = cx - bb[0], py = cy - bb[1];
    px = Math.round(px / 10) * 10; py = Math.round(py / 10) * 10;
    pos.set(c.ref, [px, py]);
    cx += w + gapX;
    rowH = Math.max(rowH, h);
    maxX = Math.max(maxX, px + bb[2]); maxY = Math.max(maxY, py + bb[3]);
  }
  const xs = [...pos.entries()].map(([, p]) => p[0]);
  const ys = [...pos.entries()].map(([, p]) => p[1]);
  const bounds = {
    X0: Math.min(...xs) - margin, Y0: Math.min(...ys) - margin,
    X1: maxX + margin, Y1: maxY + margin,
  };
  return { pos, bounds };
}

/* ═══════════════ 6. 网格迷宫布线（B3 p0-b3-build 泛化） ═══════════════
   语义三则（06-docs/07 §6.1）：交叉≠连通；端点压线=T型连通；交点必须切成共享端点。
   返回 {segs: Map(netKey → segs[]), strategy, failed:[], stats} —— 失败抛错由上层处理 */
export function routePage({ pinAt, nets, bounds, bodies = [], grid = 5, stubs = [], reserved = [] }) {
  // pinAt: Map('REF.pin' → {x, y}); nets: [{key, name, pins:['REF.pin']}]; stubs: [{key,pin,dir:[dx,dy],len}]
  const { X0, Y0, X1, Y1 } = bounds;
  const COLS = Math.floor((X1 - X0) / grid) + 1, ROWS = Math.floor((Y1 - Y0) / grid) + 1, N = COLS * ROWS;
  const idx = (i, j) => j * COLS + i;
  const gx = (x) => Math.round((x - X0) / grid);
  const gy = (y) => Math.round((y - Y0) / grid);
  const cx = (i) => X0 + i * grid, cy = (j) => Y0 + j * grid;

  const multiNets = nets.filter(n => n.pins.length >= 2);
  const netInfo = multiNets.map((n, i) => {
    const ps = n.pins.map(k => pinAt.get(k));
    if (ps.some(p => !p)) throw new Error(`routePage: 缺引脚坐标 ${n.name}`);
    const span = Math.max(...ps.map(p => p.x)) - Math.min(...ps.map(p => p.x))
      + Math.max(...ps.map(p => p.y)) - Math.min(...ps.map(p => p.y));
    return { i, key: n.key, name: n.name, pins: n.pins, span };
  });

  const strategies = [
    ['span-asc', (a, b) => a.span - b.span || a.pins.length - b.pins.length],
    ['pins-desc', (a, b) => b.pins.length - a.pins.length || a.span - b.span],
    ['span-desc', (a, b) => b.span - a.span || b.pins.length - a.pins.length],
  ];

  let success = null;
  for (const [sname, cmp] of strategies) {
    const bodyCell = new Uint8Array(N);
    const pinNet = new Int16Array(N).fill(-1);
    const maskLo = new Uint32Array(N);   // 位掩码字0：伪网 0~31
    const maskHi = new Uint32Array(N);   // 位掩码字1：伪网 32~63
    const vertexNet = new Int16Array(N).fill(-1);
    if (netInfo.length + stubs.length > 64) throw new Error(`伪网数 ${netInfo.length + stubs.length} > 64（需扩掩码字）`);
    // 器件体阻塞（无边距——实测全部 609 编号引脚都在 bbox 外，B3 的 +5 边距会吞掉贴边引脚）
    for (const r of bodies) {
      const i0 = gx(r.minX), i1 = gx(r.maxX), j0 = gy(r.minY), j1 = gy(r.maxY);
      for (let j = Math.max(0, j0); j <= Math.min(ROWS - 1, j1); j++)
        for (let i = Math.max(0, i0); i <= Math.min(COLS - 1, i1); i++) bodyCell[idx(i, j)] = 1;
    }
    // 已规划的标签短线不是本次待布网络；其走廊不能被模块内连线占用。
    for (const s of reserved) {
      const steps = Math.ceil(Math.max(Math.abs(s.x2 - s.x1), Math.abs(s.y2 - s.y1)) / grid);
      for (let t = 0; t <= steps; t++) {
        const i = gx(s.x1 + (s.x2 - s.x1) * t / steps), j = gy(s.y1 + (s.y2 - s.y1) * t / steps);
        if (i >= 0 && j >= 0 && i < COLS && j < ROWS) bodyCell[idx(i, j)] = 1;
      }
    }
    for (let n = 0; n < netInfo.length; n++) for (const k of netInfo[n].pins) {
      const p = pinAt.get(k); pinNet[idx(gx(p.x), gy(p.y))] = n;
    }
    // 非多引脚网引脚一律 -3（任何网禁行，B3 语义）
    for (const k of pinAt.keys()) {
      const p = pinAt.get(k); const c = idx(gx(p.x), gy(p.y));
      if (pinNet[c] === -1) pinNet[c] = -3;
    }
    const ownLo = (n) => n < 32 ? ((1 << n) >>> 0) : 0;
    const ownHi = (n) => n >= 32 ? ((1 << (n - 32)) >>> 0) : 0;
    const setOwn = (cell, n) => { maskLo[cell] |= ownLo(n); maskHi[cell] |= ownHi(n); };
    const foreignLo = (cell, n) => maskLo[cell] & ~ownLo(n);
    const foreignHi = (cell, n) => maskHi[cell] & ~ownHi(n);
    const hasForeign = (cell, n) => (foreignLo(cell, n) !== 0) || (foreignHi(cell, n) !== 0);
    // stub 伪网（编号 = 多网数+序号）：线段经过格入掩码、外端点入 vertexNet —— 布线器即刻避让
    for (let s = 0; s < stubs.length; s++) {
      const st = stubs[s];
      const p = pinAt.get(st.pin); if (!p) continue;
      const pseudo = netInfo.length + s;
      const ex = p.x + st.dir[0] * st.len, ey = p.y + st.dir[1] * st.len;
      const steps = Math.round(Math.max(Math.abs(ex - p.x), Math.abs(ey - p.y)) / grid);
      for (let t = 0; t <= steps; t++) {
        const x = p.x + st.dir[0] * grid * t, y = p.y + st.dir[1] * grid * t;
        setOwn(idx(gx(x), gy(y)), pseudo);
      }
      vertexNet[idx(gx(ex), gy(ey))] = pseudo;
    }
    const cellFreeBase = (cell, n) => {
      const pn = pinNet[cell];
      if (bodyCell[cell] && pn !== n) return false;   // 器件体禁行；本网引脚格豁免（贴边/舍入时引脚落体格）
      if (pn !== -1 && pn !== n) return false;
      const vn = vertexNet[cell];
      if (vn !== -1 && vn !== n) return false;
      return true;
    };
    const DIRS = [[1, 0], [0, 1], [-1, 0], [0, -1]];
    function routePath(n, sourceCells, tx, ty) {
      if (!sourceCells.size) return null;
      const dist = new Int32Array(N * 4).fill(0x7fffffff);
      const prev = new Int32Array(N * 4).fill(-1);
      const hI = [], hD = [];
      const push = (st, d) => {
        hI.push(st); hD.push(d);
        let c = hI.length - 1;
        while (c > 0) { const p = (c - 1) >> 1; if (hD[p] <= hD[c]) break; [hI[p], hI[c]] = [hI[c], hI[p]]; [hD[p], hD[c]] = [hD[c], hD[p]]; c = p; }
      };
      const pop = () => {
        const t = [hI[0], hD[0]];
        const li = hI.pop(), ld = hD.pop();
        if (hI.length) {
          hI[0] = li; hD[0] = ld;
          let c = 0;
          for (;;) {
            const l = 2 * c + 1, r = l + 1; let m = c;
            if (l < hI.length && hD[l] < hD[m]) m = l;
            if (r < hI.length && hD[r] < hD[m]) m = r;
            if (m === c) break;
            [hI[m], hI[c]] = [hI[c], hI[m]]; [hD[m], hD[c]] = [hD[c], hD[m]]; c = m;
          }
        }
        return t;
      };
      let srcCount = 0;
      for (const cell of sourceCells) {
        if (hasForeign(cell, n)) continue;
        if (!cellFreeBase(cell, n)) continue;
        for (let d = 0; d < 4; d++) { dist[cell * 4 + d] = 0; push(cell * 4 + d, 0); srcCount++; }
      }
      if (!srcCount) return null;
      const tc = idx(gx(tx), gy(ty));
      let goal = -1;
      while (hI.length) {
        const [st, d] = pop();
        if (d > dist[st]) continue;
        if ((st >> 2) === tc) { goal = st; break; }
        const cell = st >> 2, dir = st & 3;
        const i = cell % COLS, j = (cell / COLS) | 0;
        const fCurL = foreignLo(cell, n), fCurH = foreignHi(cell, n);
        const fCur = fCurL !== 0 || fCurH !== 0;
        for (let nd = 0; nd < 4; nd++) {
          const ni = i + DIRS[nd][0], nj = j + DIRS[nd][1];
          if (ni < 0 || nj < 0 || ni >= COLS || nj >= ROWS) continue;
          const nc = idx(ni, nj);
          if (!cellFreeBase(nc, n)) continue;
          const fNewL = foreignLo(nc, n), fNewH = foreignHi(nc, n);
          const fNew = fNewL !== 0 || fNewH !== 0;
          if (nd !== dir && fCur) continue;             // 折点落在外网线上 = T 型 → 禁
          if (fNew && ((fCurL & fNewL) || (fCurH & fNewH))) continue; // 沿外网线平移 = 平行重叠 → 禁
          const ndist = d + 1 + (nd === dir ? 0 : 3);
          const ns = nc * 4 + nd;
          if (ndist < dist[ns]) { dist[ns] = ndist; prev[ns] = st; push(ns, ndist); }
        }
      }
      if (goal < 0) return null;
      const cells = [];
      for (let st = goal; st >= 0; st = prev[st]) {
        const cell = st >> 2;
        if (!cells.length || cells[cells.length - 1] !== cell) cells.push(cell);
        if (dist[st] === 0) break;
      }
      cells.reverse();
      return cells;
    }
    const cellsToPolyline = (cells) => {
      const pts = cells.map(c => [cx(c % COLS), cy((c / COLS) | 0)]);
      if (pts.length < 2) return pts;
      const v = [pts[0]];
      for (let k = 1; k < pts.length - 1; k++) {
        const a = v[v.length - 1], b = pts[k], c = pts[k + 1];
        const col = (a[0] === b[0] && b[0] === c[0]) || (a[1] === b[1] && b[1] === c[1]);
        if (!col) v.push(b);
      }
      v.push(pts[pts.length - 1]);
      return v;
    };
    const splitNet = (segs, juncSet) => {
      const junc = [...juncSet].map(s => s.split(',').map(Number));
      for (let a = 0; a < segs.length; a++) for (let b = a + 1; b < segs.length; b++) {
        const A = segs[a], B = segs[b];
        const ah = A.y1 === A.y2, bh = B.y1 === B.y2;
        if (ah === bh) continue;
        const H = ah ? A : B, V = ah ? B : A;
        const vx = V.x1, hy = H.y1;
        if (Math.min(H.x1, H.x2) < vx && vx < Math.max(H.x1, H.x2)
          && Math.min(V.y1, V.y2) < hy && hy < Math.max(V.y1, V.y2)) junc.push([vx, hy]);
      }
      const out = [];
      for (const s of segs) {
        const horiz = s.y1 === s.y2;
        const fixed = horiz ? s.y1 : s.x1;
        const a = horiz ? s.x1 : s.y1, b = horiz ? s.x2 : s.y2;
        const cuts = [a, b];
        for (const [jx, jy] of junc) {
          const on = horiz ? jy === fixed : jx === fixed;
          const v = horiz ? jx : jy;
          if (on && Math.min(a, b) < v && v < Math.max(a, b)) cuts.push(v);
        }
        cuts.sort((p, q) => p - q);
        for (let k = 0; k < cuts.length - 1; k++) {
          if (cuts[k] === cuts[k + 1]) continue;
          out.push(horiz
            ? { x1: cuts[k], y1: fixed, x2: cuts[k + 1], y2: fixed }
            : { x1: fixed, y1: cuts[k], x2: fixed, y2: cuts[k + 1] });
        }
      }
      return out;
    };

    const order = [...netInfo].sort(cmp);
    const final = new Map();
    const failed = [];
    for (const net of order) {
      const segs = [], tree = new Set(), junc = new Set();
      const rest = [...net.pins];
      const start = pinAt.get(rest.shift());
      const sc = idx(gx(start.x), gy(start.y));
      tree.add(sc); setOwn(sc, net.i); junc.add(`${start.x},${start.y}`);
      let bad = false;
      let firstLeg = true;
      while (rest.length) {
        let bi = 0, bd = Infinity;
        for (let k = 0; k < rest.length; k++) {
          const p = pinAt.get(rest[k]);
          let d = Infinity;
          for (const c of tree) { const i2 = c % COLS, j2 = (c / COLS) | 0; d = Math.min(d, Math.abs(i2 - gx(p.x)) + Math.abs(j2 - gy(p.y))); }
          if (d < bd) { bd = d; bi = k; }
        }
        const key = rest.splice(bi, 1)[0];
        const p = pinAt.get(key);
        const cells = routePath(net.i, tree, p.x, p.y);
        if (!cells) { failed.push(`${net.name}←${key}`); bad = true; break; }
        const poly = cellsToPolyline(cells);
        /* 引脚精确回贴：网格中心≠引脚原始坐标时用 L 形补两段——引擎只认端点精确落在引脚（cli §8.6） */
        const last = poly[poly.length - 1];
        if (last[0] !== p.x || last[1] !== p.y) {
          const M = [p.x, last[1]];
          if (!(M[0] === last[0] && M[1] === last[1])) poly.push(M);
          poly.push([p.x, p.y]);
        }
        if (firstLeg) {
          const s0 = poly[0];
          if (s0[0] !== start.x || s0[1] !== start.y) {
            const head = [[start.x, start.y]];
            const M = [start.x, s0[1]];
            if (!(M[0] === s0[0] && M[1] === s0[1])) head.push(M);
            poly.unshift(...head);
          }
          firstLeg = false;
        }
        for (let k = 0; k < poly.length - 1; k++) segs.push({ x1: poly[k][0], y1: poly[k][1], x2: poly[k + 1][0], y2: poly[k + 1][1] });
        for (const c of cells) { tree.add(c); setOwn(c, net.i); }
        for (const pt of poly) junc.add(`${pt[0]},${pt[1]}`);
        junc.add(`${p.x},${p.y}`);
      }
      if (bad) break;
      /* 拆分后同网去重：引脚 detour 段与穿行路径可能覆盖同一区间（junction 切割会产同形段） */
      const seenSeg = new Set();
      const fin = [];
      for (const s of splitNet(segs, junc)) {
        if (s.x1 === s.x2 && s.y1 === s.y2) continue;
        const k = s.y1 === s.y2
          ? `h${s.y1}:${Math.min(s.x1, s.x2)}:${Math.max(s.x1, s.x2)}`
          : `v${s.x1}:${Math.min(s.y1, s.y2)}:${Math.max(s.y1, s.y2)}`;
        if (seenSeg.has(k)) continue;
        seenSeg.add(k); fin.push(s);
      }
      final.set(net.key, fin);
      for (const s of fin) {
        vertexNet[idx(gx(s.x1), gy(s.y1))] = net.i;
        vertexNet[idx(gx(s.x2), gy(s.y2))] = net.i;
      }
    }
    if (!failed.length) { success = { sname, final }; break; }
    if (sname === strategies[strategies.length - 1][0]) return { ok: false, failed, strategy: sname };
  }
  // 单引脚 stub（跨页网孤立引脚）：直线段，过 T 型/压线静态扫描
  const stubSegs = new Map();
  for (const st of stubs) {
    const p = pinAt.get(st.pin);
    if (!p) continue;
    const seg = { x1: p.x, y1: p.y, x2: p.x + st.dir[0] * st.len, y2: p.y + st.dir[1] * st.len };
    stubSegs.set(st.key, [seg]);
  }
  return { ok: true, segs: success.final, stubSegs, strategy: success.sname, hit: success };
}

/** 交给 routePage 的器件体（模块级太丑——改为参数化：见 routePage 调用处） */

/* ═══════════════ 7. 连通性自检 + T 型扫描（写盘前） ═══════════════ */
export function selfCheck({ pinAt, expected, segs, netLabels = new Set() }) {
  const parent = new Map();
  const find = (a) => { while (parent.get(a) !== a) { parent.set(a, parent.get(parent.get(a))); a = parent.get(a); } return a; };
  const ensure = (k) => { if (!parent.has(k)) parent.set(k, k); };
  const uni = (a, b) => { ensure(a); ensure(b); const ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra, rb); };
  for (const list of segs.values()) for (const s of list) uni(`${s.x1},${s.y1}`, `${s.x2},${s.y2}`);
  // 同名NET标签是原生电气连接；仍由几何合并捕获异网端点相碰造成的短路。
  for (const [name, list] of segs) if (netLabels.has(name) && list.length) {
    for (const s of list) uni(`${list[0].x1},${list[0].y1}`, `${s.x1},${s.y1}`);
  }
  const groups = new Map();
  for (const k of pinAt.keys()) {
    const p = pinAt.get(k); ensure(`${p.x},${p.y}`);
    const r = find(`${p.x},${p.y}`);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(k);
  }
  const ours = [...groups.values()].map(g => [...g].sort().join(' ')).sort();
  const want = expected.map(e => [...e.pins].sort().join(' ')).sort();
  const same = JSON.stringify(ours) === JSON.stringify(want);
  let detail = null;
  if (!same) {
    const os = new Set(ours), ws = new Set(want);
    detail = { missing: want.filter(g => !os.has(g)), extra: ours.filter(g => !ws.has(g)) };
  }
  return { same, ours: ours.length, want: want.length, detail };
}

/** T 型压线风险：任何线段端点落在【外网线段内部】= 风险 */
export function tRisk(segsMap) {
  const all = [];
  for (const [key, list] of segsMap) for (const s of list) all.push({ key, s });
  let risk = 0;
  const hits = [];
  for (const { key, s } of all) for (const [x, y] of [[s.x1, s.y1], [s.x2, s.y2]]) {
    for (const { key: k2, s: t } of all) {
      if (k2 === key) continue;
      const horiz = t.y1 === t.y2;
      const on = horiz ? (y === t.y1 && Math.min(t.x1, t.x2) < x && x < Math.max(t.x1, t.x2))
        : (x === t.x1 && Math.min(t.y1, t.y2) < y && y < Math.max(t.y1, t.y2));
      if (on) { risk++; hits.push({ net: key, at: [x, y], crossNet: k2 }); }
    }
  }
  return { risk, hits };
}

/** 点是否落在（严格/含端点的）线段上（正交段） */
export function segContains(seg, x, y, strict = true) {
  const horiz = seg.y1 === seg.y2;
  if (horiz) {
    if (y !== seg.y1) return false;
    const a = Math.min(seg.x1, seg.x2), b = Math.max(seg.x1, seg.x2);
    return strict ? (x > a && x < b) : (x >= a && x <= b);
  }
  if (x !== seg.x1) return false;
  const a = Math.min(seg.y1, seg.y2), b = Math.max(seg.y1, seg.y2);
  return strict ? (y > a && y < b) : (y >= a && y <= b);
}

/** 引脚压线风险：异网线段（含端点）落在引脚上 = 引擎端 T 型短路（我方自检按端点并查，抓不到 interior 情形） */
export function pinOnWireRisk(segsMap, pinAt, pinNetName) {
  let risk = 0; const hits = [];
  for (const [k, v] of pinAt) {
    const myNet = pinNetName.get(k);
    for (const [key, list] of segsMap) {
      if (key === myNet) continue;
      for (const s of list) if (segContains(s, v.x, v.y, false)) { risk++; hits.push({ pin: k, pinNet: myNet, wireNet: key, at: [v.x, v.y] }); }
    }
  }
  return { risk, hits };
}

/** 平行重叠扫描（异网共线重叠） */
export function overlapRisk(segsMap) {
  const all = [];
  for (const [key, list] of segsMap) for (const s of list) all.push({ key, s });
  let risk = 0;
  for (let a = 0; a < all.length; a++) for (let b = a + 1; b < all.length; b++) {
    const A = all[a], B = all[b];
    if (A.key === B.key) continue;
    const ah = A.s.y1 === A.s.y2, bh = B.s.y1 === B.s.y2;
    if (ah !== bh) continue;
    if (!ah) { if (A.s.x1 !== B.s.x1) continue; } else if (A.s.y1 !== B.s.y1) continue;
    const [m1, M1] = ah ? [Math.min(A.s.x1, A.s.x2), Math.max(A.s.x1, A.s.x2)] : [Math.min(A.s.y1, A.s.y2), Math.max(A.s.y1, A.s.y2)];
    const [m2, M2] = ah ? [Math.min(B.s.x1, B.s.x2), Math.max(B.s.x1, B.s.x2)] : [Math.min(B.s.y1, B.s.y2), Math.max(B.s.y1, B.s.y2)];
    if (Math.min(M1, M2) - Math.max(m1, m2) > 0) risk++;
  }
  return risk;
}

/* ═══════════════ 8. 静态校验 V1~V14（06-docs/09 §8） ═══════════════ */

/** 原理图页内校验（写盘前）：V1 partId、V2 库引用、V3 正交/lineGroup、V4 id/ticket、
 *  V5 组件<属性 ticket、V6 META 殿后+文档序、V8 T型、V9 连通自检、V10 位号集 */
export function validatePage({ lines, libDocs, comps, partIds, docUuids, expectedGroups, pinAt, segsMap, netLabels }) {
  const errs = [];
  const recs = [];
  for (const l of lines) {
    const s = l.indexOf('||'); if (s < 0) { errs.push({ v: 'V7', msg: '行无 || 分隔' }); continue; }
    try { const sh = JSON.parse(l.slice(0, s)); let b = l.slice(s + 2); if (b.endsWith('|')) b = b.slice(0, -1); recs.push({ sh, body: JSON.parse(b), line: l }); }
    catch { errs.push({ v: 'V7', msg: 'JSON 解析失败: ' + l.slice(0, 80) }); }
  }
  // V6 顺序：docHead 必须第一、META 必须最后、CANVAS 在业务前
  const types = recs.map(r => r.sh.type);
  if (types[0] !== 'DOCHEAD') errs.push({ v: 'V6', msg: '首行非 DOCHEAD' });
  if (types[types.length - 1] !== 'META') errs.push({ v: 'V6', msg: '末行非 META（06-docs/07 §6.1 坑①）' });
  const canvasIdx = types.indexOf('CANVAS'), firstBiz = types.findIndex(t => ['COMPONENT', 'ATTR', 'WIRE', 'LINE'].includes(t));
  if (canvasIdx < 0 || (firstBiz >= 0 && canvasIdx > firstBiz)) errs.push({ v: 'V6', msg: 'CANVAS 不在业务记录之前' });
  const metaIdx = types.lastIndexOf('META');
  if (metaIdx >= 0 && firstBiz >= 0 && metaIdx < firstBiz) errs.push({ v: 'V6', msg: 'META 在业务记录之前' });
  // V1/V2 组件
  const wireIds = new Set(recs.filter(r => r.sh.type === 'WIRE').map(r => r.sh.id));
  const compIds = new Set();
  for (const r of recs) {
    if (r.sh.type === 'COMPONENT') {
      compIds.add(r.sh.id);
      const pid = r.body.partId;
      if (!(partIds.has(pid) || String(pid || '').startsWith('pid'))) errs.push({ v: 'V1', msg: `partId 无对应 PART: ${pid}` });
    }
  }
  const tkMap = new Map(recs.map(r => [r.sh.id, r.sh.ticket]));
  const seenIds = new Map(), seenTk = new Set();
  for (const r of recs) {
    if (r.sh.type === 'DOCHEAD' || r.sh.type === 'META') continue; // 骨架行 ticket 不参与（原样）
    if (seenIds.has(r.sh.id)) errs.push({
      v: 'V4', msg: `id 重复: ${r.sh.id} (${seenIds.get(r.sh.id)} × ${r.sh.type})${r.sh.type === 'LINE' ? ` seg=(${r.body.startX},${r.body.startY})→(${r.body.endX},${r.body.endY}) grp=${r.body.lineGroup}` : ''}`,
    });
    seenIds.set(r.sh.id, r.sh.type);
    if (seenTk.has(r.sh.ticket)) errs.push({ v: 'V4', msg: `ticket 重复: ${r.sh.ticket}` });
    seenTk.add(r.sh.ticket);
    const t = r.sh.type;
    if (t === 'ATTR') {
      const pid = r.body.parentId;
      if (pid && tkMap.has(pid) && tkMap.get(pid) >= r.sh.ticket) errs.push({ v: 'V5', msg: `组件 ticket(${tkMap.get(pid)}) >= 属性 ticket(${r.sh.ticket})` });
      if (r.body.key === 'Symbol' && !docUuids.has(r.body.value)) errs.push({ v: 'V2', msg: `Symbol uuid 缺失: ${r.body.value}` });
      if (r.body.key === 'Device' && !docUuids.has(r.body.value)) errs.push({ v: 'V2', msg: `Device uuid 缺失: ${r.body.value}` });
    }
    if (t === 'LINE') {
      if (r.body.startX !== r.body.endX && r.body.startY !== r.body.endY) errs.push({ v: 'V3', msg: `线段不正交: ${r.sh.id}` });
      if (!wireIds.has(r.body.lineGroup)) errs.push({ v: 'V3', msg: `lineGroup 悬空: ${r.body.lineGroup}` });
    }
  }
  // V9 连通自检
  if (expectedGroups) {
    let actual = segsMap, labels = new Set();
    if (netLabels) {
      // 从实际输出记录重建标签连接，防止计划正确、写出的NET值错误仍被验收通过。
      const names = new Map(recs.filter(r => r.sh.type === 'ATTR' && r.body.key === 'NET')
        .map(r => [r.body.parentId, r.body.value]));
      actual = new Map(); labels = new Set(names.values());
      for (const r of recs.filter(r => r.sh.type === 'LINE')) {
        const b = r.body, name = names.get(b.lineGroup) ?? `wire:${b.lineGroup}`;
        if (!actual.has(name)) actual.set(name, []);
        actual.get(name).push({ x1: b.startX, y1: b.startY, x2: b.endX, y2: b.endY });
      }
    }
    const sc = selfCheck({ pinAt, expected: expectedGroups, segs: actual, netLabels: labels });
    if (!sc.same) errs.push({ v: 'V9', msg: `连通分量不一致（我方${sc.ours}/期望${sc.want}）`, detail: sc.detail });
  }
  // V8 T 型 + 平行重叠
  if (segsMap) {
    const tr = tRisk(segsMap);
    if (tr.risk) errs.push({ v: 'V8', msg: `T 型压线风险 ${tr.risk} 处`, detail: tr.hits.slice(0, 5) });
    const ov = overlapRisk(segsMap);
    if (ov) errs.push({ v: 'V8', msg: `平行重叠风险 ${ov} 处` });
  }
  return errs;
}

/** PCB 业务记录校验：V12 联动引用、V13 板框、V14 id 形状 */
export function validatePcb({ lines, comps, pads /* [{ref,cid,padNum,padLocalId}] */, outline /* {path} */ }) {
  const errs = [];
  const recs = [];
  for (const l of lines) {
    const s = l.indexOf('||'); if (s < 0) { errs.push({ v: 'V7', msg: '行无 ||' }); continue; }
    try {
      const sh = JSON.parse(l.slice(0, s));
      let b = l.slice(s + 2); if (b.endsWith('|')) b = b.slice(0, -1);
      recs.push({ sh, body: b === '' ? {} : JSON.parse(b) });   // 原工程存在 ||| 空载荷记录（2 条 RULE_SELECTOR，引擎认）
    } catch { errs.push({ v: 'V7', msg: 'JSON 解析失败: ' + l.slice(0, 80) }); }
  }
  const compIds = new Set(recs.filter(r => r.sh.type === 'COMPONENT').map(r => r.sh.id));
  const seenIds = new Set();
  const tkMap = new Map(recs.map(r => [r.sh.id, r.sh.ticket]));
  for (const r of recs) {
    if (r.sh.type === 'DOCHEAD') continue;
    if (seenIds.has(r.sh.id)) errs.push({ v: 'V4', msg: `PCB id 重复: ${r.sh.id}` });
    seenIds.add(r.sh.id);
    // ticket 不做唯一性硬卡：原工程 PCB 文档实测存在 7 处重复 ticket（引擎不要求）；我方生成侧仍自增唯一
    if (r.sh.type === 'ATTR') {
      const pid = r.body.parentId;
      if (!compIds.has(pid)) errs.push({ v: 'V12', msg: `ATTR parentId 悬空: ${pid}` });
      else if (tkMap.has(pid) && tkMap.get(pid) >= r.sh.ticket) errs.push({ v: 'V5', msg: `PCB 组件 ticket >= 属性 ticket` });
    }
    if (r.sh.type === 'PAD_NET') {
      const id = r.sh.id;
      if (!/^\["PAD_NET","[0-9a-f]{16}","[^"]+","[^"]*"\]$/.test(id)) errs.push({ v: 'V12', msg: `PAD_NET id 形状错: ${id}` });
      else {
        const cid = JSON.parse(id)[1];
        if (!compIds.has(cid)) errs.push({ v: 'V12', msg: `PAD_NET 指向不存在组件: ${cid}` });
      }
    }
    if (r.sh.type === 'COMPONENT') {
      const a = r.body.attrs || {};
      if (!a['Unique ID']) errs.push({ v: 'V14', msg: `组件缺 Unique ID: ${r.sh.id}` });
    }
  }
  // 每个 pad 必有 PAD_NET；每个组件至少一条 ATTR Designator
  const padNetIds = new Set(recs.filter(r => r.sh.type === 'PAD_NET').map(r => r.sh.id));
  for (const p of pads) {
    const id = JSON.stringify(['PAD_NET', p.cid, p.padNum, p.padLocalId]);
    if (!padNetIds.has(id)) errs.push({ v: 'V12', msg: `缺 PAD_NET: ${p.ref} pad ${p.padNum}/${p.padLocalId}` });
  }
  // V13 板框
  const polys = recs.filter(r => r.sh.type === 'POLY' && r.body.layerId === 11);
  if (!polys.length) errs.push({ v: 'V13', msg: '无 layerId:11 板框 POLY' });
  else {
    const p = polys[0].body;
    if (!Array.isArray(p.path) || p.path[2] !== 'L') errs.push({ v: 'V13', msg: '板框 path 缺 L 标记（AGENTS F4）' });
    else {
      const xs = [], ys = [];
      for (let i = 0; i < p.path.length; i += (typeof p.path[i] === 'string' ? 1 : 2)) {
        if (typeof p.path[i] === 'string') continue;
        xs.push(p.path[i]); ys.push(p.path[i + 1]);
      }
      const closed = xs[0] === xs[xs.length - 1] && ys[0] === ys[ys.length - 1];
      if (!closed) errs.push({ v: 'V13', msg: '板框未闭合' });
      if (outline) {
        const inside = xs.every((x, i) => x >= outline.minX && x <= outline.maxX) && ys.every(y => y >= outline.minY && y <= outline.maxY);
        if (!inside) errs.push({ v: 'V13', msg: '板框未包住全部器件坐标（F11）' });
      }
    }
  }
  return errs;
}

/* ═══════════════ 9. 网表解析与连通性签名对账 ═══════════════ */

/** Protel2 网表 → {refs:Set, netOf:Map('REF.pin'→net)} */
export function parseProtel2(txt) {
  const refs = new Set();
  const lines = txt.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) if (lines[i] === 'DESIGNATOR' && lines[i + 2] === 'FOOTPRINT') refs.add(lines[i + 1].trim());
  const netOf = new Map();
  let inNet = false, name = null;
  for (const raw of lines) {
    const l = raw.trim();
    if (l === '(') { inNet = true; name = null; continue; }
    if (l === ')') { inNet = false; name = null; continue; }
    if (!inNet || !l) continue;
    if (name === null) { name = l; continue; }
    const tok = l.split(/\s+/)[0];
    const d = tok.indexOf('-');
    if (d > 0) netOf.set(`${tok.slice(0, d)}.${tok.slice(d + 1)}`, name);
  }
  return { refs, netOf };
}

/** 连通性签名对账（06-docs/07 §9 A3 修订）：按引脚集合比，不按网名（$ 自动网名两侧不同）
 *  规则 = B3 29/29 口径：多引脚网逐组相等；单引脚网允许未入表或自成一组；未联网引脚不得被并 */
export function signatureCompare(telNets, exportedNetOf) {
  const findings = [];
  const groups = new Map();
  for (const [pin, net] of exportedNetOf) { if (!groups.has(net)) groups.set(net, []); groups.get(net).push(pin); }
  const gkey = (pins) => [...pins].sort().join(' ');
  const byKey = new Map([...groups.entries()].map(([n, ps]) => [gkey(ps), n]));
  const multi = telNets.filter(n => n.pins.length >= 2);
  const single = telNets.filter(n => n.pins.length === 1);
  for (const n of multi) {
    const want = gkey(n.pins.map(p => `${p.ref}.${p.pin}`));
    const got = byKey.get(want);
    findings.push(got !== undefined
      ? { net: n.name, status: 'PASSED', gotNet: got, pins: n.pins.length }
      : { net: n.name, status: 'FAILED', want });
  }
  for (const n of single) {
    const pin = `${n.pins[0].ref}.${n.pins[0].pin}`;
    const now = exportedNetOf.get(pin);
    if (now === undefined) findings.push({ net: n.name, status: 'PASSED', detail: '孤立引脚未入网表（合理）', pin });
    else if (groups.get(now).length === 1) findings.push({ net: n.name, status: 'PASSED', detail: '孤立引脚自成一组', pin });
    else findings.push({ net: n.name, status: 'FAILED', detail: `孤立引脚被并入 ${now}`, pin });
  }
  // 未联网引脚（在 .tel 完全不出现的我方引脚）不得被并组 —— 由调用方传 allPins
  const failed = findings.filter(f => f.status === 'FAILED');
  return { passed: findings.length - failed.length, failed: failed.length, findings, failedList: failed };
}

/** 未联网引脚防并检查（调用方给 allPins = 我方全部 'REF.pin'） */
export function unconnectedCheck(allPins, telNets, exportedNetOf) {
  const connected = new Set(telNets.flatMap(n => n.pins.map(p => `${p.ref}.${p.pin}`)));
  const groups = new Map();
  for (const [pin, net] of exportedNetOf) { if (!groups.has(net)) groups.set(net, []); groups.get(net).push(pin); }
  const bad = [];
  for (const p of allPins) {
    if (connected.has(p)) continue;
    const net = exportedNetOf.get(p);
    if (net !== undefined && groups.get(net).length > 1) bad.push({ pin: p, net });
  }
  return bad;
}
