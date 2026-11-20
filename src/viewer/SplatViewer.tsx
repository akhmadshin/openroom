import { useEffect, useRef, useState } from 'react'
import * as THREE from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { SparkRenderer, SplatMesh } from '@sparkjsdev/spark'

import type { Room, SplatQuaternion } from '../rooms/types'
import { planarBasis, wishVelocity } from './basis'
import {
  FIXED_DT,
  MAX_FRAME_DT,
  createWalkSimulation,
  freeWalkSimulation,
  initRapier,
  stepWalk,
} from './physics'
import type { Feet, WalkSimulation } from './physics'
import { readSpawnPose, setRoomSpawn, yawFromPlanarForward } from './spawn'
import { cookCollisionTrimesh } from './trimesh'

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
const LOOK_SENSITIVITY = 0.002
const MAX_PITCH = (85 * Math.PI) / 180

type CollisionMesh = {
  mesh: THREE.Mesh
  material: THREE.Material | THREE.Material[]
}

export function SplatViewer({ room }: { room: Room }) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const eyeHeightRef = useRef(room.eyeHeight)
  const walkSpeedRef = useRef(room.walkSpeed)
  const [phase, setPhase] = useState<LoadPhase>({
    status: 'loading',
    loaded: 0,
    total: null,
  })
  const [collisionError, setCollisionError] = useState<string | null>(null)
  const [spawnWarning, setSpawnWarning] = useState<string | null>(null)
  const [collisionDebug, setCollisionDebug] = useState(false)
  const [walkReady, setWalkReady] = useState(false)
  const [pointerLocked, setPointerLocked] = useState(false)
  const quaternion = room.splatQuaternion
  const qx = quaternion?.[0]
  const qy = quaternion?.[1]
  const qz = quaternion?.[2]
  const qw = quaternion?.[3]

  eyeHeightRef.current = room.eyeHeight
  walkSpeedRef.current = room.walkSpeed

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
    let simulation: WalkSimulation | undefined
    let lastNow = performance.now()
    let accumulator = 0
    const held = new Set<string>()
    const look = new THREE.Vector3()
    const previousForward = { x: 0, y: 0, z: -1 }
    const currentFeet: Feet = { x: 0, y: 0, z: 0 }

    setCollisionError(null)
    setSpawnWarning(null)
    setCollisionDebug(false)
    setWalkReady(false)
    setPointerLocked(false)
    setRoomSpawn(null)

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code === 'KeyC') {
        if (event.repeat) return
        if (isTypingTarget(event.target)) return
        if (!collisionRoot || !debugMaterial) return
        debugOn = !debugOn
        applyCollisionDebug(collisionMeshes, debugMaterial, debugOn)
        setCollisionDebug(debugOn)
        return
      }
      if (!isMoveKey(event.code)) return
      if (isTypingTarget(event.target)) return
      if (document.pointerLockElement !== canvas) return
      event.preventDefault()
      held.add(event.code)
    }

    const onKeyUp = (event: KeyboardEvent) => {
      if (!isMoveKey(event.code)) return
      held.delete(event.code)
      if (document.pointerLockElement === canvas) event.preventDefault()
    }

    const onMouseMove = (event: MouseEvent) => {
      if (document.pointerLockElement !== canvas) return
      // Mouse right (movementX > 0) decreases yaw, turning local −Z toward +X.
      rig.rotation.y -= event.movementX * LOOK_SENSITIVITY
      // Positive camera.rotation.x looks up. Mouse down decreases pitch.
      camera.rotation.x = clamp(
        camera.rotation.x - event.movementY * LOOK_SENSITIVITY,
        -MAX_PITCH,
        MAX_PITCH,
      )
      camera.rotation.y = 0
      camera.rotation.z = 0
      rig.rotation.x = 0
      rig.rotation.z = 0
    }

    const onClick = () => {
      if (!simulation) return
      if (document.pointerLockElement === canvas) return
      const request: unknown = canvas.requestPointerLock()
      if (request instanceof Promise) {
        void request.catch(() => {})
      }
    }

    const onPointerLockChange = () => {
      if (stopped) return
      const locked = document.pointerLockElement === canvas
      if (!locked) held.clear()
      setPointerLocked(locked)
    }

    const stop = () => {
      stopped = true
      cancelAnimationFrame(frameId)
      observer?.disconnect()
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      document.removeEventListener('mousemove', onMouseMove)
      document.removeEventListener('pointerlockchange', onPointerLockChange)
      canvas.removeEventListener('click', onClick)
      if (document.pointerLockElement === canvas) document.exitPointerLock()
      if (simulation) {
        freeWalkSimulation(simulation)
        simulation = undefined
      }
      disposeCollision(collisionRoot, collisionMeshes, debugMaterial)
      collisionRoot = undefined
      collisionMeshes = []
      debugMaterial = undefined
      splat?.dispose()
      spark?.dispose()
      renderer?.dispose()
      setRoomSpawn(null)
    }

    const scene = new THREE.Scene()
    const rig = new THREE.Group()
    const camera = new THREE.PerspectiveCamera(70, 1, 0.05, 500)
    camera.position.set(0, eyeHeightRef.current, 0)
    camera.rotation.set(0, 0, 0)
    rig.add(camera)
    scene.add(rig)

    try {
      renderer = new THREE.WebGLRenderer({ canvas, antialias: true })
      renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
      renderer.setClearColor(BACKGROUND, 1)
      scene.background = new THREE.Color(BACKGROUND)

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
      window.addEventListener('keyup', onKeyUp)
      document.addEventListener('mousemove', onMouseMove)
      document.addEventListener('pointerlockchange', onPointerLockChange)
      canvas.addEventListener('click', onClick)

      const loop = (now: number) => {
        if (stopped) return
        frameId = requestAnimationFrame(loop)

        let frameDt = (now - lastNow) / 1000
        lastNow = now
        if (!Number.isFinite(frameDt) || frameDt < 0) frameDt = 0
        if (frameDt > MAX_FRAME_DT) frameDt = MAX_FRAME_DT

        const sim = simulation
        if (sim) {
          camera.position.set(0, eyeHeightRef.current, 0)
          const locked = document.pointerLockElement === canvas
          const axes = locked ? movementAxes(held) : { forward: 0, strafe: 0 }
          camera.getWorldDirection(look)
          const basis = planarBasis(
            { x: look.x, y: look.y, z: look.z },
            previousForward,
          )
          previousForward.x = basis.forward.x
          previousForward.y = 0
          previousForward.z = basis.forward.z
          const wish = wishVelocity(
            basis.forward,
            basis.right,
            axes.forward,
            axes.strafe,
            walkSpeedRef.current,
          )
          accumulator += frameDt
          while (accumulator >= FIXED_DT) {
            const next = stepWalk(sim, wish, FIXED_DT)
            currentFeet.x = next.x
            currentFeet.y = next.y
            currentFeet.z = next.z
            accumulator -= FIXED_DT
          }
          rig.position.set(currentFeet.x, currentFeet.y, currentFeet.z)
        }

        renderer?.render(scene, camera)
      }
      frameId = requestAnimationFrame(loop)

      const mesh = splat
      void mesh.initialized
        .then(() => {
          if (stopped) return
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
          const cooked = cookCollisionTrimesh(gltf.scene)
          if (!cooked) {
            setCollisionError(
              `Failed to load ${collisionUrl}. The collision mesh has no triangles.`,
            )
            return
          }
          void startWalk(cooked.vertices, cooked.indices, pose)
        },
        (error: unknown) => {
          if (stopped) return
          setCollisionError(collisionLoadError(error, collisionUrl))
        },
      )

      const startWalk = async (
        vertices: Float32Array,
        indices: Uint32Array,
        pose: { position: THREE.Vector3; direction: THREE.Vector3 },
      ) => {
        try {
          await initRapier()
        } catch (error) {
          if (stopped) return
          setCollisionError(collisionLoadError(error, collisionUrl))
          return
        }
        if (stopped) return
        let created: WalkSimulation
        try {
          created = createWalkSimulation(vertices, indices, pose.position)
        } catch (error) {
          setCollisionError(collisionLoadError(error, collisionUrl))
          return
        }
        currentFeet.x = pose.position.x
        currentFeet.y = pose.position.y
        currentFeet.z = pose.position.z
        rig.position.set(currentFeet.x, currentFeet.y, currentFeet.z)
        rig.rotation.set(0, yawFromPlanarForward(pose.direction), 0)
        camera.rotation.set(0, 0, 0)
        camera.position.set(0, eyeHeightRef.current, 0)
        rig.updateWorldMatrix(true, true)
        camera.getWorldDirection(look)
        const basis = planarBasis(
          { x: look.x, y: look.y, z: look.z },
          previousForward,
        )
        previousForward.x = basis.forward.x
        previousForward.y = 0
        previousForward.z = basis.forward.z
        accumulator = 0
        simulation = created
        setWalkReady(true)
      }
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
      {walkReady && !pointerLocked ? (
        <p
          data-testid="click-to-walk"
          className="pointer-events-none absolute inset-x-0 bottom-28 z-10 text-center text-lg text-white"
        >
          Click to walk
        </p>
      ) : null}
      {pointerLocked ? (
        <p
          data-testid="walk-hint"
          className="pointer-events-none absolute inset-x-0 bottom-10 z-10 text-center text-sm text-white"
        >
          WASD or arrows to walk. C toggles collision.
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

function movementAxes(held: ReadonlySet<string>): {
  forward: number
  strafe: number
} {
  let forward = 0
  let strafe = 0
  if (held.has('KeyW') || held.has('ArrowUp')) forward += 1
  if (held.has('KeyS') || held.has('ArrowDown')) forward -= 1
  if (held.has('KeyA') || held.has('ArrowLeft')) strafe -= 1
  if (held.has('KeyD') || held.has('ArrowRight')) strafe += 1
  return { forward, strafe }
}

function isMoveKey(code: string): boolean {
  return (
    code === 'KeyW' ||
    code === 'KeyA' ||
    code === 'KeyS' ||
    code === 'KeyD' ||
    code === 'ArrowUp' ||
    code === 'ArrowDown' ||
    code === 'ArrowLeft' ||
    code === 'ArrowRight'
  )
}

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min
  if (value > max) return max
  return value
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
