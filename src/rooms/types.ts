/** [x, y, z, w]. [1, 0, 0, 0] is a 180° rotation about X. */
export type SplatQuaternion = [number, number, number, number]

/** [x, y, z] meters. Translation of the splat object only. */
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
 * an object named spawn. Do not rotate or scale that GLB. Omit collision to
 * walk with nothing in the way. The catalog spawn is then the feet and the look.
 * A Blender Camera exported under the name spawn already looks down -Z.
 *
 * splatQuaternion, when present, is applied later to the splat object only.
 * Omit it for identity. Do not invent the OpenCV-to-glTF correction.
 *
 * splatPosition, when present, moves the splat object only. Together with
 * splatQuaternion [1, 0, 0, 0] it turns the splat 180° about the horizontal
 * axis (y = position.y / 2, z = position.z / 2) instead of reflecting it.
 * The collision GLB is not moved.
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
