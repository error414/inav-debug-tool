import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { encodeMsp } from '@shared/msp'
import type { FcLinkConfig, PortInfo, SessionStatus } from '@shared/types'
import { DebugLogPanel } from './components/DebugLogPanel'
import { LeaveDialog } from './components/LeaveDialog'
import { Button, cx, Icon, IconButton, Segmented, SelectField, Snackbar, TextField } from './components/ui'
import { usePersistentState } from './store/hooks'
import { debugStore, useLogVersion } from './store/logStore'

const MSP_FC_VARIANT = 2
const MSP_FC_VERSION = 3
const MSP_REBOOT = 68
const BAUD_RATES = ['9600', '19200', '38400', '57600', '115200', '230400', '460800', '921600']
const validPort = (text: string): boolean => /^\d+$/.test(text) && Number(text) > 0 && Number(text) < 65536

interface LinkSettings {
  fcKind: 'serial' | 'tcp'
  serialPath: string
  baudRate: string
  fcHost: string
  fcPort: string
}

const defaultLink: LinkSettings = { fcKind: 'serial', serialPath: '', baudRate: '115200', fcHost: '127.0.0.1', fcPort: '5760' }

const idleStatus: SessionStatus = { running: false, config: null, fc: 'off', fcError: null, net: 'off', netPeer: null, netError: null, bytesToFc: 0, bytesToCfg: 0 }

const request = (code: number): Uint8Array => encodeMsp({ proto: 'v1', type: 'request', code, payload: new Uint8Array(0) })

interface Props {
  themeButton: ReactNode
  onBack: () => void
}

/** Stand-alone firmware log: one connection to the flight controller, showing its MSP_DEBUGMSG output. */
export function DebugLogScreen({ themeButton, onBack }: Props): ReactNode {
  const [link, setLink] = usePersistentState('debuglog.link', defaultLink)
  const [status, setStatus] = useState<SessionStatus>(idleStatus)
  const [ports, setPorts] = useState<PortInfo[]>([])
  const [busy, setBusy] = useState(false)
  const [snack, setSnack] = useState<string | null>(null)
  const [firmware, setFirmware] = useState<{ variant?: string; version?: string }>({})
  const lastError = useRef<string | null>(null)
  const [leaving, setLeaving] = useState(false)
  const seenEntries = useRef(0)
  const version = useLogVersion(debugStore)

  const notify = useCallback((message: string) => setSnack(message), [])
  const closeSnack = useCallback(() => setSnack(null), [])
  const running = status.running
  const setL = <K extends keyof LinkSettings>(key: K, value: LinkSettings[K]): void => setLink({ ...link, [key]: value })

  const refreshPorts = useCallback(async () => {
    try {
      setPorts(await window.mspDebug.listPorts())
    } catch {
      setPorts([])
    }
  }, [])

  useEffect(() => {
    void refreshPorts()
    const off = window.mspDebug.onDebugStatus(setStatus)
    void window.mspDebug.debugStatus().then(setStatus)
    return off
  }, [refreshPorts])

  useEffect(() => {
    if (!link.serialPath && ports.length > 0) setLink({ ...link, serialPath: ports[0].path })
  }, [ports, link, setLink])

  useEffect(() => {
    if (status.fcError && status.fcError !== lastError.current && running) notify(`Flight controller: ${status.fcError}`)
    lastError.current = status.fcError
  }, [status.fcError, running, notify])

  // Ask which firmware is on the other end every time the link comes up (also after a reboot).
  const linkOpen = status.fc === 'open'
  useEffect(() => {
    if (!linkOpen) return setFirmware({})
    void window.mspDebug.debugSend(request(MSP_FC_VARIANT))
    void window.mspDebug.debugSend(request(MSP_FC_VERSION))
  }, [linkOpen])

  // Pick the answers out of the captured traffic.
  useEffect(() => {
    const entries = debugStore.entries
    for (let i = Math.min(seenEntries.current, entries.length); i < entries.length; i++) {
      const e = entries[i]
      if (e.kind !== 'msp' || e.type !== 'response' || e.dir !== 'toCfg' || !e.payload) continue
      if (e.code === MSP_FC_VARIANT && e.payload.length >= 4) {
        const variant = String.fromCharCode(...e.payload.subarray(0, 4))
        setFirmware((f) => ({ ...f, variant }))
      } else if (e.code === MSP_FC_VERSION && e.payload.length >= 3) {
        const fwVersion = `${e.payload[0]}.${e.payload[1]}.${e.payload[2]}`
        setFirmware((f) => ({ ...f, version: fwVersion }))
      }
    }
    seenEntries.current = entries.length
  }, [version])

  const start = async (): Promise<void> => {
    let fc: FcLinkConfig
    if (link.fcKind === 'serial') {
      if (!link.serialPath) return notify('Select the serial port of the flight controller')
      fc = { kind: 'serial', path: link.serialPath, baudRate: Number(link.baudRate) || 115200 }
    } else {
      if (!link.fcHost.trim() || !validPort(link.fcPort)) return notify('Enter the host and port of the flight controller')
      fc = { kind: 'tcp', host: link.fcHost.trim(), port: Number(link.fcPort) }
    }
    setBusy(true)
    try {
      setStatus(await window.mspDebug.debugStart(fc))
    } catch (e) {
      notify(`Could not start: ${(e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')}`)
    } finally {
      setBusy(false)
    }
  }

  const stop = async (): Promise<void> => {
    setBusy(true)
    try {
      setStatus(await window.mspDebug.debugStop())
    } finally {
      setBusy(false)
    }
  }

  const reboot = async (): Promise<void> => {
    const res = await window.mspDebug.debugSend(request(MSP_REBOOT))
    notify(res.ok ? 'Reboot command sent; the log continues when the flight controller is back' : (res.error ?? 'Sending failed'))
  }

  const portOptions = [
    ...(ports.length === 0 && !link.serialPath ? [{ value: '', label: 'No serial ports found' }] : []),
    ...(link.serialPath && !ports.some((p) => p.path === link.serialPath) ? [{ value: link.serialPath, label: `${link.serialPath} (not present)` }] : []),
    ...ports.map((p) => ({ value: p.path, label: p.label }))
  ]
  const fc = status.config?.fc
  const fcName = !fc || fc.kind === 'none' ? 'Flight controller' : fc.kind === 'serial' ? fc.path : `${fc.host}:${fc.port}`
  const fcDot = status.fc === 'open' ? 'ok' : status.fc === 'off' ? '' : 'warn'
  const fcText = status.fc === 'open' ? 'connected' : status.fc === 'off' ? 'offline' : status.fc === 'connecting' ? 'connecting' : 'reconnecting'

  return (
    <div className="app">
      <header className="topbar">
        <IconButton icon="arrow_back" label="Back to the start screen" onClick={() => (running ? setLeaving(true) : onBack())} />
        <div className="brand">
          <Icon name="terminal" />
          <span className="title-large">Debug log</span>
        </div>
        <span className="chip static" title={status.fcError ?? 'Flight controller link'}>
          <span className={cx('dot', fcDot)} />
          <Icon name="memory" className="sm" />
          {fcName} · {fcText}
        </span>
        {(firmware.variant || firmware.version) && (
          <span className="chip static mono" title="Answer to MSP_FC_VARIANT / MSP_FC_VERSION">
            {firmware.variant ?? '?'} {firmware.version ?? ''}
          </span>
        )}
        <span className="spacer" />
        {themeButton}
      </header>

      <div className="connbar">
        <div className="connbar-fields">
          <div className="group">
            <span className="group-title label-large">
              <Icon name="memory" />
              Flight controller
            </span>
            <Segmented
              dense
              disabled={running}
              value={link.fcKind}
              onChange={(v) => setL('fcKind', v)}
              options={[
                { value: 'serial', label: 'Serial', title: 'USB VCP / UART (COM port)' },
                { value: 'tcp', label: 'TCP', title: 'FC reachable over TCP, e.g. INAV SITL' }
              ]}
            />
            {link.fcKind === 'serial' ? (
              <>
                <SelectField label="Port" value={link.serialPath} onChange={(v) => setL('serialPath', v)} options={portOptions} disabled={running} style={{ width: 220 }} />
                <IconButton icon="refresh" label="Rescan serial ports" size="sm" onClick={() => void refreshPorts()} disabled={running} />
                <SelectField label="Baud rate" value={link.baudRate} onChange={(v) => setL('baudRate', v)} options={BAUD_RATES.map((b) => ({ value: b, label: b }))} disabled={running} style={{ width: 104 }} />
              </>
            ) : (
              <>
                <TextField label="Host" value={link.fcHost} onChange={(v) => setL('fcHost', v)} disabled={running} style={{ width: 150 }} />
                <TextField label="Port" value={link.fcPort} onChange={(v) => setL('fcPort', v)} disabled={running} invalid={!validPort(link.fcPort)} style={{ width: 80 }} />
              </>
            )}
          </div>
        </div>
        <Button variant="tonal" icon="restart_alt" tone="warning" disabled={!linkOpen} onClick={() => void reboot()} title="Send MSP_REBOOT to the flight controller">
          Reboot FC
        </Button>
        {running ? (
          <Button variant="danger" icon="stop" onClick={() => void stop()} disabled={busy}>
            Stop
          </Button>
        ) : (
          <Button variant="success" icon="play_arrow" onClick={() => void start()} disabled={busy}>
            Start
          </Button>
        )}
      </div>

      <main className="main">
        <section className="pane">
          <DebugLogPanel store={debugStore} onNotify={notify} />
        </section>
      </main>

      {leaving && <LeaveDialog what="The flight controller" onCancel={() => setLeaving(false)} onKeep={onBack} onDisconnect={() => void window.mspDebug.debugStop().then(onBack)} />}

      {snack && <Snackbar message={snack} onClose={closeSnack} />}
    </div>
  )
}
