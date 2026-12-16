import test from 'node:test';
import assert from 'node:assert/strict';
import { summarize, componentView, componentsView, netView, regionView, withoutBoard } from '../../02-pcb-generator/assets/runtime/interactive/observe.mjs';

const pad = (num, net, x, y, extra = {}) => ({ padNumber: num, net, x, y, hw: 5, hh: 5, layerId: 1, through: false, ...extra });

function board(over = {}) {
  return {
    outline: { bbox: { x0: 0, y0: 0, x1: 1000, y1: 800 }, reader: 'getState_Polygon' },
    copperLayers: 2,
    components: [
      { componentId: 'c1', ref: 'R1', x: 100, y: 100, rotationDeg: 0, layerId: 1, locked: false,
        pads: [pad('1', 'N1', 95, 100), pad('2', 'GND', 105, 100)] },
      { componentId: 'c2', ref: 'R2', x: 500, y: 300, rotationDeg: 0, layerId: 1, locked: true,
        pads: [pad('1', 'N1', 495, 300), pad('2', 'GND', 505, 300)] },
    ],
    lines: [], vias: [], pours: [],
    readIntegrity: { lines: { total: 0, read: 0, failed: 0 }, vias: { total: 0, read: 0, failed: 0 }, complete: true },
    ...over,
  };
}

test('摘要：计数、坐标来源、连通性与锁定件', () => {
  const s = summarize(board(), { coordSource: (ref) => (ref === 'R2' ? 'mechanical_fixed' : 'generated_seed') });
  assert.equal(s.counts.components, 2);
  assert.equal(s.counts.locked, 1);
  assert.equal(s.copperLayers, 2);
  assert.deepEqual(s.outline.bbox, { x0: 0, y0: 0, x1: 1000, y1: 800 });
  assert.equal(s.coordSources.mechanical_fixed, 1);
  assert.equal(s.coordSources.generated_seed, 1);
  assert.equal(s.connectivity.unconnected, 2); /* N1 与 GND 都未连 */
  assert.equal(s.readIntegrity.complete, true);
});

test('摘要：观察不完整时给出 READ_INCOMPLETE finding（未连数字不可信）', () => {
  const b = board({
    readIntegrity: { lines: { total: 5, read: 4, failed: 1 }, vias: { total: 0, read: 0, failed: 0 }, complete: false },
  });
  const s = summarize(b);
  const kinds = s.findings.map((f) => f.kind);
  assert.ok(kinds.includes('READ_INCOMPLETE'), JSON.stringify(kinds));
  const f = s.findings.find((x) => x.kind === 'READ_INCOMPLETE');
  assert.equal(f.detail.lines.failed, 1);
  assert.match(f.message, /不可靠/);
});

test('摘要：缺板框与缺焊盘几何都各自进 findings', () => {
  const b = board({ outline: null });
  b.components.push({ componentId: 'c3', ref: 'X1', x: 700, y: 700, pads: [], layerId: 1 });
  const s = summarize(b);
  const kinds = s.findings.map((f) => f.kind);
  assert.ok(kinds.includes('OUTLINE_MISSING'));
  assert.ok(kinds.includes('PAD_GEOMETRY_MISSING'));
  const m = s.findings.find((x) => x.kind === 'PAD_GEOMETRY_MISSING');
  assert.deepEqual(m.refs, ['X1']);
});

test('摘要：器件超过上限时分页并标注总量', () => {
  const b = board();
  for (let i = 0; i < 200; i++) {
    b.components.push({ componentId: 'x' + i, ref: 'P' + i, x: 10 + i, y: 700, layerId: 1, pads: [pad('1', 'N9', 10 + i, 700)] });
  }
  const s = summarize(b, { componentLimit: 10 });
  assert.equal(s.components.length, 10);
  assert.equal(s.componentsTruncated, true);
  assert.equal(s.componentsTotal, 202);
  /* counts 仍然反映真实总数，不受分页影响 */
  assert.equal(s.counts.components, 202);
});

test('器件视图：焊盘、同网铜箔、障碍与可移动性', () => {
  const b = board();
  b.lines.push({ id: 'l1', net: 'N1', layerId: 1, x1: 95, y1: 100, x2: 495, y2: 300, widthMil: 8 });
  const v = componentView(b, { ref: 'R1' });
  assert.equal(v.ref, 'R1');
  assert.equal(v.pads.length, 2);
  assert.deepEqual(v.netMembership.sort(), ['GND', 'N1']);
  assert.equal(v.existingCopper.segmentCount, 1);
  assert.equal(v.locked, false);
  assert.ok(v.nearbyObstacles.some((o) => o.ref === 'R2'));
  assert.equal(componentView(b, { ref: 'NOPE' }), null);
});

test('器件视图：障碍按距离排序并分页', () => {
  const b = board();
  for (let i = 0; i < 50; i++) {
    b.components.push({ componentId: 'z' + i, ref: 'Z' + i, x: 100 + (i + 1) * 30, y: 100, layerId: 1, pads: [pad('1', 'N8', 100 + (i + 1) * 30, 100)] });
  }
  const v = componentView(b, { ref: 'R1', obstacleLimit: 5 });
  assert.equal(v.nearbyObstacles.length, 5);
  assert.equal(v.obstaclesTruncated, true);
  assert.equal(v.obstaclesTotal, 51);
  /* 最近的 Z0 / Z1 在前 */
  assert.equal(v.nearbyObstacles[0].ref, 'Z0');
  assert.ok(v.nearbyObstacles[0].distanceMil <= v.nearbyObstacles[4].distanceMil);
});

test('网络视图：端点、连通分组、已用线宽', () => {
  const b = board();
  b.lines.push({ id: 'l1', net: 'N1', layerId: 1, x1: 95, y1: 100, x2: 495, y2: 300, widthMil: 8 });
  const v = netView(b, 'N1');
  assert.equal(v.net, 'N1');
  assert.equal(v.endpointCount, 2);
  assert.equal(v.connectivity.connected, true);
  assert.deepEqual(v.widthsUsed, [8]);
  assert.equal(netView(b, 'NOT_A_NET'), null);
});

test('区域视图：只返回与矩形相交的对象', () => {
  const b = board();
  b.lines.push({ id: 'in', net: 'N1', layerId: 1, x1: 10, y1: 10, x2: 20, y2: 20, widthMil: 8 });
  b.lines.push({ id: 'out', net: 'N1', layerId: 1, x1: 900, y1: 700, x2: 950, y2: 750, widthMil: 8 });
  b.vias.push({ id: 'v', net: 'N1', x: 15, y: 15, diameterMil: 24 });
  const v = regionView(b, { x0: 0, y0: 0, x1: 100, y1: 100 });
  assert.equal(v.segmentCount, 1);
  assert.equal(v.viaCount, 1);
  assert.ok(v.componentCount >= 1);
});

test('withoutBoard 去掉内部 _board 字段', () => {
  const r = withoutBoard({ ok: true, revision: 1, _board: { big: 'object' } });
  assert.equal(r._board, undefined);
  assert.equal(r.revision, 1);
});

test('board pagination keeps complete counts, findings and connectivity while listing every component once', () => {
  const b = board();
  for (let i = 0; i < 9; i++) b.components.push({ componentId: 'page-' + i, ref: 'P' + i, x: i * 30, y: 700, layerId: 1, pads: [pad('1', 'N9', i * 30, 700)] });
  const before = structuredClone(b), full = summarize(b), refs = [];
  let offset = 0;
  while (offset !== null) {
    const page = summarize(b, { componentLimit: 3, componentOffset: offset });
    assert.deepEqual(page.counts, full.counts);
    assert.deepEqual(page.findings, full.findings);
    assert.deepEqual(page.connectivity, full.connectivity);
    assert.equal(page.componentsOffset, offset);
    assert.equal(page.componentsTotal, b.components.length);
    refs.push(...page.components.map(c => c.ref));
    offset = page.componentsNextOffset;
  }
  assert.deepEqual(refs, b.components.map(c => c.ref));
  assert.deepEqual(b, before);
  const beyond = summarize(b, { componentLimit: 3, componentOffset: 100 });
  assert.equal(beyond.components.length, 0);
  assert.equal(beyond.componentsNextOffset, null);
});

test('components pagination and component limit reduce public rows without dropping target pads', () => {
  const b = board();
  for (let i = 0; i < 8; i++) b.components.push({ componentId: 'near-' + i, ref: 'P' + i, x: 120 + i * 30, y: 100, layerId: 1, pads: [pad('1', 'N9', 120 + i * 30, 100)] });
  const all = componentsView(b);
  assert.equal(all.components.length, b.components.length);
  assert.equal(all.componentsTruncated, false);
  const page = componentsView(b, { limit: 3, offset: 2 });
  assert.deepEqual(page.components, all.components.slice(2, 5));
  assert.equal(page.componentsTotal, b.components.length);
  assert.equal(page.componentsNextOffset, 5);
  assert.equal(page.componentsTruncated, true);
  const target = componentView(b, { ref: 'R1', limit: 2 });
  assert.equal(target.nearbyObstacles.length, 2);
  assert.equal(target.obstaclesTruncated, true);
  assert.equal(target.obstaclesTotal, b.components.length - 1);
  assert.equal(target.pads.length, b.components[0].pads.length);
  assert.deepEqual(target.netMembership, componentView(b, { ref: 'R1' }).netMembership);
});
