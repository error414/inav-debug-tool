import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { McpSettings, McpStatus, SessionStatus } from '@shared/types'
import bundledEnums from '@shared/assets/inav_enums.json'
import bundledMessages from '@shared/assets/msp_messages.json'
import { BuilderPanel } from './components/BuilderPanel'
import { DebugLogPanel } from './components/DebugLogPanel'
import { ConnectionBar, defaultConnectionSettings, toSessionConfig } from './components/ConnectionBar'
import { DetailPanel } from './components/DetailPanel'
import { LeaveDialog } from './components/LeaveDialog'
import { defaultFilter, LogView } from './components/LogView'
import { McpDialog } from './components/McpDialog'
import { StatsPanel } from './components/StatsPanel'
import { Button, cx, Dialog, Icon, IconButton, Snackbar, Tabs } from './components/ui'
import { initialBuilderState, stateFromEntry, type BuilderState } from './msp/builder'
import { MspContext, MspCtx } from './msp/context'
import { loadEnums } from '@shared/defs/enums'
import { loadDefinitions } from '@shared/defs/schema'
import { usePersistentState } from './store/hooks'
import { MSP_DEBUGMSG, type LogEntry } from './store/logStore'
import type { ThemeMode } from './styles/theme'

const BUNDLED_NAME = 'msp_messages.json (bundled)'
const enumTable = loadEnums(bundledEnums)
const bundledContext = new MspContext(loadDefinitions(bundledMessages), enumTable, { kind: 'bundled', fileName: BUNDLED_NAME })

const idleStatus: SessionStatus = {
  running: false,
  config: null,
  fc: 'off',
  fcError: null,
  net: 'off',
  netPeer: null,
  netError: null,
  bytesToFc: 0,
  bytesToCfg: 0
}

type SideTab = 'detail' | 'builder' | 'debug' | 'stats'

function StatusChips({ status }: { status: SessionStatus }): ReactNode {
  const fc = status.config?.fc
  const fcName = !fc || fc.kind === 'none' ? 'FC' : fc.kind === 'serial' ? fc.path : `${fc.host}:${fc.port}`
  const fcDot = status.fc === 'open' ? 'ok' : status.fc === 'off' ? '' : 'warn'
  const fcText = status.fc === 'open' ? 'connected' : status.fc === 'off' ? 'offline' : status.fc === 'connecting' ? 'connecting' : 'reconnecting'
  const net = status.config?.net
  const netDot = status.net === 'connected' ? 'ok' : status.net === 'listening' ? 'warn' : status.netError ? 'err' : ''
  const netText = status.net === 'connected' ? (status.netPeer ?? 'connected') : status.net === 'listening' ? `waiting on ${net?.proto.toUpperCase()} ${net?.port}` : 'offline'
  return (
    <>
      <span className="chip static" title={status.fcError ?? 'Flight controller link'}>
        <span className={cx('dot', fcDot)} />
        <Icon name="memory" className="sm" />
        {fcName} · {fcText}
      </span>
      <span className="chip static" title={status.netError ?? 'Configurator link'}>
        <span className={cx('dot', netDot)} />
        <Icon name="computer" className="sm" />
        Configurator · {netText}
      </span>
    </>
  )
}

interface Props {
  theme: ThemeMode
  onToggleTheme: () => void
  onHome: () => void
}

/** MSP pass-through mode: proxy between the configurator and the flight controller with a decoded traffic log. */
export function MspPassthrough({ theme, onToggleTheme, onHome }: Props): ReactNode {
  const [conn, setConn] = usePersistentState('mspdebug.connection', defaultConnectionSettings)
  const [filter, setFilter] = usePersistentState('mspdebug.filter', defaultFilter)
  const [sideWidth, setSideWidth] = usePersistentState('mspdebug.sideWidth', 500)
  const [ctx, setCtx] = useState(bundledContext)
  const [status, setStatus] = useState<SessionStatus>(idleStatus)
  const [busy, setBusy] = useState(false)
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [tab, setTab] = useState<SideTab>('detail')
  const [builder, setBuilder] = useState<BuilderState>(initialBuilderState)
  const [snack, setSnack] = useState<string | null>(null)
  const [defsOpen, setDefsOpen] = useState(false)
  const [mcp, setMcp] = useState<McpStatus | null>(null)
  const [mcpOpen, setMcpOpen] = useState(false)
  const [dragging, setDragging] = useState(false)
  const lastFcError = useRef<string | null>(null)
  const lastNetError = useRef<string | null>(null)
  const [leaving, setLeaving] = useState(false)

  const notify = useCallback((message: string) => setSnack(message), [])
  const closeSnack = useCallback(() => setSnack(null), [])

  // Session status from the main process (captured traffic is collected by the app shell).
  useEffect(() => {
    const offStatus = window.mspDebug.onStatus(setStatus)
    void window.mspDebug.getStatus().then(setStatus)
    return offStatus
  }, [])

  useEffect(() => {
    if (status.fcError && status.fcError !== lastFcError.current && status.running) notify(`Flight controller: ${status.fcError}`)
    lastFcError.current = status.fcError
  }, [status.fcError, status.running, notify])

  useEffect(() => {
    if (status.netError && status.netError !== lastNetError.current && status.running) notify(status.netError)
    lastNetError.current = status.netError
  }, [status.netError, status.running, notify])

  useEffect(() => {
    void window.mspDebug.getMcp().then(setMcp)
  }, [])

  const applyMcp = useCallback(async (settings: McpSettings) => setMcp(await window.mspDebug.setMcp(settings)), [])

  // Restore a previously loaded custom definition file.
  useEffect(() => {
    void window.mspDebug.getCustomDefinitions().then((custom) => {
      if (!custom) return
      try {
        setCtx(new MspContext(loadDefinitions(JSON.parse(custom.text)), enumTable, { kind: 'custom', fileName: custom.fileName }))
      } catch (e) {
        notify(`Saved definitions "${custom.fileName}" could not be loaded: ${e instanceof Error ? e.message : e}`)
      }
    })
  }, [notify])

  const start = async (): Promise<void> => {
    const config = toSessionConfig(conn)
    if (typeof config === 'string') return notify(config)
    setBusy(true)
    try {
      setStatus(await window.mspDebug.start(config))
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e)
      notify(/EADDRINUSE/.test(text) ? `Port ${config.net?.port} is already in use by another program` : `Could not start: ${text.replace(/^Error invoking remote method '[^']+': /, '')}`)
    } finally {
      setBusy(false)
    }
  }

  const stop = async (): Promise<void> => {
    setBusy(true)
    try {
      setStatus(await window.mspDebug.stop())
    } finally {
      setBusy(false)
    }
  }

  const openInBuilder = useCallback(
    (entry: LogEntry) => {
      const next = stateFromEntry(ctx, entry, builder)
      if (!next) return
      setBuilder(next)
      setTab('builder')
    },
    [ctx, builder]
  )

  const resend = useCallback(
    async (entry: LogEntry) => {
      const res = await window.mspDebug.inject({
        target: entry.dir === 'toFc' ? 'fc' : 'cfg',
        bytes: entry.raw,
        swallowReply: entry.dir === 'toFc' && entry.type === 'request' && builder.swallow
      })
      if (!res.ok) notify(res.error ?? 'Sending failed')
    },
    [builder.swallow, notify]
  )

  const loadCustom = async (): Promise<void> => {
    const picked = await window.mspDebug.pickDefinitions()
    if (!picked) return
    try {
      const defs = loadDefinitions(JSON.parse(picked.text))
      await window.mspDebug.setCustomDefinitions(picked)
      setCtx(new MspContext(defs, enumTable, { kind: 'custom', fileName: picked.fileName }))
      setBuilder(initialBuilderState)
      notify(`Loaded ${defs.messages.length} messages from ${picked.fileName}`)
    } catch (e) {
      notify(`${picked.fileName} is not a valid definition file: ${e instanceof Error ? e.message : e}`)
    }
  }

  const useBundled = async (): Promise<void> => {
    await window.mspDebug.setCustomDefinitions(null)
    setCtx(bundledContext)
    setBuilder(initialBuilderState)
    notify('Using the bundled definitions')
  }

  const startDrag = (e: React.MouseEvent): void => {
    e.preventDefault()
    const startX = e.clientX
    const startWidth = sideWidth
    setDragging(true)
    const move = (ev: MouseEvent): void => setSideWidth(Math.max(360, Math.min(window.innerWidth - 480, startWidth + startX - ev.clientX)))
    const up = (): void => {
      setDragging(false)
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  const select = useCallback((id: number | null) => {
    setSelectedId(id)
    if (id !== null) setTab((t) => (t === 'stats' ? 'detail' : t))
  }, [])

  const mainStyle = useMemo(() => ({ gridTemplateColumns: `minmax(0, 1fr) 12px ${sideWidth}px` }), [sideWidth])

  return (
    <MspCtx.Provider value={ctx}>
      <div className="app">
        <header className="topbar">
          <IconButton icon="arrow_back" label="Back to the start screen" onClick={() => (status.running ? setLeaving(true) : onHome())} />
          <div className="brand">
            <Icon name="swap_horiz" />
            <span className="title-large">MSP pass-through</span>
          </div>
          <StatusChips status={status} />
          <span className="spacer" />
          <Button variant="text" icon="smart_toy" onClick={() => setMcpOpen(true)} title={mcp?.running ? `MCP server is running at ${mcp.url}` : 'MCP server for AI agents (off)'}>
            MCP
            <span className={cx('dot', mcp?.error ? 'err' : mcp?.running ? 'ok' : '')} />
          </Button>
          <Button variant="text" icon="data_object" onClick={() => setDefsOpen(true)} title="Message definitions used for decoding and building">
            {ctx.source.kind === 'custom' ? ctx.source.fileName : 'Definitions'} · v{ctx.defs.version}
          </Button>
          <IconButton icon={theme === 'dark' ? 'light_mode' : 'dark_mode'} label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'} onClick={onToggleTheme} />
        </header>

        <ConnectionBar settings={conn} onChange={setConn} status={status} busy={busy} onStart={() => void start()} onStop={() => void stop()} onCopied={(url) => notify(`Copied ${url} - enter it in the configurator`)} />

        <main className="main" style={mainStyle}>
          <LogView
            filter={filter}
            onFilterChange={setFilter}
            selectedId={selectedId}
            onSelect={select}
            status={status}
            onOpenInBuilder={openInBuilder}
            onResend={(e) => void resend(e)}
            onNotify={notify}
          />
          <div className={cx('splitter', dragging && 'dragging')} onMouseDown={startDrag} title="Drag to resize" />
          <aside className="pane">
            <Tabs
              value={tab}
              onChange={setTab}
              tabs={[
                { value: 'detail', label: 'Detail', icon: 'frame_inspect' },
                { value: 'builder', label: 'Builder', icon: 'build' },
                { value: 'debug', label: 'Debug log', icon: 'terminal' },
                { value: 'stats', label: 'Stats', icon: 'monitoring' }
              ]}
            />
            {tab === 'detail' && <DetailPanel entryId={selectedId} status={status} onSelect={select} onOpenInBuilder={openInBuilder} onResend={(e) => void resend(e)} onNotify={notify} />}
            {tab === 'builder' && <BuilderPanel state={builder} onChange={setBuilder} status={status} onNotify={notify} />}
            {tab === 'debug' && (
              <DebugLogPanel
                hiddenInLog={filter.hidden.includes(MSP_DEBUGMSG)}
                onHiddenInLogChange={(hide) => setFilter({ ...filter, hidden: hide ? [...new Set([...filter.hidden, MSP_DEBUGMSG])] : filter.hidden.filter((c) => c !== MSP_DEBUGMSG) })}
                onShowFrame={(id) => {
                  setSelectedId(id)
                  setTab('detail')
                }}
                onNotify={notify}
              />
            )}
            {tab === 'stats' && (
              <StatsPanel
                onShowOnly={(code) => {
                  setFilter({ ...filter, only: [code], hidden: filter.hidden.filter((c) => c !== code) })
                }}
              />
            )}
          </aside>
        </main>
      </div>

      {defsOpen && (
        <Dialog
          title="Message definitions"
          onClose={() => setDefsOpen(false)}
          actions={
            <>
              {ctx.source.kind === 'custom' && (
                <Button variant="text" onClick={() => void useBundled()}>
                  Use bundled
                </Button>
              )}
              <Button variant="text" icon="upload_file" onClick={() => void loadCustom()}>
                Load JSON file
              </Button>
              <Button variant="filled" onClick={() => setDefsOpen(false)}>
                Done
              </Button>
            </>
          }
        >
          <p style={{ marginTop: 0 }}>
            Messages are decoded and built from INAV's <span className="mono">msp_messages.json</span> (in the INAV repository under <span className="mono">docs/development/msp</span>). A copy is bundled with the app; load your own file to
            match a different firmware version or to try out changes to the definitions.
          </p>
          <dl className="kv selectable" style={{ color: 'var(--md-sys-color-on-surface)' }}>
            <dt>Source</dt>
            <dd>{ctx.source.fileName}</dd>
            <dt>Format version</dt>
            <dd className="mono">{ctx.defs.version}</dd>
            <dt>Messages</dt>
            <dd className="mono">
              {ctx.defs.messages.length} ({ctx.defs.messages.filter((m) => m.code <= 254).length} MSPv1, {ctx.defs.messages.filter((m) => m.code > 254).length} MSPv2)
            </dd>
            <dt>Enums</dt>
            <dd className="mono">{enumTable.size} (bundled inav_enums.json)</dd>
          </dl>
        </Dialog>
      )}

      {mcpOpen && mcp && <McpDialog status={mcp} onApply={applyMcp} onClose={() => setMcpOpen(false)} onNotify={notify} />}

      {leaving && (
        <LeaveDialog
          what="The pass-through session"
          onCancel={() => setLeaving(false)}
          onKeep={onHome}
          onDisconnect={() => void window.mspDebug.stop().then(onHome)}
        />
      )}

      {snack && <Snackbar message={snack} onClose={closeSnack} />}
    </MspCtx.Provider>
  )
}
