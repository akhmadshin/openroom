import { useCallback, useEffect, useRef, useState } from 'react'
import * as THREE from 'three'
import { fromHalf, SparkRenderer, SplatMesh } from '@sparkjsdev/spark'

import type { Room, SplatPosition, SplatQuaternion } from '../rooms/types'
import { FlyCamera } from './flyCamera'
import { attachFlyControls } from './flyControls'
import { createSplatFrame, probeViewerGL } from './splatFrame'
import type { SplatFrame } from './splatFrame'
import {
  floorMinorEigenvalue,
  readSpzFlags,
  reloadSplatBytes,
  sparkMinPixelRadius,
  splatKernel,
} from './splatKernel'
import type { ViewerSettings } from './settingsStore'
import { ViewerSettingsPanel } from './ViewerSettings'
import type { CollisionView } from './collisionView'
import { loadCollisionView } from './collisionView'
import { applyRoomFrame } from './roomFrame'
import { loadSkybox } from './skybox'
import type { Skybox } from './skybox'
import {
  applyViewerSettings,
  clearViewerSettings,
  hasSavedSettings,
  loadViewerSettings,
  normalizeSettings,
  settingsFromRoom,
  writeViewerSettings,
} from './settingsStore'
import { mountViewerPerf } from './viewerPerf'
import type { ViewerPerf } from './viewerPerf'

type LoadPhase =
  | { status: 'loading'; loaded: number; total: number | null }
  | { status: 'ready' }
  | { status: 'error'; message: string }

const BACKGROUND = 0x000000
const MAX_FRAME_DT = 0.1
/** Spark's default is 0, which readback-sorts on every view change. */
const MIN_SORT_INTERVAL_MS = 32
/**
 * A software sort reads every splat depth back to the CPU. At 32 ms that
 * lands on every movement frame once a frame itself takes longer. Half a
 * second is the fastest a moving software view re-sorts. The first sort
 * still runs immediately, because Spark treats a zero last-sort time as due.
 */
const SOFTWARE_SORT_INTERVAL_MS = 500
/**
 * Spark sorts after the file is ready, and the canvas stays black until
 * that result is drawn. Keep framing until the first splats appear.
 */
const FIRST_SORT_MS = 8000
/**
 * Clip radius when a catalog spawn exists. Far is still at least 500 m.
 * Scanning every gaussian only to size that sphere is skipped.
 */
const SPAWN_CLIP_RADIUS = 25
/** Top of Spark's useful range. The runtime default is sqrt(8). */
const MAX_STD_DEV = Math.sqrt(9)
/**
 * Bottom of the range Spark still calls acceptable. Quad area scales with
 * this squared. A settled software frame uses MAX_STD_DEV instead.
 */
const SOFTWARE_MAX_STD_DEV = Math.sqrt(4)
/** Spark's own cap. A smaller framebuffer must not go below it. */
const PIXEL_RADIUS_FLOOR = 512
const HARDWARE_PIXEL_RATIO = 2
const SOFTWARE_PIXEL_RATIO = 1
/**
 * Long side of a software frame while the camera is moving. 240 px still
 * shows the room; the full window is drawn once the view settles. The side
 * shrinks when a frame runs long and grows when a frame is quick. It does
 * not climb back to the window.
 */
const MOVE_SIDE_START = 240
const MOVE_SIDE_MIN = 200
const MOVE_SIDE_MAX = 320
const MOVE_SLOW_MS = 200
const MOVE_FAST_MS = 110

/** Pixel ratio that keeps the long side at `side` without passing the settled ratio. */
function movingPixelRatio(
  cssLong: number,
  side: number,
  fullRatio: number,
): number {
  if (!(cssLong > side) || !(fullRatio > 0)) return fullRatio
  return Math.min(fullRatio, side / cssLong)
}

function adaptMoveSide(side: number, frameMs: number, cssLong: number): number {
  if (frameMs > MOVE_SLOW_MS) {
    return Math.max(MOVE_SIDE_MIN, Math.floor(side * 0.85))
  }
  if (frameMs < MOVE_FAST_MS) {
    const cap = Math.min(cssLong, MOVE_SIDE_MAX)
    return Math.min(cap, Math.floor(side * 1.12))
  }
  return side
}

function pageHasDebugQuery() {
  return new URLSearchParams(window.location.search).has('debug')
}

export function SplatViewer({ room }: { room: Room }) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const flyRef = useRef<FlyCamera | null>(null)
  const wakeRef = useRef<(() => void) | null>(null)
  const [debug] = useState(pageHasDebugQuery)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const closeSettings = useCallback(() => setSettingsOpen(false), [])
  const [settings, setSettings] = useState(() => loadViewerSettings(room))
  const settingsRef = useRef(settings)
  settingsRef.current = settings
  const frameRef = useRef<SplatFrame | null>(null)
  const rendererReadyRef = useRef(false)
  const hardwareRef = useRef(true)
  const [deviceSoftware, setDeviceSoftware] = useState(false)
  const [softwareMode, setSoftwareMode] = useState(false)
  const softwareModeRef = useRef(false)
  softwareModeRef.current = softwareMode
  const applyModeRef = useRef<() => void>(() => {})
  const [glEpoch, setGlEpoch] = useState(0)
  const [antialiasAvailable, setAntialiasAvailable] = useState(true)
  const [phase, setPhase] = useState<LoadPhase>({
    status: 'loading',
    loaded: 0,
    total: null,
  })
  const [collisionReady, setCollisionReady] = useState(false)
  const [collisionNote, setCollisionNote] = useState<string | null>(null)
  const [skyNote, setSkyNote] = useState<string | null>(null)
  const collisionViewRef = useRef<CollisionView | null>(null)
  const moveStickRef = useRef<HTMLDivElement>(null)
  const coarsePointer = useCoarsePointer()
  const [showCollision, setShowCollision] = useState(debug)
  const showLines = showCollision
  const showLinesRef = useRef(showLines)
  showLinesRef.current = showLines
  const quaternion = room.splatQuaternion
  const catalogPosition = room.splatPosition
  const qx = quaternion?.[0]
  const qy = quaternion?.[1]
  const qz = quaternion?.[2]
  const qw = quaternion?.[3]
  const px = catalogPosition?.[0]
  const py = catalogPosition?.[1]
  const pz = catalogPosition?.[2]
  const collisionShift = room.collisionPosition
  const collisionX = collisionShift?.[0]
  const collisionY = collisionShift?.[1]
  const collisionZ = collisionShift?.[2]
  const spawn = room.spawn
  const spawnX = spawn?.position[0]
  const spawnY = spawn?.position[1]
  const spawnZ = spawn?.position[2]
  const spawnQx = spawn?.quaternion[0]
  const spawnQy = spawn?.quaternion[1]
  const spawnQz = spawn?.quaternion[2]
  const spawnQw = spawn?.quaternion[3]
  const collisionUrl = room.collision
  const skyboxUrl = room.skybox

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
    let perf: ViewerPerf | undefined
    let perfReady = false
    let perfDriven = false
    let progressFrame = 0
    let progressQueued = false
    let progressLoaded = 0
    let progressTotal: number | null = null
    let loadSettled = false
    let splatsShown = false
    let readyAt = 0
    // Probe result is folded in once the context exists. The checkbox reads
    // the same function, so a later toggle does not rebuild the cloud.
    let softwareNow = () => softwareModeRef.current
    let moveSide = MOVE_SIDE_START
    let applyBuffer = () => false
    let observer: ResizeObserver | undefined
    let renderer: THREE.WebGLRenderer | undefined
    let frame: SplatFrame | null = null
    let spark: SparkRenderer | undefined
    let splat: SplatMesh | undefined
    let controls: { dispose: () => void } | undefined
    let controlsBinding: ReturnType<typeof attachFlyControls> | undefined
    let collision: CollisionView | undefined
    let sky: Skybox | undefined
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
      perf?.dispose()
      perfDriven = false
      loadSettled = true
      headerAbort.abort()
      if (frameRef.current === frame) frameRef.current = null
      rendererReadyRef.current = false
      if (flyRef.current === fly) flyRef.current = null
      wakeRef.current = null
      applyModeRef.current = () => {}
      cancelAnimationFrame(frameId)
      frameId = 0
      cancelAnimationFrame(progressFrame)
      observer?.disconnect()
      controls?.dispose()
      fly.setWallBlock(null)
      if (collisionViewRef.current === collision)
        collisionViewRef.current = null
      collision?.dispose()
      collision = undefined
      sky?.dispose()
      sky = undefined
      try {
        splat?.dispose()
        spark?.dispose()
        frame?.dispose()
      } finally {
        renderer?.dispose()
        renderer?.forceContextLoss()
        renderer = undefined
      }
    }

    const draw = () => {
      const width = canvas.clientWidth
      const height = canvas.clientHeight
      fly.apply(camera, width, height)
      sky?.follow(camera)
      if (!renderer) return
      if (frame && !softwareNow()) frame.present(renderer, scene, camera)
      else renderer.render(scene, camera)
    }

    const applySoftwareBudget = (flying: boolean) => {
      const gl = renderer
      if (!softwareNow() || !spark || !gl) return
      // The frames before the first picture stay on the small kernel. The
      // standing view, once splats are up, uses the hardware kernel.
      const sharp = !flying && splatsShown
      const stdDev = sharp ? MAX_STD_DEV : SOFTWARE_MAX_STD_DEV
      spark.maxStdDev = stdDev
      spark.minPixelRadius = sparkMinPixelRadius(stdDev)
      // A moving frame keeps Spark's 512 cap. A settled frame may cover the window.
      spark.maxPixelRadius = sharp
        ? Math.max(
            PIXEL_RADIUS_FLOOR,
            Math.hypot(gl.domElement.width, gl.domElement.height),
          )
        : PIXEL_RADIUS_FLOOR
    }

    const frameStep = (now: number): boolean => {
      if (stopped || !controlsBinding) return false
      let frameDt = (now - lastNow) / 1000
      lastNow = now
      if (!Number.isFinite(frameDt) || frameDt < 0) frameDt = 0
      if (frameDt > MAX_FRAME_DT) frameDt = MAX_FRAME_DT
      controlsBinding.update(frameDt)
      const flying = fly.needsFrame()
      applyBuffer()
      applySoftwareBudget(flying)
      const drawStarted = performance.now()
      draw()
      if (softwareNow() && flying) {
        moveSide = adaptMoveSide(
          moveSide,
          performance.now() - drawStarted,
          Math.max(canvas.clientWidth, canvas.clientHeight),
        )
      }
      if (spark && spark.activeSplats > 0) {
        // The frame that first shows splats was budgeted before that flag.
        // Draw the settled kernel once here, before the loop goes idle.
        if (softwareNow() && !splatsShown && !flying) {
          splatsShown = true
          applySoftwareBudget(false)
          draw()
        } else {
          splatsShown = true
        }
      }
      // stop() zeroes frameId, and clears perfDriven, if the view unmounts during this tick.
      if (frameId === 0 && !perfDriven) return false
      const waitingForSplats =
        loadSettled &&
        !splatsShown &&
        readyAt > 0 &&
        now - readyAt < FIRST_SORT_MS
      return flying || waitingForSplats
    }

    const loop = (now: number) => {
      if (!frameStep(now) || stopped || frameId === 0) {
        frameId = 0
        return
      }
      frameId = requestAnimationFrame(loop)
    }

    const drivePerf = () => {
      if (!perf || perfDriven) return
      perfDriven = true
      lastNow = performance.now()
      perf.drive((now) => {
        const again = frameStep(now)
        if (!again) perfDriven = false
        return again
      })
    }

    const wake = () => {
      if (stopped) return
      // Once r3f-perf is up, draw inside its frame so the counters wrap the splat pass.
      if (perfReady && perf) {
        drivePerf()
        return
      }
      if (frameId !== 0) return
      lastNow = performance.now()
      frameId = requestAnimationFrame(loop)
    }
    wakeRef.current = wake

    try {
      const { hardware, composite } = probeViewerGL()
      hardwareRef.current = hardware
      setDeviceSoftware(!hardware)
      softwareNow = () => softwareModeRef.current || !hardware
      const software = softwareNow()
      const antialias = !software && settingsRef.current.antialias
      const maxStdDev = software ? SOFTWARE_MAX_STD_DEV : MAX_STD_DEV
      const pixelRatioCap = software
        ? SOFTWARE_PIXEL_RATIO
        : HARDWARE_PIXEL_RATIO
      const ratioCap = () =>
        softwareNow() ? SOFTWARE_PIXEL_RATIO : HARDWARE_PIXEL_RATIO
      // Canvas MSAA only covers a direct draw. The half-float path samples
      // its own target, so the context stays off unless that target is unavailable.
      renderer = new THREE.WebGLRenderer({
        canvas,
        antialias: antialias && !composite,
      })
      // Spark writes spherical-harmonic color to an sRGB canvas and skips the extra
      // linear encode when the output is already sRGB, so Three.js tone mapping does not regrade the splats.
      renderer.setPixelRatio(Math.min(window.devicePixelRatio, pixelRatioCap))
      renderer.setClearColor(BACKGROUND, 1)
      // Settled SuperSplat composites into RGBA16F. Without the extension,
      // or on a software renderer, the canvas draw keeps the display values.
      frame = composite ? createSplatFrame(renderer, antialias) : null
      frameRef.current = frame
      rendererReadyRef.current = true
      setAntialiasAvailable(!software && (frame ? frame.msaaSupported : true))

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
        minSortIntervalMs: software
          ? SOFTWARE_SORT_INTERVAL_MS
          : MIN_SORT_INTERVAL_MS,
        maxStdDev,
        minPixelRadius: sparkMinPixelRadius(maxStdDev),
        ...splatKernel(0),
      })
      spark.material.vertexShader = floorMinorEigenvalue(
        spark.material.vertexShader,
      )
      spark.material.needsUpdate = true
      // The sort that fills the frame finishes after the draw that started
      // it. Without this the loop has already idled and the picture stays black.
      spark.onDirty = () => wake()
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
      const splatPath = room.splat.split(/[?#]/, 1)[0]?.toLowerCase() ?? ''

      const attachSplat = (fileBytes?: Uint8Array) => {
        const mesh = new SplatMesh({
          // url makes Spark fetch. The retry already has the bytes.
          url: fileBytes ? undefined : room.splat,
          fileBytes,
          fileName: fileBytes ? room.splat : undefined,
          raycastable: false,
          onProgress(event) {
            if (stopped || loadSettled || splat !== mesh) return
            progressLoaded = event.loaded
            progressTotal =
              event.lengthComputable && event.total > 0 ? event.total : null
            if (progressQueued) return
            progressQueued = true
            progressFrame = requestAnimationFrame(() => {
              progressQueued = false
              if (stopped || loadSettled || splat !== mesh) return
              setPhase({
                status: 'loading',
                loaded: progressLoaded,
                total: progressTotal,
              })
            })
          },
        })
        applyRoomFrame(mesh, splatQuaternion, splatPosition)
        scene.add(mesh)
        splat = mesh
        return mesh
      }

      // The header probe finishes before Spark's fetch. Overlapping them lets
      // a 32-byte range response satisfy the full download.
      // stopped is a let. Reading it through a call keeps the check live across
      // await; a direct read is narrowed to false and then deleted by the linter.
      const ended = () => stopped
      const loadCloud = async () => {
        if (splatPath.endsWith('.spz')) {
          try {
            const flags = await readSpzFlags(room.splat, headerAbort.signal)
            if (stopped) return
            const kernel = splatKernel(flags)
            sparkRenderer.blurAmount = kernel.blurAmount
            sparkRenderer.preBlurAmount = kernel.preBlurAmount
            wake()
          } catch {
            // The probe failed or the view unmounted. The classic kernel stays.
            if (stopped) return
          }
        }
        if (stopped) return

        let fileBytes: Uint8Array | undefined
        for (let attempt = 0; attempt < 2; attempt++) {
          const mesh = attachSplat(fileBytes)
          try {
            await mesh.initialized
            if (ended()) {
              // Spark's loader can fill the packed buffer after dispose.
              try {
                mesh.packedSplats?.dispose()
                mesh.dispose()
              } catch {
                // stop() already disposed this mesh.
              }
              return
            }
            loadSettled = true
            readyAt = performance.now()
            cancelAnimationFrame(progressFrame)
            placeRoom(scene, mesh, fly, keepEntry)
            setPhase({ status: 'ready' })
            wake()
            return
          } catch (error: unknown) {
            if (ended()) return
            scene.remove(mesh)
            try {
              mesh.dispose()
            } catch {
              // The worker can still be finishing the short decode.
            }
            if (splat === mesh) splat = undefined
            if (attempt === 0 && isShortSpz(error)) {
              cancelAnimationFrame(progressFrame)
              progressQueued = false
              setPhase({ status: 'loading', loaded: 0, total: null })
              try {
                fileBytes = await reloadSplatBytes(
                  room.splat,
                  headerAbort.signal,
                  (loaded, total) => {
                    if (stopped || loadSettled) return
                    progressLoaded = loaded
                    progressTotal = total
                    if (progressQueued) return
                    progressQueued = true
                    progressFrame = requestAnimationFrame(() => {
                      progressQueued = false
                      if (stopped || loadSettled) return
                      setPhase({
                        status: 'loading',
                        loaded: progressLoaded,
                        total: progressTotal,
                      })
                    })
                  },
                )
              } catch (retryError: unknown) {
                if (ended()) return
                loadSettled = true
                cancelAnimationFrame(progressFrame)
                setPhase({
                  status: 'error',
                  message: errorText(retryError, 'Failed to load splat'),
                })
                return
              }
              continue
            }
            loadSettled = true
            cancelAnimationFrame(progressFrame)
            setPhase({
              status: 'error',
              message: errorText(error, 'Failed to load splat'),
            })
            return
          }
        }
      }

      if (skyboxUrl) {
        void loadSkybox(skyboxUrl, splatQuaternion)
          .then((view) => {
            if (stopped) {
              view.dispose()
              return
            }
            sky = view
            scene.add(view.mesh)
            setSkyNote(null)
            wake()
          })
          .catch((error: unknown) => {
            if (stopped) return
            setSkyNote(errorText(error, 'Failed to load skybox'))
          })
      }

      if (collisionUrl) {
        void loadCollisionView(collisionUrl)
          .then((view) => {
            if (stopped) {
              view.dispose()
              return
            }
            collision = view
            collisionViewRef.current = view
            view.setLinesVisible(showLinesRef.current)
            if (
              collisionX !== undefined &&
              collisionY !== undefined &&
              collisionZ !== undefined
            ) {
              view.root.position.set(collisionX, collisionY, collisionZ)
            }
            scene.add(view.root)
            fly.setWallBlock(view.block)
            setCollisionReady(true)
            wake()
          })
          .catch((error: unknown) => {
            if (stopped) return
            setCollisionNote(errorText(error, 'Failed to load collision'))
          })
      }

      applyBuffer = () => {
        const parent = canvas.parentElement
        const gl = renderer
        if (!parent || !gl) return false
        const width = parent.clientWidth
        const height = parent.clientHeight
        if (width === 0 || height === 0) return false
        const fullRatio = Math.min(window.devicePixelRatio, ratioCap())
        const moving = softwareNow() && fly.needsFrame()
        const pixelRatio = moving
          ? movingPixelRatio(Math.max(width, height), moveSide, fullRatio)
          : fullRatio
        const bufferWidth = Math.floor(width * pixelRatio)
        const bufferHeight = Math.floor(height * pixelRatio)
        if (
          gl.getPixelRatio() === pixelRatio &&
          gl.domElement.width === bufferWidth &&
          gl.domElement.height === bufferHeight
        ) {
          return false
        }
        gl.setPixelRatio(pixelRatio)
        // The bitmap is the canvas's intrinsic size. Without a CSS size it
        // draws at that many CSS pixels and spills past the 1440 column.
        gl.setSize(width, height, true)
        // A cap below the framebuffer cuts a large gaussian on a nearby wall.
        // Software sets this per frame: 512 while moving, the diagonal once settled.
        if (spark && !softwareNow()) {
          spark.maxPixelRadius = Math.max(
            PIXEL_RADIUS_FLOOR,
            Math.hypot(gl.domElement.width, gl.domElement.height),
          )
        }
        return true
      }

      const resize = () => {
        if (applyBuffer()) wake()
      }

      observer = new ResizeObserver(resize)
      if (canvas.parentElement) observer.observe(canvas.parentElement)
      resize()

      controlsBinding = attachFlyControls(
        canvas,
        camera,
        fly,
        () => {
          const next = { ...settingsRef.current, height: fly.position.y }
          settingsRef.current = next
          setSettings(next)
          writeViewerSettings(room.id, next)
        },
        wake,
        moveStickRef.current,
      )
      controls = controlsBinding

      if (debug) {
        try {
          perf = mountViewerPerf(canvas, renderer, () => {
            perfReady = true
          })
        } catch (error) {
          console.warn('r3f-perf did not mount', error)
        }
      }

      applyModeRef.current = () => {
        if (stopped || !spark || !renderer) return
        const reduced = softwareNow()
        spark.minSortIntervalMs = reduced
          ? SOFTWARE_SORT_INTERVAL_MS
          : MIN_SORT_INTERVAL_MS
        if (!reduced) {
          spark.maxStdDev = MAX_STD_DEV
          spark.minPixelRadius = sparkMinPixelRadius(MAX_STD_DEV)
        }
        if (frame && !reduced) frame.setAntialias(settingsRef.current.antialias)
        applySoftwareBudget(fly.needsFrame())
        applyBuffer()
        setAntialiasAvailable(!reduced && (frame ? frame.msaaSupported : true))
        wake()
      }
      applySoftwareBudget(fly.needsFrame())
      draw()
      wake()
      void loadCloud()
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
    collisionX,
    collisionY,
    collisionZ,
    spawnX,
    spawnY,
    spawnZ,
    spawnQx,
    spawnQy,
    spawnQz,
    spawnQw,
    collisionUrl,
    skyboxUrl,
    glEpoch,
    debug,
  ])

  useEffect(() => {
    applyModeRef.current()
  }, [softwareMode])

  useEffect(() => {
    collisionViewRef.current?.setLinesVisible(showLines)
    wakeRef.current?.()
  }, [showLines])

  const changeSettings = (partial: Partial<ViewerSettings>) => {
    const next = normalizeSettings({ ...settingsRef.current, ...partial })
    settingsRef.current = next
    setSettings(next)
    writeViewerSettings(room.id, next)
    if (
      partial.antialias !== undefined &&
      hardwareRef.current &&
      !softwareModeRef.current
    ) {
      if (frameRef.current) frameRef.current.setAntialias(next.antialias)
      else if (rendererReadyRef.current) {
        setPhase({ status: 'loading', loaded: 0, total: null })
        setGlEpoch((epoch) => epoch + 1)
      }
    }
    const fly = flyRef.current
    if (!fly) {
      wakeRef.current?.()
      return
    }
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
    wakeRef.current?.()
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
    // Software has no multisampling. Recreating the context would reload the cloud.
    if (hardwareRef.current && !softwareModeRef.current && frameRef.current) {
      frameRef.current.setAntialias(catalog.antialias)
    } else if (
      hardwareRef.current &&
      !softwareModeRef.current &&
      rendererReadyRef.current
    ) {
      setPhase({ status: 'loading', loaded: 0, total: null })
      setGlEpoch((epoch) => epoch + 1)
    }
    wakeRef.current?.()
  }

  return (
    <>
      <canvas
        ref={canvasRef}
        data-testid="viewer-canvas"
        className="absolute inset-0 block h-full w-full touch-none select-none"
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
      <div
        ref={moveStickRef}
        data-testid="viewer-move-stick"
        aria-hidden="true"
        className="pointer-events-none absolute z-20 hidden size-28 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white/50 bg-black/30"
      >
        <div
          data-knob
          className="absolute top-1/2 left-1/2 size-11 rounded-full bg-white/90"
        />
      </div>
      {phase.status === 'ready' ? (
        <p
          data-testid="viewer-hint"
          className="pointer-events-none absolute inset-x-0 bottom-[max(1rem,env(safe-area-inset-bottom))] z-10 text-center text-sm text-white"
        >
          {coarsePointer
            ? 'Drag the right side to look. Drag the left side to move.'
            : 'Click to look. Esc frees the cursor. WASD flies. Shift faster, Ctrl slower. R resets.'}
          {room.collision
            ? showLines
              ? ' Walls stop you. Green lines are collision.'
              : ' Walls stop you.'
            : null}
        </p>
      ) : null}
      {collisionReady ? (
        <span data-testid="viewer-collision" className="sr-only">
          Collision
        </span>
      ) : null}
      {skyNote ? (
        <p
          role="alert"
          data-testid="viewer-sky-error"
          className="pointer-events-none absolute inset-x-0 bottom-14 z-10 px-8 text-center text-sm text-white"
        >
          {skyNote}
        </p>
      ) : null}
      {collisionNote ? (
        <p
          role="alert"
          data-testid="viewer-collision-error"
          className="pointer-events-none absolute inset-x-0 bottom-14 z-10 px-8 text-center text-sm text-white"
        >
          {collisionNote}
        </p>
      ) : null}
      <div className="absolute top-[max(1rem,env(safe-area-inset-top))] right-[max(1rem,env(safe-area-inset-right))] z-20 flex gap-2">
        <label className="flex cursor-pointer items-center gap-2 rounded bg-black/50 px-3 py-1.5 text-sm text-white ring-1 ring-white/20 hover:bg-black/70">
          <input
            type="checkbox"
            className="size-4 accent-white"
            data-testid="viewer-software-mode"
            checked={softwareMode || deviceSoftware}
            disabled={deviceSoftware}
            onChange={(event) => setSoftwareMode(event.target.checked)}
          />
          Software mode
        </label>
        {debug && room.collision ? (
          <button
            type="button"
            data-testid="viewer-collision-toggle"
            aria-pressed={showLines}
            className={`rounded px-3 py-1.5 text-sm text-white ring-1 hover:bg-black/70 ${
              showLines
                ? 'bg-green-700/80 ring-green-300'
                : 'bg-black/50 ring-white/20'
            }`}
            onClick={() => setShowCollision((shown) => !shown)}
          >
            Collision
          </button>
        ) : null}
        {debug ? (
          <button
            type="button"
            data-testid="viewer-settings-open"
            className="rounded bg-black/50 px-3 py-1.5 text-sm text-white ring-1 ring-white/20 hover:bg-black/70"
            onClick={() => setSettingsOpen(true)}
          >
            Settings
          </button>
        ) : null}
      </div>
      <ViewerSettingsPanel
        open={settingsOpen}
        settings={settings}
        onChange={changeSettings}
        onUseView={useCurrentView}
        onGoToStart={goToStart}
        onReset={resetRoom}
        onClose={closeSettings}
        antialiasAvailable={antialiasAvailable}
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
  if (enteredAtSpawn) {
    fly.setBounds(fly.position, SPAWN_CLIP_RADIUS)
    return
  }
  const center = new THREE.Vector3()
  let radius = 1
  try {
    scene.updateMatrixWorld(true)
    const box = centerBounds(splat)
    if (box && !box.isEmpty()) {
      box.applyMatrix4(splat.matrixWorld)
      if (!box.isEmpty()) {
        box.getCenter(center)
        const size = new THREE.Vector3()
        const next = box.getSize(size).length() * 0.5
        if (Number.isFinite(next) && next > 0) radius = next
      }
    }
  } catch {
    radius = 1
  }
  fly.setBounds(center, radius)
  fly.frame(center, radius)
}

/** Centers only. Spark's full unpack also decodes scale and rotation. */
function centerBounds(splat: SplatMesh): THREE.Box3 | null {
  const packed = splat.packedSplats
  const words = packed?.packedArray
  const count = packed?.numSplats ?? 0
  if (words && count > 0) return boundsFromPackedCenters(words, count)
  const box = splat.getBoundingBox(true)
  return box.isEmpty() ? null : box
}

function boundsFromPackedCenters(
  words: Uint32Array,
  count: number,
): THREE.Box3 | null {
  const limit = Math.min(count, Math.floor(words.length / 4))
  let minX = Infinity
  let minY = Infinity
  let minZ = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let maxZ = -Infinity
  for (let index = 0; index < limit; index += 1) {
    const word = index * 4
    const word1 = words[word + 1] ?? 0
    const word2 = words[word + 2] ?? 0
    const x = fromHalf(word1 & 65535)
    const y = fromHalf((word1 >>> 16) & 65535)
    const z = fromHalf(word2 & 65535)
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (z < minZ) minZ = z
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
    if (z > maxZ) maxZ = z
  }
  if (!Number.isFinite(minX)) return null
  return new THREE.Box3(
    new THREE.Vector3(minX, minY, minZ),
    new THREE.Vector3(maxX, maxY, maxZ),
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

function useCoarsePointer() {
  const [coarse, setCoarse] = useState(
    () =>
      typeof window !== 'undefined' &&
      window.matchMedia('(pointer: coarse)').matches,
  )
  useEffect(() => {
    const media = window.matchMedia('(pointer: coarse)')
    const onChange = () => setCoarse(media.matches)
    media.addEventListener('change', onChange)
    return () => media.removeEventListener('change', onChange)
  }, [])
  return coarse
}

function isShortSpz(error: unknown): boolean {
  const message = errorText(error, '')
  return (
    message.includes('Truncated SPZ') ||
    message.includes('Truncated gzip') ||
    message.includes('Incomplete SPZ')
  )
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
