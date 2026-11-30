import { HeadContent, Outlet, Scripts, createRootRouteWithContext } from '@tanstack/react-router'
import type { QueryClient } from '@tanstack/react-query'
import '../style.css'
import { appearanceScript } from '../lib/appearance'
import { AppearanceSync } from '../components/appearance-settings'
import { TooltipProvider } from '../components/ui/tooltip'

export const Route = createRootRouteWithContext<{ queryClient: QueryClient; resolvedPath: () => string | undefined }>()({
  head: () => ({ meta: [
    { charSet: 'utf-8' },
    { name: 'viewport', content: 'width=device-width, initial-scale=1' },
    { title: 'NovelTea Studio' },
  ] }),
  component: Root,
})

function Root() {
  return <html lang="en" className="dark" suppressHydrationWarning><head><script dangerouslySetInnerHTML={{ __html: appearanceScript }} /><HeadContent /></head>
    <body><AppearanceSync /><TooltipProvider><Outlet /></TooltipProvider><Scripts /></body></html>
}
