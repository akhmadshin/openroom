import { Link, createFileRoute } from '@tanstack/react-router'

import { loadRooms } from '../rooms/manifest'

export const Route = createFileRoute('/')({
  loader: () => loadRooms(),
  component: Home,
  pendingComponent: HomePending,
  errorComponent: HomeError,
})

function Home() {
  const rooms = Route.useLoaderData()

  return (
    <div className="p-8">
      <h1 className="text-4xl font-bold">Rooms</h1>
      <ul className="mt-4 text-lg">
        {rooms.map((room) => (
          <li key={room.id}>
            <Link
              to="/rooms/$roomId"
              params={{ roomId: room.id }}
              className="underline"
            >
              {room.title}
            </Link>
          </li>
        ))}
      </ul>
    </div>
  )
}

function HomePending() {
  return (
    <div className="p-8">
      <h1 className="text-4xl font-bold">Rooms</h1>
      <p className="mt-4 text-lg">Loading rooms...</p>
    </div>
  )
}

function HomeError({ error }: { error: unknown }) {
  return (
    <div className="p-8">
      <h1 className="text-4xl font-bold">Rooms</h1>
      <p className="mt-4 text-lg" role="alert">
        {errorText(error)}
      </p>
    </div>
  )
}

function errorText(error: unknown): string {
  return error instanceof Error
    ? error.message
    : 'Failed to load /rooms/index.json'
}
