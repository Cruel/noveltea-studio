import { createFileRoute } from '@tanstack/react-router'

// Installation return grants no authority and performs no mutation. The
// authenticated add route re-enumerates access with the user's bound grants.
export const Route = createFileRoute('/api/github/install/callback')({
  server: { handlers: { GET: () => new Response(null, { status: 303, headers: {
    Location: '/repos/add?githubReturn=true', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
  } }) } },
})
