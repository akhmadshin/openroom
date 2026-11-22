import * as THREE from 'three'

/**
 * SuperSplat viewer Fly Camera (playcanvas/supersplat-viewer fly-controller
 * and keyboard-mouse). This is not the editor fly mode. Yaw and pitch are
 * written onto the camera, and movement is read back from that camera
 * matrix, then flattened so world Y stays locked. Mouse look arrives as
 * pixel deltas from pointer lock in flyControls. When a room has a collision
 * mesh, setWallBlock stops that horizontal move against it.
 */
/** Longer-side field of view in degrees. Three.js `camera.fov` is the derived vertical value. */
export const FLY_FOV = 115

/**
 * Vertical degrees for a longer-side field of view.
 * Wide viewports keep `longerSideDegrees` across the width.
 * A zero width or height uses aspect 1, so vertical stays the longer-side fov.
 */
export function verticalFov(
  longerSideDegrees: number,
  width: number,
  height: number,
): number {
  if (!(width > 0) || !(height > 0) || height > width) return longerSideDegrees
  const half = THREE.MathUtils.degToRad(longerSideDegrees) * 0.5
  return THREE.MathUtils.radToDeg(
    2 * Math.atan(Math.tan(half) * (height / width)),
  )
}

const ANGLE_DAMPING = 0.95
// Stay off exactly ±90 so YXZ does not lose yaw at the pole.
const MIN_PITCH = -89.9
const MAX_PITCH = 89.9
const DEFAULT_SPEED = 4
const MIN_SPEED = 0.1
const MAX_SPEED = 30
const MIN_FOV = 20
const MAX_FOV = 120
const ACCEL_DAMPING = 0.992
const DECEL_DAMPING = 0.993
const VELOCITY_STOP = 1e-4
/** Remaining look error, in degrees, that no longer needs another frame. */
const SETTLE_ANGLE = 1e-3
const ORBIT_SPEED = 18
const MOUSE_SENSITIVITY = 0.5
const TOUCH_SENSITIVITY = 1.5
const DISPLACEMENT_SCALE = 1 / 60
const FRAME_AZIMUTH = -45
const FRAME_ELEVATION = -10

const _offset = new THREE.Vector3()
const _look = new THREE.Vector3()
const _forward = new THREE.Vector3()
const _right = new THREE.Vector3()
const _axis = new THREE.Vector3()
const _targetVelocity = new THREE.Vector3()
const _beforeMove = new THREE.Vector3()
const _probe = new THREE.PerspectiveCamera()

export type WallBlock = (next: THREE.Vector3, previous: THREE.Vector3) => void

export class FlyCamera {
  readonly position = new THREE.Vector3()
  /** Degrees, damped. Pitch is rotation about camera X, yaw about Y. */
  pitch = 0
  yaw = 0
  sceneRadius = 1
  readonly sceneCenter = new THREE.Vector3()

  private targetPitch = 0
  private targetYaw = 0
  private readonly velocity = new THREE.Vector3()
  private moveX = 0
  private moveY = 0
  private moveZ = 0
  private moveMultiplier = 1
  private moveSpeed = DEFAULT_SPEED
  /** Longer-side field of view in degrees. `apply` turns this into `camera.fov`. */
  private longerSideFov = FLY_FOV
  private readonly spawnPosition = new THREE.Vector3()
  private spawnPitch = 0
  private spawnYaw = 0
  private hasSpawn = false
  /** World height. Movement never changes it; place() sets it. */
  private lockedY = 0
  /** Horizontal stop against the room collision mesh. Null when there is none. */
  private wallBlock: WallBlock | null = null
  /** Vertical degrees last assigned to `camera.fov`. Look scale is this over 120. */
  private verticalDegrees = FLY_FOV

  /** Near and far planes. Does not move the camera. */
  setBounds(center: THREE.Vector3, radius: number) {
    this.sceneCenter.copy(center)
    this.sceneRadius = Number.isFinite(radius) ? Math.max(radius, 1e-3) : 1
  }

  /**
   * Catalog spawn. `feet` is on the floor; the camera sits `eyeHeight` above
   * it. The quaternion is a camera pose: local −Z is the look. R returns here.
   */
  enterFromSpawn(
    feetX: number,
    feetY: number,
    feetZ: number,
    quaternion: readonly [number, number, number, number],
    eyeHeight: number,
  ) {
    const pose = poseFromSpawn(feetX, feetY, feetZ, quaternion, eyeHeight)
    if (!pose) return false
    this.setEntry(pose.x, pose.y, pose.z, pose.pitch, pose.yaw)
    this.goToEntry()
    return true
  }

  /** Remember the pose R returns to. Does not move the camera. */
  setEntry(x: number, y: number, z: number, pitch: number, yaw: number) {
    if (![x, y, z, pitch, yaw].every(Number.isFinite)) return
    this.spawnPosition.set(x, y, z)
    this.spawnPitch = clamp(pitch, MIN_PITCH, MAX_PITCH)
    this.spawnYaw = yaw
    this.hasSpawn = true
  }

  /** Move to the remembered start and lock Y to that height. */
  goToEntry() {
    if (!this.hasSpawn) return
    this.place(this.spawnPosition, this.spawnPitch, this.spawnYaw)
  }

  /** Locked world height, in meters. */
  setHeight(y: number) {
    if (!Number.isFinite(y)) return
    this.lockedY = y
    this.position.y = y
    this.keepOutsideWalls()
  }

  /**
   * Horizontal collision against the drawn room mesh. `block` may change
   * x and z. Null clears it. Does not change the look.
   */
  setWallBlock(block: WallBlock | null) {
    this.wallBlock = block
    this.keepOutsideWalls()
  }

  /** Cruise speed in meters per second, before Shift or Ctrl. */
  setSpeed(speed: number) {
    if (!Number.isFinite(speed)) return
    this.moveSpeed = clamp(speed, MIN_SPEED, MAX_SPEED)
  }

  /** Longer-side field of view in degrees. Does not move the camera. */
  setFov(fov: number) {
    if (!Number.isFinite(fov)) return
    this.longerSideFov = clamp(fov, MIN_FOV, MAX_FOV)
  }

  /**
   * Fallback when the catalog has no spawn. Three-quarter view that fits
   * `radius` in the 16:9 vertical field of view. Outlier centers make this far.
   */
  frame(center: THREE.Vector3, radius: number) {
    const safeRadius = Number.isFinite(radius) ? Math.max(radius, 1e-3) : 1
    const vertical = verticalFov(FLY_FOV, 16, 9)
    const distance =
      safeRadius / Math.sin(THREE.MathUtils.degToRad(vertical) * 0.5)
    focusOffset(FRAME_AZIMUTH, FRAME_ELEVATION, _offset)
    _probe.rotation.order = 'YXZ'
    _probe.up.set(0, 1, 0)
    _probe.position.copy(center).addScaledVector(_offset, distance)
    _probe.lookAt(center)
    _probe.updateMatrixWorld(true)
    _probe.getWorldDirection(_look)
    const pitch = THREE.MathUtils.radToDeg(Math.asin(clamp(_look.y, -1, 1)))
    const yaw = THREE.MathUtils.radToDeg(Math.atan2(-_look.x, -_look.z))
    this.setBounds(center, safeRadius)
    this.place(_probe.position, pitch, yaw)
    this.rememberSpawn()
  }

  /** R. Instant return to the catalog spawn, or the framed pose if it is missing. */
  reset() {
    if (!this.hasSpawn) return
    this.place(this.spawnPosition, this.spawnPitch, this.spawnYaw)
  }

  place(position: THREE.Vector3, pitchDeg: number, yawDeg: number) {
    this.position.copy(position)
    this.pitch = clamp(pitchDeg, MIN_PITCH, MAX_PITCH)
    this.yaw = yawDeg
    this.targetPitch = this.pitch
    this.targetYaw = this.yaw
    this.velocity.set(0, 0, 0)
    this.moveX = 0
    this.moveY = 0
    this.moveZ = 0
    this.moveMultiplier = 1
    this.lockedY = this.position.y
    this.keepOutsideWalls()
  }

  /** Mouse look. `dx` right and `dy` down, in CSS pixels. */
  lookPixels(dx: number, dy: number) {
    this.addLook(dx, dy, MOUSE_SENSITIVITY)
  }

  /** One-finger drag. `dx` right and `dy` down, same direction as the mouse. */
  lookTouch(dx: number, dy: number) {
    this.addLook(dx, dy, TOUCH_SENSITIVITY)
  }

  /**
   * Held-key axis before normalization. `x` is right, `z` is along the
   * horizontal look. `y` is ignored: world Y is locked. Diagonal is
   * normalized in `update`.
   */
  setMove(x: number, y: number, z: number, multiplier: number) {
    this.moveX = x
    this.moveY = y
    this.moveZ = z
    this.moveMultiplier = multiplier
  }

  /** False once look and velocity have finished damping and no key is held. */
  needsFrame(): boolean {
    if (this.moveX !== 0 || this.moveY !== 0 || this.moveZ !== 0) return true
    if (this.velocity.lengthSq() > 0) return true
    if (angleDistance(this.pitch, this.targetPitch) > SETTLE_ANGLE) return true
    if (angleDistance(this.yaw, this.targetYaw) > SETTLE_ANGLE) return true
    return false
  }

  update(dt: number, camera: THREE.PerspectiveCamera) {
    const step = Number.isFinite(dt) && dt > 0 ? dt : 0
    this.dampAngles(step)
    this.integrateVelocity(step)
    this.writeOrientation(camera)
    camera.getWorldDirection(_forward)
    _right.setFromMatrixColumn(camera.matrixWorld, 0)
    // World Y is locked. Read the heading from the camera, then drop pitch.
    _forward.y = 0
    _right.y = 0
    if (_right.lengthSq() > 1e-8) _right.normalize()
    else _right.set(1, 0, 0)
    if (_forward.lengthSq() > 1e-8) _forward.normalize()
    else _forward.set(_right.z, 0, -_right.x)
    const mx = this.velocity.x * step
    const mz = this.velocity.z * step
    _beforeMove.set(this.position.x, this.lockedY, this.position.z)
    this.position.addScaledVector(_right, mx)
    this.position.addScaledVector(_forward, mz)
    this.position.y = this.lockedY
    this.wallBlock?.(this.position, _beforeMove)
    this.position.y = this.lockedY
  }

  /** Push x/z out of the collision mesh. Y stays locked. */
  private keepOutsideWalls() {
    if (!this.wallBlock) return
    _beforeMove.copy(this.position)
    this.wallBlock(this.position, _beforeMove)
    this.position.y = this.lockedY
  }

  apply(camera: THREE.PerspectiveCamera, width: number, height: number) {
    const aspect = width > 0 && height > 0 ? width / height : 1
    const fov = verticalFov(this.longerSideFov, width, height)
    const radius = Math.max(this.sceneRadius, 1e-3)
    const reach = this.position.distanceTo(this.sceneCenter) + radius
    const near = Math.min(0.05, Math.max(0.01, radius * 0.001))
    const far = Math.max(500, radius * 20, reach * 20)
    const projectionChanged =
      camera.aspect !== aspect ||
      camera.fov !== fov ||
      camera.near !== near ||
      camera.far !== far
    camera.aspect = aspect
    camera.fov = fov
    this.verticalDegrees = fov
    camera.near = near
    camera.far = far
    this.writeOrientation(camera)
    if (projectionChanged) camera.updateProjectionMatrix()
  }

  private addLook(dx: number, dy: number, sensitivity: number) {
    const scale =
      ORBIT_SPEED *
      (this.verticalDegrees / 120) *
      sensitivity *
      DISPLACEMENT_SCALE
    this.targetYaw -= dx * scale
    this.targetPitch = clamp(
      this.targetPitch - dy * scale,
      MIN_PITCH,
      MAX_PITCH,
    )
  }

  private dampAngles(dt: number) {
    if (dt <= 0) return
    const t = damp(ANGLE_DAMPING, dt)
    this.yaw = mod(this.yaw, 360)
    this.targetYaw = mod(this.targetYaw, 360)
    this.pitch = lerpAngle(this.pitch, this.targetPitch, t)
    this.yaw = lerpAngle(this.yaw, this.targetYaw, t)
    this.pitch = clamp(this.pitch, MIN_PITCH, MAX_PITCH)
  }

  private integrateVelocity(dt: number) {
    _axis.set(this.moveX, this.moveY, this.moveZ)
    const length = _axis.length()
    if (length > 1e-8) _axis.multiplyScalar(1 / length)
    else _axis.set(0, 0, 0)
    _targetVelocity
      .copy(_axis)
      .multiplyScalar(this.moveSpeed * this.moveMultiplier)
    const damping =
      _targetVelocity.lengthSq() > this.velocity.lengthSq()
        ? ACCEL_DAMPING
        : DECEL_DAMPING
    const t = dt > 0 ? damp(damping, dt) : 0
    this.velocity.lerpVectors(this.velocity, _targetVelocity, t)
    if (
      _targetVelocity.lengthSq() === 0 &&
      this.velocity.lengthSq() < VELOCITY_STOP
    ) {
      this.velocity.set(0, 0, 0)
    }
  }

  private writeOrientation(camera: THREE.PerspectiveCamera) {
    camera.up.set(0, 1, 0)
    camera.position.copy(this.position)
    camera.rotation.set(
      THREE.MathUtils.degToRad(this.pitch),
      THREE.MathUtils.degToRad(this.yaw),
      0,
      'YXZ',
    )
    camera.updateMatrixWorld(true)
  }

  private rememberSpawn() {
    this.spawnPosition.copy(this.position)
    this.spawnPitch = this.pitch
    this.spawnYaw = this.yaw
    this.hasSpawn = true
  }
}

/**
 * Camera pose for a catalog spawn. Feet stay on the floor; the camera is
 * `eyeHeight` above them. Local −Z of `quaternion` is the look.
 */
export function poseFromSpawn(
  feetX: number,
  feetY: number,
  feetZ: number,
  quaternion: readonly [number, number, number, number],
  eyeHeight: number,
) {
  _probe.rotation.order = 'YXZ'
  _probe.up.set(0, 1, 0)
  _probe.position.set(feetX, feetY + eyeHeight, feetZ)
  _probe.quaternion.set(
    quaternion[0],
    quaternion[1],
    quaternion[2],
    quaternion[3],
  )
  if (_probe.quaternion.lengthSq() < 1e-8) return null
  _probe.quaternion.normalize()
  return {
    x: _probe.position.x,
    y: _probe.position.y,
    z: _probe.position.z,
    pitch: THREE.MathUtils.radToDeg(_probe.rotation.x),
    yaw: THREE.MathUtils.radToDeg(_probe.rotation.y),
  }
}

/** Unit offset from the framed point to the camera. Azimuth 0, elevation 0 is +Z. */
function focusOffset(azimDeg: number, elevDeg: number, target: THREE.Vector3) {
  const elev = THREE.MathUtils.degToRad(elevDeg)
  const azim = THREE.MathUtils.degToRad(azimDeg)
  const cosElev = Math.cos(-elev)
  const sinElev = Math.sin(-elev)
  const cosAzim = Math.cos(-azim)
  const sinAzim = Math.sin(-azim)
  target.set(-cosElev * sinAzim, sinElev, cosElev * cosAzim)
}

function damp(damping: number, dt: number) {
  return 1 - Math.pow(damping, dt * 1000)
}

function mod(n: number, m: number) {
  return ((n % m) + m) % m
}

function lerpAngle(a: number, b: number, alpha: number) {
  if (b - a > 180) b -= 360
  if (b - a < -180) b += 360
  return a + (b - a) * alpha
}

function clamp(value: number, min: number, max: number) {
  if (value < min) return min
  if (value > max) return max
  return value
}

function angleDistance(a: number, b: number) {
  const raw = Math.abs(b - a) % 360
  return raw > 180 ? 360 - raw : raw
}
