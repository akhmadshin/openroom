import * as THREE from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'

import { createWallBlock } from './collisionBlock'

/**
 * Spark draws in the transparent pass at group order 0 and does not write
 * depth. This group is sorted after that pass.
 */
const GROUP_ORDER = 1

export type CollisionView = {
  root: THREE.Group
  /** Keep a world position out of these meshes. Y is unchanged. */
  block: (next: THREE.Vector3, previous: THREE.Vector3) => void
  /** Green wireframe. Off until the page URL has a `debug` query. */
  setLinesVisible: (visible: boolean) => void
  dispose: () => void
}

export function loadCollisionView(url: string): Promise<CollisionView> {
  const loader = new GLTFLoader()
  return loader.loadAsync(url).then((gltf) => presentCollision(gltf.scene))
}

/**
 * Draw the collider. Each mesh keeps the transform stored on its GLB node.
 * The caller applies the shared room frame to the returned root, the same
 * quaternion and translation as the splat. Empty nodes such as spawn are
 * skipped.
 *
 * A filled depth pass runs after the splats, biased slightly away from the
 * camera, and the wireframe is tested against it. Lines stay on the nearest
 * surface instead of covering the far walls. Splats have already written
 * their color, so the lines do not hide the room. Both passes start hidden.
 * The fly camera still stops against these wire meshes, after the caller
 * has put the room frame on the root.
 */
export function presentCollision(source: THREE.Object3D): CollisionView {
  source.updateMatrixWorld(true)
  const meshes: THREE.Mesh[] = []
  source.traverse((node) => {
    if (node instanceof THREE.Mesh) meshes.push(node)
  })
  if (meshes.length === 0) {
    throw new Error('Collision file has no mesh')
  }

  const depthMaterial = new THREE.MeshBasicMaterial({
    colorWrite: false,
    depthWrite: true,
    depthTest: true,
    side: THREE.DoubleSide,
    transparent: true,
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 4,
  })
  const wireMaterial = new THREE.MeshBasicMaterial({
    color: 0x00ff00,
    wireframe: true,
    side: THREE.DoubleSide,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    toneMapped: false,
  })

  const root = new THREE.Group()
  root.name = 'collision'
  root.renderOrder = GROUP_ORDER

  const geometries: THREE.BufferGeometry[] = []
  const seenMaterials = new Set<THREE.Material>()
  const wires: THREE.Mesh[] = []
  const drawings: THREE.Mesh[] = []

  for (const sourceMesh of meshes) {
    geometries.push(sourceMesh.geometry)
    collectMaterials(sourceMesh.material, seenMaterials)
    const world = sourceMesh.matrixWorld.clone()
    const depthMesh = new THREE.Mesh(sourceMesh.geometry, depthMaterial)
    const wireMesh = new THREE.Mesh(sourceMesh.geometry, wireMaterial)
    depthMesh.name = `${sourceMesh.name} depth`
    wireMesh.name = sourceMesh.name
    depthMesh.renderOrder = 0
    wireMesh.renderOrder = 1
    wires.push(wireMesh)
    for (const mesh of [depthMesh, wireMesh]) {
      mesh.visible = false
      drawings.push(mesh)
      root.add(mesh)
      mesh.matrix.copy(world)
      mesh.matrix.decompose(mesh.position, mesh.quaternion, mesh.scale)
    }
  }

  for (const material of seenMaterials) material.dispose()
  const walls = createWallBlock(wires)

  let disposed = false
  return {
    root,
    block: walls.block,
    setLinesVisible(visible: boolean) {
      for (const mesh of drawings) mesh.visible = visible
    },
    dispose() {
      if (disposed) return
      disposed = true
      walls.dispose()
      root.removeFromParent()
      for (const geometry of new Set(geometries)) geometry.dispose()
      depthMaterial.dispose()
      wireMaterial.dispose()
    },
  }
}

function collectMaterials(
  material: THREE.Material | THREE.Material[],
  into: Set<THREE.Material>,
) {
  if (Array.isArray(material)) {
    for (const entry of material) into.add(entry)
    return
  }
  into.add(material)
}
