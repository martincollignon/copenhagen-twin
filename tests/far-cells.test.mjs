import test from 'node:test';
import assert from 'node:assert/strict';
import { FAR_CELL, farCellKey, mergeFarParts, setRangeVisible } from '../js/far-cells.js';

const part = (id, x, extra = {}) => ({ id, offset: [x, -1, 0], position: new Float32Array([0, 0, 0, 1, 0, 0, 0, 0, 1]), color: new Uint8Array(12).fill(x), index: new Uint16Array([0, 2, 1]), ...extra });

test('tiles are grouped by the 2 km cell their centre is in', () => {
  assert.equal(farCellKey([0, 0, 500, 500]), '0_0');
  assert.equal(farCellKey([FAR_CELL - 500, 0, FAR_CELL, 500]), '0_0');
  assert.equal(farCellKey([FAR_CELL, -500, FAR_CELL + 500, 0]), '1_-1');
});

test('merging offsets positions and indices and keeps the attributes', () => {
  const m = mergeFarParts([part('a', 10), part('empty', 20, { position: new Float32Array(0), color: new Uint8Array(0), index: new Uint16Array(0) }), part('b', 30)]);
  assert.deepEqual([...m.index], [0, 2, 1, 3, 5, 4]);
  assert.deepEqual([...m.position.slice(9, 12)], [30, -1, 0]);
  assert.deepEqual([...m.color.slice(0, 12)], Array(12).fill(10));
  assert.deepEqual([...m.color.slice(12)], Array(12).fill(30));
  assert.deepEqual([...m.ranges], [['a', { start: 0, count: 3 }], ['b', { start: 3, count: 3 }]]);
  assert.equal(mergeFarParts([]), null);
});

test('hiding a tile degenerates only its triangles, showing it restores them', () => {
  const m = mergeFarParts([part('a', 10), part('b', 30)]);
  const source = m.index.slice();
  setRangeVisible(m.index, source, m.ranges.get('b'), false);
  assert.deepEqual([...m.index], [0, 2, 1, 3, 3, 3]);
  setRangeVisible(m.index, source, m.ranges.get('b'), true);
  assert.deepEqual([...m.index], [...source]);
});
