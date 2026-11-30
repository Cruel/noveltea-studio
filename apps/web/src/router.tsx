import { createRouter } from '@tanstack/react-router'
import { QueryClient } from '@tanstack/react-query'
import { setupRouterSsrQueryIntegration } from '@tanstack/react-router-ssr-query'
import { routeTree } from './routeTree.gen'

export function getRouter() {
  // Never share cached, user-scoped data across SSR requests.
  const queryClient = new QueryClient({ defaultOptions: {
    queries: { staleTime: 30_000, retry: 1, refetchOnWindowFocus: true },
  } })
  // Route entry is distinct from an invalidation of the current path, even
  // when the next URL matches the same route definition with different IDs.
  let resolvedPath: () => string | undefined = () => undefined
  const router = createRouter({ routeTree, context: { queryClient, resolvedPath: () => resolvedPath() },
    scrollRestoration: true, defaultPreload: 'intent', defaultPreloadStaleTime: 0 })
  resolvedPath = () => router.state.resolvedLocation?.pathname
  setupRouterSsrQueryIntegration({ router, queryClient })
  return router
}

declare module '@tanstack/react-router' {
  interface Register { router: ReturnType<typeof getRouter> }
}
