/**
 * netlabels.mjs —— 从网表自动生成原理图网络标签。
 *
 * 为什么不用画线：
 *   规则 M0.5/M0.6 明确「跨模块连接优先用网络标签，禁长线横穿整页」，
 *   且总线/多负载信号一律标签化。嘉立创的原理图里同名 net label 即连通，
 *   所以「每个引脚旁放一个同名标签」是最稳的连接方式：
 *   不依赖布局坐标精确、不会画线穿器件、不受压缩影响（规则进代码）。
 *
 * 电源/地仍走 createNetFlag（有专用符号），信号走 createNetLabel。
 */
import { schematic as SCH_RULES } from '../../scripts/rules.generated.mjs';

/* 电源/地网络判定：走 flag 符号，不走普通标签 */
const GROUND_RE = /^(GND|AGND|DGND|PGND|VSS|GROUND|AGND\d*|DGND\d*)$/i;
/* 电源网：VCC/VDD 类、纯电压（5V/3V3/1V8）、P<电压>（P5V/P3V3，嘉立创常用写法） */
const POWER_RE = /^(VCC|VDD|VBUS|VIN|VOUT|AVCC|VRA|HPVCC|[+]?\d+V\d*|V\d+V\d*|\d+V\d*|P\d+V\d*)$/i;

/* 页面边界（2026-10-15 真跑修复）：标签按引脚 +40/-40 偏移，靠近页边的会落到页外，
   DRC 报 OBJECTOUTSIDESHEET。这里把标签坐标夹进 A3 页内（留 60u 余量）。 */
export const PAGE_W = SCH_RULES.pageWidthU;
export const PAGE_H = SCH_RULES.pageHeightU;
const LABEL_MARGIN = 40;
const clampX = (x) => Math.max(LABEL_MARGIN, Math.min(PAGE_W - LABEL_MARGIN, Math.round(x)));
const clampY = (y) => Math.max(LABEL_MARGIN, Math.min(PAGE_H - LABEL_MARGIN, Math.round(y)));

/** 网络分类：ground / power / signal */
export function classifyNet(name) {
  const n = String(name || '');
  if (GROUND_RE.test(n)) return 'ground';
  if (POWER_RE.test(n)) return 'power';
  return 'signal';
}

/** flag 的 identification 取值（createNetFlag 只认这四个） */
export function flagIdentification(name) {
  const cls = classifyNet(name);
  if (cls === 'ground') return /^AGND/i.test(name) ? 'AnalogGround' : /^PGND/i.test(name) ? 'ProtectGround' : 'Ground';
  return 'Power';
}

/**
 * 按规则校验网络名。返回问题列表（空数组 = 合规）。
 * 依据 06-machine-readable-rules.json 的 schematic.netlabel。
 */
export function validateNetNames(nets) {
  const findings = [];
  const charset = new RegExp(SCH_RULES.netlabel.charset);
  const seen = new Map();
  for (const n of nets || []) {
    const name = String(n.name || '');
    if (!name) { findings.push({ rule: 'NL-01', severity: 'error', message: '网络缺名字' }); continue; }
    /* EDA 自动网名（形如 $1N3 / $1N4）：由编辑器在放件/连线时生成，不是人手写的名字。
       字符集规则管的是【我们自己起的名字】是否可读，拿它去拦引擎生成的自动网名，
       会让任何「从已有原理图反推」的真实网表全部判为非法。自动网名单独归类并计数，
       占比由 topology.autoNetRatioMax 约束（见 rules.generated.mjs 的 gate）。 */
    if (/^\$/.test(name)) {
      findings.push({ rule: 'NL-05', severity: 'warn', message: 'EDA 自动网名（未显式命名）: ' + name });
      seen.set(name, true);
      continue;
    }
    /* 字符集规则的定位：约束【我们自己给新电路起的名字】可读、可跨页一致。
       但真实工程里人早就起了一批带 + - / 的名字（+5V、USB_D+_PA12、PA10/USART1_RX），
       嘉立创 EDA 本身完全接受它们。把既有工程的事实判成 error 会让「从已有原理图
       反推」这条路整体走不通 —— 而改名会动到用户的电气命名。
       故降级为 warn 并如实记录；新建电路的命名规范由输入侧校验与文档保证。 */
    if (!charset.test(name)) {
      findings.push({ rule: 'NL-02', severity: 'warn', message: '网络名含约定外字符（EDA 允许，建议新电路用大写字母/数字/下划线）: ' + name });
    }
    if (/^\d+\.\d+V$/i.test(name)) {
      findings.push({ rule: 'NL-03', severity: 'error', message: '电压写法用了小数点，应写 ' + name.replace('.', '') + '（如 3V3）' });
    }
    if (seen.has(name)) {
      findings.push({ rule: 'NL-04', severity: 'warn', message: '网络名重复定义: ' + name });
    }
    seen.set(name, true);
  }
  return findings;
}

/**
 * 生成网络标签摆放计划（纯数据，不碰 EDA）。
 *
 * 每个「引脚」放一个同名标签：电源/地走 flag，信号走 netlabel。
 * 标签位置取引脚坐标向外偏移一点，避免压住器件本体。
 *
 * @param {{components:Array, nets:Array, pos:Map|Object}} input
 * @returns {{flags:Array, labels:Array, stats:object}}
 */
export function planNetLabels({ components, nets, pos }) {
  const at = (ref) => {
    if (pos instanceof Map) return pos.get(ref);
    if (pos && typeof pos === 'object') return pos[ref];
    return null;
  };
  const flags = [];
  const labels = [];
  const stats = { ground: 0, power: 0, signal: 0, skipped: 0 };

  for (const n of nets || []) {
    const name = String(n.name || '');
    if (!name) continue;
    const cls = classifyNet(name);
    const pins = n.pins || [];
    if (!pins.length) { stats.skipped++; continue; }

    if (cls === 'ground' || cls === 'power') {
      /* 电源/地（2026-10-15 真跑两次修复的最终结论）：
         —— 第一次真跑：每个电源网只放 1 个 flag → 其余引脚悬空，DRC 27 条 CHECKFLOATPIN。
         —— 第二次真跑：每个引脚放 1 个 flag → CHECKFLOATPIN 归零，但**电源网仍不进网表**
            （P5V/GND/3V3 三组引脚全部「缺失」）。
         根因：`createNetFlag` 只创建一个**电源符号**，符号不连导线就不参与网络拓扑；
         而 `createNetLabel` 是贴在引脚上的标签，同名即连通（21 个信号标签两次真跑全通过，就是证据）。
         对照工程师板（地阔星 core.esch2）：133 个 NET 标注**全部挂在 WIRE 上**，
         GND 26 个 / 3V3 15 个 —— 每个引脚都有标注。
         结论：**连通一律用 netLabel；flag 只作视觉标识**（每网一个，放在第一个引脚旁）。 */
      for (const pin of pins) {
        const ref = String(pin).split('.')[0];
        const p = at(ref);
        if (!p) { stats.skipped++; continue; }
        labels.push({ net: name, pin, ref, x: clampX(p[0] + 40), y: clampY(p[1] - 40) });
        stats[cls]++;
      }
      /* 不再放 flag（2026-10-15 第三次真跑定论）：
         加 flag 后 DRC 报 FLAGTONET ×2 —— flag 与同名 netLabel 冲突。
         决定性证据：工程师板（地阔星 core.esch2）68 个 COMPONENT 里 **0 个 netflag**，
         133 个 NET 标注全部挂在 WIRE 上 —— 电源/地纯靠 netLabel 连通，不用 flag。
         结论：flag 这条路彻底不走。 */
    } else {
      /* 信号：每个引脚放一个同名标签，靠同名连通，不画线 */
      for (const pin of pins) {
        const ref = String(pin).split('.')[0];
        const p = at(ref);
        if (!p) { stats.skipped++; continue; }
        labels.push({ net: name, pin, ref, x: clampX(p[0] + 40), y: clampY(p[1] - 40) });
        stats.signal++;
      }
    }
  }
  return { flags, labels, stats };
}