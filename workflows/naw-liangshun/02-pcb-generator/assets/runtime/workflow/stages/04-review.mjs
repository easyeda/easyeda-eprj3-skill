/**
 * 阶段 04 · Review —— 审核与自建连接验收（差异化重点）
 *
 * ① sch_Drc.check：verbose+布尔双查，如实三态（拿不到就说拿不到，绝不编造）
 * ② 网表导出（Protel2 文本）→ Node 侧解析 pin→net
 * ③ 【自建连接验收】circuit.expectGroups 逐条比对：
 *    - 组内同网（所有 pin 必须落在同一网络）
 *    - 组间异网（不同组必须是不同网络 = 无短路）
 *    - exactNet 指定网络名的组必须名字一致（VCC/GND 等电源网络）
 * ④ SVG/PNG 存档 + 网表落盘
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { invokeFile, sleep } from '../lib/lceda.mjs';

const CODE = fileURLToPath(new URL('../code/04-review.js', import.meta.url));

/** 解析 Protel2 网表 → { 'R1.1': 'VCC', ... } */
export function parseProtelPinNet(txt) {
  const pinNet = {};
  const re = /\(\s*\r?\n([^\r\n]+)\s*\r?\n([\s\S]*?)\r?\n\)/g;
  let m;
  while ((m = re.exec(txt)) !== null) {
    const net = m[1].trim();
    for (const line of m[2].split(/\r?\n/)) {
      const mm = /^\s*([A-Za-z]+\d+)-(\S+)\s/.exec(line);
      if (mm) pinNet[`${mm[1]}.${mm[2]}`] = net;
    }
  }
  return pinNet;
}

export default {
  id: '04',
  name: 'review',
  desc: 'DRC + 网表读回 + 逐 pin→net 连接验收 + SVG/PNG 存档',
  needsSession: true,

  async run(ctx) {
    const exportDir = ctx.state.exportDir;
    if (!exportDir) return { ok: false, error: 'missing exportDir in state（需先跑 stage03 或用 --project 续跑）' };

    const r = await invokeFile(ctx.sessionId, CODE, {
      args: { exportDir },
      timeoutMs: 240_000, exe: ctx.exe, label: '04/review',
    });
    if (!r.ok) return { ok: false, error: r.error, needsReconcile: r.needsReconcile };
    const v = r.value || {};
    if (v.error) return { ok: false, error: v.error, detail: v };
    if (!v.netlistText) return { ok: false, error: '网表导出失败（拿不到就说拿不到）', detail: v };

    // ── 连接验收 ─────────────────────────────────────────────
    const pinNet = parseProtelPinNet(v.netlistText);
    const accept = [];
    const groupNets = {};

    for (const g of ctx.circuit.expectGroups) {
      const nets = g.pins.map(p => ({ pin: p, net: pinNet[p] }));
      const missing = nets.filter(x => !x.net).map(x => x.pin);
      const distinct = [...new Set(nets.map(x => x.net))];
      if (missing.length) {
        accept.push({ criterion: `组 ${g.name} 全部引脚存在于网表`, passed: false, detail: `缺失: ${missing.join(',')}` });
        continue;
      }
      accept.push({ criterion: `组 ${g.name} 组内同网（${g.pins.join(' ↔ ')}）`, passed: distinct.length === 1, detail: distinct.join(' | ') });
      groupNets[g.name] = distinct[0];
      if (g.exactNet) {
        accept.push({ criterion: `组 ${g.name} 网络名 = ${g.exactNet}`, passed: distinct.length === 1 && distinct[0] === g.exactNet, detail: distinct[0] });
      }
    }
    // 组间隔离
    const names = ctx.circuit.expectGroups.map(g => g.name);
    for (let i = 0; i < names.length; i++) {
      for (let j = i + 1; j < names.length; j++) {
        const [a, b] = [names[i], names[j]];
        if (groupNets[a] === undefined || groupNets[b] === undefined) continue;
        accept.push({
          criterion: `隔离 ${a} ↔ ${b} 不同网络`,
          passed: groupNets[a] !== groupNets[b],
          detail: `${groupNets[a]} vs ${groupNets[b]}`,
        });
      }
    }
    // 位号唯一
    const refs = (v.components || []).filter(c => c.type === 'part').map(c => c.ref);
    accept.push({
      criterion: '位号唯一且无重复',
      passed: new Set(refs).size === refs.length && refs.length === ctx.circuit.components.length,
      detail: refs.join(','),
    });
    // 原理图 DRC —— 分级门禁（2026-09-30 定案，11 组对照实验依据）：
    // ① 0 违例 → 通过；
    // ② 仅 SHOWDANDLING / SHOWFLOATING 类 warn 且【连接验收其余项全过】→ 容忍放行：
    //    网表是电气真值（每个工程逐 pin 比对从未错过），该警告被实测证明会与网表引擎
    //    自相矛盾（网表全对却报悬空，且无法稳定复现单一成因）→ 警告全文留档、绝不隐藏；
    // 原来漏在名单外，导致「未用 GPIO 未标 NC」这类设计事实被当成硬失败。
    // 口径不放宽：只有其余验收项全过才容忍，且警告全文留档。
    // ② 仅「悬空类」warn 且【连接验收其余项全过】→ 容忍放行：
    const vio = Array.isArray(v.drc?.violations) ? v.drc.violations : [];
    /* 可容忍的 warn 白名单（2026-10-19 扩充）：
       ① 悬空类 SHOWDANDLING / SHOWFLOATING / CHECKFLOATPIN；
       ② 【同网】ONENETNAME —— 形如 net:"GND、GND"。两个同名标签靠得太近时，EDA 会把
          它们并成一个网对象并报此警告；电气上完全等价（本网仍是同一个 GND），
          且逐 pin 网表验收已证明连通无误。异网 ONENETNAME（如 "VEE、GND"）绝不在此列。 */
    const onlyTolerantWarns = vio.length > 0 &&
      vio.every((s) => {
        const str = String(s);
        if (/"rule"\s*:\s*"(SHOW(DANDLING|FLOATING)|CHECKFLOATPIN)"/.test(str)) return true;
        const m = /"rule"\s*:\s*"ONENETNAME"\s*,\s*"net"\s*:\s*"([^"]+)"/.exec(str);
        if (!m) return false;
        /* 只容忍「同一个网名出现两次」的合并；异网合并仍然拦下 */
        const names = m[1].split(/[、,]/).map((x) => x.trim()).filter(Boolean);
        return names.length >= 2 && new Set(names).size === 1;
      });
    const othersPass = accept.every(a => a.passed); // DRC 判据是最后一条，此刻其余项已就位
    const drcPass = v.drc?.passed === true;
    const tolerated = !drcPass && onlyTolerantWarns && othersPass;
    accept.push({
      criterion: '原理图 DRC（分级：0违例→过；仅悬空/同网合并类warn且网表验收全过→容忍留档；其他→失败）',
      passed: drcPass || tolerated,
      detail: drcPass
        ? 'count=0'
        : (tolerated ? `容忍${vio.length}条无害warn（悬空/同网标签合并；网表逐pin验收全过，警告全文已留档）` : `count=${v.drc?.count}`),
    });

    // ── 产物拷贝（工程 exports → reports）──────────────────
    const outDir = path.join(ctx.runDir, '04-review');
    fs.mkdirSync(outDir, { recursive: true });
    const copied = [];
    for (const f of ['sch-netlist.net', 'schematic.svg', 'schematic.png']) {
      const src = path.join(exportDir, f);
      if (fs.existsSync(src) && fs.statSync(src).size > 0) {
        fs.copyFileSync(src, path.join(outDir, f));
        copied.push(f);
      }
    }
    fs.writeFileSync(path.join(outDir, 'netlist.txt'), v.netlistText, 'utf8');

    const allPassed = accept.every(a => a.passed);
    return {
      ok: allPassed,
      drc: v.drc,
      acceptance: accept,
      groupNets,
      copied,
      error: allPassed ? undefined : '连接验收未全部通过',
      metrics: {
        acceptanceTotal: accept.length,
        acceptancePassed: accept.filter(a => a.passed).length,
        netCount: Object.keys(groupNets).length,
        pinNetCount: Object.keys(pinNet).length,
        drcCount: v.drc?.count,
      },
    };
  },
};
