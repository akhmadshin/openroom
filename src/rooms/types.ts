/** [x, y, z, w]. [1, 0, 0, 0] is a 180° rotation about X. */
export type SplatQuaternion = [number, number, number, number]

/**
 * Authoring: both files are meters, Y-up, and share an origin. The collision
 * GLB contains an object named spawn. Its world position is the feet on the
 * floor. Its local -Z is the initial look direction (the same axis as a
 * Three.js camera). A Blender Camera exported under that name already looks
 * down -Z. Place spawn on the floor, not at eye height.
 *
 * splatQuaternion, when present, is applied later to the splat object only.
 * Omit it for identity. Do not invent the OpenCV-to-glTF correction.
 */
export type Room = {
  id: string
  title: string
  splat: string
  collision: string
  eyeHeight: number
  walkSpeed: number
  splatQuaternion?: SplatQuaternion
}

export const DEFAULT_EYE_HEIGHT = 1.6
export const DEFAULT_WALK_SPEED = 1.4
