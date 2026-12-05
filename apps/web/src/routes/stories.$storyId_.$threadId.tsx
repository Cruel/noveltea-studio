import { createFileRoute, notFound, redirect, useLocation, stripSearchParams } from '@tanstack/react-router'
import { z } from 'zod'
import { getAuthStatus } from '../lib/auth.functions'
import { enterThread, resolveWorkspace } from '../lib/workspace-navigation.functions'
import { StudioShell } from '../components/studio-shell'
import { StudioWorkspace } from '../components/studio-workspace'
import { validateInspectorSearch, validateThreadSearch, invalidInspectorParameters, shouldReloadThread } from '../lib/inspector-navigation'
import { workspaceQuery } from '../lib/workspace-query'

export const Route = createFileRoute('/stories/$storyId_/$threadId')({
  // Navigation writes must never be donated by a hover preload or background
  // stale reload. Read and authorize again at the actual route boundary.
  preload: false,
  validateSearch: validateThreadSearch,
  search: { middlewares: [stripSearchParams({ tab: 'outline' })] },
  shouldReload: shouldReloadThread,
  beforeLoad: async ({ location }) => {
    const status = await getAuthStatus()
    if (!status.user) throw redirect({ to: '/login', search: { returnTo: location.pathname } })
    return { identity: status.user, authMode: status.mode }
  },
  loader: { staleReloadMode: 'blocking', handler: async ({ params, context, location, preload, abortController }) => {
    if (!z.object({ storyId: z.string().uuid(), threadId: z.string().uuid() }).safeParse(params).success) throw notFound()
    const selected = await resolveWorkspace({ data: params, signal: abortController.signal })
    if (!selected?.thread) throw notFound()
    await context.queryClient.fetchQuery(workspaceQuery)
    if (!preload && context.resolvedPath() !== location.pathname && !abortController.signal.aborted) {
      const accessedAt = await enterThread({ data: params, signal: abortController.signal })
      // Keep the owner-wide rail's recency current without another catalog read.
      context.queryClient.setQueryData(workspaceQuery.queryKey, previous => previous && {
        ...previous,
        threads: previous.threads.map(t => t.id === params.threadId
          ? { ...t, lastAccessedAt: !t.lastAccessedAt || t.lastAccessedAt < accessedAt ? accessedAt : t.lastAccessedAt } : t),
      })
    }
    return selected
  } },
  notFoundComponent: () => <p role="alert" className="p-4">Thread not found or inaccessible in this Story. <a href="/">Return to Studio</a></p>,
  component: () => {
    const { identity, authMode } = Route.useRouteContext()
    const selected = Route.useLoaderData()
    const rawSearch = Route.useSearch()
    const search = validateInspectorSearch(rawSearch)
    const navigate = Route.useNavigate()
    const location = useLocation()
    const approval = location.state.inspectorApproval
    return <StudioShell user={identity} authMode={authMode} workspace>{navigation => <StudioWorkspace selection={selected} navigation={navigation} inspectorLocation={{
      key: location.href, pathname: location.pathname, explicit: Boolean(location.searchStr || location.state.inspectorView),
      requested: location.state.inspectorView,
    }} inspectorNavigation={{
      search, invalid: invalidInspectorParameters(rawSearch), approval,
      push: (next, binding) => { void navigate({ search: next, state: { inspectorApproval: binding, inspectorView: true }, replace: false, resetScroll: false }) },
    }} />}</StudioShell>
  },
})
