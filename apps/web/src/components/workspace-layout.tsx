import { useEffect, useRef, useState, type ReactNode } from 'react'
import { PanelLeft, PanelLeftClose } from 'lucide-react'
import { IconButton } from './ui/icon-button'
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from './ui/sheet'
import { Tabs, TabsList, TabsTrigger } from './ui/tabs'
import type { InspectorSelection } from './story-inspector'

const narrowQuery = '(width < 900px)'
const clamp = (value: number) => Math.max(30, Math.min(70, value))
function usePreference<T>(key: string, initial: T, parse: (raw: string) => T) {
  const [value, setValue] = useState(initial)
  const [ready, setReady] = useState(false)
  useEffect(() => {
    try { const raw = localStorage.getItem(key); if (raw !== null) setValue(parse(raw)) } catch {}
    setReady(true)
  }, [key]) // Preference keys and parsers are fixed for the lifetime of this component.
  useEffect(() => {
    if (ready) try { localStorage.setItem(key, String(value)) } catch {}
  }, [key, ready, value])
  return [value, setValue] as const
}

export function WorkspaceLayout({ sidebar, chat, inspector, inspectorRequest }: {
  sidebar: (close: () => void) => ReactNode; chat: ReactNode; inspector: ReactNode; inspectorRequest?: InspectorSelection
}) {
  const [collapsed, setCollapsed] = usePreference('studio.sidebarCollapsed', false, raw => raw === 'true')
  const [ratio, setRatio] = usePreference('studio.chatRatio', 55, raw => Number.isFinite(Number(raw)) ? clamp(Number(raw)) : 55)
  const [narrow, setNarrow] = useState(false)
  const [drawer, setDrawer] = useState(false)
  const [tab, setTab] = useState<'chat' | 'inspector'>('chat')
  const split = useRef<HTMLDivElement>(null)
  // Explicit navigation from Chat must reveal the requested Inspector view on mobile.
  useEffect(() => { if (inspectorRequest) setTab('inspector') }, [inspectorRequest])
  useEffect(() => {
    const media = window.matchMedia(narrowQuery)
    const sync = () => { setNarrow(media.matches); if (!media.matches) setDrawer(false) }
    sync(); media.addEventListener('change', sync)
    return () => media.removeEventListener('change', sync)
  }, [])
  return <Sheet open={narrow && drawer} onOpenChange={setDrawer}><div className="workspace-body">
    <div className="workspace-navigation">
      {narrow ? <SheetTrigger render={<IconButton label="Open Stories and Threads"><PanelLeft /></IconButton>} /> :
        <IconButton label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} aria-expanded={!collapsed} onClick={() => setCollapsed(v => !v)}>
          {collapsed ? <PanelLeft /> : <PanelLeftClose />}
        </IconButton>}
      {narrow && <Tabs value={tab} onValueChange={value => { if (value === 'chat' || value === 'inspector') setTab(value) }}>
        <TabsList><TabsTrigger value="chat" id="workspace-chat-tab" aria-controls="workspace-chat">Chat</TabsTrigger><TabsTrigger value="inspector" id="workspace-inspector-tab" aria-controls="workspace-inspector">Inspector</TabsTrigger></TabsList>
      </Tabs>}
    </div>
    <div className="workspace-panes">
      {!narrow && !collapsed && <aside className="sidebar" aria-label="Stories and Threads">{sidebar(() => {})}</aside>}
        <SheetContent><SheetTitle>Stories and Threads</SheetTitle><div className="min-h-0 flex-1 overflow-auto pt-3">{sidebar(() => setDrawer(false))}</div></SheetContent>
      <div ref={split} className="workspace-split" style={{ gridTemplateColumns: narrow ? 'minmax(0, 1fr)' : `minmax(0, ${ratio}fr) 8px minmax(0, ${100 - ratio}fr)` }}>
        <section id="workspace-chat" className="chat" role={narrow ? 'tabpanel' : undefined} aria-labelledby={narrow ? 'workspace-chat-tab' : undefined} aria-label={narrow ? undefined : 'Chat'} hidden={narrow && tab !== 'chat'}>{chat}</section>
        {!narrow && <div role="separator" aria-label="Resize Chat and Inspector" aria-orientation="vertical" aria-valuemin={30} aria-valuemax={70} aria-valuenow={ratio} aria-controls="workspace-chat workspace-inspector" tabIndex={0}
          className="split-handle" onKeyDown={event => {
            const next = event.key === 'ArrowLeft' ? ratio - 2 : event.key === 'ArrowRight' ? ratio + 2 : event.key === 'Home' ? 30 : event.key === 'End' ? 70 : undefined
            if (next !== undefined) { event.preventDefault(); setRatio(clamp(next)) }
          }} onPointerDown={event => { if (event.button === 0) event.currentTarget.setPointerCapture(event.pointerId) }}
          onPointerMove={event => {
            if (!event.currentTarget.hasPointerCapture(event.pointerId) || !split.current) return
            const bounds = split.current.getBoundingClientRect()
            if (bounds.width > 8) setRatio(clamp(Math.round(100 * (event.clientX - bounds.left - 4) / (bounds.width - 8))))
          }} onPointerUp={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId) }} />}
        <section id="workspace-inspector" className="inspector" role={narrow ? 'tabpanel' : undefined} aria-labelledby={narrow ? 'workspace-inspector-tab' : undefined} aria-label={narrow ? undefined : 'Story inspector'} hidden={narrow && tab !== 'inspector'}>{inspector}</section>
      </div>
    </div>
  </div></Sheet>
}
