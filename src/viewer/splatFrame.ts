import * as THREE from 'three'

/** Matches the sample count browsers usually give a canvas with antialias on. */
const MSAA_SAMPLES = 4

export type SplatFrame = {
  present: (
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.Camera,
  ) => void
  /** False when this GPU cannot multisample an RGBA16F target. */
  readonly msaaSupported: boolean
  setAntialias: (enabled: boolean) => void
  dispose: () => void
}

/**
 * SwiftShader, llvmpipe, softpipe, lavapipe, Microsoft Basic Render, WARP,
 * GDI Generic. A bare "LLVM" or "Mesa" string is a hardware driver.
 * With graphics acceleration off the probe context is null and the real one
 * is WARP. Explicit SwiftShader and D3D11 WARP still create the probe
 * context, so the unmasked renderer string marks them. The viewer's own
 * context must not use the flag, or the acceleration-off path will not start.
 */
const SOFTWARE_GL =
  /swiftshader|llvmpipe|softpipe|lavapipe|microsoft basic render|\bwarp\b|gdi generic|\bsoftware\b/i

/**
 * Phone GPUs. A desktop Intel, AMD, or Apple M-series string does not match.
 * Caught together with a coarse pointer so "desktop site" on a phone still
 * takes the small frame. The phone user agent is enough on its own.
 */
const PHONE_GPU = /adreno|mali|immortalis|powervr|videoclore|xclipse/i

/**
 * One throwaway context. Composite is the RGBA16F path. Software renderers
 * and phones skip it: half-float blending is the slow part of a splat frame.
 */
export function probeViewerGL(): { hardware: boolean; composite: boolean } {
  if (typeof document === 'undefined')
    return { hardware: true, composite: false }
  const probe = document.createElement('canvas')
  const gl = probe.getContext('webgl2', { failIfMajorPerformanceCaveat: true })
  if (!gl) return { hardware: false, composite: false }
  const hardware = !softwareRenderer(gl) && !weakPhone(gl)
  const composite =
    hardware &&
    THREE.ColorManagement.workingColorSpace === THREE.LinearSRGBColorSpace &&
    gl.getExtension('EXT_color_buffer_half_float') !== null
  gl.getExtension('WEBGL_lose_context')?.loseContext()
  return { hardware, composite }
}

function weakPhone(gl: WebGL2RenderingContext): boolean {
  if (phoneUserAgent()) return true
  if (!window.matchMedia('(pointer: coarse)').matches) return false
  return PHONE_GPU.test(rendererString(gl))
}

function phoneUserAgent(): boolean {
  const hints = navigator as Navigator & {
    userAgentData?: { mobile?: boolean }
  }
  if (hints.userAgentData?.mobile === true) return true
  const ua = navigator.userAgent
  if (/iPhone|iPod/i.test(ua)) return true
  return /Android/i.test(ua) && /Mobile/i.test(ua)
}

function softwareRenderer(gl: WebGL2RenderingContext): boolean {
  return SOFTWARE_GL.test(rendererString(gl))
}

function rendererString(gl: WebGL2RenderingContext): string {
  const info = gl.getExtension('WEBGL_debug_renderer_info')
  if (!info) return ''
  const renderer = String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL))
  const vendor = String(gl.getParameter(info.UNMASKED_VENDOR_WEBGL))
  return `${vendor} ${renderer}`
}

/**
 * Sample count this context can use for an RGBA16F target, or 0.
 * A failed allocation would leave the splat pass with an incomplete framebuffer.
 */
function halfFloatSampleCount(gl: WebGL2RenderingContext): number {
  const max = gl.getParameter(gl.MAX_SAMPLES) as number
  const samples = Math.min(MSAA_SAMPLES, max)
  if (samples < 2) return 0
  if (gl.getExtension('EXT_color_buffer_half_float') === null) return 0

  const previousFramebuffer = gl.getParameter(
    gl.FRAMEBUFFER_BINDING,
  ) as WebGLFramebuffer | null
  const previousRenderbuffer = gl.getParameter(
    gl.RENDERBUFFER_BINDING,
  ) as WebGLRenderbuffer | null
  const color = gl.createRenderbuffer()
  const depth = gl.createRenderbuffer()
  const framebuffer = gl.createFramebuffer()

  gl.bindRenderbuffer(gl.RENDERBUFFER, color)
  gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, gl.RGBA16F, 4, 4)
  gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
  gl.framebufferRenderbuffer(
    gl.FRAMEBUFFER,
    gl.COLOR_ATTACHMENT0,
    gl.RENDERBUFFER,
    color,
  )
  gl.bindRenderbuffer(gl.RENDERBUFFER, depth)
  gl.renderbufferStorageMultisample(
    gl.RENDERBUFFER,
    samples,
    gl.DEPTH_COMPONENT16,
    4,
    4,
  )
  gl.framebufferRenderbuffer(
    gl.FRAMEBUFFER,
    gl.DEPTH_ATTACHMENT,
    gl.RENDERBUFFER,
    depth,
  )
  const supported =
    gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE
  gl.bindFramebuffer(gl.FRAMEBUFFER, previousFramebuffer)
  gl.bindRenderbuffer(gl.RENDERBUFFER, previousRenderbuffer)
  gl.deleteFramebuffer(framebuffer)
  gl.deleteRenderbuffer(color)
  gl.deleteRenderbuffer(depth)
  return supported ? samples : 0
}

/**
 * SuperSplat's settled splat pass composites into an RGBA16F target, then
 * copies that color to the canvas. The values are display RGB: the editor's
 * linear tonemap gamma-encodes before the blend. Returns null when half-float
 * rendering is unavailable; the caller then draws straight to the canvas.
 */
export function createSplatFrame(
  renderer: THREE.WebGLRenderer,
  antialias: boolean,
): SplatFrame | null {
  if (THREE.ColorManagement.workingColorSpace !== THREE.LinearSRGBColorSpace) {
    return null
  }
  if (
    !renderer.capabilities.isWebGL2 ||
    !renderer.extensions.has('EXT_color_buffer_half_float')
  ) {
    return null
  }

  const gl = renderer.getContext() as WebGL2RenderingContext
  const sampleCount = halfFloatSampleCount(gl)

  const target = new THREE.WebGLRenderTarget(1, 1, {
    type: THREE.HalfFloatType,
    format: THREE.RGBAFormat,
    colorSpace: THREE.LinearSRGBColorSpace,
    depthBuffer: true,
    stencilBuffer: false,
    magFilter: THREE.NearestFilter,
    minFilter: THREE.NearestFilter,
    generateMipmaps: false,
    samples: antialias ? sampleCount : 0,
  })
  target.texture.colorSpace = THREE.LinearSRGBColorSpace

  const material = new THREE.ShaderMaterial({
    uniforms: { tDiffuse: { value: target.texture } },
    vertexShader: `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = vec4(position.xy, 0.0, 1.0);
      }
    `,
    fragmentShader: `
      uniform sampler2D tDiffuse;
      varying vec2 vUv;
      void main() {
        gl_FragColor = vec4(texture2D(tDiffuse, vUv).rgb, 1.0);
      }
    `,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  })
  const geometry = new THREE.PlaneGeometry(2, 2)
  const quad = new THREE.Mesh(geometry, material)
  // The present camera has no real frustum. Culling would drop the quad.
  quad.frustumCulled = false
  const scene = new THREE.Scene()
  scene.add(quad)
  const camera = new THREE.Camera()

  return {
    msaaSupported: sampleCount > 0,
    setAntialias(enabled: boolean) {
      const samples = enabled ? sampleCount : 0
      if (target.samples === samples) return
      target.samples = samples
      // The framebuffer is allocated from the current sample count.
      target.dispose()
    },
    present(output, roomScene, roomCamera) {
      const width = output.domElement.width
      const height = output.domElement.height
      if (width === 0 || height === 0) return
      if (target.width !== width || target.height !== height) {
        target.setSize(width, height)
      }
      output.setRenderTarget(target)
      output.render(roomScene, roomCamera)
      output.setRenderTarget(null)
      output.render(scene, camera)
    },
    dispose() {
      geometry.dispose()
      material.dispose()
      target.dispose()
    },
  }
}
