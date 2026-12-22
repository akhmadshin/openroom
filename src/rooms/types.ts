/** [x, y, z, w]. [1, 0, 0, 0] is a 180° rotation about X. */
export type SplatQuaternion = [number, number, number, number]

/** [x, y, z] meters. */
export type SplatPosition = [number, number, number]

/** Display RGB, each channel 0..1. [1, 1, 1] is the white training background. */
export type BackgroundColor = [number, number, number]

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
 * collision is optional. When it is set, the GLB is the collider. It stays
 * in its own frame: Y up, floor at the spawn. Omit collision to fly with
 * nothing in the way. The catalog spawn is the feet and the look. A Blender
 * Camera exported under the name spawn already looks down -Z.
 *
 * splat is a Gaussian splat, .spz or .ply. splatQuaternion, when present,
 * orients the splat into the room frame. It is not applied to the collision
 * mesh. Omit it for identity.
 *
 * skybox, when present, is a Spirula equirectangular image in the splat
 * object frame: the top is object +Y, and the center looks along object +Z.
 * Omit it for a flat background.
 *
 * backgroundColor, when present, is the color the splats were trained
 * against. The viewer clears to it, so a partial alpha shows that color.
 * Channels are display RGB, 0..1. Omit it for black. A skybox draws in
 * front of this clear.
 *
 * collisionPosition, when present, slides the collision mesh in that same
 * frame. It does not move the splat or the spawn. Omit it for no slide.
 *
 * splatPosition, when present, is the translation after that rotation.
 * [1, 0, 0, 0] with [0, 0.6, 0] turns the splat 180° about X through
 * y = 0.3. This export's floor plane sits at y = 0.6 with the room below
 * it; the turn lands that plane on y = 0 and puts the room above. Z flips
 * and X does not. The viewer stops the fly camera against the collision
 * meshes. The Collision button draws them as a green translucent fill
 * and wireframe.
 */
export type Room = {
  id: string
  title: string
  splat: string
  collision?: string
  skybox?: string
  eyeHeight: number
  walkSpeed: number
  splatQuaternion?: SplatQuaternion
  splatPosition?: SplatPosition
  collisionPosition?: SplatPosition
  backgroundColor?: BackgroundColor
  spawn?: SpawnPose
}

export const DEFAULT_EYE_HEIGHT = 1.55
export const DEFAULT_WALK_SPEED = 1.4
