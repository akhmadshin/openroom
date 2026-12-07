import * as THREE from 'three'

import type { SplatQuaternion } from '../rooms/types'

/** Inside the camera, outside the near plane, inside the default far plane. */
const SKY_RADIUS = 50

export type Skybox = {
  mesh: THREE.Mesh
  follow: (camera: THREE.Camera) => void
  dispose: () => void
}

/**
 * Spirula equirectangular sky, in the splat's object frame.
 * Image top is object +Y and the center looks along object +Z
 * (`equirect_dir` in Spirula's BackgroundExport.cpp). The uniform is the
 * inverse splat quaternion, so a Z-up capture turned Rx(−90°) puts object
 * +Z overhead. The shader copies the stored sRGB texels. The splat pass
 * stores display RGB in the float target, and a decoded sky would go dark.
 */
export function loadSkybox(
  url: string,
  splatQuaternion?: SplatQuaternion,
): Promise<Skybox> {
  const objectFromWorld = splatQuaternion
    ? new THREE.Vector4(
        -splatQuaternion[0],
        -splatQuaternion[1],
        -splatQuaternion[2],
        splatQuaternion[3],
      )
    : new THREE.Vector4(0, 0, 0, 1)
  return new THREE.TextureLoader().loadAsync(url).then((texture) => {
    texture.colorSpace = THREE.LinearSRGBColorSpace
    texture.wrapS = THREE.RepeatWrapping
    texture.wrapT = THREE.ClampToEdgeWrapping
    texture.magFilter = THREE.LinearFilter
    texture.minFilter = THREE.LinearFilter
    texture.generateMipmaps = false

    const geometry = new THREE.SphereGeometry(SKY_RADIUS, 64, 32)
    const material = new THREE.ShaderMaterial({
      uniforms: {
        tEquirect: { value: texture },
        objectFromWorld: { value: objectFromWorld },
      },
      side: THREE.BackSide,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
      fog: false,
      vertexShader: `
        varying vec3 vWorldDirection;
        void main() {
          vWorldDirection = normalize((modelMatrix * vec4(position, 0.0)).xyz);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform sampler2D tEquirect;
        uniform vec4 objectFromWorld;
        varying vec3 vWorldDirection;

        vec3 rotateByQuaternion(vec3 v, vec4 q) {
          vec3 t = 2.0 * cross(q.xyz, v);
          return v + q.w * t + cross(q.xyz, t);
        }

        void main() {
          vec3 direction = rotateByQuaternion(normalize(vWorldDirection), objectFromWorld);
          float u = atan(direction.x, direction.z) * 0.15915494309189535 + 0.5;
          float v = asin(clamp(direction.y, -1.0, 1.0)) * 0.3183098861837907 + 0.5;
          gl_FragColor = texture2D(tEquirect, vec2(u, v));
        }
      `,
    })
    const mesh = new THREE.Mesh(geometry, material)
    mesh.name = 'skybox'
    mesh.frustumCulled = false
    mesh.renderOrder = -1
    return {
      mesh,
      follow(camera) {
        mesh.position.copy(camera.position)
      },
      dispose() {
        geometry.dispose()
        material.dispose()
        texture.dispose()
      },
    }
  })
}
