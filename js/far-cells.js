// js/far-cells.js
// Merging the tiles of the far ring into cells (js/far-lod.js). Pure: no three.js, so it runs in node (tests/far-cells.test.mjs).

export const FAR_CELL = 2000; // m: 4 x 4 tiles

/** The cell of a tile, by the centre of its local bounds [xmin, zmin, xmax, zmax]. */
export function farCellKey(b) {
  return `${Math.floor((b[0] + b[2]) / 2 / FAR_CELL)}_${Math.floor((b[1] + b[3]) / 2 / FAR_CELL)}`;
}

/**
 * Merges the arrays of several tiles into one set, yielding after every tile so the caller can spread the work over frames.
 * @param {object[]} parts  { id, position, index, offset?: [x, y, z], ...vertex attributes }, all with the same attributes
 * @returns {object|null} { position, index, ...attributes, ranges: Map id -> { start, count } in the index }, null without triangles
 */
export function* mergeFarSteps(parts) {
  const used = parts.filter((p) => p.index.length);
  if (!used.length) return null;
  const vertices = used.reduce((n, p) => n + p.position.length / 3, 0);
  const attributes = Object.keys(used[0]).filter((k) => k !== 'position' && ArrayBuffer.isView(used[0][k]) && k !== 'index');
  const out = { position: new Float32Array(vertices * 3), index: new Uint32Array(used.reduce((n, p) => n + p.index.length, 0)), ranges: new Map() };
  for (const k of attributes) out[k] = new used[0][k].constructor((used[0][k].length / (used[0].position.length / 3)) * vertices);
  let v = 0;
  let start = 0;
  for (const p of used) {
    const n = p.position.length / 3;
    const [ox, oy, oz] = p.offset || [0, 0, 0];
    for (let i = 0; i < n; i++) {
      out.position[3 * (v + i)] = p.position[3 * i] + ox;
      out.position[3 * (v + i) + 1] = p.position[3 * i + 1] + oy;
      out.position[3 * (v + i) + 2] = p.position[3 * i + 2] + oz;
    }
    for (const k of attributes) out[k].set(p[k], (p[k].length / n) * v);
    for (let i = 0; i < p.index.length; i++) out.index[start + i] = p.index[i] + v;
    out.ranges.set(p.id, { start, count: p.index.length });
    v += n;
    start += p.index.length;
    yield;
  }
  return out;
}

export function mergeFarParts(parts) {
  const steps = mergeFarSteps(parts);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** Shows a tile's range of the merged index (copied back from `source`) or hides it (every triangle degenerate). */
export function setRangeVisible(index, source, { start, count }, visible) {
  if (visible) index.set(source.subarray(start, start + count), start);
  else index.fill(source[start], start, start + count);
}
