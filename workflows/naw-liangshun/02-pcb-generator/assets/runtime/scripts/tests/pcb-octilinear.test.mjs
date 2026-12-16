import test from 'node:test';
import assert from 'node:assert/strict';
import { Board, bfs, pathToSegs } from '../p2-pcbmaze.mjs';

test('八方向搜索直接产生45度路径，并保留障碍拐角约束', () => {
  const bd = new Board(0, 0, 100, 100, []); bd.octilinear = true;
  const k = (x, y) => bd.gy(y) * bd.W + bd.gx(x);
  const route = bfs(bd, new Set([k(20, 20)]), new Set([k(60, 60)]), () => true, 1);
  const segs = pathToSegs(route, bd);
  assert.equal(route.length, 41); assert.equal(segs.length, 1);
  assert.equal(segs[0].i2 - segs[0].i1, segs[0].j2 - segs[0].j1);
  const blocked = new Set([k(21, 20), k(20, 21)]);
  const detour = bfs(bd, new Set([k(20, 20)]), new Set([k(21, 21)]), at => !blocked.has(at), 1);
  assert.ok(detour.length > 2);
});
