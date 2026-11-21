import { useEffect, useRef, useState } from 'react'
import * as THREE from 'three'
import { SparkRenderer, SplatMesh } from '@sparkjsdev/spark'

import type { Room, SplatPosition, SplatQuaternion } from '../rooms/types'
import { FlyCamera } from './flyCamera'
import { attachFlyControls } from './flyControls'
import { createSplatFrame } from './splatFrame'
import type { SplatFrame } from './splatFrame'
import {
  floorMinorEigenvalue,
  readSpzFlags,
  sparkMinPixelRadius,
  splatKernel,
} from './splatKernel'
import type { ViewerSettings } from './settingsStore'
import { ViewerSettingsPanel } from './ViewerSettings'
import {
  applyViewerSettings,
  clearViewerSettings,
  hasSavedSettings,
  loadViewerSettings,
  normalizeSettings,
  settingsFromRoom,
  writeViewerSettings,
} from './settingsStore'

type LoadPhase =
  | { status: 'loading'; loaded: number; total: number | null }
  | { status: 'ready' }
  | { status: 'error'; message: string }

const BACKGROUND = 0x000000
const MAX_FRAME_DT = 0.1
/** Top of Spark's useful range. The runtime default is sqrt(8). */
const MAX_STD_DEV = Math.sqrt(9)
/** Spark's own cap. A smaller framebuffer must not go below it. */
const PIXEL_RADIUS_FLOOR = 512

export function SplatViewer({ room }: { room: Room }) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const flyRef = useRef<FlyCamera | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settings, setSettings] = useState(() => loadViewerSettings(room))
  const settingsRef = useRef(settings)
  settingsRef.current = settings
  const [phase, setPhase] = useState<LoadPhase>({
    status: 'loading',
    loaded: 0,
    total: null,
  })
  const quaternion = room.splatQuaternion
  const catalogPosition = room.splatPosition
  const qx = quaternion?.[0]
  const qy = quaternion?.[1]
  const qz = quaternion?.[2]
  const qw = quaternion?.[3]
  const px = catalogPosition?.[0]
  const py = catalogPosition?.[1]
  const pz = catalogPosition?.[2]
  const spawn = room.spawn
  const eyeHeight = room.eyeHeight
  const spawnX = spawn?.position[0]
  const spawnY = spawn?.position[1]
  const spawnZ = spawn?.position[2]
  const spawnQx = spawn?.quaternion[0]
  const spawnQy = spawn?.quaternion[1]
  const spawnQz = spawn?.quaternion[2]
  const spawnQw = spawn?.quaternion[3]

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
    const splatPosition: SplatPosition | undefined =
      px === undefined || py === undefined || pz === undefined
        ? undefined
        : [px, py, pz]

    let stopped = false
    let frameId = 0
    let observer: ResizeObserver | undefined
    let renderer: THREE.WebGLRenderer | undefined
    let frame: SplatFrame | null = null
    let spark: SparkRenderer | undefined
    let splat: SplatMesh | undefined
    let controls: { dispose: () => void } | undefined
    let lastNow = performance.now()
    const headerAbort = new AbortController()

    const scene = new THREE.Scene()
    const camera = new THREE.PerspectiveCamera(90, 1, 0.05, 500)
    const fly = new FlyCamera()
    flyRef.current = fly
    applyViewerSettings(fly, settingsRef.current)
    const spawnQuaternion: SplatQuaternion | undefined =
      spawnX === undefined ||
      spawnY === undefined ||
      spawnZ === undefined ||
      spawnQx === undefined ||
      spawnQy === undefined ||
      spawnQz === undefined ||
      spawnQw === undefined
        ? undefined
        : [spawnQx, spawnQy, spawnQz, spawnQw]
    const keepEntry =
      hasSavedSettings(room.id) ||
      (spawnQuaternion !== undefined &&
        spawnX !== undefined &&
        spawnY !== undefined &&
        spawnZ !== undefined)
    scene.background = new THREE.Color(BACKGROUND)

    const stop = () => {
      stopped = true
      headerAbort.abort()
      if (flyRef.current === fly) flyRef.current = null
      cancelAnimationFrame(frameId)
      observer?.disconnect()
      controls?.dispose()
      splat?.dispose()
      spark?.dispose()
      frame?.dispose()
      renderer?.dispose()
    }

    try {
      renderer = new THREE.WebGLRenderer({ canvas, antialias: true })
      // Spark writes spherical-harmonic color to an sRGB canvas and skips the extra
      // linear encode when the output is already sRGB, so Three.js tone mapping does not regrade the splats.
      renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
      renderer.setClearColor(BACKGROUND, 1)
      // Settled SuperSplat composites into RGBA16F. Without the extension the
      // canvas draw below keeps the display values.
      frame = createSplatFrame(renderer)

      spark = new SparkRenderer({
        renderer,
        // Radial order matches SuperSplat's default Sort Mode. Spark measures
        // distance; the editor keys the squared distance. The order is the same.
        // Leave focalAdjustment at 1: Spark folds it into both the covariance
        // and the NDC scale, so 2 only shrinks splats that hit maxPixelRadius
        // and opens holes in nearby walls.
        // Classic 3DGS filter until the header says Mip-Splatting. Spark's default
        // blurAmount of 0.3 also scales opacity down, which a flags-0 file was not trained with.
        sortRadial: true,
        maxStdDev: MAX_STD_DEV,
        minPixelRadius: sparkMinPixelRadius(MAX_STD_DEV),
        ...splatKernel(0),
      })
      spark.material.vertexShader = floorMinorEigenvalue(
        spark.material.vertexShader,
      )
      spark.material.needsUpdate = true
      scene.add(spark)
      const sparkRenderer = spark
      if (frame) {
        // An offscreen target makes Spark linearize. SuperSplat blends the
        // gamma-encoded color in the float target, so keep the display values.
        const drawSplats = sparkRenderer.onBeforeRender.bind(sparkRenderer)
        sparkRenderer.onBeforeRender = (gl, roomScene, roomCamera) => {
          drawSplats(gl, roomScene, roomCamera)
          sparkRenderer.uniforms.encodeLinear.value = false
        }
      }
      void readSpzFlags(room.splat, headerAbort.signal)
        .then((flags) => {
          if (stopped) return
          const kernel = splatKernel(flags)
          sparkRenderer.blurAmount = kernel.blurAmount
          sparkRenderer.preBlurAmount = kernel.preBlurAmount
        })
        .catch(() => {
          // The probe failed or the view unmounted. The classic kernel stays.
        })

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
      if (splatPosition) {
        splat.position.set(splatPosition[0], splatPosition[1], splatPosition[2])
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
        // The bitmap is the canvas's intrinsic size. Without a CSS size it
        // draws at that many CSS pixels and spills past the 1440 column.
        gl.setSize(width, height, true)
        // A cap below the framebuffer cuts a large gaussian on a nearby wall.
        if (spark) {
          spark.maxPixelRadius = Math.max(
            PIXEL_RADIUS_FLOOR,
            Math.hypot(gl.domElement.width, gl.domElement.height),
          )
        }
      }

      observer = new ResizeObserver(resize)
      if (canvas.parentElement) observer.observe(canvas.parentElement)
      resize()

      const controlsBinding = attachFlyControls(canvas, camera, fly, () => {
        const next = { ...settingsRef.current, height: fly.position.y }
        settingsRef.current = next
        setSettings(next)
        writeViewerSettings(room.id, next)
      })
      controls = controlsBinding

      const draw = () => {
        const width = canvas.clientWidth
        const height = canvas.clientHeight
        fly.apply(camera, width, height)
        if (!renderer) return
        if (frame) frame.present(renderer, scene, camera)
        else renderer.render(scene, camera)
      }
      draw()

      const loop = (now: number) => {
        if (stopped) return
        frameId = requestAnimationFrame(loop)
        let frameDt = (now - lastNow) / 1000
        lastNow = now
        if (!Number.isFinite(frameDt) || frameDt < 0) frameDt = 0
        if (frameDt > MAX_FRAME_DT) frameDt = MAX_FRAME_DT
        controlsBinding.update(frameDt)
        draw()
      }
      frameId = requestAnimationFrame(loop)

      const mesh = splat
      void mesh.initialized
        .then(() => {
          if (stopped) return
          placeRoom(scene, mesh, fly, keepEntry)
          setPhase({ status: 'ready' })
        })
        .catch((error: unknown) => {
          if (stopped) return
          setPhase({
            status: 'error',
            message: errorText(error, 'Failed to load splat'),
          })
        })
    } catch (error) {
      setPhase({
        status: 'error',
        message: errorText(error, 'Failed to load splat'),
      })
    }

    return stop
  }, [
    room.id,
    room.splat,
    qx,
    qy,
    qz,
    qw,
    px,
    py,
    pz,
    eyeHeight,
    spawnX,
    spawnY,
    spawnZ,
    spawnQx,
    spawnQy,
    spawnQz,
    spawnQw,
  ])

  const changeSettings = (partial: Partial<ViewerSettings>) => {
    const next = normalizeSettings({ ...settingsRef.current, ...partial })
    settingsRef.current = next
    setSettings(next)
    writeViewerSettings(room.id, next)
    const fly = flyRef.current
    if (!fly) return
    if (partial.speed !== undefined) fly.setSpeed(next.speed)
    if (partial.fov !== undefined) fly.setFov(next.fov)
    if (partial.height !== undefined) fly.setHeight(next.height)
    if (
      partial.startX !== undefined ||
      partial.startY !== undefined ||
      partial.startZ !== undefined ||
      partial.pitch !== undefined ||
      partial.yaw !== undefined
    ) {
      fly.setEntry(next.startX, next.startY, next.startZ, next.pitch, next.yaw)
    }
  }

  const useCurrentView = () => {
    const fly = flyRef.current
    if (!fly) return
    changeSettings({
      height: fly.position.y,
      startX: fly.position.x,
      startY: fly.position.y,
      startZ: fly.position.z,
      pitch: fly.pitch,
      yaw: fly.yaw,
    })
  }

  const goToStart = () => {
    const fly = flyRef.current
    const current = settingsRef.current
    if (!fly) return
    fly.setEntry(
      current.startX,
      current.startY,
      current.startZ,
      current.pitch,
      current.yaw,
    )
    fly.goToEntry()
    changeSettings({ height: current.startY })
  }

  const resetRoom = () => {
    clearViewerSettings(room.id)
    const catalog = settingsFromRoom(room)
    settingsRef.current = catalog
    setSettings(catalog)
    const fly = flyRef.current
    if (fly) applyViewerSettings(fly, catalog)
  }

  return (
    <>
      <canvas
        ref={canvasRef}
        data-testid="viewer-canvas"
        className="absolute inset-0 block h-full w-full touch-none"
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
      {phase.status === 'ready' ? (
        <p
          data-testid="viewer-hint"
          className="pointer-events-none absolute inset-x-0 bottom-4 z-10 text-center text-sm text-white"
        >
          Drag to look. WASD flies. Shift faster, Ctrl slower. R resets.
        </p>
      ) : null}
      <button
        type="button"
        data-testid="viewer-settings-open"
        className="absolute top-4 right-4 z-20 rounded bg-black/50 px-3 py-1.5 text-sm text-white ring-1 ring-white/20 hover:bg-black/70"
        onClick={() => setSettingsOpen(true)}
      >
        Settings
      </button>
      <ViewerSettingsPanel
        open={settingsOpen}
        settings={settings}
        onChange={changeSettings}
        onUseView={useCurrentView}
        onGoToStart={goToStart}
        onReset={resetRoom}
        onClose={() => setSettingsOpen(false)}
      />
    </>
  )
}

function placeRoom(
  scene: THREE.Scene,
  splat: SplatMesh,
  fly: FlyCamera,
  enteredAtSpawn: boolean,
) {
  const center = new THREE.Vector3()
  let radius = 1
  try {
    scene.updateMatrixWorld(true)
    const box = splat.getBoundingBox(true).clone()
    box.applyMatrix4(splat.matrixWorld)
    if (!box.isEmpty()) {
      box.getCenter(center)
      const next = box.getSize(new THREE.Vector3()).length() * 0.5
      if (Number.isFinite(next) && next > 0) radius = next
    }
  } catch {
    radius = 1
  }
  fly.setBounds(center, radius)
  if (enteredAtSpawn) return
  fly.frame(center, radius)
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
