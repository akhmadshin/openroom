import * as THREE from 'three'
import { MeshBVH } from 'three-mesh-bvh'

/** Meters. A person-sized gap; the old walk capsule used the same radius. */
const RADIUS = 0.3
/** Extra gap so the next frame's step does not sit exactly on the surface. */
const SKIN = 0.02
/** Shorter than the radius, so one step cannot cross a wall. */
const STEP = 0.12
/**
 * Sample heights below the eye. The lowest sphere stays about 0.2 m above
 * the feet, so a flat floor is outside the radius.
 */
const BELOW_EYE = [0, 0.55, 1.1]
/**
 * World height of a lip the body can cross. The balcony threshold is a
 * shell of triangles that top out near 0.65 m; a triangle that stays under
 * this is a step, not a wall. Taller faces still stop the camera.
 */
const STEP_TOP = 0.7

const _local = new THREE.Vector3()
const _closest = new THREE.Vector3()
const _scratch = new THREE.Vector3()
const _hitPoint = new THREE.Vector3()
const _inverse = new THREE.Matrix4()
const _world = new THREE.Matrix4()

type Hull = {
  mesh: THREE.Mesh
  bvh: MeshBVH
}

/**
 * Stop horizontal flight against the same meshes the viewer draws.
 * Y is left alone. A contact whose separation is more vertical than
 * horizontal is a floor or ceiling and does not shove the camera.
 */
export function createWallBlock(meshes: readonly THREE.Mesh[]) {
  const hulls: Hull[] = []
  const built = new Map<THREE.BufferGeometry, MeshBVH>()
  for (const mesh of meshes) {
    let bvh = built.get(mesh.geometry)
    if (!bvh) {
      bvh = new MeshBVH(mesh.geometry)
      built.set(mesh.geometry, bvh)
    }
    hulls.push({ mesh, bvh })
  }

  const block = (next: THREE.Vector3, previous: THREE.Vector3) => {
    const eyeY = next.y
    let x = previous.x
    let z = previous.z
    const freed = pushOut(hulls, x, eyeY, z)
    x = freed.x
    z = freed.z
    const dx = next.x - previous.x
    const dz = next.z - previous.z
    const distance = Math.hypot(dx, dz)
    const steps = Math.max(1, Math.ceil(distance / STEP))
    const sx = dx / steps
    const sz = dz / steps
    for (let step = 0; step < steps; step += 1) {
      x += sx
      z += sz
      const pushed = pushOut(hulls, x, eyeY, z)
      x = pushed.x
      z = pushed.z
    }
    next.x = x
    next.z = z
  }

  return {
    block,
    dispose() {
      hulls.length = 0
    },
  }
}

function pushOut(
  hulls: readonly Hull[],
  x: number,
  eyeY: number,
  z: number,
): { x: number; z: number } {
  let px = x
  let pz = z
  for (let iteration = 0; iteration < 4; iteration += 1) {
    let best = 0
    let ox = 0
    let oz = 0
    for (const below of BELOW_EYE) {
      const sy = eyeY - below
      for (const hull of hulls) {
        const hit = closest(hull, px, sy, pz)
        if (!hit) continue
        const hx = px - hit.x
        const hy = sy - hit.y
        const hz = pz - hit.z
        const dist = Math.hypot(hx, hy, hz)
        if (dist >= RADIUS || dist < 1e-8) continue
        const nx = hx / dist
        const ny = hy / dist
        const nz = hz / dist
        const horizontal = nx * nx + nz * nz
        if (horizontal < ny * ny) continue
        const slope = Math.sqrt(horizontal)
        const push = (RADIUS + SKIN - dist) / slope
        if (push > best) {
          best = push
          ox = (nx / slope) * push
          oz = (nz / slope) * push
        }
      }
    }
    if (best <= 0) break
    px += ox
    pz += oz
  }
  return { x: px, z: pz }
}

function closest(
  hull: Hull,
  x: number,
  y: number,
  z: number,
): { x: number; y: number; z: number } | null {
  hull.mesh.updateWorldMatrix(true, false)
  _world.copy(hull.mesh.matrixWorld)
  _inverse.copy(_world).invert()
  _local.set(x, y, z).applyMatrix4(_inverse)
  let best = RADIUS
  let hit = false
  hull.bvh.shapecast({
    intersectsBounds: (box) => box.distanceToPoint(_local) <= best,
    intersectsTriangle: (tri) => {
      // A lip whose highest vertex is below STEP_TOP is a threshold.
      const top = Math.max(tri.a.y, tri.b.y, tri.c.y)
      if (top < STEP_TOP) return
      tri.closestPointToPoint(_local, _scratch)
      const dist = _local.distanceTo(_scratch)
      if (dist < best) {
        best = dist
        _closest.copy(_scratch)
        hit = true
      }
    },
  })
  if (!hit) return null
  _hitPoint.copy(_closest).applyMatrix4(_world)
  return { x: _hitPoint.x, y: _hitPoint.y, z: _hitPoint.z }
}
