import { performance } from 'node:perf_hooks';
import { bfs } from '../p2-pcbmaze.mjs';

function setup(width, height, blocked) {
  const plane = width * height;
  const board = { W: width, H: height, plane, N: plane * 4, octilinear: true,
    deadlineMs: Infinity, blkV: new Uint8Array(plane * 4).fill(1), zPvOwn: new Int32Array(plane * 4),
    canRoute: k => k >= 0 && k < plane };
  return { board, key: (x, y) => y * width + x, allow: k => k < plane && !blocked(k % width, Math.floor(k / width)) };
}
const cases = [
  { name: 'open-384', width: 384, height: 384, from: [20, 20], to: [360, 300], blocked: () => false },
  { name: 'wall-160', width: 160, height: 160, from: [20, 20], to: [140, 20], blocked: (x, y) => x === 80 && y < 140 },
  { name: 'wide-board-local-2048', width: 2048, height: 128, from: [20, 20], to: [1800, 100], blocked: () => false },
];
const results = [];
for (const fixture of cases) {
  const { board, key, allow } = setup(fixture.width, fixture.height, fixture.blocked);
  const sources = new Set([key(...fixture.from)]), targets = new Set([key(...fixture.to)]), modes = [];
  for (const turnPenalty of [0, 4]) {
    board.turnPenalty = turnPenalty;
    for (let warmup = 0; warmup < 3; warmup++) bfs(board, sources, targets, allow, 1);
    const samplesMs = [];
    let path;
    for (let sample = 0; sample < 5; sample++) {
      board.deadlineMs = Date.now() + 5000;
      const started = performance.now();
      path = bfs(board, sources, targets, allow, 1);
      samplesMs.push(performance.now() - started);
      if (!path) throw new Error('Benchmark route unexpectedly disconnected');
    }
    const sorted = [...samplesMs].sort((a, b) => a - b);
    modes.push({ turnPenalty, samplesMs, medianMs: sorted[2], pathCells: path.length,
      cellDiagnosticBytes: bfs._dist.byteLength + (bfs._prev?.byteLength ?? 0),
      sparseHeadingBytes: bfs._lastSearch.allocatedStateBytes ?? 0, search: bfs._lastSearch });
    global.gc?.();
  }
  results.push({ fixture: fixture.name, boardCells: board.N, modes,
    medianTimeRatio: modes[1].medianMs / modes[0].medianMs,
    workingStateByteRatio: (modes[1].cellDiagnosticBytes + modes[1].sparseHeadingBytes) / modes[0].cellDiagnosticBytes });
}
process.stdout.write(JSON.stringify({ schema: 'pcb-maze-turn-style-benchmark/v1',
  at: new Date().toISOString(), method: 'One process, three warmups and five timed searches per mode; no EDA.',
  baseline: 'turnPenalty=0 retains the previous cell-only search.',
  defaultTurnPenalty: 0, rationale: 'Heading states are explicit opt-in: open fields improve, but obstacle-heavy routing can cost more.',
  results }, null, 2) + '\n');
