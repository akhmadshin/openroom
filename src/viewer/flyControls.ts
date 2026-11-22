import type * as THREE from 'three'

import type { FlyCamera } from './flyCamera'

/** Touches that start here move. Touches to the right of it look. */
const MOVE_ZONE = 0.5
const STICK_RADIUS = 56
/** Fraction of the stick radius that does not start moving. */
const DEAD_ZONE = 0.18

const FLY_KEYS = new Set([
  'KeyW',
  'KeyA',
  'KeyS',
  'KeyD',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
])

/**
 * Pointer and keys for the viewer Fly Camera. A left click on the scene
 * hides the cursor and the camera follows the mouse until Esc. A touch on
 * the left half is a move stick (up is forward, the same axes as WASD). A
 * touch on the right half looks, in the same direction as the mouse.
 * Right-click and the wheel do not move the camera.
 */
export function attachFlyControls(
  canvas: HTMLCanvasElement,
  camera: THREE.PerspectiveCamera,
  fly: FlyCamera,
  onReset?: () => void,
  onActivity?: () => void,
  moveStick?: HTMLElement | null,
) {
  const held = new Set<string>()
  const touches: { id: number; x: number; y: number }[] = []
  let moveTouch: {
    id: number
    originX: number
    originY: number
    strafe: number
    forward: number
    power: number
  } | null = null
  const knob = moveStick?.querySelector<HTMLElement>('[data-knob]') ?? null
  const axis = { x: 0, y: 0, z: 0 }
  const wake = () => onActivity?.()
  const looking = () => document.pointerLockElement === canvas
  // The lock recenters the cursor and the first delta is that jump.
  let ignoreWarp = false

  const releaseLook = () => {
    if (looking()) document.exitPointerLock()
  }

  const localPoint = (event: PointerEvent) => {
    const rect = canvas.getBoundingClientRect()
    return {
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
      width: rect.width,
    }
  }

  const hideStick = () => {
    if (!moveStick) return
    moveStick.style.display = ''
    if (knob) knob.style.transform = 'translate(-50%, -50%)'
  }

  const showStick = (
    originX: number,
    originY: number,
    dx: number,
    dy: number,
  ) => {
    if (!moveStick) return
    const dist = Math.hypot(dx, dy)
    const scale = dist > STICK_RADIUS ? STICK_RADIUS / dist : 1
    moveStick.style.display = 'block'
    moveStick.style.left = `${originX}px`
    moveStick.style.top = `${originY}px`
    if (knob) {
      knob.style.transform = `translate(calc(-50% + ${dx * scale}px), calc(-50% + ${dy * scale}px))`
    }
  }

  const capture = (id: number) => {
    try {
      canvas.setPointerCapture(id)
    } catch {
      // The id is already gone. The gesture still tracks events on the canvas.
    }
  }

  const release = (id: number) => {
    try {
      if (canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id)
    } catch {
      // Already released.
    }
  }

  const endMove = (id: number) => {
    if (!moveTouch || moveTouch.id !== id) return false
    release(id)
    moveTouch = null
    hideStick()
    wake()
    return true
  }

  const pointerDown = (event: PointerEvent) => {
    if (event.pointerType === 'mouse') {
      if (event.button !== 0 || looking()) return
      // The browser hides the cursor once the lock starts. Movement then
      // arrives as movementX/Y with no button held. The first delta is the
      // cursor recentering, so it is dropped.
      ignoreWarp = true
      const lock = canvas.requestPointerLock()
      void Promise.resolve(lock).catch(() => {
        ignoreWarp = false
      })
      return
    }
    if (event.pointerType !== 'touch') return
    event.preventDefault()
    const point = localPoint(event)
    capture(event.pointerId)
    if (!moveTouch && point.x < point.width * MOVE_ZONE) {
      moveTouch = {
        id: event.pointerId,
        originX: point.x,
        originY: point.y,
        strafe: 0,
        forward: 0,
        power: 0,
      }
      showStick(point.x, point.y, 0, 0)
      wake()
      return
    }
    touches.push({ id: event.pointerId, x: point.x, y: point.y })
  }

  const pointerUp = (event: PointerEvent) => {
    if (event.pointerType === 'mouse') return
    if (endMove(event.pointerId)) return
    const next = touches.filter((touch) => touch.id !== event.pointerId)
    touches.splice(0, touches.length, ...next)
    release(event.pointerId)
  }

  const pointerMove = (event: PointerEvent) => {
    if (event.pointerType !== 'touch') return
    if (moveTouch && event.pointerId === moveTouch.id) {
      const point = localPoint(event)
      const dx = point.x - moveTouch.originX
      const dy = point.y - moveTouch.originY
      const dist = Math.hypot(dx, dy)
      const power = Math.min(1, dist / STICK_RADIUS)
      if (power < DEAD_ZONE || dist === 0) {
        moveTouch.strafe = 0
        moveTouch.forward = 0
        moveTouch.power = 0
      } else {
        const scaled = (power - DEAD_ZONE) / (1 - DEAD_ZONE)
        moveTouch.strafe = dx / dist
        // Screen up is forward, the same direction as W.
        moveTouch.forward = -dy / dist
        moveTouch.power = scaled
      }
      showStick(moveTouch.originX, moveTouch.originY, dx, dy)
      wake()
      return
    }
    const touch = touches.find((entry) => entry.id === event.pointerId)
    if (!touch) return
    const point = localPoint(event)
    const dx = point.x - touch.x
    const dy = point.y - touch.y
    touch.x = point.x
    touch.y = point.y
    if (touches.length === 1) {
      fly.lookTouch(dx, dy)
      wake()
    }
  }

  const mouseMove = (event: MouseEvent) => {
    if (!looking()) return
    if (ignoreWarp) {
      ignoreWarp = false
      return
    }
    if (event.movementX === 0 && event.movementY === 0) return
    fly.lookPixels(event.movementX, event.movementY)
    wake()
  }

  const onLockChange = () => {
    if (!looking()) ignoreWarp = false
  }

  const onLockError = () => {
    ignoreWarp = false
  }

  const wheel = (event: WheelEvent) => {
    event.preventDefault()
  }

  const keyDown = (event: KeyboardEvent) => {
    if (event.key === 'Meta') {
      held.clear()
      wake()
      return
    }
    if (isTypingTarget(event.target)) return
    if (isModifier(event.code)) {
      held.add(event.code)
      wake()
      return
    }
    if (event.repeat) return
    if (
      event.code === 'KeyR' &&
      !event.shiftKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.metaKey
    ) {
      fly.reset()
      onReset?.()
      wake()
      event.preventDefault()
      return
    }
    if (!FLY_KEYS.has(event.code)) return
    held.add(event.code)
    wake()
    event.preventDefault()
  }

  const keyUp = (event: KeyboardEvent) => {
    if (!held.delete(event.code)) return
    wake()
  }

  const clearHeld = () => {
    const active = held.size > 0 || looking() || moveTouch !== null
    held.clear()
    releaseLook()
    if (moveTouch) endMove(moveTouch.id)
    for (const touch of touches) release(touch.id)
    touches.splice(0, touches.length)
    if (active) wake()
  }

  const onVisibility = () => {
    if (document.visibilityState === 'hidden') clearHeld()
  }

  const contextMenu = (event: Event) => {
    event.preventDefault()
  }

  canvas.addEventListener('pointerdown', pointerDown, { passive: false })
  canvas.addEventListener('pointerup', pointerUp)
  canvas.addEventListener('pointercancel', pointerUp)
  canvas.addEventListener('pointermove', pointerMove, { passive: false })
  canvas.addEventListener('wheel', wheel, { passive: false })
  canvas.addEventListener('contextmenu', contextMenu)
  document.addEventListener('mousemove', mouseMove)
  document.addEventListener('pointerlockchange', onLockChange)
  document.addEventListener('pointerlockerror', onLockError)
  window.addEventListener('keydown', keyDown, true)
  window.addEventListener('keyup', keyUp, true)
  window.addEventListener('blur', clearHeld)
  document.addEventListener('visibilitychange', onVisibility)

  return {
    update(dt: number) {
      fillAxis(held, axis)
      let multiplier = moveMultiplier(held)
      if (moveTouch) {
        axis.x = moveTouch.strafe
        axis.y = 0
        axis.z = moveTouch.forward
        multiplier = moveTouch.power
      }
      fly.setMove(axis.x, axis.y, axis.z, multiplier)
      fly.update(dt, camera)
    },
    dispose() {
      releaseLook()
      if (moveTouch) endMove(moveTouch.id)
      else hideStick()
      for (const touch of touches) release(touch.id)
      canvas.removeEventListener('pointerdown', pointerDown)
      canvas.removeEventListener('pointerup', pointerUp)
      canvas.removeEventListener('pointercancel', pointerUp)
      canvas.removeEventListener('pointermove', pointerMove)
      canvas.removeEventListener('wheel', wheel)
      canvas.removeEventListener('contextmenu', contextMenu)
      document.removeEventListener('mousemove', mouseMove)
      document.removeEventListener('pointerlockchange', onLockChange)
      document.removeEventListener('pointerlockerror', onLockError)
      window.removeEventListener('keydown', keyDown, true)
      window.removeEventListener('keyup', keyUp, true)
      window.removeEventListener('blur', clearHeld)
      document.removeEventListener('visibilitychange', onVisibility)
    },
  }
}

function fillAxis(
  held: Set<string>,
  axis: { x: number; y: number; z: number },
) {
  axis.x =
    (held.has('KeyD') ? 1 : 0) -
    (held.has('KeyA') ? 1 : 0) +
    ((held.has('ArrowRight') ? 1 : 0) - (held.has('ArrowLeft') ? 1 : 0))
  axis.y = 0
  axis.z =
    (held.has('KeyW') ? 1 : 0) -
    (held.has('KeyS') ? 1 : 0) +
    ((held.has('ArrowUp') ? 1 : 0) - (held.has('ArrowDown') ? 1 : 0))
}

function moveMultiplier(held: Set<string>) {
  if (held.has('ShiftLeft') || held.has('ShiftRight')) return 4
  if (held.has('ControlLeft') || held.has('ControlRight')) return 0.25
  return 1
}

function isModifier(code: string) {
  return (
    code === 'ShiftLeft' ||
    code === 'ShiftRight' ||
    code === 'ControlLeft' ||
    code === 'ControlRight'
  )
}

function isTypingTarget(target: EventTarget | null) {
  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement
  ) {
    return true
  }
  return target instanceof HTMLElement && target.isContentEditable
}
