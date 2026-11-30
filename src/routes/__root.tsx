import { lazy, Suspense, useLayoutEffect } from 'react'
import { Outlet, createRootRoute } from '@tanstack/react-router'

import '../styles.css'

const RouterDevtools = import.meta.env.DEV
  ? lazy(() => import('../devtools'))
  : null

export const Route = createRootRoute({
  component: RootComponent,
})

function RootComponent() {
  useLayoutEffect(() => {
    document.documentElement.classList.add('viewer-route')
    return () => {
      document.documentElement.classList.remove('viewer-route')
    }
  }, [])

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
