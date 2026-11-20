import * as THREE from 'three'

const SPAWN_NODE = 'spawn'

/**
 * One trimesh in world space from the collision scene's current matrices.
 * The spawn node and anything under it are left out. Triangle winding is
 * copied as stored.
 */
export function cookCollisionTrimesh(root: THREE.Object3D): {
  vertices: Float32Array
  indices: Uint32Array
} | null {
  root.updateWorldMatrix(true, true)
  const positions: number[] = []
  const indices: number[] = []
  const vertex = new THREE.Vector3()

  root.traverse((object) => {
    if (!(object instanceof THREE.Mesh)) return
    if (belongsToSpawn(object)) return
    const position = object.geometry.getAttribute('position')
    if (!position) return

    object.updateWorldMatrix(true, false)
    const matrix = object.matrixWorld
    const base = positions.length / 3
    for (let i = 0; i < position.count; i += 1) {
      vertex.fromBufferAttribute(position, i).applyMatrix4(matrix)
      positions.push(vertex.x, vertex.y, vertex.z)
    }

    const index = object.geometry.getIndex()
    if (index) {
      for (let i = 0; i + 2 < index.count; i += 3) {
        indices.push(
          index.getX(i) + base,
          index.getX(i + 1) + base,
          index.getX(i + 2) + base,
        )
      }
      return
    }
    for (let i = 0; i + 2 < position.count; i += 3) {
      indices.push(base + i, base + i + 1, base + i + 2)
    }
  })

  if (indices.length === 0) return null
  return {
    vertices: Float32Array.from(positions),
    indices: Uint32Array.from(indices),
  }
}

function belongsToSpawn(object: THREE.Object3D): boolean {
  let current: THREE.Object3D | null = object
  while (current) {
    if (current.name === SPAWN_NODE) return true
    current = current.parent
  }
  return false
}
