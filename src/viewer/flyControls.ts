import type * as THREE from 'three'

import type { FlyCamera } from './flyCamera'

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
 * Pointer and keys for the viewer Fly Camera. Left-drag looks. Right-click
 * and the wheel do not move the camera. WASD does not turn on pointer lock.
 */
export function attachFlyControls(
  canvas: HTMLCanvasElement,
  camera: THREE.PerspectiveCamera,
  fly: FlyCamera,
  onReset?: () => void,
  onActivity?: () => void,
) {
  let leftDown = false
  let pointerId = -1
  let lastX = 0
  let lastY = 0
  const held = new Set<string>()
  const touches: { id: number; x: number; y: number }[] = []
  const axis = { x: 0, y: 0, z: 0 }
  const wake = () => onActivity?.()

  const releaseMouse = (id: number) => {
    leftDown = false
    if (canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id)
  }

  const pointerDown = (event: PointerEvent) => {
    if (event.pointerType === 'mouse') {
      if (event.button !== 0) return
      canvas.setPointerCapture(event.pointerId)
      pointerId = event.pointerId
      leftDown = true
      lastX = event.offsetX
      lastY = event.offsetY
      return
    }
    if (event.pointerType !== 'touch') return
    if (touches.length === 0) canvas.setPointerCapture(event.pointerId)
    touches.push({ id: event.pointerId, x: event.offsetX, y: event.offsetY })
  }

  const pointerUp = (event: PointerEvent) => {
    if (event.pointerType === 'mouse') {
      if (event.button !== 0) return
      leftDown = false
      releaseMouse(event.pointerId)
      return
    }
    const next = touches.filter((touch) => touch.id !== event.pointerId)
    touches.splice(0, touches.length, ...next)
    if (touches.length === 0 && canvas.hasPointerCapture(event.pointerId)) {
      canvas.releasePointerCapture(event.pointerId)
    }
  }

  const pointerMove = (event: PointerEvent) => {
    if (event.pointerType === 'mouse') {
      if (!leftDown || event.pointerId !== pointerId) return
      const dx = event.offsetX - lastX
      const dy = event.offsetY - lastY
      lastX = event.offsetX
      lastY = event.offsetY
      if ((event.buttons & 1) === 0) {
        releaseMouse(event.pointerId)
        return
      }
      fly.lookPixels(dx, dy)
      wake()
      return
    }
    const touch = touches.find((entry) => entry.id === event.pointerId)
    if (!touch) return
    const dx = event.offsetX - touch.x
    const dy = event.offsetY - touch.y
    touch.x = event.offsetX
    touch.y = event.offsetY
    if (touches.length === 1) {
      fly.lookTouch(dx, dy)
      wake()
    }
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
    const active = held.size > 0 || leftDown
    held.clear()
    leftDown = false
    if (active) wake()
  }

  const onVisibility = () => {
    if (document.visibilityState === 'hidden') clearHeld()
  }

  const contextMenu = (event: Event) => {
    event.preventDefault()
  }

  canvas.addEventListener('pointerdown', pointerDown)
  canvas.addEventListener('pointerup', pointerUp)
  canvas.addEventListener('pointercancel', pointerUp)
  canvas.addEventListener('pointermove', pointerMove)
  canvas.addEventListener('wheel', wheel, { passive: false })
  canvas.addEventListener('contextmenu', contextMenu)
  window.addEventListener('keydown', keyDown, true)
  window.addEventListener('keyup', keyUp, true)
  window.addEventListener('blur', clearHeld)
  document.addEventListener('visibilitychange', onVisibility)

  return {
    update(dt: number) {
      fillAxis(held, axis)
      fly.setMove(axis.x, axis.y, axis.z, moveMultiplier(held))
      fly.update(dt, camera)
    },
    dispose() {
      if (pointerId !== -1 && canvas.hasPointerCapture(pointerId)) {
        canvas.releasePointerCapture(pointerId)
      }
      canvas.removeEventListener('pointerdown', pointerDown)
      canvas.removeEventListener('pointerup', pointerUp)
      canvas.removeEventListener('pointercancel', pointerUp)
      canvas.removeEventListener('pointermove', pointerMove)
      canvas.removeEventListener('wheel', wheel)
      canvas.removeEventListener('contextmenu', contextMenu)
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
