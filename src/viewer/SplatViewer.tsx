import { useEffect, useRef, useState } from 'react'
import * as THREE from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { SparkRenderer, SplatMesh } from '@sparkjsdev/spark'

import type { Room, SplatQuaternion } from '../rooms/types'
import { readSpawnPose, setRoomSpawn } from './spawn'

type LoadPhase =
  | { status: 'loading'; loaded: number; total: number | null }
  | { status: 'ready' }
  | { status: 'error'; message: string }

const BACKGROUND = 0x111111
const SPAWN_NODE = 'spawn'
const COLLISION_COLOR = 0x3dff9a
// Splats are transparent and draw after opaque meshes. The debug wireframe
// joins that pass so the lines stay visible over the room.
const COLLISION_RENDER_ORDER = 1

type CollisionMesh = {
  mesh: THREE.Mesh
  material: THREE.Material | THREE.Material[]
}

export function SplatViewer({ room }: { room: Room }) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [phase, setPhase] = useState<LoadPhase>({
    status: 'loading',
    loaded: 0,
    total: null,
  })
  const [collisionError, setCollisionError] = useState<string | null>(null)
  const [spawnWarning, setSpawnWarning] = useState<string | null>(null)
  const [collisionDebug, setCollisionDebug] = useState(false)
  const quaternion = room.splatQuaternion
  const qx = quaternion?.[0]
  const qy = quaternion?.[1]
  const qz = quaternion?.[2]
  const qw = quaternion?.[3]

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return

    const splatQuaternion: SplatQuaternion | undefined =
      qx === undefined ||
      qy === undefined ||
      qz === undefined ||
      qw === undefined
        ? undefined
        : [qx, qy, qz, qw]
    const collisionUrl = room.collision

    let stopped = false
    let frameId = 0
    let observer: ResizeObserver | undefined
    let renderer: THREE.WebGLRenderer | undefined
    let spark: SparkRenderer | undefined
    let splat: SplatMesh | undefined
    let collisionRoot: THREE.Object3D | undefined
    let collisionMeshes: CollisionMesh[] = []
    let debugMaterial: THREE.MeshBasicMaterial | undefined
    let debugOn = false

    setCollisionError(null)
    setSpawnWarning(null)
    setCollisionDebug(false)
    setRoomSpawn(null)

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code !== 'KeyC' || event.repeat) return
      if (isTypingTarget(event.target)) return
      if (!collisionRoot || !debugMaterial) return
      debugOn = !debugOn
      applyCollisionDebug(collisionMeshes, debugMaterial, debugOn)
      setCollisionDebug(debugOn)
    }

    const stop = () => {
      stopped = true
      cancelAnimationFrame(frameId)
      observer?.disconnect()
      window.removeEventListener('keydown', onKeyDown)
      disposeCollision(collisionRoot, collisionMeshes, debugMaterial)
      collisionRoot = undefined
      collisionMeshes = []
      debugMaterial = undefined
      splat?.dispose()
      spark?.dispose()
      renderer?.dispose()
      setRoomSpawn(null)
    }

    try {
      renderer = new THREE.WebGLRenderer({ canvas, antialias: true })
      renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
      renderer.setClearColor(BACKGROUND, 1)

      const scene = new THREE.Scene()
      scene.background = new THREE.Color(BACKGROUND)

      const camera = new THREE.PerspectiveCamera(70, 1, 0.05, 500)

      spark = new SparkRenderer({ renderer })
      scene.add(spark)

      splat = new SplatMesh({
        url: room.splat,
        raycastable: false,
        onProgress(event) {
          if (stopped) return
          const total =
            event.lengthComputable && event.total > 0 ? event.total : null
          setPhase({ status: 'loading', loaded: event.loaded, total })
        },
      })
      if (splatQuaternion) {
        splat.quaternion.set(
          splatQuaternion[0],
          splatQuaternion[1],
          splatQuaternion[2],
          splatQuaternion[3],
        )
      }
      scene.add(splat)

      debugMaterial = new THREE.MeshBasicMaterial({
        color: COLLISION_COLOR,
        wireframe: true,
        side: THREE.DoubleSide,
        depthTest: true,
        depthWrite: false,
        transparent: true,
        opacity: 1,
      })

      const resize = () => {
        const parent = canvas.parentElement
        const gl = renderer
        if (!parent || !gl) return
        const width = parent.clientWidth
        const height = parent.clientHeight
        if (width === 0 || height === 0) return
        gl.setPixelRatio(Math.min(window.devicePixelRatio, 2))
        gl.setSize(width, height, false)
        camera.aspect = width / height
        camera.updateProjectionMatrix()
      }

      observer = new ResizeObserver(resize)
      if (canvas.parentElement) observer.observe(canvas.parentElement)
      resize()

      window.addEventListener('keydown', onKeyDown)

      const loop = () => {
        if (stopped) return
        frameId = requestAnimationFrame(loop)
        renderer?.render(scene, camera)
      }
      frameId = requestAnimationFrame(loop)

      const mesh = splat
      void mesh.initialized
        .then(() => {
          if (stopped) return
          frameCamera(camera, worldBoundingBox(mesh))
          setPhase({ status: 'ready' })
        })
        .catch((error: unknown) => {
          if (stopped) return
          setPhase({
            status: 'error',
            message: errorText(error, 'Failed to load splat'),
          })
        })

      const loader = new GLTFLoader()
      void loader.loadAsync(collisionUrl).then(
        (gltf) => {
          if (stopped) {
            disposeCollision(
              gltf.scene,
              collectCollisionMeshes(gltf.scene),
              undefined,
            )
            return
          }
          // Shared meters, Y-up, and origin. Do not rotate or scale the GLB.
          // splatQuaternion stays on the splat object only.
          collisionMeshes = collectCollisionMeshes(gltf.scene)
          collisionRoot = gltf.scene
          scene.add(gltf.scene)
          gltf.scene.updateWorldMatrix(true, true)
          const spawn = gltf.scene.getObjectByName(SPAWN_NODE)
          if (!spawn) {
            setRoomSpawn(null)
            const warning = `Missing node "${SPAWN_NODE}" in ${collisionUrl}`
            console.warn(warning)
            setSpawnWarning(warning)
            return
          }
          const pose = readSpawnPose(spawn)
          setRoomSpawn(pose)
          const position = pose.position
          const direction = pose.direction
          console.log(
            `spawn position ${position.x} ${position.y} ${position.z} direction ${direction.x} ${direction.y} ${direction.z}`,
          )
        },
        (error: unknown) => {
          if (stopped) return
          setCollisionError(collisionLoadError(error, collisionUrl))
        },
      )
    } catch (error) {
      setPhase({
        status: 'error',
        message: errorText(error, 'Failed to load splat'),
      })
    }

    return stop
  }, [room.splat, room.collision, qx, qy, qz, qw])

  return (
    <>
      <canvas
        ref={canvasRef}
        data-testid="viewer-canvas"
        className="absolute inset-0 block"
      />
      {phase.status === 'loading' ? (
        <p
          data-testid="viewer-loading"
          className="pointer-events-none absolute inset-x-0 top-1/2 -translate-y-1/2 text-center text-lg text-white"
        >
          {loadingText(phase.loaded, phase.total)}
        </p>
      ) : null}
      {phase.status === 'error' ? (
        <p
          role="alert"
          data-testid="viewer-error"
          className="absolute inset-x-0 top-1/2 -translate-y-1/2 px-8 text-center text-lg text-white"
        >
          {phase.message} {room.splat}
        </p>
      ) : null}
      {collisionError ? (
        <p
          role="alert"
          data-testid="collision-error"
          className="pointer-events-none absolute inset-x-0 bottom-16 z-10 bg-black/75 px-8 py-2 text-center text-lg text-white"
        >
          {collisionError}
        </p>
      ) : null}
      {spawnWarning ? (
        <p
          role="status"
          data-testid="spawn-warning"
          className="pointer-events-none absolute inset-x-0 bottom-16 z-10 bg-black/75 px-8 py-2 text-center text-sm text-amber-200"
        >
          {spawnWarning}
        </p>
      ) : null}
      {collisionDebug ? (
        <p
          data-testid="collision-label"
          className="pointer-events-none absolute bottom-4 left-4 z-10 text-sm text-[#3dff9a]"
        >
          collision
        </p>
      ) : null}
    </>
  )
}

function isTypingTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement
  )
}

function collectCollisionMeshes(root: THREE.Object3D): CollisionMesh[] {
  const meshes: CollisionMesh[] = []
  root.traverse((object) => {
    if (!(object instanceof THREE.Mesh)) return
    object.visible = false
    object.renderOrder = COLLISION_RENDER_ORDER
    meshes.push({ mesh: object, material: object.material })
  })
  return meshes
}

function applyCollisionDebug(
  meshes: CollisionMesh[],
  material: THREE.Material,
  on: boolean,
) {
  for (const entry of meshes) {
    entry.mesh.material = on ? material : entry.material
    entry.mesh.visible = on
  }
}

function disposeCollision(
  root: THREE.Object3D | undefined,
  meshes: CollisionMesh[],
  debugMaterial: THREE.Material | undefined,
) {
  root?.removeFromParent()
  const geometries = new Set<THREE.BufferGeometry>()
  const materials = new Set<THREE.Material>()
  for (const entry of meshes) {
    geometries.add(entry.mesh.geometry)
    const owned = Array.isArray(entry.material)
      ? entry.material
      : [entry.material]
    for (const material of owned) materials.add(material)
  }
  for (const geometry of geometries) geometry.dispose()
  for (const material of materials) material.dispose()
  debugMaterial?.dispose()
}

function collisionLoadError(error: unknown, url: string): string {
  const detail = errorText(error, 'Could not load the collision mesh')
  if (detail.includes(url)) return detail
  return `Failed to load ${url}. ${detail}`
}

function loadingText(loaded: number, total: number | null): string {
  if (total !== null && total > 0) {
    const percent = Math.min(100, Math.round((loaded / total) * 100))
    return `Loading ${percent}%`
  }
  if (loaded > 0) return `Loading ${loaded} bytes`
  return 'Loading…'
}

function errorText(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message
  if (typeof error === 'string' && error) return error
  if (
    typeof error === 'object' &&
    error !== null &&
    'message' in error &&
    typeof error.message === 'string' &&
    error.message
  ) {
    return error.message
  }
  return fallback
}

/**
 * `getBoundingBox()` is in splat-local space. The camera frames the box after
 * `splatQuaternion`, in world space.
 */
function worldBoundingBox(splat: SplatMesh): THREE.Box3 {
  const box = splat.getBoundingBox()
  if (!hasFiniteBounds(box)) return box
  splat.updateWorldMatrix(true, false)
  return box.applyMatrix4(splat.matrixWorld)
}

function frameCamera(camera: THREE.PerspectiveCamera, box: THREE.Box3) {
  if (!hasFiniteBounds(box)) {
    camera.position.set(0, 1.6, 3)
    camera.lookAt(0, 0, 0)
    camera.updateProjectionMatrix()
    return
  }

  const center = box.getCenter(new THREE.Vector3())
  const size = box.getSize(new THREE.Vector3())
  const halfFov = THREE.MathUtils.degToRad(camera.fov * 0.5)
  // Pull back along world +Z until the near face fits the vertical fov and
  // sits at least `near` outside the box, so the near plane does not clip it.
  const fitDistance = (size.y * 0.5) / Math.tan(halfFov)
  const gap = Math.max(fitDistance, camera.near)
  camera.position.set(center.x, center.y, center.z + size.z * 0.5 + gap)
  camera.lookAt(center)
  camera.updateProjectionMatrix()
}

function hasFiniteBounds(box: THREE.Box3): boolean {
  return (
    !box.isEmpty() &&
    Number.isFinite(box.min.x) &&
    Number.isFinite(box.min.y) &&
    Number.isFinite(box.min.z) &&
    Number.isFinite(box.max.x) &&
    Number.isFinite(box.max.y) &&
    Number.isFinite(box.max.z)
  )
}
