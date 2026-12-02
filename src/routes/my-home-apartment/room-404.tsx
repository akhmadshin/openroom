import { createFileRoute } from '@tanstack/react-router'

import {
  loadOnlyRoom,
  RoomError,
  RoomPage,
  RoomPending,
} from '../../viewer/RoomPage'

export const Route = createFileRoute('/my-home-apartment/room-404')({
  loader: () => loadOnlyRoom(),
  component: MyHomeApartmentRoomPage,
  pendingComponent: RoomPending,
  errorComponent: RoomError,
})

function MyHomeApartmentRoomPage() {
  const room = Route.useLoaderData()
  return <RoomPage room={room} />
}
