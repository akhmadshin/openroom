import { useLayoutEffect } from 'react'
import { Outlet, createRootRoute, useRouterState } from '@tanstack/react-router'

import { TanStackRouterDevtoolsPanel } from '@tanstack/react-router-devtools'
import { TanStackDevtools } from '@tanstack/react-devtools'

import '../styles.css'

export const Route = createRootRoute({
  component: RootComponent,
})

function RootComponent() {
  const viewerRoute = useRouterState({
    select: (state) => state.location.pathname.startsWith('/rooms/'),
  })

  useLayoutEffect(() => {
    document.documentElement.classList.toggle('viewer-route', viewerRoute)
    return () => {
      document.documentElement.classList.remove('viewer-route')
    }
  }, [viewerRoute])

  return (
    <>
      <Outlet />
      <TanStackDevtools
        config={{
          position: 'bottom-right',
        }}
        plugins={[
          {
            name: 'TanStack Router',
            render: <TanStackRouterDevtoolsPanel />,
          },
        ]}
      />
    </>
  )
}
