/**
 * Planar walk basis for a Y-up, right-handed scene.
 * Local forward is −Z. Right is forward × up = (−forward.z, 0, forward.x).
 *
 * forward (0, 0, −1) → right (1, 0, 0)
 * forward (1, 0, 0) → right (0, 0, 1)
 */
export type Vec3 = { x: number; y: number; z: number }

const PLANAR_EPSILON = 1e-4

export function planarBasis(
  look: Vec3,
  previousForward: Vec3,
): { forward: Vec3; right: Vec3 } {
  const horizontal = Math.hypot(look.x, look.z)
  const forward =
    horizontal < PLANAR_EPSILON
      ? unitPlanar(previousForward)
      : { x: look.x / horizontal, y: 0, z: look.z / horizontal }
  return {
    forward,
    right: { x: -forward.z, y: 0, z: forward.x },
  }
}

/**
 * Axes are combined and normalized so a diagonal is the same speed as one key.
 * `forwardAxis` +1 walks along planar forward. `strafeAxis` +1 walks along right.
 */
export function wishVelocity(
  forward: Vec3,
  right: Vec3,
  forwardAxis: number,
  strafeAxis: number,
  walkSpeed: number,
): { x: number; z: number } {
  const length = Math.hypot(forwardAxis, strafeAxis)
  if (length === 0 || walkSpeed === 0) return { x: 0, z: 0 }
  const scale = walkSpeed / length
  return {
    x: (forward.x * forwardAxis + right.x * strafeAxis) * scale,
    z: (forward.z * forwardAxis + right.z * strafeAxis) * scale,
  }
}

function unitPlanar(forward: Vec3): Vec3 {
  const length = Math.hypot(forward.x, forward.z)
  if (length < PLANAR_EPSILON) return { x: 0, y: 0, z: -1 }
  return { x: forward.x / length, y: 0, z: forward.z / length }
}
