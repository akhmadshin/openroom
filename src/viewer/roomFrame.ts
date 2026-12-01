import type * as THREE from 'three'

import type { SplatPosition, SplatQuaternion } from '../rooms/types'

/**
 * Orient the splat into the room frame. The collision mesh is already in
 * that frame and does not get this turn. [1, 0, 0, 0] plus a translation
 * turns the splat 180° about X, through the point (0, position.y / 2,
 * position.z / 2): Y flips and Z flips.
 */
export function applyRoomFrame(
  object: THREE.Object3D,
  quaternion: SplatQuaternion | undefined,
  position: SplatPosition | undefined,
): void {
  if (quaternion) {
    object.quaternion.set(
      quaternion[0],
      quaternion[1],
      quaternion[2],
      quaternion[3],
    )
  }
  if (position) {
    object.position.set(position[0], position[1], position[2])
  }
}
