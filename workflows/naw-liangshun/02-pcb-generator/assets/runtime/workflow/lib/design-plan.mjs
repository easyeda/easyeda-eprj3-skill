/** 将结构化器件、页面及布线设计数据编译成新的EPRJ3文档。 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { detId, rec } from '../../scripts/p2-lib.mjs';

export const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');

/** 开发阶段的数据转换使用严格解析；坏载荷和删除历史不会进入设计数据。 */
export function readNativeDocuments(text) {
  const documents = [];
  let current;
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    const split = line.indexOf('||');
    if (split < 0) throw new Error(`第${index + 1}行缺协议分隔符`);
    const head = JSON.parse(line.slice(0, split));
    const payload = line.slice(split + 2).replace(/\|$/, '');
    const body = payload ? JSON.parse(payload) : null;
    if (head.type === 'DOCHEAD') {
      if (!body?.docType) throw new Error('缺文档类型');
      current = { meta: body, active: new Map() };
      documents.push(current);
    } else {
      if (!current) throw new Error('记录未归属文档');
      current.active.set(JSON.stringify([head.type, head.id]), { type: head.type, key: head.id, properties: body });
    }
  }
  if (!documents.length) throw new Error('无文档');
  return documents.map(({ meta, active }) => ({ meta, records: [...active.values()].filter(r => r.properties !== null) }));
}

export function readDesign(directory) {
  const read = name => JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'));
  const design = read('design.json'), library = read('library.json');
  validateDesign(design, library);
  return { design, library, hashes: Object.fromEntries(['design.json', 'library.json', 'NOTICE.md']
    .map(name => [name, sha256(fs.readFileSync(path.join(directory, name)))])) };
}

export function validateDesign(design, library) {
  if (design.schema !== 'wei-pcb-design-v1' || !Array.isArray(design.pages) || !design.pages.length) throw new Error('无效设计格式');
  if (!Array.isArray(library.documents) || !library.documents.length) throw new Error('器件库缺失');
  const refs = design.pages.flatMap(p => p.components.map(c => c.ref).filter(Boolean));
  const pcbRefs = design.pcb.components.map(c => c.ref);
  if (new Set(refs).size !== refs.length || new Set(pcbRefs).size !== pcbRefs.length) throw new Error('重复位号');
  if (JSON.stringify([...refs].sort()) !== JSON.stringify([...pcbRefs].sort())) throw new Error('原理图与PCB器件集合不一致');
  if (refs.length !== design.expected.devices || design.pages.length !== design.expected.pages) throw new Error('设计规模不一致');
  const symbols = new Set(library.documents.filter(d => d.meta.docType === 'SYMBOL').map(d => d.meta.uuid));
  const footprints = new Map(library.documents.filter(d => d.meta.docType === 'FOOTPRINT')
    .map(d => [d.meta.uuid, new Map(d.records.filter(r => r.type === 'PAD').map(r => [r.key, r.properties.num]))]));
  const attributes = c => Object.fromEntries(c.attributes.map(a => [a.properties.key, a.properties.value]));
  for (const c of design.pages.flatMap(p => p.components)) if (!symbols.has(attributes(c).Symbol)) throw new Error(`符号缺失：${c.ref || c.key}`);
  const actualPins = new Map();
  for (const c of design.pcb.components) {
    const pads = footprints.get(attributes(c).Footprint);
    if (!pads) throw new Error(`封装缺失：${c.ref}`);
    for (const p of c.pads) {
      const id = JSON.parse(p.key), num = pads.get(id[3]), net = p.properties.padNet;
      if (num === undefined) throw new Error(`焊盘引用失效：${c.ref}:${id[3]}`);
      if (!net) continue;
      const pin = `${c.ref}.${num}`;
      if (actualPins.has(pin) && actualPins.get(pin) !== net) throw new Error(`重复引脚网络冲突：${pin}`);
      actualPins.set(pin, net);
    }
  }
  if (!design.netlist || !Object.keys(design.netlist).length) throw new Error('独立设计网表缺失');
  for (const [pin, net] of Object.entries(design.netlist)) if (actualPins.get(pin) !== net) throw new Error(`设计网表不一致：${pin}`);
  if ([...actualPins].some(([pin, net]) => design.netlist[pin] !== net)) throw new Error('PCB存在设计网表之外的连接');
  validateDesignCopperLayers(design.pcb);
  for (const t of design.pcb.tracks) if (![...t.start, ...t.end, t.width].every(Number.isFinite) || t.width <= 0) throw new Error('走线坐标或宽度无效');
  return { devices: refs.length, pages: design.pages.length, nets: new Set(Object.values(design.netlist)).size, connectedPins: actualPins.size };
}

/** This structured compiler is separate from the live from-project entry. */
export function validateDesignCopperLayers(pcb) {
  const definitions = (pcb.settings || []).filter(r => r.type === 'LAYER'
    && ['TOP', 'BOTTOM', 'SIGNAL'].includes(r.properties?.layerType));
  const enabled = [...new Set(definitions.filter(r => r.properties.use === true).map(r => r.properties.layerId))].sort((a, b) => a - b);
  if (![[1, 2], [1, 2, 15, 16]].some(ls => JSON.stringify(ls) === JSON.stringify(enabled))) throw new Error('设计需明确启用的双层/四层铜层定义');
  const pours = new Set((pcb.zones || []).map(r => r.properties?.layerId));
  if (enabled.some(layer => !pours.has(layer))) throw new Error('已启用铜层的铺铜定义缺失');
  for (const layer of pours) if (!enabled.includes(layer)) throw new Error('铺铜位于未启用铜层');
  for (const t of pcb.tracks || []) if (!enabled.includes(t.layer)) throw new Error('走线位于未启用铜层');
  return enabled;
}

const componentRecords = c => [
  { type: 'COMPONENT', key: c.key, properties: c.properties }, ...c.attributes, ...(c.pads || []),
];
const pageRecords = page => [
  ...page.settings, ...page.components.flatMap(componentRecords),
  ...page.wires.flatMap(w => [{ type: 'WIRE', key: w.key, properties: w.properties }, ...w.attributes, ...w.segments]), ...page.drawings,
];
const pcbRecords = pcb => [
  ...pcb.settings, ...pcb.networks, ...pcb.components.flatMap(componentRecords), ...pcb.drawings,
  ...pcb.tracks.map(t => ({ type: 'LINE', key: t.key, properties: { ...t.properties, netName: t.net, layerId: t.layer,
    startX: t.start[0], startY: t.start[1], endX: t.end[0], endY: t.end[1], width: t.width } })),
  ...pcb.vias, ...pcb.teardrops, ...pcb.zones,
];

/** 仅接收本次CLI新建的空骨架；不读取已有完整工程。 */
export function compileDesign(design, library, skeleton, name) {
  const metrics = validateDesign(design, library);
  const manifest = structuredClone(skeleton);
  const board = Object.keys(manifest.profile.boards)[0];
  const schematic = Object.keys(manifest.profile.schematics)[0];
  const pcb = Object.keys(manifest.profile.pcbs)[0];
  if (!board || !schematic || !pcb || manifest.name !== name) throw new Error('CLI骨架不匹配');
  const replacements = new Map([[design.bindings.board, board], [design.bindings.schematic, schematic], [design.bindings.pcb, pcb]]);
  for (const page of design.pages) replacements.set(page.uuid, detId(`${name}/page/${page.title}`));
  const allRecords = [...design.pages.flatMap(pageRecords), ...pcbRecords(design.pcb), ...design.schematicSettings];
  for (const r of allRecords) if (typeof r.key === 'string' && /^[0-9a-f]{16}$/.test(r.key)) replacements.set(r.key, detId(`${name}/primitive/${r.key}`));
  const remap = object => JSON.parse(JSON.stringify(object).replace(/[0-9a-f]{16}/g, id => replacements.get(id) || id));
  const time = Date.now();
  const user = { uuid: skeleton.owner_uuid };
  const header = (docType, uuid) => ({ docType, uuid, client: detId(`${name}/client`), updateTime: time, version: String(time), editVersion: '4.1.69', user });
  const document = (meta, records, transform = false) => [JSON.stringify({ type: 'DOCHEAD', ticket: 1 }) + '||' + JSON.stringify(meta) + '|',
    ...records.map((r, i) => {
      const value = transform ? remap(r) : r;
      return rec(value.type, i + 2, value.key, value.properties);
    })].join('\n') + '\n';
  const libraries = keys => keys.map(key => {
    const entry = library.documents.find(d => d.key === key);
    if (!entry) throw new Error('页面库引用缺失：' + key);
    return document(entry.meta, entry.records);
  }).join('');
  manifest.name = name;
  manifest.content = design.description;
  manifest.profile.boards[board].title = 'wei AI Debug';
  manifest.profile.schematics = { [schematic]: { uuid: schematic, name: 'Schematic', board, source: '', version: String(time), updateTime: time } };
  manifest.profile.sheets = Object.fromEntries(design.pages.map((page, i) => {
    const uuid = replacements.get(page.uuid);
    return [uuid, { uuid, title: page.title, schematic_uuid: schematic, zIndex: i + 1, source: '', version: String(time), updateTime: time }];
  }));
  manifest.profile.pcbs = { [pcb]: { uuid: pcb, title: 'PCB-V02', board, parent_uuid: '', source: '', version: String(time), updateTime: time } };
  manifest.profile.panels = {};
  manifest.default_sheet = Object.keys(manifest.profile.sheets)[0];
  manifest.config = { defaultSheet: manifest.default_sheet, settings: design.projectSettings };
  const output = { [`${name}.eprj3`]: JSON.stringify(manifest, null, 2),
    'sch/Schematic/Schematic.ecfg': document(header('SCH', schematic), design.schematicSettings, true),
    'pcb/PCB-V02.epcb2': libraries(design.pcb.libraries) + document(header('PCB', pcb), pcbRecords(design.pcb), true) };
  for (const page of design.pages) {
    output[`sch/Schematic/${page.title}.esch2`] = libraries(page.libraries) + document(header('SCH_PAGE', replacements.get(page.uuid)), pageRecords(page), true);
  }
  return { files: output, metrics, ids: Object.fromEntries(replacements) };
}
