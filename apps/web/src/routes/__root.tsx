import { HeadContent, Outlet, Scripts, createRootRouteWithContext } from '@tanstack/react-router'
import type { QueryClient } from '@tanstack/react-query'
import '../style.css'

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  head: () => ({ meta: [
    { charSet: 'utf-8' },
    { name: 'viewport', content: 'width=device-width, initial-scale=1' },
    { title: 'NovelTea Studio' },
  ] }),
  component: Root,
})

function Root() {
  return <html lang="en" className="dark"><head><HeadContent /></head>
    <body><Outlet /><Scripts /></body></html>
}
