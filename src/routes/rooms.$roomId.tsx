import { createFileRoute } from '@tanstack/react-router'

import { getRoom } from '../rooms/manifest'
import { SplatViewer } from '../viewer/SplatViewer'

export const Route = createFileRoute('/rooms/$roomId')({
  loader: async ({ params }) => {
    const room = await getRoom(params.roomId)
    if (!room) {
      throw new Error(`No room with id "${params.roomId}".`)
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
        {/*<h1 className="pointer-events-none relative z-10 p-8 text-4xl font-bold text-white">*/}
        {/*  {room.title}*/}
        {/*</h1>*/}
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
