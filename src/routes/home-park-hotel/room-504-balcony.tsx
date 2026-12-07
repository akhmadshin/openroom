import { createFileRoute } from '@tanstack/react-router'

import {
  loadRoom,
  RoomError,
  RoomPage,
  RoomPending,
} from '../../viewer/RoomPage'

export const Route = createFileRoute('/home-park-hotel/room-504-balcony')({
  loader: () => loadRoom('balcony'),
  component: HomeParkHotelRoomPage,
  pendingComponent: RoomPending,
  errorComponent: RoomError,
})

function HomeParkHotelRoomPage() {
  const room = Route.useLoaderData()
  return <RoomPage room={room} />
}
