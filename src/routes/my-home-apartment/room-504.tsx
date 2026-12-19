import { createFileRoute } from '@tanstack/react-router'

import {
  loadRoom,
  RoomError,
  RoomPage,
  RoomPending,
} from '../../viewer/RoomPage'

export const Route = createFileRoute('/my-home-apartment/room-504')({
  loader: () => loadRoom('room-504'),
  component: MyHomeApartmentRoom504Page,
  pendingComponent: RoomPending,
  errorComponent: RoomError,
})

function MyHomeApartmentRoom504Page() {
  const room = Route.useLoaderData()
  return <RoomPage room={room} />
}
