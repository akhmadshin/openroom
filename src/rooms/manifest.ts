import type { Room, SplatQuaternion } from './types'
import { DEFAULT_EYE_HEIGHT, DEFAULT_WALK_SPEED } from './types'

export const ROOM_MANIFEST_URL = '/rooms/index.json'

const SLUG = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/

export async function loadRooms(): Promise<Room[]> {
  let response: Response
  try {
    response = await fetch(ROOM_MANIFEST_URL, { cache: 'no-store' })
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
  const splat = readAssetUrl(entry, 'splat', index, '.spz')
  const collision = readAssetUrl(entry, 'collision', index, '.glb')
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

  const room: Room = { id, title, splat, collision, eyeHeight, walkSpeed }
  if (splatQuaternion) {
    room.splatQuaternion = splatQuaternion
  }
  return room
}

function readString(
  room: Record<string, unknown>,
  field: 'id' | 'title' | 'splat' | 'collision',
  index: number,
): string {
  const value = room[field]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`rooms[${index}].${field} must be a non-empty string`)
  }
  return value
}

function readAssetUrl(
  room: Record<string, unknown>,
  field: 'splat' | 'collision',
  index: number,
  extension: '.spz' | '.glb',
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
