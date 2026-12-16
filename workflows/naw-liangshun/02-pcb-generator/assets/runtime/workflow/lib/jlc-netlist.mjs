/** Official JLCEDA v2/enet connectivity, preserving custom designators and empty/NC pins. */
export function parseJlcNetlist(input) {
  const data = typeof input === 'string' ? JSON.parse(input.replace(/^\uFEFF/, '')) : input;
  if (data?.version !== '2.0.0' || !data.components || Array.isArray(data.components)) throw new Error('需要明确的 JLCEDA/enet 2.0.0 网表');
  const components = [], groups = new Map(), refs = new Set(), pins = new Set();
  for (const [id, record] of Object.entries(data.components)) {
    const p = record.props || {}, ref = p.Designator;
    if (p['Convert to PCB'] === 'no') continue;
    if (typeof ref !== 'string' || !ref || /[\s.:]/.test(ref) || refs.has(ref)) throw new Error('无效/重复的源位号: ' + ref);
    refs.add(ref);
    if (!record.pinInfoMap || typeof record.pinInfoMap !== 'object') throw new Error('缺 pinInfoMap: ' + ref);
    const useful = v => typeof v === 'string' && v.trim() && v.trim() !== '?' && !v.trim().startsWith('={');
    // Library template names can differ from the fitted manufacturer's part.
    const part = [p['Manufacturer Part'], p.DeviceName, p.Name, p.FootprintName].find(useful);
    if (!part || !p.Footprint) throw new Error('源器件缺少型号/封装身份: ' + ref);
    components.push({ ref, part, value: [p.Value, p.Name, part].find(useful), lcsc: p['Supplier Part'] || '',
      footprint: p.FootprintName || p['Origin Footprint'] || '', footprintUuid: p.Footprint,
      deviceUuid: p.Device, uniqueId: p['Unique ID'] || id, sourceName: p.Name || '' });
    for (const pin of Object.values(record.pinInfoMap)) {
      const number = String(pin.number ?? pin.props?.['Pin Number'] ?? '');
      if (!number) throw new Error('缺源引脚编号: ' + ref);
      const key = ref + '.' + number;
      if (pins.has(key)) throw new Error('源引脚重复: ' + key);
      pins.add(key);
      if (pin.net == null || pin.net === '') continue;
      if (typeof pin.net !== 'string') throw new Error('源网络名称无效: ' + key);
      if (!groups.has(pin.net)) groups.set(pin.net, []);
      groups.get(pin.net).push(key);
    }
  }
  if (!components.length || !groups.size) throw new Error('源网表器件/网络为空');
  return { components, nets: [...groups].map(([name, ps]) => ({ name, pins: ps.sort() })),
    sourceRules: { differentialPair: data.differentialPair || {}, equalLengthNetGroup: data.equalLengthNetGroup || {}, netClass: data.netClass || {} } };
}
