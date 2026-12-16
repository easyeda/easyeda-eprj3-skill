/* Declare project differential/length groups in EDA and read them back. No global rule overwrite. */
const A = __CLI__.args || {};
const out = { ok: false, differentialPairs: [], equalLengthGroups: [] };
try {
  const currentPairs = await eda.pcb_Drc.getAllDifferentialPairs();
  if (!Array.isArray(currentPairs)) throw new Error('差分规则读回缺失');
  for (const pair of A.differentialPairs || []) {
    const named = currentPairs.find(p => p.name === pair.name);
    if (named && (named.positiveNet !== pair.positive || named.negativeNet !== pair.negative)) throw new Error('差分名称与已有定义冲突: ' + pair.name);
    const same = currentPairs.find(p => p.positiveNet === pair.positive && p.negativeNet === pair.negative);
    if (!same && await eda.pcb_Drc.createDifferentialPair(pair.name, pair.positive, pair.negative) !== true) throw new Error('创建差分对失败: ' + pair.name);
    const readback = await eda.pcb_Drc.getAllDifferentialPairs();
    const actual = readback.find(p => p.positiveNet === pair.positive && p.negativeNet === pair.negative);
    if (!actual) throw new Error('差分对创建返回成功但读回未找到: ' + pair.name);
    out.differentialPairs.push(actual);
  }
  for (const group of A.equalLengthGroups || []) {
    if (!group.paths || group.paths.some(p => p.segments.length !== 1)) {
      out.equalLengthGroups.push({ name: group.name, status: 'PATH_CHECK_ONLY', reason: '跨多个网络的端到端路径不能伪装成原生单网络等长组' });
      continue;
    }
    const nets = [...new Set(group.paths.map(p => p.segments[0].net))].sort();
    const existing = (await eda.pcb_Drc.getAllEqualLengthNetGroups()).find(g => g.name === group.name);
    if (existing && JSON.stringify([...existing.nets].sort()) !== JSON.stringify(nets)) throw new Error('等长组与已有定义冲突: ' + group.name);
    if (!existing && await eda.pcb_Drc.createEqualLengthNetGroup(group.name, nets, null) !== true) throw new Error('创建等长组失败: ' + group.name);
    const actual = (await eda.pcb_Drc.getAllEqualLengthNetGroups()).find(g => g.name === group.name);
    if (!actual || JSON.stringify([...actual.nets].sort()) !== JSON.stringify(nets)) throw new Error('等长组读回不一致: ' + group.name);
    out.equalLengthGroups.push(actual);
  }
  out.ok = await eda.pcb_Document.save() === true;
  return out;
} catch (e) { out.error = String(e.message || e); return out; }
