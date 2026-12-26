const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const { loadModule } = require('./helpers/module.cjs');

class Matrix4 { copy() { return this; } invert() { return this; } multiplyMatrices(_a, b) { this.offset = b.offset; return this; } }
class Vector3 {
  fromBufferAttribute(a, i) { [this.x, this.y, this.z] = a.array.slice(i * 3, i * 3 + 3); return this; }
  applyMatrix4(m) { this.x += m.offset; return this; }
}
class BufferGeometry { constructor() { this.attributes = {}; } setAttribute(n, a) { this.attributes[n] = a; } computeBoundingSphere() {} dispose() { this.disposed = true; } }
class Mesh { constructor(geometry, material) { Object.assign(this, { geometry, material, isMesh: true, visible: true, castShadow: false, userData: {}, layers: { set: (n) => { this.layer = n; } } }); } }
class MeshBasicNodeMaterial { constructor(p) { Object.assign(this, p); } dispose() {} }
const { createIdleShadow, withinRange } = loadModule(readFileSync(join(__dirname, '../js/idle-props.js'), 'utf8'), {
  imports: {
    'three/webgpu': { Matrix4, Vector3, BufferGeometry, Mesh, MeshBasicNodeMaterial, Float32BufferAttribute: class { constructor(array) { this.array = array; } } },
    './scene-culling.js': { SHADOW_PROXY_LAYER: 3 }
  },
  filename: 'idle-props.js'
});

function vehicle() {
  const children = [];
  const root = {
    visible: true, matrixWorld: { offset: 0 }, children, updateMatrixWorld() {},
    traverse(fn) { [...children].forEach(fn); },
    add(o) { o.parent = root; children.push(o); }, remove(o) { children.splice(children.indexOf(o), 1); }
  };
  const part = (offset, side, transparent = false) => {
    const m = new Mesh({ index: null, attributes: { position: { count: 3, array: [0, 0, 0, 1, 0, 0, 0, 1, 0] } }, drawRange: { start: 0, count: Infinity } }, { side, shadowSide: null, transparent });
    Object.assign(m, { castShadow: true, matrixWorld: { offset } });
    root.add(m);
    return m;
  };
  return { root, part };
}

test('a parked vehicle casts one merged shadow per side and its parts cast again when it is used', () => {
  const { root, part } = vehicle();
  const parts = [part(0, 0), part(5, 0), part(9, 2)];
  const glass = part(1, 0, true);
  const shadow = createIdleShadow(root);
  shadow.update(0.5, true);
  assert.equal(shadow.baked, false, 'waits for the pose to settle');
  shadow.update(0.6, true);
  const proxies = root.children.filter((o) => o.userData.shadowProxy);
  assert.equal(proxies.length, 2);
  assert.ok(proxies.every((p) => p.castShadow && p.layer === 3));
  assert.deepEqual([...proxies[0].geometry.attributes.position.array], [0, 0, 0, 1, 0, 0, 0, 1, 0, 5, 0, 0, 6, 0, 0, 5, 1, 0]);
  assert.ok(parts.every((p) => !p.castShadow));
  assert.equal(glass.castShadow, true, 'a part the silhouette leaves out keeps its own shadow');
  shadow.update(0.016, false);
  assert.ok(parts.every((p) => p.castShadow));
  assert.equal(root.children.some((o) => o.userData.shadowProxy), false);
  assert.equal(proxies[0].geometry.disposed, true);
});

test('range is measured on the ground', () => {
  assert.equal(withinRange({ x: 0, z: 0 }, { x: 1500, y: 9000, z: 0 }), true);
  assert.equal(withinRange({ x: 0, z: 0 }, { x: 2001, z: 0 }), false);
});
