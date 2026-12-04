import type { Room } from '../rooms/types'
import type { FlyCamera } from './flyCamera'
import { FLY_FOV, poseFromSpawn } from './flyCamera'

export type ViewerSettings = {
  height: number
  startX: number
  startY: number
  startZ: number
  pitch: number
  yaw: number
  speed: number
  fov: number
  /** Multisample the splat target. Off unless the user turns it on. */
  antialias: boolean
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

const DEFAULT_SPEED = 2
const DEFAULT_ANTIALIAS = false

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
    fov: FLY_FOV,
    antialias: DEFAULT_ANTIALIAS,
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
    fov: clamp(settings.fov, 20, 120),
    antialias: settings.antialias === true,
  }
}

export function applyViewerSettings(fly: FlyCamera, settings: ViewerSettings) {
  const next = normalizeSettings(settings)
  fly.setSpeed(next.speed)
  fly.setFov(next.fov)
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
  return `RoomTour3d.viewer.${roomId}`
}

function readSaved(roomId: string): ViewerSettings | null {
  if (typeof localStorage === 'undefined') return null
  const raw = localStorage.getItem(storageKey(roomId))
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    const settings = settingsFromSaved(parsed)
    if (!settings) return null
    return normalizeSettings(settings)
  } catch {
    return null
  }
}

function settingsFromSaved(value: unknown): ViewerSettings | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  const numbers = {} as Record<(typeof FIELDS)[number], number>
  for (const field of FIELDS) {
    const item = record[field]
    if (typeof item !== 'number' || !Number.isFinite(item)) return null
    numbers[field] = item
  }
  let fov = FLY_FOV
  if ('fov' in record) {
    if (typeof record.fov !== 'number' || !Number.isFinite(record.fov)) {
      return null
    }
    fov = record.fov
  }
  let antialias = DEFAULT_ANTIALIAS
  if ('antialias' in record) {
    if (typeof record.antialias !== 'boolean') return null
    antialias = record.antialias
  }
  return { ...numbers, fov, antialias }
}
