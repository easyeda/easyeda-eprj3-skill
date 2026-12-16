import test from 'node:test';
import assert from 'node:assert/strict';
import { bfs, pcbRoute, finishCopper, pcbLocalCheck, copperChangeFits } from '../p2-pcbmaze.mjs';

const layerNames = [1, 2, 15, 16];
const moves = octilinear => octilinear
  ? [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]
  : [[1, 0], [-1, 0], [0, 1], [0, -1]];
function maze(width = 9, height = 9, options = {}) {
  const plane = width * height, usableLayers = new Set(options.layers || [0]);
  return { W: width, H: height, plane, N: plane * 4, octilinear: true, deadlineMs: Infinity,
    zPvOwn: new Int32Array(plane * 4), blkV: new Uint8Array(plane * 4).fill(1),
    canRoute: k => usableLayers.has(Math.floor(k / plane)), ...options };
}
const key = (board, x, y, layer = 0) => layer * board.plane + y * board.W + x;
const point = (board, k) => [k % board.plane % board.W, Math.floor(k % board.plane / board.W), Math.floor(k / board.plane)];
function movementCost(board, k, next, beforeHeading, allow, penalty) {
  const [x, y, layer] = point(board, k), [nx, ny, nextLayer] = point(board, next);
  const directions = moves(board.octilinear);
  if (layer !== nextLayer) return { heading: directions.length,
    cost: board.existingViaNets?.get(k % board.plane) === 1 ? 1 : (board.octilinear ? 120 : 12) };
  const heading = directions.findIndex(([dx, dy]) => nx - x === dx && ny - y === dy);
  assert(heading >= 0, 'A planar search step must be an adjacent permitted direction');
  const [dx, dy] = directions[heading];
  let cost = (allow.stepCost?.(next) ?? 1) * (dx && dy ? 14 : board.octilinear ? 10 : 1);
  if (beforeHeading !== directions.length && heading !== beforeHeading) cost += penalty;
  if (board.preferredDirections) {
    if (layerNames[layer] === 2 && dy || layerNames[layer] === 16 && dx) cost += board.octilinear ? 10 : 1;
    if (layerNames[layer] === 1) cost += board.octilinear ? 5 : 1;
  }
  return { heading, cost };
}
function pathCost(board, path, allow, penalty) {
  let cost = 0, heading = moves(board.octilinear).length, turns = 0;
  for (let i = 1; i < path.length; i++) {
    const next = movementCost(board, path[i - 1], path[i], heading, allow, penalty);
    if (heading !== moves(board.octilinear).length && next.heading !== moves(board.octilinear).length
      && heading !== next.heading) turns++;
    cost += next.cost; heading = next.heading;
  }
  return { cost, turns };
}

// Independent Dijkstra keeps all headings, without the production heuristic,
// state-page layout or dominance optimization. Scalar mode exposes cell-only loss.
function dijkstra(board, sources, targets, allow, penalty, scalar = false) {
  const directions = moves(board.octilinear), none = directions.length;
  const identity = (k, h) => scalar ? String(k) : k + ':' + h;
  const distances = new Map(), queue = [];
  const add = (k, h, cost) => {
    const id = identity(k, h);
    if ((distances.get(id) ?? Infinity) <= cost) return;
    distances.set(id, cost); queue.push({ k, h, cost });
  };
  for (const k of sources) if (board.canRoute(k, 1) && allow(k)) add(k, none, 0);
  while (queue.length) {
    let at = 0;
    for (let i = 1; i < queue.length; i++) if (queue[i].cost < queue[at].cost) at = i;
    const current = queue.splice(at, 1)[0], { k, h, cost } = current;
    if (distances.get(identity(k, h)) !== cost) continue;
    if (targets.has(k) && !sources.has(k)) return cost;
    const [x, y, layer] = point(board, k);
    for (const [heading, [dx, dy]] of directions.entries()) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= board.W || ny >= board.H) continue;
      const next = key(board, nx, ny, layer);
      if (!board.canRoute(next, 1) || !allow(next)) continue;
      if (dx && dy && (!allow(key(board, nx, y, layer)) || !allow(key(board, x, ny, layer)))
        && !board.diagonalFits?.(k, next, 1)) continue;
      add(next, heading, cost + movementCost(board, k, next, h, allow, penalty).cost);
    }
    for (let nextLayer = 0; nextLayer < 4; nextLayer++) {
      if (nextLayer === layer) continue;
      const next = key(board, x, y, nextLayer), existing = board.existingViaNets?.get(k % board.plane) === 1;
      let fits = true;
      for (let i = 0; i < 4 && fits && !existing; i++) {
        const viaKey = key(board, x, y, i), owner = board.zPvOwn[viaKey];
        if (board.blkV[viaKey] || owner && owner !== 1) fits = false;
      }
      if (!fits && !board.newViaFits?.(k % board.plane, 1)) continue;
      if (board.canRoute(next, 1) && allow(next)) add(next, none,
        cost + movementCost(board, k, next, h, allow, penalty).cost);
    }
  }
  return Infinity;
}
function randomAllow(board, seed) {
  let state = seed >>> 0;
  const random = () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 4294967296);
  const blocked = new Set(), weights = new Map();
  for (let y = 0; y < board.H; y++) for (let x = 0; x < board.W; x++) {
    const k = key(board, x, y);
    if (random() < .2) blocked.add(k);
    if (random() < .15) weights.set(k, 3);
  }
  const allow = k => !blocked.has(k);
  allow.stepCost = k => weights.get(k) ?? 1;
  return allow;
}

test('heading A* matches independent Dijkstra on weighted obstacle grids and preserves converging headings', () => {
  let cellOnlyFailures = 0;
  for (let seed = 1; seed <= 60; seed++) {
    const board = maze(7, 7, { turnPenalty: seed % 2 ? 4 : 16, preferredDirections: seed % 3 === 0 });
    const sources = new Set([key(board, 0, 0)]), targets = new Set([key(board, 6, 6)]);
    const random = randomAllow(board, seed), allow = k => sources.has(k) || targets.has(k) || random(k);
    allow.stepCost = random.stepCost;
    const expected = dijkstra(board, sources, targets, allow, board.turnPenalty);
    const path = bfs(board, sources, targets, allow, 1);
    assert.equal(path ? pathCost(board, path, allow, board.turnPenalty).cost : Infinity, expected, 'seed ' + seed);
    if (path) {
      assert(path.every(k => board.canRoute(k, 1) && allow(k)));
      assert.equal(bfs._lastSearch.cost, expected);
      assert.equal(bfs._dist[path.at(-1)], expected);
    }
    const naive = dijkstra(board, sources, targets, allow, board.turnPenalty, true);
    if (naive > expected) cellOnlyFailures++;
  }
  assert(cellOnlyFailures > 0, 'Fixture must expose the error from keeping only the cheapest arrival at each cell');
});

test('zero/default turn penalty keeps both orthogonal and octilinear compatibility', () => {
  for (const octilinear of [false, true]) {
    const board = maze(12, 9, { octilinear, turnPenalty: 0 }), sources = new Set([key(board, 1, 1)]);
    const targets = new Set([key(board, 10, 7)]), allow = () => true;
    const withoutTurns = bfs(board, sources, targets, allow, 1);
    assert.equal(pathCost(board, withoutTurns, allow, 0).cost, dijkstra(board, sources, targets, allow, 0));
    assert.equal(bfs._lastSearch.mode, 'cell');
    delete board.turnPenalty;
    const defaultPath = bfs(board, sources, targets, allow, 1), expectedPenalty = 0;
    assert.equal(pathCost(board, defaultPath, allow, expectedPenalty).cost,
      dijkstra(board, sources, targets, allow, expectedPenalty));
    assert.equal(bfs._lastSearch.turnPenalty, expectedPenalty);
  }
});

test('positive turn cost reduces avoidable turns without overriding weighted path cost', () => {
  const board = maze(8, 8, { turnPenalty: 12 }), sources = new Set([key(board, 0, 0)]), targets = new Set([key(board, 7, 5)]);
  const allow = () => true, path = bfs(board, sources, targets, allow, 1), metric = pathCost(board, path, allow, 12);
  assert.equal(metric.turns, 1);
  assert.equal(metric.cost, 5 * 14 + 2 * 10 + 12);
  assert.equal(metric.cost, dijkstra(board, sources, targets, allow, 12));
});

test('heading search preserves sources, target sets, legal layers and every through-via clearance layer', () => {
  const board = maze(4, 4, { layers: [0, 1], turnPenalty: 4 });
  const sources = new Set([key(board, 0, 0), key(board, 0, 3)]), targets = new Set([key(board, 3, 0, 1), key(board, 3, 3, 1)]);
  const allow = () => true;
  const rem = key(board, 1, 3);
  for (let layer = 0; layer < 4; layer++) board.blkV[layer * board.plane + rem] = 0;
  const path = bfs(board, sources, targets, allow, 1);
  assert(path && sources.has(path[0]) && targets.has(path.at(-1)));
  assert(path.every(k => Math.floor(k / board.plane) < 2));
  const newViaCost = pathCost(board, path, allow, 4).cost;
  assert.equal(newViaCost, dijkstra(board, sources, targets, allow, 4));
  board.zPvOwn[2 * board.plane + rem] = 2;
  assert.equal(bfs(board, sources, targets, allow, 1), null, 'An unused physical layer still obstructs a new through via');
  board.newViaFits = () => false;
  assert.equal(bfs(board, sources, targets, allow, 1), null);
  board.existingViaNets = new Map([[rem, 1]]);
  const reused = bfs(board, sources, targets, allow, 1);
  assert(reused && pathCost(board, reused, allow, 4).cost < newViaCost);
  assert.equal(pathCost(board, reused, allow, 4).cost, dijkstra(board, sources, targets, allow, 4));
});

test('heading search retains diagonal corner checks and exact physical fallback', () => {
  const board = maze(2, 2, { turnPenalty: 4 }), source = key(board, 0, 0), target = key(board, 1, 1);
  const allow = k => k === source || k === target;
  assert.equal(bfs(board, new Set([source]), new Set([target]), allow, 1), null);
  board.diagonalFits = () => true;
  assert.deepEqual(bfs(board, new Set([source]), new Set([target]), allow, 1), [source, target]);
});

test('heading memory is allocated for visited pages without nine full-board state arrays', () => {
  const board = maze(256, 256, { turnPenalty: 4 }), source = key(board, 20, 20), target = key(board, 220, 220);
  const path = bfs(board, new Set([source]), new Set([target]), () => true, 1), stats = bfs._lastSearch;
  assert(path && stats.mode === 'cell-heading');
  assert(stats.recordedStates < 10000 && stats.expandedStates < 1000);
  assert(stats.allocatedStateSlots < board.N / 2);
  assert(stats.allocatedStateBytes + bfs._dist.byteLength < board.N * 9 * 16 / 4);
  assert.equal(bfs._prev, null, 'Heading predecessor storage must not retain a duplicate dense cell array');
});

test('turn search enforces deadlines, including a deadline reached just before a target is returned', () => {
  const board = maze(3, 3, { turnPenalty: 4, deadlineMs: Date.now() - 1 });
  assert.throws(() => bfs(board, new Set([0]), new Set([8]), () => true, 1), e => e.code === 'ROUTE_TIME_BUDGET');
  board.deadlineMs = Infinity;
  const allow = k => { if (k === 8) board.deadlineMs = Date.now() - 1; return true; };
  assert.throws(() => bfs(board, new Set([0]), new Set([8]), allow, 1), e => e.code === 'ROUTE_TIME_BUDGET');
  for (const value of [-1, .5, Infinity, NaN, 1001]) {
    board.turnPenalty = value; board.deadlineMs = Infinity;
    assert.throws(() => bfs(board, new Set([0]), new Set([8]), () => true, 1), /turnPenalty/);
    assert.throws(() => pcbRoute({ turnPenalty: value, pads: [], nets: [], outlineSegs: [],
      bounds: { minX: 0, minY: 0, maxX: 100, maxY: 100 } }), /turnPenalty/);
  }
});

const pad = (ref, net, x, y, extra = {}) => ({ k: ref + ':1', ref, num: '1', net, x, y,
  hw: 8, hh: 8, ang: 0, layer: 1, shape: 'RECT', multi: true, ...extra });
const line = (net, x1, y1, x2, y2, w = 8) => ({ net, layer: 1, x1, y1, x2, y2, w });
test('public route options bind the explicit penalty to search rebuilds and retain zero by default', () => {
  const pads = [pad('A', 'DATA', 50, 50), pad('B', 'DATA', 150, 150)];
  const input = { pads, nets: [{ name: 'DATA', pins: pads.map(p => p.k) }], outlineSegs: [],
    bounds: { minX: 0, minY: 0, maxX: 200, maxY: 200 }, netWidths: { DATA: 8 },
    copperLayers: 2, octilinear: true, groundNet: 'RETURN', maxRepairRounds: 0 };
  for (const turnPenalty of [undefined, 0, 4, 12]) {
    const result = pcbRoute({ ...input, turnPenalty });
    assert.equal(result.report.params.turnPenalty, turnPenalty ?? 0);
    assert.equal(result.report.failed.length, 0);
    assert.equal(pcbLocalCheck({ ...input, ...result }).ok, true);
  }
});

test('ordinary signals receive checked 45-degree finishing while source widths and endpoints stay intact', () => {
  const pads = [pad('A', 'DATA', 50, 50), pad('B', 'DATA', 150, 150)];
  const lines = [line('DATA', 50, 50, 150, 50), line('DATA', 150, 50, 150, 150)];
  const input = { pads, lines, vias: [], outlineSegs: [], netWidths: { DATA: 8 } }, before = JSON.stringify(input);
  const finished = finishCopper(input);
  assert(finished.style.changes.some(c => c.net === 'DATA'));
  assert(finished.lines.some(l => Math.abs(l.x2 - l.x1) > 1 && Math.abs(l.y2 - l.y1) > 1));
  assert(finished.lines.every(l => l.net === 'DATA' && l.layer === 1 && l.w === 8));
  assert.equal(JSON.stringify(input), before);
  assert.equal(finished.quality.missingCenters.length, 0);
  assert.equal(pcbLocalCheck({ ...input, lines: finished.lines }).ok, true);
});

test('ordinary styling preserves declared exclusions, branch nodes, via anchors and physical obstacles', () => {
  const pads = [pad('A', 'DATA', 50, 50), pad('B', 'DATA', 150, 150), pad('C', 'DATA', 220, 50),
    pad('R1', 'RETURN', 50, 250), pad('R2', 'RETURN', 150, 350)];
  const signal = [line('DATA', 50, 50, 150, 50), line('DATA', 150, 50, 150, 150), line('DATA', 150, 50, 220, 50)];
  const ground = [line('RETURN', 50, 250, 150, 250), line('RETURN', 150, 250, 150, 350)];
  const finished = finishCopper({ pads, lines: [...signal, ...ground], vias: [], outlineSegs: [], groundNet: 'RETURN' });
  assert(!finished.style.changes.some(c => c.net === 'RETURN'));
  assert.deepEqual(finished.lines.filter(l => l.net === 'RETURN'), ground);
  assert(finished.lines.filter(l => l.net === 'DATA').filter(l => [[l.x1, l.y1], [l.x2, l.y2]].some(([x, y]) => x === 150 && y === 50)).length >= 3);

  const blockedPads = [pad('P', 'N', 50, 50), pad('Q', 'N', 150, 150), pad('BLOCK', 'OTHER', 100, 100)];
  const blockedInput = { pads: blockedPads, lines: [line('N', 50, 50, 150, 50), line('N', 150, 50, 150, 150)],
    vias: [], outlineSegs: [] };
  const blocked = finishCopper(blockedInput);
  assert(copperChangeFits(blocked.lines, [], blockedInput));
  assert.equal(pcbLocalCheck({ ...blockedInput, lines: blocked.lines }).clrViolations, 0);
  const via = { net: 'N', x: 150, y: 50, diameter: 24.02, holeDiameter: 12.01 };
  const atVia = finishCopper({ ...blockedInput, pads: blockedPads.slice(0, 2), vias: [via] });
  assert(atVia.lines.some(l => [1, 2].some(end => l['x' + end] === via.x && l['y' + end] === via.y)));
  assert.equal(atVia.topologyGuard.rejected.length, 0);
});
