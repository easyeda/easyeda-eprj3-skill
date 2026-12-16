import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { summarize, componentView } from '../../02-pcb-generator/assets/runtime/interactive/observe.mjs';

const board = {
  outline: { bbox: { x0: 0, y0: 0, x1: 4000, y1: 3000 }, reader: 'synthetic-fixture' },
  copperLayers: 2, lines: [], vias: [], pours: [], solidFills: [],
  readIntegrity: { complete: true },
  components: Array.from({ length: 168 }, (_, i) => {
    const x = 100 + (i % 14) * 240, y = 100 + Math.floor(i / 14) * 220;
    return { componentId: 'synthetic-component-' + i, ref: 'PART' + i, x, y,
      rotationDeg: 0, layerId: 1, locked: false,
      pads: [
        { padNumber: '1', net: 'GND', x: x - 20, y, layerId: 1, hw: 10, hh: 15 },
        { padNumber: '2', net: 'SIGNAL-' + Math.floor(i / 2), x: x + 20, y, layerId: 1, hw: 10, hh: 15 },
      ] };
  }),
};
const before = structuredClone(board);
const measured = (build) => {
  let value;
  for (let i = 0; i < 5; i++) value = build();
  const timings = [];
  for (let i = 0; i < 25; i++) {
    const start = performance.now();
    value = build();
    timings.push(performance.now() - start);
  }
  timings.sort((a, b) => a - b);
  return { value, viewDurationMs: +timings[12].toFixed(3) };
};
const baseBoard = measured(() => summarize(board));
const pageBoard = measured(() => summarize(board, { componentLimit: 12 }));
const basePart = measured(() => componentView(board, { ref: 'PART80' }));
const pagePart = measured(() => componentView(board, { ref: 'PART80', limit: 8 }));
assert.deepEqual(baseBoard.value.counts, pageBoard.value.counts);
assert.deepEqual(baseBoard.value.findings, pageBoard.value.findings);
assert.deepEqual(baseBoard.value.connectivity, pageBoard.value.connectivity);
assert.deepEqual(basePart.value.pads, pagePart.value.pads);
assert.deepEqual(before, board);
const compare = (full, page) => {
  const prettyBytes = Buffer.byteLength(JSON.stringify(full.value, null, 2));
  const compactBytes = Buffer.byteLength(JSON.stringify(full.value));
  const pagedCompactBytes = Buffer.byteLength(JSON.stringify(page.value));
  return { prettyBytes, compactBytes, pagedCompactBytes,
    compactReductionPercent: +(100 * (1 - compactBytes / prettyBytes)).toFixed(2),
    pagedCompactReductionPercent: +(100 * (1 - pagedCompactBytes / prettyBytes)).toFixed(2),
    fullViewMedianMs: full.viewDurationMs, pagedViewMedianMs: page.viewDurationMs };
};
console.log(JSON.stringify({
  scope: 'synthetic output benchmark only; no EDA, native write, or model token measurement',
  components: board.components.length,
  board: compare(baseBoard, pageBoard), component: compare(basePart, pagePart),
}, null, 2));
