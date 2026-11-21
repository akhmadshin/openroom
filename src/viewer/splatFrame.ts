import * as THREE from 'three'

export type SplatFrame = {
  present: (
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.Camera,
  ) => void
  dispose: () => void
}

/**
 * True when the splat pass can composite into RGBA16F. The canvas then only
 * receives a nearest blit, so the viewer context does not need multisampling.
 */
export function supportsSplatComposite(): boolean {
  if (typeof document === 'undefined') return false
  if (THREE.ColorManagement.workingColorSpace !== THREE.LinearSRGBColorSpace) {
    return false
  }
  const probe = document.createElement('canvas')
  const gl = probe.getContext('webgl2')
  if (!gl) return false
  const supported = gl.getExtension('EXT_color_buffer_half_float') !== null
  gl.getExtension('WEBGL_lose_context')?.loseContext()
  return supported
}

/**
 * SuperSplat's settled splat pass composites into an RGBA16F target, then
 * copies that color to the canvas. The values are display RGB: the editor's
 * linear tonemap gamma-encodes before the blend. Returns null when half-float
 * rendering is unavailable; the caller then draws straight to the canvas.
 */
export function createSplatFrame(
  renderer: THREE.WebGLRenderer,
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

  const target = new THREE.WebGLRenderTarget(1, 1, {
    type: THREE.HalfFloatType,
    format: THREE.RGBAFormat,
    colorSpace: THREE.LinearSRGBColorSpace,
    depthBuffer: true,
    stencilBuffer: false,
    magFilter: THREE.NearestFilter,
    minFilter: THREE.NearestFilter,
    generateMipmaps: false,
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
    present(gl, roomScene, roomCamera) {
      const width = gl.domElement.width
      const height = gl.domElement.height
      if (width === 0 || height === 0) return
      if (target.width !== width || target.height !== height) {
        target.setSize(width, height)
      }
      gl.setRenderTarget(target)
      gl.render(roomScene, roomCamera)
      gl.setRenderTarget(null)
      gl.render(scene, camera)
    },
    dispose() {
      geometry.dispose()
      material.dispose()
      target.dispose()
    },
  }
}
