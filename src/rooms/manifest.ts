import type {
  BackgroundColor,
  Room,
  SpawnPose,
  SplatPosition,
  SplatQuaternion,
} from './types'
import { DEFAULT_EYE_HEIGHT, DEFAULT_WALK_SPEED } from './types'

/** Prefix a site-root path when the app is published under a subpath. */
export function publicUrl(path: string): string {
  if (!path.startsWith('/') || path.startsWith('//')) return path
  return `${import.meta.env.BASE_URL}${path.slice(1)}`
}

export const ROOM_MANIFEST_URL = publicUrl('/rooms/index.json')

const SLUG = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/

export async function loadRooms(): Promise<Room[]> {
  let response: Response
  try {
    response = await fetch(ROOM_MANIFEST_URL)
  } catch (cause) {
    throw new Error(`Failed to fetch ${ROOM_MANIFEST_URL}`, { cause })
  }

  if (!response.ok) {
    throw new Error(`Failed to load ${ROOM_MANIFEST_URL} (${response.status})`)
  }

  let body: unknown
  try {
    body = await response.json()
  } catch (cause) {
    throw new Error(`${ROOM_MANIFEST_URL} is not valid JSON`, { cause })
  }

  return parseRoomManifest(body)
}

export async function getRoom(id: string): Promise<Room | undefined> {
  const rooms = await loadRooms()
  return rooms.find((room) => room.id === id)
}

export function parseRoomManifest(body: unknown): Room[] {
  if (!isRecord(body) || !Array.isArray(body.rooms)) {
    throw new Error('rooms must be an array')
  }

  const seen = new Set<string>()
  const rooms: Room[] = []
  for (let index = 0; index < body.rooms.length; index++) {
    rooms.push(parseRoom(body.rooms[index], index, seen))
  }
  return rooms
}

function parseRoom(entry: unknown, index: number, seen: Set<string>): Room {
  if (!isRecord(entry)) {
    throw new Error(`rooms[${index}] must be an object`)
  }

  const id = readString(entry, 'id', index)
  if (!SLUG.test(id)) {
    throw new Error(`rooms[${index}].id must be a url slug`)
  }
  if (seen.has(id)) {
    throw new Error(`rooms[${index}].id duplicates "${id}"`)
  }
  seen.add(id)

  const title = readString(entry, 'title', index)
  const splat = publicUrl(readSplatUrl(entry, index))
  const collisionPath = readOptionalAssetUrl(entry, 'collision', index, '.glb')
  const skyboxPath = readOptionalAssetUrl(entry, 'skybox', index, '.webp')
  const collision = collisionPath ? publicUrl(collisionPath) : undefined
  const skybox = skyboxPath ? publicUrl(skyboxPath) : undefined
  const eyeHeight = readOptionalNumber(
    entry,
    'eyeHeight',
    index,
    DEFAULT_EYE_HEIGHT,
  )
  const walkSpeed = readOptionalNumber(
    entry,
    'walkSpeed',
    index,
    DEFAULT_WALK_SPEED,
  )
  const splatQuaternion = readQuaternion(entry, index)
  const splatPosition = readPosition(entry, index, 'splatPosition')
  const collisionPosition = readPosition(entry, index, 'collisionPosition')
  const backgroundColor = readBackgroundColor(entry, index)
  const spawn = readSpawn(entry, index)

  const room: Room = { id, title, splat, eyeHeight, walkSpeed }
  if (collision) {
    room.collision = collision
  }
  if (skybox) {
    room.skybox = skybox
  }
  if (splatQuaternion) {
    room.splatQuaternion = splatQuaternion
  }
  if (splatPosition) {
    room.splatPosition = splatPosition
  }
  if (collisionPosition) {
    room.collisionPosition = collisionPosition
  }
  if (backgroundColor) {
    room.backgroundColor = backgroundColor
  }
  if (spawn) {
    room.spawn = spawn
  }
  return room
}

function readString(
  room: Record<string, unknown>,
  field: 'id' | 'title' | 'splat' | 'collision' | 'skybox',
  index: number,
): string {
  const value = room[field]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`rooms[${index}].${field} must be a non-empty string`)
  }
  return value
}

function readOptionalAssetUrl(
  room: Record<string, unknown>,
  field: 'collision' | 'skybox',
  index: number,
  extension: '.glb' | '.webp',
): string | undefined {
  if (!Object.hasOwn(room, field) || room[field] === undefined) {
    return undefined
  }
  return readAssetUrl(room, field, index, extension)
}

function readSplatUrl(room: Record<string, unknown>, index: number): string {
  const value = readString(room, 'splat', index)
  const path = pathnameOf(value).toLowerCase()
  if (
    !isAbsoluteUrl(value) ||
    !(path.endsWith('.spz') || path.endsWith('.ply'))
  ) {
    throw new Error(
      `rooms[${index}].splat must be an absolute URL to a .spz or .ply file`,
    )
  }
  return value
}

function readAssetUrl(
  room: Record<string, unknown>,
  field: 'splat' | 'collision' | 'skybox',
  index: number,
  extension: '.spz' | '.ply' | '.glb' | '.webp',
): string {
  const value = readString(room, field, index)
  if (
    !isAbsoluteUrl(value) ||
    !pathnameOf(value).toLowerCase().endsWith(extension)
  ) {
    throw new Error(
      `rooms[${index}].${field} must be an absolute URL to a ${extension} file`,
    )
  }
  return value
}

function readOptionalNumber(
  room: Record<string, unknown>,
  field: 'eyeHeight' | 'walkSpeed',
  index: number,
  fallback: number,
): number {
  if (!Object.hasOwn(room, field) || room[field] === undefined) {
    return fallback
  }
  const value = room[field]
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`rooms[${index}].${field} must be a finite number`)
  }
  return value
}

function readQuaternion(
  room: Record<string, unknown>,
  index: number,
): SplatQuaternion | undefined {
  if (
    !Object.hasOwn(room, 'splatQuaternion') ||
    room.splatQuaternion === undefined
  ) {
    return undefined
  }

  const value = room.splatQuaternion
  if (!Array.isArray(value) || value.length !== 4) {
    throw new Error(
      `rooms[${index}].splatQuaternion must be an [x, y, z, w] array of finite numbers`,
    )
  }

  const [x, y, z, w] = value
  if (
    typeof x !== 'number' ||
    typeof y !== 'number' ||
    typeof z !== 'number' ||
    typeof w !== 'number' ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(z) ||
    !Number.isFinite(w)
  ) {
    throw new Error(
      `rooms[${index}].splatQuaternion must be an [x, y, z, w] array of finite numbers`,
    )
  }

  return [x, y, z, w]
}

function readSpawn(
  room: Record<string, unknown>,
  index: number,
): SpawnPose | undefined {
  if (!Object.hasOwn(room, 'spawn') || room.spawn === undefined) {
    return undefined
  }
  const value = room.spawn
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`rooms[${index}].spawn must be an object`)
  }
  const spawn = value as Record<string, unknown>
  return {
    position: readVec3(spawn.position, index, 'spawn.position'),
    quaternion: readQuat(spawn.quaternion, index, 'spawn.quaternion'),
  }
}

function readVec3(
  value: unknown,
  index: number,
  field: string,
): [number, number, number] {
  if (!Array.isArray(value) || value.length !== 3) {
    throw new Error(
      `rooms[${index}].${field} must be an [x, y, z] array of finite numbers`,
    )
  }
  const [x, y, z] = value
  if (!isFiniteNumber(x) || !isFiniteNumber(y) || !isFiniteNumber(z)) {
    throw new Error(
      `rooms[${index}].${field} must be an [x, y, z] array of finite numbers`,
    )
  }
  return [x, y, z]
}

function readQuat(
  value: unknown,
  index: number,
  field: string,
): SplatQuaternion {
  if (!Array.isArray(value) || value.length !== 4) {
    throw new Error(
      `rooms[${index}].${field} must be an [x, y, z, w] array of finite numbers`,
    )
  }
  const [x, y, z, w] = value
  if (
    !isFiniteNumber(x) ||
    !isFiniteNumber(y) ||
    !isFiniteNumber(z) ||
    !isFiniteNumber(w)
  ) {
    throw new Error(
      `rooms[${index}].${field} must be an [x, y, z, w] array of finite numbers`,
    )
  }
  return [x, y, z, w]
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function readBackgroundColor(
  room: Record<string, unknown>,
  index: number,
): BackgroundColor | undefined {
  if (
    !Object.hasOwn(room, 'backgroundColor') ||
    room.backgroundColor === undefined
  ) {
    return undefined
  }
  const value = room.backgroundColor
  if (!Array.isArray(value) || value.length !== 3) {
    throw new Error(
      `rooms[${index}].backgroundColor must be an [r, g, b] array of numbers from 0 to 1`,
    )
  }
  const [r, g, b] = value
  if (!isUnitChannel(r) || !isUnitChannel(g) || !isUnitChannel(b)) {
    throw new Error(
      `rooms[${index}].backgroundColor must be an [r, g, b] array of numbers from 0 to 1`,
    )
  }
  return [r, g, b]
}

function isUnitChannel(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 1
  )
}

function readPosition(
  room: Record<string, unknown>,
  index: number,
  field: 'splatPosition' | 'collisionPosition',
): SplatPosition | undefined {
  if (!Object.hasOwn(room, field) || room[field] === undefined) {
    return undefined
  }

  const value = room[field]
  if (!Array.isArray(value) || value.length !== 3) {
    throw new Error(
      `rooms[${index}].${field} must be an [x, y, z] array of finite numbers`,
    )
  }

  const [x, y, z] = value
  if (
    typeof x !== 'number' ||
    typeof y !== 'number' ||
    typeof z !== 'number' ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(z)
  ) {
    throw new Error(
      `rooms[${index}].${field} must be an [x, y, z] array of finite numbers`,
    )
  }

  return [x, y, z]
}

function isAbsoluteUrl(value: string): boolean {
  if (value.startsWith('/') && !value.startsWith('//')) return true
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

function pathnameOf(value: string): string {
  if (value.startsWith('/')) {
    const end = value.search(/[?#]/)
    return end === -1 ? value : value.slice(0, end)
  }
  return new URL(value).pathname
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
