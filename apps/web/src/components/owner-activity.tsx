import { createContext, useContext, useMemo, useSyncExternalStore, type ReactNode } from 'react'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { createActivityConnection, emptyActivityState, type ActivityConnectionState } from '../lib/activity-connection'

const ActivityContext = createContext<ActivityConnectionState>(emptyActivityState)
const connections = new WeakMap<QueryClient, { ownerId: string; connection: ReturnType<typeof createActivityConnection> }>()
const serverSnapshot = () => emptyActivityState

export function OwnerActivity({ ownerId, children }: { ownerId: string; children: ReactNode }) {
  const client = useQueryClient()
  const connection = useMemo(() => {
    const existing = connections.get(client)
    if (existing?.ownerId === ownerId) return existing.connection
    existing?.connection.close()
    const next = createActivityConnection(() => new EventSource('/api/dashboard/stream'), () => {
      // Only the Dashboard's bounded presentation needs invalidation; sidebar
      // activity comes exclusively from the snapshot and incremental frames.
      void client.invalidateQueries({ queryKey: ['dashboard'] })
    })
    connections.set(client, { ownerId, connection: next })
    return next
  }, [client, ownerId])
  const state = useSyncExternalStore(connection.subscribe, connection.getSnapshot, serverSnapshot)
  return <ActivityContext.Provider value={state}>{children}</ActivityContext.Provider>
}
export function useOwnerActivity() { return useContext(ActivityContext) }
