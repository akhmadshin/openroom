import type { Room } from '../rooms/types'
import type { FlyCamera } from './flyCamera'
import { poseFromSpawn } from './flyCamera'

export type ViewerSettings = {
  height: number
  startX: number
  startY: number
  startZ: number
  pitch: number
  yaw: number
  speed: number
}

const FIELDS = [
  'height',
  'startX',
  'startY',
  'startZ',
  'pitch',
  'yaw',
  'speed',
] as const

const DEFAULT_SPEED = 4

export function settingsFromRoom(room: Room): ViewerSettings {
  const spawn = room.spawn
  const pose = spawn
    ? poseFromSpawn(
        spawn.position[0],
        spawn.position[1],
        spawn.position[2],
        spawn.quaternion,
        room.eyeHeight,
      )
    : null
  const height = pose?.y ?? room.eyeHeight
  return {
    height,
    startX: pose?.x ?? 0,
    startY: height,
    startZ: pose?.z ?? 0,
    pitch: pose?.pitch ?? 0,
    yaw: pose?.yaw ?? 0,
    speed: DEFAULT_SPEED,
  }
}

export function loadViewerSettings(room: Room): ViewerSettings {
  return readSaved(room.id) ?? settingsFromRoom(room)
}

export function hasSavedSettings(roomId: string) {
  return readSaved(roomId) !== null
}

export function writeViewerSettings(roomId: string, settings: ViewerSettings) {
  if (typeof localStorage === 'undefined') return
  localStorage.setItem(storageKey(roomId), JSON.stringify(settings))
}

export function clearViewerSettings(roomId: string) {
  if (typeof localStorage === 'undefined') return
  localStorage.removeItem(storageKey(roomId))
}

export function normalizeSettings(settings: ViewerSettings): ViewerSettings {
  return {
    ...settings,
    pitch: clamp(settings.pitch, -89.9, 89.9),
    speed: clamp(settings.speed, 0.1, 30),
  }
}

export function applyViewerSettings(fly: FlyCamera, settings: ViewerSettings) {
  const next = normalizeSettings(settings)
  fly.setSpeed(next.speed)
  fly.setEntry(next.startX, next.startY, next.startZ, next.pitch, next.yaw)
  fly.goToEntry()
  fly.setHeight(next.height)
}

function clamp(value: number, min: number, max: number) {
  if (value < min) return min
  if (value > max) return max
  return value
}

function storageKey(roomId: string) {
  return `openroom.viewer.${roomId}`
}

function readSaved(roomId: string): ViewerSettings | null {
  if (typeof localStorage === 'undefined') return null
  const raw = localStorage.getItem(storageKey(roomId))
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isSettings(parsed)) return null
    return normalizeSettings(parsed)
  } catch {
    return null
  }
}

function isSettings(value: unknown): value is ViewerSettings {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return FIELDS.every(
    (field) =>
      typeof record[field] === 'number' && Number.isFinite(record[field]),
  )
}
