import { lazy, Suspense, useLayoutEffect } from 'react'
import { Outlet, createRootRoute, useRouterState } from '@tanstack/react-router'

import '../styles.css'

const RouterDevtools = import.meta.env.DEV
  ? lazy(() => import('../devtools'))
  : null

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
      {RouterDevtools ? (
        <Suspense fallback={null}>
          <RouterDevtools />
        </Suspense>
      ) : null}
    </>
  )
}
