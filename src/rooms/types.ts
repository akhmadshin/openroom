/** [x, y, z, w]. [1, 0, 0, 0] is a 180° rotation about X. */
export type SplatQuaternion = [number, number, number, number]

/** [x, y, z] meters. Translation of the splat and the collision mesh. */
export type SplatPosition = [number, number, number]

/**
 * Feet on the floor, and the look quaternion. Local -Z is the initial look
 * direction, the same axis as a Three.js camera.
 */
export type SpawnPose = {
  position: [number, number, number]
  quaternion: SplatQuaternion
}

/**
 * Authoring: files are meters, Y-up, and share an origin. Place spawn on the
 * floor, not at eye height.
 *
 * collision is optional. When it is set, the GLB is the collider and contains
 * an object named spawn. The only rotation and translation applied to it are
 * the shared room frame below. Omit collision to walk with nothing in the
 * way. The catalog spawn is then the feet and the look. A Blender Camera
 * exported under the name spawn already looks down -Z.
 *
 * splatQuaternion, when present, is the shared room frame. It is applied to
 * the splat and to the collision mesh. Omit it for identity. Do not invent
 * the OpenCV-to-glTF correction.
 *
 * splatPosition, when present, is that same frame's translation. Together
 * with splatQuaternion [1, 0, 0, 0] it turns both files 180° about the
 * horizontal axis (y = position.y / 2, z = position.z / 2). The GLB's own
 * node transforms are kept. The viewer stops the fly camera against those
 * meshes. It draws them as a green wireframe in that frame only when the
 * page URL has a debug search parameter (`?debug`).
 */
export type Room = {
  id: string
  title: string
  splat: string
  collision?: string
  eyeHeight: number
  walkSpeed: number
  splatQuaternion?: SplatQuaternion
  splatPosition?: SplatPosition
  spawn?: SpawnPose
}

export const DEFAULT_EYE_HEIGHT = 1.6
export const DEFAULT_WALK_SPEED = 1.4
