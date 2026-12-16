/**
 * corridor-capacity.mjs —— 走线通道容量与拥塞判断（纯计算，不产生铜箔）。
 *
 * 取向来自 LiangShun pcb-fable 的「布局是布线的输入：通道拥塞先回退布局，不硬绕」，
 * 但这里只做**可解释的容量核算**：给定通道可用宽度与每条要穿过的网络的线宽/间距，
 * 算出所需宽度、缺口，以及按声明优先级哪些网络必须让位。
 *
 * 明确不做的事：不生成走线、不换层、不放宽间距、不替 AI 决定移动哪个器件。
 * 通道宽度、线宽、间距、优先级都必须由调用方显式给出，本模块不提供默认值。
 */

export const CORRIDOR_CAPACITY_SCHEMA = 'pcb-corridor-capacity/v1';

const need = (ok, message) => { if (!ok) throw Error(message); };
const finite = (v) => Number.isFinite(v);

/**
 * request:
 *   { schema, availableMil, wallClearanceMil, betweenClearanceMil,
 *     demand: [{ net, widthMil, clearanceMil?, priority? }] }
 * 每条网络占用 = widthMil；相邻网络之间用 betweenClearanceMil，两侧通道壁各用 wallClearanceMil。
 * clearanceMil 给出时，两侧墙距和相邻线距取所有适用下限的最大值。
 */
export function corridorCapacity(request) {
  need(request && request.schema === CORRIDOR_CAPACITY_SCHEMA, `request.schema must be ${CORRIDOR_CAPACITY_SCHEMA}`);
  need(finite(request.availableMil) && request.availableMil > 0, 'Explicit positive availableMil required');
  need(finite(request.wallClearanceMil) && request.wallClearanceMil >= 0, 'Explicit wallClearanceMil required');
  need(finite(request.betweenClearanceMil) && request.betweenClearanceMil >= 0, 'Explicit betweenClearanceMil required');
  need(Array.isArray(request.demand) && request.demand.length, 'demand must list at least one net');
  const seen = new Set();
  for (const item of request.demand) {
    need(item && typeof item.net === 'string' && item.net, 'demand[].net required');
    need(!seen.has(item.net), `duplicate demand net: ${item.net}`);
    seen.add(item.net);
    need(finite(item.widthMil) && item.widthMil > 0, `demand ${item.net}: explicit positive widthMil required`);
    if (item.clearanceMil !== undefined) need(finite(item.clearanceMil) && item.clearanceMil >= 0, `demand ${item.net}: clearanceMil must be a non-negative number`);
    if (item.priority !== undefined) need(Number.isInteger(item.priority), `demand ${item.net}: priority must be an integer`);
  }

  const ordered = request.demand.slice().sort((a, b) => (a.priority ?? Number.MAX_SAFE_INTEGER) - (b.priority ?? Number.MAX_SAFE_INTEGER)
    || a.net.localeCompare(b.net));
  const wall = item => Math.max(request.wallClearanceMil, item.clearanceMil ?? 0);
  const gap = (a, b) => Math.max(request.betweenClearanceMil, a.clearanceMil ?? 0, b.clearanceMil ?? 0);
  const requiredMil = ordered.reduce((sum, item, index) => sum + item.widthMil
    + (index ? gap(ordered[index - 1], item) : wall(item)), 0) + wall(ordered.at(-1));

  // 按声明优先级累计，判断前几条能放进通道；其余即"必须让位"的网络。
  let used = 0, last = null;
  const fits = [];
  const overflow = [];
  ordered.forEach((item) => {
    const next = used + (last ? gap(last, item) : wall(item)) + item.widthMil;
    if (next + wall(item) <= request.availableMil + 1e-9) { fits.push(item.net); used = next; last = item; } else { overflow.push(item.net); }
  });

  return {
    ok: overflow.length === 0,
    availableMil: request.availableMil,
    requiredMil,
    shortfallMil: Math.max(0, requiredMil - request.availableMil),
    fits,
    overflow,
    perNet: ordered.map((item) => ({ net: item.net, widthMil: item.widthMil, clearanceMil: item.clearanceMil ?? null, priority: item.priority ?? null })),
    scope: '只核算声明宽度下的通道容量；不证明实际可布通，不考虑层切换、过孔、差分耦合或回流路径。',
  };
}
