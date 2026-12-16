/** 原生append-log活跃态与实际盘/线/孔ID。禁止跳过坏载荷或复活删除历史。 */
import fs from 'node:fs';
import {validateSimplePolygon,polygonSignedDistance} from './pcb-polygon.mjs';
import {nativeFootprintOrigin,footprintLocalPoint} from './pcb-footprint-origin.mjs';
import {nativeFootprintVias} from './pcb-footprint-vias.mjs';
const parseId = id => typeof id === 'string' && id.startsWith('[') ? JSON.parse(id) : id;

export function nativeRecords(text) {
  const docs = [], deletions = [], invalid = [];
  let doc;
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    if (!raw.trim()) continue;
    try {
      const split = raw.indexOf('||');
      if (split < 0) throw new Error('缺行协议分隔符');
      const head = JSON.parse(raw.slice(0, split));
      const payload = raw.slice(split + 2).replace(/\|$/, '');
      const body = payload ? JSON.parse(payload) : null;
      if (head.type === 'DOCHEAD') {
        if (!body?.docType) throw new Error('无文档类型');
        doc = { meta: body, docType: body.docType, records: new Map() };
        docs.push(doc);
      } else {
        if (!doc) throw new Error('记录不属于任何文档');
        const r = { ...head, body, line: i + 1, idParsed: parseId(head.id) };
        doc.records.set(`${head.type}:${JSON.stringify(head.id)}`, r);
        if (body === null) deletions.push({ docUuid: doc.meta.uuid, type: head.type, id: head.id, ticket: head.ticket, line: i + 1 });
      }
    } catch (e) { invalid.push({ line: i + 1, error: e.message }); }
  }
  for (const d of docs) {
    d.recs = [...d.records.values()].filter(r => r.body !== null);
    delete d.records;
    const comps = new Map(d.recs.filter(r => r.type === 'COMPONENT').map(r => [r.id, r]));
    for (const r of d.recs.filter(r => r.type === 'ATTR')) {
      const c = comps.get(r.body.parentId);
      if (c) c.body.attrs = { ...c.body.attrs, [r.body.key]: r.body.value };
    }
  }
  return { docs, deletions, invalid, ok: docs.length > 0 && !invalid.length };
}

export function nativePcbGeometry(file, { layoutOnly = false } = {}) {
  const parsed = nativeRecords(fs.readFileSync(file, 'utf8'));
  if (!parsed.ok) throw new Error(`原生记录未完整解析：${JSON.stringify(parsed.invalid.slice(0, 5))}`);
  const pcbDocs=parsed.docs.filter(d=>d.docType==='PCB');
  if(pcbDocs.length>1)throw new Error('原生文件含多个PCB主文档，不能静默只验第一份');
  const main = pcbDocs[0];
  if (!main) throw new Error('缺PCB主文档');
  if (main.recs.some(r => r.type === 'DELETE_DOC' && r.body?.isDelete)) throw new Error('PCB文档已删除；历史图元不能作为活跃布局/铜箔');
  const recs = type => main.recs.filter(r => r.type === type);
  const footprintDocs = parsed.docs.filter(d => d.docType === 'FOOTPRINT');
  const footprints = new Map(footprintDocs.map(d => [d.meta.uuid, d]));
  if (footprints.size !== footprintDocs.length) throw new Error('原生封装文档身份不唯一');
  // 部分客户端的 footprint 是“device 内嵌 primitive”形式：COMPONENT 上只有
  // Device，没有 Footprint attr，实际封装 UUID 在 DEVICE/META.attributes 中。
  const devices = new Map(parsed.docs.filter(d => d.docType === 'DEVICE').map(d => [d.meta.uuid,
    d.recs.find(r => r.type === 'META')?.body?.attributes ?? {}]));
  const padNets = new Map(recs('PAD_NET').map(r => {
    if (!Array.isArray(r.idParsed) || r.idParsed.length < 4) throw new Error(`未识别PAD_NET引用：${r.id}`);
    return [`${r.idParsed[1]}|${r.idParsed[3]}`, r.body.padNet];
  }));
  const pads = [];
  for (const c of recs('COMPONENT')) {
    const b = c.body, ref = b.attrs?.Designator;
    const footprintUuid = b.attrs?.Footprint ?? devices.get(b.attrs?.Device)?.Footprint;
    const fp = footprints.get(footprintUuid);
    const padRecords = fp?.recs.filter(r => r.type === 'PAD');
    if (!ref || !padRecords?.length) throw new Error(`无法映射组件/封装：${c.id}`);
    const origin = nativeFootprintOrigin(fp);
    // EasyEDA 的 COMPONENT 没有独立 mirror 字段；layerId=2 表示底层。
    // 底层镜像语义 = 封装局部坐标沿【局部 X 轴翻转】，即 y -> -y（x 不变），
    // 翻转后再按 angle 旋转、平移到组件位置；焊盘自身角度同步取反。
    // 该语义由参考工程底层 LDO1 的焊盘与同网铜箔端点逐点对齐实证：
    // 局部 Y 取反命中 48 处精确端点，不镜像 45，局部 X 取反 0。
    const bottom = b.layerId === 2;
    const angle = b.angle ?? 0, th = angle * Math.PI / 180;
    for (const r of padRecords) {
      const p = r.body, s = p.defaultPad;
      if (!s || p.specialPad?.length) throw new Error(`自定义盘形尚未验证：${ref}:${p.num}`);
      let rect = null, polygon = null;
      if (s.padType === 'POLYGON') {
        try { rect = rectangularPad(s.path); }
        catch (e) { polygon = linearPadPolygon(s.path);if(!layoutOnly)validateSimplePolygon(polygon); }
      }
      const [centerX, centerY] = footprintLocalPoint([rect ? rect.x : p.centerX, rect ? rect.y : p.centerY], origin);
      const localY = bottom ? -centerY : centerY;
      const padLayer = bottom && p.layerId === 1 ? 2
        : bottom && p.layerId === 2 ? 1 : p.layerId;
      const rx = b.x + centerX * Math.cos(th) - localY * Math.sin(th);
      const ry = b.y + centerX * Math.sin(th) + localY * Math.cos(th);
      const polygonPoints = polygon?.map(point => {
        let [x,y] = footprintLocalPoint(point, origin);
        if (bottom) y = -y;
        return [b.x+x*Math.cos(th)-y*Math.sin(th), b.y+x*Math.sin(th)+y*Math.cos(th)];
      });
      if(polygonPoints&&!layoutOnly&&polygonSignedDistance(rx,ry,polygonPoints)>1e-6)throw new Error(`焊盘中心不在实际多边形铜内：${ref}:${p.num}`);
      const ext = polygonPoints && { x0: Math.min(...polygonPoints.map(p=>p[0])), x1: Math.max(...polygonPoints.map(p=>p[0])), y0: Math.min(...polygonPoints.map(p=>p[1])), y1: Math.max(...polygonPoints.map(p=>p[1])) };
      pads.push({ id: `${b.id || c.id}${r.id}`, k: `${ref}:${p.num}`, ref, num: p.num,
        net: padNets.get(`${b.id || c.id}|${r.id}`) ?? padNets.get(`${c.id}|${r.id}`) ?? p.netName ?? '',
        x: Math.round(rx * 10) / 10, y: Math.round(ry * 10) / 10, rx, ry,
        hw: ext ? Math.max(rx-ext.x0,ext.x1-rx) : (rect?.width ?? s.width) / 2,
        hh: ext ? Math.max(ry-ext.y0,ext.y1-ry) : (rect?.height ?? s.height) / 2, shape: rect ? 'RECT' : s.padType,
        ...(polygonPoints ? {polygonPoints,layoutEnvelopeOnly:layoutOnly} : {}),
        ang: angle + (rect ? 0 : bottom ? -(p.padAngle ?? 0) : (p.padAngle ?? 0)),
        through: p.layerId === 12, layer: p.layerId === 12 ? 12 : padLayer, hole: p.hole });
    }
  }
  const count = new Map();
  for (const p of pads) if (p.net) count.set(p.net, (count.get(p.net) || 0) + 1);
  for (const p of pads) p.multi = (count.get(p.net) || 0) > 1;
  const layers = [1, 2, 15, 16];
  const copperDefinitions=recs('LAYER').filter(r=>['TOP','BOTTOM','SIGNAL'].includes(r.body.layerType));
  const knownCopperLayers=new Set([...layers,...copperDefinitions.map(r=>r.body.layerId)]);
  const lines = recs('LINE').filter(r => knownCopperLayers.has(r.body.layerId)).map(r => ({ id: r.id,
    net: r.body.netName, layer: r.body.layerId, x1: r.body.startX, y1: r.body.startY,
    x2: r.body.endX, y2: r.body.endY, w: r.body.width }));
  const footprintVias=nativeFootprintVias(parsed);
  const vias = [...recs('VIA').map(r => ({ id: r.id, net: r.body.netName, x: r.body.centerX, y: r.body.centerY,
    diameter: r.body.viaDiameter, holeDiameter: r.body.holeDiameter })),...footprintVias];
  for (const p of pads) if (![p.x, p.y, p.hw, p.hh, p.ang].every(Number.isFinite)) throw new Error(`焊盘尺寸/坐标不可测：${p.k}`);
  for (const l of lines) if (![l.x1, l.y1, l.x2, l.y2, l.w].every(Number.isFinite)) throw new Error(`LINE尺寸不可测：${l.id}`);
  for (const v of vias) if (![v.x, v.y, v.diameter, v.holeDiameter].every(Number.isFinite)) throw new Error(`VIA尺寸不可测：${v.id}`);
  return { ...parsed, pads, lines, vias, footprintVias,
    unsupportedCopper: main.recs.filter(r => ['ARC','POLY','REGION','PAD'].includes(r.type)
      && knownCopperLayers.has(r.body?.layerId)).map(r=>({id:r.id,type:r.type,net:r.body.netName,layer:r.body.layerId})),
    copperLayers: copperDefinitions.filter(r=>r.body.use===true).map(r=>r.body.layerId).sort((a,b)=>a-b),
    tears: recs('TEARDROP').map(r => ({ id: r.id, net: r.body.netName, layer: r.body.layerId, refs: r.body.refs ?? [], path: r.body.path })),
    solidFills: recs('FILL').filter(r=>knownCopperLayers.has(r.body.layerId)).map(r => ({ id: r.id, net: r.body.netName, layer: r.body.layerId,
      source: 'FILL', fillStyle: r.body.fillStyle, path: r.body.path })),
    pours: recs('POUR').map(r => ({ id: r.id, ...r.body })),
    fills: recs('POURED').map(r => ({ id: r.id, ...r.body,
      pourId: Array.isArray(r.idParsed) && r.idParsed[0] === 'POURED' ? r.idParsed[1] : null })) };
}

/** Preserve exact straight edges; strict copper parsing also checks simplicity and the pad anchor. */
export function linearPadPolygon(path) {
  if (!Array.isArray(path) || path.some(v=>typeof v!=='number'&&v!=='L')) throw new Error('布局尚不支持带曲线的自定义焊盘');
  const ns=path.filter(v=>typeof v==='number');
  if(ns.length%2||ns.length<6||!ns.every(Number.isFinite))throw new Error('多边形焊盘坐标无效');
  const ps=[];for(let i=0;i<ns.length;i+=2)ps.push([ns[i],ns[i+1]]);
  if(ps.length>3&&ps[0][0]===ps.at(-1)[0]&&ps[0][1]===ps.at(-1)[1])ps.pop();
  const area=ps.reduce((s,p,i)=>s+p[0]*ps[(i+1)%ps.length][1]-p[1]*ps[(i+1)%ps.length][0],0);
  if(Math.abs(area)<1e-8)throw new Error('多边形焊盘面积无效');
  return ps;
}

/** Only exact axis-aligned rectangles are accepted; arbitrary polygons are never replaced by a box. */
export function rectangularPad(path) {
  if (!Array.isArray(path) || path.some(v => typeof v !== 'number' && v !== 'L')) throw new Error('非直线矩形自定义焊盘尚未验证');
  const ns = path.filter(v=>typeof v==='number'), ps=[];
  if (ns.length % 2 || !ns.every(Number.isFinite)) throw new Error('自定义焊盘坐标无效');
  for(let i=0;i<ns.length;i+=2)ps.push([ns[i],ns[i+1]]);
  if(ps.length===5 && ps[0][0]===ps[4][0] && ps[0][1]===ps[4][1])ps.pop();
  const xs=[...new Set(ps.map(p=>p[0]))],ys=[...new Set(ps.map(p=>p[1]))];
  if(ps.length!==4||xs.length!==2||ys.length!==2||new Set(ps.map(p=>p.join(','))).size!==4||ps.some((p,i)=>p[0]!==ps[(i+1)%4][0]&&p[1]!==ps[(i+1)%4][1]))throw new Error('自定义焊盘不是精确矩形，禁止以包围盒代替');
  return {x:(xs[0]+xs[1])/2,y:(ys[0]+ys[1])/2,width:Math.abs(xs[0]-xs[1]),height:Math.abs(ys[0]-ys[1])};
}
