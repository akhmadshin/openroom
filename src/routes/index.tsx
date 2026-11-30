import { createFileRoute } from '@tanstack/react-router'

import { loadRooms } from '../rooms/manifest'
import { SplatViewer } from '../viewer/SplatViewer'

export const Route = createFileRoute('/')({
  loader: async () => {
    const rooms = await loadRooms()
    const room = rooms[0]
    if (!room || rooms.length !== 1) {
      throw new Error('The room catalog must contain exactly one room.')
    }
    return room
  },
  component: RoomPage,
  pendingComponent: RoomPending,
  errorComponent: RoomError,
})

function RoomPage() {
  const room = Route.useLoaderData()

  return (
    <div className="relative h-full overflow-hidden bg-black">
      <div className="relative mx-auto h-full w-full max-w-[1080px]">
        <div data-testid="viewer-root" className="absolute inset-0">
          <SplatViewer
            key={`${room.id}\0${room.splat}\0${room.collision ?? ''}\0${room.splatQuaternion?.join(',') ?? ''}\0${room.splatPosition?.join(',') ?? ''}\0${room.spawn?.position.join(',') ?? ''}\0${room.spawn?.quaternion.join(',') ?? ''}`}
            room={room}
          />
        </div>
      </div>
    </div>
  )
}

function RoomPending() {
  return (
    <div className="h-full p-8">
      <p className="text-lg">Loading room...</p>
    </div>
  )
}

function RoomError({ error }: { error: unknown }) {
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
