import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Maximize2, Minimize2, PanelLeft, PanelLeftClose, PanelRight, PanelRightClose } from 'lucide-react'
import { IconButton } from './ui/icon-button'
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from './ui/sheet'
import { Tabs, TabsList, TabsTrigger } from './ui/tabs'
import type { InspectorSelection } from './story-inspector'

const narrowQuery = '(width < 900px)'
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value))
const sidebarBounds = { min: 180, max: 360, step: 10 }
const ratioBounds = { min: 30, max: 70, step: 2 }
export function usePreference<T extends string | number | boolean>(key: string, initial: T, parse: (raw: string) => T) {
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
function numericPreference(raw: string, fallback: number, { min, max }: { min: number; max: number }) {
  return raw.trim() && Number.isFinite(Number(raw)) ? clamp(Math.round(Number(raw)), min, max) : fallback
}

function SplitHandle({ label, controls, value, bounds, setValue, pointerValue }: {
  label: string; controls: string; value: number; bounds: { min: number; max: number; step: number }
  setValue: (value: number) => void; pointerValue: (x: number) => number | undefined
}) {
  const { min, max, step } = bounds
  return <div role="separator" aria-label={label} aria-orientation="vertical" aria-valuemin={min} aria-valuemax={max}
    aria-valuenow={value} aria-controls={controls} tabIndex={0} className="split-handle flex-[0_0_4px] cursor-col-resize touch-none bg-transparent border-l border-border hover:bg-ring focus-visible:bg-ring focus-visible:outline-none max-[900px]:hidden"
    onKeyDown={event => {
      const next = event.key === 'ArrowLeft' ? value - step : event.key === 'ArrowRight' ? value + step : event.key === 'Home' ? min : event.key === 'End' ? max : undefined
      if (next !== undefined) { event.preventDefault(); setValue(clamp(next, min, max)) }
    }}
    onPointerDown={event => { if (event.button === 0) { event.currentTarget.focus(); event.currentTarget.setPointerCapture(event.pointerId) } }}
    onPointerMove={event => {
      if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
      const next = pointerValue(event.clientX)
      if (next !== undefined) setValue(clamp(Math.round(next), min, max))
    }}
    onPointerUp={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId) }} />
}
type InspectorMode = 'split' | 'collapsed' | 'maximized'
type Navigation = (compact: boolean) => ReactNode
export type InspectorLocation = { key: string; pathname: string; explicit: boolean; requested?: boolean }

export function WorkspaceLayout({ sidebar, navigation, chatHeader, chat, inspector, inspectorRequest, inspectorLocation }: {
  sidebar: (close: () => void) => ReactNode; navigation?: Navigation; chatHeader?: ReactNode
  chat: ReactNode; inspector: (controls: ReactNode) => ReactNode; inspectorRequest?: InspectorSelection; inspectorLocation?: InspectorLocation
}) {
  const [collapsed, setCollapsed] = usePreference('studio.sidebarCollapsed', false, raw => raw === 'true')
  const [width, setWidth] = usePreference('studio.sidebarWidth', 240, raw => numericPreference(raw, 240, sidebarBounds))
  const [ratio, setRatio] = usePreference('studio.chatRatio', 55, raw => numericPreference(raw, 55, ratioBounds))
  const [mode, setMode] = usePreference<InspectorMode>('studio.inspectorMode', 'split', raw => raw === 'collapsed' || raw === 'maximized' ? raw : 'split')
  const [narrow, setNarrow] = useState(false)
  const [drawer, setDrawer] = useState(false)
  const [tab, setTab] = useState<'chat' | 'inspector'>('chat')
  const panes = useRef<HTMLDivElement>(null)
  const split = useRef<HTMLDivElement>(null)
  const inspectorCollapsed = mode === 'collapsed'
  const inspectorMaximized = mode === 'maximized'
  // Reveal a deep link or an Inspector history transition once per location,
  // not on every render. Manual pane switching remains a layout preference.
  const previousLocation = useRef<InspectorLocation | undefined>(undefined)
  const locationKey = inspectorLocation?.key
  const locationPath = inspectorLocation?.pathname
  const explicitLocation = inspectorLocation?.explicit
  const requestedLocation = inspectorLocation?.requested
  useEffect(() => {
    const previous = previousLocation.current
    previousLocation.current = locationKey && locationPath
      ? { key: locationKey, pathname: locationPath, explicit: Boolean(explicitLocation) } : undefined
    // Initial entry/reload honors the URL. An Inspector history entry also
    // reveals its pane, including when returning from another Thread. A
    // normal cross-Thread rail click instead retains the author's pane.
    const reveal = requestedLocation || (!previous && explicitLocation) ||
      (previous && previous.pathname === locationPath && previous.key !== locationKey)
    if (locationKey && reveal) {
      setTab('inspector')
      if (!window.matchMedia(narrowQuery).matches) setMode(current => current === 'collapsed' ? 'split' : current)
    }
  }, [locationKey, locationPath, explicitLocation, requestedLocation, setMode])
  // Explicit navigation from Chat must also reveal the same URL twice.
  useEffect(() => {
    if (inspectorRequest) {
      setTab('inspector')
      if (!window.matchMedia(narrowQuery).matches) setMode(current => current === 'collapsed' ? 'split' : current)
    }
  }, [inspectorRequest, setMode])
  useEffect(() => {
    const media = window.matchMedia(narrowQuery)
    const sync = () => { setNarrow(media.matches); if (!media.matches) setDrawer(false) }
    sync(); media.addEventListener('change', sync)
    return () => media.removeEventListener('change', sync)
  }, [])
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (narrow || event.defaultPrevented || event.repeat || event.isComposing || event.shiftKey ||
        !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'b') return
      // Leave native editing shortcuts and modal interactions alone.
      if (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="dialog"], [role="alertdialog"]')) return
      event.preventDefault()
      if (event.altKey) setMode(current => current === 'collapsed' ? 'split' : 'collapsed')
      else setCollapsed(current => !current)
    }
    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  }, [narrow, setCollapsed, setMode])
  const toggleSidebar = () => setCollapsed(current => !current)
  const chatHidden = narrow ? tab !== 'chat' : inspectorMaximized
  const inspectorHidden = narrow ? tab !== 'inspector' : false
  const inspectorBodyHidden = !narrow && inspectorCollapsed

  return <Sheet open={narrow && drawer} onOpenChange={setDrawer}><div className="flex flex-1 flex-col min-h-0 min-w-0">
    {narrow && <div className="px-2 pane-header flex flex-none items-center gap-1.5 min-w-0 h-[var(--pane-header-height)] border-b border-border text-[length:var(--chrome-size)]">
      <SheetTrigger render={<IconButton label="Open Stories and Threads"><PanelLeft /></IconButton>} />
      <Tabs value={tab} onValueChange={value => { if (value === 'chat' || value === 'inspector') setTab(value) }}>
        <TabsList><TabsTrigger value="chat" id="workspace-chat-tab" aria-controls="workspace-chat">Chat</TabsTrigger><TabsTrigger value="inspector" id="workspace-inspector-tab" aria-controls="workspace-inspector">Inspector</TabsTrigger></TabsList>
      </Tabs>
    </div>}
    <div ref={panes} className="flex flex-1 min-h-0 min-w-0">
      {!narrow && <>
        <div className="sidebar workspace-sidebar flex flex-none flex-col min-h-0 min-w-0 overflow-hidden max-[900px]:hidden bg-[var(--sidebar-surface)]" data-collapsed={collapsed} style={{ width: collapsed ? 40 : width }}>
          <div className="pane-header flex flex-none items-center gap-1.5 min-w-0 h-[var(--pane-header-height)] border-b border-border text-[length:var(--chrome-size)] sidebar-header px-1.5 overflow-hidden [&_strong]:truncate">
            <IconButton label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} aria-expanded={!collapsed} aria-controls="workspace-sidebar"
              aria-keyshortcuts="Control+B Meta+B" onClick={toggleSidebar}>{collapsed ? <PanelLeft /> : <PanelLeftClose />}</IconButton>
            {!collapsed && <strong>NovelTea Studio</strong>}
          </div>
          <aside id="workspace-sidebar" className="sidebar-content flex-1 min-h-0 min-w-0 overflow-auto px-1.5 py-2 [&[hidden]]:hidden!" aria-label="Stories and Threads" hidden={collapsed}>{!collapsed && sidebar(() => {})}</aside>
          {navigation?.(collapsed)}
        </div>
        {!collapsed && <SplitHandle label="Resize sidebar" controls="workspace-sidebar" value={width} bounds={sidebarBounds} setValue={setWidth}
          pointerValue={x => panes.current ? x - panes.current.getBoundingClientRect().left - 2 : undefined} />}
      </>}
      <SheetContent className="workspace-drawer bg-[var(--sidebar-surface)]!"><SheetTitle>Stories and Threads</SheetTitle><div className="sidebar-content flex-1 min-h-0 min-w-0 overflow-auto px-1.5 py-2 [&[hidden]]:hidden! pt-3">{sidebar(() => setDrawer(false))}</div>{navigation?.(false)}</SheetContent>
      <div ref={split} className="workspace-split grid flex-1 min-h-0 min-w-0 grid-rows-[minmax(0,1fr)] max-[900px]:grid-cols-1! [&>[hidden]]:hidden!" style={{ gridTemplateColumns: narrow || inspectorMaximized ? 'minmax(0, 1fr)' :
        inspectorCollapsed ? 'minmax(0, 1fr) 40px' : `minmax(0, ${ratio}fr) 4px minmax(0, ${100 - ratio}fr)` }}>
        <section id="workspace-chat" className="chat @container flex flex-col min-w-0 min-h-0 overflow-auto bg-background" role={narrow ? 'tabpanel' : undefined} aria-labelledby={narrow ? 'workspace-chat-tab' : undefined}
          aria-label={narrow ? undefined : 'Chat'} hidden={chatHidden}>
          {chatHeader && <div className="pane-header flex flex-none items-center gap-1.5 min-w-0 h-[var(--pane-header-height)] border-b border-border text-[length:var(--chrome-size)] chat-header justify-between px-2">{chatHeader}</div>}{chat}
        </section>
        {!narrow && mode === 'split' && <SplitHandle label="Resize Chat and Inspector" controls="workspace-chat workspace-inspector"
          value={ratio} bounds={ratioBounds} setValue={setRatio} pointerValue={x => {
            const bounds = split.current?.getBoundingClientRect()
            return bounds && bounds.width > 4 ? 100 * (x - bounds.left - 2) / (bounds.width - 4) : undefined
          }} />}
        <section id="workspace-inspector" className="inspector @container flex flex-col min-w-0 min-h-0 overflow-hidden bg-[var(--inspector-surface)] data-[collapsed=true]:border-l data-[collapsed=true]:border-border max-[900px]:border-l-0" role={narrow ? 'tabpanel' : undefined} aria-labelledby={narrow ? 'workspace-inspector-tab' : undefined}
          aria-label={narrow ? undefined : 'Story inspector'} hidden={inspectorHidden} data-collapsed={inspectorBodyHidden}>
          {inspectorBodyHidden && <div className="pane-header flex flex-none items-center gap-1.5 min-w-0 h-[var(--pane-header-height)] border-b border-border text-[length:var(--chrome-size)] inspector-header px-1 justify-end gap-1!">
            <IconButton label="Expand Inspector" aria-expanded={false} aria-controls="workspace-inspector-content"
              aria-keyshortcuts="Control+Alt+B Meta+Alt+B" onClick={() => setMode('split')}><PanelRight /></IconButton>
          </div>}
          <div id="workspace-inspector-content" className="inspector-pane-content min-w-0 min-h-0 flex flex-1 flex-col [&[hidden]]:hidden!" hidden={inspectorBodyHidden}>{inspector(!narrow && !inspectorBodyHidden ? <div className="flex flex-none items-center gap-px">
            <IconButton label={inspectorMaximized ? 'Restore Inspector' : 'Maximize Inspector'} aria-pressed={inspectorMaximized}
              onClick={() => setMode(current => current === 'maximized' ? 'split' : 'maximized')}>{inspectorMaximized ? <Minimize2 /> : <Maximize2 />}</IconButton>
            <IconButton label="Collapse Inspector" aria-expanded={true} aria-controls="workspace-inspector-content"
              aria-keyshortcuts="Control+Alt+B Meta+Alt+B" onClick={() => setMode('collapsed')}><PanelRightClose /></IconButton>
          </div> : null)}</div>
        </section>
      </div>
    </div>
  </div></Sheet>
}
