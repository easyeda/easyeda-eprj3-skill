/** Normalize native DRC for live checks and independently frozen completion evidence. */
export function normalizeDrcReport(drc, drcError, drcUnavailable) {
  if (drcError) return { checked: false, status: 'NOT_RUN', error: drcError, note: 'DRC 调用抛错，未取得明细' };
  if (drcUnavailable) return { checked: false, status: 'NOT_RUN', error: drcUnavailable, note: 'DRC 未返回明细数组；不能当作零错误' };
  if (drc === null || drc === undefined) return { checked: false, status: 'NOT_RUN', note: '未执行 DRC（includeDrc=false）' };
  const list = Array.isArray(drc) ? drc : (Array.isArray(drc?.items) ? drc.items : (Array.isArray(drc?.errors) ? drc.errors : null));
  if (!list) return { checked: false, status: 'NOT_RUN', raw: drc, note: '原生 DRC 返回非列表结构，未做分类统计；不得当作零错误' };
  const byType = {}, unconnectedObjectsByNet = {};
  const countConnectionObjects = (node, parentType = '') => {
    const type = String(node?.errorType ?? node?.name ?? parentType);
    if (Array.isArray(node?.list)) {
      for (const child of node.list) countConnectionObjects(child, type === 'Connection Error' ? type : parentType || type);
      return;
    }
    if ((/Connection Error|No Connection/i.test(type) || /Connection Error/i.test(parentType)) && typeof node?.net === 'string')
      unconnectedObjectsByNet[node.net] = (unconnectedObjectsByNet[node.net] || 0) + 1;
  };
  for (const item of list) {
    countConnectionObjects(item);
    const type = String(item?.name ?? item?.type ?? item?.rule ?? item?.kind ?? 'UNKNOWN'), count = Number(item?.count);
    byType[type] = (byType[type] || 0) + (Number.isFinite(count) && count > 0 ? count : 1);
  }
  const total = Object.values(byType).reduce((sum, count) => sum + count, 0);
  return { checked: true, status: total === 0 ? 'CLEAN' : 'HAS_ISSUES', entryCount: list.length, total, byType,
    unconnectedObjectsByNet, sample: list.slice(0, 20),
    note: total === 0 ? '原生 DRC 未报告任何问题' : '原生 DRC 报告了 ' + total + ' 项问题，逐类见 byType' };
}
