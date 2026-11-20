import { useEffect, useRef, useState } from 'react'
import * as THREE from 'three'
import { SparkRenderer, SplatMesh } from '@sparkjsdev/spark'

import type { Room, SplatQuaternion } from '../rooms/types'

type LoadPhase =
  | { status: 'loading'; loaded: number; total: number | null }
  | { status: 'ready' }
  | { status: 'error'; message: string }

const BACKGROUND = 0x111111

export function SplatViewer({ room }: { room: Room }) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [phase, setPhase] = useState<LoadPhase>({
    status: 'loading',
    loaded: 0,
    total: null,
  })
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

    let stopped = false
    let frameId = 0
    let observer: ResizeObserver | undefined
    let renderer: THREE.WebGLRenderer | undefined
    let spark: SparkRenderer | undefined
    let splat: SplatMesh | undefined

    const stop = () => {
      stopped = true
      cancelAnimationFrame(frameId)
      observer?.disconnect()
      splat?.dispose()
      spark?.dispose()
      renderer?.dispose()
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
          setPhase({ status: 'error', message: errorText(error) })
        })
    } catch (error) {
      setPhase({ status: 'error', message: errorText(error) })
    }

    return stop
  }, [room.splat, qx, qy, qz, qw])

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
    </>
  )
}

function loadingText(loaded: number, total: number | null): string {
  if (total !== null && total > 0) {
    const percent = Math.min(100, Math.round((loaded / total) * 100))
    return `Loading ${percent}%`
  }
  if (loaded > 0) return `Loading ${loaded} bytes`
  return 'Loading…'
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  if (
    typeof error === 'object' &&
    error !== null &&
    'message' in error &&
    typeof error.message === 'string'
  ) {
    return error.message
  }
  return 'Failed to load splat'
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
