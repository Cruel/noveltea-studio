import type { ResumeTurnInput, Steering, ThreadInspection, ThreadKey, TurnEvent, TurnBudget } from '@noveltea/engine'
import type { TurnTrace, TraceVersion } from './turn-trace'
import type { StoryDiff } from './story-inspector'
import type { ThreadMessages } from '../db/studio-db'

export type CreativeMode = 'collaborative' | 'autonomous'
export type StartRequest = ThreadKey & { objective: string; mode?: CreativeMode; budget?: TurnBudget }
export type ForkRequest = ThreadKey & { title: string; checkpointId?: string }
export type ResumeRequest = ResumeTurnInput & { rewind?: boolean }
export type ThreadView = {
  ancestry?: { parentThreadId: string; checkpointId: string | null; commitSha: string | null }
  inspection: ThreadInspection | null
  messages: ThreadMessages[]
  defaultMode: CreativeMode
  busy: boolean
  activeTrace?: TurnTrace | null
  traceVersion?: TraceVersion
}
export type ServiceEvent = (TurnEvent | (ThreadKey & ({ type: 'thread_changed' } | { type: 'steering_changed' }))) & { activeTrace?: TurnTrace | null; traceVersion?: TraceVersion }

/** Transport-neutral boundary; no graph, Git path or checkpoint saver leaks to routes. */
export interface TurnService {
  inspectStagedDiff(key: ThreadKey, checkpointId: string): Promise<StoryDiff>
  startTurn(input: StartRequest): Promise<void>
  resumeTurn(input: ResumeRequest): Promise<void>
  queueSteering(input: ThreadKey & { message: string }): Promise<Steering>
  requestPause(key: ThreadKey): Promise<boolean>
  cancelTurn(key: ThreadKey): Promise<boolean>
  inspectThread(key: ThreadKey, includeHistory?: boolean): Promise<ThreadView>
  catalogLifecycle(ownerId: string, kind: import('../db/studio-store').CatalogResource, id: string, action: 'archive' | 'restore' | 'delete'): Promise<void>
  archiveThread(key: ThreadKey): Promise<void>
  deleteThread(key: ThreadKey): Promise<void>
  forkThread(input: ForkRequest): Promise<{ threadId: string }>
  subscribeEvents(key: ThreadKey, listener: (event: ServiceEvent) => void): Promise<() => void>
}
