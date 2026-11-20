import * as THREE from 'three'

/**
 * Feet on the floor, and the flattened world direction of the spawn node's
 * local −Z. Read once after the collision GLB loads. Nothing invents a pose
 * when the node is missing.
 */
export type RoomSpawn = {
  position: THREE.Vector3
  direction: THREE.Vector3
}

let roomSpawn: RoomSpawn | null = null

export function getRoomSpawn(): RoomSpawn | null {
  return roomSpawn
}

export function setRoomSpawn(spawn: RoomSpawn | null) {
  roomSpawn = spawn
}

/**
 * World direction of an object's local −Z, flattened on Y.
 *
 * `Object3D.getWorldDirection` returns local +Z (matrix column 2).
 * `Camera.getWorldDirection` already flips that to local −Z. Call the
 * Object3D method so a Blender camera exported as spawn is not flipped twice,
 * then negate. A straight-up look flattens to a zero vector; do not replace it.
 */
export function spawnLookDirection(
  object: THREE.Object3D,
  target = new THREE.Vector3(),
): THREE.Vector3 {
  THREE.Object3D.prototype.getWorldDirection.call(object, target)
  target.negate()
  target.y = 0
  if (target.lengthSq() > 1e-8) target.normalize()
  return target
}

export function readSpawnPose(spawn: THREE.Object3D): RoomSpawn {
  spawn.updateWorldMatrix(true, false)
  const position = new THREE.Vector3()
  spawn.getWorldPosition(position)
  const direction = spawnLookDirection(spawn)
  return { position, direction }
}

/**
 * Rig yaw that points local −Z along a planar direction.
 * (x, z) = (0, −1) → 0. Movement does not read this angle back.
 */
export function yawFromPlanarForward(direction: {
  x: number
  z: number
}): number {
  return Math.atan2(-direction.x, -direction.z)
}
