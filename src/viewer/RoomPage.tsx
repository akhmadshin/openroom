import { getRoom } from '../rooms/manifest'
import type { Room } from '../rooms/types'

import { SplatViewer } from './SplatViewer'

export async function loadRoom(id: string): Promise<Room> {
  const room = await getRoom(id)
  if (!room) {
    throw new Error(`The room catalog has no room "${id}".`)
  }
  return room
}

export async function loadOnlyRoom(): Promise<Room> {
  return loadRoom('room')
}

export function RoomPage({ room }: { room: Room }) {
  return (
    <div className="relative h-full overflow-hidden bg-black">
      <div className="relative mx-auto h-full w-full max-w-[1080px]">
        <div data-testid="viewer-root" className="absolute inset-0">
          <SplatViewer
            key={`${room.id}\0${room.splat}\0${room.collision ?? ''}\0${room.skybox ?? ''}\0${room.splatQuaternion?.join(',') ?? ''}\0${room.splatPosition?.join(',') ?? ''}\0${room.collisionPosition?.join(',') ?? ''}\0${room.backgroundColor?.join(',') ?? ''}\0${room.spawn?.position.join(',') ?? ''}\0${room.spawn?.quaternion.join(',') ?? ''}`}
            room={room}
          />
        </div>
      </div>
    </div>
  )
}

export function RoomPending() {
  return (
    <div className="h-full p-8">
      <p className="text-lg">Loading room...</p>
    </div>
  )
}

export function RoomError({ error }: { error: unknown }) {
  return (
    <div className="h-full p-8">
      <p className="text-lg" role="alert">
        {error instanceof Error
          ? error.message
          : 'Failed to load /rooms/index.json'}
      </p>
    </div>
  )
}
