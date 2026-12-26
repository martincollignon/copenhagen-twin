import * as THREE from 'three/webgpu';
import { SHADOW_PROXY_LAYER } from './scene-culling.js';

// js/idle-props.js
// What the player's parked vehicles and the GoBoat pier cost while nobody uses them. A parked bike is some fifty meshes: every one is a
// draw in each shadow cascade, although a shadow only needs the silhouette.

/** Beyond this an unused boat or the pier is a few pixels (the limit js/scene-culling.js uses for props). */
export const IDLE_PROP_RANGE = 2000;
const SETTLE_SECONDS = 1; // the pose is baked once the vehicle has been left alone this long

const _toRoot = new THREE.Matrix4();
const _m = new THREE.Matrix4();
const _v = new THREE.Vector3();

export function withinRange(position, camera, range = IDLE_PROP_RANGE) {
  return Math.hypot(position.x - camera.x, position.z - camera.z) <= range;
}

function visibleBelow(o, root) {
  for (let p = o; p && p !== root; p = p.parent) if (!p.visible) return false;
  return true;
}

function castersOf(root) {
  const out = [];
  root.traverse((o) => {
    if (!o.isMesh || !o.castShadow || o.isInstancedMesh || o.isSkinnedMesh || Array.isArray(o.material) || o.userData.shadowProxy) return;
    const m = o.material;
    if (m.transparent || m.alphaTest > 0 || m.positionNode || m.castShadowPositionNode || m.maskNode || !visibleBelow(o, root)) return;
    out.push(o);
  });
  return out;
}

/** World-independent triangle soup of the casters, in the root's frame, per shadow side. */
export function silhouettes(root, casters) {
  root.updateMatrixWorld(true);
  _toRoot.copy(root.matrixWorld).invert();
  const sides = new Map();
  for (const o of casters) {
    const key = `${o.material.side},${o.material.shadowSide}`;
    let entry = sides.get(key);
    if (!entry) sides.set(key, (entry = { material: o.material, positions: [] }));
    const { index, attributes: { position }, drawRange } = o.geometry;
    const end = Math.min(index ? index.count : position.count, drawRange.start + drawRange.count);
    _m.multiplyMatrices(_toRoot, o.matrixWorld);
    for (let i = drawRange.start; i < end; i++) {
      _v.fromBufferAttribute(position, index ? index.getX(i) : i).applyMatrix4(_m);
      entry.positions.push(_v.x, _v.y, _v.z);
    }
  }
  return [...sides.values()];
}

/**
 * Stands one position-only mesh in for the shadow casters of a vehicle while it is parked. update(dt, idle) runs every frame; the
 * originals cast again the moment the vehicle is used.
 */
export function createIdleShadow(root) {
  let idleFor = 0;
  let baked = null; // { casters, proxies }
  function release() {
    if (!baked) return;
    for (const o of baked.casters) o.castShadow = true;
    for (const p of baked.proxies) { root.remove(p); p.geometry.dispose(); p.material.dispose(); }
    baked = null;
  }
  function bake() {
    const casters = castersOf(root);
    const proxies = silhouettes(root, casters).map(({ material, positions }) => {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      geometry.computeBoundingSphere();
      const m = new THREE.MeshBasicNodeMaterial({ side: material.side, color: 0x000000 });
      m.shadowSide = material.shadowSide;
      const mesh = new THREE.Mesh(geometry, m);
      mesh.name = 'IdleShadow';
      mesh.layers.set(SHADOW_PROXY_LAYER); // only the shadow cascade cameras see it
      mesh.castShadow = true;
      mesh.userData.shadowProxy = true;
      mesh.raycast = () => {};
      root.add(mesh);
      return mesh;
    });
    for (const o of casters) o.castShadow = false;
    baked = { casters, proxies };
  }
  return {
    get baked() { return !!baked; },
    update(dt, idle) {
      if (!idle) { idleFor = 0; release(); return; }
      idleFor += dt;
      if (!baked && idleFor >= SETTLE_SECONDS) bake();
    },
    dispose: release
  };
}
