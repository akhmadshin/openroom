import { createFileRoute } from '@tanstack/react-router'

import { getRoom } from '../rooms/manifest'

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
    <div className="relative h-full overflow-hidden">
      <div data-testid="viewer-root" className="absolute inset-0" />
      <h1 className="relative z-10 p-8 text-4xl font-bold">{room.title}</h1>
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
