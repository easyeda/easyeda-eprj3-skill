#!/usr/bin/env node
/* ============================================================================
 * 06-检查器-pcb-engineer-quality.mjs —— PCB 工程师质量检查器（离线原型 v0.1）
 *
 * 用法：
 *   node 06-检查器-pcb-engineer-quality.mjs <PCB.epcb2 路径或 eprj3 工程目录> [--json]
 *
 * 干什么：读嘉立创 EDA 专业版 .epcb2 原生文档（append-log 行协议），重放活跃态，
 * 按「工程师实践基准」（来源：地阔星 STM32F103C8T6 开发板实测，见 02 号文档）
 * 逐项体检走线/过孔/铺铜/泪滴/丝印/规则绑定/网络健康，输出人读报告（--json 出机器格式）。
 *
 * 口径（与工作流 pcb-native-geometry.mjs 同源）：
 *   - 行协议：每行 {JSON头}||{JSON体}|，DOCHEAD 开新文档，体空 = tombstone 删除
 *   - 活跃态：type+id 后写覆盖，删除即剔除；坏行计数上报（fail-visible）
 *   - 坐标单位：mil（CANVAS 标定）；1 mil = 0.0254 mm
 *   - 层号：1/2 顶/底铜，15/16 内层铜，3/4 顶/底丝印，11 板框，12 通孔焊盘
 *
 * 已知近似（原型阶段如实声明）：
 *   - 板框按 BOARD_OUTLINE 包围盒矩形近似（圆角/多边形板略有偏差）
 *   - 走线-板边净距用端点+半线宽近似（不含 ARC 弧段）
 *   - 位号-焊盘净距用「锚点到最近焊盘中心」近似（不含文本框实际覆盖范围）
 *   - 拐角统计只看 LINE-LINE 关节点（度数=2），ARC 参与的拐角不计
 * ========================================================================= */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { nativeFootprintOrigin, footprintLocalPoint } from './pcb-footprint-origin.mjs'

const MIL = 0.0254 /* mm */
const COPPER_LAYERS = [1, 2, 15, 16]
const isPower = (n) => /GND|VCC|VBAT|VDD|VSS|VIN|\+\s?\d+V|3V3|5V|12V|PWR/i.test(String(n || ''))
const hypot = (a, b) => Math.sqrt(a * a + b * b)
const mm = (mil) => mil * MIL

/* ---------------- 行协议解析（fail-visible） ---------------- */
function parseFile(file) {
  const text = fs.readFileSync(file, 'utf8')
  const docs = []
  let cur = null, bad = 0, tombstones = 0, total = 0
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '')
    if (!line.trim()) continue
    total++
    const i = line.indexOf('}||')
    if (i < 0) { bad++; continue }
    let head
    try { head = JSON.parse(line.slice(0, i + 1)) } catch { bad++; continue }
    let p = line.slice(i + 3)
    if (p.endsWith('|')) p = p.slice(0, -1)
    let body = null
    try { body = p ? JSON.parse(p) : null } catch { bad++; continue }
    if (head.type === 'DOCHEAD') {
      cur = { docType: body && body.docType, uuid: body && body.uuid, recs: new Map(), dels: 0 }
      docs.push(cur)
      continue
    }
    if (!cur) { bad++; continue }
    const key = head.type + ':' + (typeof head.id === 'string' ? head.id : JSON.stringify(head.id))
    if (body === null) { cur.recs.delete(key); cur.dels++; tombstones++; continue }
    cur.recs.set(key, { type: head.type, id: head.id, body })
  }
  return { docs, bad, tombstones, total }
}
const recList = (doc, type) => {
  const out = []
  for (const r of doc.recs.values()) if (r.type === type) out.push(r)
  return out
}
const idTail = (id) => (typeof id === 'string' ? id : Array.isArray(id) ? id[id.length - 1] : String(id))

/* ---------------- 体检 ---------------- */
/** 检查一个 .epcb2 的工程师实践质量（EP 基准，见 06-machine-readable-rules.json.engineerPractice）。
 *  返回 { file, board, checks[], summary:{pass,warn,fail,info,score} }；只读，不修改工程。 */
export function inspectPcb(file) {
  const { docs, bad, tombstones } = parseFile(file)

  /* PCB 主文档 = docType=PCB 中 LINE 最多的文档 */
  let pcb = null, best = -1
  for (const d of docs) {
    if (d.docType !== 'PCB') continue
    const n = recList(d, 'LINE').length
    if (n > best) { best = n; pcb = d }
  }
  if (!pcb) throw new Error('未找到 PCB 主文档（docType=PCB）')

  /* 封装库：uuid → 焊盘局部坐标（mil） */
  const footprints = new Map()
  for (const d of docs) {
    if (d.docType !== 'FOOTPRINT') continue
    const origin = nativeFootprintOrigin({recs:[...d.recs.values()]})
    const pads = recList(d, 'PAD').map((r) => {
      const b = r.body, dp = b.defaultPad || {}
      const [x,y] = footprintLocalPoint([b.centerX,b.centerY],origin)
      return { num: b.num, x, y, through: b.layerId === 12 || b.hole != null, w: dp.width, h: dp.height }
    }).filter((p) => isFinite(p.x) && isFinite(p.y))
    footprints.set(d.uuid, pads)
  }

  /* 元件 / 位号 / 封装指针 / 焊盘网络 */
  const comps = new Map()
  for (const r of recList(pcb, 'COMPONENT')) {
    const b = r.body
    comps.set(idTail(r.id), { id: idTail(r.id), x: b.x, y: b.y, angle: b.angle || 0, layerId: b.layerId, designator: null, fpUuid: null, nets: new Set(), pads: [] })
  }
  for (const r of recList(pcb, 'ATTR')) {
    const b = r.body, pid = b.parentId
    if (!pid || !comps.has(pid)) continue
    const c = comps.get(pid)
    if (b.key === 'Designator') c.designator = { value: b.value, x: b.x, y: b.y, angle: b.angle || 0, fontSize: b.fontSize, strokeWidth: b.strokeWidth, layerId: b.layerId }
    else if (b.key === 'Footprint' && b.value) c.fpUuid = b.value
  }
  const netPadCount = new Map()
  for (const r of recList(pcb, 'PAD_NET')) {
    const net = r.body.padNet
    const id = Array.isArray(r.id) ? r.id : []
    if (net) netPadCount.set(net, (netPadCount.get(net) || 0) + 1)
    const c = comps.get(id[1])
    if (c && net) c.nets.add(net)
  }

  /* 走线/过孔点集（用于焊盘变换择优） */
  const lines = recList(pcb, 'LINE').map((r) => r.body).filter((b) => COPPER_LAYERS.includes(b.layerId))
  const arcs = recList(pcb, 'ARC').map((r) => r.body).filter((b) => COPPER_LAYERS.includes(b.layerId))
  const vias = recList(pcb, 'VIA').map((r) => r.body)
  const strings = recList(pcb, 'STRING').map((r) => r.body)
  const pours = recList(pcb, 'POUR').map((r) => r.body)
  const teardrops = recList(pcb, 'TEARDROP').map((r) => r.body)
  const netsRec = recList(pcb, 'NET').map((r) => r.body)
  const rulesRec = recList(pcb, 'RULE')
  const selectors = recList(pcb, 'RULE_SELECTOR').map((r) => r.body)

  const ptsByNet = new Map()
  for (const b of lines) {
    if (!ptsByNet.has(b.netName)) ptsByNet.set(b.netName, [])
    ptsByNet.get(b.netName).push([b.startX, b.startY], [b.endX, b.endY])
  }

  /* 元件焊盘绝对坐标：顶面(T0)/底面镜像(T1) 双变换，按「焊盘→同名走线端点均距」择优 */
  for (const c of comps.values()) {
    const pads = c.fpUuid ? (footprints.get(c.fpUuid) || []) : []
    const th = (c.angle || 0) * Math.PI / 180
    const cos = Math.cos(th), sin = Math.sin(th)
    const build = (mirror) => pads.map((p) => ({
      x: mirror ? c.x + p.x * cos + p.y * sin : c.x + p.x * cos - p.y * sin,
      y: mirror ? c.y + p.x * sin - p.y * cos : c.y + p.x * sin + p.y * cos,
      through: p.through, num: p.num,
    }))
    const score = (list) => {
      let s = 0, n = 0
      for (const p of list) {
        let pts = []
        for (const net of c.nets) { const a = ptsByNet.get(net); if (a) pts = pts.concat(a) }
        if (!pts.length) continue
        let d = Infinity
        for (const q of pts) { const e = hypot(p.x - q[0], p.y - q[1]); if (e < d) d = e }
        s += d; n++
      }
      return n ? s / n : Infinity
    }
    const s0 = score(build(false)), s1 = score(build(true))
    c.pads = s1 < s0 ? build(true) : build(false)
    c.mirror = s1 < s0
  }

  /* 板框（BOARD_OUTLINE 包围盒近似）：兼容 ["R",x,y,w,h,...] 矩形与 [x,y,"L",x,y,...] 点列表两种格式 */
  let outline = null
  for (const r of recList(pcb, 'POLY')) {
    const b = r.body
    if (b.polyType !== 'BOARD_OUTLINE' && b.layerId !== 11) continue
    const n = (b.path || []).filter((x) => typeof x === 'number')
    if (n.length < 4) continue
    let got = null
    if (b.path[0] === 'R') {
      const cands = [
        { x0: n[0], y0: n[1], x1: n[2], y1: n[3] },
        { x0: n[0], y0: n[1] - n[3], x1: n[0] + n[2], y1: n[1] },
      ]
      got = cands.find((c) => c.x1 - c.x0 >= 100 && c.y1 - c.y0 >= 100) || null
    } else if (n.length % 2 === 0) {
      /* 点列表：数字按 x,y 交替成对（忽略 L/ARC 令牌；含弧的板框会有近似误差） */
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
      for (let i = 0; i < n.length; i += 2) {
        x0 = Math.min(x0, n[i]); x1 = Math.max(x1, n[i])
        y0 = Math.min(y0, n[i + 1]); y1 = Math.max(y1, n[i + 1])
      }
      if (x1 - x0 >= 100 && y1 - y0 >= 100) got = { x0, y0, x1, y1 }
    }
    if (got) { outline = got; break }
  }
  if (!outline) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
    for (const b of lines) {
      x0 = Math.min(x0, b.startX, b.endX); x1 = Math.max(x1, b.startX, b.endX)
      y0 = Math.min(y0, b.startY, b.endY); y1 = Math.max(y1, b.startY, b.endY)
    }
    outline = { x0, y0, x1, y1, approx: true }
  }
  const boardWmm = (outline.x1 - outline.x0) * MIL
  const boardHmm = (outline.y1 - outline.y0) * MIL
  const areaCm2 = (boardWmm * boardHmm) / 100

  /* ---------- 走线指标 ---------- */
  const segLens = lines.map((b) => hypot(b.endX - b.startX, b.endY - b.startY))
  const microSeg = segLens.filter((l) => l * MIL < 0.1).length
  const microPct = segLens.length ? +(microSeg / segLens.length * 100).toFixed(1) : 0
  const avgSegmm = segLens.length ? +(segLens.reduce((a, b) => a + b, 0) / segLens.length * MIL).toFixed(2) : 0
  let nonInt = 0
  for (const b of lines) for (const v of [b.startX, b.startY, b.endX, b.endY]) if (Math.abs(v - Math.round(v)) > 1e-9) nonInt++
  const nonIntPct = lines.length ? +((nonInt / (lines.length * 4)) * 100).toFixed(1) : 0

  /* 拐角直方图（关节点法）：度数=2 的端点为关节，转向角 = 180° − 两段背离向量夹角 */
  const corner = { 0: 0, 45: 0, 90: 0, 135: 0, 180: 0 }
  const turn180ByNet = new Map()
  {
    const key = (x, y) => Math.round(x * 100) + ',' + Math.round(y * 100)
    const adj = new Map()
    for (const b of lines) {
      for (const pt of [[b.startX, b.startY], [b.endX, b.endY]]) {
        const kk = key(pt[0], pt[1])
        if (!adj.has(kk)) adj.set(kk, [])
        adj.get(kk).push(b)
      }
    }
    const netOf = new Map()
    for (const b of lines) { netOf.set(b, b.netName) }
    for (const [kk, arr] of adj) {
      if (arr.length !== 2) continue
      const [a, b2] = arr
      if (a === b2) continue
      const pt = kk.split(',').map((v) => v / 100)   /* key 是 round(x*100)，还原真实坐标 */
      const away = (s) => (key(s.startX, s.startY) === kk ? [s.endX - pt[0], s.endY - pt[1]] : [s.startX - pt[0], s.startY - pt[1]])
      const da = away(a), db = away(b2)
      const dot = da[0] * db[0] + da[1] * db[1]
      const cross = da[0] * db[1] - da[1] * db[0]
      const phi = Math.abs(Math.atan2(cross, dot) * 180 / Math.PI) /* 背离向量夹角 0..180 */
      const turn = Math.round(180 - phi)                            /* 转向角：0=共线，45=斜切，90=直角，135=锯齿，180=掉头 */
      const bucket = turn <= 22 ? 0 : turn <= 67 ? 45 : turn <= 112 ? 90 : turn <= 157 ? 135 : 180
      corner[bucket]++
      if (bucket === 180 || bucket === 135) {
        const net = netOf.get(a) || netOf.get(b2)
        turn180ByNet.set(net, (turn180ByNet.get(net) || 0) + 1)
      }
    }
  }
  const totCorner = corner[45] + corner[90] + corner[135]
  const p45 = totCorner ? +(corner[45] / totCorner * 100).toFixed(1) : 0
  const p135 = totCorner ? +(corner[135] / totCorner * 100).toFixed(1) : 0
  const serpSuspects = [...turn180ByNet.entries()].filter(([, n]) => n >= 3).map(([n]) => n)

  /* 线宽分档 */
  const widthHist = new Map(), signalWidths = new Map(), powerWidths = new Map()
  for (const b of lines) {
    widthHist.set(b.width, (widthHist.get(b.width) || 0) + 1)
    const m = isPower(b.netName) ? powerWidths : signalWidths
    m.set(b.width, (m.get(b.width) || 0) + 1)
  }
  const domOf = (m) => { let w = null, c = -1; for (const [k, v] of m) if (v > c) { c = v; w = k } return w }
  const signalDom = domOf(signalWidths), powerDom = domOf(powerWidths)
  const minSignal = signalWidths.size ? Math.min(...signalWidths.keys()) : null

  /* 过孔 */
  const viaSpecs = new Map()
  for (const v of vias) {
    const k = v.viaDiameter + '/' + v.holeDiameter
    viaSpecs.set(k, (viaSpecs.get(k) || 0) + 1)
  }
  const gndVias = vias.filter((v) => v.netName === 'GND')
  let stitchDensity = 0, nnMedMm = null, gridInfo = ''
  if (gndVias.length && areaCm2 > 0) {
    stitchDensity = +(gndVias.length / areaCm2).toFixed(1)
    const ds = []
    for (let i = 0; i < gndVias.length; i++) {
      let d = Infinity
      for (let j = 0; j < gndVias.length; j++) {
        if (i === j) continue
        const e = hypot(gndVias[i].centerX - gndVias[j].centerX, gndVias[i].centerY - gndVias[j].centerY) * MIL
        if (e < d) d = e
      }
      if (isFinite(d)) ds.push(d)
    }
    ds.sort((a, b) => a - b)
    nnMedMm = ds.length ? +ds[Math.floor(ds.length / 2)].toFixed(2) : null
    gridInfo = new Set(gndVias.map((v) => Math.round(v.centerX))).size + ' 条 X 网格线 / ' + new Set(gndVias.map((v) => Math.round(v.centerY))).size + ' 条 Y 网格线'
  }

  /* 铺铜 / 泪滴 */
  const pourDesc = pours.map((p) => p.netName + '@L' + p.layerId + '(' + ((p.pourType && p.pourType.pourType) || '?') + ')')
  const tdRefs = teardrops.reduce((a, t) => a + ((t.refs && t.refs.length) || 0), 0)
  const padTotal = [...netPadCount.values()].reduce((a, b) => a + b, 0)
  const tdCoverage = (padTotal + vias.length) ? Math.min(100, +(tdRefs / (padTotal + vias.length) * 100).toFixed(1)) : 0

  /* 丝印 / 位号 */
  const silkTop = strings.filter((s) => s.layerId === 3).length
  const silkBot = strings.filter((s) => s.layerId === 4).length
  const fontHist = new Map()
  for (const s of strings) fontHist.set(s.fontSize, (fontHist.get(s.fontSize) || 0) + 1)
  const desigs = [...comps.values()].filter((c) => c.designator)
  const angleHist = new Map()
  for (const c of desigs) { const a = ((Math.round(c.designator.angle) % 360) + 360) % 360; angleHist.set(a, (angleHist.get(a) || 0) + 1) }
  const desigClear = []
  for (const c of desigs) {
    if (!c.pads.length || c.designator.x == null) continue
    let d = Infinity
    for (const p of c.pads) { const e = hypot(c.designator.x - p.x, c.designator.y - p.y) * MIL; if (e < d) d = e }
    desigClear.push(+d.toFixed(2))
  }
  desigClear.sort((a, b) => a - b)
  const desigMed = desigClear.length ? desigClear[Math.floor(desigClear.length / 2)] : null
  const desigMin = desigClear.length ? desigClear[0] : null
  const desigOverlap = desigClear.filter((d) => d < 0.2).length

  /* 规则绑定（空 selector = 三类 value 全是空对象；显式 default 是合法兜底，不算空） */
  const emptyOf = (o) => !o || Object.keys(o).length === 0
  const emptySel = selectors.filter((s) => emptyOf(s.ruleKeyValue) && emptyOf(s.copperValue) && emptyOf(s.innerPlaneValue)).length

  /* 网络健康 */
  const singlePin = [...netPadCount.entries()].filter(([, n]) => n === 1).map(([n]) => n).sort()
  const eqGroups = new Set()
  for (const b of netsRec) if (b && b.equalLengthGroupName) eqGroups.add(b.equalLengthGroupName)
  let netLenPlaceholder = false
  for (const r of rulesRec) {
    if (/NET_LENGTH/i.test(JSON.stringify(r.id)) && /"netLen(Min|Max)"\s*:\s*0\b/.test(JSON.stringify(r.body))) netLenPlaceholder = true
  }

  /* 板边净距（端点+半线宽近似） */
  const rectDist = (x, y) => {
    const dx = Math.max(outline.x0 - x, 0, x - outline.x1)
    const dy = Math.max(outline.y0 - y, 0, y - outline.y1)
    return dx === 0 && dy === 0 ? Math.min(x - outline.x0, outline.x1 - x, y - outline.y0, outline.y1 - y) : hypot(dx, dy)
  }
  let minTrackEdge = Infinity, minViaEdge = Infinity
  for (const b of lines) {
    const half = (b.width || 0) / 2
    minTrackEdge = Math.min(minTrackEdge, rectDist(b.startX, b.startY) - half, rectDist(b.endX, b.endY) - half)
  }
  for (const v of vias) minViaEdge = Math.min(minViaEdge, rectDist(v.centerX, v.centerY) - (v.viaDiameter || 0) / 2)
  minTrackEdge = isFinite(minTrackEdge) ? +(minTrackEdge * MIL).toFixed(2) : null
  minViaEdge = isFinite(minViaEdge) ? +(minViaEdge * MIL).toFixed(2) : null

  /* ---------- 评分（阈值 = 工程师板实测包络，依据 02 号文档） ---------- */
  const checks = []
  const add = (name, verdict, value, target, note) => checks.push({ name, verdict, value, target, note: note || '' })

  add('微段占比（<0.1mm）', microPct < 10 ? 'PASS' : microPct < 30 ? 'WARN' : 'FAIL', microPct + '%', '<10%（工程师板 5.6%）',
    segLens.length + ' 段走线，微段 ' + microSeg + ' 段；平均段长 ' + avgSegmm + 'mm（目标 ≥1.5，工程师板 1.82）')
  add('平均段长', avgSegmm >= 1.5 ? 'PASS' : avgSegmm >= 0.8 ? 'WARN' : 'FAIL', avgSegmm + 'mm', '≥1.5mm', '')
  add('45° 拐角占比', p45 >= 80 ? 'PASS' : p45 >= 60 ? 'WARN' : 'FAIL', p45 + '%', '≥80%（工程师板 87%）',
    '45°=' + corner[45] + ' 90°=' + corner[90] + ' 135°=' + corner[135] + '（LINE 关节点，ARC 不计）')
  add('135° 锯齿角', p135 < 1 ? 'PASS' : p135 < 5 ? 'WARN' : 'FAIL', p135 + '%（' + corner[135] + ' 个）', '<1%（工程师板 9 个）',
    corner[135] >= 3 ? '布线输出疑似 0.01mm 阶梯微段的锯齿' : '')
  const microStep = segLens.filter((l) => l * MIL < 0.02).length
  const microStepPct = segLens.length ? +(microStep / segLens.length * 100).toFixed(1) : 0
  add('超微段占比（<0.02mm）', microStepPct < 1 ? 'PASS' : microStepPct < 10 ? 'WARN' : 'FAIL', microStepPct + '%', '<1%（工程师板 0；工作流复杂板 50.8%）',
    microStep + ' 段 <0.02mm 的「步进抖动」段——布线器输出未做共线合并的直接证据；非整数 mil 坐标点占 ' + nonIntPct + '%（对齐焊盘中心的正常现象，仅作诊断参考）')
  add('信号线宽（主导）', signalDom == null ? 'INFO' : mm(signalDom) >= 0.203 ? 'PASS' : mm(signalDom) >= 0.152 ? 'WARN' : 'FAIL',
    signalDom == null ? '—' : signalDom + 'mil（' + mm(signalDom).toFixed(3) + 'mm）', '≥8mil（工程师板 9-10mil）',
    '全线宽 ' + widthHist.size + ' 档 [' + [...widthHist.keys()].sort((a, b) => a - b).join('/') + ']；信号最细 ' + (minSignal == null ? '—' : minSignal + 'mil'))
  add('电源线宽（主导）', powerDom == null ? 'INFO' : mm(powerDom) >= 0.508 ? 'PASS' : mm(powerDom) >= 0.381 ? 'WARN' : 'FAIL',
    powerDom == null ? '—' : powerDom + 'mil（' + mm(powerDom).toFixed(3) + 'mm）', '≥20mil（工程师板 GND 20 / +5V 23 / 3V3 30）', '')
  add('过孔规格统一性', viaSpecs.size === 0 ? 'INFO' : viaSpecs.size <= 2 ? 'PASS' : viaSpecs.size <= 4 ? 'WARN' : 'FAIL',
    viaSpecs.size + ' 种', '≤2 种（工程师板 1 种 20/12mil）',
    [...viaSpecs.entries()].map(([k, v]) => k + 'mil×' + v).join('，'))
  const stitchOk = stitchDensity >= 3 && (nnMedMm != null && nnMedMm <= 2.0)
  add('GND 缝合密度', gndVias.length === 0 ? 'FAIL' : stitchOk ? 'PASS' : stitchDensity >= 1 ? 'WARN' : 'FAIL',
    stitchDensity + ' 孔/cm²', '≥3 且最近邻 ≤2.0mm（工程师板 4.3 / 1.78mm）',
    gndVias.length + ' 孔 / ' + areaCm2.toFixed(1) + 'cm²；最近邻中位 ' + (nnMedMm == null ? '—' : nnMedMm + 'mm') + '；' + gridInfo + (stitchDensity >= 3 && nnMedMm > 2.0 ? '；密度够但散点不成阵' : ''))
  const gndTop = pours.some((p) => p.netName === 'GND' && p.layerId === 1)
  const gndBot = pours.some((p) => p.netName === 'GND' && p.layerId === 2)
  add('GND 铺铜', gndTop && gndBot ? 'PASS' : pours.some((p) => p.netName === 'GND') ? 'WARN' : 'FAIL',
    pours.filter((p) => p.netName === 'GND').length + ' 块', '顶+底（工程师板双面 SOLID + 局部电源铺铜）',
    pours.length ? pourDesc.join('，') : '无铺铜')
  add('泪滴覆盖', tdCoverage >= 95 ? 'PASS' : tdCoverage >= 50 ? 'WARN' : 'FAIL', tdCoverage + '%', '≥95%（工程师板 100%）',
    teardrops.length + ' 条 / refs ' + tdRefs + '（焊盘 ' + padTotal + ' + 过孔 ' + vias.length + '）')
  add('丝印文本量', strings.length >= 20 ? 'PASS' : strings.length >= 5 ? 'WARN' : 'FAIL', strings.length + ' 条', '接口名/电源名/板名（工程师板 96 条）',
    '顶 ' + silkTop + ' 底 ' + silkBot + '；字高 ' + [...fontHist.entries()].map(([k, v]) => k + 'mil×' + v).join('，'))
  const desigOk = desigs.length === comps.size && comps.size > 0
  add('位号覆盖', desigOk ? 'PASS' : desigs.length ? 'WARN' : 'FAIL', desigs.length + '/' + comps.size, '全部元件有位号', '')
  add('位号-焊盘净距', desigMin == null ? 'INFO' : desigMin >= 0.3 ? 'PASS' : desigMin >= 0.15 ? 'WARN' : 'FAIL',
    desigMin == null ? '—' : 'min ' + desigMin + ' / med ' + desigMed + ' mm', '≥0.3mm（工程师板 0.34-0.97，med 0.82）',
    '重叠(<0.2mm) ' + desigOverlap + ' 个；位号角度 ' + [...angleHist.entries()].map(([k, v]) => k + '°×' + v).join('，'))
  add('规则绑定', selectors.length === 0 ? 'INFO' : emptySel === 0 ? 'PASS' : 'WARN',
    emptySel + '/' + selectors.length + ' 条空绑定', '0 空（工程师板 53 条逐网络真绑定）',
    'RULE ' + rulesRec.length + ' 条；空绑定 = 未给网络挂铺铜/内层规则（工程师板 DIRECT 实心连接）')
  add('单脚网络', singlePin.length === 0 ? 'PASS' : 'WARN', singlePin.length + ' 个', '0（布线前特判：标 NC 或接测试点）',
    singlePin.slice(0, 8).join('，') + (singlePin.length > 8 ? ' …' : ''))
  add('等长组有效性', eqGroups.size === 0 ? 'INFO' : 'WARN', eqGroups.size + ' 组', '有名有实或删组',
    (eqGroups.size ? '组：' + [...eqGroups].join('，') + '；' : '') + (netLenPlaceholder ? 'NET_LENGTH 规则为 0 占位；' : '') + '锐锯齿≥3 的网络：' + (serpSuspects.length ? serpSuspects.join('，') : '未检出'))
  add('走线-板边净距', minTrackEdge == null ? 'INFO' : minTrackEdge >= 0.5 ? 'PASS' : minTrackEdge >= 0.3 ? 'WARN' : 'FAIL',
    minTrackEdge == null ? '—' : minTrackEdge + 'mm', '≥0.5mm（工程师板 1.14mm；嘉立创下限 0.3）',
    '过孔-板边 ' + (minViaEdge == null ? '—' : minViaEdge + 'mm') + '；板 ' + boardWmm.toFixed(1) + '×' + boardHmm.toFixed(1) + 'mm' + (outline.approx ? '（bbox 近似）' : ''))

  const cnt = (v) => checks.filter((c) => c.verdict === v).length
  const scored = checks.filter((c) => c.verdict !== 'INFO').length
  const summary = { pass: cnt('PASS'), warn: cnt('WARN'), fail: cnt('FAIL'), info: cnt('INFO'), score: scored ? Math.round((cnt('PASS') + cnt('WARN') * 0.5) / scored * 100) : null }

  return {
    file,
    board: {
      sizeMm: [+boardWmm.toFixed(1), +boardHmm.toFixed(1)], areaCm2: +areaCm2.toFixed(1),
      components: comps.size, nets: netPadCount.size, tracks: lines.length, arcs: arcs.length,
      vias: vias.length, pours: pours.length, teardrops: teardrops.length, silks: strings.length,
      badLines: bad, tombstones, mirrorHeuristic: [...comps.values()].filter((c) => c.mirror).length,
    },
    checks, summary,
  }
}

/* ---------------- CLI 入口（被 import 时不执行，同 pcb-quality-verify 的守卫方式） ---------------- */
function render(r) {
  const L = []
  L.push('══════ PCB 工程师质量体检 · ' + path.basename(r.file) + ' ══════')
  L.push('板：' + r.board.sizeMm[0] + '×' + r.board.sizeMm[1] + 'mm（' + r.board.areaCm2 + 'cm²） · 元件 ' + r.board.components
    + ' · 网络 ' + r.board.nets + ' · 走线 ' + r.board.tracks + '（弧 ' + r.board.arcs + '）· 过孔 ' + r.board.vias
    + ' · 铺铜 ' + r.board.pours + ' · 泪滴 ' + r.board.teardrops + ' · 丝印 ' + r.board.silks + ' · 坏行 ' + r.board.badLines)
  L.push('')
  for (const c of r.checks) {
    const mark = c.verdict === 'PASS' ? '✔' : c.verdict === 'WARN' ? '▲' : c.verdict === 'FAIL' ? '✖' : '·'
    L.push('  ' + mark + ' ' + c.verdict.padEnd(4) + ' ' + c.name + '：' + c.value)
    L.push('        目标 ' + c.target + (c.note ? '\n        —— ' + c.note : ''))
  }
  L.push('')
  L.push('══════ 评分 ' + r.summary.score + ' / 100（PASS ' + r.summary.pass + ' · WARN ' + r.summary.warn + ' · FAIL ' + r.summary.fail + ' · INFO ' + r.summary.info + '）')
  return L.join('\n')
}

/* ---------------- CLI 入口（被 import 时不执行，同 pcb-quality-verify 的守卫方式） ---------------- */
/** 在工程目录里找最大的 .epcb2（交付工程 = 主 PCB 文档） */
export function findDeliveredPcb(target) {
  if (fs.statSync(target).isFile()) return target
  const cand = []
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const q = path.join(d, e.name)
      if (e.isDirectory()) { if (e.name !== 'exports') walk(q); continue }
      if (e.name.endsWith('.epcb2')) cand.push(q)
    }
  }
  walk(target)
  cand.sort((a, b) => fs.statSync(b).size - fs.statSync(a).size)
  return cand[0] || null
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const json = args.includes('--json')
  const target = args.find((a) => !a.startsWith('--'))
  if (!target) {
    console.error('用法: node pcb-engineer-quality.mjs <PCB.epcb2 或 eprj3 工程目录> [--json]')
    process.exit(2)
  }
  const file = findDeliveredPcb(target)
  if (!file) { console.error('目录里没找到 .epcb2'); process.exit(2) }
  const r = inspectPcb(file)
  if (json) console.log(JSON.stringify(r, null, 2))
  else console.log(render(r))
  process.exit(r.summary.fail > 0 ? 1 : 0)
}
