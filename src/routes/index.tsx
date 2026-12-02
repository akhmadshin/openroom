import { createFileRoute } from '@tanstack/react-router'

import {
  loadOnlyRoom,
  RoomError,
  RoomPage,
  RoomPending,
} from '../viewer/RoomPage'

export const Route = createFileRoute('/')({
  loader: () => loadOnlyRoom(),
  component: HomePage,
  pendingComponent: RoomPending,
  errorComponent: RoomError,
})

function HomePage() {
  const room = Route.useLoaderData()
  return <RoomPage room={room} />
}
