import RAPIER from '@dimforge/rapier3d-compat'
import type {
  Collider,
  KinematicCharacterController,
  RigidBody,
  World,
} from '@dimforge/rapier3d-compat'

export const GRAVITY_Y = -9.81
export const FIXED_DT = 1 / 60
export const MAX_FRAME_DT = 0.05
export const CAPSULE_RADIUS = 0.3
export const CAPSULE_HALF_HEIGHT = (1.7 - 2 * CAPSULE_RADIUS) / 2
export const CAPSULE_CENTER_ABOVE_FEET = CAPSULE_HALF_HEIGHT + CAPSULE_RADIUS

const MAX_SLOPE_CLIMB = (50 * Math.PI) / 180

let initPromise: Promise<void> | null = null

/** One WASM init for the page. Call this before `new RAPIER.World`. */
export function initRapier(): Promise<void> {
  if (!initPromise) {
    initPromise = RAPIER.init().catch((error: unknown) => {
      initPromise = null
      throw error
    })
  }
  return initPromise
}

export type Feet = { x: number; y: number; z: number }

export type WalkSimulation = {
  world: World
  body: RigidBody
  collider: Collider
  controller: KinematicCharacterController
  verticalVelocity: number
}

export function createWalkSimulation(
  vertices: Float32Array,
  indices: Uint32Array,
  feet: Feet,
): WalkSimulation {
  const world = new RAPIER.World({ x: 0, y: GRAVITY_Y, z: 0 })
  try {
    world.timestep = FIXED_DT
    const fixed = world.createRigidBody(RAPIER.RigidBodyDesc.fixed())
    world.createCollider(RAPIER.ColliderDesc.trimesh(vertices, indices), fixed)

    const body = world.createRigidBody(
      RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(
        feet.x,
        feet.y + CAPSULE_CENTER_ABOVE_FEET,
        feet.z,
      ),
    )
    const collider = world.createCollider(
      RAPIER.ColliderDesc.capsule(CAPSULE_HALF_HEIGHT, CAPSULE_RADIUS),
      body,
    )
    const controller = world.createCharacterController(0.02)
    controller.setUp({ x: 0, y: 1, z: 0 })
    controller.enableAutostep(0.3, 0.2, true)
    controller.enableSnapToGround(0.3)
    controller.setMaxSlopeClimbAngle(MAX_SLOPE_CLIMB)
    controller.setSlideEnabled(true)
    return {
      world,
      body,
      collider,
      controller,
      verticalVelocity: 0,
    }
  } catch (error) {
    world.free()
    throw error
  }
}

/** `World.free` also frees the character controller it created. */
export function freeWalkSimulation(simulation: WalkSimulation) {
  simulation.world.free()
}

/** Place the capsule on `feet` without a collision response. */
export function teleportWalk(simulation: WalkSimulation, feet: Feet) {
  simulation.verticalVelocity = 0
  simulation.body.setNextKinematicTranslation({
    x: feet.x,
    y: feet.y + CAPSULE_CENTER_ABOVE_FEET,
    z: feet.z,
  })
  simulation.world.step()
}

/**
 * One fixed step. The returned feet and the body translation are the same
 * pose: the body sits `CAPSULE_CENTER_ABOVE_FEET` above the feet.
 */
export function stepWalk(
  simulation: WalkSimulation,
  wish: { x: number; z: number },
  dt: number,
): Feet {
  simulation.verticalVelocity += GRAVITY_Y * dt
  simulation.controller.computeColliderMovement(simulation.collider, {
    x: wish.x * dt,
    y: simulation.verticalVelocity * dt,
    z: wish.z * dt,
  })
  const movement = simulation.controller.computedMovement()
  const mx = movement.x
  const my = movement.y
  const mz = movement.z
  const grounded = simulation.controller.computedGrounded()
  const center = simulation.body.translation()
  const feet = {
    x: center.x + mx,
    y: center.y + my - CAPSULE_CENTER_ABOVE_FEET,
    z: center.z + mz,
  }
  simulation.body.setNextKinematicTranslation({
    x: feet.x,
    y: feet.y + CAPSULE_CENTER_ABOVE_FEET,
    z: feet.z,
  })
  if (grounded && simulation.verticalVelocity < 0) {
    simulation.verticalVelocity = 0
  }
  simulation.world.step()
  return feet
}
