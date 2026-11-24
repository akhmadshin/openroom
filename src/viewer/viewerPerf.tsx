import { useLayoutEffect } from 'react'
import { createRoot, extend, useFrame, useThree } from '@react-three/fiber'
import type { RootStore } from '@react-three/fiber'
import { Perf } from 'r3f-perf'
import * as THREE from 'three'
import type { WebGLRenderer } from 'three'

// createRoot does not register JSX intrinsics. r3f-perf's portal is a <group>.
extend({ Group: THREE.Group })

/** Return true to keep stepping. The viewer stops when the camera settles. */
export type FrameStep = (now: number) => boolean

export type ViewerPerf = {
  /** Run `step` inside r3f-perf's frame, between its before and after hooks. */
  drive: (step: FrameStep) => void
  dispose: () => void
}

type StepRef = { current: FrameStep | null }

/**
 * Priority above 0 makes this root skip gl.render. The viewer draws the
 * half-float splat target itself; a second render would replace that picture.
 */
function PerfBridge({
  stepRef,
  onReady,
}: {
  stepRef: StepRef
  onReady: () => void
}) {
  const invalidate = useThree((state) => state.invalidate)
  useFrame(() => {
    const step = stepRef.current
    if (!step) return
    if (step(performance.now())) invalidate()
    else stepRef.current = null
  }, 1)
  useLayoutEffect(() => {
    onReady()
  }, [onReady])
  return <Perf position="top-left" />
}

/**
 * Mount r3f-perf on the viewer's canvas. The panel is the library's
 * `top-left` placement. The root does not own the splat scene or the camera.
 * `flat` keeps Three's default NoToneMapping; the default R3F path would
 * switch the shared renderer to ACES Filmic.
 */
export function mountViewerPerf(
  canvas: HTMLCanvasElement,
  renderer: WebGLRenderer,
  onReady: () => void,
): ViewerPerf {
  const width = canvas.clientWidth
  const height = canvas.clientHeight
  if (width < 1 || height < 1) {
    return {
      drive() {},
      dispose() {},
    }
  }

  const stepRef: StepRef = { current: null }
  const root = createRoot(canvas)
  let disposed = false

  root.configure({
    gl: renderer,
    // 'always' keeps r3f-perf's before/after hooks running. 'demand' lets the
    // loop stop, and the panel then latches on PAUSED.
    frameloop: 'always',
    flat: true,
    // A number, not a range, so R3F does not follow devicePixelRatio.
    // The viewer sets the ratio, including the software-render cap.
    dpr: renderer.getPixelRatio(),
    size: { width, height, top: 0, left: 0 },
  })
  const store: RootStore = root.render(
    <PerfBridge stepRef={stepRef} onReady={onReady} />,
  )

  return {
    drive(step) {
      if (disposed) return
      stepRef.current = step
      store.getState().invalidate()
    },
    dispose() {
      if (disposed) return
      disposed = true
      stepRef.current = null
      const state = store.getState()
      // Unmount force-loses a caller-provided context. Drop the real renderer
      // first so teardown cannot take the viewer's WebGL context with it.
      try {
        state.xr.disconnect()
      } catch {
        // The context may already be gone.
      }
      state.setFrameloop('never')
      state.set({
        gl: {
          domElement: state.gl.domElement,
          render() {},
        } as unknown as WebGLRenderer,
      })
      root.unmount()
    },
  }
}
