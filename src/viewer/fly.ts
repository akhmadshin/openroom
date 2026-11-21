import type { Vec3 } from './basis'

/**
 * Free-fly step. `forward` and `right` are the camera's world axes
 * (`getWorldDirection` and matrix column 0). `verticalAxis` is world up.
 *
 * Identity camera, forward (0, 0, −1), right (1, 0, 0):
 * forwardAxis +1 → (0, 0, −speed·dt)
 * strafeAxis +1 → (speed·dt, 0, 0)
 * verticalAxis +1 → (0, speed·dt, 0)
 */
export function flyDisplacement(
  forward: Vec3,
  right: Vec3,
  forwardAxis: number,
  strafeAxis: number,
  verticalAxis: number,
  speed: number,
  dt: number,
): Vec3 {
  const length = Math.hypot(forwardAxis, strafeAxis, verticalAxis)
  if (length === 0 || speed === 0 || dt === 0) {
    return { x: 0, y: 0, z: 0 }
  }
  const scale = (speed / length) * dt
  return {
    x: (forward.x * forwardAxis + right.x * strafeAxis) * scale,
    y: (forward.y * forwardAxis + right.y * strafeAxis + verticalAxis) * scale,
    z: (forward.z * forwardAxis + right.z * strafeAxis) * scale,
  }
}
