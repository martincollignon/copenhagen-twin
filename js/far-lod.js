import * as THREE from 'three/webgpu';
import { attribute } from 'three/tsl';
import { farTileArrays, farGroundArrays, farWaterArrays, FAR_COLORS } from './far-lod-geometry.js';
import { disposeTree } from './dispose-tree.js';
import { farCellKey, mergeFarSteps, setRangeVisible } from './far-cells.js';

// js/far-lod.js
// The far ring (docs/citywide-plan.md, C5): everything beyond the tiles the streamer keeps resident. One compact citywide layer
// (data/city/far.bin + far.json, tools/cph-geodata/far_lod.py) is loaded once. The tiles are merged into cells of 4 x 4 (2 km): one mesh each
// for the buildings (merged prisms), the ground (16 x 16 grids) and the water of a cell, so the ring costs some tens of draws instead of
// over a thousand. A cell is built when it comes within `range` of the camera; a tile is hidden, by degenerating its stretch of the cell's
// indices, while it is resident near or mid. Beside them: the city's water polygons (lakes, ponds, the harbour) at their levels and one sea
// plane out to the horizon.
//
// The far materials are plain vertex-coloured standard materials (no shadows, no facade shader, no textures); a tile takes
// a few ms (farTileArrays); a cell's tiles are computed over several frames within a budget, nearest cell first, then merged at once.

const FAR_RANGE = 9000; // tiles beyond this are not built (the city is 18 km across: the horizon is fogged anyway)
const SEA_SIZE = 90000;

function toGeometry(a) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(a.position, 3));
  if (a.normal) g.setAttribute('normal', a.normal instanceof Int8Array ? new THREE.BufferAttribute(a.normal, 4, true) : new THREE.BufferAttribute(a.normal, 3));
  if (a.color) g.setAttribute('color', new THREE.BufferAttribute(a.color, 4, true));
  if (a.waterTint) g.setAttribute('waterTint', new THREE.BufferAttribute(a.waterTint, 1));
  g.setIndex(new THREE.BufferAttribute(a.index, 1));
  g.computeBoundingSphere();
  return g;
}

function farMaterial(name, { roughness = 0.94 } = {}) {
  const m = new THREE.MeshStandardNodeMaterial({ roughness, metalness: 0 });
  m.name = name;
  m.colorNode = attribute('color', 'vec4').xyz.pow(2.2); // sRGB bytes
  return m;
}

/**
 * @param {THREE.Scene} scene
 * @param {object} o
 *   header   far.json (tile table, water, sea level)
 *   buffer   far.bin
 *   bounds   Map tileId -> local bounds [xmin, zmin, xmax, zmax]
 *   isResident  (id) => the streamer has the tile built (near or mid): its far mesh is hidden
 *   skipWater   Set of lake ids another layer draws (the lake machinery of the district)
 *   waterTiles  { tileId: [{ l: level, p: [{ ring, holes }] }] } the water pieces per tile (data/city/water.json `far`): built with the tile
 *               and hidden with it, so the generic water of the resident tiles (js/water-stream.js) is never drawn twice; replaces the
 *               far header's global polygons
 *   waterMaterial / seaMaterial  the material of those pieces and of the sea plane (default: a flat blue standard material)
 *   range    metres around the camera to keep far tiles for
 */
export function createFarLayer(scene, { header, buffer, bounds, isResident = () => false, skipWater = new Set(), range = FAR_RANGE, water = true, waterTiles = null, waterMaterial: waterMaterialIn = null, seaMaterial = null } = {}) {
  const group = new THREE.Group();
  group.name = 'CopenhagenFar';
  scene.add(group);
  const sea = header.sea ?? -6.84;
  const buildingMaterial = farMaterial('far-buildings');
  const groundMaterial = farMaterial('far-ground', { roughness: 1 });
  const stats = { tiles: 0, visible: 0, triangles: 0, buildMs: 0, maxBuildMs: 0, builds: 0, bytes: buffer.byteLength, water: 0 };
  let lastRun = -Infinity;
  const ids = Object.keys(header.tiles).filter((id) => bounds.has(id));

  // Pipelines for the two materials are compiled behind the loading screen (main.js precompileShaders walks the scene): a tile built
  // later, with the camera already flying, must not stall on a shader compile.
  const warm = (material, name) => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, -2000, 0, 0.01, -2000, 0, 0, -2000, 0.01]), 3));
    g.setAttribute('normal', new THREE.BufferAttribute(new Int8Array([0, 127, 0, 0, 0, 127, 0, 0, 0, 127, 0, 0]), 4, true));
    g.setAttribute('color', new THREE.BufferAttribute(new Uint8Array(12).fill(128), 4, true));
    g.setIndex(new THREE.BufferAttribute(new Uint16Array([0, 1, 2]), 1));
    const m = new THREE.Mesh(g, material);
    m.name = `far-warm-${name}`;
    m.frustumCulled = false;
    group.add(m);
  };
  warm(buildingMaterial, 'buildings');
  warm(groundMaterial, 'ground');

  // water: the polygons of the city's lakes and the harbour, and the sea out to the horizon
  let waterMesh = null;
  let seaMesh = null;
  const waterMaterial = waterMaterialIn || new THREE.MeshStandardNodeMaterial({ color: new THREE.Color(FAR_COLORS.water[0] / 255, FAR_COLORS.water[1] / 255, FAR_COLORS.water[2] / 255).convertSRGBToLinear(), roughness: 0.16, metalness: 0 });
  if (!waterMaterialIn) waterMaterial.name = 'far-water';
  if (water) {
    const polys = waterTiles ? [] : (header.water || []).filter((w) => !skipWater.has(w.id));
    const wa = farWaterArrays(polys);
    if (wa.index.length) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(wa.position, 3));
      g.setIndex(new THREE.BufferAttribute(wa.index, 1));
      g.computeVertexNormals();
      // the level is per polygon (y of its vertices); normals face up whatever the winding says
      const n = g.attributes.normal;
      for (let i = 0; i < n.count; i++) n.setXYZ(i, 0, 1, 0);
      waterMesh = new THREE.Mesh(g, waterMaterial);
      waterMesh.name = 'far-water';
      waterMesh.frustumCulled = false;
      waterMesh.raycast = () => {};
      group.add(waterMesh);
      stats.water = polys.length;
    }
    const sg = new THREE.PlaneGeometry(SEA_SIZE, SEA_SIZE).rotateX(-Math.PI / 2);
    sg.setAttribute('waterTint', new THREE.BufferAttribute(new Float32Array(sg.attributes.position.count).fill(1), 1)); // read by the generic water material, ignored by the flat one
    seaMesh = new THREE.Mesh(sg, seaMaterial || waterMaterial);
    seaMesh.position.y = sea - 0.1;
    seaMesh.name = 'far-sea';
    seaMesh.frustumCulled = false;
    seaMesh.raycast = () => {};
    group.add(seaMesh);
  }

  const cells = new Map(); // key -> { key, ids, bounds, parts, toMerge, merged (being built), next, meshes (in the scene), triangles }
  for (const id of ids) {
    const b = bounds.get(id);
    const key = farCellKey(b);
    let cell = cells.get(key);
    if (!cell) cells.set(key, (cell = { key, ids: [], bounds: [Infinity, Infinity, -Infinity, -Infinity], parts: null, toMerge: null, merged: null, next: 0, meshes: null, triangles: 0 }));
    cell.ids.push(id);
    cell.bounds = [Math.min(cell.bounds[0], b[0]), Math.min(cell.bounds[1], b[1]), Math.max(cell.bounds[2], b[2]), Math.max(cell.bounds[3], b[3])];
  }

  /** The arrays of one tile, in the local frame, appended to the parts of its cell. */
  function computeTile(cell, id) {
    const entry = header.tiles[id];
    const b = bounds.get(id);
    // the ground sits 0.9 m low, under the resident ground at the tile's edge, so no crack opens between the two
    cell.parts.ground.push({ id, offset: [b[0], -0.9, b[1]], ...farGroundArrays(buffer, entry.off, b, sea) });
    if (entry.n > 0) cell.parts.buildings.push({ id, offset: [b[0], 0, b[1]], ...farTileArrays(buffer, entry.off, entry.len) });
    const pieces = water && waterTiles ? waterTiles[id] : null;
    if (pieces?.length) {
      const wa = farWaterArrays(pieces.flatMap((pc) => pc.p.map((q) => ({ ring: q.ring, holes: q.holes, level: pc.l }))));
      const n = wa.position.length / 3;
      cell.parts.water.push({
        id, position: wa.position, index: wa.index,
        normal: new Float32Array(n * 3).map((_, i) => (i % 3 === 1 ? 1 : 0)),
        waterTint: Float32Array.from({ length: n }, (_, i) => (Math.abs(wa.position[3 * i + 1] - 0.08 - sea) < 0.05 ? 1 : 0))
      });
    }
  }

  const partMaterials = { buildings: buildingMaterial, ground: groundMaterial, water: waterMaterial };

  /** Merges one kind of part of a cell (one tile per step, so a large cell does not cost one long frame). */
  function mergeStep(cell) {
    const name = cell.toMerge[0];
    cell.merging ||= mergeFarSteps(cell.parts[name]);
    const step = cell.merging.next();
    if (!step.done) return;
    cell.merging = null;
    cell.toMerge.shift();
    const merged = step.value;
    cell.parts[name] = null;
    if (!merged) return;
    const mesh = new THREE.Mesh(toGeometry(merged), partMaterials[name]);
    mesh.name = name === 'water' ? `far-water-${cell.key}` : `far-${name}`;
    if (name === 'water') mesh.raycast = () => {};
    // `source` keeps the indices a hidden tile gets back when it leaves the resident rings
    cell.merged.push({ mesh, ranges: merged.ranges, source: merged.index.slice(), hidden: new Set() });
    cell.triangles += merged.index.length / 3;
  }

  function commitCell(cell) {
    cell.meshes = cell.merged;
    cell.merged = cell.parts = cell.toMerge = null;
    stats.triangles += cell.triangles;
    stats.tiles += cell.ids.length;
    syncCell(cell);
    for (const { mesh } of cell.meshes) group.add(mesh);
  }

  /** Shows the tiles of a built cell that are not resident. Returns how many. */
  function syncCell(cell) {
    const resident = new Set(cell.ids.filter(isResident));
    for (const { mesh, ranges, source, hidden } of cell.meshes) {
      const index = mesh.geometry.index;
      for (const [id, range] of ranges) {
        const hide = resident.has(id);
        if (hide === hidden.has(id)) continue;
        setRangeVisible(index.array, source, range, !hide);
        index.addUpdateRange(range.start, range.count);
        index.needsUpdate = true;
        if (hide) hidden.add(id); else hidden.delete(id);
      }
      mesh.visible = hidden.size < ranges.size;
    }
    return cell.ids.length - resident.size;
  }

  function removeCell(cell) {
    for (const { mesh } of cell.meshes || cell.merged || []) disposeTree(mesh);
    if (cell.meshes) {
      stats.triangles -= cell.triangles;
      stats.tiles -= cell.ids.length;
    }
    cell.parts = cell.toMerge = cell.merging = cell.merged = cell.meshes = null;
    cell.next = cell.triangles = 0;
  }

  /** One step of a cell: the arrays of its next tile, then the merges, tile by tile; the last one shows the cell. */
  function stepCell(cell) {
    const t0 = performance.now();
    if (!cell.parts) Object.assign(cell, { parts: { buildings: [], ground: [], water: [] }, toMerge: Object.keys(partMaterials), merged: [] });
    if (cell.next < cell.ids.length) {
      computeTile(cell, cell.ids[cell.next++]);
      stats.builds++;
    } else {
      mergeStep(cell);
      if (!cell.toMerge.length) commitCell(cell);
    }
    const ms = performance.now() - t0;
    stats.buildMs += ms;
    stats.maxBuildMs = Math.max(stats.maxBuildMs, ms);
  }

  // the wanted cells, nearest first: re-planned every 200 ms, built within a few ms per frame
  let queue = [];
  function plan(x, z) {
    const want = [];
    for (const cell of cells.values()) {
      const b = cell.bounds;
      const d = Math.hypot(Math.max(b[0] - x, 0, x - b[2]), Math.max(b[1] - z, 0, z - b[3]));
      if (d <= range) { if (!cell.meshes) want.push([d, cell]); } else if (d > range * 1.15) removeCell(cell);
    }
    want.sort((p, q) => p[0] - q[0]);
    queue = want.map((w) => w[1]);
  }

  return {
    group,
    stats,
    /**
     * Called every frame with the camera position (local frame). Plans every 200 ms; steps queued cells for at most `budgetMs` per
     * call (one step at least); shows a far tile only while its tile is not resident.
     */
    update(x, z, { budgetMs = 4, now = performance.now() } = {}) {
      if (now - lastRun >= 200) { lastRun = now; plan(x, z); }
      const t0 = performance.now();
      let built = 0;
      while (queue.length) {
        stepCell(queue[0]);
        if (queue[0].meshes) queue.shift();
        built++;
        if (performance.now() - t0 >= budgetMs) break;
      }
      let visible = 0;
      for (const cell of cells.values()) if (cell.meshes) visible += syncCell(cell);
      stats.visible = visible;
      return built;
    },
    /** Builds the nearest wanted cells at once, until they hold `max` tiles (the boot, tests). */
    flush(x, z, max = Infinity) {
      plan(x, z);
      let n = 0;
      while (queue.length && n < max) {
        const cell = queue.shift();
        while (!cell.meshes) { stepCell(cell); n++; }
      }
      return n;
    },
    has: (id) => bounds.has(id) && !!cells.get(farCellKey(bounds.get(id)))?.meshes,
    dispose() {
      for (const cell of cells.values()) removeCell(cell);
      disposeTree(group, { materials: true });
    }
  };
}

/** Loads the far layer a store's post-process manifest names; null when there is none. */
export async function loadFarLayer(scene, store, opts = {}) {
  const far = store?.post?.far;
  if (!far) return null;
  try {
    const [header, buffer] = await Promise.all([store.fetchCityJson(far.header), store.fetchCityBin(far.bin)]);
    if (!header?.version?.startsWith('cph-far/')) return null;
    const bounds = new Map(store.ids.map((id) => [id, store.index.tiles[id].local]));
    return createFarLayer(scene, { header, buffer, bounds, ...opts });
  } catch (error) {
    console.info('[cph] no far layer:', error?.message || error);
    return null;
  }
}
