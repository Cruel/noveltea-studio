import { createFileRoute, notFound, redirect } from '@tanstack/react-router'
import { z } from 'zod'
import { getAuthStatus } from '../lib/auth.functions'
import { resolveWorkspace } from '../lib/workspace-navigation.functions'
import { StudioShell } from '../components/studio-shell'
import { StudioWorkspace } from '../components/studio-workspace'
import { validateStorySearch } from '../lib/inspector-navigation'
import { workspaceQuery } from '../lib/workspace-query'

export const Route = createFileRoute('/stories/$storyId')({
  preload: false,
  validateSearch: validateStorySearch,
  loaderDeps: ({ search }) => search,
  shouldReload: true,
  beforeLoad: async ({ location }) => {
    const status = await getAuthStatus()
    if (!status.user) throw redirect({ to: '/login', search: { returnTo: location.pathname } })
    return { identity: status.user, authMode: status.mode }
  },
  loader: { staleReloadMode: 'blocking', handler: async ({ params, context, deps }) => {
    if (!z.string().uuid().safeParse(params.storyId).success) throw notFound()
    const selected = await resolveWorkspace({ data: params })
    if (!selected) throw notFound()
    if (selected.thread) throw redirect({ to: '/stories/$storyId/$threadId',
      params: { storyId: selected.story.id, threadId: selected.thread.id }, search: deps, state: { inspectorApproval: undefined, inspectorView: undefined }, replace: true })
    await context.queryClient.fetchQuery(workspaceQuery)
    return selected
  } },
  notFoundComponent: () => <p role="alert" className="p-4">Story not found or inaccessible. <a href="/">Return to Studio</a></p>,
  component: () => {
    const { identity, authMode } = Route.useRouteContext()
    const selected = Route.useLoaderData()
    const storySearch = Route.useSearch()
    return <StudioShell user={identity} authMode={authMode} workspace>{navigation => <StudioWorkspace selection={selected} navigation={navigation} storySearch={storySearch} />}</StudioShell>
  },
})
